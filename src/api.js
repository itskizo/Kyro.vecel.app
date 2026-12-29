// Single GitHub REST & Git Data API client:
// - Inline UTF-8 text in ~1 MB chained POST /git/trees batches (fewer requests)
// - Binary-only POST /git/blobs with max 2 parallel uploads + IndexedDB resume cache
// - Sliding-window write limiter (< 80 writes/min) + full 429/403 rate-limit countdown & backoff
// - XMLHttpRequest upload.onprogress real byte tracking + 60s stall timeout + 5 retries + offline wait
// - Single final commit (no partial checkpoint commits on branch)
// - 401 pause -> GET /user verify -> prompt new token & resume (never deletes saved token on 401)

import { state } from './state.js';
import { hasCachedBlob, putCachedBlob, deleteCachedBlobs } from './blob-cache.js';

const API_BASE = 'https://api.github.com';
const DEFAULT_TIMEOUT_MS = 30000;
const STALL_TIMEOUT_MS = 60000;
const MAX_INLINE_TEXT_BYTES = 900 * 1024;
const MAX_TREE_BATCH_BYTES = 950 * 1024;
const MAX_TREE_BATCH_ENTRIES = 200;
const MAX_PARALLEL_BLOBS = 2;
const MAX_FILE_RETRIES = 5;

let authRecoveryHandler = null;
let inFlightAuthRecovery = null;

// Test-tunable timing & rate-limit configuration
const runtimeConfig = {
  maxWritesPerMinute: 72, // Safely under GitHub's ~80/min secondary limit
  minWriteGapMs: 120,
  sleepScaleMs: 1000, // 1000ms = real-time 1s; tests can lower this
  stallTimeoutMs: STALL_TIMEOUT_MS,
  minRateLimitWaitSec: 60,
};

export function configureApiRuntime(overrides = {}) {
  Object.assign(runtimeConfig, overrides);
}

export function setAuthRecoveryHandler(fn) {
  authRecoveryHandler = fn;
}

// Legacy alias kept for compatibility if anything imports it
export function setUnauthorizedHandler(fn) {
  authRecoveryHandler = fn;
}

export class GitHubApiError extends Error {
  constructor(message, { status = 0, code = 'API_ERROR', details = null, alreadyNotified = false } = {}) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
    this.code = code;
    this.details = details;
    this.alreadyNotified = alreadyNotified;
  }
}

export function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || err.code === 'ABORTED' || err.code === 'AUTH_CANCELLED'));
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
    if (b === 0) return true;
    if (b < 7 || (b > 14 && b < 32 && b !== 27)) suspicious++;
  }
  return suspicious / sampleLen > 0.1;
}

export function tryDecodeStrictUtf8(bytes, filename = '') {
  if (BINARY_EXT_RE.test(String(filename || ''))) return null;
  if (!(bytes instanceof Uint8Array)) return null;
  if (bytes.byteLength > MAX_INLINE_TEXT_BYTES) return null;
  for (let i = 0; i < bytes.length; i++) {
    if (bytes[i] === 0) return null;
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
}

export function b64EncodeUnicode(str) {
  return uint8ToBase64(new TextEncoder().encode(String(str ?? '')));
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

function checkAborted(signal) {
  if (signal && signal.aborted) {
    throw new GitHubApiError('Upload cancelled.', { status: 0, code: 'ABORTED', alreadyNotified: true });
  }
}

export function sleepAbortable(ms, signal) {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new GitHubApiError('Upload cancelled.', { status: 0, code: 'ABORTED', alreadyNotified: true }));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new GitHubApiError('Upload cancelled.', { status: 0, code: 'ABORTED', alreadyNotified: true }));
    };
    const timer = setTimeout(() => {
      if (signal) signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function countdownWait(totalSec, reasonLabel, signal, onStatus) {
  const secs = Math.max(1, Math.ceil(totalSec));
  for (let rem = secs; rem > 0; rem--) {
    checkAborted(signal);
    if (typeof onStatus === 'function') {
      onStatus(`${reasonLabel} (${rem}s remaining)...`);
    }
    await sleepAbortable(runtimeConfig.sleepScaleMs, signal);
  }
}

export async function waitUntilOnline(signal, onStatus) {
  if (typeof navigator === 'undefined' || navigator.onLine !== false) return;
  if (typeof onStatus === 'function') {
    onStatus('Network offline — waiting to reconnect...');
  }
  await new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(new GitHubApiError('Upload cancelled.', { status: 0, code: 'ABORTED', alreadyNotified: true }));
      return;
    }
    const cleanup = () => {
      if (typeof window !== 'undefined') window.removeEventListener('online', onOnline);
      if (signal) signal.removeEventListener('abort', onAbort);
      clearInterval(poll);
    };
    const onOnline = () => {
      cleanup();
      resolve();
    };
    const onAbort = () => {
      cleanup();
      reject(new GitHubApiError('Upload cancelled.', { status: 0, code: 'ABORTED', alreadyNotified: true }));
    };
    if (typeof window !== 'undefined') window.addEventListener('online', onOnline);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    const poll = setInterval(() => {
      if (typeof navigator !== 'undefined' && navigator.onLine !== false) {
        onOnline();
      }
    }, Math.max(200, Math.min(1000, runtimeConfig.sleepScaleMs)));
  });
  if (typeof onStatus === 'function') {
    onStatus('Back online — resuming...');
  }
}

// Sliding-window write limiter to stay safely under GitHub's ~80 writes/minute limit
const writeTimestamps = [];
let writeQueueChain = Promise.resolve();

