// End-to-End Android APK Builder + Branches, New Branch & Commit Diff Viewer

import { state, isStaleContext } from './state.js';
import { ghFetch, fetchBranchTree, atomicPushFiles, isEmptyRepoError } from './api.js';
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

export const APK_WORKFLOW_PATH = '.github/workflows/android-apk.yml';

export const ANDROID_APK_WORKFLOW_YAML = `name: Android APK Build (KyroBot Studio)

on:
  workflow_dispatch:

permissions:
  contents: write

jobs:
  build-apk:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout repository
        uses: actions/checkout@v4
        with:
          submodules: recursive

      - name: Set up JDK 17
        uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: '17'

      - name: Set up Gradle & cache
        uses: gradle/actions/setup-gradle@v4

      - name: Ensure gradlew is executable
        run: |
          if [ -f ./gradlew ]; then
            chmod +x ./gradlew
          else
            echo "gradlew not found at repository root" >&2
            exit 1
          fi

      - name: Restore or create stable signing keystore
        id: keystore
        uses: actions/cache@v4
        with:
          path: ~/.android/kyrobot-stable.keystore
          key: kyrobot-apk-keystore-v1-\${{ github.repository }}

      - name: Provision stable signing key
        env:
          ANDROID_KEYSTORE_BASE64: \${{ secrets.ANDROID_KEYSTORE_BASE64 }}
          KEYSTORE_PASS: \${{ secrets.ANDROID_KEYSTORE_PASSWORD }}
          KEY_ALIAS: \${{ secrets.ANDROID_KEY_ALIAS }}
        run: |
          mkdir -p ~/.android
          if [ -n "$ANDROID_KEYSTORE_BASE64" ]; then
            echo "$ANDROID_KEYSTORE_BASE64" | base64 -d > ~/.android/kyrobot-stable.keystore
          elif [ ! -f ~/.android/kyrobot-stable.keystore ]; then
            keytool -genkeypair -v \\
              -keystore ~/.android/kyrobot-stable.keystore \\
              -storepass "\${KEYSTORE_PASS:-kyrobot-stable-pass}" \\
              -alias "\${KEY_ALIAS:-kyrobot}" \\
              -keypass "\${KEYSTORE_PASS:-kyrobot-stable-pass}" \\
              -keyalg RSA -keysize 2048 -validity 10000 \\
              -dname "CN=\${{ github.repository }}, O=KyroBot Studio, C=US"
          fi

      - name: Build Debug APK
        run: ./gradlew assembleDebug --no-daemon

      - name: Align and sign APK with stable key
        env:
          KEYSTORE_PASS: \${{ secrets.ANDROID_KEYSTORE_PASSWORD }}
          KEY_ALIAS: \${{ secrets.ANDROID_KEY_ALIAS }}
        run: |
          APK_PATH=$(find . -path "*/build/outputs/apk/*" -name "*.apk" ! -name "*unsigned*" | head -n 1)
          if [ -z "$APK_PATH" ]; then
            APK_PATH=$(find . -path "*/build/outputs/apk/*" -name "*.apk" | head -n 1)
          fi
          if [ -z "$APK_PATH" ]; then
            echo "No APK was produced by assembleDebug" >&2
            exit 1
          fi
          BUILD_TOOLS_DIR=$(ls -d "$ANDROID_SDK_ROOT"/build-tools/* | sort -V | tail -n 1)
          mkdir -p dist-apk
          SAFE_REPO=$(echo "\${{ github.event.repository.name }}" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9._-')
          OUT_APK="dist-apk/\${SAFE_REPO}-build-\${{ github.run_number }}.apk"
          "$BUILD_TOOLS_DIR/zipalign" -f -p 4 "$APK_PATH" "dist-apk/aligned.apk"
          "$BUILD_TOOLS_DIR/apksigner" sign \\
            --ks ~/.android/kyrobot-stable.keystore \\
            --ks-key-alias "\${KEY_ALIAS:-kyrobot}" \\
            --ks-pass "pass:\${KEYSTORE_PASS:-kyrobot-stable-pass}" \\
            --key-pass "pass:\${KEYSTORE_PASS:-kyrobot-stable-pass}" \\
            --out "$OUT_APK" \\
            "dist-apk/aligned.apk"
          rm -f "dist-apk/aligned.apk"
          echo "OUT_APK=$OUT_APK" >> "$GITHUB_ENV"

      - name: Publish APK as GitHub Release asset
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: |
          SAFE_BRANCH=$(echo "\${{ github.ref_name }}" | tr '/' '-' | tr -cd 'a-zA-Z0-9._-')
          TAG="apk-\${SAFE_BRANCH}-run-\${{ github.run_number }}"
          gh release create "$TAG" "$OUT_APK" \\
            --title "APK Build #\${{ github.run_number }} (\${{ github.ref_name }})" \\
            --notes "Built from commit \${{ github.sha }} on branch \${{ github.ref_name }} via KyroBot Studio. Signed with a stable keystore so updates install directly over previous builds." \\
            --prerelease \\
            --clobber
`;

