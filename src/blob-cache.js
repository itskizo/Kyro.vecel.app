// IndexedDB cache for uploaded GitHub blob SHAs per repository, enabling fast resume
// across retries without creating partial branch commits. Falls back to in-memory Map
// if IndexedDB is unavailable (e.g. Node tests or restricted environments).

const DB_NAME = 'kyrobot_blob_cache_v1';
const STORE_NAME = 'blobs';
const DB_VERSION = 1;

const memoryFallback = new Map();
let dbPromise = null;

function openDb() {
  if (typeof indexedDB === 'undefined') return Promise.resolve(null);
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

function makeKey(repoKey, sha) {
  return `${String(repoKey).toLowerCase()}:${sha}`;
}

export async function hasCachedBlob(repoKey, sha) {
  if (!repoKey || !sha) return false;
  const id = makeKey(repoKey, sha);
  const db = await openDb();
  if (!db) return memoryFallback.has(id);
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => resolve(Boolean(req.result));
      req.onerror = () => resolve(memoryFallback.has(id));
    } catch {
      resolve(memoryFallback.has(id));
    }
  });
}

export async function putCachedBlob(repoKey, sha) {
  if (!repoKey || !sha) return;
  const id = makeKey(repoKey, sha);
  memoryFallback.set(id, Date.now());
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).put({ id, repoKey: String(repoKey).toLowerCase(), sha, savedAt: Date.now() });
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function deleteCachedBlob(repoKey, sha) {
  if (!repoKey || !sha) return;
  const id = makeKey(repoKey, sha);
  memoryFallback.delete(id);
  const db = await openDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function deleteCachedBlobs(repoKey, shas = []) {
  for (const sha of shas) {
    await deleteCachedBlob(repoKey, sha);
  }
}

export function clearMemoryBlobCache() {
  memoryFallback.clear();
}
