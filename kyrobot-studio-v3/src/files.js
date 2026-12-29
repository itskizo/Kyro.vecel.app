// File Explorer: breadcrumbs, filter, bulk atomic multi-delete, folder upload with filtering & progress,
// full Export Branch ZIP (no 60-file cap) with progress, and in-repo ZIP extraction.

import JSZip from 'jszip';
import { state, isStaleContext } from './state.js';
import {
  ghFetch,
  encodeGitHubPath,
  b64DecodeBytes,
  fetchBranchTree,
  atomicPushFiles,
  atomicDeletePaths,
  shouldIgnoreUploadPath,
  isEmptyRepoError,
} from './api.js';
import {
  $,
  escapeHtml,
  toast,
  openModal,
  closeModal,
  triggerBlobDownload,
  formatBytes,
  hydrateIcons,
} from './ui.js';
import { openFileInEditor, resetEditor } from './editor.js';

let onRepoMutated = null;

export function setFilesCallbacks({ repoMutated } = {}) {
  onRepoMutated = repoMutated || null;
}

function setFilesProgress(show, pct = 0, label = '') {
  const wrap = $('filesOpProgressWrap');
  if (!wrap) return;
  wrap.classList.toggle('hidden', !show);
  if (show) {
    $('filesOpProgressLabel').textContent = label;
    $('filesOpProgressPct').textContent = `${Math.max(0, Math.min(100, Math.round(pct)))}%`;
    $('filesOpProgressBar').style.width = `${Math.max(0, Math.min(100, pct))}%`;
  }
}

function updateSelectionBar() {
  const count = state.selectedPaths.size;
  $('selectedCountSpan').textContent = String(count);
  $('deleteSelectedBtn').classList.toggle('hidden', count === 0);
  const allVisible = getFilteredItems();
  const chk = $('selectAllFilesChk');
  if (chk) {
    chk.checked = allVisible.length > 0 && allVisible.every((it) => state.selectedPaths.has(it.path));
  }
}

function getFilteredItems() {
  const q = ($('fileFilterInput')?.value || '').trim().toLowerCase();
  if (!q) return state.items;
  return state.items.filter((it) => it.name.toLowerCase().includes(q));
}

function renderBreadcrumbs() {
  const bar = $('breadcrumbBar');
  if (!bar) return;
  const parts = state.currentPath ? state.currentPath.split('/').filter(Boolean) : [];
  let html = `<button type="button" data-crumb="" class="min-h-[36px] px-2 rounded-lg hover:bg-elevated text-zinc-200 font-medium shrink-0">root</button>`;
  let acc = '';
  parts.forEach((p) => {
    acc = acc ? `${acc}/${p}` : p;
    html += `<span class="text-zinc-600">/</span><button type="button" data-crumb="${escapeHtml(acc)}" class="min-h-[36px] px-2 rounded-lg hover:bg-elevated text-zinc-200 shrink-0">${escapeHtml(p)}</button>`;
  });
  bar.innerHTML = html;
  bar.querySelectorAll('button[data-crumb]').forEach((btn) => {
    btn.addEventListener('click', () => {
      loadDirectory(btn.dataset.crumb || '');
    });
  });
}

function renderRepoZipBanner() {
  const banner = $('repoZipBanner');
  if (!banner) return;
  const zips = (state.items || []).filter((it) => it.type === 'file' && /\.zip$/i.test(it.name));
  if (!zips.length) {
    banner.classList.add('hidden');
    banner.innerHTML = '';
    return;
  }
  const first = zips[0];
  const extra = zips.length > 1 ? ` (+${zips.length - 1} more)` : '';
  banner.classList.remove('hidden');
  banner.innerHTML = `
    <div class="flex items-center justify-between gap-2.5">
      <div class="min-w-0">
        <div class="text-xs font-semibold text-zinc-100 truncate">ZIP uploaded: <span class="font-mono text-accent">${escapeHtml(first.name)}</span>${escapeHtml(extra)}</div>
        <div class="text-xs text-zinc-400">Extract directly into this branch in 1 commit</div>
      </div>
      <button id="bannerExtractZipBtn" type="button"
        class="min-h-[44px] px-3.5 rounded-xl bg-accent hover:bg-emerald-400 text-ink text-xs font-semibold shrink-0 transition">
        Extract ZIP
      </button>
    </div>
  `;
  $('bannerExtractZipBtn')?.addEventListener('click', () => promptExtractInRepoZip(first.path));
}

