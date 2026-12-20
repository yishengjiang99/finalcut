// Regression tests for the Dec 12 E2E bugs that blocked Phase B (issue #186).
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { setUploadConsentHandler } from '../engineMode.js';

vi.mock('../wasm/ffmpegEngine.js', async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    processMedia: vi.fn(async (operation, args, bytes) => {
      const tag = `${operation}:${JSON.stringify(args)}`;
      return { data: new Uint8Array([...bytes, tag.length, ...new TextEncoder().encode(tag).slice(0, 8)]), contentType: 'video/mp4' };
    }),
    probeMedia: vi.fn(async (bytes) => ({
      format: { duration: 10, size: bytes.length },
      streams: [{ codec_type: 'video', width: 1280, height: 720, codec_name: 'h264', r_frame_rate: '30/1' }],
    })),
    concatClips: vi.fn(async (clips) => clips[0].bytes),
    captureAnalysisLog: vi.fn(async () => '[silencedetect @ 0x1] silence_start: 3\n[silencedetect @ 0x1] silence_end: 6 | silence_duration: 3'),
  };
});

beforeAll(() => setUploadConsentHandler(() => true));

import { toolFunctions, resetEffectLedgerForTests } from '../toolFunctions.js';
import * as engine from '../wasm/ffmpegEngine.js';
import { resolveApplyEffect } from '../effects/effectModel.js';
import { webToolsFor } from '../server/v2.js';

const clip = (n) => new Uint8Array([n, 1, 2, 3]);

describe('Dec 12 E2E blocker regressions', () => {
  let addMessage;
  let setVideoFileData;
  beforeEach(() => {
    vi.clearAllMocks();
    resetEffectLedgerForTests();
    addMessage = vi.fn();
    setVideoFileData = vi.fn();
    global.URL.createObjectURL = vi.fn(() => 'mock-url');
  });

  it('1.4 apply_effect edits the named clip, not whichever clip is open', async () => {
    const open = clip(2);
    const other = clip(1);
    const project = {
      listClips: () => [{ id: '10', label: 'clip 1' }, { id: '20', label: 'clip 2' }],
      loadClips: async (ids) => ids.map(id => ({ bytes: id === '10' ? other : open, mimeType: 'video/mp4' })),
    };
    const result = await toolFunctions.apply_effect(
      { target: { clipId: '10' }, effect: 'volume', params: { volume: 0.5 } },
      open, setVideoFileData, addMessage, project,
    );
    expect(result).toMatch(/clip 1/);
    expect(engine.processMedia).toHaveBeenCalled();
    const source = engine.processMedia.mock.calls[0][2];
    expect(source).toBe(other);
    expect(source).not.toBe(open);
  });

  it('1.5 apply_effect with project:true edits every clip', async () => {
    const a = clip(1);
    const b = clip(2);
    const project = {
      listClips: () => [{ id: '10', label: 'clip 1' }, { id: '20', label: 'clip 2' }],
      loadClips: async () => [{ bytes: a, mimeType: 'video/mp4' }, { bytes: b, mimeType: 'video/mp4' }],
    };
    const result = await toolFunctions.apply_effect(
      { target: { project: true }, effect: 'color_filter', params: { filter: 'sepia' } },
      b, setVideoFileData, addMessage, project,
    );
    expect(result).toMatch(/all 2 clips/);
    expect(engine.processMedia.mock.calls.length).toBeGreaterThanOrEqual(2);
  });

  it('2.5 brightness 50 is clamped to the effect max of 1', () => {
    const resolved = resolveApplyEffect({ target: { project: true }, effect: 'brightness', params: { brightness: 50 } });
    expect(resolved.params.brightness).toBe(1);
    expect(resolved.clamped.brightness).toEqual({ from: 50, to: 1 });
    expect(resolved.args.brightness).toBe(1);
  });

  it('2.4 / 2.6 clear_effect removes one effect and re-renders the remaining stack', async () => {
    const open = clip(9);
    await toolFunctions.apply_effect(
      { target: { project: true }, effect: 'color_filter', params: { filter: 'sepia' } },
      open, setVideoFileData, addMessage,
    );
    const afterSepia = setVideoFileData.mock.calls.at(-1)[0];
    await toolFunctions.apply_effect(
      { target: { project: true }, effect: 'brightness', params: { brightness: 0.2 } },
      afterSepia, setVideoFileData, addMessage,
    );
    const afterBoth = setVideoFileData.mock.calls.at(-1)[0];
    const cleared = await toolFunctions.clear_effect(
      { target: { project: true }, effect: 'color_filter' },
      afterBoth, setVideoFileData, addMessage,
    );
    expect(cleared).toMatch(/Cleared color_filter and re-rendered/);
    expect(setVideoFileData.mock.calls.at(-1)[0]).not.toBe(afterBoth);
    const ops = engine.processMedia.mock.calls.map(call => call[0]);
    expect(ops.filter(op => op === 'adjust_brightness').length).toBeGreaterThanOrEqual(2);
  });

  it('2.6 clear_effect fails instead of reporting success when nothing was tracked', async () => {
    const result = await toolFunctions.clear_effect(
      { target: { project: true } },
      clip(3), setVideoFileData, addMessage,
    );
    expect(result).toMatch(/^Failed to clear effect/);
    expect(setVideoFileData).not.toHaveBeenCalled();
  });

  it('3.1 remove_silences cuts an interior gap instead of only head/tail', async () => {
    engine.probeMedia.mockImplementation(async (bytes) => ({
      format: { duration: bytes?.length === 4 ? 10 : 7.3, size: bytes?.length || 10 },
      streams: [{ codec_type: 'video', width: 1280, height: 720 }],
    }));
    const result = await toolFunctions.remove_silences({}, clip(4), setVideoFileData, addMessage);
    expect(result).toMatch(/Removed silent gaps/);
    expect(engine.captureAnalysisLog).toHaveBeenCalled();
    expect(engine.processMedia.mock.calls.some(call => call[0] === 'trim_video')).toBe(true);
  });

  it('3.2 web offers and executes stabilize_video', async () => {
    expect(webToolsFor({ mediaType: 'video' }).map(t => t.function.name)).toContain('stabilize_video');
    const result = await toolFunctions.stabilize_video({ shakiness: 5 }, clip(5), setVideoFileData, addMessage);
    expect(result).toBe('Video stabilized successfully.');
    expect(engine.processMedia).toHaveBeenCalledWith('stabilize_video', { shakiness: 5 }, expect.any(Uint8Array), expect.anything());
  });

  it('5.3 crop aliases w/h and refuses a rotate+crop that leaves the frame unchanged', async () => {
    engine.probeMedia.mockResolvedValue({
      format: { duration: 10 },
      streams: [{ codec_type: 'video', width: 1280, height: 720 }],
    });
    const failed = await toolFunctions.apply_edits({
      edits: [
        { op: 'rotate_video', angle: 90 },
        { op: 'crop_video', w: 720, h: 720 },
      ],
    }, clip(6), setVideoFileData, addMessage);
    expect(failed).toMatch(/^Failed to apply/);
    expect(setVideoFileData).not.toHaveBeenCalled();
  });
});
