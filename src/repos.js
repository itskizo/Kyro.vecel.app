// Repository & branch management with full Link-header pagination, stale-response guarding,
// unsaved-edit confirmation, editor reset, and coordinated Files + Build refresh.

import { state, DEMO_REPOS, nextContextEpoch, isStaleContext, hasUnsavedChanges } from './state.js';
import { ghFetch, ghFetchAllPages } from './api.js';
import {
  $,
  escapeHtml,
  toast,
  openModal,
  closeModal,
  confirmUnsavedDiscard,
  hydrateIcons,
} from './ui.js';
import { resetEditor } from './editor.js';
import { loadDirectory } from './files.js';
import { loadBuildTab, stopBuildPolling } from './build.js';

let onRepoOpenedTabSwitch = null;

export function setReposCallbacks({ repoOpenedTabSwitch } = {}) {
  onRepoOpenedTabSwitch = repoOpenedTabSwitch || null;
}

export function updateHeaderContextLabels() {
  $('headerRepoLabel').textContent = state.currentRepo ? state.currentRepo.name : 'No repository';
  $('headerBranchLabel').textContent = state.currentBranch || 'main';
  $('deployTargetBadge').textContent = state.currentBranch || 'main';
  $('buildBranchBadge').textContent = state.currentBranch || 'main';
}

export async function loadRepos() {
  const listEl = $('reposList');
  listEl.innerHTML = `<div class="p-6 text-center text-xs font-mono text-zinc-400">Loading repositories...</div>`;

  try {
    if (state.demo) {
      state.repos = DEMO_REPOS.map((r) => ({ ...r }));
    } else {
      state.repos = await ghFetchAllPages('/user/repos?sort=updated&per_page=100');
    }
    renderReposList();

    if (state.repos.length && !state.currentRepo) {
      await selectRepo(state.repos[0], { switchToFiles: false });
    } else if (!state.repos.length) {
      state.currentRepo = null;
      state.branches = ['main'];
      state.currentBranch = 'main';
      updateHeaderContextLabels();
      resetEditor();
      await Promise.all([loadDirectory(''), loadBuildTab()]);
    }
  } catch (err) {
    listEl.innerHTML = `
      <div class="p-6 space-y-2">
        <div class="text-sm font-medium text-red-300">Could not load repositories</div>
        <p class="text-xs text-zinc-400">${escapeHtml(err.message || 'Check your token and retry.')}</p>
        <button id="retryReposBtn" type="button" class="min-h-[44px] px-4 rounded-xl bg-elevated border border-line text-xs font-medium text-zinc-100">Retry</button>
      </div>
    `;
    $('retryReposBtn')?.addEventListener('click', loadRepos);
  }
}

