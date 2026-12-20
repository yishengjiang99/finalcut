// Qualitative title sizes and non-stacking title replacement. Pure / mocked:
// this file never shells out to ffmpeg via child_process.
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { setUploadConsentHandler } from '../engineMode.js';
import {
  mapQualitativeTitleSize,
  resolveTitleArgs,
  titleDrawCoord,
  TITLE_SIZE_PX,
} from '../titleOverlay.js';
import { webToolsFor } from '../server/v2.js';

vi.mock('../wasm/ffmpegEngine.js', async (importOriginal) => {
  const real = await importOriginal();
  return {
    ...real,
    processMedia: vi.fn(async (operation, args, bytes) => {
      const tag = `${operation}:${JSON.stringify({ text: args.text, fontsize: args.fontsize, x: args.x, y: args.y })}`;
      return { data: new Uint8Array([...bytes, tag.length, ...new TextEncoder().encode(tag)]), contentType: 'video/mp4' };
    }),
    probeMedia: vi.fn(async (bytes) => ({
      format: { duration: 10, size: bytes.length },
      streams: [{ codec_type: 'video', width: 1280, height: 720, codec_name: 'h264', r_frame_rate: '30/1' }],
    })),
  };
});

beforeAll(() => setUploadConsentHandler(() => true));

import { toolFunctions, resetTitleLedgerForTests } from '../toolFunctions.js';
import * as engine from '../wasm/ffmpegEngine.js';

const clip = (n) => new Uint8Array([n, 1, 2, 3]);

describe('qualitative title size mapping', () => {
  it('maps the diary size words to concrete pixel sizes', () => {
    expect(mapQualitativeTitleSize('tiny')).toBe(18);
    expect(mapQualitativeTitleSize('small')).toBe(28);
    expect(mapQualitativeTitleSize('medium')).toBe(44);
    expect(mapQualitativeTitleSize('big')).toBe(68);
    expect(mapQualitativeTitleSize('large')).toBe(68);
    expect(mapQualitativeTitleSize('huge')).toBe(92);
    expect(mapQualitativeTitleSize('giant')).toBe(92);
    expect(TITLE_SIZE_PX.big).toBeGreaterThan(TITLE_SIZE_PX.small);
  });

  it('reads size words out of a prompt phrase and keeps numeric sizes', () => {
    expect(mapQualitativeTitleSize('in big letters')).toBe(68);
    expect(mapQualitativeTitleSize(72)).toBe(72);
    expect(mapQualitativeTitleSize('72')).toBe(72);
  });

  it('resolves add_text args so "big" is not the default 24', () => {
    expect(resolveTitleArgs({ text: 'SUMMER', size: 'big' }).fontsize).toBe(68);
    expect(resolveTitleArgs({ text: 'SUMMER', fontsize: 'huge' }).fontsize).toBe(92);
    expect(resolveTitleArgs({ text: 'SUMMER' }).fontsize).toBe(24);
  });

  it('maps centre placement to drawtext centre expressions', () => {
    const resolved = resolveTitleArgs({ text: 'Hi', position: 'centre', size: 'big' });
    expect(resolved.x).toBe('center');
    expect(resolved.y).toBe('center');
    expect(titleDrawCoord(resolved.x, 'x', 10)).toBe('(w-text_w)/2');
    expect(titleDrawCoord(resolved.y, 'y', 10)).toBe('(h-text_h)/2');
  });

  it('falls back when a coordinate is null or empty instead of treating it as 0', () => {
    expect(titleDrawCoord(null, 'x', 10)).toBe('10');
    expect(titleDrawCoord('', 'y', 10)).toBe('10');
    expect(titleDrawCoord(undefined, 'x', 10)).toBe('10');
    expect(titleDrawCoord(24, 'x', 10)).toBe('24');
  });

  it('offers qualitative size and position on the web add_text tool', () => {
    const tool = webToolsFor({ mediaType: 'video' }).find(t => t.function.name === 'add_text');
    expect(tool.function.description).toMatch(/big\/large 68/);
    expect(tool.function.parameters.properties.size).toBeDefined();
    expect(tool.function.parameters.properties.position).toBeDefined();
    expect(tool.function.description).toMatch(/replaces that title/);
  });
});

describe('non-stacking title replacement', () => {
  let addMessage;
  let setVideoFileData;
  beforeEach(() => {
    vi.clearAllMocks();
    resetTitleLedgerForTests();
    addMessage = vi.fn();
    setVideoFileData = vi.fn();
    global.URL.createObjectURL = vi.fn(() => 'mock-url');
  });

  it('re-renders a follow-up title from the pre-title base instead of baking a second overlay', async () => {
    const open = clip(9);
    const first = await toolFunctions.add_text(
      { text: 'SUMMER', size: 'small', position: 'top' },
      open, setVideoFileData, addMessage,
    );
    expect(first).toMatch(/Text added/);
    expect(engine.processMedia.mock.calls[0][2]).toBe(open);
    expect(engine.processMedia.mock.calls[0][1].fontsize).toBe(28);

    const titled = setVideoFileData.mock.calls.at(-1)[0];
    expect(titled).not.toBe(open);

    const second = await toolFunctions.add_text(
      { text: 'SUMMER', size: 'big', position: 'centre' },
      titled, setVideoFileData, addMessage,
    );
    expect(second).toMatch(/Title replaced/);
    const replaceCall = engine.processMedia.mock.calls.at(-1);
    expect(replaceCall[2]).toBe(open);
    expect(replaceCall[2]).not.toBe(titled);
    expect(replaceCall[1]).toMatchObject({ text: 'SUMMER', fontsize: 68, x: 'center', y: 'center' });
  });

  it('keeps the current wording when a replace omits text', async () => {
    const open = clip(4);
    await toolFunctions.add_text({ text: 'HELLO', fontsize: 28 }, open, setVideoFileData, addMessage);
    const titled = setVideoFileData.mock.calls.at(-1)[0];
    await toolFunctions.add_text({ size: 'bigger' }, titled, setVideoFileData, addMessage);
    const replaceCall = engine.processMedia.mock.calls.at(-1);
    expect(replaceCall[2]).toBe(open);
    expect(replaceCall[1].text).toBe('HELLO');
    expect(replaceCall[1].fontsize).toBe(44);
  });
});
