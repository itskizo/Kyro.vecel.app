// Single GitHub REST & Git Data API client with timeouts, pagination, readable errors,
// 401 auto sign-out, SHA-1 + mode diffing, binary detection, and atomic Git tree commits.

import { state } from './state.js';

const API_BASE = 'https://api.github.com';
const DEFAULT_TIMEOUT_MS = 25000;

let unauthorizedHandler = null;

export function setUnauthorizedHandler(fn) {
  unauthorizedHandler = fn;
}

export class GitHubApiError extends Error {
  constructor(message, { status = 0, code = 'API_ERROR', details = null } = {}) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function isEmptyRepoError(err) {
  if (!err) return false;
  if (err.status === 409) return true;
  return /git repository is empty/i.test(String(err.message || ''));
}

export function isExecutablePath(filePath) {
  const clean = String(filePath || '').replace(/^\/+/, '');
  if (!clean) return false;
  const base = clean.split('/').pop();
  if (base === 'gradlew' || base === 'mvnw') return true;
  if (/\.sh$/i.test(base)) return true;
  if (/^scripts\//i.test(clean) && !/\.(md|txt|json|ya?ml|png|jpg|svg)$/i.test(base)) return true;
  return false;
}

export function shouldIgnoreUploadPath(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return true;
  const parts = norm.split('/').filter(Boolean);
  if (!parts.length) return true;
  for (const seg of parts) {
    if (seg === '.git' || seg === '__MACOSX' || seg === '.DS_Store' || seg === 'Thumbs.db') {
      return true;
    }
    if (seg.startsWith('._')) return true;
  }
  return false;
}

const BINARY_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|ico|pdf|zip|jar|apk|aab|so|dll|exe|bin|o|a|class|dex|wasm|ttf|otf|woff2?|mp3|wav|ogg|mp4|webm|mov|7z|tar|gz|bz2|xz|keystore|jks|p12)$/i;

export function isBinaryBytes(bytes, filename = '') {
  if (BINARY_EXT_RE.test(String(filename || ''))) return true;
  if (!(bytes instanceof Uint8Array) || bytes.length === 0) return false;
  const sampleLen = Math.min(bytes.length, 8192);
  let suspicious = 0;
  for (let i = 0; i < sampleLen; i++) {
    const b = bytes[i];
    if (b === 0) return true; // NUL byte is definitive binary
    if (b < 7 || (b > 14 && b < 32 && b !== 27)) {
      suspicious++;
    }
  }
  return suspicious / sampleLen > 0.1;
}

export function b64EncodeUnicode(str) {
  const bytes = new TextEncoder().encode(String(str ?? ''));
  return uint8ToBase64(bytes);
}

export function uint8ToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function arrayBufferToBase64(buf) {
  return uint8ToBase64(new Uint8Array(buf));
}

export function b64DecodeBytes(b64) {
  const clean = String(b64 || '').replace(/\s+/g, '');
  if (!clean) return new Uint8Array(0);
  const bin = atob(clean);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function b64DecodeUnicode(b64) {
  return new TextDecoder('utf-8', { fatal: false }).decode(b64DecodeBytes(b64));
}

export async function gitBlobSha1(bytes) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const header = new TextEncoder().encode(`blob ${data.byteLength}\0`);
  const combined = new Uint8Array(header.length + data.length);
  combined.set(header, 0);
  combined.set(data, header.length);
  const hashBuf = await crypto.subtle.digest('SHA-1', combined);
  const arr = new Uint8Array(hashBuf);
  let hex = '';
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, '0');
  }
  return hex;
}

export function encodeGitHubPath(path) {
  return String(path || '')
    .split('/')
    .filter(Boolean)
    .map((seg) => encodeURIComponent(seg))
    .join('/');
}

