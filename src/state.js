// Central application state, safe storage, request-epoch cancellation, and Demo Workspace data

export function sGet(key, fallback = null) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

export function sSet(key, val) {
  try {
    localStorage.setItem(key, val);
  } catch {}
}

export function sDel(key) {
  try {
    localStorage.removeItem(key);
  } catch {}
}

// Clean up legacy Stream keys on boot (Step 1 requirement)
export function cleanupLegacyStreamKeys() {
  sDel('kyro_bot_profiles');
  sDel('kyro_active_bot');
}

export const DEMO_REPOS = [
  {
    full_name: 'demo/spirit-launcher',
    name: 'spirit-launcher',
    owner: { login: 'demo' },
    private: false,
    default_branch: 'v3_openjdk',
    description: 'Android Minecraft Java Launcher (Gradle project — demo APK build)',
  },
  {
    full_name: 'demo/web-notes',
    name: 'web-notes',
    owner: { login: 'demo' },
    private: true,
    default_branch: 'main',
    description: 'Static web app (non-Android repo demo)',
  },
];

export function createInitialDemoFiles() {
  return {
    'demo/spirit-launcher': {
      'README.md': '# Spirit Launcher\n\nAndroid Minecraft Java Launcher.\n\n## Build\nRun `./gradlew assembleDebug` or use the Build tab.\n',
      'settings.gradle': 'include ":app_pojavlauncher"\n',
      'build.gradle': 'buildscript {\n  repositories { google(); mavenCentral() }\n}\n',
      'gradlew': '#!/usr/bin/env sh\necho "Gradle Wrapper"\n',
      'app_pojavlauncher/build.gradle': 'plugins {\n  id "com.android.application"\n}\nandroid {\n  namespace "com.avstudios.spirit"\n  compileSdk 34\n}\n',
      'app_pojavlauncher/src/main/res/values/strings.xml': '<resources>\n  <string name="app_name">Spirit Launcher</string>\n</resources>\n',
    },
    'demo/web-notes': {
      'README.md': '# Web Notes\n\nA plain static website (not an Android Gradle project).\n',
      'index.html': '<!DOCTYPE html><html><body><h1>Web Notes</h1></body></html>\n',
    },
  };
}

export function createInitialDemoCommits() {
  return {
    'demo/spirit-launcher': [
      {
        sha: 'a1b2c3d4e5f6789012345678901234567890abcd',
        commit: { message: 'Add lightweight mobile shaders and fix memory leaks', author: { name: 'demo' } },
        files: [
          {
            filename: 'app_pojavlauncher/build.gradle',
            additions: 4,
            deletions: 1,
            patch: '@@ -1,3 +1,6 @@\n plugins {\n   id "com.android.application"\n }\n+android {\n+  compileSdk 34\n+}',
          },
        ],
      },
    ],
    'demo/web-notes': [
      {
        sha: 'f0e1d2c3b4a5968778695a4b3c2d1e0f1a2b3c4d',
        commit: { message: 'Initial static site', author: { name: 'demo' } },
        files: [
          {
            filename: 'index.html',
            additions: 1,
            deletions: 0,
            patch: '@@ -0,0 +1 @@\n+<!DOCTYPE html><html><body><h1>Web Notes</h1></body></html>',
          },
        ],
      },
    ],
  };
}

export const state = {
  token: '',
  tokenScopes: null, // Set<string> | null (null when unknown / fine-grained PAT)
  demo: false,
  user: null,
  activeTab: 'files', // Default tab = Files

  // GitHub context
  repos: [],
  currentRepo: null,
  branches: ['main'],
  currentBranch: 'main',
  contextEpoch: 0, // Monotonic counter to discard stale async responses on fast repo/branch switch

  // File explorer & editor
  currentPath: '',
  items: [],
  selectedPaths: new Set(),
  openFile: null, // { path, sha, content, originalContent, isBinary, size, rawBytes }
  wordWrap: true,
  mdPreview: false,
  deployInProgress: false,

  // APK Build state
  buildPollTimer: null,
  demoWorkflowsByRepo: {},
  demoRunsByRepo: {},
  demoReleasesByRepo: {},

  // Demo virtual FS
  demoFiles: createInitialDemoFiles(),
  demoCommits: createInitialDemoCommits(),
};

export function nextContextEpoch() {
  state.contextEpoch += 1;
  return state.contextEpoch;
}

export function isStaleContext(epoch) {
  return epoch !== state.contextEpoch;
}

export function hasUnsavedChanges() {
  if (!state.openFile || state.openFile.isBinary) return false;
  return state.openFile.content !== state.openFile.originalContent;
}
