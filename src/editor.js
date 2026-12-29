// File editor: >1MB Git Blob loading, binary file protection, unsaved-edit warnings,
// accurate wrapped line-number gutter, Find & Replace, Markdown preview, atomic commit/rename/delete.

import { state, hasUnsavedChanges, isStaleContext } from './state.js';
import {
  ghFetch,
  encodeGitHubPath,
  b64DecodeBytes,
  isBinaryBytes,
  atomicPushFiles,
  atomicDeletePaths,
  atomicRenameFile,
} from './api.js';
import {
  $,
  escapeHtml,
  toast,
  openModal,
  closeModal,
  confirmUnsavedDiscard,
  triggerBlobDownload,
  formatBytes,
  hydrateIcons,
} from './ui.js';

let onFilesChanged = null;
let gutterMirror = null;
let binaryPreviewUrl = null;

function clearBinaryPreview() {
  if (binaryPreviewUrl) {
    URL.revokeObjectURL(binaryPreviewUrl);
    binaryPreviewUrl = null;
  }
  const img = $('binaryImagePreview');
  const iconBox = $('binaryIconBox');
  if (img) {
    img.src = '';
    img.classList.add('hidden');
  }
  if (iconBox) iconBox.classList.remove('hidden');
}

export function setEditorCallbacks({ filesChanged } = {}) {
  onFilesChanged = filesChanged || null;
}

function showMobileEditor(show) {
  if (window.innerWidth >= 1024) {
    $('explorerPane').classList.remove('hidden');
    $('editorPane').classList.remove('hidden');
    return;
  }
  if (show) {
    $('explorerPane').classList.add('hidden');
    $('editorPane').classList.remove('hidden');
    $('editorPane').classList.add('flex');
  } else {
    $('editorPane').classList.add('hidden');
    $('explorerPane').classList.remove('hidden');
  }
}

function getMirrorEl(editorEl) {
  if (!gutterMirror) {
    gutterMirror = document.createElement('div');
    gutterMirror.setAttribute('aria-hidden', 'true');
    gutterMirror.style.position = 'fixed';
    gutterMirror.style.top = '-99999px';
    gutterMirror.style.left = '-99999px';
    gutterMirror.style.visibility = 'hidden';
    gutterMirror.style.pointerEvents = 'none';
    gutterMirror.style.boxSizing = 'border-box';
    gutterMirror.style.overflowWrap = 'anywhere';
    gutterMirror.style.wordBreak = 'break-word';
    gutterMirror.style.whiteSpace = 'pre-wrap';
    document.body.appendChild(gutterMirror);
  }
  const cs = window.getComputedStyle(editorEl);
  gutterMirror.style.fontFamily = cs.fontFamily;
  gutterMirror.style.fontSize = cs.fontSize;
  gutterMirror.style.lineHeight = cs.lineHeight;
  gutterMirror.style.letterSpacing = cs.letterSpacing;
  gutterMirror.style.tabSize = cs.tabSize || '2';
  gutterMirror.style.paddingLeft = cs.paddingLeft;
  gutterMirror.style.paddingRight = cs.paddingRight;
  gutterMirror.style.paddingTop = '0px';
  gutterMirror.style.paddingBottom = '0px';
  // Match exact inner content width of textarea (clientWidth excludes vertical scrollbar)
  gutterMirror.style.width = `${Math.max(editorEl.clientWidth, 60)}px`;
  return gutterMirror;
}

