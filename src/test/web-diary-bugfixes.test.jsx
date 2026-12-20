// Urgent follow-ups to PR #212: subscription bypass, empty-project persist,
// original-clip remove, and undo/export-URL cleanup. Pure / mocked — this
// file never shells out to ffmpeg via child_process.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import Root from '../Root.jsx';
import App from '../App.jsx';
import {
  shouldReopenSavedProject,
  shouldAutosaveSession,
  persistTickAction,
  serializeProject,
  saveProject,
  loadProject,
  clearProject,
  createMemoryIndexedDB,
  hasSavedProjectFlag,
  PROJECT_SAVED_FLAG,
} from '../projectPersistence.js';
import {
  replaceTrackedBlobUrl,
  revokeBlobUrl,
} from '../exportConfirmation.js';
import { resetEditUndoState } from '../editUndo.js';

vi.mock('../ffmpeg.js', () => ({
  ffmpeg: {
    on: vi.fn(),
    load: vi.fn(),
    exec: vi.fn(),
    writeFile: vi.fn(),
    readFile: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3])),
    loaded: false,
  },
  loadFFmpeg: vi.fn().mockResolvedValue(undefined),
  fetchFile: vi.fn().mockResolvedValue(new Uint8Array([1, 2, 3])),
}));

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const readSrc = (name) => readFileSync(path.join(ROOT, '..', name), 'utf8');

function memoryStorage() {
  return {
    data: {},
    getItem(key) { return this.data[key] ?? null; },
    setItem(key, value) { this.data[key] = String(value); },
    removeItem(key) { delete this.data[key]; },
  };
}

function sampleFetch({ authenticated = false, hasSubscription = false } = {}) {
  return vi.fn(async (url) => {
    const href = String(url);
    if (href.includes('/api/auth/status')) {
      return {
        ok: true,
        json: async () => ({
          authenticated,
          user: authenticated ? { hasSubscription } : null,
        }),
      };
    }
    if (href.includes('/api/sample-access-token')) return { ok: true, json: async () => ({ token: 't' }) };
    if (href.includes('/api/health')) return { ok: true, json: async () => ({ ok: true, ffmpegVersion: '4.4.2' }) };
    if (href.includes('/api/v2/suggestions')) return { ok: true, json: async () => ({ suggestions: [] }) };
    if (href.includes('sample-lake')) {
      const bytes = new Uint8Array([1, 2, 3, 4]);
      // jsdom's Blob has no arrayBuffer(); loadSampleVideo needs that method.
      return {
        ok: true,
        blob: async () => ({
          type: 'video/mp4',
          arrayBuffer: async () => bytes.buffer,
        }),
      };
    }
    return { ok: false, json: async () => ({}) };
  });
}

const savedClipProject = () => serializeProject({
  activeMediaId: 1,
  messageIdCounter: 2,
  media: [{ id: 1, label: 'lake.mp4', mimeType: 'video/mp4', kind: 'original' }],
  clips: [{ id: 1, label: 'lake.mp4', name: 'lake.mp4', mimeType: 'video/mp4', kind: 'original', bytes: new Uint8Array([1, 2, 3, 4]) }],
  messages: [{ id: 1, role: 'user', content: '', name: 'lake.mp4', mimeType: 'video/mp4', videoType: 'original', videoUrl: 'blob:1', hasMedia: true }],
});

