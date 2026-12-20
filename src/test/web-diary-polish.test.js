// Issue #187 items 4, 5, 7, 8: export confirmation, project persistence,
// human clip names, and stale-thumbnail cancellation. Pure / mocked — this
// file never shells out to ffmpeg via child_process.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  formatFileSize,
  buildExportConfirmation,
  recordExportAttempt,
  emptyExportHistory,
} from '../exportConfirmation.js';
import {
  serializeProject,
  saveProject,
  loadProject,
  clearProject,
  createDebouncedSaver,
  exportProjectManifest,
  importProjectManifest,
  createMemoryIndexedDB,
  hasSavedProjectFlag,
  PROJECT_SAVED_FLAG,
} from '../projectPersistence.js';
import {
  nameFromToolCall,
  nameFromRawText,
  nameEditResult,
  dedupeName,
} from '../clipNaming.js';
import {
  createFrameGeneration,
  shouldApplyFrames,
  framesForGeneration,
  clearedFilmstrip,
} from '../timelineFrames.js';

describe('item 4 — export confirmation every time', () => {
  it('formats byte sizes for the completion affordance', () => {
    expect(formatFileSize(812)).toBe('812 B');
    expect(formatFileSize(2048)).toBe('2.0 KB');
    expect(formatFileSize(3.2 * 1024 * 1024)).toBe('3.2 MB');
  });

  it('confirms the first export with toast, filename, size, and a download affordance', () => {
    const first = buildExportConfirmation({
      filename: 'finalcap-trimmed-0-10s.mp4',
      size: 1_572_864,
      notice: 'Exported “Trimmed 0–10s”',
      outcome: 'downloaded',
      exportIndex: 1,
      downloadUrl: 'blob:export-1',
    });
    expect(first.confirmed).toBe(true);
    expect(first.silent).toBe(false);
    expect(first.first).toBe(true);
    expect(first.showDownload).toBe(true);
    expect(first.filename).toBe('finalcap-trimmed-0-10s.mp4');
    expect(first.sizeLabel).toBe('1.5 MB');
    expect(first.toast).toMatch(/finalcap-trimmed-0-10s\.mp4/);
    expect(first.toast).toMatch(/1\.5 MB/);
    expect(first.downloadUrl).toBe('blob:export-1');
  });

  it('confirms a later caption export the same way as the first', () => {
    let history = emptyExportHistory();
    const first = buildExportConfirmation({
      filename: 'finalcap-clip.mp4',
      size: 2048,
      withCaptions: true,
      notice: 'Exported with the captions in the video.',
      outcome: 'downloaded',
      exportIndex: 1,
    });
    history = recordExportAttempt(history, first);
    const second = buildExportConfirmation({
      filename: 'finalcap-clip.mp4',
      size: 4096,
      withCaptions: true,
      notice: 'Exported with the captions in the video.',
      outcome: 'downloaded',
      exportIndex: 2,
    });
    history = recordExportAttempt(history, second);
    expect(history.count).toBe(2);
    expect(history.firstConfirmed).toBe(true);
    expect(second.confirmed).toBe(true);
    expect(second.first).toBe(false);
    expect(second.withCaptions).toBe(true);
    expect(second.showDownload).toBe(true);
    expect(second.detail).toBe('finalcap-clip.mp4 · 4.0 KB');
  });

  it('never treats a finished download as a silent completion', () => {
    const done = buildExportConfirmation({
      filename: 'out.mp4',
      size: 100,
      outcome: 'downloaded',
      exportIndex: 1,
    });
    expect(done.silent).toBe(false);
    expect(done.toast).toBeTruthy();
    expect(done.showDownload).toBe(true);
  });

  it('keeps a cancelled share sheet silent without claiming success', () => {
    const cancelled = buildExportConfirmation({
      filename: 'out.mp4',
      size: 100,
      outcome: 'cancelled',
      exportIndex: 1,
    });
    expect(cancelled.confirmed).toBe(false);
    expect(cancelled.silent).toBe(true);
    expect(cancelled.showDownload).toBe(false);
  });
});

