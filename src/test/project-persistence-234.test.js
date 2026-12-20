// #234 — saved-project residuals: ghost project on quota fallback, clear-vs-
// save race, restore clobber guard, metadata-only record handling.
import { describe, it, expect } from 'vitest';
import {
  persistTickAction,
  shouldApplyRestore,
  clipsMissingBytes,
  isMetadataOnlyRecord,
  serializeProject,
  saveProject,
  loadProject,
  clearProject,
} from '../projectPersistence.js';

function memoryStorage() {
  return {
    data: {},
    getItem(key) { return this.data[key] ?? null; },
    setItem(key, value) { this.data[key] = String(value); },
    removeItem(key) { delete this.data[key]; },
  };
}

// Minimal IndexedDB stand-in whose put() completes after a delay, so a save
// can genuinely be "in flight" while a clear is issued — the interleaving
// that resurrected emptied projects before save/clear were serialized.
function createDelayedPutIndexedDB({ putDelayMs = 30 } = {}) {
  const stores = new Map();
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
              setTimeout(() => { map.set(key, value); tx.oncomplete?.(); }, putDelayMs);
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
      queueMicrotask(() => { req.onupgradeneeded?.(); req.onsuccess?.(); });
      return req;
    },
  };
}

const project = () => serializeProject({
  activeMediaId: 1,
  media: [{ id: 1, label: 'lake.mp4', mimeType: 'video/mp4', kind: 'original' }],
  clips: [{ id: 1, label: 'lake.mp4', mimeType: 'video/mp4', kind: 'original', bytes: new Uint8Array([1, 2, 3]) }],
  messages: [{ id: 1, role: 'user', content: '', name: 'lake.mp4', mimeType: 'video/mp4', videoType: 'original', videoUrl: 'blob:1' }],
});

describe('#234 item 1 — persist tick must not clear a metadata-only restore', () => {
  it('clears only when the session actually held media', () => {
    expect(persistTickAction({ persistReady: true, mediaCount: 0, hadMedia: true })).toBe('clear');
    expect(persistTickAction({ persistReady: true, mediaCount: 0, hadMedia: false })).toBe('skip');
    expect(persistTickAction({ persistReady: true, mediaCount: 2, hadMedia: false })).toBe('save');
  });

  it('detects clips whose bytes were never saved', () => {
    const record = {
      storage: 'metadata-only',
      clips: [
        { id: 1, bytes: null, omittedBytes: true },
        { id: 2, bytes: new Uint8Array([9]) },
        { id: 3, bytes: new Uint8Array(0) },
      ],
    };
    expect(clipsMissingBytes(record)).toEqual([1, 3]);
    expect(isMetadataOnlyRecord(record)).toBe(true);
    expect(isMetadataOnlyRecord({ clips: [{ id: 2, bytes: new Uint8Array([9]) }] })).toBe(false);
    expect(isMetadataOnlyRecord(null)).toBe(false);
  });
});

describe('#234 item 3 — restore must not clobber fresh session work', () => {
  it('applies only when the session is untouched', () => {
    expect(shouldApplyRestore({ sessionMediaCount: 0, sessionExtraMessages: 0 })).toBe(true);
    expect(shouldApplyRestore({ sessionMediaCount: 1, sessionExtraMessages: 0 })).toBe(false);
    expect(shouldApplyRestore({ sessionMediaCount: 0, sessionExtraMessages: 2 })).toBe(false);
    expect(shouldApplyRestore()).toBe(true);
  });
});

describe('#234 item 2 — clear-vs-save race', () => {
  it('an in-flight save cannot resurrect a project cleared after it started', async () => {
    const idb = createDelayedPutIndexedDB({ putDelayMs: 30 });
    const storage = memoryStorage();
    const saving = saveProject(project(), { indexedDB: idb, storage });
    const clearing = clearProject({ indexedDB: idb, storage });
    await Promise.all([saving, clearing]);
    expect(await loadProject({ indexedDB: idb })).toBeNull();
  });

  it('a save issued after a clear still lands', async () => {
    const idb = createDelayedPutIndexedDB({ putDelayMs: 5 });
    const storage = memoryStorage();
    await clearProject({ indexedDB: idb, storage });
    const saved = await saveProject(project(), { indexedDB: idb, storage });
    expect(saved.ok).toBe(true);
    const loaded = await loadProject({ indexedDB: idb });
    expect(loaded?.clips).toHaveLength(1);
  });
});
