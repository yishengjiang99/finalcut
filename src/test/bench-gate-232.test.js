import { describe, it, expect } from 'vitest';
import {
  benchProcessMedia,
  createBenchEngineState,
  encodeClip,
  gateToolResult,
  outputChanged,
  snapshotOutput,
} from './helpers/finalcapBench.js';

const clip = () => encodeClip({ durationSeconds: 10, tag: 7 });

describe('#232 bench mock output is a function of the requested operation', () => {
  it('a no-op invocation returns the input bytes unchanged', async () => {
    const state = createBenchEngineState();
    const input = clip();
    const zeroed = await benchProcessMedia('apply_effect', { effect: 'brightness', params: { brightness: 0 } }, input, state);
    expect([...zeroed.data]).toEqual([...input]);
    const empty = await benchProcessMedia('adjust_volume', { volume: 1 }, input, state);
    expect([...empty.data]).toEqual([...input]);
    const bare = await benchProcessMedia('flip_video_horizontal', {}, input, state);
    expect([...bare.data]).toEqual([...input]);
  });

  it('an effective invocation changes bytes deterministically; different args change them differently', async () => {
    const state = createBenchEngineState();
    const input = clip();
    const a = await benchProcessMedia('apply_effect', { effect: 'brightness', params: { brightness: 0.2 } }, input, state);
    const b = await benchProcessMedia('apply_effect', { effect: 'brightness', params: { brightness: 0.2 } }, input, state);
    const c = await benchProcessMedia('apply_effect', { effect: 'brightness', params: { brightness: -0.3 } }, input, state);
    expect([...a.data]).not.toEqual([...input]);
    expect([...b.data]).toEqual([...a.data]);
    expect([...c.data]).not.toEqual([...a.data]);
  });

  it('the same call stacks on its own output: output depends on the input bytes too', async () => {
    const state = createBenchEngineState();
    const once = await benchProcessMedia('apply_effect', { effect: 'sepia', params: { amount: 0.5 } }, clip(), state);
    const twice = await benchProcessMedia('apply_effect', { effect: 'sepia', params: { amount: 0.5 } }, once.data, state);
    expect([...twice.data]).not.toEqual([...once.data]);
  });

  it('speed changes the encoded duration from its argument', async () => {
    const state = createBenchEngineState();
    const out = await benchProcessMedia('speed_video', { speed: 2 }, clip(), state);
    expect(out.data[0]).toBe(50); // 10s / 2 = 5.0s, in tenths
  });
});

describe('#232 author-supplied metadata is not change evidence', () => {
  it('outputChanged ignores clipId/effectState-only differences', () => {
    const before = snapshotOutput({
      bytes: clip(), durationSeconds: 10, width: 1280, height: 720, clipId: 'a', effectState: 'none',
    });
    const relabeled = snapshotOutput({
      bytes: clip(), durationSeconds: 10, width: 1280, height: 720, clipId: 'b', effectState: 'sepia(0.5)',
    });
    expect(outputChanged(before, relabeled)).toBe(false);
    expect(gateToolResult({
      message: 'Effect applied successfully.',
      before,
      after: relabeled,
      expectChanged: true,
    }).ok).toBe(false);
  });

  it('outputChanged still fires on measured differences', () => {
    const before = snapshotOutput({ bytes: clip(), durationSeconds: 10, width: 1280, height: 720 });
    const resized = snapshotOutput({
      bytes: encodeClip({ durationSeconds: 10, tag: 8 }), durationSeconds: 10, width: 720, height: 1280,
    });
    expect(outputChanged(before, resized)).toBe(true);
  });
});