describe('saved-project flag never bypasses auth/subscription', () => {
  it('opens a saved project only for an authenticated subscriber', () => {
    expect(shouldReopenSavedProject({ hasSavedProject: true, authenticated: true, hasSubscription: true })).toBe(true);
    expect(shouldReopenSavedProject({ hasSavedProject: true, authenticated: false, hasSubscription: false })).toBe(false);
    expect(shouldReopenSavedProject({ hasSavedProject: true, authenticated: true, hasSubscription: false })).toBe(false);
    expect(shouldReopenSavedProject({ hasSavedProject: false, authenticated: true, hasSubscription: true })).toBe(false);
  });

  it('Root.jsx waits for the subscription check before honoring the saved-project flag', () => {
    const src = readSrc('Root.jsx');
    expect(src).toMatch(/shouldReopenSavedProject/);
    expect(src).not.toMatch(/if \(hasSavedProjectFlag\(\)\) \{\s*prefetchEditor\(\);\s*setMode/);
    const authBlock = src.slice(src.indexOf('/api/auth/status'), src.indexOf('Returning from Stripe'));
    expect(authBlock).toMatch(/hasSubscription/);
    expect(authBlock).toMatch(/shouldReopenSavedProject/);
  });
});

describe('sample sessions never autosave', () => {
  it('skips persist for startWithSample and sample mode', () => {
    expect(shouldAutosaveSession({ startWithSample: true })).toBe(false);
    expect(shouldAutosaveSession({ isSampleMode: true })).toBe(false);
    expect(shouldAutosaveSession({})).toBe(true);
    expect(persistTickAction({ persistReady: true, startWithSample: true, mediaCount: 1 })).toBe('skip');
    expect(persistTickAction({ persistReady: false, startWithSample: true, mediaCount: 1 })).toBe('wait');
    expect(persistTickAction({ persistReady: true, isSampleMode: true, mediaCount: 2 })).toBe('skip');
  });

  it('does not mark persistReady for a sample start in App.jsx', () => {
    const src = readSrc('App.jsx');
    const restore = src.slice(src.indexOf('Sample starts skip restore'), src.indexOf('if (!persistSaverRef.current)'));
    expect(restore).toMatch(/if \(startWithSample\) return undefined/);
    expect(restore).not.toMatch(/if \(startWithSample\) \{\s*setPersistReady\(true\)/);
  });
});

describe('emptying media clears the persisted project', () => {
  let idb;
  let storage;

  beforeEach(() => {
    idb = createMemoryIndexedDB();
    storage = memoryStorage();
  });

  it('asks the persist tick to clear when media is empty after restore', () => {
    expect(persistTickAction({ persistReady: true, mediaCount: 0 })).toBe('clear');
    expect(persistTickAction({ persistReady: true, mediaCount: 1 })).toBe('save');
    expect(persistTickAction({ persistReady: false, mediaCount: 0 })).toBe('wait');
    expect(persistTickAction({ showLanding: true, persistReady: true, mediaCount: 0 })).toBe('wait');
  });

  it('clearProject removes IndexedDB state and the saved-project flag', async () => {
    await saveProject(savedClipProject(), { indexedDB: idb, storage });
    expect(hasSavedProjectFlag(storage)).toBe(true);
    expect(await loadProject({ indexedDB: idb })).not.toBeNull();
    await clearProject({ indexedDB: idb, storage });
    expect(await loadProject({ indexedDB: idb })).toBeNull();
    expect(hasSavedProjectFlag(storage)).toBe(false);
  });

  it('App.jsx calls clearProject when persist-ready media is emptied', () => {
    const src = readSrc('App.jsx');
    const persist = src.slice(src.indexOf('persistTickAction'), src.indexOf('Starter chips'));
    expect(persist).toMatch(/action === 'clear'/);
    expect(persist).toMatch(/clearProject\(\)/);
  });
});

describe('original clip remove control', () => {
  it('ClipRow exposes an accessible remove button that stops propagation', () => {
    const src = readSrc('App.jsx');
    const clipRow = src.slice(src.indexOf('function ClipRow'), src.indexOf('function useNow'));
    expect(clipRow).toMatch(/aria-label=\{`Remove \$\{item\.label\} from edit`\}/);
    expect(clipRow).toMatch(/e\.stopPropagation\(\)/);
    expect(clipRow).toMatch(/onRemove/);
    expect(src).toMatch(/onRemove=\{\(\) => removeMedia\(item\)\}/);
  });
});

describe('handleNewProject undo refs and export blob URL', () => {
  it('resetEditUndoState drops history, removed ids, and last edit', () => {
    const editHistoryRef = { current: new Map([[2, { id: 2, parentId: 1 }]]) };
    const removedMediaIdsRef = { current: new Set([3]) };
    const lastEditRef = { current: { resultId: 2, parentId: 1 } };
    resetEditUndoState({ editHistoryRef, removedMediaIdsRef, lastEditRef });
    expect(editHistoryRef.current.size).toBe(0);
    expect(removedMediaIdsRef.current.size).toBe(0);
    expect(lastEditRef.current).toBeNull();
  });

  it('revokes the previous export blob URL on replace, dismiss, and clear', () => {
    const revoke = vi.fn();
    expect(replaceTrackedBlobUrl(null, 'blob:export-1', revoke)).toBe('blob:export-1');
    expect(revoke).not.toHaveBeenCalled();
    expect(replaceTrackedBlobUrl('blob:export-1', 'blob:export-2', revoke)).toBe('blob:export-2');
    expect(revoke).toHaveBeenCalledWith('blob:export-1');
    revoke.mockClear();
    expect(replaceTrackedBlobUrl('blob:export-2', null, revoke)).toBeNull();
    expect(revoke).toHaveBeenCalledWith('blob:export-2');
    revokeBlobUrl('https://example.com/file.mp4', revoke);
    expect(revoke).toHaveBeenCalledTimes(1);
  });

  it('handleNewProject resets undo refs and revokes the export blob URL', () => {
    const src = readSrc('App.jsx');
    const handleNew = src.slice(src.indexOf('const handleNewProject'), src.indexOf('const handleExportProjectFile'));
    expect(handleNew).toMatch(/resetEditUndoState\(\{ editHistoryRef, removedMediaIdsRef, lastEditRef \}\)/);
    expect(handleNew).toMatch(/releaseExportBlobUrl\(\)/);
  });
});

describe('Root landing gate with a saved-project flag', () => {
  beforeEach(() => {
    localStorage.clear();
    global.URL.createObjectURL = vi.fn(() => 'blob:mock');
    window.history.replaceState({}, '', '/');
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('keeps an unauthenticated visitor on the landing page even when a project was saved', async () => {
    localStorage.setItem(PROJECT_SAVED_FLAG, '1');
    global.fetch = sampleFetch({ authenticated: false });
    const { container } = render(<Root />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/auth/status'));
    expect(container.querySelector('.landing')).not.toBeNull();
    expect(container.querySelector('.send-btn')).toBeNull();
    expect(screen.getAllByText(/Try the sample video|Start editing free/).length).toBeGreaterThan(0);
  });

  it('keeps a signed-in visitor without a subscription on the landing page', async () => {
    localStorage.setItem(PROJECT_SAVED_FLAG, '1');
    global.fetch = sampleFetch({ authenticated: true, hasSubscription: false });
    const { container } = render(<Root />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/api/auth/status'));
    expect(container.querySelector('.landing')).not.toBeNull();
    expect(container.querySelector('.send-btn')).toBeNull();
  });

  it('opens the editor for a subscriber who has a saved project', async () => {
    localStorage.setItem(PROJECT_SAVED_FLAG, '1');
    global.fetch = sampleFetch({ authenticated: true, hasSubscription: true });
    const { container } = render(<Root />);
    await waitFor(() => expect(container.querySelector('.landing')).toBeNull(), { timeout: 10000 });
  });
});

describe('App sample persist, empty-media clear, and original clip remove', () => {
  let idb;

  beforeEach(() => {
    idb = createMemoryIndexedDB();
    global.indexedDB = idb;
    localStorage.clear();
    global.URL.createObjectURL = vi.fn(() => 'blob:clip');
    global.URL.revokeObjectURL = vi.fn();
    HTMLMediaElement.prototype.play = vi.fn(() => Promise.resolve());
    HTMLMediaElement.prototype.pause = vi.fn();
    HTMLMediaElement.prototype.load = vi.fn();
    window.history.replaceState({}, '', '/');
  });

  afterEach(() => {
    localStorage.clear();
  });

  it('never autosaves a startWithSample session or sets the saved-project flag', async () => {
    global.fetch = sampleFetch();
    const { container } = render(<App skipLanding startWithSample />);
    await waitFor(() => expect(global.fetch).toHaveBeenCalledWith('/sample-lake.mp4'));
    await waitFor(() => expect(container.querySelector('.clip-row')).not.toBeNull());
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(hasSavedProjectFlag()).toBe(false);
    expect(await loadProject({ indexedDB: idb })).toBeNull();
  });

  it('shows a remove control on the original sample clip and removes it from the rail', async () => {
    global.fetch = sampleFetch();
    const { container } = render(<App skipLanding startWithSample />);
    await waitFor(() => expect(container.querySelector('.clip-row')).not.toBeNull(), { timeout: 10000 });
    const remove = screen.getByRole('button', { name: /Remove .+ from edit/ });
    expect(remove).toHaveAttribute('aria-label');
    fireEvent.click(remove);
    await waitFor(() => expect(container.querySelector('.clip-row')).toBeNull());
    expect(screen.getByText(/No media yet/)).toBeInTheDocument();
  });

  it('clears IndexedDB when the last restored clip is removed', async () => {
    global.fetch = sampleFetch({ authenticated: true, hasSubscription: true });
    await saveProject(savedClipProject(), { indexedDB: idb });
    expect(hasSavedProjectFlag()).toBe(true);
    const { container } = render(<App skipLanding />);
    await waitFor(() => expect(container.querySelector('.clip-row')).not.toBeNull(), { timeout: 10000 });
    fireEvent.click(screen.getByRole('button', { name: /Remove .+ from edit/ }));
    await waitFor(() => expect(container.querySelector('.clip-row')).toBeNull());
    await waitFor(async () => {
      expect(await loadProject({ indexedDB: idb })).toBeNull();
      expect(hasSavedProjectFlag()).toBe(false);
    });
  });

  it('New Project clears the rail after a sample clip was loaded', async () => {
    global.fetch = sampleFetch();
    const { container } = render(<App skipLanding startWithSample />);
    await waitFor(() => expect(container.querySelector('.clip-row')).not.toBeNull(), { timeout: 10000 });
    fireEvent.click(screen.getByRole('button', { name: /New Project \/ Clear Saved/ }));
    await waitFor(() => expect(container.querySelector('.clip-row')).toBeNull());
    expect(hasSavedProjectFlag()).toBe(false);
  });
});

describe('unit tests stay off the ffmpeg binary', () => {
  it('does not import child_process', () => {
    const src = readFileSync(fileURLToPath(import.meta.url), 'utf8');
    expect(src).not.toMatch(/from ['"]child_process['"]/);
    expect(src).not.toMatch(/require\(['"]child_process['"]\)/);
  });
});