let onBranchSelected = null;
let onFilesNeedRefresh = null;
let onOpenWorkflowFile = null;

export function setBuildCallbacks({ branchSelected, filesNeedRefresh, openWorkflowFile } = {}) {
  onBranchSelected = branchSelected || null;
  onFilesNeedRefresh = filesNeedRefresh || null;
  onOpenWorkflowFile = openWorkflowFile || null;
}

export function stopBuildPolling() {
  if (state.buildPollTimer) {
    clearTimeout(state.buildPollTimer);
    state.buildPollTimer = null;
  }
}

function safeBranchSlug(branch) {
  return String(branch || 'main')
    .replace(/\//g, '-')
    .replace(/[^a-zA-Z0-9._-]/g, '');
}

export function detectGradleAndroidProject(paths) {
  const set = new Set((paths || []).map((p) => String(p).toLowerCase()));
  const hasBuildGradle =
    set.has('build.gradle') ||
    set.has('build.gradle.kts') ||
    Array.from(set).some((p) => /(^|\/)build\.gradle(\.kts)?$/.test(p));
  const hasGradleAnchor =
    set.has('gradlew') ||
    set.has('settings.gradle') ||
    set.has('settings.gradle.kts') ||
    Array.from(set).some((p) => /androidmanifest\.xml$/.test(p));
  return hasBuildGradle && hasGradleAnchor;
}

function hasMissingWorkflowScope() {
  if (state.demo || !state.tokenScopes) return false;
  return !state.tokenScopes.has('workflow');
}

function renderScopeWarningBanner() {
  if (!hasMissingWorkflowScope()) return '';
  return `
    <div class="p-3.5 rounded-xl bg-amber-950/50 border border-amber-700/70 space-y-1.5">
      <div class="text-xs font-semibold text-amber-200 flex items-center gap-2">
        <i data-lucide="alert-triangle" class="w-4 h-4 shrink-0"></i>
        <span>Token missing "workflow" scope</span>
      </div>
      <p class="text-xs text-amber-100/80 leading-relaxed">
        Your GitHub token does not include the <code class="font-mono text-amber-100">workflow</code> scope. GitHub will block creating or updating <code class="font-mono text-amber-100">${APK_WORKFLOW_PATH}</code>. Regenerate a classic PAT with <code class="font-mono">repo</code> + <code class="font-mono">workflow</code> scopes and sign in again.
      </p>
    </div>
  `;
}

async function setupApkWorkflow() {
  if (!state.currentRepo) return;
  const repoFull = state.currentRepo.full_name;
  const branch = state.currentBranch;
  const btn = $('setupApkBuildBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Setting up workflow...';
  }

  try {
    if (state.demo) {
      if (!state.demoFiles[repoFull]) state.demoFiles[repoFull] = {};
      state.demoFiles[repoFull][APK_WORKFLOW_PATH] = ANDROID_APK_WORKFLOW_YAML;
      state.demoWorkflowsByRepo[repoFull] = true;
      toast('Committed .github/workflows/android-apk.yml', 'ok');
    } else {
      const bytes = new TextEncoder().encode(ANDROID_APK_WORKFLOW_YAML);
      await atomicPushFiles({
        owner: state.currentRepo.owner.login,
        repo: state.currentRepo.name,
        branch,
        files: [{ path: APK_WORKFLOW_PATH, bytes, mode: '100644' }],
        message: 'Set up Android APK build workflow via KyroBot Studio',
      });
      toast('Committed .github/workflows/android-apk.yml', 'ok');
    }

    if (onFilesNeedRefresh) await onFilesNeedRefresh();
    await loadBuildTab();
  } catch (err) {
    toast(err.message || 'Could not create APK workflow', 'err');
    await loadBuildTab();
  }
}

async function triggerApkBuild() {
  if (!state.currentRepo) return;
  const repoFull = state.currentRepo.full_name;
  const branch = state.currentBranch;
  const btn = $('triggerApkBuildBtn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Starting build...';
  }

  try {
    if (state.demo) {
      if (!state.demoRunsByRepo[repoFull]) state.demoRunsByRepo[repoFull] = [];
      const runNumber = state.demoRunsByRepo[repoFull].length + 1;
      const runId = Date.now();
      const newRun = {
        id: runId,
        run_number: runNumber,
        head_branch: branch,
        status: 'in_progress',
        conclusion: null,
        created_at: new Date().toISOString(),
        html_url: `https://github.com/${repoFull}/actions/runs/${runId}`,
      };
      state.demoRunsByRepo[repoFull].unshift(newRun);
      toast(`Started APK Build #${runNumber} on ${branch}`, 'ok');
      await loadBuildTab();

      // Simulate build completion in 2.2s
      setTimeout(async () => {
        newRun.status = 'completed';
        newRun.conclusion = 'success';
        const tag = `apk-${safeBranchSlug(branch)}-run-${runNumber}`;
        if (!state.demoReleasesByRepo[repoFull]) state.demoReleasesByRepo[repoFull] = {};
        state.demoReleasesByRepo[repoFull][tag] = {
          tag_name: tag,
          assets: [
            {
              name: `${state.currentRepo.name}-build-${runNumber}.apk`,
              size: 18432000,
              demo: true,
            },
          ],
        };
        toast(`APK Build #${runNumber} succeeded — APK ready to download`, 'ok');
        if (state.currentRepo?.full_name === repoFull && state.currentBranch === branch) {
          await loadBuildTab();
        }
      }, 2200);
      return;
    }

    await ghFetch(
      `/repos/${state.currentRepo.owner.login}/${state.currentRepo.name}/actions/workflows/android-apk.yml/dispatches`,
      {
        method: 'POST',
        body: { ref: branch },
      }
    );
    toast(`Triggered APK build on "${branch}". Refreshing status...`, 'ok');
    setTimeout(() => loadBuildTab(), 2500);
  } catch (err) {
    toast(err.message || 'Failed to trigger APK build', 'err');
    await loadBuildTab();
  }
}

function renderRunStatusPill(run) {
  if (run.status === 'completed' && run.conclusion === 'success') {
    return `<span class="px-2.5 py-1 rounded-lg bg-emerald-950 border border-emerald-700 text-emerald-200 text-xs font-mono">Success</span>`;
  }
  if (run.status === 'completed') {
    return `<span class="px-2.5 py-1 rounded-lg bg-red-950 border border-red-700 text-red-200 text-xs font-mono">${escapeHtml(run.conclusion || 'Failed')}</span>`;
  }
  return `<span class="px-2.5 py-1 rounded-lg bg-elevated border border-line text-accent text-xs font-mono">${escapeHtml(run.status === 'queued' ? 'Queued' : 'Building...')}</span>`;
}

async function fetchFailedStepInfo(owner, repo, run) {
  if (state.demo || run.status !== 'completed' || run.conclusion !== 'failure') return null;
  try {
    const data = await ghFetch(`/repos/${owner}/${repo}/actions/runs/${run.id}/jobs`);
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    for (const job of jobs) {
      const failedStep = (job.steps || []).find((s) => s.conclusion === 'failure');
      if (failedStep) {
        return {
          stepName: failedStep.name,
          logUrl: job.html_url || run.html_url,
        };
      }
      if (job.conclusion === 'failure') {
        return {
          stepName: job.name,
          logUrl: job.html_url || run.html_url,
        };
      }
    }
  } catch {}
  return { stepName: 'Build step failed', logUrl: run.html_url };
}

function findApkAssetForRun(releasesByTag, branch, run) {
  const exactTag = `apk-${safeBranchSlug(branch)}-run-${run.run_number}`;
  const rel = releasesByTag.get(exactTag);
  if (!rel || !Array.isArray(rel.assets)) return null;
  return rel.assets.find((a) => /\.apk$/i.test(a.name)) || null;
}

export async function loadBuildTab() {
  stopBuildPolling();
  const panel = $('apkBuildPanel');
  const runsList = $('buildRunsList');
  $('buildBranchBadge').textContent = state.currentBranch || 'main';

  if (!state.currentRepo) {
    panel.innerHTML = `<div class="text-xs text-zinc-400">Select a repository to inspect its Android APK build status.</div>`;
    runsList.innerHTML = `<div class="p-4 text-xs text-zinc-400">No repository selected.</div>`;
    renderBranchesAndCommitsEmpty();
    return;
  }

  const epoch = state.contextEpoch;
  const repoFull = state.currentRepo.full_name;
  const owner = state.currentRepo.owner.login;
  const repo = state.currentRepo.name;
  const branch = state.currentBranch;

  panel.innerHTML = `<div class="text-xs font-mono text-zinc-400">Inspecting ${escapeHtml(repoFull)} (${escapeHtml(branch)})...</div>`;
  runsList.innerHTML = `<div class="p-4 text-xs font-mono text-zinc-400">Loading APK build runs...</div>`;

  // Load branches & commits in parallel
  loadBranchesAndCommits(epoch);

  try {
    let allPaths = [];
    let isEmpty = false;

    if (state.demo) {
      allPaths = Object.keys(state.demoFiles[repoFull] || {});
      isEmpty = allPaths.length === 0;
    } else {
      try {
        const treeState = await fetchBranchTree(owner, repo, branch);
        if (isStaleContext(epoch)) return;
        isEmpty = treeState.isEmpty;
        allPaths = treeState.entries.filter((e) => e.type === 'blob').map((e) => e.path);
      } catch (err) {
        if (isStaleContext(epoch)) return;
        if (isEmptyRepoError(err)) {
          isEmpty = true;
        } else {
          throw err;
        }
      }
    }

    if (isStaleContext(epoch)) return;

    const hasApkWorkflow = allPaths.includes(APK_WORKFLOW_PATH);
    const isAndroid = detectGradleAndroidProject(allPaths);

    if (isEmpty) {
      panel.innerHTML = `
        <div class="space-y-2">
          <div class="text-sm font-semibold text-zinc-100">Empty repository</div>
          <p class="text-xs text-zinc-400 leading-relaxed">Upload your Android Gradle project ZIP in the <span class="text-zinc-200 font-medium">Deploy</span> tab first, then return here to set up APK builds.</p>
        </div>
      `;
      runsList.innerHTML = `<div class="p-4 text-xs text-zinc-400">No builds yet.</div>`;
      return;
    }

    if (!isAndroid && !hasApkWorkflow) {
      panel.innerHTML = `
        <div class="space-y-2">
          <div class="text-sm font-semibold text-zinc-100">Not an Android Gradle project</div>
          <p class="text-xs text-zinc-400 leading-relaxed">
            No <code class="font-mono text-zinc-200">build.gradle</code> + <code class="font-mono text-zinc-200">gradlew</code> / <code class="font-mono text-zinc-200">settings.gradle</code> found on <code class="font-mono text-zinc-200">${escapeHtml(branch)}</code>.
            Switch to an Android repository or upload an Android project ZIP in the Deploy tab.
          </p>
        </div>
      `;
      runsList.innerHTML = `<div class="p-4 text-xs text-zinc-400">APK builds are available for Gradle Android repositories.</div>`;
      return;
    }

    if (!hasApkWorkflow) {
      panel.innerHTML = `
        ${renderScopeWarningBanner()}
        <div class="space-y-3">
          <div>
            <div class="text-sm font-semibold text-zinc-100">Android Gradle project detected</div>
            <p class="text-xs text-zinc-400 mt-1 leading-relaxed">
              This branch does not have <code class="font-mono text-zinc-200">${APK_WORKFLOW_PATH}</code> yet. Set it up in one click to compile with JDK 17 + Gradle cache, sign with a stable keystore, and publish a direct <code class="font-mono text-zinc-200">.apk</code> release asset.
            </p>
          </div>
          <button id="setupApkBuildBtn" type="button"
            class="min-h-[44px] px-4 rounded-xl bg-accent hover:bg-emerald-400 text-ink text-sm font-semibold flex items-center gap-2 transition">
            <i data-lucide="wrench" class="w-4 h-4"></i>
            <span>Set up APK build</span>
          </button>
        </div>
      `;
      hydrateIcons();
      $('setupApkBuildBtn')?.addEventListener('click', setupApkWorkflow);
      runsList.innerHTML = `<div class="p-4 text-xs text-zinc-400">Set up the APK workflow above to start tracking builds for <span class="font-mono text-zinc-200">${escapeHtml(branch)}</span>.</div>`;
      return;
    }

    // Workflow exists! Fetch ONLY android-apk.yml runs for the selected branch + releases
    let runs = [];
    const releasesByTag = new Map();

    if (state.demo) {
      runs = (state.demoRunsByRepo[repoFull] || []).filter((r) => r.head_branch === branch);
      const relMap = state.demoReleasesByRepo[repoFull] || {};
      Object.entries(relMap).forEach(([tag, rel]) => releasesByTag.set(tag, rel));
    } else {
      const [runsRes, relRes] = await Promise.all([
        ghFetch(
          `/repos/${owner}/${repo}/actions/workflows/android-apk.yml/runs?branch=${encodeURIComponent(branch)}&per_page=10`
        ).catch(() => ({ workflow_runs: [] })),
        ghFetch(`/repos/${owner}/${repo}/releases?per_page=20`).catch(() => []),
      ]);
      if (isStaleContext(epoch)) return;
      runs = Array.isArray(runsRes?.workflow_runs) ? runsRes.workflow_runs : [];
      if (Array.isArray(relRes)) {
        relRes.forEach((rel) => {
          if (rel.tag_name) releasesByTag.set(rel.tag_name, rel);
        });
      }
    }

    const latestRun = runs[0] || null;
    const latestApk = latestRun ? findApkAssetForRun(releasesByTag, branch, latestRun) : null;
    const isRunning = runs.some((r) => r.status === 'queued' || r.status === 'in_progress');

    let failedInfo = null;
    if (latestRun && latestRun.status === 'completed' && latestRun.conclusion === 'failure') {
      failedInfo = await fetchFailedStepInfo(owner, repo, latestRun);
      if (isStaleContext(epoch)) return;
    }

    panel.innerHTML = `
      ${renderScopeWarningBanner()}
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div>
          <div class="text-sm font-semibold text-zinc-100">APK Builder Ready</div>
          <div class="text-xs text-zinc-400 mt-0.5 font-mono">${APK_WORKFLOW_PATH} · branch: ${escapeHtml(branch)}</div>
        </div>
        <div class="flex items-center gap-2">
          <button id="editWorkflowBtn" type="button"
            class="min-h-[44px] px-3.5 rounded-xl bg-elevated hover:bg-zinc-800 border border-line text-zinc-200 text-xs font-medium flex items-center gap-1.5 transition">
            <i data-lucide="pencil" class="w-4 h-4"></i>
            <span>Edit YAML</span>
          </button>
          <button id="triggerApkBuildBtn" type="button" ${isRunning ? 'disabled' : ''}
            class="min-h-[44px] px-4 rounded-xl bg-accent hover:bg-emerald-400 disabled:opacity-50 text-ink text-sm font-semibold flex items-center gap-2 transition">
            <i data-lucide="play" class="w-4 h-4"></i>
            <span>${isRunning ? 'Build Running...' : 'Build APK Now'}</span>
          </button>
        </div>
      </div>

      ${
        latestRun
          ? `
        <div class="p-3.5 rounded-xl bg-ink border border-line space-y-2.5">
          <div class="flex items-center justify-between gap-2">
            <span class="text-xs font-mono text-zinc-200">Latest Run #${escapeHtml(latestRun.run_number)}</span>
            ${renderRunStatusPill(latestRun)}
          </div>
          ${
            failedInfo
              ? `
            <div class="text-xs text-red-200 bg-red-950/60 border border-red-800 rounded-lg p-2.5 flex flex-wrap items-center justify-between gap-2">
              <span>Failed step: <strong class="font-semibold">${escapeHtml(failedInfo.stepName)}</strong></span>
              <a href="${escapeHtml(failedInfo.logUrl)}" target="_blank" rel="noopener noreferrer"
                class="min-h-[36px] px-3 rounded-lg bg-red-900 hover:bg-red-800 text-red-100 font-medium inline-flex items-center gap-1.5">
                <span>View Logs</span>
                <i data-lucide="external-link" class="w-3.5 h-3.5"></i>
              </a>
            </div>
          `
              : ''
          }
          ${
            latestApk
              ? `
            <div class="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div class="text-xs font-mono text-zinc-300 truncate">${escapeHtml(latestApk.name)} (${formatBytes(latestApk.size)})</div>
              ${
                latestApk.demo
                  ? `<button id="downloadLatestDemoApkBtn" type="button" class="min-h-[44px] px-4 rounded-xl bg-accent hover:bg-emerald-400 text-ink text-sm font-semibold inline-flex items-center gap-2 transition">
                      <i data-lucide="download" class="w-4 h-4"></i><span>Download APK</span>
                    </button>`
                  : `<a href="${escapeHtml(latestApk.browser_download_url)}" target="_blank" rel="noopener noreferrer"
                      class="min-h-[44px] px-4 rounded-xl bg-accent hover:bg-emerald-400 text-ink text-sm font-semibold inline-flex items-center gap-2 transition">
                      <i data-lucide="download" class="w-4 h-4"></i><span>Download APK</span>
                    </a>`
              }
            </div>
          `
              : latestRun.status === 'completed' && latestRun.conclusion === 'success'
              ? `<div class="text-xs text-zinc-400">Build succeeded. Check <a href="${escapeHtml(latestRun.html_url)}" target="_blank" rel="noopener noreferrer" class="text-accent underline">GitHub Actions</a> if the Release asset is still publishing.</div>`
              : ''
          }
        </div>
      `
          : `<div class="text-xs text-zinc-400">No APK builds have run on <code class="font-mono text-zinc-200">${escapeHtml(branch)}</code> yet. Tap <strong>Build APK Now</strong> to compile your first APK.</div>`
      }
    `;

    hydrateIcons();
    $('editWorkflowBtn')?.addEventListener('click', () => {
      if (onOpenWorkflowFile) onOpenWorkflowFile(APK_WORKFLOW_PATH);
    });
    $('triggerApkBuildBtn')?.addEventListener('click', triggerApkBuild);
    $('downloadLatestDemoApkBtn')?.addEventListener('click', () => {
      const dummyApk = new Blob([new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00])], {
        type: 'application/vnd.android.package-archive',
      });
      triggerBlobDownload(dummyApk, latestApk.name);
      toast(`Downloaded ${latestApk.name}`, 'ok');
    });

    // Render runs list
    if (!runs.length) {
      runsList.innerHTML = `<div class="p-4 text-xs text-zinc-400">No tracked <code class="font-mono">${APK_WORKFLOW_PATH}</code> runs on <code class="font-mono">${escapeHtml(branch)}</code> yet.</div>`;
    } else {
      runsList.innerHTML = runs
        .map((run) => {
          const apk = findApkAssetForRun(releasesByTag, branch, run);
          const dateStr = run.created_at ? new Date(run.created_at).toLocaleString() : '';
          return `
            <div class="px-4 py-3 flex flex-wrap items-center justify-between gap-2">
              <div class="min-w-0">
                <div class="text-sm font-mono text-zinc-100">Build #${escapeHtml(run.run_number)}</div>
                <div class="text-xs text-zinc-400">${escapeHtml(dateStr)}</div>
              </div>
              <div class="flex items-center gap-2 shrink-0">
                ${renderRunStatusPill(run)}
                ${
                  apk && !apk.demo
                    ? `<a href="${escapeHtml(apk.browser_download_url)}" target="_blank" rel="noopener noreferrer"
                        class="min-h-[44px] px-3 rounded-xl bg-elevated hover:bg-zinc-800 border border-line text-xs font-medium text-accent inline-flex items-center gap-1.5">
                        <i data-lucide="download" class="w-4 h-4"></i><span>APK</span>
                      </a>`
                    : apk && apk.demo
                    ? `<button type="button" data-demo-apk="${escapeHtml(apk.name)}"
                        class="min-h-[44px] px-3 rounded-xl bg-elevated hover:bg-zinc-800 border border-line text-xs font-medium text-accent inline-flex items-center gap-1.5">
                        <i data-lucide="download" class="w-4 h-4"></i><span>APK</span>
                      </button>`
                    : `<a href="${escapeHtml(run.html_url)}" target="_blank" rel="noopener noreferrer"
                        class="min-h-[44px] px-3 rounded-xl bg-elevated hover:bg-zinc-800 border border-line text-xs font-medium text-zinc-200 inline-flex items-center gap-1.5">
                        <span>Logs</span><i data-lucide="external-link" class="w-3.5 h-3.5"></i>
                      </a>`
                }
              </div>
            </div>
          `;
        })
        .join('');
      hydrateIcons();
      runsList.querySelectorAll('button[data-demo-apk]').forEach((b) => {
        b.addEventListener('click', () => {
          const dummyApk = new Blob([new Uint8Array([0x50, 0x4b, 0x03, 0x04])], {
            type: 'application/vnd.android.package-archive',
          });
          triggerBlobDownload(dummyApk, b.dataset.demoApk);
          toast(`Downloaded ${b.dataset.demoApk}`, 'ok');
        });
      });
    }

    // Auto-poll live status while a build is queued or in_progress
    if (isRunning && !state.demo) {
      state.buildPollTimer = setTimeout(() => {
        if (!isStaleContext(epoch)) loadBuildTab();
      }, 8000);
    }
  } catch (err) {
    if (isStaleContext(epoch)) return;
    panel.innerHTML = `
      <div class="space-y-2">
        <div class="text-sm font-medium text-red-300">Could not inspect APK build</div>
        <p class="text-xs text-zinc-400">${escapeHtml(err.message || 'Check your connection and retry.')}</p>
        <button id="retryBuildBtn" type="button" class="min-h-[44px] px-4 rounded-xl bg-elevated border border-line text-xs font-medium text-zinc-100">Retry</button>
      </div>
    `;
    $('retryBuildBtn')?.addEventListener('click', loadBuildTab);
  }
}

