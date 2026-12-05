// IndexedDB storage layer for 新闻取词生词本 ('rv_vocab_db', v1)
// Stores:
// - cards:      keyPath 'id', indexes 'wordNorm', 'dueAt', 'updatedAt'
// - encounters: keyPath 'encounterId', indexes 'cardId', 'sourceType', 'capturedAt', 'url'
// - media:      keyPath 'utteranceId', indexes 'cardId', 'createdAt'
// - para_cache: keyPath 'key', indexes 'updatedAt'
//
// Graceful fallback when indexedDB is unavailable (e.g., Node.js unit tests).

export const IDB_NAME = 'rv_vocab_db';
export const IDB_VERSION = 1;
export const MEDIA_MAX_COUNT = 500;
export const MEDIA_MAX_AGE_MS = 30 * 24 * 3600 * 1000; // 30 days for unlinked clips

let _dbPromise = null;

export function hasIndexedDB() {
  return typeof indexedDB !== 'undefined' && indexedDB !== null && typeof indexedDB.open === 'function';
}

export function openDb() {
  if (!hasIndexedDB()) return Promise.resolve(null);
  if (_dbPromise) return _dbPromise;
  _dbPromise = new Promise((resolve, reject) => {
    try {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = (ev) => {
        const db = ev.target.result;
        if (!db.objectStoreNames.contains('cards')) {
          const s = db.createObjectStore('cards', { keyPath: 'id' });
          s.createIndex('wordNorm', 'wordNorm', { unique: false });
          s.createIndex('dueAt', 'dueAt', { unique: false });
          s.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('encounters')) {
          const s = db.createObjectStore('encounters', { keyPath: 'encounterId' });
          s.createIndex('cardId', 'cardId', { unique: false });
          s.createIndex('sourceType', 'sourceType', { unique: false });
          s.createIndex('capturedAt', 'capturedAt', { unique: false });
          s.createIndex('url', 'url', { unique: false });
        }
        if (!db.objectStoreNames.contains('media')) {
          const s = db.createObjectStore('media', { keyPath: 'utteranceId' });
          s.createIndex('cardId', 'cardId', { unique: false });
          s.createIndex('createdAt', 'createdAt', { unique: false });
        }
        if (!db.objectStoreNames.contains('para_cache')) {
          const s = db.createObjectStore('para_cache', { keyPath: 'key' });
          s.createIndex('updatedAt', 'updatedAt', { unique: false });
        }
      };
      let blockedTimer = 0;
      const clearBlocked = () => {
        if (blockedTimer) { clearTimeout(blockedTimer); blockedTimer = 0; }
      };
      req.onsuccess = (ev) => {
        clearBlocked();
        const db = ev.target.result;
        db.onversionchange = () => {
          try { db.close(); } catch (_) {}
          _dbPromise = null;
        };
        resolve(db);
      };
      req.onerror = () => {
        clearBlocked();
        _dbPromise = null;
        reject(req.error || new Error('Failed to open IndexedDB'));
      };
      req.onblocked = () => {
        // Avoid hanging indefinitely when another tab holds an older connection open
        clearBlocked();
        blockedTimer = setTimeout(() => {
          blockedTimer = 0;
          _dbPromise = null;
          reject(new Error('IndexedDB open blocked'));
        }, 3000);
      };
    } catch (err) {
      _dbPromise = null;
      reject(err);
    }
  });
  return _dbPromise;
}

function reqPromise(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IDB request failed'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IDB transaction aborted'));
  });
}

export async function idbGet(storeName, key) {
  const db = await openDb().catch(() => null);
  if (!db || key == null) return null;
  const tx = db.transaction(storeName, 'readonly');
  const res = await reqPromise(tx.objectStore(storeName).get(key));
  return res ?? null;
}

export async function idbPut(storeName, value) {
  const db = await openDb().catch(() => null);
  if (!db || !value || typeof value !== 'object') return null;
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).put(value);
  await txDone(tx);
  return value;
}

export async function idbDelete(storeName, key) {
  const db = await openDb().catch(() => null);
  if (!db || key == null) return false;
  const tx = db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).delete(key);
  await txDone(tx);
  return true;
}

export async function idbGetAll(storeName) {
  const db = await openDb().catch(() => null);
  if (!db) return [];
  const tx = db.transaction(storeName, 'readonly');
  const res = await reqPromise(tx.objectStore(storeName).getAll());
  return Array.isArray(res) ? res : [];
}

export async function idbGetAllByIndex(storeName, indexName, query) {
  const db = await openDb().catch(() => null);
  if (!db) return [];
  const tx = db.transaction(storeName, 'readonly');
  const idx = tx.objectStore(storeName).index(indexName);
  const res = await reqPromise(query === undefined ? idx.getAll() : idx.getAll(query));
  return Array.isArray(res) ? res : [];
}

export async function idbBulkSyncCards(cards, normalizeFn) {
  const db = await openDb().catch(() => null);
  if (!db || !Array.isArray(cards)) return false;
  // Read existing keys in a dedicated readonly transaction first (zero await inside readwrite tx)
  const roTx = db.transaction('cards', 'readonly');
  const existingKeys = await reqPromise(roTx.objectStore('cards').getAllKeys());
  const tx = db.transaction('cards', 'readwrite');
  const store = tx.objectStore('cards');
  const nextIds = new Set();
  for (const c of cards) {
    if (!c || !c.id) continue;
    nextIds.add(c.id);
    const wordNorm = typeof normalizeFn === 'function'
      ? normalizeFn(c.word)
      : String(c.word || '').trim().toLowerCase();
    store.put({ ...c, wordNorm });
  }
  for (const oldKey of existingKeys || []) {
    if (!nextIds.has(oldKey)) store.delete(oldKey);
  }
  await txDone(tx);
  return true;
}

