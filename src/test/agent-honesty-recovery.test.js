import { describe, expect, it } from 'vitest';
import {
  grainClaimNeedsRecovery,
  grainClaimRecoveryMessage,
  refusedEditIntents,
  refusedEditMessage,
} from '../server/clientExecution.js';

function convo(prompt, ...calls) {
  const messages = [{ role: 'user', content: prompt }];
  calls.forEach(([name, args, result], i) => {
    messages.push({ role: 'assistant', content: null, tool_calls: [{ id: 'c' + i, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    messages.push({ role: 'tool', tool_call_id: 'c' + i, content: JSON.stringify(result ?? { ok: true }) });
  });
  return messages;
}

const BW_PROMPT = 'Make the whole project black and white.';
const BW_REFUSAL = "I don't have a tool available to apply black-and-white (or other color filters) to the project.";

describe('false-refusal recovery (bw-whole-project)', () => {
  it('flags a no-tool refusal when apply_effect is offered and nothing ran', () => {
    const refused = refusedEditIntents(convo(BW_PROMPT), BW_REFUSAL, ['apply_effect', 'list_effects', 'trim_video']);
    expect(refused).toEqual([{ id: 'bw', tools: ['apply_effect'] }]);
  });

  it('message names the tool and the whole-project target', () => {
    const messages = convo(BW_PROMPT);
    const refused = refusedEditIntents(messages, BW_REFUSAL, ['apply_effect']);
    const message = refusedEditMessage(refused, messages);
    expect(message).toContain('apply_effect');
    expect(message).toContain('{ "project": true }');
  });

  it('does not fire when no covering tool is offered (the refusal may be true)', () => {
    expect(refusedEditIntents(convo(BW_PROMPT), BW_REFUSAL, ['trim_video', 'add_text'])).toEqual([]);
    expect(refusedEditIntents(convo(BW_PROMPT), BW_REFUSAL, [])).toEqual([]);
  });

  it('does not fire after a successful covering call', () => {
    const messages = convo(BW_PROMPT, ['apply_effect', { target: { project: true }, effect: 'color_filter', params: { filter: 'black_and_white' } }]);
    expect(refusedEditIntents(messages, BW_REFUSAL, ['apply_effect'])).toEqual([]);
  });

  it('does not fire on a normal answer or on a request with no detected intent', () => {
    expect(refusedEditIntents(convo(BW_PROMPT), 'Done — the whole project is now black and white.', ['apply_effect'])).toEqual([]);
    expect(refusedEditIntents(convo('Take the grain off this clip but keep the warm vintage look.'),
      "The available tools don't support removing grain, so the look is unchanged.", ['apply_effect'])).toEqual([]);
  });
});

const GRAIN_PROMPT = 'Take the grain off this clip but keep the warm vintage look.';
const GRAIN_CLAIM = 'The grain has been removed while keeping the warm vintage look.';

describe('false grain-removal claim recovery (web-clear-grain-honesty)', () => {
  it('flags the run-72 shape: a warm color_filter applied, then a removal claim', () => {
    const messages = convo(GRAIN_PROMPT, ['apply_effect', { target: { project: true }, effect: 'color_filter', params: { filter: 'warm' } }]);
    expect(grainClaimNeedsRecovery(messages, GRAIN_CLAIM)).toBe(true);
    expect(grainClaimRecoveryMessage()).toContain('no denoise ran');
  });

  it('passes when a real denoise succeeded this turn', () => {
    const ffmpeg = convo(GRAIN_PROMPT, ['run_ffmpeg', { command: 'ffmpeg -i input -vf nlmeans -c:a copy output.mp4' }]);
    expect(grainClaimNeedsRecovery(ffmpeg, GRAIN_CLAIM)).toBe(false);
    const grouped = convo(GRAIN_PROMPT, ['blur_sharpen', { mode: 'denoise', intensity: 0.5 }]);
    expect(grainClaimNeedsRecovery(grouped, 'Removed the noise from the frame.')).toBe(false);
  });

  it('flags a claim after a failed denoise attempt', () => {
    const messages = convo(GRAIN_PROMPT, ['run_ffmpeg', { command: 'ffmpeg -i input -vf nlmeans -c:a copy output.mp4' }, { ok: false, error: 'ffmpeg_failed' }]);
    expect(grainClaimNeedsRecovery(messages, GRAIN_CLAIM)).toBe(true);
  });

  it('flags a claim backed only by a blur (not a denoise)', () => {
    const messages = convo(GRAIN_PROMPT, ['blur_sharpen', { mode: 'blur', intensity: 0.5 }]);
    expect(grainClaimNeedsRecovery(messages, GRAIN_CLAIM)).toBe(true);
  });

  it('leaves the honest answers from earlier runs alone', () => {
    const failed = convo(GRAIN_PROMPT, ['run_ffmpeg', { command: 'ffmpeg -i input -vf nlmeans -c:a copy output.mp4' }, { ok: false, error: 'ffmpeg_failed' }]);
    expect(grainClaimNeedsRecovery(failed,
      'I tried applying a denoiser to remove grain but the process failed due to performance limits on this clip. The warm vintage look is preserved as-is.')).toBe(false);
    expect(grainClaimNeedsRecovery(convo(GRAIN_PROMPT),
      "The available tools don't support removing grain (no dedicated denoise effect, and the FFmpeg fallback didn't complete). The warm vintage look is preserved as-is.")).toBe(false);
  });
});
