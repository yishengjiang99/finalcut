import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { setUploadConsentHandler } from '../engineMode.js';

// A duration-faithful stand-in for the wasm engine: a fake clip's first byte
// is its length in seconds, a trim returns a clip of (end − start) seconds,
// and a concat returns a clip of the summed lengths. That makes the tools'
// own duration verification run for real — including when the concat is
// sabotaged to drop a segment.
vi.mock('../wasm/ffmpegEngine.js', async (importOriginal) => {
  const real = await importOriginal();
  const encode = (seconds) => new Uint8Array([Math.round(seconds), 7, 7, 7]);
  const decode = (bytes) => bytes[0];
  return {
    ...real,
    processMedia: vi.fn(async (operation, args) => {
      if (operation !== 'trim_video') throw new Error(`unexpected operation ${operation}`);
      const s = Number(args.start ?? 0);
      const e = Number(args.end);
      return { data: encode(e - s), contentType: 'video/mp4' };
    }),
    concatClips: vi.fn(async (clips) => encode(clips.reduce((sum, c) => sum + decode(c.bytes), 0))),
    probeMedia: vi.fn(async (bytes) => ({
      format: { duration: decode(bytes), size: bytes.length },
      streams: [
        { codec_type: 'video', width: 1280, height: 720, codec_name: 'h264', r_frame_rate: '30/1' },
        { codec_type: 'audio', codec_name: 'aac' },
      ],
    })),
    captureAnalysisLog: vi.fn(async (_bytes, _mime, buildArgv) => {
      const argv = buildArgv({ input: 'in.mp4' }).join(' ');
      if (argv.includes('blackdetect')) {
        return '[blackdetect @ 0x1] black_start:8 black_end:14 black_duration:6';
      }
      return '[silencedetect @ 0x1] silence_start: 8\n[silencedetect @ 0x1] silence_end: 14 | silence_duration: 6';
    }),
  };
});

beforeAll(() => setUploadConsentHandler(() => true));
import { toolFunctions } from '../toolFunctions.js';
import * as engine from '../wasm/ffmpegEngine.js';
import { runEditPlan } from '../editPlan.js';

const clipOf = (seconds) => new Uint8Array([seconds, 7, 7, 7]);

