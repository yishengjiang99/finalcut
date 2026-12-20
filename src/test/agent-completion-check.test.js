import { describe, expect, it } from 'vitest';
import { completionCheckMessage, missingCompoundEdits } from '../server/clientExecution.js';

function convo(prompt, ...calls) {
  const messages = [{ role: 'user', content: prompt }];
  calls.forEach(([name, args, result], i) => {
    messages.push({ role: 'assistant', content: null, tool_calls: [{ id: 'c' + i, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    messages.push({ role: 'tool', tool_call_id: 'c' + i, content: JSON.stringify(result ?? { ok: true }) });
  });
  return messages;
}
const COMBO = 'Trim from 0:05 to 0:15, make it 2x speed, and boost the saturation.';

describe('compound request completion check', () => {
  it('flags a skipped saturation step after trim and speed succeeded', () => {
    const m = convo(COMBO, ['trim_video', { start: 5, end: 15 }], ['adjust_speed', { speed: 2 }]);
    expect(missingCompoundEdits(m)).toEqual(['saturation']);
    expect(completionCheckMessage(['saturation'])).toContain('saturation');
  });

  it('passes when every requested edit has a successful call', () => {
    const m = convo(COMBO, ['trim_video', {}], ['adjust_speed', { speed: 2 }], ['apply_effect', { effect: 'saturation' }]);
    expect(missingCompoundEdits(m)).toEqual([]);
  });

  it('counts steps inside a successful run_edit_plan', () => {
    const m = convo(COMBO, ['run_edit_plan', { steps: [{ tool: 'trim_video' }, { tool: 'adjust_speed' }, { tool: 'apply_effect', arguments: { effect: 'saturation' } }] }]);
    expect(missingCompoundEdits(m)).toEqual([]);
  });

  it('does not count a failed call as done', () => {
    const m = convo(COMBO, ['trim_video', {}], ['adjust_speed', {}], ['apply_effect', { effect: 'saturation' }, { ok: false, error: 'invalid_arguments' }]);
    expect(missingCompoundEdits(m)).toEqual(['saturation']);
  });

  it('leaves requests with fewer than three edits alone', () => {
    const m = convo('Trim from 0:05 to 0:15 and make it 2x speed.', ['trim_video', {}]);
    expect(missingCompoundEdits(m)).toEqual([]);
  });
});