export function updateLineGutter() {
  const editorEl = $('codeEditor');
  const gutterEl = $('lineGutter');
  if (!editorEl || !gutterEl) return;

  const text = editorEl.value || '';
  const lines = text.split('\n');

  if (!state.wordWrap || editorEl.clientWidth <= 0) {
    const nums = new Array(lines.length);
    for (let i = 0; i < lines.length; i++) nums[i] = String(i + 1);
    gutterEl.textContent = nums.join('\n');
    gutterEl.scrollTop = editorEl.scrollTop;
    return;
  }

  // Accurate wrapped visual-line calculation
  const mirror = getMirrorEl(editorEl);
  const cs = window.getComputedStyle(editorEl);
  const lineHeightPx = parseFloat(cs.lineHeight) || 20.8;

  // Fast path for huge files (>4000 lines): estimate by character width to avoid layout jank
  if (lines.length > 4000) {
    mirror.textContent = 'MMMMMMMMMM';
    const charW = Math.max(mirror.getBoundingClientRect().width / 10, 7);
    const padL = parseFloat(cs.paddingLeft) || 12;
    const padR = parseFloat(cs.paddingRight) || 12;
    const cols = Math.max(10, Math.floor((editorEl.clientWidth - padL - padR) / charW));
    const out = [];
    for (let i = 0; i < lines.length; i++) {
      const wraps = Math.max(1, Math.ceil((lines[i].length || 1) / cols));
      out.push(String(i + 1));
      for (let w = 1; w < wraps; w++) out.push('');
    }
    gutterEl.textContent = out.join('\n');
    gutterEl.scrollTop = editorEl.scrollTop;
    return;
  }

  // Exact DOM measurement for normal files
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const lineText = lines[i];
    if (lineText.length === 0) {
      out.push(String(i + 1));
      continue;
    }
    mirror.textContent = lineText;
    const h = mirror.getBoundingClientRect().height;
    const visualRows = Math.max(1, Math.round(h / lineHeightPx));
    out.push(String(i + 1));
    for (let r = 1; r < visualRows; r++) out.push('');
  }
  gutterEl.textContent = out.join('\n');
  gutterEl.scrollTop = editorEl.scrollTop;
}

export function updateDirtyUI() {
  const dirty = hasUnsavedChanges();
  const badge = $('unsavedBadge');
  const btn = $('commitFileBtn');
  if (badge) badge.classList.toggle('hidden', !dirty);
  if (btn) {
    btn.disabled = !state.openFile || state.openFile.isBinary || !dirty;
  }
}

export function resetEditor() {
  clearBinaryPreview();
  state.openFile = null;
  state.mdPreview = false;
  $('editorFilePath').textContent = 'No file selected';
  $('unsavedBadge').classList.add('hidden');
  $('commitFileBtn').disabled = true;
  $('codeEditor').value = '';
  $('codeEditor').disabled = true;
  $('codeEditor').classList.remove('hidden');
  $('lineGutter').classList.remove('hidden');
  $('binaryNoticePane').classList.add('hidden');
  $('mdPreviewPane').classList.add('hidden');
  $('findReplaceBar').classList.add('hidden');
  updateLineGutter();
  showMobileEditor(false);
}