function renderFileList() {
  const listEl = $('fileList');
  const items = getFilteredItems();
  $('fileCountLabel').textContent = String(items.length);
  renderRepoZipBanner();

  if (!state.currentRepo) {
    listEl.innerHTML = `<div class="p-6 text-center text-xs text-zinc-400">Select a repository from the Repos tab or header switcher to browse files.</div>`;
    updateSelectionBar();
    return;
  }

  if (!items.length) {
    const q = ($('fileFilterInput')?.value || '').trim();
    listEl.innerHTML = q
      ? `<div class="p-6 text-center text-xs text-zinc-400">No files match "${escapeHtml(q)}". Clear the filter to see all files.</div>`
      : `<div class="p-6 text-center space-y-2">
          <div class="text-sm font-medium text-zinc-200">This folder is empty</div>
          <p class="text-xs text-zinc-400">Tap <span class="text-zinc-200 font-medium">+ Add</span> to create a file, upload a folder, or extract a ZIP archive.</p>
        </div>`;
    updateSelectionBar();
    return;
  }

  const rows = [];
  if (state.currentPath) {
    const parent = state.currentPath.split('/').slice(0, -1).join('/');
    rows.push(`
      <button type="button" data-nav-dir="${escapeHtml(parent)}" class="w-full min-h-[48px] px-3 py-2 flex items-center gap-3 hover:bg-elevated text-left transition">
        <i data-lucide="corner-left-up" class="w-4 h-4 text-zinc-400 shrink-0"></i>
        <span class="text-sm font-mono text-zinc-300">..</span>
      </button>
    `);
  }

  items.forEach((item) => {
    const isDir = item.type === 'dir';
    const isZip = !isDir && /\.zip$/i.test(item.name);
    const checked = state.selectedPaths.has(item.path) ? 'checked' : '';
    const isOpen = state.openFile && state.openFile.path === item.path;
    const iconName = isDir ? 'folder' : isZip ? 'file-archive' : 'file-code';
    const iconColor = isDir ? 'text-accent' : 'text-zinc-400';

    rows.push(`
      <div class="flex items-center gap-2 px-3 min-h-[48px] ${isOpen ? 'bg-elevated' : 'hover:bg-elevated/60'} transition">
        <label class="min-h-[44px] min-w-[36px] flex items-center justify-center cursor-pointer shrink-0">
          <input type="checkbox" data-sel-path="${escapeHtml(item.path)}" ${checked}
            class="w-4 h-4 rounded border-line bg-ink accent-emerald-500" />
        </label>
        <button type="button" data-open-item="${escapeHtml(item.path)}" data-item-type="${item.type}"
          class="flex-1 min-w-0 min-h-[44px] flex items-center justify-between gap-2 text-left py-2">
          <div class="flex items-center gap-2.5 min-w-0">
            <i data-lucide="${iconName}" class="w-4 h-4 ${iconColor} shrink-0"></i>
            <span class="text-sm font-mono text-zinc-100 truncate">${escapeHtml(item.name)}</span>
          </div>
          ${!isDir && item.size !== undefined ? `<span class="text-xs font-mono text-zinc-500 tabular shrink-0">${formatBytes(item.size)}</span>` : ''}
        </button>
        ${
          isZip
            ? `<button type="button" data-extract-zip="${escapeHtml(item.path)}" title="Extract ZIP here"
                class="min-h-[44px] px-2.5 rounded-lg bg-ink hover:bg-zinc-800 border border-line text-xs font-medium text-accent shrink-0 transition">
                Extract
              </button>`
            : ''
        }
      </div>
    `);
  });

  listEl.innerHTML = rows.join('');
  hydrateIcons();
  updateSelectionBar();

  listEl.querySelectorAll('button[data-nav-dir]').forEach((b) => {
    b.addEventListener('click', () => loadDirectory(b.dataset.navDir || ''));
  });

  listEl.querySelectorAll('input[data-sel-path]').forEach((chk) => {
    chk.addEventListener('change', () => {
      const p = chk.dataset.selPath;
      if (chk.checked) state.selectedPaths.add(p);
      else state.selectedPaths.delete(p);
      updateSelectionBar();
    });
  });

  listEl.querySelectorAll('button[data-open-item]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const p = btn.dataset.openItem;
      const type = btn.dataset.itemType;
      if (type === 'dir') {
        loadDirectory(p);
      } else {
        const meta = state.items.find((x) => x.path === p);
        openFileInEditor(p, meta).then(() => renderFileList());
      }
    });
  });

  listEl.querySelectorAll('button[data-extract-zip]').forEach((btn) => {
    btn.addEventListener('click', () => promptExtractInRepoZip(btn.dataset.extractZip));
  });
}

