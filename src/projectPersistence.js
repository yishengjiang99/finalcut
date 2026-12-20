// Browser project persistence for the web editor. The active project (clips,
// blobs, selection, media list, metadata, timestamps) is stored in IndexedDB
// and restored on the next visit. Writes are debounced. Quota and other
// storage errors never throw out to the editor.

export const PROJECT_DB_NAME = 'finalcap-web-project';
export const PROJECT_DB_VERSION = 1;
export const PROJECT_STORE = 'projects';
export const PROJECT_KEY = 'active';
export const PROJECT_FORMAT = 'finalcap-project';
export const PROJECT_SAVED_FLAG = 'finalcap.project.saved';
export const DEFAULT_SAVE_DELAY_MS = 400;

const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;
const textDecoder = typeof TextDecoder !== 'undefined' ? new TextDecoder() : null;

export function markProjectSaved(saved, storage = globalThis.localStorage) {
  try {
    if (!storage) return;
    if (saved) storage.setItem(PROJECT_SAVED_FLAG, '1');
    else storage.removeItem(PROJECT_SAVED_FLAG);
  } catch { /* storage blocked */ }
}

export function hasSavedProjectFlag(storage = globalThis.localStorage) {
  try { return storage?.getItem(PROJECT_SAVED_FLAG) === '1'; } catch { return false; }
}

/**
 * A saved-project flag may reopen the editor only after the visitor is an
 * authenticated subscriber. The flag alone is never enough.
 */
export function shouldReopenSavedProject({
  hasSavedProject = false,
  authenticated = false,
  hasSubscription = false,
} = {}) {
  return Boolean(hasSavedProject && authenticated && hasSubscription);
}

/** Sample sessions are ephemeral: they must not restore or autosave a project. */
export function shouldAutosaveSession({ startWithSample = false, isSampleMode = false } = {}) {
  return !startWithSample && !isSampleMode;
}

/**
 * Decide what the editor persist effect should do on this tick.
 * `clear` means the project was emptied after restore and IndexedDB must go.
 */
export function persistTickAction({
  showLanding = false,
  persistReady = false,
  startWithSample = false,
  isSampleMode = false,
  mediaCount = 0,
  hadMedia = true,
} = {}) {
  if (showLanding || !persistReady) return 'wait';
  if (!shouldAutosaveSession({ startWithSample, isSampleMode })) return 'skip';
  // 'clear' is for a project the user emptied after it had media. If this
  // session never had playable media (e.g. a metadata-only restore whose
  // clips have no bytes), clearing would silently delete the saved record —
  // chat history included — on first load (#234 item 1).
  if (!mediaCount) return hadMedia ? 'clear' : 'skip';
  return 'save';
}

/**
 * A mount-time restore may only replace the editor state when the user has
 * not already started working in this session. If they uploaded a clip (or
 * otherwise added messages) before loadProject() resolved, the late record
 * must not clobber their fresh work (#234 item 3).
 */
export function shouldApplyRestore({ sessionMediaCount = 0, sessionExtraMessages = 0 } = {}) {
  return sessionMediaCount === 0 && sessionExtraMessages <= 0;
}

/** Ids of clips in a saved record whose media bytes are absent. */
export function clipsMissingBytes(record) {
  return (record?.clips || [])
    .filter((clip) => clip.omittedBytes || !clip.bytes || clip.bytes.length === 0)
    .map((clip) => clip.id);
}

export function isMetadataOnlyRecord(record) {
  return Boolean(record) && (record.storage === 'metadata-only' || clipsMissingBytes(record).length > 0);
}

