// Atomic ZIP Deploy & Wipe Branch module:
// - Offloads unzip, Git SHA-1, strict UTF-8 detection, and Base64 encoding to a Web Worker
// - Pre-checks for files > 100 MB before uploading
// - Real byte-level progress (current file & size, MB done/total, speed, files left)
// - Screen Wake Lock, Cancel button, and lockout against concurrent deploy/wipe

import JSZip from 'jszip';
import { state } from './state.js';
import {
  atomicPushFiles,
  shouldIgnoreUploadPath,
  gitBlobSha1,
  tryDecodeStrictUtf8,
  uint8ToBase64,
  isAbortError,
} from './api.js';
import { $, escapeHtml, toast, openModal, closeModal, formatBytes, hydrateIcons } from './ui.js';
import { resetEditor } from './editor.js';

const HUNDRED_MB = 100 * 1024 * 1024;

let onDeployFinished = null;
let onOpenBuildTab = null;
let activeAbortController = null;
let activeWakeLock = null;

export function setDeployCallbacks({ deployFinished, openBuildTab } = {}) {
  onDeployFinished = deployFinished || null;
  onOpenBuildTab = openBuildTab || null;
}

class ZipWorkerClient {
  constructor() {
    this.worker = null;
    this.reqId = 0;
    this.pending = new Map();
    if (typeof Worker !== 'undefined') {
      try {
        this.worker = new Worker(new URL('./zip-worker.js', import.meta.url), { type: 'module' });
        this.worker.onmessage = (ev) => {
          const { id, ok, result, error } = ev.data || {};
          const slot = this.pending.get(id);
          if (!slot) return;
          this.pending.delete(id);
          if (ok) slot.resolve(result);
          else slot.reject(new Error(error || 'Worker error'));
        };
        this.worker.onerror = (err) => {
          const msg = err?.message || 'ZIP worker failed';
          this.pending.forEach((slot) => slot.reject(new Error(msg)));
          this.pending.clear();
        };
      } catch {
        this.worker = null;
      }
    }
    this.fallbackZip = null;
  }

  call(type, payload) {
    if (!this.worker) return Promise.reject(new Error('No worker'));
    const id = ++this.reqId;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.worker.postMessage({ id, type, payload });
    });
  }

  async open(file, stripRoot) {
    if (this.worker) {
      return this.call('open', { file, stripRoot });
    }
    // Fallback if Worker is unavailable
    this.fallbackZip = await JSZip.loadAsync(file);
    const raw = [];
    for (const entry of Object.values(this.fallbackZip.files)) {
      if (entry.dir) continue;
      const clean = entry.name.replace(/\\/g, '/').replace(/^\/+/, '');
      if (shouldIgnoreUploadPath(clean)) continue;
      raw.push({ entryName: entry.name, clean, entry });
    }
    let rootPrefix = '';
    if (stripRoot && raw.length) {
      const seg = raw[0].clean.split('/')[0];
      if (seg && raw.every((r) => r.clean.startsWith(`${seg}/`))) rootPrefix = `${seg}/`;
    }
    const entries = [];
    for (const r of raw) {
      const finalPath = rootPrefix && r.clean.startsWith(rootPrefix) ? r.clean.slice(rootPrefix.length) : r.clean;
      if (!finalPath || shouldIgnoreUploadPath(finalPath)) continue;
      entries.push({
        entryName: r.entryName,
        path: finalPath,
        size: Number(r.entry._data?.uncompressedSize) || 0,
      });
    }
    return { entries };
  }

  async scanEntry(entryName, path) {
    if (this.worker) {
      return this.call('scanEntry', { entryName, path });
    }
    const entry = this.fallbackZip.file(entryName);
    const bytes = await entry.async('uint8array');
    const sha = await gitBlobSha1(bytes);
    const text = tryDecodeStrictUtf8(bytes, path);
    if (text !== null) {
      return { path, sha, size: bytes.byteLength, isText: true, text };
    }
    return { path, sha, size: bytes.byteLength, isText: false, base64: null };
  }

  async readBase64(entryName, path) {
    if (this.worker) {
      return this.call('readBase64', { entryName, path });
    }
    const entry = this.fallbackZip.file(entryName);
    const bytes = await entry.async('uint8array');
    return { path, size: bytes.byteLength, base64: uint8ToBase64(bytes) };
  }

  terminate() {
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {}
      this.worker = null;
    }
    this.fallbackZip = null;
    this.pending.clear();
  }
}

async function acquireWakeLock() {
  if (typeof navigator === 'undefined' || !navigator.wakeLock?.request) return;
  try {
    activeWakeLock = await navigator.wakeLock.request('screen');
  } catch {}
}