function listDemoDirectory(dirPath) {
  const repoFiles = state.demoFiles[state.currentRepo.full_name] || {};
  const prefix = dirPath ? `${dirPath}/` : '';
  const dirs = new Set();
  const files = [];

  for (const [fullPath, content] of Object.entries(repoFiles)) {
    if (!fullPath.startsWith(prefix)) continue;
    const rel = fullPath.slice(prefix.length);
    if (!rel) continue;
    const slashIdx = rel.indexOf('/');
    if (slashIdx >= 0) {
      dirs.add(rel.slice(0, slashIdx));
    } else {
      const size = content instanceof Uint8Array ? content.byteLength : new TextEncoder().encode(String(content)).byteLength;
      files.push({ name: rel, path: fullPath, type: 'file', size, sha: `demo-${fullPath}` });
    }
  }

  const dirItems = Array.from(dirs)
    .sort()
    .map((d) => ({ name: d, path: prefix ? `${prefix}${d}` : d, type: 'dir' }));
  files.sort((a, b) => a.name.localeCompare(b.name));
  return [...dirItems, ...files];
}

export async function loadDirectory(path = '') {
  if (!state.currentRepo) {
    state.items = [];
    renderBreadcrumbs();
    renderFileList();
    return;
  }

  const epoch = state.contextEpoch;
  state.currentPath = String(path || '').replace(/^\/+|\/+$/g, '');
  state.selectedPaths.clear();
  renderBreadcrumbs();
  $('fileList').innerHTML = `<div class="p-6 text-center text-xs font-mono text-zinc-400">Loading files...</div>`;

  try {
    let items = [];
    if (state.demo) {
      items = listDemoDirectory(state.currentPath);
    } else {
      const owner = state.currentRepo.owner.login;
      const repo = state.currentRepo.name;
      const encodedPath = state.currentPath ? `/${encodeGitHubPath(state.currentPath)}` : '';
      try {
        const res = await ghFetch(
          `/repos/${owner}/${repo}/contents${encodedPath}?ref=${encodeURIComponent(state.currentBranch)}`
        );
        if (isStaleContext(epoch)) return;
        const arr = Array.isArray(res) ? res : res ? [res] : [];
        items = arr
          .map((x) => ({
            name: x.name,
            path: x.path,
            type: x.type === 'dir' ? 'dir' : 'file',
            size: x.size,
            sha: x.sha,
          }))
          .sort((a, b) => {
            if (a.type !== b.type) return a.type === 'dir' ? -1 : 1;
            return a.name.localeCompare(b.name);
          });
      } catch (err) {
        if (isStaleContext(epoch)) return;
        if (isEmptyRepoError(err) || (err.status === 404 && !state.currentPath)) {
          items = [];
        } else {
          throw err;
        }
      }
    }

    if (isStaleContext(epoch)) return;
    state.items = items;
    renderFileList();
  } catch (err) {
    if (isStaleContext(epoch)) return;
    $('fileList').innerHTML = `
      <div class="p-5 space-y-2">
        <div class="text-sm font-medium text-red-300">Could not load folder</div>
        <p class="text-xs text-zinc-400">${escapeHtml(err.message || 'Check your connection and retry.')}</p>
        <button id="retryDirBtn" type="button" class="min-h-[44px] px-4 rounded-xl bg-elevated border border-line text-xs font-medium text-zinc-100">Retry</button>
      </div>
    `;
    $('retryDirBtn')?.addEventListener('click', () => loadDirectory(state.currentPath));
  }
}