export function bytesToBase64(bytes) {
  if (!bytes) return '';
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (typeof Buffer !== 'undefined') return Buffer.from(view).toString('base64');
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < view.length; i += chunk) {
    binary += String.fromCharCode(...view.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export function base64ToBytes(b64) {
  if (!b64) return new Uint8Array();
  if (typeof Buffer !== 'undefined') return new Uint8Array(Buffer.from(String(b64), 'base64'));
  const binary = atob(String(b64));
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

function cloneBytes(bytes) {
  if (!bytes) return null;
  if (bytes instanceof Uint8Array) return bytes;
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
  if (ArrayBuffer.isView(bytes)) return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return null;
}

/** Snapshot the in-memory editor project into a structured-clone-safe record. */
export function serializeProject({
  messages = [],
  media = [],
  clips = [],
  activeMediaId = null,
  messageIdCounter = 1,
  jobs = [],
  view = 'editor',
  savedAt = Date.now(),
  createdAt = null,
} = {}) {
  const clipRecords = (clips.length ? clips : media).map((clip) => ({
    id: clip.id,
    label: clip.label || clip.name || '',
    name: clip.name || clip.label || '',
    mimeType: clip.mimeType || 'video/mp4',
    kind: clip.kind || 'original',
    isAudio: Boolean(clip.isAudio),
    parentId: clip.parentId ?? null,
    bytes: cloneBytes(clip.bytes),
  }));

  return {
    format: PROJECT_FORMAT,
    version: 1,
    createdAt: createdAt || savedAt,
    savedAt,
    activeMediaId,
    messageIdCounter,
    view,
    messages: (messages || []).map((msg) => ({
      id: msg.id,
      role: msg.role,
      content: msg.content || '',
      name: msg.name || null,
      mimeType: msg.mimeType || null,
      videoType: msg.videoType || null,
      parentId: msg.parentId ?? null,
      mediaRemoved: Boolean(msg.mediaRemoved),
      excludeFromAPI: Boolean(msg.excludeFromAPI),
      apiContent: msg.apiContent || null,
      hasMedia: Boolean(msg.videoUrl),
    })),
    media: (media || []).map((item) => ({
      id: item.id,
      label: item.label,
      mimeType: item.mimeType,
      isAudio: Boolean(item.isAudio),
      kind: item.kind,
      parentId: item.parentId ?? null,
    })),
    clips: clipRecords,
    jobs: Array.isArray(jobs) ? jobs.map((job) => ({ ...job })) : [],
  };
}

export function projectToManifest(record) {
  const src = record || {};
  return {
    format: PROJECT_FORMAT,
    version: 1,
    createdAt: src.createdAt || src.savedAt || Date.now(),
    savedAt: src.savedAt || Date.now(),
    activeMediaId: src.activeMediaId ?? null,
    messageIdCounter: src.messageIdCounter || 1,
    view: src.view || 'editor',
    messages: src.messages || [],
    media: src.media || [],
    jobs: src.jobs || [],
    clips: (src.clips || []).map((clip) => ({
      id: clip.id,
      label: clip.label || clip.name || '',
      name: clip.name || clip.label || '',
      mimeType: clip.mimeType || 'video/mp4',
      kind: clip.kind || 'original',
      isAudio: Boolean(clip.isAudio),
      parentId: clip.parentId ?? null,
      bytesBase64: clip.bytesBase64 || bytesToBase64(clip.bytes),
    })),
  };
}

export function manifestToProject(manifest) {
  if (!manifest || typeof manifest !== 'object') throw new Error('Project file is empty');
  if (manifest.format && manifest.format !== PROJECT_FORMAT) {
    throw new Error('This file is not a FinalCap project');
  }
  const clips = (manifest.clips || []).map((clip) => ({
    ...clip,
    bytes: clip.bytes ? cloneBytes(clip.bytes) : base64ToBytes(clip.bytesBase64),
  }));
  return {
    format: PROJECT_FORMAT,
    version: manifest.version || 1,
    createdAt: manifest.createdAt || Date.now(),
    savedAt: manifest.savedAt || Date.now(),
    activeMediaId: manifest.activeMediaId ?? null,
    messageIdCounter: manifest.messageIdCounter || 1,
    view: manifest.view || 'editor',
    messages: manifest.messages || [],
    media: manifest.media || [],
    jobs: manifest.jobs || [],
    clips,
  };
}

export function exportProjectManifest(record) {
  return JSON.stringify(projectToManifest(record), null, 2);
}

export function importProjectManifest(json) {
  const parsed = typeof json === 'string' ? JSON.parse(json) : json;
  return manifestToProject(parsed);
}

function quotaError(error) {
  const name = error?.name || '';
  const msg = String(error?.message || error || '');
  return name === 'QuotaExceededError' || name === 'NS_ERROR_DOM_QUOTA_REACHED' || /quota/i.test(msg);
}

function openDatabase(idb, dbName = PROJECT_DB_NAME) {
  return new Promise((resolve, reject) => {
    if (!idb || typeof idb.open !== 'function') {
      reject(new Error('IndexedDB is not available'));
      return;
    }
    let req;
    try { req = idb.open(dbName, PROJECT_DB_VERSION); } catch (error) { reject(error); return; }
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(PROJECT_STORE)) db.createObjectStore(PROJECT_STORE);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
  });
}

function idbRequest(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function withStore(db, mode, fn) {
  return new Promise((resolve, reject) => {
    let tx;
    try { tx = db.transaction(PROJECT_STORE, mode); } catch (error) { reject(error); return; }
    const store = tx.objectStore(PROJECT_STORE);
    let result;
    try { result = fn(store); } catch (error) { reject(error); return; }
    tx.oncomplete = () => resolve(result && typeof result.then === 'function' ? result : result);
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    if (result && typeof result.onsuccess !== 'undefined') {
      result.onsuccess = () => {};
    }
  }).then(async (result) => {
    if (result && typeof result.onsuccess !== 'undefined') return idbRequest(result);
    return result;
  });
}

async function putRecord(db, record) {
  const tx = db.transaction(PROJECT_STORE, 'readwrite');
  const store = tx.objectStore(PROJECT_STORE);
  store.put(record, PROJECT_KEY);
  await new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB write failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB write aborted'));
  });
}

async function getRecord(db) {
  const tx = db.transaction(PROJECT_STORE, 'readonly');
  const store = tx.objectStore(PROJECT_STORE);
  return idbRequest(store.get(PROJECT_KEY));
}

async function deleteRecord(db) {
  const tx = db.transaction(PROJECT_STORE, 'readwrite');
  tx.objectStore(PROJECT_STORE).delete(PROJECT_KEY);
  await new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error('IndexedDB delete failed'));
    tx.onabort = () => reject(tx.error || new Error('IndexedDB delete aborted'));
  });
}

