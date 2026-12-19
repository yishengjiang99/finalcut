// @vitest-environment node
// Bare-mute matcher for the silent-soundtrack mitigation (issue #187): it
// must fire only when the whole message is a bare mute of the video's own
// recorded audio. Named tracks, explicit levels, relative level changes,
// clip-specific mutes, unmutes, and questions must all stay with the model.
import { describe, it, expect } from 'vitest';
import { isBareMuteAudioRequest } from '../server/muteIntent.js';

describe('isBareMuteAudioRequest positives', () => {
  it.each([
    'Mute audio',
    'mute the audio',
    'Mute audio.',
    'mute',
    'mute it',
    'please mute the sound',
    'can you mute the audio?',
    'mute this video',
    'mute the original audio',
    'remove original audio',
    'Remove the original audio',
    'remove the audio',
    'silence the audio',
    'turn off the audio',
  ])('fires: %s', (text) => {
    expect(isBareMuteAudioRequest(text)).toBe(true);
  });
});

describe('isBareMuteAudioRequest negatives', () => {
  it.each([
    // Explicit volume / level requests — the volume tools' job.
    'set the soundtrack volume to 0.5',
    'set the volume to 50%',
    'turn everything down',
    'turn down the volume',
    'make it louder',
    'make the audio quieter',
    // Named tracks — mute_audio_track / track volume territory.
    'mute the soundtrack',
    'mute the music track',
    'mute the narration track',
    'mute the background music',
    // Clip-specific — timeline instructions already target the clip.
    'mute the audio in clip 2',
    'mute the first clip',
    // Not a bare mute at all.
    'unmute the audio',
    'is the audio muted?',
    'why is the audio muted?',
    'Remove original audio, compose new epic sound clip with orchestral instruments to fit the track',
    'add a music soundtrack to this video',
    'trim the first 2 seconds',
    '',
    '   ',
  ])('passes through: %s', (text) => {
    expect(isBareMuteAudioRequest(text)).toBe(false);
  });
});