function parseReadableError(status, payload, path) {
  const apiMsg = payload && typeof payload.message === 'string' ? payload.message : '';
  if (status === 401) {
    return 'GitHub token expired or invalid (401). Please sign in again.';
  }
  if (status === 403) {
    if (/rate limit/i.test(apiMsg)) {
      return 'GitHub API rate limit reached. Wait a minute and try again.';
    }
    if (/workflow/i.test(apiMsg) || /\.github\/workflows/i.test(String(path))) {
      return 'Permission denied (403): your token lacks the "workflow" scope required to create or update GitHub Actions workflows.';
    }
    return apiMsg || 'Access denied by GitHub (403). Check your token permissions.';
  }
  if (status === 404) {
    return apiMsg || 'Resource not found on GitHub (404).';
  }
  if (status === 409) {
    return apiMsg || 'Repository conflict or empty repository (409).';
  }
  if (status === 422) {
    const firstErr = Array.isArray(payload?.errors) && payload.errors[0]?.message ? ` (${payload.errors[0].message})` : '';
    return `${apiMsg || 'Validation failed (422)'}${firstErr}`;
  }
  return apiMsg || `GitHub API error (${status})`;
}

function parseNextLink(linkHeader) {
  if (!linkHeader) return null;
  const parts = linkHeader.split(',');
  for (const part of parts) {
    const m = part.match(/<([^>]+)>;\s*rel="next"/);
    if (m) return m[1];
  }
  return null;
}

export async function ghFetchRaw(pathOrUrl, options = {}) {
  const {
    method = 'GET',
    body = null,
    headers = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
    token = state.token,
    accept = 'application/vnd.github+json',
    retries = 2,
  } = options;

  const url = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `${API_BASE}${pathOrUrl}`;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const reqHeaders = {
        Accept: accept,
        'X-GitHub-Api-Version': '2022-11-28',
        ...headers,
      };
      if (token) reqHeaders.Authorization = `Bearer ${token}`;
      if (body !== null && !reqHeaders['Content-Type']) {
        reqHeaders['Content-Type'] = 'application/json';
      }

      const res = await fetch(url, {
        method,
        headers: reqHeaders,
        body: body !== null ? (typeof body === 'string' ? body : JSON.stringify(body)) : undefined,
        signal: controller.signal,
      });

      clearTimeout(timer);

      // Capture OAuth scopes whenever GitHub returns them (classic PATs)
      const scopesHdr = res.headers.get('x-oauth-scopes');
      if (scopesHdr !== null) {
        const parsed = scopesHdr
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        state.tokenScopes = new Set(parsed);
      }

      // Secondary rate limit retry
      if ((res.status === 429 || (res.status === 403 && res.headers.get('retry-after'))) && attempt < retries) {
        const retrySec = Math.min(Number(res.headers.get('retry-after')) || (attempt + 1) * 2, 10);
        await new Promise((r) => setTimeout(r, retrySec * 1000));
        continue;
      }

      if (res.status === 401) {
        let payload = null;
        try {
          payload = await res.json();
        } catch {}
        if (unauthorizedHandler && !options.skipUnauthorizedHandler) {
          unauthorizedHandler();
        }
        throw new GitHubApiError(parseReadableError(401, payload, pathOrUrl), {
          status: 401,
          code: 'UNAUTHORIZED',
          details: payload,
        });
      }

      if (!res.ok) {
        let payload = null;
        try {
          payload = await res.json();
        } catch {}
        throw new GitHubApiError(parseReadableError(res.status, payload, pathOrUrl), {
          status: res.status,
          code: `HTTP_${res.status}`,
          details: payload,
        });
      }

      if (res.status === 204) {
        return { data: null, res };
      }

      const contentType = res.headers.get('content-type') || '';
      if (contentType.includes('application/json')) {
        const data = await res.json();
        return { data, res };
      }
      const text = await res.text();
      return { data: text, res };
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof GitHubApiError) throw err;
      if (err && err.name === 'AbortError') {
        throw new GitHubApiError(`Request timed out after ${Math.round(timeoutMs / 1000)}s. Check your connection and try again.`, {
          status: 0,
          code: 'TIMEOUT',
        });
      }
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, (attempt + 1) * 800));
        continue;
      }
      throw new GitHubApiError(err?.message || 'Network error while contacting GitHub.', {
        status: 0,
        code: 'NETWORK_ERROR',
      });
    }
  }
}

export async function ghFetch(pathOrUrl, options = {}) {
  const { data } = await ghFetchRaw(pathOrUrl, options);
  return data;
}