function renderMarkdownSimple(md) {
  let html = escapeHtml(md || '');
  html = html.replace(/```[\s\S]*?```/g, (m) => {
    const code = m.replace(/^```[^\n]*\n?/, '').replace(/```$/, '');
    return `<pre class="bg-panel border border-line rounded-xl p-3 my-3 overflow-x-auto text-xs font-mono text-zinc-100">${code}</pre>`;
  });
  html = html.replace(/^### (.+)$/gm, '<h3 class="text-base font-semibold text-zinc-100 mt-4 mb-1.5">$1</h3>');
  html = html.replace(/^## (.+)$/gm, '<h2 class="text-lg font-semibold text-zinc-100 mt-5 mb-2 border-b border-line pb-1">$1</h2>');
  html = html.replace(/^# (.+)$/gm, '<h1 class="text-xl font-bold text-zinc-50 mt-2 mb-3">$1</h1>');
  html = html.replace(/\*\*(.+?)\*\*/g, '<strong class="font-semibold text-zinc-50">$1</strong>');
  html = html.replace(/`([^`]+)`/g, '<code class="px-1.5 py-0.5 rounded bg-panel border border-line font-mono text-xs text-accent">$1</code>');
  html = html.replace(/^- (.+)$/gm, '<li class="ml-4 list-disc text-zinc-300">$1</li>');
  html = html.replace(/\n\n/g, '</p><p class="my-2">');
  return `<div class="space-y-2"><p class="my-2">${html}</p></div>`;
}

export async function openFileInEditor(filePath, fileMeta = null) {
  if (hasUnsavedChanges()) {
    const ok = await confirmUnsavedDiscard(`open "${filePath}"`);
    if (!ok) return;
  }

  const epoch = state.contextEpoch;
  $('editorFilePath').textContent = `Loading ${filePath}...`;
  $('codeEditor').disabled = true;
  $('commitFileBtn').disabled = true;
  $('binaryNoticePane').classList.add('hidden');
  $('mdPreviewPane').classList.add('hidden');
  state.mdPreview = false;
  showMobileEditor(true);

  try {
    let rawBytes;
    let sha = fileMeta?.sha || null;
    let size = fileMeta?.size || 0;

    if (state.demo) {
      const repoFiles = state.demoFiles[state.currentRepo.full_name] || {};
      const val = repoFiles[filePath];
      if (val === undefined) throw new Error(`File "${filePath}" not found in demo workspace.`);
      if (val instanceof Uint8Array) {
        rawBytes = val;
      } else {
        rawBytes = new TextEncoder().encode(String(val));
      }
      sha = `demo-${filePath}`;
      size = rawBytes.byteLength;
    } else {
      const owner = state.currentRepo.owner.login;
      const repo = state.currentRepo.name;
      const branch = state.currentBranch;

      // Always fetch metadata first, then fall back to Git Blob API when >1MB or content missing
      const meta = await ghFetch(
        `/repos/${owner}/${repo}/contents/${encodeGitHubPath(filePath)}?ref=${encodeURIComponent(branch)}`
      );
      if (isStaleContext(epoch)) return;

      sha = meta.sha;
      size = Number(meta.size) || 0;

      if (meta.content && meta.encoding === 'base64') {
        rawBytes = b64DecodeBytes(meta.content);
      } else if (sha) {
        // Files over 1 MB return empty content in Contents API — load via Git Blob API
        const blob = await ghFetch(`/repos/${owner}/${repo}/git/blobs/${sha}`, { timeoutMs: 45000 });
        if (isStaleContext(epoch)) return;
        rawBytes = b64DecodeBytes(blob.content || '');
        size = Number(blob.size) || rawBytes.byteLength;
      } else {
        throw new Error('Could not read file contents from GitHub.');
      }
    }

    if (isStaleContext(epoch)) return;

    const binary = isBinaryBytes(rawBytes, filePath);
    $('editorFilePath').textContent = filePath;

    if (binary) {
      state.openFile = {
        path: filePath,
        sha,
        size,
        isBinary: true,
        rawBytes,
        content: '',
        originalContent: '',
      };
      $('codeEditor').classList.add('hidden');
      $('lineGutter').classList.add('hidden');
      clearBinaryPreview();
      const imgMatch = filePath.match(/\.(png|jpe?g|gif|webp|bmp|ico)$/i);
      if (imgMatch && rawBytes.byteLength > 0) {
        const mime = imgMatch[1].toLowerCase() === 'jpg' ? 'image/jpeg' : `image/${imgMatch[1].toLowerCase()}`;
        binaryPreviewUrl = URL.createObjectURL(new Blob([rawBytes], { type: mime }));
        const imgEl = $('binaryImagePreview');
        if (imgEl) {
          imgEl.src = binaryPreviewUrl;
          imgEl.classList.remove('hidden');
          $('binaryIconBox')?.classList.add('hidden');
        }
      }
      $('binaryNoticePane').classList.remove('hidden');
      $('binaryFileTitle').textContent = filePath.split('/').pop();
      $('binaryFileMeta').textContent = `${formatBytes(size)} · Binary file (read-only to prevent corruption). You can download, rename, or delete it.`;
      updateDirtyUI();
      hydrateIcons();
      return;
    }

    const decoded = new TextDecoder('utf-8', { fatal: false }).decode(rawBytes);
    state.openFile = {
      path: filePath,
      sha,
      size,
      isBinary: false,
      rawBytes,
      content: decoded,
      originalContent: decoded,
    };

    $('binaryNoticePane').classList.add('hidden');
    $('codeEditor').classList.remove('hidden');
    $('lineGutter').classList.remove('hidden');
    $('codeEditor').disabled = false;
    $('codeEditor').value = decoded;
    updateLineGutter();
    updateDirtyUI();
  } catch (err) {
    if (isStaleContext(epoch)) return;
    $('editorFilePath').textContent = 'Failed to open file';
    toast(err.message || 'Failed to load file', 'err');
  }
}

export async function commitCurrentFile() {
  if (!state.openFile || state.openFile.isBinary) return;
  if (!hasUnsavedChanges()) {
    toast('No unsaved changes to commit.', 'info');
    return;
  }

  const filePath = state.openFile.path;
  const content = state.openFile.content;

  openModal({
    title: 'Commit Changes',
    bodyHtml: `
      <div class="space-y-3">
        <div class="text-xs font-mono text-zinc-400">File: <span class="text-zinc-100">${escapeHtml(filePath)}</span></div>
        <div>
          <label for="commitMsgInput" class="block text-xs font-medium text-zinc-300 mb-1.5">Commit message</label>
          <input id="commitMsgInput" type="text" value="Update ${escapeHtml(filePath)}"
            class="w-full min-h-[44px] bg-ink border border-line rounded-xl px-3.5 text-sm font-mono text-zinc-100 focus:outline-none focus:border-accent" />
        </div>
      </div>
    `,
    footerButtons: [
      { label: 'Cancel', onClick: closeModal },
      {
        label: 'Commit to ' + state.currentBranch,
        className:
          'min-h-[44px] px-4 rounded-xl bg-accent hover:bg-emerald-400 text-ink text-sm font-semibold transition',
        onClick: async () => {
          const msg = ($('commitMsgInput')?.value || '').trim() || `Update ${filePath}`;
          closeModal();
          await executeCommit(filePath, content, msg);
        },
      },
    ],
  });
}

async function executeCommit(filePath, content, message) {
  const btn = $('commitFileBtn');
  btn.disabled = true;
  try {
    const bytes = new TextEncoder().encode(content);
    if (state.demo) {
      const repoKey = state.currentRepo.full_name;
      if (!state.demoFiles[repoKey]) state.demoFiles[repoKey] = {};
      state.demoFiles[repoKey][filePath] = content;
      if (!state.demoCommits[repoKey]) state.demoCommits[repoKey] = [];
      state.demoCommits[repoKey].unshift({
        sha: Math.random().toString(16).slice(2, 10).padEnd(40, '0'),
        commit: { message, author: { name: 'demo' } },
        files: [{ filename: filePath, additions: 1, deletions: 0, patch: `@@ -1 +1 @@\n+${content.slice(0, 120)}` }],
      });
    } else {
      const owner = state.currentRepo.owner.login;
      const repo = state.currentRepo.name;
      await atomicPushFiles({
        owner,
        repo,
        branch: state.currentBranch,
        files: [{ path: filePath, bytes }],
        message,
      });
    }

    if (state.openFile && state.openFile.path === filePath) {
      state.openFile.originalContent = content;
      state.openFile.rawBytes = bytes;
      state.openFile.size = bytes.byteLength;
    }
    updateDirtyUI();
    toast(`Committed ${filePath}`, 'ok');
    if (onFilesChanged) await onFilesChanged();
  } catch (err) {
    toast(err.message || 'Commit failed', 'err');
    updateDirtyUI();
  }
}

export function promptRenameOpenFile() {
  if (!state.openFile) return;
  const oldPath = state.openFile.path;

  openModal({
    title: 'Rename / Move File',
    bodyHtml: `
      <div class="space-y-3">
        <p class="text-xs text-zinc-400">Moves the file in a single atomic commit without altering its bytes.</p>
        <div>
          <label for="renamePathInput" class="block text-xs font-medium text-zinc-300 mb-1.5">New path</label>
          <input id="renamePathInput" type="text" value="${escapeHtml(oldPath)}"
            class="w-full min-h-[44px] bg-ink border border-line rounded-xl px-3.5 text-sm font-mono text-zinc-100 focus:outline-none focus:border-accent" />
        </div>
      </div>
    `,
    footerButtons: [
      { label: 'Cancel', onClick: closeModal },
      {
        label: 'Rename',
        className: 'min-h-[44px] px-4 rounded-xl bg-accent hover:bg-emerald-400 text-ink text-sm font-semibold transition',
        onClick: async () => {
          const newPath = ($('renamePathInput')?.value || '').trim().replace(/^\/+/, '');
          if (!newPath || newPath === oldPath) {
            toast('Enter a different destination path.', 'warn');
            return;
          }
          closeModal();
          try {
            if (state.demo) {
              const repoFiles = state.demoFiles[state.currentRepo.full_name] || {};
              if (repoFiles[newPath] !== undefined) {
                throw new Error(`Destination "${newPath}" already exists.`);
              }
              repoFiles[newPath] = repoFiles[oldPath];
              delete repoFiles[oldPath];
            } else {
              await atomicRenameFile({
                owner: state.currentRepo.owner.login,
                repo: state.currentRepo.name,
                branch: state.currentBranch,
                oldPath,
                newPath,
              });
            }
            state.openFile.path = newPath;
            $('editorFilePath').textContent = newPath;
            toast(`Renamed to ${newPath} (1 commit)`, 'ok');
            if (onFilesChanged) await onFilesChanged();
          } catch (err) {
            toast(err.message || 'Rename failed', 'err');
          }
        },
      },
    ],
  });
}

export function promptDeleteOpenFile() {
  if (!state.openFile) return;
  const targetPath = state.openFile.path;

  openModal({
    title: 'Delete File',
    bodyHtml: `<p class="text-sm text-zinc-300">Permanently delete <code class="font-mono text-zinc-100">${escapeHtml(targetPath)}</code> from branch <code class="font-mono text-zinc-100">${escapeHtml(state.currentBranch)}</code>?</p>`,
    footerButtons: [
      { label: 'Cancel', onClick: closeModal },
      {
        label: 'Delete File',
        className: 'min-h-[44px] px-4 rounded-xl bg-red-950 border border-red-700 text-red-100 text-sm font-semibold hover:bg-red-900 transition',
        onClick: async () => {
          closeModal();
          try {
            if (state.demo) {
              const repoFiles = state.demoFiles[state.currentRepo.full_name] || {};
              if (repoFiles[targetPath] === undefined) {
                throw new Error(`File "${targetPath}" not found.`);
              }
              delete repoFiles[targetPath];
            } else {
              await atomicDeletePaths({
                owner: state.currentRepo.owner.login,
                repo: state.currentRepo.name,
                branch: state.currentBranch,
                paths: [targetPath],
              });
            }
            resetEditor();
            toast(`Deleted ${targetPath}`, 'ok');
            if (onFilesChanged) await onFilesChanged();
          } catch (err) {
            toast(err.message || 'Delete failed', 'err');
          }
        },
      },
    ],
  });
}

export function downloadOpenFile() {
  if (!state.openFile) return;
  const filename = state.openFile.path.split('/').pop() || 'file';
  const blob = state.openFile.isBinary
    ? new Blob([state.openFile.rawBytes], { type: 'application/octet-stream' })
    : new Blob([state.openFile.content], { type: 'text/plain;charset=utf-8' });
  triggerBlobDownload(blob, filename);
  toast(`Downloaded ${filename}`, 'ok');
}

function toggleWordWrap() {
  state.wordWrap = !state.wordWrap;
  const ed = $('codeEditor');
  ed.classList.toggle('editor-wrap', state.wordWrap);
  ed.classList.toggle('editor-nowrap', !state.wordWrap);
  updateLineGutter();
  toast(`Word wrap ${state.wordWrap ? 'on' : 'off'}`, 'info');
}

function toggleMarkdownPreview() {
  if (!state.openFile || state.openFile.isBinary) return;
  state.mdPreview = !state.mdPreview;
  if (state.mdPreview) {
    $('mdPreviewPane').innerHTML = renderMarkdownSimple(state.openFile.content);
    $('mdPreviewPane').classList.remove('hidden');
    $('codeEditor').classList.add('hidden');
    $('lineGutter').classList.add('hidden');
  } else {
    $('mdPreviewPane').classList.add('hidden');
    $('codeEditor').classList.remove('hidden');
    $('lineGutter').classList.remove('hidden');
    updateLineGutter();
  }
}

function openEditorOptionsMenu() {
  if (!state.openFile) {
    toast('Open a file first.', 'info');
    return;
  }
  const isBin = state.openFile.isBinary;
  const isMd = /\.md$/i.test(state.openFile.path);
  openModal({
    title: 'File Actions',
    bodyHtml: `
      <div class="space-y-2">
        ${
          !isBin
            ? `
          <button id="optFindBtn" type="button" class="w-full min-h-[44px] px-3.5 rounded-xl bg-ink hover:bg-elevated border border-line text-left text-sm text-zinc-100 flex items-center gap-3">
            <i data-lucide="search" class="w-4 h-4 text-zinc-400"></i><span>Find &amp; Replace (Ctrl+F)</span>
          </button>
          <button id="optWrapBtn" type="button" class="w-full min-h-[44px] px-3.5 rounded-xl bg-ink hover:bg-elevated border border-line text-left text-sm text-zinc-100 flex items-center gap-3">
            <i data-lucide="wrap-text" class="w-4 h-4 text-zinc-400"></i><span>Word Wrap: ${state.wordWrap ? 'On' : 'Off'}</span>
          </button>
          ${
            isMd
              ? `<button id="optMdBtn" type="button" class="w-full min-h-[44px] px-3.5 rounded-xl bg-ink hover:bg-elevated border border-line text-left text-sm text-zinc-100 flex items-center gap-3">
                  <i data-lucide="eye" class="w-4 h-4 text-zinc-400"></i><span>${state.mdPreview ? 'Back to Code' : 'Markdown Preview'}</span>
                </button>`
              : ''
          }
          <button id="optCopyBtn" type="button" class="w-full min-h-[44px] px-3.5 rounded-xl bg-ink hover:bg-elevated border border-line text-left text-sm text-zinc-100 flex items-center gap-3">
            <i data-lucide="copy" class="w-4 h-4 text-zinc-400"></i><span>Copy Code</span>
          </button>
          ${
            hasUnsavedChanges()
              ? `<button id="optDiscardBtn" type="button" class="w-full min-h-[44px] px-3.5 rounded-xl bg-ink hover:bg-elevated border border-amber-700/70 text-left text-sm text-amber-200 flex items-center gap-3">
                  <i data-lucide="refresh-cw" class="w-4 h-4 text-amber-300"></i><span>Discard Unsaved Changes</span>
                </button>`
              : ''
          }
        `
            : ''
        }
        <button id="optDownloadBtn" type="button" class="w-full min-h-[44px] px-3.5 rounded-xl bg-ink hover:bg-elevated border border-line text-left text-sm text-zinc-100 flex items-center gap-3">
          <i data-lucide="download" class="w-4 h-4 text-zinc-400"></i><span>Download File</span>
        </button>
        <button id="optRenameBtn" type="button" class="w-full min-h-[44px] px-3.5 rounded-xl bg-ink hover:bg-elevated border border-line text-left text-sm text-zinc-100 flex items-center gap-3">
          <i data-lucide="pencil" class="w-4 h-4 text-zinc-400"></i><span>Rename / Move (1 Commit)</span>
        </button>
        <button id="optDeleteBtn" type="button" class="w-full min-h-[44px] px-3.5 rounded-xl bg-red-950/60 hover:bg-red-950 border border-red-800 text-left text-sm text-red-200 flex items-center gap-3">
          <i data-lucide="trash-2" class="w-4 h-4 text-red-400"></i><span>Delete File</span>
        </button>
      </div>
    `,
  });

  $('optFindBtn')?.addEventListener('click', () => {
    closeModal();
    $('findReplaceBar').classList.remove('hidden');
    $('findInput').focus();
  });
  $('optWrapBtn')?.addEventListener('click', () => {
    closeModal();
    toggleWordWrap();
  });
  $('optMdBtn')?.addEventListener('click', () => {
    closeModal();
    toggleMarkdownPreview();
  });
  $('optDiscardBtn')?.addEventListener('click', () => {
    closeModal();
    if (!state.openFile || state.openFile.isBinary) return;
    state.openFile.content = state.openFile.originalContent;
    $('codeEditor').value = state.openFile.originalContent;
    updateLineGutter();
    updateDirtyUI();
    toast('Reverted unsaved changes', 'info');
  });
  $('optCopyBtn')?.addEventListener('click', async () => {
    closeModal();
    try {
      await navigator.clipboard.writeText(state.openFile.content);
      toast('Copied to clipboard', 'ok');
    } catch {
      toast('Clipboard permission denied', 'warn');
    }
  });
  $('optDownloadBtn')?.addEventListener('click', () => {
    closeModal();
    downloadOpenFile();
  });
  $('optRenameBtn')?.addEventListener('click', () => {
    closeModal();
    promptRenameOpenFile();
  });
  $('optDeleteBtn')?.addEventListener('click', () => {
    closeModal();
    promptDeleteOpenFile();
  });
}

export function initEditor() {
  const ed = $('codeEditor');
  const gutter = $('lineGutter');

  ed.disabled = true;

  ed.addEventListener('input', () => {
    if (!state.openFile || state.openFile.isBinary) return;
    state.openFile.content = ed.value;
    updateLineGutter();
    updateDirtyUI();
  });

  ed.addEventListener('scroll', () => {
    gutter.scrollTop = ed.scrollTop;
  });

  // Tab inserts 2 spaces
  ed.addEventListener('keydown', (e) => {
    if (e.key === 'Tab') {
      e.preventDefault();
      const start = ed.selectionStart;
      const end = ed.selectionEnd;
      ed.value = ed.value.substring(0, start) + '  ' + ed.value.substring(end);
      ed.selectionStart = ed.selectionEnd = start + 2;
      if (state.openFile) {
        state.openFile.content = ed.value;
        updateLineGutter();
        updateDirtyUI();
      }
    }
  });

  if (typeof ResizeObserver !== 'undefined') {
    const ro = new ResizeObserver(() => {
      if (state.wordWrap) updateLineGutter();
    });
    ro.observe(ed);
  }

  $('commitFileBtn').addEventListener('click', commitCurrentFile);
  $('editorMenuBtn').addEventListener('click', openEditorOptionsMenu);
  $('binaryDownloadBtn').addEventListener('click', downloadOpenFile);

  $('backToFilesBtn').addEventListener('click', () => {
    showMobileEditor(false);
  });

  $('closeFindBtn').addEventListener('click', () => {
    $('findReplaceBar').classList.add('hidden');
  });

  $('replaceAllBtn').addEventListener('click', () => {
    if (!state.openFile || state.openFile.isBinary) return;
    const findVal = $('findInput').value;
    const replaceVal = $('replaceInput').value;
    if (!findVal) {
      toast('Enter text to find.', 'warn');
      return;
    }
    const parts = ed.value.split(findVal);
    const count = parts.length - 1;
    if (count === 0) {
      toast('No matches found.', 'info');
      return;
    }
    ed.value = parts.join(replaceVal);
    state.openFile.content = ed.value;
    updateLineGutter();
    updateDirtyUI();
    toast(`Replaced ${count} match${count === 1 ? '' : 'es'}`, 'ok');
  });

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      if (state.activeTab === 'files' && state.openFile && !state.openFile.isBinary) {
        e.preventDefault();
        commitCurrentFile();
      }
    }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      if (state.activeTab === 'files' && state.openFile && !state.openFile.isBinary) {
        e.preventDefault();
        $('findReplaceBar').classList.remove('hidden');
        $('findInput').focus();
      }
    }
  });
}
