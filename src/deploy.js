// Atomic ZIP Deploy & Wipe Branch module

import JSZip from 'jszip';
import { state } from './state.js';
import { atomicPushFiles, shouldIgnoreUploadPath } from './api.js';
import { $, escapeHtml, toast, openModal, closeModal } from './ui.js';
import { resetEditor } from './editor.js';

let onDeployFinished = null;
let onOpenBuildTab = null;

export function setDeployCallbacks({ deployFinished, openBuildTab } = {}) {
  onDeployFinished = deployFinished || null;
  onOpenBuildTab = openBuildTab || null;
}

function setDeployProgress(show, pct = 0, label = '') {
  const wrap = $('zipProgressWrap');
  if (!wrap) return;
  wrap.classList.toggle('hidden', !show);
  if (show) {
    $('zipProgressLabel').textContent = label;
    $('zipProgressPct').textContent = `${Math.max(0, Math.min(100, Math.round(pct)))}%`;
    $('zipProgressBar').style.width = `${Math.max(0, Math.min(100, pct))}%`;
  }
}

function stripSingleRootFolder(paths) {
  if (!paths.length) return { prefix: '', stripped: false };
  const firstSegs = paths.map((p) => p.split('/')[0]);
  const candidate = firstSegs[0];
  if (!candidate) return { prefix: '', stripped: false };
  const allUnderSame = paths.every((p) => p.startsWith(`${candidate}/`));
  return allUnderSame ? { prefix: `${candidate}/`, stripped: true } : { prefix: '', stripped: false };
}

export async function runZipDeploy(file) {
  if (!file) return;
  if (!state.currentRepo) {
    toast('Select a repository before deploying a ZIP.', 'warn');
    return;
  }

  $('postDeployBuildCta').classList.add('hidden');
  setDeployProgress(true, 4, `Opening ${file.name}...`);

  try {
    const zip = await JSZip.loadAsync(file);
    const rawEntries = [];
    for (const entry of Object.values(zip.files)) {
      if (entry.dir) continue;
      const clean = entry.name.replace(/\\/g, '/').replace(/^\/+/, '');
      if (shouldIgnoreUploadPath(clean)) continue;
      rawEntries.push({ clean, entry });
    }

    if (!rawEntries.length) {
      toast('ZIP archive contains no deployable files.', 'warn');
      setDeployProgress(false);
      return;
    }

    const doStrip = Boolean($('stripRootChk')?.checked);
    const wipeExisting = Boolean($('wipeReplaceChk')?.checked);
    const commitMsg = ($('zipCommitMsg')?.value || '').trim() || `Deploy ${file.name} via KyroBot Studio`;

    const { prefix } = doStrip ? stripSingleRootFolder(rawEntries.map((r) => r.clean)) : { prefix: '' };

    const files = [];
    for (let i = 0; i < rawEntries.length; i++) {
      const { clean, entry } = rawEntries[i];
      const finalPath = prefix && clean.startsWith(prefix) ? clean.slice(prefix.length) : clean;
      if (!finalPath || shouldIgnoreUploadPath(finalPath)) continue;
      const bytes = await entry.async('uint8array');
      files.push({ path: finalPath, bytes });
      setDeployProgress(
        true,
        5 + Math.round(((i + 1) / rawEntries.length) * 20),
        `Unpacking ${i + 1}/${rawEntries.length}: ${finalPath}`
      );
    }

    if (!files.length) {
      toast('No files remained after filtering archive paths.', 'warn');
      setDeployProgress(false);
      return;
    }

    let summaryText = '';
    if (state.demo) {
      const repoKey = state.currentRepo.full_name;
      if (wipeExisting || !state.demoFiles[repoKey]) state.demoFiles[repoKey] = {};
      let uploadedCount = 0;
      let skippedCount = 0;
      for (const f of files) {
        const prev = state.demoFiles[repoKey][f.path];
        const decoded = new TextDecoder('utf-8', { fatal: false }).decode(f.bytes);
        if (!wipeExisting && typeof prev === 'string' && prev === decoded) {
          skippedCount += 1;
        } else {
          state.demoFiles[repoKey][f.path] = f.bytes;
          uploadedCount += 1;
        }
      }
      setDeployProgress(true, 100, 'Deploy complete');
      summaryText = `${uploadedCount} uploaded · ${skippedCount} unchanged skipped`;
      toast(`ZIP deploy complete: ${summaryText}`, 'ok');
    } else {
      const res = await atomicPushFiles({
        owner: state.currentRepo.owner.login,
        repo: state.currentRepo.name,
        branch: state.currentBranch,
        files,
        message: commitMsg,
        wipeExisting,
        onProgress: (pct, label) => setDeployProgress(true, 25 + pct * 0.75, label),
      });

      const parts = [];
      parts.push(`${res.uploadedCount} uploaded`);
      if (res.modeUpdatedCount > 0) parts.push(`${res.modeUpdatedCount} permissions fixed`);
      parts.push(`${res.skippedCount} skipped`);
      summaryText = parts.join(' · ');

      if (res.noChanges) {
        toast(`No changes to commit (${res.skippedCount} unchanged files skipped).`, 'info');
      } else {
        toast(`Deployed: ${summaryText}`, 'ok');
      }
    }

    $('postDeploySummary').textContent = `${summaryText} on ${state.currentBranch}. Open the Build tab to compile your APK.`;
    $('postDeployBuildCta').classList.remove('hidden');

    resetEditor();
    if (onDeployFinished) await onDeployFinished();
  } catch (err) {
    toast(err.message || 'ZIP deploy failed', 'err');
  } finally {
    setTimeout(() => setDeployProgress(false), 1200);
  }
}