function renderBranchesAndCommitsEmpty() {
  $('branchesPills').innerHTML = `<span class="text-xs text-zinc-500">No branches</span>`;
  $('commitsList').innerHTML = `<div class="p-4 text-xs text-zinc-400">Select a repository to view commits.</div>`;
}

async function loadBranchesAndCommits(epoch) {
  const pillsEl = $('branchesPills');
  const commitsEl = $('commitsList');

  pillsEl.innerHTML = (state.branches || [state.currentBranch])
    .map((b) => {
      const active = b === state.currentBranch;
      return `<button type="button" data-branch-pill="${escapeHtml(b)}"
        class="min-h-[44px] px-3 rounded-xl text-xs font-mono border transition ${
          active
            ? 'bg-accent text-ink border-accent font-semibold'
            : 'bg-panel text-zinc-300 border-line hover:bg-elevated'
        }">${escapeHtml(b)}</button>`;
    })
    .join('');

  pillsEl.querySelectorAll('button[data-branch-pill]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.branchPill;
      if (target && target !== state.currentBranch && onBranchSelected) {
        onBranchSelected(target);
      }
    });
  });

  commitsEl.innerHTML = `<div class="p-4 text-xs font-mono text-zinc-400">Loading commits...</div>`;

  try {
    let commits = [];
    if (state.demo) {
      commits = state.demoCommits[state.currentRepo.full_name] || [];
    } else {
      commits = await ghFetch(
        `/repos/${state.currentRepo.owner.login}/${state.currentRepo.name}/commits?sha=${encodeURIComponent(state.currentBranch)}&per_page=15`
      ).catch((err) => {
        if (isEmptyRepoError(err)) return [];
        throw err;
      });
    }

    if (isStaleContext(epoch)) return;

    if (!Array.isArray(commits) || !commits.length) {
      commitsEl.innerHTML = `<div class="p-4 text-xs text-zinc-400">No commits on this branch yet.</div>`;
      return;
    }

    commitsEl.innerHTML = commits
      .map((c) => {
        const msg = (c.commit?.message || '').split('\n')[0] || '(no message)';
        const author = c.commit?.author?.name || c.author?.login || 'unknown';
        const shortSha = String(c.sha || '').slice(0, 7);
        return `
          <button type="button" data-commit-sha="${escapeHtml(c.sha)}"
            class="w-full min-h-[52px] px-4 py-3 text-left hover:bg-elevated flex items-center justify-between gap-3 transition">
            <div class="min-w-0">
              <div class="text-sm text-zinc-100 truncate">${escapeHtml(msg)}</div>
              <div class="text-xs text-zinc-400 mt-0.5">${escapeHtml(author)}</div>
            </div>
            <span class="text-xs font-mono text-accent shrink-0">${escapeHtml(shortSha)}</span>
          </button>
        `;
      })
      .join('');

    commitsEl.querySelectorAll('button[data-commit-sha]').forEach((btn) => {
      btn.addEventListener('click', () => openCommitDiffModal(btn.dataset.commitSha));
    });
  } catch (err) {
    if (isStaleContext(epoch)) return;
    commitsEl.innerHTML = `<div class="p-4 text-xs text-red-300">${escapeHtml(err.message || 'Could not load commits')}</div>`;
  }
}