describe('item 5 — IndexedDB project persistence', () => {
  let idb;
  let storage;

  beforeEach(() => {
    idb = createMemoryIndexedDB();
    storage = {
      data: {},
      getItem(key) { return this.data[key] ?? null; },
      setItem(key, value) { this.data[key] = String(value); },
      removeItem(key) { delete this.data[key]; },
    };
  });

  const sampleProject = () => serializeProject({
    activeMediaId: 2,
    messageIdCounter: 3,
    media: [
      { id: 1, label: 'lake.mp4', mimeType: 'video/mp4', kind: 'original' },
      { id: 2, label: 'Trimmed 0–10s', mimeType: 'video/mp4', kind: 'result', parentId: 1 },
    ],
    clips: [
      { id: 1, label: 'lake.mp4', mimeType: 'video/mp4', kind: 'original', bytes: new Uint8Array([1, 2, 3, 4]) },
      { id: 2, label: 'Trimmed 0–10s', mimeType: 'video/mp4', kind: 'result', parentId: 1, bytes: new Uint8Array([9, 8, 7]) },
    ],
    messages: [
      { id: 1, role: 'user', content: '', name: 'lake.mp4', mimeType: 'video/mp4', videoType: 'original', videoUrl: 'blob:1' },
      { id: 2, role: 'assistant', content: 'Processed video (trimmed):', name: 'Trimmed 0–10s', mimeType: 'video/mp4', videoUrl: 'blob:2', parentId: 1 },
    ],
  });

  it('saves and restores clips, selection, media list, and timestamps', async () => {
    const project = sampleProject();
    const saved = await saveProject(project, { indexedDB: idb, storage });
    expect(saved).toMatchObject({ ok: true, quota: false });
    expect(hasSavedProjectFlag(storage)).toBe(true);
    expect(storage.getItem(PROJECT_SAVED_FLAG)).toBe('1');

    const loaded = await loadProject({ indexedDB: idb });
    expect(loaded.activeMediaId).toBe(2);
    expect(loaded.savedAt).toBeGreaterThan(0);
    expect(loaded.clips).toHaveLength(2);
    expect(Array.from(loaded.clips[0].bytes)).toEqual([1, 2, 3, 4]);
    expect(loaded.media.map(m => m.label)).toEqual(['lake.mp4', 'Trimmed 0–10s']);
  });

  it('falls back to metadata-only when IndexedDB hits quota, and never throws', async () => {
    const project = serializeProject({
      activeMediaId: 2,
      clips: [
        { id: 1, label: 'lake.mp4', mimeType: 'video/mp4', kind: 'original', bytes: new Uint8Array(4000).fill(1) },
        { id: 2, label: 'Trimmed 0–10s', mimeType: 'video/mp4', kind: 'result', bytes: new Uint8Array(4000).fill(2) },
      ],
      media: [
        { id: 1, label: 'lake.mp4', mimeType: 'video/mp4', kind: 'original' },
        { id: 2, label: 'Trimmed 0–10s', mimeType: 'video/mp4', kind: 'result' },
      ],
    });
    const tight = createMemoryIndexedDB({ quotaBytes: 5000 });
    const saved = await saveProject(project, { indexedDB: tight, storage });
    expect(saved.ok).toBe(true);
    expect(saved.quota).toBe(true);
    expect(saved.metadataOnly).toBe(true);
    const loaded = await loadProject({ indexedDB: tight });
    expect(loaded.storage).toBe('metadata-only');
    expect(loaded.clips[0].bytes).toBeNull();
    expect(loaded.activeMediaId).toBe(2);
  });

  it('returns a structured failure instead of throwing when IndexedDB is missing', async () => {
    const saved = await saveProject(sampleProject(), { indexedDB: null, storage });
    expect(saved.ok).toBe(false);
    expect(saved.error).toMatch(/IndexedDB/);
    await expect(loadProject({ indexedDB: null })).resolves.toBeNull();
  });

  it('debounces writes and can flush the latest snapshot', async () => {
    vi.useFakeTimers();
    const save = vi.fn(async (project) => ({ ok: true, id: project.activeMediaId }));
    const saver = createDebouncedSaver({ delayMs: 400, save });
    saver.schedule({ activeMediaId: 1 });
    saver.schedule({ activeMediaId: 2 });
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(400);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0][0].activeMediaId).toBe(2);
    saver.schedule({ activeMediaId: 3 });
    await saver.flush();
    expect(save).toHaveBeenCalledTimes(2);
    vi.useRealTimers();
  });

  it('round-trips a portable JSON manifest', () => {
    const json = exportProjectManifest(sampleProject());
    const parsed = JSON.parse(json);
    expect(parsed.format).toBe('finalcap-project');
    expect(parsed.clips[0].bytesBase64).toBeTruthy();
    const restored = importProjectManifest(json);
    expect(restored.activeMediaId).toBe(2);
    expect(Array.from(restored.clips[1].bytes)).toEqual([9, 8, 7]);
  });

  it('clears the saved project and the landing flag', async () => {
    await saveProject(sampleProject(), { indexedDB: idb, storage });
    await clearProject({ indexedDB: idb, storage });
    expect(await loadProject({ indexedDB: idb })).toBeNull();
    expect(hasSavedProjectFlag(storage)).toBe(false);
  });
});