async function releaseWakeLock() {
  if (!activeWakeLock) return;
  try {
    await activeWakeLock.release();
  } catch {}
  activeWakeLock = null;
}

function handleVisibilityWakeLock() {
  if (document.visibilityState === 'visible' && state.deployInProgress && !activeWakeLock) {
    acquireWakeLock();
  }
}

function setDeployLockedUI(locked) {
  state.deployInProgress = locked;
  const input = $('zipDeployInput');
  const zone = $('zipDropZone');
  const wipeBtn = $('wipeBranchDeployBtn');
  if (input) input.disabled = locked;
  if (zone) {
    zone.classList.toggle('opacity-50', locked);
    zone.classList.toggle('pointer-events-none', locked);
  }
  if (wipeBtn) wipeBtn.disabled = locked;
}

function formatSpeed(bps) {
  const n = Number(bps) || 0;
  if (n <= 0) return '—';
  if (n >= 1048576) return `${(n / 1048576).toFixed(2)} MB/s`;
  return `${(n / 1024).toFixed(0)} KB/s`;
}

function setDeployProgress(show, pct = 0, label = '', metrics = null) {
  const wrap = $('zipProgressWrap');
  if (!wrap) return;
  wrap.classList.toggle('hidden', !show);
  if (!show) return;

  $('zipProgressLabel').textContent = label || 'Working...';
  $('zipProgressPct').textContent = `${Math.max(0, Math.min(100, Math.round(pct)))}%`;
  $('zipProgressBar').style.width = `${Math.max(0, Math.min(100, pct))}%`;

  const statusEl = $('zipProgressStatus');
  if (statusEl) {
    const statusMsg = metrics?.statusMessage || '';
    statusEl.textContent = statusMsg;
    statusEl.classList.toggle('hidden', !statusMsg);
  }

  if (metrics) {
    const doneMb = ((metrics.doneBytes || 0) / 1048576).toFixed(1);
    const totalMb = ((metrics.totalBytes || 0) / 1048576).toFixed(1);
    $('zipProgressBytes').textContent = `${doneMb} / ${totalMb} MB`;
    $('zipProgressSpeed').textContent = formatSpeed(metrics.speedBps);
    const left = Math.max(0, Number(metrics.filesLeft) || 0);
    $('zipProgressFilesLeft').textContent = `${left} file${left === 1 ? '' : 's'} left`;
  }
}

function showOversizedFiles(oversized) {
  const wrap = $('zipOversizedWrap');
  const list = $('zipOversizedList');
  if (!wrap || !list) return;
  if (!oversized.length) {
    wrap.classList.add('hidden');
    list.innerHTML = '';
    return;
  }
  list.innerHTML = oversized
    .map((f) => `<li class="truncate">• ${escapeHtml(f.path)} (${formatBytes(f.size)})</li>`)
    .join('');
  wrap.classList.remove('hidden');
  hydrateIcons();
}