export function resetWriteLimiter() {
  writeTimestamps.length = 0;
  writeQueueChain = Promise.resolve();
}

function acquireWriteSlot(signal, onStatus) {
  const run = async () => {
    checkAborted(signal);
    const windowMs = 60 * runtimeConfig.sleepScaleMs;
    while (true) {
      checkAborted(signal);
      const now = Date.now();
      while (writeTimestamps.length && now - writeTimestamps[0] >= windowMs) {
        writeTimestamps.shift();
      }
      if (writeTimestamps.length < runtimeConfig.maxWritesPerMinute) {
        const last = writeTimestamps[writeTimestamps.length - 1] || 0;
        const gap = now - last;
        if (gap < runtimeConfig.minWriteGapMs) {
          await sleepAbortable(runtimeConfig.minWriteGapMs - gap, signal);
        }
        writeTimestamps.push(Date.now());
        return;
      }
      const waitMs = Math.max(runtimeConfig.sleepScaleMs, windowMs - (now - writeTimestamps[0]) + 100);
      const waitSec = Math.ceil(waitMs / runtimeConfig.sleepScaleMs);
      await countdownWait(waitSec, 'Pacing writes (<80/min)', signal, onStatus);
    }
  };
  writeQueueChain = writeQueueChain.then(run, run);
  return writeQueueChain;
}

function isRateLimitResponse(status, headersMap, payload) {
  if (status === 429) return true;
  if (status !== 403) return false;
  if (headersMap['retry-after']) return true;
  if (headersMap['x-ratelimit-remaining'] === '0') return true;
  const msg = String(payload?.message || '');
  return /rate limit|secondary rate|abuse|too many/i.test(msg);
}

function computeRateLimitWaitSec(headersMap, attempt) {
  const retryAfter = Number(headersMap['retry-after']);
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.max(5, Math.ceil(retryAfter));
  }
  if (headersMap['x-ratelimit-remaining'] === '0' && headersMap['x-ratelimit-reset']) {
    const resetEpoch = Number(headersMap['x-ratelimit-reset']);
    const nowEpoch = Math.floor(Date.now() / 1000);
    if (Number.isFinite(resetEpoch) && resetEpoch > nowEpoch) {
      return Math.min(3600, Math.max(10, resetEpoch - nowEpoch + 2));
    }
  }
  // No retry-after / reset header -> wait at least 60s with backoff
  return Math.max(runtimeConfig.minRateLimitWaitSec, runtimeConfig.minRateLimitWaitSec * (attempt + 1));
}