describe('item 7 — human-readable clip names', () => {
  it('names common edits from the tool call, not the raw prompt', () => {
    expect(nameFromToolCall('trim_video', { start: 0, end: 10 })).toBe('Trimmed 0–10s');
    expect(nameFromToolCall('remove_range', { start: 8, end: 14 })).toBe('Removed 8–14s');
    expect(nameFromToolCall('concat_videos', { clipIds: ['1', '2'] })).toBe('Joined 2 clips');
    expect(nameFromToolCall('apply_color_filter', { filter: 'sepia' })).toBe('Sepia');
    expect(nameFromToolCall('adjust_audio_volume', { volume: 0.5 })).toBe('Volume 50%');
    expect(nameFromToolCall('add_text', { text: 'Summer Vibes' })).toBe('Title: Summer Vibes');
  });

  it('rewrites raw FFmpeg / prompt strings into short names', () => {
    expect(nameFromRawText('Processed with FFmpeg: Cuts out the 8-14s black/silent section and joins the remaining parts into one continuous clip.'))
      .toBe('Removed 8–14s');
    expect(nameFromRawText('Linear volume multiplier')).toBe('Volume adjusted');
    expect(nameFromRawText('Processed video (trimmed):')).toBe('Trimmed');
    expect(nameFromRawText('Joined 2 clips:')).toBe('Joined 2 clips');
  });

  it('deduplicates repeated names in Project Media', () => {
    expect(dedupeName('Sepia', [])).toBe('Sepia');
    expect(dedupeName('Sepia', ['Sepia'])).toBe('Sepia (2)');
    expect(dedupeName('Sepia', ['Sepia', 'Sepia (2)'])).toBe('Sepia (3)');
    expect(nameEditResult({
      toolName: 'apply_color_filter',
      args: { filter: 'sepia' },
      existingNames: ['Sepia'],
    })).toBe('Sepia (2)');
  });
});

describe('item 8 — stale thumbnail generation guard', () => {
  it('clears the filmstrip immediately on clip switch', () => {
    expect(clearedFilmstrip()).toEqual({
      frames: [],
      duration: 0,
      playhead: 0,
      sel: { start: 0, end: 0 },
    });
  });

  it('drops frames from a previous clip after the generation advances', () => {
    const generation = createFrameGeneration();
    const first = generation.next();
    expect(shouldApplyFrames(first, generation)).toBe(true);
    const second = generation.next();
    expect(shouldApplyFrames(first, generation)).toBe(false);
    expect(shouldApplyFrames(second, generation)).toBe(true);
    expect(framesForGeneration(first, generation, ['old-a', 'old-b'])).toEqual([]);
    expect(framesForGeneration(second, generation, ['new-a'])).toEqual(['new-a']);
  });

  it('abort invalidates in-flight grabs so they cannot paint the new clip', () => {
    const generation = createFrameGeneration();
    const token = generation.next();
    generation.abort();
    expect(shouldApplyFrames(token, generation)).toBe(false);
    expect(framesForGeneration(token, generation, ['stale'])).toEqual([]);
  });
});

afterEach(() => {
  vi.useRealTimers();
});
