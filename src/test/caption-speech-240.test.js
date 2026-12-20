import { describe, it, expect } from 'vitest';
import { srtHasSpeech, wavPeakAmplitude, SPEECH_AUDIO_PEAK } from '../server/captionHelpers.js';

function makeWav({ peak = 0.5, seconds = 0.25, sampleRate = 16000 } = {}) {
  const frames = Math.floor(sampleRate * seconds);
  const dataSize = frames * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  const amp = Math.round(peak * 32767);
  for (let i = 0; i < frames; i++) buf.writeInt16LE(i % 2 ? amp : -amp, 44 + i * 2);
  return buf;
}

const srt = (text, start = '00:00:00,000', end = '00:00:02,000') => `1\n${start} --> ${end}\n${text}`;
const repeatSrt = (text, n) => Array.from({ length: n }, (_, i) => (
  `${i + 1}\n00:00:0${i},000 --> 00:00:0${i + 1},000\n${text}`
)).join('\n\n');

describe('#240 wavPeakAmplitude', () => {
  it('measures the peak of a PCM16 WAV and returns null for non-WAV bytes', () => {
    expect(wavPeakAmplitude(makeWav({ peak: 0.5 }))).toBeCloseTo(0.5, 2);
    expect(wavPeakAmplitude(makeWav({ peak: 0 }))).toBe(0);
    expect(wavPeakAmplitude(new Uint8Array([1, 2, 3, 4]))).toBeNull();
    expect(wavPeakAmplitude(null)).toBeNull();
  });
});

describe('#240 srtHasSpeech with audio evidence', () => {
  it('accepts genuine filler-only speech over real sound', () => {
    expect(srtHasSpeech(srt('Thank you.'), { audioPeak: 0.5 })).toBe(true);
    expect(srtHasSpeech(srt('Bye.'), { audioPeak: SPEECH_AUDIO_PEAK })).toBe(true);
    expect(srtHasSpeech(srt('Thanks for watching.'), { audioPeak: 0.9 })).toBe(true);
  });

  it('still rejects hallucination phrases over silence or near-silence', () => {
    expect(srtHasSpeech(srt('Thank you.'), { audioPeak: 0 })).toBe(false);
    expect(srtHasSpeech(srt('you'), { audioPeak: 0.001 })).toBe(false);
  });

  it('keeps the conservative default when no audio evidence is supplied', () => {
    expect(srtHasSpeech(srt('Thank you.'))).toBe(false);
    expect(srtHasSpeech(srt('you'))).toBe(false);
    expect(srtHasSpeech(srt('Hello everyone, welcome back'))).toBe(true);
  });

  it('rejects an implausibly repeated hallucination phrase even over loud audio', () => {
    expect(srtHasSpeech(repeatSrt('Thank you.', 3), { audioPeak: 0.9 })).toBe(false);
    expect(srtHasSpeech(repeatSrt('you', 4), { audioPeak: 0.9 })).toBe(false);
  });

  it('never treats punctuation/symbol-only cues as speech, however loud', () => {
    expect(srtHasSpeech(srt('.'), { audioPeak: 0.9 })).toBe(false);
    expect(srtHasSpeech(srt('♪'), { audioPeak: 0.9 })).toBe(false);
  });

  it('zero detector segments still mean no speech, whatever the text', () => {
    expect(srtHasSpeech(srt('Hello everyone'), { segments: [], audioPeak: 0.9 })).toBe(false);
  });

  it('end-to-end: peak measured from the actual WAV drives the decision', () => {
    const loud = wavPeakAmplitude(makeWav({ peak: 0.6 }));
    const silent = wavPeakAmplitude(makeWav({ peak: 0 }));
    expect(srtHasSpeech(srt('Thank you.'), { audioPeak: loud })).toBe(true);
    expect(srtHasSpeech(srt('Thank you.'), { audioPeak: silent })).toBe(false);
  });
});
