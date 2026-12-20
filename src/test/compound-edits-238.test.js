import { describe, expect, it } from 'vitest';
import { missingCompoundEdits } from '../server/clientExecution.js';
import { buildSystemMessage } from '../server/chat.js';

function convo(prompt, ...calls) {
  const messages = [{ role: 'user', content: prompt }];
  calls.forEach(([name, args, result], i) => {
    messages.push({ role: 'assistant', content: null, tool_calls: [{ id: 'c' + i, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    messages.push({ role: 'tool', tool_call_id: 'c' + i, content: JSON.stringify(result ?? { ok: true }) });
  });
  return messages;
}

describe('#238 item 2: mute intent no longer fires on cut-the-silent-part phrasing', () => {
  it('"cut the silent part" is a cut request, not a mute request', () => {
    const m = convo(
      'Speed it up 2x, boost the saturation, and cut the silent part',
      ['adjust_speed', { speed: 2 }],
      ['apply_effect', { effect: 'saturation', params: { saturation: 1.5 } }],
      ['remove_range', { start: 8, end: 10 }],
    );
    expect(missingCompoundEdits(m)).toEqual([]);
  });

  it('"silence the last 3 seconds" is still a mute request', () => {
    const m = convo(
      'Make it 2x speed, boost the saturation, and silence the last 3 seconds',
      ['adjust_speed', { speed: 2 }],
      ['apply_effect', { effect: 'saturation', params: { saturation: 1.5 } }],
    );
    expect(missingCompoundEdits(m)).toEqual(['mute']);
  });

  it('"mute the audio" is still a mute request', () => {
    const m = convo(
      'Trim from 0:05 to 0:15, make it 2x speed, and mute the audio',
      ['trim_video', { start: 5, end: 15 }],
      ['adjust_speed', { speed: 2 }],
    );
    expect(missingCompoundEdits(m)).toEqual(['mute']);
  });
});

describe('#238 item 2: raw filter-graph calls cover only what their filters do', () => {
  const COMBO = 'Trim from 0:05 to 0:15, make it 2x speed, and boost the saturation.';

  it('a brightness-only filter graph does not cover saturation', () => {
    const m = convo(COMBO,
      ['trim_video', { start: 5, end: 15 }],
      ['adjust_speed', { speed: 2 }],
      ['run_filter_graph', { mode: 'run', video_filters: 'eq=brightness=0.1' }]);
    expect(missingCompoundEdits(m)).toEqual(['saturation']);
  });

  it('a saturation filter graph covers saturation', () => {
    const m = convo(COMBO,
      ['trim_video', { start: 5, end: 15 }],
      ['adjust_speed', { speed: 2 }],
      ['run_filter_graph', { mode: 'run', video_filters: 'hue=s=2' }]);
    expect(missingCompoundEdits(m)).toEqual([]);
  });

  it('a non-zero volume filter does not cover mute; volume=0 does', () => {
    const prompt = 'Make it 2x speed, boost the saturation, and mute the audio';
    const notMuted = convo(prompt,
      ['adjust_speed', { speed: 2 }],
      ['apply_effect', { effect: 'saturation', params: { saturation: 1.5 } }],
      ['run_filter_graph', { mode: 'run', audio_filters: 'volume=0.5' }]);
    expect(missingCompoundEdits(notMuted)).toEqual(['mute']);
    const muted = convo(prompt,
      ['adjust_speed', { speed: 2 }],
      ['apply_effect', { effect: 'saturation', params: { saturation: 1.5 } }],
      ['run_filter_graph', { mode: 'run', audio_filters: 'volume=0' }]);
    expect(missingCompoundEdits(muted)).toEqual([]);
  });
});

describe('#238 item 3: trim+speed ordering guidance', () => {
  it('the system prompt orders explicit source-timeline trims before speed changes', () => {
    const { content } = buildSystemMessage({ mediaType: 'video' });
    expect(content).toContain('Explicit trim or cut timestamps are always in the ORIGINAL clip timeline');
    expect(content).toContain('trim FIRST at exactly those timestamps');
    expect(content).toContain('never speed up first and trim at the unscaled timestamps');
  });
});