function metadataOnly(record) {
  return {
    ...record,
    clips: (record.clips || []).map((clip) => ({ ...clip, bytes: null, omittedBytes: true })),
    storage: 'metadata-only',
  };
}

// Save and clear operations are serialized through one chain. Without it, a
// save already in flight could finish after clearProject() deleted the
// record and silently resurrect an emptied project (#234 item 2).
let persistChain = Promise.resolve();
function enqueuePersist(fn) {
  const run = persistChain.then(fn, fn);
  persistChain = run.then(() => {}, () => {});
  return run;
}

/**
 * Save the active project. Never throws: quota failures fall back to a
 * metadata-only snapshot, then to a recorded error.
 */
export function saveProject(project, options = {}) {
  return enqueuePersist(() => saveProjectNow(project, options));
}

async function saveProjectNow(project, { indexedDB: idb = globalThis.indexedDB, storage } = {}) {
  const record = project?.format === PROJECT_FORMAT ? project : serializeProject(project);
  record.savedAt = Date.now();
  try {
    const db = await openDatabase(idb);
    try {
      await putRecord(db, record);
      markProjectSaved(true, storage);
      return { ok: true, quota: false, metadataOnly: false };
    } catch (error) {
      if (!quotaError(error)) {
        return { ok: false, quota: false, error: String(error?.message || error) };
      }
      try {
        await putRecord(db, metadataOnly(record));
        markProjectSaved(true, storage);
        return { ok: true, quota: true, metadataOnly: true };
      } catch (fallbackError) {
        return { ok: false, quota: true, error: String(fallbackError?.message || fallbackError) };
      }
    } finally {
      try { db.close?.(); } catch { /* ignore */ }
    }
  } catch (error) {
    return { ok: false, quota: quotaError(error), error: String(error?.message || error) };
  }
}

