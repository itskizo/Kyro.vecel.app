// Web Worker for CPU-heavy ZIP extraction, Git Blob SHA-1 hashing, strict UTF-8 validation, and Base64 encoding.
// Separates lightweight `scanEntry` (SHA-1 + UTF-8 check, NO base64) from `readBase64` (only for binaries
// that actually need uploading) to keep mobile browser RAM low even on 140MB+ uncompressed archives.

import JSZip from 'jszip';

const BINARY_EXT_RE = /\.(png|jpe?g|gif|webp|bmp|ico|pdf|zip|jar|apk|aab|so|dll|exe|bin|o|a|class|dex|wasm|ttf|otf|woff2?|mp3|wav|ogg|mp4|webm|mov|7z|tar|gz|bz2|xz|keystore|jks|p12)$/i;
const MAX_INLINE_TEXT_BYTES = 900 * 1024;

let activeZip = null;

function shouldIgnorePath(filePath) {
  const norm = String(filePath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return true;
  const parts = norm.split('/').filter(Boolean);
  if (!parts.length) return true;
  for (const seg of parts) {
    if (seg === '.git' || seg === '__MACOSX' || seg === '.DS_Store' || seg === 'Thumbs.db') return true;
    if (seg.startsWith('._')) return true;
  }
  return false;
}

function stripSingleRoot(paths) {
  if (!paths.length) return '';
  const firstSeg = paths[0].split('/')[0];
  if (!firstSeg) return '';
  return paths.every((p) => p.startsWith(`${firstSeg}/`)) ? `${firstSeg}/` : '';
}

function uint8ToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function gitBlobSha1(bytes) {
  const header = new TextEncoder().encode(`blob ${bytes.byteLength}\0`);
  const combined = new Uint8Array(header.length + bytes.length);
  combined.set(header, 0);
  combined.set(bytes, header.length);
  const hashBuf = await crypto.subtle.digest('SHA-1', combined);
  const arr = new Uint8Array(hashBuf);
  let hex = '';
  for (let i = 0; i < arr.length; i++) {
    hex += arr[i].toString(16).padStart(2, '0');
  }
  return hex;
}

function tryDecodeStrictUtf8(bytes, filename) {
  if (BINARY_EXT_RE.test(filename)) return null;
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

self.onmessage = async (event) => {
  const { id, type, payload } = event.data || {};
  try {
    if (type === 'open') {
      const { file, stripRoot = true } = payload;
      activeZip = await JSZip.loadAsync(file);

      const raw = [];
      for (const entry of Object.values(activeZip.files)) {
        if (entry.dir) continue;
        const clean = entry.name.replace(/\\/g, '/').replace(/^\/+/, '');
        if (shouldIgnorePath(clean)) continue;
        raw.push({ entryName: entry.name, clean, entry });
      }

      const rootPrefix = stripRoot ? stripSingleRoot(raw.map((r) => r.clean)) : '';
      const entries = [];
      for (const item of raw) {
        const finalPath = rootPrefix && item.clean.startsWith(rootPrefix) ? item.clean.slice(rootPrefix.length) : item.clean;
        if (!finalPath || shouldIgnorePath(finalPath)) continue;
        const uncompressedSize = Number(item.entry._data?.uncompressedSize) || 0;
        entries.push({ entryName: item.entryName, path: finalPath, size: uncompressedSize });
      }

      self.postMessage({ id, ok: true, result: { entries } });
      return;
    }

    // Fast Phase 1 scan: computes SHA-1 and decodes UTF-8 text ONLY (skips base64 for binaries!)
    if (type === 'scanEntry') {
      if (!activeZip) throw new Error('ZIP archive is not open in worker.');
      const { entryName, path } = payload;
      const entry = activeZip.file(entryName);
      if (!entry) throw new Error(`Entry not found in ZIP: ${entryName}`);

      const bytes = await entry.async('uint8array');
      const sha = await gitBlobSha1(bytes);
      const size = bytes.byteLength;
      const text = tryDecodeStrictUtf8(bytes, path);

      if (text !== null) {
        self.postMessage({ id, ok: true, result: { path, sha, size, isText: true, text } });
      } else {
        self.postMessage({ id, ok: true, result: { path, sha, size, isText: false, base64: null } });
      }
      return;
    }

    // Phase 2 on-demand Base64 encoding: called ONLY for binaries that are not skipped or cached
    if (type === 'readBase64') {
      if (!activeZip) throw new Error('ZIP archive is not open in worker.');
      const { entryName, path } = payload;
      const entry = activeZip.file(entryName);
      if (!entry) throw new Error(`Entry not found in ZIP: ${entryName}`);

      const bytes = await entry.async('uint8array');
      const base64 = uint8ToBase64(bytes);
      self.postMessage({ id, ok: true, result: { path, size: bytes.byteLength, base64 } });
      return;
    }

    if (type === 'close') {
      activeZip = null;
      self.postMessage({ id, ok: true, result: true });
      return;
    }

    throw new Error(`Unknown worker command: ${type}`);
  } catch (err) {
    self.postMessage({ id, ok: false, error: err?.message || String(err) });
  }
};