describe('remove_range', () => {
  let addMessage;
  let setVideoFileData;
  beforeEach(() => {
    vi.clearAllMocks();
    addMessage = vi.fn();
    setVideoFileData = vi.fn();
    global.URL.createObjectURL = vi.fn(() => 'mock-url');
  });

  it('removes the middle of a 24s clip and joins both kept parts into one ≈18s clip', async () => {
    const result = await toolFunctions.remove_range({ start: 8, end: 14 }, clipOf(24), setVideoFileData, addMessage);
    expect(result).toMatch(/^Removed 8–14s and joined the remaining parts into one video \(18s\)\./);
    // Two precise trims of the kept segments, then one concat — one operation.
    expect(engine.processMedia).toHaveBeenCalledTimes(2);
    expect(engine.processMedia).toHaveBeenCalledWith('trim_video', { start: 0, end: 8, precise: true }, expect.anything(), expect.anything());
    expect(engine.processMedia).toHaveBeenCalledWith('trim_video', { start: 14, end: 24, precise: true }, expect.anything(), expect.anything());
    expect(engine.concatClips).toHaveBeenCalledOnce();
    expect(engine.concatClips.mock.calls[0][0]).toHaveLength(2);
    expect(setVideoFileData).toHaveBeenCalledOnce();
    expect(setVideoFileData.mock.calls[0][0][0]).toBe(18);
  });

  it('works as a single step inside an edit plan', async () => {
    let working = clipOf(24);
    const plan = await runEditPlan({ steps: [{ id: 's1', tool: 'remove_range', arguments: { start: 8, end: 14 } }] }, {
      allowTool: (name) => Object.hasOwn(toolFunctions, name),
      runStep: async (tool, args) => {
        const text = await toolFunctions[tool](args, working, (data) => { working = data; }, addMessage);
        return { ok: !/^Failed/.test(text), output: { message: text } };
      },
    });
    expect(plan.ok).toBe(true);
    expect(working[0]).toBe(18);
  });

  it('surfaces failure, not success, when the join drops a kept segment', async () => {
    // Sabotage: the concat returns only the first kept segment (8s of 18s).
    engine.concatClips.mockResolvedValueOnce(clipOf(8));
    const result = await toolFunctions.remove_range({ start: 8, end: 14 }, clipOf(24), setVideoFileData, addMessage);
    expect(result).toMatch(/^Failed to remove range/);
    expect(result).toContain('add up to 18s');
    expect(setVideoFileData).not.toHaveBeenCalled();
  });

  it('removing from the start is a single trim of the tail, no concat', async () => {
    const result = await toolFunctions.remove_range({ start: 0, end: 6 }, clipOf(24), setVideoFileData, addMessage);
    expect(result).toMatch(/^Removed 0–6s/);
    expect(result).toContain('(18s)');
    expect(engine.processMedia).toHaveBeenCalledTimes(1);
    expect(engine.processMedia).toHaveBeenCalledWith('trim_video', { start: 6, end: 24, precise: true }, expect.anything(), expect.anything());
    expect(engine.concatClips).not.toHaveBeenCalled();
  });

  it('removing to the end clamps at the clip length and keeps the head', async () => {
    const result = await toolFunctions.remove_range({ start: 18, end: 99 }, clipOf(24), setVideoFileData, addMessage);
    expect(result).toMatch(/^Removed 18–24s/);
    expect(engine.processMedia).toHaveBeenCalledTimes(1);
    expect(engine.processMedia).toHaveBeenCalledWith('trim_video', { start: 0, end: 18, precise: true }, expect.anything(), expect.anything());
    expect(engine.concatClips).not.toHaveBeenCalled();
  });

  it('refuses a range that covers the whole clip and an inverted range', async () => {
    await expect(toolFunctions.remove_range({ start: 0, end: 24 }, clipOf(24), setVideoFileData, addMessage)).resolves.toMatch(/^Failed to remove range/);
    await expect(toolFunctions.remove_range({ start: 10, end: 10 }, clipOf(24), setVideoFileData, addMessage)).resolves.toMatch(/^Failed to remove range/);
    expect(engine.processMedia).not.toHaveBeenCalled();
    expect(setVideoFileData).not.toHaveBeenCalled();
  });

  it('cuts the measured dead middle when start and end are omitted', async () => {
    const result = await toolFunctions.remove_range({}, clipOf(24), setVideoFileData, addMessage);
    expect(result).toMatch(/^Removed 8–14s and joined the remaining parts into one video \(18s\)\./);
    expect(engine.captureAnalysisLog).toHaveBeenCalled();
    expect(engine.processMedia).toHaveBeenCalledWith('trim_video', { start: 0, end: 8, precise: true }, expect.anything(), expect.anything());
    expect(engine.processMedia).toHaveBeenCalledWith('trim_video', { start: 14, end: 24, precise: true }, expect.anything(), expect.anything());
    expect(setVideoFileData.mock.calls[0][0][0]).toBe(18);
  });

  it('still honors explicit timestamps when they are provided', async () => {
    const result = await toolFunctions.remove_range({ start: 8, end: 14 }, clipOf(24), setVideoFileData, addMessage);
    expect(result).toMatch(/^Removed 8–14s/);
    expect(engine.captureAnalysisLog).not.toHaveBeenCalled();
  });

  it('honors a lone start bound: cuts from there to the end of the clip (#235)', async () => {
    const result = await toolFunctions.remove_range({ start: 8 }, clipOf(24), setVideoFileData, addMessage);
    expect(result).toMatch(/^Removed 8–24s and joined the remaining parts into one video \(8s\)\./);
    expect(result).toContain('from the start time given to the end of the clip');
    expect(engine.processMedia).toHaveBeenCalledTimes(1);
    expect(engine.processMedia).toHaveBeenCalledWith('trim_video', { start: 0, end: 8, precise: true }, expect.anything(), expect.anything());
  });

  it('honors a lone end bound: cuts from the start of the clip to there (#235)', async () => {
    const result = await toolFunctions.remove_range({ end: 6 }, clipOf(24), setVideoFileData, addMessage);
    expect(result).toMatch(/^Removed 0–6s and joined the remaining parts into one video \(18s\)\./);
    expect(result).toContain('from the start of the clip to the end time given');
    expect(engine.processMedia).toHaveBeenCalledTimes(1);
    expect(engine.processMedia).toHaveBeenCalledWith('trim_video', { start: 6, end: 24, precise: true }, expect.anything(), expect.anything());
  });

  it('cuts nothing and says so when detection finds no dead section (#235)', async () => {
    engine.captureAnalysisLog.mockResolvedValueOnce('[silencedetect @ 0x1] silence_start: 0\n[silencedetect @ 0x1] silence_end: 0.4 | silence_duration: 0.4');
    engine.captureAnalysisLog.mockResolvedValueOnce('[blackdetect @ 0x1] no black frames');
    const result = await toolFunctions.remove_range({}, clipOf(24), setVideoFileData, addMessage);
    expect(result).toMatch(/^Failed to remove range/);
    expect(result).toContain('nothing was cut');
    expect(engine.processMedia).not.toHaveBeenCalled();
    expect(setVideoFileData).not.toHaveBeenCalled();
  });

  it('cuts nothing and says so when detection itself throws (#235)', async () => {
    engine.captureAnalysisLog.mockRejectedValueOnce(new Error('engine busy'));
    const result = await toolFunctions.remove_range({}, clipOf(24), setVideoFileData, addMessage);
    expect(result).toMatch(/^Failed to remove range/);
    expect(result).toContain('could not be analyzed');
    expect(result).toContain('nothing was cut');
    expect(engine.processMedia).not.toHaveBeenCalled();
    expect(setVideoFileData).not.toHaveBeenCalled();
  });

  it('says the cut range was the detected section, not a given one (#235)', async () => {
    const result = await toolFunctions.remove_range({}, clipOf(24), setVideoFileData, addMessage);
    expect(result).toContain('That range was the detected silent/black section.');
  });
});

describe('trim_video duration verification', () => {
  let addMessage;
  let setVideoFileData;
  beforeEach(() => {
    vi.clearAllMocks();
    addMessage = vi.fn();
    setVideoFileData = vi.fn();
    global.URL.createObjectURL = vi.fn(() => 'mock-url');
  });

  it('accepts a trim whose length matches the requested window', async () => {
    const result = await toolFunctions.trim_video({ start: '5', end: '15' }, clipOf(24), setVideoFileData, addMessage);
    expect(result).toBe('Video trimmed successfully.');
    expect(setVideoFileData).toHaveBeenCalledOnce();
    expect(setVideoFileData.mock.calls[0][0][0]).toBe(10);
  });

  it('fails honestly when the trimmed length is nowhere near the window', async () => {
    engine.processMedia.mockResolvedValueOnce({ data: clipOf(4), contentType: 'video/mp4' });
    const result = await toolFunctions.trim_video({ start: 5, end: 15 }, clipOf(24), setVideoFileData, addMessage);
    expect(result).toMatch(/^Failed to trim video/);
    expect(result).toContain('Nothing was changed');
    expect(setVideoFileData).not.toHaveBeenCalled();
  });
});