export async function loadProject({ indexedDB: idb = globalThis.indexedDB } = {}) {
  try {
    const db = await openDatabase(idb);
    try {
      const record = await getRecord(db);
      if (!record) return null;
      return record;
    } finally {
      try { db.close?.(); } catch { /* ignore */ }
    }
  } catch {
    return null;
  }
}

export function clearProject(options = {}) {
  return enqueuePersist(() => clearProjectNow(options));
}

async function clearProjectNow({ indexedDB: idb = globalThis.indexedDB, storage } = {}) {
  try {
    const db = await openDatabase(idb);
    try { await deleteRecord(db); } finally { try { db.close?.(); } catch { /* ignore */ } }
  } catch { /* never crash the editor */ }
  markProjectSaved(false, storage);
  return { ok: true };
}

export function createDebouncedSaver({
  delayMs = DEFAULT_SAVE_DELAY_MS,
  save = saveProject,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
} = {}) {
  let timer = null;
  let pending = null;
  let lastResult = null;

  const flush = async () => {
    if (timer != null) {
      clearTimeoutFn(timer);
      timer = null;
    }
    if (pending == null) return lastResult;
    const snapshot = pending;
    pending = null;
    lastResult = await save(snapshot);
    return lastResult;
  };

  return {
    schedule(project) {
      pending = project;
      if (timer != null) clearTimeoutFn(timer);
      timer = setTimeoutFn(() => { timer = null; flush(); }, delayMs);
    },
    flush,
    cancel() {
      if (timer != null) clearTimeoutFn(timer);
      timer = null;
      pending = null;
    },
    lastResult() { return lastResult; },
  };
}

/** Tiny in-memory IndexedDB stand-in for unit tests. */
export function createMemoryIndexedDB({ quotaBytes = Infinity } = {}) {
  const stores = new Map();
  let used = 0;

  const sizeOf = (value) => {
    try {
      let bytes = 0;
      const json = JSON.stringify(value, (_k, v) => {
        if (v instanceof Uint8Array) {
          bytes += v.byteLength;
          return null;
        }
        if (v instanceof ArrayBuffer) {
          bytes += v.byteLength;
          return null;
        }
        return v;
      });
      return bytes + (json ? json.length : 0);
    } catch {
      return 0;
    }
  };

  const db = {
    objectStoreNames: { contains: (name) => stores.has(name) },
    createObjectStore(name) {
      if (!stores.has(name)) stores.set(name, new Map());
      return {};
    },
    transaction(storeName) {
      if (!stores.has(storeName)) stores.set(storeName, new Map());
      const map = stores.get(storeName);
      const tx = {
        error: null,
        oncomplete: null,
        onerror: null,
        onabort: null,
        objectStore() {
          return {
            put(value, key) {
              const next = sizeOf(value);
              if (used + next > quotaBytes) {
                const err = Object.assign(new Error('QuotaExceededError'), { name: 'QuotaExceededError' });
                tx.error = err;
                queueMicrotask(() => tx.onabort?.() || tx.onerror?.());
                return;
              }
              used += next;
              map.set(key, value);
              queueMicrotask(() => tx.oncomplete?.());
            },
            get(key) {
              const req = { result: map.get(key), error: null, onsuccess: null, onerror: null };
              queueMicrotask(() => req.onsuccess?.());
              return req;
            },
            delete(key) {
              map.delete(key);
              queueMicrotask(() => tx.oncomplete?.());
            },
          };
        },
      };
      return tx;
    },
    close() {},
  };

  return {
    open() {
      const req = { result: db, error: null, onsuccess: null, onerror: null, onupgradeneeded: null };
      queueMicrotask(() => {
        req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
    _stores: stores,
  };
}

// Keep unused import guards from tripping bundlers that tree-shake poorly.
void textEncoder;
void textDecoder;