export async function ghFetchAllPages(path, options = {}) {
  const maxPages = options.maxPages || 20;
  const results = [];
  let nextUrl = path;
  let page = 0;

  while (nextUrl && page < maxPages) {
    const { data, res } = await ghFetchRaw(nextUrl, options);
    if (Array.isArray(data)) {
      results.push(...data);
    } else {
      return data;
    }
    nextUrl = parseNextLink(res.headers.get('link'));
    page += 1;
  }
  return results;
}

/**
 * Fetches the current branch commit, tree SHA, and full recursive tree entries.
 * Only reports `isEmpty: true` when GitHub confirms the repository is genuinely empty (HTTP 409).
 */
export async function fetchBranchTree(owner, repo, branch) {
  const encodedBranch = encodeURIComponent(branch);
  let refData;
  try {
    refData = await ghFetch(`/repos/${owner}/${repo}/git/ref/heads/${encodedBranch}`);
  } catch (err) {
    if (isEmptyRepoError(err)) {
      return { isEmpty: true, commitSha: null, treeSha: null, entries: [] };
    }
    // Check if the repo itself is empty via commits endpoint only when ref returns 404
    if (err.status === 404) {
      try {
        await ghFetch(`/repos/${owner}/${repo}/commits?per_page=1`);
      } catch (commitErr) {
        if (isEmptyRepoError(commitErr)) {
          return { isEmpty: true, commitSha: null, treeSha: null, entries: [] };
        }
      }
      throw new GitHubApiError(`Branch "${branch}" was not found in ${owner}/${repo}.`, {
        status: 404,
        code: 'BRANCH_NOT_FOUND',
      });
    }
    throw err;
  }

  const commitSha = refData?.object?.sha;
  if (!commitSha) {
    throw new GitHubApiError(`Could not read commit SHA for branch "${branch}".`, { status: 500 });
  }

  const commitData = await ghFetch(`/repos/${owner}/${repo}/git/commits/${commitSha}`);
  const treeSha = commitData?.tree?.sha;
  const treeData = await ghFetch(`/repos/${owner}/${repo}/git/trees/${treeSha}?recursive=1`);
  return {
    isEmpty: false,
    commitSha,
    treeSha,
    truncated: Boolean(treeData?.truncated),
    entries: Array.isArray(treeData?.tree) ? treeData.tree : [],
  };
}

/**
 * Atomic multi-file push via Git Data API.
 * - Compares BOTH SHA-1 and file mode (so gradlew / *.sh mode 100755 is always fixed).
 * - Bootstraps ONLY when the repository is genuinely empty.
 * - Returns { uploadedCount, skippedCount, modeUpdatedCount, commitSha, noChanges }.
 */
