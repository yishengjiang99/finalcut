import { describe, expect, it } from 'vitest';
import { EFFECT_PARAMS_PROMPT, resolveApplyEffect, resolveClearEffect } from '../effects/effectModel.js';
import { argumentRetryMessage, unrecoveredArgumentError } from '../server/clientExecution.js';

function turn(...results) {
  const messages = [{ role: 'user', content: 'make it sepia' }];
  results.forEach(([name, result], i) => {
    messages.push({ role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name, arguments: '{}' } }] });
    messages.push({ role: 'tool', tool_call_id: `c${i}`, content: JSON.stringify(result) });
  });
  return messages;
}

describe('effect argument errors tell the model what is valid', () => {
  it('lists the accepted params for an unknown param', () => {
    expect(() => resolveApplyEffect({ target: { project: true }, effect: 'volume', params: { gain: 6 } }))
      .toThrow(/unknown params: gain\. volume takes: volume \(required/);
  });

  it('points a look name at the effect that owns it', () => {
    expect(() => resolveApplyEffect({ target: { project: true }, effect: 'sepia' }))
      .toThrow(/"sepia" is a value of color_filter\.filter, so use effect "color_filter" with params \{ "filter": "sepia" \}/);
    expect(() => resolveClearEffect({ target: { project: true }, effect: 'sepia' }))
      .toThrow(/clear it with effect "color_filter"/);
  });

  it('puts every param name in the system prompt', () => {
    expect(EFFECT_PARAMS_PROMPT).toContain('volume(volume*)');
    expect(EFFECT_PARAMS_PROMPT).toContain('color_filter(filter*=red|');
    expect(EFFECT_PARAMS_PROMPT).toContain('saturation(saturation*)');
  });
});

describe('unrecoveredArgumentError', () => {
  it('reports an argument error with no successful edit after it, ignoring reads', () => {
    const failed = unrecoveredArgumentError(turn(
      ['apply_effect', { ok: false, error: 'invalid_arguments', message: 'Failed: unknown params: preset' }],
      ['list_effects', { ok: true, message: '{}' }],
    ));
    expect(failed).toEqual({ name: 'apply_effect', message: 'Failed: unknown params: preset' });
    expect(argumentRetryMessage(failed)).toContain('do not tell the user it is done');
  });

  it('clears once a later edit succeeds', () => {
    expect(unrecoveredArgumentError(turn(
      ['apply_effect', { ok: false, error: 'invalid_arguments', message: 'x' }],
      ['apply_effect', { ok: true, message: 'Applied.' }],
    ))).toBeNull();
  });

  it('ignores failures the model cannot fix by changing arguments', () => {
    expect(unrecoveredArgumentError(turn(
      ['youtube_soundtrack', { ok: false, error: 'youtube_video_unavailable', message: 'Video unavailable' }],
    ))).toBeNull();
  });
});