async function deleteSelectedAtomically() {
  const targets = Array.from(state.selectedPaths);
  if (!targets.length) return;

  openModal({
    title: `Delete ${targets.length} item${targets.length === 1 ? '' : 's'}`,
    bodyHtml: `
      <p class="text-sm text-zinc-300">All selected files and folders will be removed in a <strong>single atomic commit</strong> on <code class="font-mono text-zinc-100">${escapeHtml(state.currentBranch)}</code>.</p>
      <div class="max-h-40 overflow-y-auto rounded-xl bg-ink border border-line p-3 text-xs font-mono text-zinc-300 space-y-1">
        ${targets.map((t) => `<div class="truncate">${escapeHtml(t)}</div>`).join('')}
      </div>
    `,
    footerButtons: [
      { label: 'Cancel', onClick: closeModal },
      {
        label: 'Delete in 1 Commit',
        className: 'min-h-[44px] px-4 rounded-xl bg-red-950 border border-red-700 text-red-100 text-sm font-semibold hover:bg-red-900 transition',
        onClick: async () => {
          closeModal();
          setFilesProgress(true, 35, `Deleting ${targets.length} item(s)...`);
          try {
            let deletedCount = 0;
            if (state.demo) {
              const repoFiles = state.demoFiles[state.currentRepo.full_name] || {};
              for (const k of Object.keys(repoFiles)) {
                if (targets.some((t) => k === t || k.startsWith(`${t}/`))) {
                  delete repoFiles[k];
                  deletedCount += 1;
                }
              }
            } else {
              const res = await atomicDeletePaths({
                owner: state.currentRepo.owner.login,
                repo: state.currentRepo.name,
                branch: state.currentBranch,
                paths: targets,
              });
              deletedCount = res.deletedCount;
            }
            if (state.openFile && targets.some((t) => state.openFile.path === t || state.openFile.path.startsWith(`${t}/`))) {
              resetEditor();
            }
            state.selectedPaths.clear();
            toast(`Deleted ${deletedCount} file${deletedCount === 1 ? '' : 's'} in 1 commit`, 'ok');
            await loadDirectory(state.currentPath);
            if (onRepoMutated) await onRepoMutated();
          } catch (err) {
            toast(err.message || 'Multi-delete failed', 'err');
          } finally {
            setFilesProgress(false);
          }
        },
      },
    ],
  });
}

function promptNewFile() {
  const prefix = state.currentPath ? `${state.currentPath}/` : '';
  openModal({
    title: 'New File',
    bodyHtml: `
      <div class="space-y-3">
        <div>
          <label for="newFilePathInput" class="block text-xs font-medium text-zinc-300 mb-1.5">File path</label>
          <input id="newFilePathInput" type="text" value="${escapeHtml(prefix)}" placeholder="src/notes.md"
            class="w-full min-h-[44px] bg-ink border border-line rounded-xl px-3.5 text-sm font-mono text-zinc-100 focus:outline-none focus:border-accent" />
        </div>
        <div>
          <label for="newFileContentInput" class="block text-xs font-medium text-zinc-300 mb-1.5">Initial content (optional)</label>
          <textarea id="newFileContentInput" rows="4"
            class="w-full bg-ink border border-line rounded-xl p-3 text-xs font-mono text-zinc-100 focus:outline-none focus:border-accent"></textarea>
        </div>
      </div>
    `,
    footerButtons: [
      { label: 'Cancel', onClick: closeModal },
      {
        label: 'Create & Commit',
        className: 'min-h-[44px] px-4 rounded-xl bg-accent hover:bg-emerald-400 text-ink text-sm font-semibold transition',
        onClick: async () => {
          const p = ($('newFilePathInput')?.value || '').trim().replace(/^\/+/, '');
          const body = $('newFileContentInput')?.value || '';
          if (!p) {
            toast('Enter a file path.', 'warn');
            return;
          }
          closeModal();
          setFilesProgress(true, 40, `Creating ${p}...`);
          try {
            const bytes = new TextEncoder().encode(body);
            if (state.demo) {
              const repoKey = state.currentRepo.full_name;
              if (!state.demoFiles[repoKey]) state.demoFiles[repoKey] = {};
              state.demoFiles[repoKey][p] = body;
            } else {
              await atomicPushFiles({
                owner: state.currentRepo.owner.login,
                repo: state.currentRepo.name,
                branch: state.currentBranch,
                files: [{ path: p, bytes }],
                message: `Create ${p}`,
              });
            }
            toast(`Created ${p}`, 'ok');
            await loadDirectory(state.currentPath);
            await openFileInEditor(p);
            if (onRepoMutated) await onRepoMutated();
          } catch (err) {
            toast(err.message || 'Failed to create file', 'err');
          } finally {
            setFilesProgress(false);
          }
        },
      },
    ],
  });
}