async function openCommitDiffModal(sha) {
  openModal({
    title: `Commit ${sha.slice(0, 7)}`,
    bodyHtml: `<div class="text-xs font-mono text-zinc-400 py-4 text-center">Loading commit diff...</div>`,
  });

  try {
    let commitObj;
    if (state.demo) {
      commitObj = (state.demoCommits[state.currentRepo.full_name] || []).find((c) => c.sha === sha);
    } else {
      commitObj = await ghFetch(
        `/repos/${state.currentRepo.owner.login}/${state.currentRepo.name}/commits/${encodeURIComponent(sha)}`
      );
    }
    if (!commitObj) throw new Error('Commit details not found.');

    const files = Array.isArray(commitObj.files) ? commitObj.files : [];
    const filesHtml = files.length
      ? files
          .map((f) => {
            const patchLines = String(f.patch || '(binary or large diff omitted)')
              .split('\n')
              .map((line) => {
                if (line.startsWith('+')) return `<div class="text-emerald-300 bg-emerald-950/40 px-2">${escapeHtml(line)}</div>`;
                if (line.startsWith('-')) return `<div class="text-red-300 bg-red-950/40 px-2">${escapeHtml(line)}</div>`;
                return `<div class="text-zinc-400 px-2">${escapeHtml(line)}</div>`;
              })
              .join('');
            return `
              <div class="border border-line rounded-xl overflow-hidden bg-ink">
                <div class="px-3 py-2 border-b border-line flex items-center justify-between gap-2 text-xs font-mono">
                  <span class="text-zinc-100 truncate">${escapeHtml(f.filename)}</span>
                  <span class="shrink-0"><span class="text-emerald-400">+${f.additions || 0}</span> <span class="text-red-400">-${f.deletions || 0}</span></span>
                </div>
                <div class="py-2 font-mono text-xs overflow-x-auto leading-relaxed">${patchLines}</div>
              </div>
            `;
          })
          .join('')
      : `<div class="text-xs text-zinc-400">No file diff available for this commit.</div>`;

    openModal({
      title: `Commit ${sha.slice(0, 7)}`,
      bodyHtml: `
        <div class="space-y-3">
          <div class="text-sm font-medium text-zinc-100">${escapeHtml(commitObj.commit?.message || '')}</div>
          ${filesHtml}
        </div>
      `,
    });
  } catch (err) {
    openModal({
      title: `Commit ${sha.slice(0, 7)}`,
      bodyHtml: `<div class="text-xs text-red-300">${escapeHtml(err.message || 'Failed to load diff')}</div>`,
    });
  }
}

