// Speechless caption guard: empty / hallucinated transcription must not become
// caption lines. Pure / mocked — no child_process ffmpeg.
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { setUploadConsentHandler, setCloudCaptions } from '../engineMode.js';
import { srtHasSpeech, NO_SPEECH_CLIP_MESSAGE } from '../server/captionHelpers.js';
import { getTrack, setTrack } from '../captionTrack.js';

vi.mock('../wasm/ffmpegEngine.js', async (importOriginal) => (await import('./helpers/noWasmEngine.js')).noWasmEngine(importOriginal));

beforeAll(() => {
  setUploadConsentHandler(() => true);
  setCloudCaptions(true);
});

import { toolFunctions } from '../toolFunctions.js';

const junkYou = '1\n00:00:00,000 --> 00:00:02,000\nyou';
const junkDot = '1\n00:00:00,000 --> 00:00:01,000\n.';
const realSpeech = '1\n00:00:00,000 --> 00:00:02,000\nHello everyone, welcome back';

describe('speechless caption rejection', () => {
  it('treats empty, whitespace, junk cues, and zero speech segments as no speech', () => {
    expect(srtHasSpeech('')).toBe(false);
    expect(srtHasSpeech('  \n  ')).toBe(false);
    expect(srtHasSpeech(junkYou)).toBe(false);
    expect(srtHasSpeech(junkDot)).toBe(false);
    expect(srtHasSpeech(realSpeech, { segments: [] })).toBe(false);
    expect(srtHasSpeech(realSpeech)).toBe(true);
  });

  describe('generate_captions', () => {
    let addMessage;
    let setVideoFileData;
    let bytes;

    beforeEach(() => {
      vi.clearAllMocks();
      addMessage = vi.fn();
      setVideoFileData = vi.fn();
      bytes = new Uint8Array([1, 2, 3, 4]);
      global.URL.createObjectURL = vi.fn(() => 'mock-url');
      global.fetch = vi.fn();
    });

    async function runWithSrt(srt) {
      global.fetch.mockResolvedValueOnce({
        ok: true,
        json: async () => ({ srt, vtt: 'WEBVTT\n\n' }),
      });
      return toolFunctions.generate_captions({}, bytes, setVideoFileData, addMessage);
    }

    it('does not attach captions or claim success for a Whisper silence hallucination', async () => {
      const result = await runWithSrt(junkYou);
      expect(result).toMatch(/^Failed to generate captions/);
      expect(result).toContain(NO_SPEECH_CLIP_MESSAGE);
      expect(result).toContain('0 caption lines');
      expect(result).not.toMatch(/Captions generated|Captions added|✓/);
      expect(getTrack(bytes)).toBeNull();
      expect(addMessage).toHaveBeenCalledWith(expect.objectContaining({ text: NO_SPEECH_CLIP_MESSAGE }));
      expect(addMessage.mock.calls.some(call => call[0]?.captions)).toBe(false);
    });

    it('rejects a single tiny junk cue on speechless audio', async () => {
      const result = await runWithSrt(junkDot);
      expect(result).toContain(NO_SPEECH_CLIP_MESSAGE);
      expect(getTrack(bytes)).toBeNull();
    });

    it('rejects empty transcription', async () => {
      const result = await runWithSrt('   ');
      expect(result).toContain('0 caption lines');
      expect(getTrack(bytes)).toBeNull();
    });

    it('still attaches real speech captions', async () => {
      const result = await runWithSrt(realSpeech);
      expect(result).toContain('Captions generated');
      expect(getTrack(bytes).lines.map(l => l.text)).toEqual(['Hello everyone, welcome back']);
    });
  });
});

describe('caption track edits used by the Captions tab', () => {
  it('setTrack stores inspectable cues', () => {
    const bytes = new Uint8Array([9]);
    setTrack(bytes, { lines: [{ start: 0, end: 1.5, text: 'Hi', translation: '' }] });
    expect(getTrack(bytes).lines).toHaveLength(1);
  });
});