async function handleFileOrFolderUpload(fileList, isFolder = false) {
  if (!fileList || !fileList.length || !state.currentRepo) return;
  const prefix = state.currentPath ? `${state.currentPath}/` : '';
  const prepared = [];
  let ignoredCount = 0;

  setFilesProgress(true, 5, isFolder ? 'Scanning folder...' : 'Reading files...');
  try {
    const arr = Array.from(fileList);
    for (let i = 0; i < arr.length; i++) {
      const f = arr[i];
      const relRaw = isFolder && f.webkitRelativePath ? f.webkitRelativePath : f.name;
      const cleanRel = relRaw.replace(/\\/g, '/').replace(/^\/+/, '');
      if (shouldIgnoreUploadPath(cleanRel)) {
        ignoredCount += 1;
        continue;
      }
      const targetPath = `${prefix}${cleanRel}`;
      const buf = await f.arrayBuffer();
      prepared.push({ path: targetPath, bytes: new Uint8Array(buf) });
      setFilesProgress(5 + Math.round(((i + 1) / arr.length) * 25), `Reading ${cleanRel} (${i + 1}/${arr.length})`);
    }

    if (!prepared.length) {
      toast('No valid files found (system/git metadata files were ignored).', 'warn');
      return;
    }

    if (state.demo) {
      const repoKey = state.currentRepo.full_name;
      if (!state.demoFiles[repoKey]) state.demoFiles[repoKey] = {};
      prepared.forEach((pf) => {
        state.demoFiles[repoKey][pf.path] = pf.bytes;
      });
      toast(
        `Uploaded ${prepared.length} file${prepared.length === 1 ? '' : 's'}${ignoredCount ? ` (${ignoredCount} junk ignored)` : ''}`,
        'ok'
      );
    } else {
      const res = await atomicPushFiles({
        owner: state.currentRepo.owner.login,
        repo: state.currentRepo.name,
        branch: state.currentBranch,
        files: prepared,
        message: isFolder
          ? `Upload folder (${prepared.length} files)`
          : `Upload ${prepared.length} file${prepared.length === 1 ? '' : 's'}`,
        onProgress: (pct, label) => setFilesProgress(true, 30 + pct * 0.7, label),
      });
      const parts = [];
      if (res.uploadedCount) parts.push(`${res.uploadedCount} uploaded`);
      if (res.modeUpdatedCount) parts.push(`${res.modeUpdatedCount} permissions fixed`);
      if (res.skippedCount) parts.push(`${res.skippedCount} unchanged skipped`);
      if (ignoredCount) parts.push(`${ignoredCount} junk ignored`);
      toast(parts.join(' · ') || 'Already up to date', res.noChanges ? 'info' : 'ok');
    }

    await loadDirectory(state.currentPath);
    if (onRepoMutated) await onRepoMutated();
  } catch (err) {
    toast(err.message || 'Upload failed', 'err');
  } finally {
    setFilesProgress(false);
  }
}

async function handleInlineZipExtract(zipFile) {
  if (!zipFile || !state.currentRepo) return;
  const prefix = state.currentPath ? `${state.currentPath}/` : '';
  setFilesProgress(true, 10, `Opening ${zipFile.name}...`);
  try {
    const zip = await JSZip.loadAsync(zipFile);
    const files = [];
    const entries = Object.values(zip.files).filter((e) => !e.dir);
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const clean = entry.name.replace(/\\/g, '/').replace(/^\/+/, '');
      if (shouldIgnoreUploadPath(clean)) continue;
      const bytes = await entry.async('uint8array');
      files.push({ path: `${prefix}${clean}`, bytes });
      setFilesProgress(10 + Math.round(((i + 1) / Math.max(entries.length, 1)) * 25), `Extracting ${clean}`);
    }
    if (!files.length) {
      toast('ZIP archive contained no extractable files.', 'warn');
      return;
    }
    if (state.demo) {
      const repoKey = state.currentRepo.full_name;
      if (!state.demoFiles[repoKey]) state.demoFiles[repoKey] = {};
      files.forEach((f) => (state.demoFiles[repoKey][f.path] = f.bytes));
      toast(`Extracted ${files.length} files`, 'ok');
    } else {
      const res = await atomicPushFiles({
        owner: state.currentRepo.owner.login,
        repo: state.currentRepo.name,
        branch: state.currentBranch,
        files,
        message: `Extract ${zipFile.name}`,
        onProgress: (pct, label) => setFilesProgress(true, 35 + pct * 0.65, label),
      });
      toast(`Extracted: ${res.uploadedCount} uploaded · ${res.skippedCount} skipped`, 'ok');
    }
    await loadDirectory(state.currentPath);
    if (onRepoMutated) await onRepoMutated();
  } catch (err) {
    toast(err.message || 'ZIP extraction failed', 'err');
  } finally {
    setFilesProgress(false);
  }
}

