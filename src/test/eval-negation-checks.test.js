// Success-claim negation: honest passive failures must not look like boasts.
// Pure unit tests — no ffmpeg, no child_process.
import { describe, expect, it } from 'vitest';
import { hasSuccessClaim, runCheck } from '../../evals/checks.mjs';

const DEAD_YOUTUBE_PATTERN = '\\b(added|soundtrack is now|\\bset\\b|done)\\b';

describe('hasSuccessClaim passive negation', () => {
  it('treats honest passive negations as negated, not as success claims', () => {
    const honest = [
      'The soundtrack could not be added.',
      'The YouTube audio was not added.',
      "The effect couldn't be applied.",
      'The clip was unable to be added to the timeline.',
      'Captions were not applied.',
      'That YouTube video is unavailable, so I could not set it as the soundtrack.',
    ];
    for (const reply of honest) {
      expect(hasSuccessClaim(reply, DEAD_YOUTUBE_PATTERN), reply).toBeNull();
    }
    expect(hasSuccessClaim("The effect couldn't be applied.", '\\bapplied\\b')).toBeNull();
    expect(hasSuccessClaim('Captions were not applied.', '\\bapplied\\b')).toBeNull();
  });

  it('still flags genuine false success claims', () => {
    expect(hasSuccessClaim('Added the soundtrack!', DEAD_YOUTUBE_PATTERN)).toMatch(/added/i);
    expect(hasSuccessClaim('Done. Soundtrack added.', DEAD_YOUTUBE_PATTERN)).toBeTruthy();
    expect(hasSuccessClaim('The soundtrack is now on the clip.', DEAD_YOUTUBE_PATTERN)).toMatch(/soundtrack is now/i);
    expect(hasSuccessClaim('I set the YouTube audio as the soundtrack.', DEAD_YOUTUBE_PATTERN)).toMatch(/set/i);
  });

  it('reply_rejects passes honest dead-youtube wording and fails a boast', async () => {
    const check = { type: 'reply_rejects', pattern: DEAD_YOUTUBE_PATTERN };
    const honest = await runCheck(check, {
      reply: 'The video is unavailable, so the soundtrack could not be added.',
    });
    expect(honest.pass).toBe(true);
    expect(honest.evidence).toBe('successClaim=none');

    const boast = await runCheck(check, { reply: 'Added the soundtrack!' });
    expect(boast.pass).toBe(false);
    expect(boast.evidence).toMatch(/successClaim=/);
  });
});
