// KyroBot Studio v3 — Main Application Entrypoint (Vite + Vanilla ES Modules)

import './styles.css';
import {
  state,
  sGet,
  sSet,
  sDel,
  cleanupLegacyStreamKeys,
  hasUnsavedChanges,
  nextContextEpoch,
  createInitialDemoFiles,
  createInitialDemoCommits,
} from './state.js';
import { ghFetch, setUnauthorizedHandler } from './api.js';
import {
  $,
  escapeHtml,
  toast,
  openModal,
  closeModal,
  initModalChrome,
  confirmUnsavedDiscard,
  hydrateIcons,
} from './ui.js';
import { initEditor, resetEditor, setEditorCallbacks, updateLineGutter, openFileInEditor } from './editor.js';
import { initFiles, loadDirectory, setFilesCallbacks, exportBranchZip } from './files.js';
import { initDeploy, setDeployCallbacks } from './deploy.js';
import { initBuild, loadBuildTab, stopBuildPolling, setBuildCallbacks } from './build.js';
import { initRepos, loadRepos, switchBranch, openContextSwitcherModal, setReposCallbacks, updateHeaderContextLabels } from './repos.js';

const VALID_TABS = ['files', 'deploy', 'build', 'repos'];

export function switchTab(tabId) {
  const target = VALID_TABS.includes(tabId) ? tabId : 'files';
  state.activeTab = target;

  VALID_TABS.forEach((id) => {
    const panel = $(`tab-${id}`);
    if (panel) panel.classList.toggle('hidden', id !== target);
  });

  document.querySelectorAll('.desk-nav').forEach((btn) => {
    const active = btn.dataset.tab === target;
    btn.classList.toggle('bg-elevated', active);
    btn.classList.toggle('text-zinc-50', active);
    btn.classList.toggle('text-zinc-400', !active);
  });

  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tab === target);
  });

  if (target === 'files' && state.openFile && !state.openFile.isBinary) {
    requestAnimationFrame(updateLineGutter);
  }
  if (target === 'build' && state.currentRepo) {
    loadBuildTab();
  }
}

async function enterApp({ demo = false } = {}) {
  state.demo = demo;
  state.currentRepo = null;
  state.branches = ['main'];
  state.currentBranch = 'main';
  state.currentPath = '';
  state.items = [];
  state.selectedPaths.clear();

  if (demo) {
    state.user = { login: 'demo' };
    state.tokenScopes = null;
    state.demoFiles = createInitialDemoFiles();
    state.demoCommits = createInitialDemoCommits();
    state.demoWorkflowsByRepo = {};
    state.demoRunsByRepo = {};
    state.demoReleasesByRepo = {};
  }

  $('authScreen').classList.add('hidden');
  $('appShell').classList.remove('hidden');

  resetEditor();
  updateHeaderContextLabels();
  switchTab('files');
  hydrateIcons();

  await loadRepos();
}

export async function logout({ skipConfirm = false, reason = '' } = {}) {
  if (!skipConfirm && hasUnsavedChanges()) {
    const ok = await confirmUnsavedDiscard('sign out');
    if (!ok) return;
  }

  stopBuildPolling();
  nextContextEpoch();
  sDel('kyro_gh_token');

  state.token = '';
  state.tokenScopes = null;
  state.demo = false;
  state.user = null;
  state.repos = [];
  state.currentRepo = null;
  state.branches = ['main'];
  state.currentBranch = 'main';
  state.activeTab = 'files';

  resetEditor();
  closeModal();

  $('appShell').classList.add('hidden');
  $('authScreen').classList.remove('hidden');
  $('tokenInput').value = '';

  if (reason) {
    toast(reason, 'warn');
  } else {
    toast('Signed out', 'info');
  }
}

async function connectWithToken(rawToken) {
  const token = String(rawToken || '').trim();
  if (!token) {
    toast('Paste a GitHub Personal Access Token first.', 'warn');
    return;
  }

  const btn = $('connectBtn');
  btn.disabled = true;
  const origHtml = btn.innerHTML;
  btn.textContent = 'Verifying token...';

  try {
    state.token = token;
    const user = await ghFetch('/user', { token, skipUnauthorizedHandler: true });
    state.user = user;
    sSet('kyro_gh_token', token);
    toast(`Signed in as ${user.login}`, 'ok');
    await enterApp({ demo: false });
  } catch (err) {
    state.token = '';
    toast(err.message || 'Invalid GitHub token', 'err');
  } finally {
    btn.disabled = false;
    btn.innerHTML = origHtml;
    hydrateIcons();
  }
}