function stripSingleRootFolder(paths) {
  if (!paths.length) return '';
  const firstSeg = paths[0].split('/')[0];
  if (!firstSeg) return '';
  return paths.every((p) => p.startsWith(`${firstSeg}/`)) ? `${firstSeg}/` : '';
}

function promptExtractInRepoZip(zipPath) {
  if (!state.currentRepo) return;
  const zipName = zipPath.split('/').pop() || zipPath;
  const targetDir = state.currentPath || '(repo root)';
  openModal({
    title: `Extract ${zipName}`,
    bodyHtml: `
      <div class="space-y-3">
        <p class="text-xs text-zinc-400 leading-relaxed">
          Unpacks <code class="font-mono text-zinc-100">${escapeHtml(zipPath)}</code> into <code class="font-mono text-zinc-100">${escapeHtml(targetDir)}</code> on <code class="font-mono text-zinc-100">${escapeHtml(state.currentBranch)}</code> in one atomic commit, automatically fixing <code class="font-mono text-zinc-200">gradlew</code> permissions.
        </p>
        <div class="divide-y divide-line border border-line rounded-xl overflow-hidden bg-ink">
          <label class="flex items-center justify-between px-3.5 min-h-[48px] cursor-pointer">
            <span class="text-sm text-zinc-200">Strip single root folder</span>
            <input id="extStripRootChk" type="checkbox" checked class="w-5 h-5 accent-emerald-500 rounded" />
          </label>
          <label class="flex items-center justify-between px-3.5 min-h-[48px] cursor-pointer">
            <span class="text-sm text-zinc-200">Delete .zip file after extracting</span>
            <input id="extDeleteZipChk" type="checkbox" checked class="w-5 h-5 accent-emerald-500 rounded" />
          </label>
          <label class="flex items-center justify-between px-3.5 min-h-[48px] cursor-pointer">
            <span class="text-sm text-red-300">Wipe &amp; replace existing branch files</span>
            <input id="extWipeChk" type="checkbox" class="w-5 h-5 accent-red-500 rounded" />
          </label>
        </div>
      </div>
    `,
    footerButtons: [
      { label: 'Cancel', onClick: closeModal },
      {
        label: 'Extract Now',
        className: 'min-h-[44px] px-4 rounded-xl bg-accent hover:bg-emerald-400 text-ink text-sm font-semibold transition',
        onClick: async () => {
          const stripRoot = Boolean($('extStripRootChk')?.checked);
          const deleteZipAfter = Boolean($('extDeleteZipChk')?.checked);
          const wipeExisting = Boolean($('extWipeChk')?.checked);
          closeModal();
          await extractInRepoZip(zipPath, { stripRoot, deleteZipAfter, wipeExisting });
        },
      },
    ],
  });
}