/** 单事务批量局部写入指定卡片（不删其他卡，用于批量标记/Anki 回填/词形合并）。 */
export async function idbBulkPatchCards(cards, normalizeFn) {
  const db = await openDb().catch(() => null);
  if (!db || !Array.isArray(cards) || !cards.length) return false;
  const tx = db.transaction('cards', 'readwrite');
  const store = tx.objectStore('cards');
  for (const c of cards) {
    if (!c || !c.id) continue;
    const wordNorm = typeof normalizeFn === 'function'
      ? normalizeFn(c.word)
      : String(c.word || '').trim().toLowerCase();
    store.put({ ...c, wordNorm });
  }
  await txDone(tx);
  return true;
}

/** 单事务批量写入遭遇记录（用于 JSON/JSONL 备份恢复与词形合并重绑）。 */
export async function idbBulkPutEncounters(encounters) {
  const db = await openDb().catch(() => null);
  if (!db || !Array.isArray(encounters) || !encounters.length) return 0;
  const tx = db.transaction('encounters', 'readwrite');
  const store = tx.objectStore('encounters');
  let count = 0;
  for (const en of encounters) {
    if (!en || !en.encounterId || !en.cardId) continue;
    store.put(en);
    count += 1;
  }
  await txDone(tx);
  return count;
}

export async function idbCount(storeName) {
  const db = await openDb().catch(() => null);
  if (!db) return 0;
  const tx = db.transaction(storeName, 'readonly');
  const res = await reqPromise(tx.objectStore(storeName).count());
  return Number(res) || 0;
}

export async function idbQueryDueCards(now = Date.now()) {
  const db = await openDb().catch(() => null);
  if (!db || typeof IDBKeyRange === 'undefined') return [];
  const tx = db.transaction('cards', 'readonly');
  const idx = tx.objectStore('cards').index('dueAt');
  const res = await reqPromise(idx.getAll(IDBKeyRange.upperBound(now)));
  return Array.isArray(res) ? res : [];
}

export async function putMediaClip(clip) {
  if (!clip || !clip.utteranceId) return null;
  const now = Date.now();
  const record = {
    utteranceId: String(clip.utteranceId),
    cardId: clip.cardId ? String(clip.cardId) : '',
    blob: clip.blob || null,
    mimeType: String(clip.mimeType || (clip.blob && clip.blob.type) || 'audio/wav'),
    durationMs: Number(clip.durationMs) || 0,
    text: String(clip.text || '').slice(0, 1000),
    url: String(clip.url || '').slice(0, 500),
    createdAt: Number(clip.createdAt) || now,
  };
  return idbPut('media', record);
}

export async function getMediaClip(utteranceId) {
  if (!utteranceId) return null;
  return idbGet('media', String(utteranceId));
}

export async function linkMediaToCard(utteranceId, cardId) {
  if (!utteranceId || !cardId) return false;
  const db = await openDb().catch(() => null);
  if (!db) return false;
  const tx = db.transaction('media', 'readwrite');
  const store = tx.objectStore('media');
  const existing = await reqPromise(store.get(String(utteranceId)));
  if (!existing) {
    await txDone(tx);
    return false;
  }
  existing.cardId = String(cardId);
  store.put(existing);
  await txDone(tx);
  return true;
}

export async function pruneUnusedMedia(opts = {}) {
  const db = await openDb().catch(() => null);
  if (!db) return 0;
  const maxCount = Number(opts.maxCount) > 0 ? Number(opts.maxCount) : MEDIA_MAX_COUNT;
  const maxAgeMs = Number(opts.maxAgeMs) > 0 ? Number(opts.maxAgeMs) : MEDIA_MAX_AGE_MS;
  const keepUnlinkedMs = Number(opts.keepUnlinkedMs) > 0 ? Number(opts.keepUnlinkedMs) : 30 * 60 * 1000; // 30 min buffer for live session clips
  const now = Date.now();

  const all = await idbGetAll('media');
  if (!all.length) return 0;

  const toDelete = [];
  const survivors = [];
  for (const m of all) {
    if (!m || !m.utteranceId) continue;
    const age = now - (Number(m.createdAt) || 0);
    // Any clip with a non-empty cardId is protected against async idbBulkSyncCards races
    const linked = Boolean(m.cardId && String(m.cardId).trim());
    if (!linked && (age > keepUnlinkedMs || age > maxAgeMs)) {
      toDelete.push(m.utteranceId);
    } else {
      survivors.push(m);
    }
  }

  // Only prune excess unlinked clips oldest-first; keep linked card audio protected
  const unlinkedSurvivors = survivors.filter((m) => !(m.cardId && String(m.cardId).trim()));
  if (survivors.length > maxCount && unlinkedSurvivors.length > 0) {
    unlinkedSurvivors.sort((a, b) => (Number(a.createdAt) || 0) - (Number(b.createdAt) || 0));
    const excess = Math.min(unlinkedSurvivors.length, survivors.length - maxCount);
    for (let i = 0; i < excess; i += 1) {
      toDelete.push(unlinkedSurvivors[i].utteranceId);
    }
  }

  if (!toDelete.length) return 0;
  const tx = db.transaction('media', 'readwrite');
  const store = tx.objectStore('media');
  for (const id of toDelete) store.delete(id);
  await txDone(tx);
  return toDelete.length;
}
