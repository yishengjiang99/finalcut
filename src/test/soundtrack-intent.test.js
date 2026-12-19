// @vitest-environment node
// Deterministic generated-music routing (issue #187 item 3, round 2): the
// intent matcher must fire on unambiguous generated-music requests — and
// only those. YouTube requests and add-an-existing-asset requests are the
// two hijack risks; both must stay with the model.
import { describe, it, expect } from 'vitest';
import {
  isGeneratedMusicRequest,
  soundtrackArguments,
  soundtrackPreroute,
  deviceRefusedSoundtrack,
} from '../server/soundtrackIntent.js';

const video = { type: 'video', duration: 11.4 };
const turn = (text, media = video) => soundtrackPreroute({
  text,
  media,
  conversation: [{ role: 'user', content: text }],
});

describe('isGeneratedMusicRequest positives', () => {
  it.each([
    'Use gbk composer',
    'Use gbk composer to general original sound track',
    'Add a music soundtrack to this video. Generate an original track that fits it, about 11 seconds long, and add it as the music track.',
    'Remove original audio, compose new epic sound clip with orchestral instruments to fit the track',
    'add music',
    'Add a soundtrack',
    'Add background music please',
    'can you generate a music track for this?',
    'compose an original score for this clip',
    'make me a jazzy soundtrack',
  ])('fires: %s', (text) => {
    expect(isGeneratedMusicRequest(text)).toBe(true);
  });
});

describe('isGeneratedMusicRequest negatives', () => {
  it.each([
    'Use this YouTube link as the soundtrack: https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    'youtube soundtrack please',
    'add the audio file I recorded yesterday',
    'Add song.mp3 to the video',
    'attach the attached audio',
    'add my recording as the soundtrack',
    'add the soundtrack from the movie',
    'add a song from my library',
    'who is the composer of this song?',
    'what is the gbk composer?',
    'trim the first 2 seconds',
    'make it louder',
    'add a title that says Music',
    'remove the music',
    '',
    '   ',
  ])('passes through: %s', (text) => {
    expect(isGeneratedMusicRequest(text)).toBe(false);
  });
});

describe('soundtrackArguments', () => {
  it('prefers an explicit duration in the text over the media length', () => {
    const args = soundtrackArguments('generate an original track, about 20 seconds long', { type: 'video', duration: 11.4 });
    expect(args.duration_seconds).toBe(20);
  });

  it('falls back to the media duration, clamped to the tool limits', () => {
    expect(soundtrackArguments('add music', { type: 'video', duration: 11.4 }).duration_seconds).toBe(11);
    expect(soundtrackArguments('add music', { type: 'video', duration: 9999 }).duration_seconds).toBe(300);
    expect(soundtrackArguments('add music', { type: 'video', duration: 2 }).duration_seconds).toBe(5);
    expect(soundtrackArguments('add music', null).duration_seconds).toBe(30);
  });

  it('maps orchestral wording to classical + epic mood + orchestra, and mutes on request', () => {
    const args = soundtrackArguments('Remove original audio, compose new epic sound clip with orchestral instruments to fit the track', video);
    expect(args.style).toBe('classical');
    expect(args.mood).toBe('epic');
    expect(args.instrumentation).toContain('orchestra');
    expect(args.original_volume).toBe(0);
  });

  it('keeps the original audio by default (no original_volume key)', () => {
    const args = soundtrackArguments('add music', video);
    expect('original_volume' in args).toBe(false);
    expect(args.prompt).toBe('add music');
  });
});

describe('soundtrackPreroute gates', () => {
  it('fires at a turn-opening user message on a video', () => {
    expect(turn('Use gbk composer')).toMatchObject({ duration_seconds: 11 });
  });

  it('does not fire for photos or missing media', () => {
    expect(turn('Use gbk composer', { type: 'image' })).toBeNull();
    expect(turn('Use gbk composer', null)).toBeNull();
  });

  it('does not fire on a continuation request (last message is a tool result)', () => {
    const conversation = [
      { role: 'user', content: 'Use gbk composer' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'run_filter_graph', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: '{"ok":true}' },
    ];
    expect(soundtrackPreroute({ text: 'Use gbk composer', media: video, conversation })).toBeNull();
  });

  it('is disarmed once the device answered add_soundtrack with unknown/unsupported', () => {
    const conversation = [
      { role: 'user', content: 'add music' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c9', type: 'function', function: { name: 'add_soundtrack', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c9', content: '{"ok":false,"code":"unsupported_on_device","error":"This edit (add_soundtrack) is not available on the phone yet"}' },
      { role: 'user', content: 'Use gbk composer' },
    ];
    expect(deviceRefusedSoundtrack(conversation)).toBe(true);
    expect(soundtrackPreroute({ text: 'Use gbk composer', media: video, conversation })).toBeNull();
  });

  it('stays armed after a successful add_soundtrack result', () => {
    const conversation = [
      { role: 'user', content: 'add music' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c9', type: 'function', function: { name: 'add_soundtrack', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c9', content: '{"ok":true,"executedOn":"device"}' },
      { role: 'user', content: 'Use gbk composer' },
    ];
    expect(deviceRefusedSoundtrack(conversation)).toBe(false);
    expect(soundtrackPreroute({ text: 'Use gbk composer', media: video, conversation })).not.toBeNull();
  });
});