async function extractInRepoZip(zipPath, { stripRoot = true, deleteZipAfter = true, wipeExisting = false } = {}) {
  if (!state.currentRepo) return;
  const prefix = !wipeExisting && state.currentPath ? `${state.currentPath}/` : '';
  setFilesProgress(true, 8, `Downloading ${zipPath}...`);
  try {
    let rawBytes;
    if (state.demo) {
      const val = (state.demoFiles[state.currentRepo.full_name] || {})[zipPath];
      rawBytes = val instanceof Uint8Array ? val : new TextEncoder().encode(String(val || ''));
    } else {
      const owner = state.currentRepo.owner.login;
      const repo = state.currentRepo.name;
      const meta = await ghFetch(
        `/repos/${owner}/${repo}/contents/${encodeGitHubPath(zipPath)}?ref=${encodeURIComponent(state.currentBranch)}`
      );
      if (meta.content && meta.encoding === 'base64') {
        rawBytes = b64DecodeBytes(meta.content);
      } else {
        const blob = await ghFetch(`/repos/${owner}/${repo}/git/blobs/${meta.sha}`, { timeoutMs: 45000 });
        rawBytes = b64DecodeBytes(blob.content || '');
      }
    }

    setFilesProgress(true, 20, `Unpacking ${zipPath}...`);
    const zip = await JSZip.loadAsync(rawBytes);
    const rawEntries = [];
    for (const entry of Object.values(zip.files)) {
      if (entry.dir) continue;
      const clean = entry.name.replace(/\\/g, '/').replace(/^\/+/, '');
      if (shouldIgnoreUploadPath(clean)) continue;
      rawEntries.push({ clean, entry });
    }

    if (!rawEntries.length) {
      toast('ZIP archive contained no extractable files.', 'warn');
      return;
    }

    const rootPrefix = stripRoot ? stripSingleRootFolder(rawEntries.map((r) => r.clean)) : '';
    const files = [];
    for (let i = 0; i < rawEntries.length; i++) {
      const { clean, entry } = rawEntries[i];
      const rel = rootPrefix && clean.startsWith(rootPrefix) ? clean.slice(rootPrefix.length) : clean;
      if (!rel || shouldIgnoreUploadPath(rel)) continue;
      const bytes = await entry.async('uint8array');
      files.push({ path: `${prefix}${rel}`, bytes });
      setFilesProgress(true, 20 + Math.round(((i + 1) / rawEntries.length) * 20), `Reading ${rel}`);
    }

    if (!files.length) {
      toast('No valid files remained after filtering ZIP paths.', 'warn');
      return;
    }

    if (state.demo) {
      const repoKey = state.currentRepo.full_name;
      if (wipeExisting || !state.demoFiles[repoKey]) state.demoFiles[repoKey] = {};
      files.forEach((f) => (state.demoFiles[repoKey][f.path] = f.bytes));
      if (deleteZipAfter && !wipeExisting) delete state.demoFiles[repoKey][zipPath];
      toast(`Extracted ${files.length} files${deleteZipAfter ? ' & removed ZIP' : ''}`, 'ok');
    } else {
      const res = await atomicPushFiles({
        owner: state.currentRepo.owner.login,
        repo: state.currentRepo.name,
        branch: state.currentBranch,
        files,
        deletePaths: deleteZipAfter && !wipeExisting ? [zipPath] : [],
        wipeExisting,
        message: `Extract ${zipPath}${deleteZipAfter ? ' and remove archive' : ''}`,
        onProgress: (pct, label) => setFilesProgress(true, 40 + pct * 0.6, label),
      });
      const parts = [`${res.uploadedCount} extracted`];
      if (res.modeUpdatedCount) parts.push(`${res.modeUpdatedCount} permissions fixed`);
      if (res.skippedCount) parts.push(`${res.skippedCount} skipped`);
      if (deleteZipAfter) parts.push('ZIP removed');
      toast(parts.join(' · '), 'ok');
    }

    resetEditor();
    await loadDirectory(wipeExisting ? '' : state.currentPath);
    if (onRepoMutated) await onRepoMutated();
  } catch (err) {
    toast(err.message || 'Could not extract in-repo ZIP', 'err');
  } finally {
    setFilesProgress(false);
  }
}

/**
 * Exports the ENTIRE branch as a ZIP archive (no 60-file cap!) with live progress.
 */
export async function exportBranchZip() {
  if (!state.currentRepo) return;
  const repoName = state.currentRepo.name;
  const branch = state.currentBranch;
  setFilesProgress(true, 5, 'Listing all branch files...');

  try {
    const zip = new JSZip();

    if (state.demo) {
      const repoFiles = state.demoFiles[state.currentRepo.full_name] || {};
      const entries = Object.entries(repoFiles);
      entries.forEach(([p, val], idx) => {
        zip.file(p, val instanceof Uint8Array ? val : String(val));
        setFilesProgress(true, 10 + Math.round(((idx + 1) / Math.max(entries.length, 1)) * 75), `Adding ${p}`);
      });
    } else {
      const owner = state.currentRepo.owner.login;
      const treeState = await fetchBranchTree(owner, repoName, branch);
      if (treeState.isEmpty) {
        toast('Repository is empty; nothing to export.', 'warn');
        setFilesProgress(false);
        return;
      }
      const blobs = treeState.entries.filter((e) => e.type === 'blob');
      if (!blobs.length) {
        toast('No files found in branch.', 'warn');
        setFilesProgress(false);
        return;
      }

      const total = blobs.length;
      let done = 0;
      const concurrency = 5;

      for (let i = 0; i < total; i += concurrency) {
        const batch = blobs.slice(i, i + concurrency);
        await Promise.all(
          batch.map(async (entry) => {
            const blobData = await ghFetch(`/repos/${owner}/${repoName}/git/blobs/${entry.sha}`, { timeoutMs: 45000 });
            const bytes = b64DecodeBytes(blobData.content || '');
            zip.file(entry.path, bytes, {
              unixPermissions: entry.mode === '100755' ? '755' : '644',
            });
            done += 1;
            setFilesProgress(true, 10 + Math.round((done / total) * 75), `Fetching ${done}/${total}: ${entry.path}`);
          })
        );
      }
    }

    setFilesProgress(true, 90, 'Compressing ZIP archive...');
    const outBlob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE' });
    triggerBlobDownload(outBlob, `${repoName}-${branch}.zip`);
    toast(`Exported full branch (${branch}) as ZIP`, 'ok');
  } catch (err) {
    toast(err.message || 'Export Branch ZIP failed', 'err');
  } finally {
    setFilesProgress(false);
  }
}