function parseReadableError(status, payload, path) {
  const apiMsg = payload && typeof payload.message === 'string' ? payload.message : '';
  if (status === 401) {
    return 'GitHub token expired or invalid (401).';
  }
  if (status === 403) {
    if (/rate limit|secondary rate|abuse/i.test(apiMsg)) {
      return 'GitHub API rate limit reached. Wait a moment and try again.';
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

function captureScopesHeader(scopesHdr) {
  if (scopesHdr !== null && scopesHdr !== undefined) {
    const parsed = String(scopesHdr)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
    state.tokenScopes = new Set(parsed);
  }
}

/**
 * Handles HTTP 401 safely:
 * 1. Serializes concurrent 401s through a single shared promise (no duplicate modals/toasts).
 * 2. Verifies with GET /user first. If /user succeeds, resumes immediately!
 * 3. If /user returns 401, calls authRecoveryHandler() to prompt user for a new token.
 * 4. Keeps saved kyro_gh_token untouched unless user replaces it or signs out.
 */
async function recoverFrom401(signal, onStatus) {
  if (inFlightAuthRecovery) return inFlightAuthRecovery;

  inFlightAuthRecovery = (async () => {
    checkAborted(signal);
    if (typeof onStatus === 'function') onStatus('401 received — verifying GitHub token...');

    // Verify with GET /user without triggering recovery recursion
    try {
      await ghFetchRaw('/user', {
        method: 'GET',
        token: state.token,
        skipAuthRecovery: true,
        retries: 1,
        signal,
      });
      // Token is actually still valid (transient 401)!
      return true;
    } catch (verifyErr) {
      if (isAbortError(verifyErr)) throw verifyErr;
      if (verifyErr.status !== 401) {
        // Network/5xx during verify — don't assume token is bad
        return true;
      }
    }

    if (typeof authRecoveryHandler !== 'function') {
      return false;
    }

    if (typeof onStatus === 'function') onStatus('Paused — waiting for updated GitHub token...');
    const updated = await authRecoveryHandler();
    return Boolean(updated);
  })();

  try {
    return await inFlightAuthRecovery;
  } finally {
    inFlightAuthRecovery = null;
  }
}

function headersToLowerMap(headersObj) {
  const map = {};
  if (!headersObj) return map;
  if (typeof headersObj.forEach === 'function') {
    headersObj.forEach((v, k) => {
      map[String(k).toLowerCase()] = v;
    });
  } else if (typeof headersObj === 'string') {
    headersObj.split(/\r?\n/).forEach((line) => {
      const idx = line.indexOf(':');
      if (idx > 0) {
        map[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
      }
    });
  }
  return map;
}

export async function ghFetchRaw(pathOrUrl, options = {}) {
  const {
    method = 'GET',
    body = null,
    headers = {},
    timeoutMs = DEFAULT_TIMEOUT_MS,
    token = null,
    accept = 'application/vnd.github+json',
    retries = MAX_FILE_RETRIES,
    skipAuthRecovery = false,
    skipUnauthorizedHandler = false,
    signal = null,
    onStatus = null,
  } = options;

  const url = /^https?:\/\//i.test(pathOrUrl) ? pathOrUrl : `${API_BASE}${pathOrUrl}`;
  const isMutation = method !== 'GET' && method !== 'HEAD';
  const noRecover = skipAuthRecovery || skipUnauthorizedHandler;

  for (let attempt = 0; attempt <= retries; attempt++) {
    checkAborted(signal);
    await waitUntilOnline(signal, onStatus);
    if (isMutation) {
      await acquireWriteSlot(signal, onStatus);
    }

    const controller = new AbortController();
    let timedOut = false;
    const onExtAbort = () => controller.abort();
    if (signal) {
      if (signal.aborted) checkAborted(signal);
      signal.addEventListener('abort', onExtAbort, { once: true });
    }
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);

    try {
      const activeToken = token !== null ? token : state.token;
      const reqHeaders = {
        Accept: accept,
        'X-GitHub-Api-Version': '2022-11-28',
        ...headers,
      };
      if (activeToken) reqHeaders.Authorization = `Bearer ${activeToken}`;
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
      if (signal) signal.removeEventListener('abort', onExtAbort);

      const hdrMap = headersToLowerMap(res.headers);
      captureScopesHeader(hdrMap['x-oauth-scopes'] ?? null);

      if (res.status === 401) {
        let payload = null;
        try {
          payload = await res.json();
        } catch {}
        if (!noRecover && token === null) {
          const recovered = await recoverFrom401(signal, onStatus);
          if (recovered) {
            // Retry immediately with updated state.token without consuming retry budget
            attempt = Math.max(-1, attempt - 1);
            continue;
          }
          throw new GitHubApiError(parseReadableError(401, payload, pathOrUrl), {
            status: 401,
            code: 'AUTH_CANCELLED',
            details: payload,
            alreadyNotified: true,
          });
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

        if (isRateLimitResponse(res.status, hdrMap, payload) && attempt < retries) {
          const waitSec = computeRateLimitWaitSec(hdrMap, attempt);
          await countdownWait(waitSec, 'GitHub rate limit — resuming automatically', signal, onStatus);
          continue;
        }

        const isTransient5xx = res.status >= 500 && res.status <= 504;
        if (isTransient5xx && attempt < retries) {
          const waitSec = Math.min(30, (attempt + 1) * 4);
          await countdownWait(waitSec, `GitHub server error (${res.status}) — retrying`, signal, onStatus);
          continue;
        }

        throw new GitHubApiError(parseReadableError(res.status, payload, pathOrUrl), {
          status: res.status,
          code: `HTTP_${res.status}`,
          details: payload,
        });
      }

      if (res.status === 204) {
        return { data: null, res };
      }

      const contentType = hdrMap['content-type'] || '';
      if (contentType.includes('application/json')) {
        const data = await res.json();
        return { data, res };
      }
      const text = await res.text();
      return { data: text, res };
    } catch (err) {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onExtAbort);

      if (isAbortError(err)) throw err;
      if (signal && signal.aborted) checkAborted(signal);
      if (err instanceof GitHubApiError) throw err;

      // Retry timeouts & network drops up to `retries` times!
      if (attempt < retries) {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          await waitUntilOnline(signal, onStatus);
          continue;
        }
        const reason = timedOut ? 'Request timed out — retrying' : 'Network error — retrying';
        const waitSec = Math.min(20, (attempt + 1) * 3);
        await countdownWait(waitSec, reason, signal, onStatus);
        continue;
      }

      if (timedOut) {
        throw new GitHubApiError(`Request timed out after ${Math.round(timeoutMs / 1000)}s.`, {
          status: 0,
          code: 'TIMEOUT',
        });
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

/**
 * XMLHttpRequest-based JSON uploader with real byte upload progress (`xhr.upload.onprogress`),
 * 60-second stall-only timeout (resets whenever bytes move), 5 retries, rate-limit countdown,
 * offline wait, and 401 pause-and-resume recovery.
 */
export async function xhrUploadJson(path, options = {}) {
  const {
    method = 'POST',
    body = {},
    signal = null,
    retries = MAX_FILE_RETRIES,
    stallTimeoutMs = runtimeConfig.stallTimeoutMs,
    onUploadProgress = null,
    onUploadComplete = null,
    onStatus = null,
  } = options;

  // Fallback to ghFetchRaw if XMLHttpRequest is not available in environment
  if (typeof XMLHttpRequest === 'undefined') {
    const payloadStr = typeof body === 'string' ? body : JSON.stringify(body);
    const total = payloadStr.length;
    if (typeof onUploadProgress === 'function') onUploadProgress(0, total);
    const { data } = await ghFetchRaw(path, {
      method,
      body: payloadStr,
      timeoutMs: stallTimeoutMs,
      retries,
      signal,
      onStatus,
    });
    if (typeof onUploadProgress === 'function') onUploadProgress(total, total);
    return data;
  }

  const url = /^https?:\/\//i.test(path) ? path : `${API_BASE}${path}`;
  const payloadStr = typeof body === 'string' ? body : JSON.stringify(body);

  for (let attempt = 0; attempt <= retries; attempt++) {
    checkAborted(signal);
    await waitUntilOnline(signal, onStatus);
    await acquireWriteSlot(signal, onStatus);

    try {
      const result = await new Promise((resolve, reject) => {
        const xhr = new XMLHttpRequest();
        let settled = false;
        let stallTimer = null;
        let lastLoaded = -1;

        const clearWatchdog = () => {
          if (stallTimer) {
            clearTimeout(stallTimer);
            stallTimer = null;
          }
        };

        const armWatchdog = () => {
          clearWatchdog();
          stallTimer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
              xhr.abort();
            } catch {}
            reject({ kind: 'STALL_TIMEOUT' });
          }, stallTimeoutMs);
        };

        const onExtAbort = () => {
          if (settled) return;
          settled = true;
          clearWatchdog();
          try {
            xhr.abort();
          } catch {}
          reject(new GitHubApiError('Upload cancelled.', { status: 0, code: 'ABORTED', alreadyNotified: true }));
        };

        if (signal) {
          if (signal.aborted) {
            onExtAbort();
            return;
          }
          signal.addEventListener('abort', onExtAbort, { once: true });
        }

        const finishCleanup = () => {
          clearWatchdog();
          if (signal) signal.removeEventListener('abort', onExtAbort);
        };

        xhr.open(method, url, true);
        xhr.setRequestHeader('Accept', 'application/vnd.github+json');
        xhr.setRequestHeader('X-GitHub-Api-Version', '2022-11-28');
        xhr.setRequestHeader('Content-Type', 'application/json');
        if (state.token) {
          xhr.setRequestHeader('Authorization', `Bearer ${state.token}`);
        }

        if (xhr.upload) {
          xhr.upload.onprogress = (ev) => {
            if (settled) return;
            const loaded = Number(ev.loaded) || 0;
            const total = Number(ev.total) || payloadStr.length;
            if (loaded > lastLoaded) {
              lastLoaded = loaded;
              armWatchdog(); // Reset 60s stall timer whenever bytes move!
            }
            if (typeof onUploadProgress === 'function') {
              onUploadProgress(loaded, total);
            }
          };
          xhr.upload.onload = () => {
            if (settled) return;
            armWatchdog();
            if (typeof onUploadComplete === 'function') onUploadComplete();
          };
        }

        xhr.onreadystatechange = () => {
          if (!settled && xhr.readyState >= 2) {
            armWatchdog();
          }
        };

        xhr.onload = () => {
          if (settled) return;
          settled = true;
          finishCleanup();
          const hdrMap = headersToLowerMap(xhr.getAllResponseHeaders());
          captureScopesHeader(hdrMap['x-oauth-scopes'] ?? null);
          let parsed = null;
          try {
            parsed = xhr.responseText ? JSON.parse(xhr.responseText) : null;
          } catch {
            parsed = { message: xhr.responseText || '' };
          }
          resolve({ status: xhr.status, hdrMap, data: parsed });
        };

        xhr.onerror = () => {
          if (settled) return;
          settled = true;
          finishCleanup();
          reject({ kind: 'NETWORK_ERROR' });
        };

        xhr.onabort = () => {
          if (settled) return;
          settled = true;
          finishCleanup();
          reject(new GitHubApiError('Upload cancelled.', { status: 0, code: 'ABORTED', alreadyNotified: true }));
        };

        armWatchdog();
        try {
          xhr.send(payloadStr);
        } catch (sendErr) {
          if (!settled) {
            settled = true;
            finishCleanup();
            reject({ kind: 'NETWORK_ERROR', cause: sendErr });
          }
        }
      });

      const { status, hdrMap, data } = result;

      if (status >= 200 && status < 300) {
        return data;
      }

      if (status === 401) {
        const recovered = await recoverFrom401(signal, onStatus);
        if (recovered) {
          attempt = Math.max(-1, attempt - 1);
          continue;
        }
        throw new GitHubApiError(parseReadableError(401, data, path), {
          status: 401,
          code: 'AUTH_CANCELLED',
          details: data,
          alreadyNotified: true,
        });
      }

      if (isRateLimitResponse(status, hdrMap, data) && attempt < retries) {
        const waitSec = computeRateLimitWaitSec(hdrMap, attempt);
        await countdownWait(waitSec, 'GitHub rate limit — resuming automatically', signal, onStatus);
        continue;
      }

      if (status >= 500 && status <= 504 && attempt < retries) {
        const waitSec = Math.min(30, (attempt + 1) * 4);
        await countdownWait(waitSec, `GitHub error (${status}) — retrying`, signal, onStatus);
        continue;
      }

      throw new GitHubApiError(parseReadableError(status, data, path), {
        status,
        code: `HTTP_${status}`,
        details: data,
      });
    } catch (err) {
      if (isAbortError(err)) throw err;
      if (err instanceof GitHubApiError) throw err;

      if (attempt < retries) {
        if (typeof navigator !== 'undefined' && navigator.onLine === false) {
          await waitUntilOnline(signal, onStatus);
          continue;
        }
        const reason =
          err?.kind === 'STALL_TIMEOUT'
            ? `No bytes moved for ${Math.round(stallTimeoutMs / 1000)}s — retrying (${attempt + 1}/${retries})`
            : `Connection interrupted — retrying (${attempt + 1}/${retries})`;
        const waitSec = Math.min(20, (attempt + 1) * 3);
        await countdownWait(waitSec, reason, signal, onStatus);
        continue;
      }

      if (err?.kind === 'STALL_TIMEOUT') {
        throw new GitHubApiError(`Upload stalled with no bytes moving for ${Math.round(stallTimeoutMs / 1000)}s after ${retries} retries.`, {
          status: 0,
          code: 'TIMEOUT',
        });
      }
      throw new GitHubApiError('Network error during upload after multiple retries.', {
        status: 0,
        code: 'NETWORK_ERROR',
      });
    }
  }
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

export async function fetchBranchTree(owner, repo, branch, { signal = null, onStatus = null } = {}) {
  const encodedBranch = encodeURIComponent(branch);
  let refData;
  try {
    refData = await ghFetch(`/repos/${owner}/${repo}/git/ref/heads/${encodedBranch}`, { signal, onStatus });
  } catch (err) {
    if (isEmptyRepoError(err)) {
      return { isEmpty: true, commitSha: null, treeSha: null, entries: [] };
    }
    if (err.status === 404) {
      try {
        await ghFetch(`/repos/${owner}/${repo}/commits?per_page=1`, { signal, onStatus });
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

  const commitData = await ghFetch(`/repos/${owner}/${repo}/git/commits/${commitSha}`, { signal, onStatus });
  const treeSha = commitData?.tree?.sha;
  const treeData = await ghFetch(`/repos/${owner}/${repo}/git/trees/${treeSha}?recursive=1`, { signal, onStatus });
  return {
    isEmpty: false,
    commitSha,
    treeSha,
    truncated: Boolean(treeData?.truncated),
    entries: Array.isArray(treeData?.tree) ? treeData.tree : [],
  };
}

/**
 * Atomic single-commit push engine:
 * - UTF-8 text files (fatal: true, ignoreBOM: true, <= 900 KB) sent inline with "content" in ~1 MB POST /git/trees batches
 * - Binary files sent via POST /git/blobs with max 2 in parallel + IndexedDB resume cache (auto re-uploads if missing)
 * - Real byte-level progress (doneBytes / totalBytes, current file & size, speed MB/s, files left)
 * - Always creates ONE single commit at the end (no partial checkpoint commits on the branch)
 */
export async function atomicPushFiles({
  owner,
  repo,
  branch,
  files,
  deletePaths = [],
  message = 'Update files via KyroBot Studio',
  wipeExisting = false,
  signal = null,
  onProgress = null,
}) {
  const repoKey = `${owner}/${repo}`;
  const startTime = Date.now();
  let totalBytes = 0;
  let completedBytes = 0;
  const inFlightBytes = new Map();
  let filesLeft = files.length;
  let currentFileLabel = '';
  let statusOverride = '';
  let smoothedSpeedBps = 0;
  let lastSpeedSampleTime = startTime;
  let lastSpeedSampleBytes = 0;
  let lastBytesMovedAt = startTime;
  let lastEmitAt = 0;

  const emitProgress = (labelOverride = '', force = false) => {
    if (typeof onProgress !== 'function') return;
    const now = Date.now();
    if (!force && !labelOverride && now - lastEmitAt < 150) return;
    lastEmitAt = now;

    let activeBytes = 0;
    inFlightBytes.forEach((v) => {
      activeBytes += v;
    });
    const doneBytes = Math.min(totalBytes || 1, completedBytes + activeBytes);
    if (doneBytes > lastSpeedSampleBytes) {
      lastBytesMovedAt = now;
    }
    const dt = (now - lastSpeedSampleTime) / 1000;
    if (dt >= 0.5) {
      const delta = Math.max(0, doneBytes - lastSpeedSampleBytes);
      if (delta === 0 && now - lastBytesMovedAt > 3000) {
        smoothedSpeedBps = 0;
      } else {
        const inst = delta / dt;
        smoothedSpeedBps = smoothedSpeedBps > 0 ? smoothedSpeedBps * 0.6 + inst * 0.4 : inst;
      }
      lastSpeedSampleTime = now;
      lastSpeedSampleBytes = doneBytes;
    }
    const pct = totalBytes > 0 ? Math.min(99, Math.round((doneBytes / totalBytes) * 100)) : 50;
    const textLabel = labelOverride || currentFileLabel || 'Working...';
    onProgress(pct, textLabel, {
      doneBytes,
      totalBytes,
      speedBps: smoothedSpeedBps,
      filesLeft,
      currentFile: currentFileLabel,
      statusMessage: statusOverride,
    });
  };

  const onStatus = (msg) => {
    statusOverride = msg;
    emitProgress('', true);
  };

  checkAborted(signal);
  emitProgress('Reading branch state...');
  const branchState = await fetchBranchTree(owner, repo, branch, { signal, onStatus });

  // Helper to resolve a file item (either Web Worker `loadPrepared` or raw `bytes`)
  const prepareItem = async (f) => {
    const cleanPath = String(f.path || '').replace(/^\/+/, '');
    if (typeof f.loadPrepared === 'function') {
      const prep = await f.loadPrepared();
      return {
        path: cleanPath,
        mode: f.mode || (isExecutablePath(cleanPath) ? '100755' : '100644'),
        sha: prep.sha,
        size: prep.size,
        isText: Boolean(prep.isText),
        text: prep.text ?? null,
        base64: prep.base64 ?? null,
        _raw: f,
      };
    }
    const bytes = f.bytes instanceof Uint8Array ? f.bytes : new TextEncoder().encode(String(f.bytes ?? ''));
    const sha = await gitBlobSha1(bytes);
    const text = tryDecodeStrictUtf8(bytes, cleanPath);
    return {
      path: cleanPath,
      mode: f.mode || (isExecutablePath(cleanPath) ? '100755' : '100644'),
      sha,
      size: bytes.byteLength,
      isText: text !== null,
      text,
      base64: text === null ? uint8ToBase64(bytes) : null,
      _raw: f,
    };
  };

  // Truly empty repo bootstrap via Contents API for first file, then push remaining in 1 atomic commit
  if (branchState.isEmpty) {
    if (!files.length) {
      throw new GitHubApiError('No files to push to empty repository.', { status: 400 });
    }
    emitProgress('Bootstrapping empty repository...');
    const firstPrep = await prepareItem(files[0]);
    const firstB64 = firstPrep.isText ? b64EncodeUnicode(firstPrep.text) : firstPrep.base64;
    await xhrUploadJson(`/repos/${owner}/${repo}/contents/${encodeGitHubPath(firstPrep.path)}`, {
      method: 'PUT',
      signal,
      onStatus,
      body: {
        message: files.length === 1 ? message : `Initialize repository with ${firstPrep.path}`,
        content: firstB64,
        branch,
      },
    });
    if (files.length === 1) {
      if (typeof onProgress === 'function') onProgress(100, 'Repository initialized', { doneBytes: firstPrep.size, totalBytes: firstPrep.size, speedBps: 0, filesLeft: 0 });
      return { uploadedCount: 1, skippedCount: 0, modeUpdatedCount: 0, deletedCount: 0, commitSha: null, noChanges: false };
    }
    return atomicPushFiles({
      owner,
      repo,
      branch,
      files,
      deletePaths,
      message,
      wipeExisting: false,
      signal,
      onProgress,
    });
  }

  const existingByPath = new Map();
  for (const entry of branchState.entries) {
    if (entry.type === 'blob') {
      existingByPath.set(entry.path, { sha: entry.sha, mode: entry.mode });
    }
  }

  // Pre-compute total byte budget from manifest sizes when available
  for (const f of files) {
    const est = Number(f.size) || (f.bytes ? f.bytes.byteLength : 0);
    totalBytes += Math.max(est, 1);
  }

  const inlineTextEntries = []; // { path, mode, type: 'blob', content, size }
  const modeOrReuseEntries = []; // { path, mode, type: 'blob', sha }
  const cachedBinaryEntries = []; // { path, mode, type: 'blob', sha, itemRef }
  const binaryToUpload = []; // prepared items needing POST /git/blobs

  let uploadedCount = 0;
  let skippedCount = 0;
  let modeUpdatedCount = 0;
  let cachedReusedCount = 0;
  let deletedCount = 0;

  // Phase 1: Classify every file (skip unchanged, cache-hit binaries, inline UTF-8 text, or queue binary upload)
  for (let i = 0; i < files.length; i++) {
    checkAborted(signal);
    const f = files[i];
    const cleanPath = String(f.path || '').replace(/^\/+/, '');
    if (!cleanPath) {
      filesLeft = Math.max(0, filesLeft - 1);
      continue;
    }

    currentFileLabel = `Scanning ${cleanPath}`;
    statusOverride = '';
    if (i % 10 === 0 || i === files.length - 1) emitProgress();

    const prep = await prepareItem(f);
    if (prep.size > 100 * 1024 * 1024) {
      throw new GitHubApiError(`File "${prep.path}" exceeds GitHub's 100 MB limit.`, { status: 413 });
    }

    // Refine totalBytes if manifest size was 0
    const prevEst = Number(f.size) || (f.bytes ? f.bytes.byteLength : 0);
    if (prevEst === 0 && prep.size > 0) totalBytes += prep.size;

    const existing = existingByPath.get(prep.path);

    if (!wipeExisting && existing && existing.sha === prep.sha) {
      completedBytes += prep.size;
      filesLeft = Math.max(0, filesLeft - 1);
      if (existing.mode === prep.mode) {
        skippedCount += 1;
        continue;
      }
      modeOrReuseEntries.push({ path: prep.path, mode: prep.mode, type: 'blob', sha: existing.sha });
      modeUpdatedCount += 1;
      continue;
    }

    if (wipeExisting && existing && existing.sha === prep.sha) {
      completedBytes += prep.size;
      filesLeft = Math.max(0, filesLeft - 1);
      modeOrReuseEntries.push({ path: prep.path, mode: prep.mode, type: 'blob', sha: existing.sha });
      if (existing.mode !== prep.mode) modeUpdatedCount += 1;
      else skippedCount += 1;
      continue;
    }

    if (prep.isText) {
      inlineTextEntries.push({
        path: prep.path,
        mode: prep.mode,
        type: 'blob',
        content: prep.text,
        size: prep.size,
      });
      continue;
    }

    // Binary file: check IndexedDB resume cache before uploading!
    const inCache = await hasCachedBlob(repoKey, prep.sha);
    if (inCache) {
      cachedBinaryEntries.push({
        path: prep.path,
        mode: prep.mode,
        type: 'blob',
        sha: prep.sha,
        size: prep.size,
        itemRef: f,
      });
      completedBytes += prep.size;
      filesLeft = Math.max(0, filesLeft - 1);
      cachedReusedCount += 1;
      continue;
    }

    // Drop base64 from memory until this binary's upload slot starts if worker can re-read lazily
    if (typeof f.loadPrepared === 'function') {
      prep.base64 = null;
    }
    binaryToUpload.push(prep);
  }

  // Phase 2: Upload binary blobs
  // - Small binaries (<= 2 MB): max 2 in parallel
  // - Large binaries (> 2 MB, e.g. 15 MB .so libs): 1 at a time so mobile upload bandwidth & RAM aren't starved
  const uploadedBinaryEntries = [];
  const LARGE_BINARY_THRESHOLD = 2 * 1024 * 1024;

  const uploadSingleBinary = async (item) => {
    checkAborted(signal);
    const shortName = item.path.split('/').pop() || item.path;
    const sizeLabel = item.size >= 1048576 ? `${(item.size / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(item.size / 1024))} KB`;
    currentFileLabel = `Encoding ${shortName} (${sizeLabel})...`;
    emitProgress('', true);

    let b64 = item.base64;
    if (!b64 && typeof item._raw?.loadBase64 === 'function') {
      const fresh = await item._raw.loadBase64();
      b64 = fresh.base64;
    } else if (!b64 && typeof item._raw?.loadPrepared === 'function') {
      const fresh = await item._raw.loadPrepared();
      b64 = fresh.base64;
    }

    currentFileLabel = `${shortName} (0.0 / ${sizeLabel})`;
    statusOverride = '';
    emitProgress('', true);

    const payloadJson = JSON.stringify({ content: b64, encoding: 'base64' });
    b64 = null; // Free intermediate base64 reference immediately
    const payloadTotal = payloadJson.length || 1;
    inFlightBytes.set(item.path, 0);

    try {
      const blobRes = await xhrUploadJson(`/repos/${owner}/${repo}/git/blobs`, {
        method: 'POST',
        body: payloadJson,
        signal,
        retries: MAX_FILE_RETRIES,
        onStatus,
        onUploadProgress: (loaded, total) => {
          const frac = total > 0 ? Math.min(1, loaded / total) : Math.min(1, loaded / payloadTotal);
          const sentFileBytes = Math.round(frac * item.size);
          inFlightBytes.set(item.path, sentFileBytes);
          const sentLabel = item.size >= 1048576
            ? `${(sentFileBytes / 1048576).toFixed(1)} / ${(item.size / 1048576).toFixed(1)} MB`
            : `${Math.round(sentFileBytes / 1024)} / ${Math.max(1, Math.round(item.size / 1024))} KB`;
          currentFileLabel = `${shortName} (${sentLabel})`;
          emitProgress();
        },
        onUploadComplete: () => {
          inFlightBytes.set(item.path, item.size);
          currentFileLabel = `${shortName} (${sizeLabel} — waiting for GitHub...)`;
          emitProgress('', true);
        },
      });
      statusOverride = '';
      await putCachedBlob(repoKey, blobRes.sha);
      uploadedBinaryEntries.push({
        path: item.path,
        mode: item.mode,
        type: 'blob',
        sha: blobRes.sha,
      });
      uploadedCount += 1;
    } finally {
      inFlightBytes.delete(item.path);
      completedBytes += item.size;
      filesLeft = Math.max(0, filesLeft - 1);
      emitProgress('', true);
    }
  };

  if (binaryToUpload.length > 0) {
    const smallBinaries = binaryToUpload.filter((b) => b.size <= LARGE_BINARY_THRESHOLD);
    const largeBinaries = binaryToUpload.filter((b) => b.size > LARGE_BINARY_THRESHOLD);

    if (smallBinaries.length > 0) {
      let cursor = 0;
      const workers = Array.from({ length: Math.min(MAX_PARALLEL_BLOBS, smallBinaries.length) }, async () => {
        while (cursor < smallBinaries.length) {
          checkAborted(signal);
          const idx = cursor++;
          await uploadSingleBinary(smallBinaries[idx]);
        }
      });
      await Promise.all(workers);
    }

    for (const big of largeBinaries) {
      checkAborted(signal);
      await uploadSingleBinary(big);
    }
  }

  // Build delete entries if requested
  const deleteEntries = [];
  if (!wipeExisting && Array.isArray(deletePaths) && deletePaths.length) {
    const pushedSet = new Set(files.map((f) => String(f.path || '').replace(/^\/+/, '')));
    for (const rawDel of deletePaths) {
      const delPath = String(rawDel || '').replace(/^\/+/, '');
      if (!delPath || pushedSet.has(delPath)) continue;
      if (existingByPath.has(delPath)) {
        deleteEntries.push({ path: delPath, mode: '100644', type: 'blob', sha: null });
        deletedCount += 1;
      }
    }
  }

  const totalTreeItems =
    inlineTextEntries.length +
    modeOrReuseEntries.length +
    cachedBinaryEntries.length +
    uploadedBinaryEntries.length +
    deleteEntries.length;

  if (!wipeExisting && totalTreeItems === 0) {
    if (typeof onProgress === 'function') {
      onProgress(100, 'All files already up to date', { doneBytes: totalBytes, totalBytes, speedBps: smoothedSpeedBps, filesLeft: 0 });
    }
    return {
      uploadedCount: 0,
      skippedCount,
      modeUpdatedCount: 0,
      cachedReusedCount: 0,
      deletedCount: 0,
      commitSha: branchState.commitSha,
      noChanges: true,
    };
  }

  // Phase 3: Chain ~1 MB POST /git/trees batches (inline text + blob SHA refs) -> ONE final commit!
  const buildAndChainTrees = async (binaryShaEntries) => {
    const allEntries = [
      ...modeOrReuseEntries,
      ...binaryShaEntries,
      ...deleteEntries,
      ...inlineTextEntries,
    ];

    const batches = [];
    let curBatch = [];
    let curBytes = 0;

    for (const entry of allEntries) {
      const entryBytes = entry.content !== undefined ? new TextEncoder().encode(entry.content).byteLength + 120 : 120;
      if (
        curBatch.length > 0 &&
        (curBytes + entryBytes > MAX_TREE_BATCH_BYTES || curBatch.length >= MAX_TREE_BATCH_ENTRIES)
      ) {
        batches.push(curBatch);
        curBatch = [];
        curBytes = 0;
      }
      curBatch.push(entry);
      curBytes += entryBytes;
    }
    if (curBatch.length > 0) batches.push(curBatch);

    let currentTreeSha = branchState.treeSha;
    for (let b = 0; b < batches.length; b++) {
      checkAborted(signal);
      const batch = batches[b];
      const batchTextBytes = batch.reduce((acc, e) => acc + (e.size || 0), 0);
      const batchTextCount = batch.filter((e) => e.content !== undefined).length;
      const cleanTree = batch.map((e) =>
        e.content !== undefined
          ? { path: e.path, mode: e.mode, type: 'blob', content: e.content }
          : { path: e.path, mode: e.mode, type: 'blob', sha: e.sha }
      );

      const useBaseTree = !(wipeExisting && b === 0);
      const treeBody = useBaseTree ? { base_tree: currentTreeSha, tree: cleanTree } : { tree: cleanTree };
      const batchKey = `__tree_batch_${b}`;
      currentFileLabel = `Writing Git tree batch ${b + 1}/${batches.length} (${cleanTree.length} files)`;
      statusOverride = '';
      inFlightBytes.set(batchKey, 0);
      emitProgress();

      const payloadStr = JSON.stringify(treeBody);
      try {
        const resTree = await xhrUploadJson(`/repos/${owner}/${repo}/git/trees`, {
          method: 'POST',
          body: payloadStr,
          signal,
          retries: MAX_FILE_RETRIES,
          onStatus,
          onUploadProgress: (loaded, total) => {
            const frac = total > 0 ? Math.min(1, loaded / total) : 0;
            inFlightBytes.set(batchKey, Math.round(frac * batchTextBytes));
            emitProgress();
          },
        });
        currentTreeSha = resTree.sha;
        uploadedCount += batchTextCount;
      } finally {
        inFlightBytes.delete(batchKey);
        completedBytes += batchTextBytes;
        filesLeft = Math.max(0, filesLeft - batchTextCount);
        emitProgress();
      }
    }
    return currentTreeSha;
  };

  let finalTreeSha;
  const combinedBinaries = [
    ...cachedBinaryEntries.map((c) => ({ path: c.path, mode: c.mode, type: 'blob', sha: c.sha })),
    ...uploadedBinaryEntries,
  ];

  try {
    finalTreeSha = await buildAndChainTrees(combinedBinaries);
  } catch (treeErr) {
    // Self-heal if GitHub reports a cached IndexedDB blob SHA is missing on the server
    const isMissingBlobErr =
      cachedBinaryEntries.length > 0 &&
      (treeErr.status === 422 || treeErr.status === 404) &&
      /not found|does not exist|tree\.sha|invalid|missing/i.test(String(treeErr.message || ''));

    if (!isMissingBlobErr) throw treeErr;

    emitProgress('Cached blob missing on GitHub — re-uploading binaries...');
    await deleteCachedBlobs(
      repoKey,
      cachedBinaryEntries.map((c) => c.sha)
    );

    const reuploaded = [];
    for (const c of cachedBinaryEntries) {
      let reB64 = null;
      if (typeof c.itemRef?.loadBase64 === 'function') {
        reB64 = (await c.itemRef.loadBase64()).base64;
      } else {
        reB64 = (await prepareItem(c.itemRef)).base64;
      }
      const blobRes = await xhrUploadJson(`/repos/${owner}/${repo}/git/blobs`, {
        method: 'POST',
        body: JSON.stringify({ content: reB64, encoding: 'base64' }),
        signal,
        retries: MAX_FILE_RETRIES,
        onStatus,
      });
      await putCachedBlob(repoKey, blobRes.sha);
      reuploaded.push({ path: c.path, mode: c.mode, type: 'blob', sha: blobRes.sha });
      uploadedCount += 1;
    }
    cachedReusedCount = 0;
    finalTreeSha = await buildAndChainTrees([...reuploaded, ...uploadedBinaryEntries]);
  }

  // Phase 4: ONE single commit & ref update at the very end!
  currentFileLabel = 'Creating final commit...';
  statusOverride = '';
  emitProgress();

  const newCommit = await ghFetch(`/repos/${owner}/${repo}/git/commits`, {
    method: 'POST',
    signal,
    onStatus,
    body: {
      message,
      tree: finalTreeSha,
      parents: [branchState.commitSha],
    },
  });

  currentFileLabel = `Updating branch ${branch}...`;
  emitProgress();

  await ghFetch(`/repos/${owner}/${repo}/git/refs/heads/${encodeURIComponent(branch)}`, {
    method: 'PATCH',
    signal,
    onStatus,
    body: { sha: newCommit.sha, force: false },
  });

  if (typeof onProgress === 'function') {
    onProgress(100, 'Deploy complete', {
      doneBytes: totalBytes,
      totalBytes,
      speedBps: smoothedSpeedBps,
      filesLeft: 0,
      currentFile: 'Done',
    });
  }

  return {
    uploadedCount,
    skippedCount,
    modeUpdatedCount,
    cachedReusedCount,
    deletedCount,
    commitSha: newCommit.sha,
    noChanges: false,
  };
}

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