export async function atomicPushFiles({
  owner,
  repo,
  branch,
  files,
  deletePaths = [],
  message = 'Update files via KyroBot Studio',
  wipeExisting = false,
  onProgress = null,
}) {
  const report = (pct, label) => {
    if (typeof onProgress === 'function') onProgress(pct, label);
  };

  report(5, 'Reading branch state...');
  const branchState = await fetchBranchTree(owner, repo, branch);

  // Truly empty repo bootstrap via Contents API for first file, then commit remaining
  if (branchState.isEmpty) {
    if (!files.length) {
      throw new GitHubApiError('No files to push to empty repository.', { status: 400 });
    }
    report(15, 'Bootstrapping empty repository...');
    const first = files[0];
    await ghFetch(`/repos/${owner}/${repo}/contents/${encodeGitHubPath(first.path)}`, {
      method: 'PUT',
      body: {
        message: files.length === 1 ? message : `Initialize repository with ${first.path}`,
        content: uint8ToBase64(first.bytes),
        branch,
      },
    });
    if (files.length === 1) {
      report(100, 'Repository initialized');
      return { uploadedCount: 1, skippedCount: 0, modeUpdatedCount: 0, commitSha: null, noChanges: false };
    }
    // Re-fetch now-initialized branch and push remaining files atomically
    return atomicPushFiles({
      owner,
      repo,
      branch,
      files,
      message,
      wipeExisting: false,
      onProgress,
    });
  }

  const existingByPath = new Map();
  for (const entry of branchState.entries) {
    if (entry.type === 'blob') {
      existingByPath.set(entry.path, { sha: entry.sha, mode: entry.mode });
    }
  }

  const treeEntries = [];
  let uploadedCount = 0;
  let skippedCount = 0;
  let modeUpdatedCount = 0;

  const total = files.length || 1;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    const cleanPath = String(f.path || '').replace(/^\/+/, '');
    if (!cleanPath) continue;
    const bytes = f.bytes instanceof Uint8Array ? f.bytes : new TextEncoder().encode(String(f.bytes ?? ''));
    const desiredMode = f.mode || (isExecutablePath(cleanPath) ? '100755' : '100644');
    const localSha = await gitBlobSha1(bytes);
    const existing = existingByPath.get(cleanPath);

    if (!wipeExisting && existing && existing.sha === localSha) {
      if (existing.mode === desiredMode) {
        skippedCount += 1;
        report(10 + Math.round(((i + 1) / total) * 65), `Skipped unchanged (${i + 1}/${total})`);
        continue;
      }
      // Content matches, but executable bit / mode is wrong: reuse existing blob SHA with fixed mode!
      treeEntries.push({
        path: cleanPath,
        mode: desiredMode,
        type: 'blob',
        sha: existing.sha,
      });
      modeUpdatedCount += 1;
      report(10 + Math.round(((i + 1) / total) * 65), `Fixing mode: ${cleanPath}`);
      continue;
    }

    if (wipeExisting && existing && existing.sha === localSha) {
      // Under wipeExisting we still need the entry in the new tree, but we can reuse the existing blob SHA
      treeEntries.push({
        path: cleanPath,
        mode: desiredMode,
        type: 'blob',
        sha: existing.sha,
      });
      if (existing.mode !== desiredMode) {
        modeUpdatedCount += 1;
      } else {
        skippedCount += 1;
      }
      report(10 + Math.round(((i + 1) / total) * 65), `Reusing blob (${i + 1}/${total})`);
      continue;
    }

    report(10 + Math.round(((i + 1) / total) * 65), `Uploading ${cleanPath} (${i + 1}/${total})`);
    const blobRes = await ghFetch(`/repos/${owner}/${repo}/git/blobs`, {
      method: 'POST',
      body: {
        content: uint8ToBase64(bytes),
        encoding: 'base64',
      },
    });
    treeEntries.push({
      path: cleanPath,
      mode: desiredMode,
      type: 'blob',
      sha: blobRes.sha,
    });
    uploadedCount += 1;
  }

  let deletedCount = 0;
  if (!wipeExisting && Array.isArray(deletePaths) && deletePaths.length) {
    const pushedSet = new Set(files.map((f) => String(f.path || '').replace(/^\/+/, '')));
    for (const rawDel of deletePaths) {
      const delPath = String(rawDel || '').replace(/^\/+/, '');
      if (!delPath || pushedSet.has(delPath)) continue;
      if (existingByPath.has(delPath)) {
        treeEntries.push({
          path: delPath,
          mode: '100644',
          type: 'blob',
          sha: null,
        });
        deletedCount += 1;
      }
    }
  }

  if (!wipeExisting && treeEntries.length === 0) {
    report(100, 'All files already up to date');
    return { uploadedCount: 0, skippedCount, modeUpdatedCount: 0, deletedCount: 0, commitSha: branchState.commitSha, noChanges: true };
  }

  report(82, 'Building Git tree...');
  const treeBody = wipeExisting
    ? { tree: treeEntries }
    : { base_tree: branchState.treeSha, tree: treeEntries };
  const newTree = await ghFetch(`/repos/${owner}/${repo}/git/trees`, {
    method: 'POST',
    body: treeBody,
  });

  report(90, 'Creating atomic commit...');
  const newCommit = await ghFetch(`/repos/${owner}/${repo}/git/commits`, {
    method: 'POST',
    body: {
      message,
      tree: newTree.sha,
      parents: [branchState.commitSha],
    },
  });

  report(96, `Updating ${branch} ref...`);
  await ghFetch(`/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
    method: 'PATCH',
    body: { sha: newCommit.sha, force: false },
  });

  report(100, 'Done');
  return {
    uploadedCount,
    skippedCount,
    modeUpdatedCount,
    deletedCount,
    commitSha: newCommit.sha,
    noChanges: false,
  };
}

/**
 * Deletes one or more file/folder paths in a SINGLE atomic Git commit.
 * Throws if none of the requested paths exist in the branch tree.
 */
export async function atomicDeletePaths({ owner, repo, branch, paths, message }) {
  const cleanTargets = (paths || []).map((p) => String(p || '').replace(/^\/+|\/+$/g, '')).filter(Boolean);
  if (!cleanTargets.length) {
    throw new GitHubApiError('No paths selected for deletion.', { status: 400 });
  }

  const branchState = await fetchBranchTree(owner, repo, branch);
  if (branchState.isEmpty) {
    throw new GitHubApiError('Repository is empty; nothing to delete.', { status: 404 });
  }

  const matchedBlobs = [];
  for (const entry of branchState.entries) {
    if (entry.type !== 'blob') continue;
    const hit = cleanTargets.some((t) => entry.path === t || entry.path.startsWith(`${t}/`));
    if (hit) matchedBlobs.push(entry.path);
  }

  if (!matchedBlobs.length) {
    throw new GitHubApiError(`File not found on branch "${branch}": ${cleanTargets.join(', ')}`, {
      status: 404,
      code: 'PATH_NOT_FOUND',
    });
  }

  const deleteEntries = matchedBlobs.map((p) => ({
    path: p,
    mode: '100644',
    type: 'blob',
    sha: null,
  }));

  const newTree = await ghFetch(`/repos/${owner}/${repo}/git/trees`, {
    method: 'POST',
    body: {
      base_tree: branchState.treeSha,
      tree: deleteEntries,
    },
  });

  const commitMsg =
    message ||
    (matchedBlobs.length === 1 ? `Delete ${matchedBlobs[0]}` : `Delete ${matchedBlobs.length} files via KyroBot Studio`);

  const newCommit = await ghFetch(`/repos/${owner}/${repo}/git/commits`, {
    method: 'POST',
    body: {
      message: commitMsg,
      tree: newTree.sha,
      parents: [branchState.commitSha],
    },
  });

  await ghFetch(`/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
    method: 'PATCH',
    body: { sha: newCommit.sha, force: false },
  });

  return { deletedCount: matchedBlobs.length, deletedPaths: matchedBlobs, commitSha: newCommit.sha };
}