export function promptWipeBranch() {
  if (!state.currentRepo) {
    toast('Select a repository first.', 'warn');
    return;
  }
  const branch = state.currentBranch;
  openModal({
    title: `Wipe Branch "${branch}"`,
    bodyHtml: `
      <div class="space-y-3">
        <p class="text-sm text-zinc-300 leading-relaxed">
          This replaces all files on <code class="font-mono text-zinc-100">${escapeHtml(state.currentRepo.full_name)}/${escapeHtml(branch)}</code> with a single <code class="font-mono text-zinc-100">.gitkeep</code> file in one commit.
        </p>
        <div>
          <label for="wipeConfirmInput" class="block text-xs font-medium text-zinc-300 mb-1.5">Type <code class="font-mono text-red-300">WIPE</code> to confirm</label>
          <input id="wipeConfirmInput" type="text" placeholder="WIPE" autocomplete="off"
            class="w-full min-h-[44px] bg-ink border border-line rounded-xl px-3.5 text-sm font-mono text-zinc-100 focus:outline-none focus:border-red-500" />
        </div>
      </div>
    `,
    footerButtons: [
      { label: 'Cancel', onClick: closeModal },
      {
        label: 'Wipe Branch',
        className: 'min-h-[44px] px-4 rounded-xl bg-red-950 border border-red-700 text-red-100 text-sm font-semibold hover:bg-red-900 transition',
        onClick: async () => {
          const val = ($('wipeConfirmInput')?.value || '').trim();
          if (val !== 'WIPE') {
            toast('Type WIPE in all caps to confirm.', 'warn');
            return;
          }
          closeModal();
          setDeployProgress(true, 30, `Wiping branch ${branch}...`);
          try {
            const keepBytes = new TextEncoder().encode('');
            if (state.demo) {
              state.demoFiles[state.currentRepo.full_name] = { '.gitkeep': '' };
            } else {
              await atomicPushFiles({
                owner: state.currentRepo.owner.login,
                repo: state.currentRepo.name,
                branch,
                files: [{ path: '.gitkeep', bytes: keepBytes }],
                message: `Wipe branch ${branch} via KyroBot Studio`,
                wipeExisting: true,
                onProgress: (pct, label) => setDeployProgress(true, pct, label),
              });
            }
            resetEditor();
            toast(`Branch "${branch}" wiped to .gitkeep`, 'ok');
            if (onDeployFinished) await onDeployFinished();
          } catch (err) {
            toast(err.message || 'Wipe branch failed', 'err');
          } finally {
            setDeployProgress(false);
          }
        },
      },
    ],
  });
}

export function initDeploy() {
  const input = $('zipDeployInput');
  const zone = $('zipDropZone');

  input.addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    input.value = '';
    if (f) runZipDeploy(f);
  });

  ['dragenter', 'dragover'].forEach((evt) => {
    zone.addEventListener(evt, (e) => {
      e.preventDefault();
      zone.classList.add('border-accent');
    });
  });

  ['dragleave', 'drop'].forEach((evt) => {
    zone.addEventListener(evt, (e) => {
      e.preventDefault();
      zone.classList.remove('border-accent');
    });
  });

  zone.addEventListener('drop', (e) => {
    const f = e.dataTransfer?.files?.[0];
    if (f) runZipDeploy(f);
  });

  $('wipeBranchDeployBtn').addEventListener('click', promptWipeBranch);
  $('goToBuildTabBtn').addEventListener('click', () => {
    if (onOpenBuildTab) onOpenBuildTab();
  });
}