function openExplorerActionsModal() {
  if (!state.currentRepo) {
    toast('Select a repository first.', 'warn');
    return;
  }
  openModal({
    title: 'Add or Export Files',
    bodyHtml: `
      <div class="space-y-2">
        <button id="actNewFileBtn" type="button" class="w-full min-h-[44px] px-3.5 rounded-xl bg-ink hover:bg-elevated border border-line text-left text-sm text-zinc-100 flex items-center gap-3">
          <i data-lucide="file-plus" class="w-4 h-4 text-accent"></i><span>New File</span>
        </button>
        <button id="actUploadFilesBtn" type="button" class="w-full min-h-[44px] px-3.5 rounded-xl bg-ink hover:bg-elevated border border-line text-left text-sm text-zinc-100 flex items-center gap-3">
          <i data-lucide="upload" class="w-4 h-4 text-accent"></i><span>Upload Files</span>
        </button>
        <button id="actUploadFolderBtn" type="button" class="w-full min-h-[44px] px-3.5 rounded-xl bg-ink hover:bg-elevated border border-line text-left text-sm text-zinc-100 flex items-center gap-3">
          <i data-lucide="folder-up" class="w-4 h-4 text-accent"></i><span>Upload Folder (auto-filters .git &amp; .DS_Store)</span>
        </button>
        <button id="actInlineZipBtn" type="button" class="w-full min-h-[44px] px-3.5 rounded-xl bg-ink hover:bg-elevated border border-line text-left text-sm text-zinc-100 flex items-center gap-3">
          <i data-lucide="file-archive" class="w-4 h-4 text-accent"></i><span>Add &amp; Extract ZIP Here</span>
        </button>
        <button id="actExportZipBtn" type="button" class="w-full min-h-[44px] px-3.5 rounded-xl bg-ink hover:bg-elevated border border-line text-left text-sm text-zinc-100 flex items-center gap-3">
          <i data-lucide="download" class="w-4 h-4 text-accent"></i><span>Export Full Branch as ZIP</span>
        </button>
      </div>
    `,
  });

  $('actNewFileBtn')?.addEventListener('click', () => {
    closeModal();
    promptNewFile();
  });
  $('actUploadFilesBtn')?.addEventListener('click', () => {
    closeModal();
    $('uploadFilesInput').value = '';
    $('uploadFilesInput').click();
  });
  $('actUploadFolderBtn')?.addEventListener('click', () => {
    closeModal();
    $('uploadFolderInput').value = '';
    $('uploadFolderInput').click();
  });
  $('actInlineZipBtn')?.addEventListener('click', () => {
    closeModal();
    $('inlineZipInput').value = '';
    $('inlineZipInput').click();
  });
  $('actExportZipBtn')?.addEventListener('click', () => {
    closeModal();
    exportBranchZip();
  });
}

export function initFiles() {
  $('fileFilterInput').addEventListener('input', renderFileList);
  $('refreshFilesBtn')?.addEventListener('click', () => loadDirectory(state.currentPath));
  $('explorerActionsBtn').addEventListener('click', openExplorerActionsModal);
  $('deleteSelectedBtn').addEventListener('click', deleteSelectedAtomically);

  $('selectAllFilesChk').addEventListener('change', (e) => {
    const visible = getFilteredItems();
    if (e.target.checked) {
      visible.forEach((it) => state.selectedPaths.add(it.path));
    } else {
      visible.forEach((it) => state.selectedPaths.delete(it.path));
    }
    renderFileList();
  });

  $('uploadFilesInput').addEventListener('change', (e) => {
    handleFileOrFolderUpload(e.target.files, false);
  });
  $('uploadFolderInput').addEventListener('change', (e) => {
    handleFileOrFolderUpload(e.target.files, true);
  });
  $('inlineZipInput').addEventListener('change', (e) => {
    const f = e.target.files?.[0];
    if (f) handleInlineZipExtract(f);
  });
}