/**
 * Renames or moves a file in a SINGLE atomic Git commit using the existing blob SHA
 * (preserves exact bytes for both text and binary files).
 */
export async function atomicRenameFile({ owner, repo, branch, oldPath, newPath, message }) {
  const from = String(oldPath || '').replace(/^\/+/, '');
  const to = String(newPath || '').replace(/^\/+/, '');
  if (!from || !to || from === to) {
    throw new GitHubApiError('Provide a different destination path.', { status: 400 });
  }

  const branchState = await fetchBranchTree(owner, repo, branch);
  if (branchState.isEmpty) {
    throw new GitHubApiError('Repository is empty.', { status: 404 });
  }

  const existing = branchState.entries.find((e) => e.type === 'blob' && e.path === from);
  if (!existing) {
    throw new GitHubApiError(`Source file "${from}" was not found on branch "${branch}".`, { status: 404 });
  }

  const conflict = branchState.entries.find((e) => e.type === 'blob' && e.path === to);
  if (conflict) {
    throw new GitHubApiError(`Destination "${to}" already exists on branch "${branch}".`, { status: 409 });
  }

  const newMode = isExecutablePath(to) ? '100755' : existing.mode || '100644';

  const newTree = await ghFetch(`/repos/${owner}/${repo}/git/trees`, {
    method: 'POST',
    body: {
      base_tree: branchState.treeSha,
      tree: [
        { path: to, mode: newMode, type: 'blob', sha: existing.sha },
        { path: from, mode: existing.mode || '100644', type: 'blob', sha: null },
      ],
    },
  });

  const newCommit = await ghFetch(`/repos/${owner}/${repo}/git/commits`, {
    method: 'POST',
    body: {
      message: message || `Rename ${from} to ${to}`,
      tree: newTree.sha,
      parents: [branchState.commitSha],
    },
  });

  await ghFetch(`/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
    method: 'PATCH',
    body: { sha: newCommit.sha, force: false },
  });

  return { oldPath: from, newPath: to, sha: existing.sha, commitSha: newCommit.sha };
}