export async function runZipDeploy(file) {
  if (!file) return;
  if (state.deployInProgress) {
    toast('A deploy is already in progress. Cancel it first to start another.', 'warn');
    return;
  }
  if (!state.currentRepo) {
    toast('Select a repository before deploying a ZIP.', 'warn');
    return;
  }

  $('postDeployBuildCta').classList.add('hidden');
  showOversizedFiles([]);
  setDeployLockedUI(true);
  await acquireWakeLock();
  document.addEventListener('visibilitychange', handleVisibilityWakeLock);

  activeAbortController = new AbortController();
  const signal = activeAbortController.signal;
  const workerClient = new ZipWorkerClient();

  setDeployProgress(true, 1, `Inspecting ${file.name} in background...`, {
    doneBytes: 0,
    totalBytes: file.size || 0,
    speedBps: 0,
    filesLeft: 0,
  });

  try {
    const doStrip = Boolean($('stripRootChk')?.checked);
    const wipeExisting = Boolean($('wipeReplaceChk')?.checked);
    const commitMsg = ($('zipCommitMsg')?.value || '').trim() || `Deploy ${file.name} via KyroBot Studio`;

    const { entries } = await workerClient.open(file, doStrip);
    if (signal.aborted) throw new Error('Upload cancelled.');

    if (!entries.length) {
      toast('ZIP archive contains no deployable files.', 'warn');
      return;
    }

    // Pre-upload check: list any file over GitHub's 100 MB hard limit before sending anything
    const oversized = entries.filter((e) => e.size > HUNDRED_MB);
    if (oversized.length > 0) {
      showOversizedFiles(oversized);
      toast(`${oversized.length} file(s) exceed GitHub's 100 MB limit. Remove them and try again.`, 'err');
      return;
    }

    const totalUncompressed = entries.reduce((acc, e) => acc + (e.size || 0), 0);
    setDeployProgress(true, 2, `Prepared ${entries.length} files (${formatBytes(totalUncompressed)})...`, {
      doneBytes: 0,
      totalBytes: totalUncompressed,
      speedBps: 0,
      filesLeft: entries.length,
    });

    const files = entries.map((e) => ({
      path: e.path,
      size: e.size,
      loadPrepared: () => workerClient.scanEntry(e.entryName, e.path),
      loadBase64: () => workerClient.readBase64(e.entryName, e.path),
    }));

    let summaryText = '';
    if (state.demo) {
      const repoKey = state.currentRepo.full_name;
      if (wipeExisting || !state.demoFiles[repoKey]) state.demoFiles[repoKey] = {};
      let uploadedCount = 0;
      let skippedCount = 0;
      let doneBytes = 0;
      for (let i = 0; i < files.length; i++) {
        if (signal.aborted) throw new Error('Upload cancelled.');
        const f = files[i];
        const prep = await f.loadPrepared();
        const prev = state.demoFiles[repoKey][f.path];
        if (!wipeExisting && prep.isText && typeof prev === 'string' && prev === prep.text) {
          skippedCount += 1;
        } else {
          state.demoFiles[repoKey][f.path] = prep.isText ? prep.text : prep.base64;
          uploadedCount += 1;
        }
        doneBytes += prep.size;
        setDeployProgress(true, Math.round((doneBytes / Math.max(totalUncompressed, 1)) * 100), f.path, {
          doneBytes,
          totalBytes: totalUncompressed,
          speedBps: 0,
          filesLeft: files.length - i - 1,
        });
      }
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
        signal,
        onProgress: (pct, label, metrics) => setDeployProgress(true, pct, label, metrics),
      });

      const parts = [];
      parts.push(`${res.uploadedCount} uploaded`);
      if (res.cachedReusedCount > 0) parts.push(`${res.cachedReusedCount} resumed from cache`);
      if (res.modeUpdatedCount > 0) parts.push(`${res.modeUpdatedCount} permissions fixed`);
      parts.push(`${res.skippedCount} skipped`);
      summaryText = parts.join(' · ');

      if (res.noChanges) {
        toast(`No changes to commit (${res.skippedCount} unchanged files skipped).`, 'info');
      } else {
        toast(`Deployed in 1 commit: ${summaryText}`, 'ok');
      }
    }

    $('postDeploySummary').textContent = `${summaryText} on ${state.currentBranch}. Open the Build tab to compile your APK.`;
    $('postDeployBuildCta').classList.remove('hidden');

    resetEditor();
    if (onDeployFinished) await onDeployFinished();
  } catch (err) {
    if (isAbortError(err) || signal.aborted) {
      if (!err?.alreadyNotified) toast('Upload cancelled. Uploaded blobs are cached for instant resume.', 'info');
    } else if (!err?.alreadyNotified) {
      toast(err?.message || 'ZIP deploy failed', 'err');
    }
  } finally {
    workerClient.terminate();
    activeAbortController = null;
    document.removeEventListener('visibilitychange', handleVisibilityWakeLock);
    await releaseWakeLock();
    setDeployLockedUI(false);
    setTimeout(() => {
      if (!state.deployInProgress) setDeployProgress(false);
    }, 1500);
  }
}

export function promptWipeBranch() {
  if (state.deployInProgress) {
    toast('Cannot wipe branch while an upload is in progress.', 'warn');
    return;
  }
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
          setDeployLockedUI(true);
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
                onProgress: (pct, label, metrics) => setDeployProgress(true, pct, label, metrics),
              });
            }
            resetEditor();
            toast(`Branch "${branch}" wiped to .gitkeep`, 'ok');
            if (onDeployFinished) await onDeployFinished();
          } catch (err) {
            if (!err?.alreadyNotified) toast(err.message || 'Wipe branch failed', 'err');
          } finally {
            setDeployLockedUI(false);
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
      if (!state.deployInProgress) zone.classList.add('border-accent');
    });
  });

  ['dragleave', 'drop'].forEach((evt) => {
    zone.addEventListener(evt, (e) => {
      e.preventDefault();
      zone.classList.remove('border-accent');
    });
  });

  zone.addEventListener('drop', (e) => {
    if (state.deployInProgress) return;
    const f = e.dataTransfer?.files?.[0];
    if (f) runZipDeploy(f);
  });

  $('cancelDeployBtn')?.addEventListener('click', () => {
    if (activeAbortController) {
      activeAbortController.abort();
      toast('Cancelling upload — already uploaded blobs stay cached for resume.', 'info');
    }
  });

  $('wipeBranchDeployBtn').addEventListener('click', promptWipeBranch);
  $('goToBuildTabBtn').addEventListener('click', () => {
    if (onOpenBuildTab) onOpenBuildTab();
  });
}