export function renderReposList() {
  const listEl = $('reposList');
  const q = ($('repoSearchInput')?.value || '').trim().toLowerCase();
  const filtered = q
    ? state.repos.filter(
        (r) =>
          r.full_name.toLowerCase().includes(q) ||
          String(r.description || '').toLowerCase().includes(q)
      )
    : state.repos;

  if (!filtered.length) {
    listEl.innerHTML = q
      ? `<div class="p-6 text-center text-xs text-zinc-400">No repositories match "${escapeHtml(q)}".</div>`
      : `<div class="p-6 text-center space-y-2">
          <div class="text-sm font-medium text-zinc-200">No repositories found</div>
          <p class="text-xs text-zinc-400">Tap <span class="text-zinc-200 font-medium">+ New Repo</span> to create one.</p>
        </div>`;
    return;
  }

  listEl.innerHTML = filtered
    .map((repo) => {
      const active = state.currentRepo && state.currentRepo.full_name === repo.full_name;
      return `
        <div class="p-4 flex flex-wrap items-center justify-between gap-3 ${active ? 'bg-elevated/70' : ''}">
          <div class="min-w-0 flex-1">
            <div class="flex items-center gap-2">
              <span class="text-sm font-semibold text-zinc-100 truncate">${escapeHtml(repo.full_name)}</span>
              <span class="px-2 py-0.5 rounded bg-ink border border-line text-xs font-mono text-zinc-400 shrink-0">${repo.private ? 'Private' : 'Public'}</span>
              ${active ? `<span class="px-2 py-0.5 rounded bg-emerald-950 border border-emerald-700 text-xs font-mono text-emerald-200 shrink-0">Active</span>` : ''}
            </div>
            ${repo.description ? `<p class="text-xs text-zinc-400 mt-1 line-clamp-2">${escapeHtml(repo.description)}</p>` : ''}
          </div>
          <div class="flex items-center gap-2 shrink-0">
            <button type="button" data-open-repo="${escapeHtml(repo.full_name)}"
              class="min-h-[44px] px-4 rounded-xl ${active ? 'bg-elevated border border-line text-zinc-200' : 'bg-accent hover:bg-emerald-400 text-ink font-semibold'} text-xs transition">
              ${active ? 'Open Files' : 'Select'}
            </button>
            <button type="button" data-del-repo="${escapeHtml(repo.full_name)}" aria-label="Delete ${escapeHtml(repo.full_name)}"
              class="min-h-[44px] min-w-[44px] rounded-xl bg-ink hover:bg-red-950 border border-line hover:border-red-800 text-zinc-400 hover:text-red-200 flex items-center justify-center transition">
              <i data-lucide="trash-2" class="w-4 h-4"></i>
            </button>
          </div>
        </div>
      `;
    })
    .join('');

  hydrateIcons();

  listEl.querySelectorAll('button[data-open-repo]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = state.repos.find((r) => r.full_name === btn.dataset.openRepo);
      if (target) selectRepo(target, { switchToFiles: true });
    });
  });

  listEl.querySelectorAll('button[data-del-repo]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = state.repos.find((r) => r.full_name === btn.dataset.delRepo);
      if (target) promptDeleteRepo(target);
    });
  });
}

export async function selectRepo(repo, { switchToFiles = false } = {}) {
  if (!repo) return;
  if (state.currentRepo && state.currentRepo.full_name !== repo.full_name && hasUnsavedChanges()) {
    const ok = await confirmUnsavedDiscard(`switch to "${repo.full_name}"`);
    if (!ok) return;
  }

  stopBuildPolling();
  const epoch = nextContextEpoch();

  state.currentRepo = repo;
  state.currentBranch = repo.default_branch || 'main';
  state.branches = [state.currentBranch];
  state.currentPath = '';
  state.selectedPaths.clear();

  resetEditor();
  updateHeaderContextLabels();
  renderReposList();

  if (switchToFiles && onRepoOpenedTabSwitch) {
    onRepoOpenedTabSwitch('files');
  }

  // Fetch all paginated branches for this repo
  if (state.demo) {
    state.branches = [state.currentBranch];
  } else {
    try {
      const branchObjs = await ghFetchAllPages(
        `/repos/${repo.owner.login}/${repo.name}/branches?per_page=100`
      );
      if (isStaleContext(epoch)) return;
      const names = Array.isArray(branchObjs) ? branchObjs.map((b) => b.name).filter(Boolean) : [];
      if (names.length) {
        state.branches = names;
        if (!names.includes(state.currentBranch)) {
          state.currentBranch = names[0];
        }
      }
    } catch {
      if (isStaleContext(epoch)) return;
      state.branches = [state.currentBranch];
    }
  }

  if (isStaleContext(epoch)) return;
  updateHeaderContextLabels();

  await Promise.all([loadDirectory(''), loadBuildTab()]);
}

export async function switchBranch(branchName) {
  if (!state.currentRepo || !branchName || branchName === state.currentBranch) return;
  if (hasUnsavedChanges()) {
    const ok = await confirmUnsavedDiscard(`switch branch to "${branchName}"`);
    if (!ok) return;
  }

  stopBuildPolling();
  nextContextEpoch();

  state.currentBranch = branchName;
  state.currentPath = '';
  state.selectedPaths.clear();

  // Always reset editor & refresh BOTH Files and Build/APK panels
  resetEditor();
  updateHeaderContextLabels();
  toast(`Switched to branch "${branchName}"`, 'info');

  await Promise.all([loadDirectory(''), loadBuildTab()]);
}