function promptNewBranch() {
  if (!state.currentRepo) {
    toast('Select a repository first.', 'warn');
    return;
  }
  openModal({
    title: 'Create New Branch',
    bodyHtml: `
      <div class="space-y-3">
        <p class="text-xs text-zinc-400">Branching from <code class="font-mono text-zinc-100">${escapeHtml(state.currentBranch)}</code>.</p>
        <div>
          <label for="newBranchNameInput" class="block text-xs font-medium text-zinc-300 mb-1.5">Branch name</label>
          <input id="newBranchNameInput" type="text" placeholder="feature/mobile-shaders"
            class="w-full min-h-[44px] bg-ink border border-line rounded-xl px-3.5 text-sm font-mono text-zinc-100 focus:outline-none focus:border-accent" />
        </div>
      </div>
    `,
    footerButtons: [
      { label: 'Cancel', onClick: closeModal },
      {
        label: 'Create Branch',
        className: 'min-h-[44px] px-4 rounded-xl bg-accent hover:bg-emerald-400 text-ink text-sm font-semibold transition',
        onClick: async () => {
          const name = ($('newBranchNameInput')?.value || '').trim().replace(/\s+/g, '-');
          if (!name) {
            toast('Enter a branch name.', 'warn');
            return;
          }
          closeModal();
          try {
            if (state.demo) {
              if (!state.branches.includes(name)) state.branches.push(name);
            } else {
              const owner = state.currentRepo.owner.login;
              const repo = state.currentRepo.name;
              const ref = await ghFetch(
                `/repos/${owner}/${repo}/git/ref/heads/${encodeURIComponent(state.currentBranch)}`
              );
              await ghFetch(`/repos/${owner}/${repo}/git/refs`, {
                method: 'POST',
                body: { ref: `refs/heads/${name}`, sha: ref.object.sha },
              });
              if (!state.branches.includes(name)) state.branches.push(name);
            }
            toast(`Created branch "${name}"`, 'ok');
            if (onBranchSelected) await onBranchSelected(name);
          } catch (err) {
            toast(err.message || 'Could not create branch', 'err');
          }
        },
      },
    ],
  });
}

export function initBuild() {
  $('refreshBuildBtn').addEventListener('click', loadBuildTab);
  $('newBranchBtn').addEventListener('click', promptNewBranch);
}