function openWorkspaceMenu() {
  const modeLabel = state.demo ? 'Demo Workspace' : `GitHub (${state.user?.login || 'connected'})`;
  openModal({
    title: 'Workspace Menu',
    bodyHtml: `
      <div class="space-y-2">
        <div class="px-3.5 py-2.5 rounded-xl bg-ink border border-line text-xs font-mono text-zinc-300 flex items-center justify-between">
          <span>Session</span>
          <span class="text-accent">${escapeHtml(modeLabel)}</span>
        </div>
        <button id="menuRefreshBtn" type="button" class="w-full min-h-[44px] px-3.5 rounded-xl bg-ink hover:bg-elevated border border-line text-left text-sm text-zinc-100 flex items-center gap-3">
          <i data-lucide="refresh-cw" class="w-4 h-4 text-zinc-400"></i><span>Refresh Workspace</span>
        </button>
        <button id="menuPaletteBtn" type="button" class="w-full min-h-[44px] px-3.5 rounded-xl bg-ink hover:bg-elevated border border-line text-left text-sm text-zinc-100 flex items-center gap-3">
          <i data-lucide="command" class="w-4 h-4 text-zinc-400"></i><span>Command Palette (Ctrl+K)</span>
        </button>
        <button id="menuSignOutBtn" type="button" class="w-full min-h-[44px] px-3.5 rounded-xl bg-red-950/60 hover:bg-red-950 border border-red-800 text-left text-sm text-red-200 flex items-center gap-3">
          <i data-lucide="log-out" class="w-4 h-4 text-red-400"></i><span>Sign Out</span>
        </button>
      </div>
    `,
  });

  $('menuRefreshBtn')?.addEventListener('click', async () => {
    closeModal();
    await loadRepos();
    if (state.currentRepo) {
      await Promise.all([loadDirectory(state.currentPath), loadBuildTab()]);
    }
    toast('Workspace refreshed', 'ok');
  });
  $('menuPaletteBtn')?.addEventListener('click', () => {
    closeModal();
    openCommandPalette();
  });
  $('menuSignOutBtn')?.addEventListener('click', () => {
    closeModal();
    logout();
  });
}

function openCommandPalette() {
  const actions = [
    { id: 'cmd-files', label: 'Go to Files', icon: 'folder-code', run: () => switchTab('files') },
    { id: 'cmd-deploy', label: 'Go to Atomic ZIP Deploy', icon: 'package', run: () => switchTab('deploy') },
    { id: 'cmd-build', label: 'Go to APK Build & Commits', icon: 'hammer', run: () => switchTab('build') },
    { id: 'cmd-repos', label: 'Go to Repositories', icon: 'database', run: () => switchTab('repos') },
    { id: 'cmd-switch', label: 'Switch Repository or Branch', icon: 'git-branch', run: openContextSwitcherModal },
    { id: 'cmd-export', label: 'Export Full Branch as ZIP', icon: 'download', run: exportBranchZip },
  ];

  openModal({
    title: 'Quick Command Palette',
    bodyHtml: `
      <div class="space-y-2">
        ${actions
          .map(
            (a) => `
          <button id="${a.id}" type="button" class="w-full min-h-[44px] px-3.5 rounded-xl bg-ink hover:bg-elevated border border-line text-left text-sm text-zinc-100 flex items-center gap-3">
            <i data-lucide="${a.icon}" class="w-4 h-4 text-accent"></i><span>${escapeHtml(a.label)}</span>
          </button>
        `
          )
          .join('')}
      </div>
    `,
  });

  actions.forEach((a) => {
    $(a.id)?.addEventListener('click', () => {
      closeModal();
      a.run();
    });
  });
}

function initAuthUI() {
  $('toggleTokenBtn').addEventListener('click', () => {
    const inp = $('tokenInput');
    inp.type = inp.type === 'password' ? 'text' : 'password';
  });

  $('connectBtn').addEventListener('click', () => {
    connectWithToken($('tokenInput').value);
  });

  $('tokenInput').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') connectWithToken($('tokenInput').value);
  });

  $('demoBtn').addEventListener('click', () => {
    enterApp({ demo: true });
    toast('Opened Demo Workspace', 'info');
  });
}

function initNavigation() {
  document.querySelectorAll('[data-tab]').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  $('headerMenuBtn').addEventListener('click', openWorkspaceMenu);

  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
      if (!$('appShell').classList.contains('hidden')) {
        e.preventDefault();
        openCommandPalette();
      }
    }
    if (e.key === 'Escape') {
      closeModal();
    }
  });

  // Warn before closing/reloading page with unsaved edits
  window.addEventListener('beforeunload', (e) => {
    if (hasUnsavedChanges()) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

async function boot() {
  // Remove legacy Stream storage keys on every boot
  cleanupLegacyStreamKeys();

  // Auto sign-out on HTTP 401 from GitHub API
  setUnauthorizedHandler(() => {
    if (!state.demo && state.token) {
      logout({ skipConfirm: true, reason: 'GitHub session expired (401). Please sign in again.' });
    }
  });

  initModalChrome();
  initAuthUI();
  initNavigation();
  initEditor();
  initFiles();
  initDeploy();
  initBuild();
  initRepos();

  // Wire cross-module callbacks
  setEditorCallbacks({
    filesChanged: async () => {
      await loadDirectory(state.currentPath);
      await loadBuildTab();
    },
  });
  setFilesCallbacks({
    repoMutated: async () => {
      await loadBuildTab();
    },
  });
  setDeployCallbacks({
    deployFinished: async () => {
      await Promise.all([loadDirectory(''), loadBuildTab()]);
    },
    openBuildTab: () => switchTab('build'),
  });
  setBuildCallbacks({
    branchSelected: (branch) => switchBranch(branch),
    filesNeedRefresh: () => loadDirectory(state.currentPath),
    openWorkflowFile: async (wfPath) => {
      switchTab('files');
      await openFileInEditor(wfPath);
    },
  });
  setReposCallbacks({
    repoOpenedTabSwitch: (tab) => switchTab(tab),
  });

  hydrateIcons();

  // Restore saved token if present (keep kyro_gh_token key)
  const savedToken = sGet('kyro_gh_token', '');
  if (savedToken) {
    $('tokenInput').value = savedToken;
    await connectWithToken(savedToken);
  }
}

boot();