export function openContextSwitcherModal() {
  const repoOptions = state.repos
    .map(
      (r) =>
        `<option value="${escapeHtml(r.full_name)}" ${state.currentRepo?.full_name === r.full_name ? 'selected' : ''}>${escapeHtml(r.full_name)}</option>`
    )
    .join('');

  const branchOptions = (state.branches || [state.currentBranch])
    .map(
      (b) =>
        `<option value="${escapeHtml(b)}" ${state.currentBranch === b ? 'selected' : ''}>${escapeHtml(b)}</option>`
    )
    .join('');

  openModal({
    title: 'Switch Repository or Branch',
    bodyHtml: `
      <div class="space-y-3">
        <div>
          <label for="ctxRepoSelect" class="block text-xs font-medium text-zinc-300 mb-1.5">Repository (${state.repos.length})</label>
          <select id="ctxRepoSelect" class="w-full min-h-[44px] bg-ink border border-line rounded-xl px-3 text-sm font-mono text-zinc-100 focus:outline-none focus:border-accent">
            ${repoOptions || '<option value="">No repositories</option>'}
          </select>
        </div>
        <div>
          <label for="ctxBranchSelect" class="block text-xs font-medium text-zinc-300 mb-1.5">Branch (${(state.branches || []).length})</label>
          <select id="ctxBranchSelect" class="w-full min-h-[44px] bg-ink border border-line rounded-xl px-3 text-sm font-mono text-zinc-100 focus:outline-none focus:border-accent">
            ${branchOptions}
          </select>
        </div>
      </div>
    `,
    footerButtons: [
      { label: 'Cancel', onClick: closeModal },
      {
        label: 'Apply',
        className: 'min-h-[44px] px-4 rounded-xl bg-accent hover:bg-emerald-400 text-ink text-sm font-semibold transition',
        onClick: async () => {
          const pickedRepoName = $('ctxRepoSelect')?.value;
          const pickedBranch = $('ctxBranchSelect')?.value;
          closeModal();
          const pickedRepo = state.repos.find((r) => r.full_name === pickedRepoName);
          if (pickedRepo && pickedRepo.full_name !== state.currentRepo?.full_name) {
            await selectRepo(pickedRepo);
          } else if (pickedBranch && pickedBranch !== state.currentBranch) {
            await switchBranch(pickedBranch);
          }
        },
      },
    ],
  });
}

function promptNewRepo() {
  openModal({
    title: 'Create Repository',
    bodyHtml: `
      <div class="space-y-3">
        <div>
          <label for="newRepoNameInput" class="block text-xs font-medium text-zinc-300 mb-1.5">Repository name</label>
          <input id="newRepoNameInput" type="text" placeholder="my-android-app"
            class="w-full min-h-[44px] bg-ink border border-line rounded-xl px-3.5 text-sm font-mono text-zinc-100 focus:outline-none focus:border-accent" />
        </div>
        <div>
          <label for="newRepoDescInput" class="block text-xs font-medium text-zinc-300 mb-1.5">Description (optional)</label>
          <input id="newRepoDescInput" type="text" placeholder="Short description"
            class="w-full min-h-[44px] bg-ink border border-line rounded-xl px-3.5 text-sm text-zinc-100 focus:outline-none focus:border-accent" />
        </div>
        <label class="flex items-center justify-between px-3.5 min-h-[48px] rounded-xl bg-ink border border-line cursor-pointer">
          <span class="text-sm text-zinc-200">Private repository</span>
          <input id="newRepoPrivateChk" type="checkbox" class="w-5 h-5 accent-emerald-500 rounded" />
        </label>
      </div>
    `,
    footerButtons: [
      { label: 'Cancel', onClick: closeModal },
      {
        label: 'Create Repo',
        className: 'min-h-[44px] px-4 rounded-xl bg-accent hover:bg-emerald-400 text-ink text-sm font-semibold transition',
        onClick: async () => {
          const name = ($('newRepoNameInput')?.value || '').trim().replace(/\s+/g, '-');
          const description = ($('newRepoDescInput')?.value || '').trim();
          const isPrivate = Boolean($('newRepoPrivateChk')?.checked);
          if (!name) {
            toast('Enter a repository name.', 'warn');
            return;
          }
          closeModal();
          try {
            let created;
            if (state.demo) {
              created = {
                full_name: `demo/${name}`,
                name,
                owner: { login: 'demo' },
                private: isPrivate,
                default_branch: 'main',
                description,
              };
              state.repos.unshift(created);
              state.demoFiles[created.full_name] = { 'README.md': `# ${name}\n` };
            } else {
              created = await ghFetch('/user/repos', {
                method: 'POST',
                body: { name, description, private: isPrivate, auto_init: true },
              });
              state.repos.unshift(created);
            }
            toast(`Created ${created.full_name}`, 'ok');
            renderReposList();
            await selectRepo(created, { switchToFiles: true });
          } catch (err) {
            toast(err.message || 'Could not create repository', 'err');
          }
        },
      },
    ],
  });
}

function promptDeleteRepo(repo) {
  openModal({
    title: 'Delete Repository',
    bodyHtml: `
      <div class="space-y-3">
        <p class="text-sm text-zinc-300 leading-relaxed">
          This permanently deletes <code class="font-mono text-red-200">${escapeHtml(repo.full_name)}</code> and all of its branches and releases.
        </p>
        <div>
          <label for="delRepoConfirmInput" class="block text-xs font-medium text-zinc-300 mb-1.5">Type <code class="font-mono text-zinc-100">${escapeHtml(repo.full_name)}</code> to confirm</label>
          <input id="delRepoConfirmInput" type="text" autocomplete="off" placeholder="${escapeHtml(repo.full_name)}"
            class="w-full min-h-[44px] bg-ink border border-line rounded-xl px-3.5 text-sm font-mono text-zinc-100 focus:outline-none focus:border-red-500" />
        </div>
      </div>
    `,
    footerButtons: [
      { label: 'Cancel', onClick: closeModal },
      {
        label: 'Delete Forever',
        className: 'min-h-[44px] px-4 rounded-xl bg-red-950 border border-red-700 text-red-100 text-sm font-semibold hover:bg-red-900 transition',
        onClick: async () => {
          const typed = ($('delRepoConfirmInput')?.value || '').trim();
          if (typed !== repo.full_name) {
            toast(`Type "${repo.full_name}" exactly to confirm.`, 'warn');
            return;
          }
          closeModal();
          try {
            if (!state.demo) {
              await ghFetch(`/repos/${repo.owner.login}/${repo.name}`, { method: 'DELETE' });
            } else {
              delete state.demoFiles[repo.full_name];
            }
            state.repos = state.repos.filter((r) => r.full_name !== repo.full_name);
            toast(`Deleted ${repo.full_name}`, 'ok');
            if (state.currentRepo?.full_name === repo.full_name) {
              state.currentRepo = null;
              if (state.repos.length) await selectRepo(state.repos[0]);
              else {
                resetEditor();
                updateHeaderContextLabels();
                await Promise.all([loadDirectory(''), loadBuildTab()]);
              }
            }
            renderReposList();
          } catch (err) {
            toast(err.message || 'Delete repository failed (check delete_repo scope)', 'err');
          }
        },
      },
    ],
  });
}

export function initRepos() {
  $('repoSearchInput').addEventListener('input', renderReposList);
  $('newRepoBtn').addEventListener('click', promptNewRepo);
  $('contextSwitchBtn').addEventListener('click', openContextSwitcherModal);
}
