// @vitest-environment node
// trimConversationHistory bounds what one xAI request carries to the most
// recent turns, cutting only on turn boundaries so a tool result is never
// separated from the assistant tool call it answers. The full history is
// untouched everywhere else (client state, response payload, conv id).
import { describe, it, expect, vi } from 'vitest';

vi.mock('../server/config.js', () => ({
  XAI_API_TOKEN: 'test-token',
  APP_BASE_URL: null, ALLOW_UNAUTH_SAMPLE_MODE: true, SAMPLE_TOKEN_TTL_MS: 600000, IOS_FREE_DAILY_INFERENCE_LIMIT: 3,
}));
vi.mock('../db.js', () => ({ enqueueChatInteraction: vi.fn(), findUserByApiToken: vi.fn(), consumeDailyInference: vi.fn() }));
vi.mock('../toolFunctions.js', () => ({
  toolFunctions: {},
  getCurrentFileMimeType: () => 'video/mp4',
  resetLastExecution: () => {},
  getLastExecution: () => ({ executedOn: 'browser' }),
  setToolStatusListener: () => {},
}));
vi.mock('../wasm/ffmpegEngine.js', () => ({
  probeMedia: async () => ({ format: { duration: 10 }, streams: [] }),
  summarizeProbe: () => ({ duration: 10 }),
  subscribeEngine: () => () => {},
}));
vi.mock('../telemetry.js', () => ({ track: () => {}, trackOnce: () => {}, msBucket: () => '0' }));

import { trimConversationHistory, HISTORY_TURNS_TO_KEEP } from '../server/chat.js';

const user = (text) => ({ role: 'user', content: text });
const assistant = (text) => ({ role: 'assistant', content: text });
const toolCall = (id) => ({ role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name: 'trim_video', arguments: '{}' } }] });
const toolResult = (id) => ({ role: 'tool', tool_call_id: id, content: '{"ok":true}' });

// n simple exchanges: user, assistant, user, assistant, …
function exchanges(n) {
  const out = [];
  for (let i = 1; i <= n; i += 1) out.push(user(`turn ${i}`), assistant(`answer ${i}`));
  return out;
}

describe('trimConversationHistory', () => {
  it('keeps six turns by default', () => {
    expect(HISTORY_TURNS_TO_KEEP).toBe(6);
  });

  it('returns short histories unchanged', () => {
    const short = exchanges(3);
    expect(trimConversationHistory(short)).toBe(short);
    const exact = exchanges(6);
    expect(trimConversationHistory(exact)).toBe(exact);
  });

  it('keeps only the most recent turns of a long history', () => {
    const trimmed = trimConversationHistory(exchanges(9));
    expect(trimmed).toHaveLength(12);
    expect(trimmed[0]).toEqual(user('turn 4'));
    expect(trimmed.at(-1)).toEqual(assistant('answer 9'));
  });

  it('never separates a tool result from the call it answers', () => {
    // Turns 1..7 are plain; turn 8 (the oldest kept when trimming to 6 of 13)
    // is a tool turn. A naive message-count cut could land between the
    // assistant tool call and its tool result; the turn cut must not.
    const history = [...exchanges(7), user('edit it'), toolCall('c1'), toolResult('c1'), assistant('done'), ...exchanges(5)];
    const trimmed = trimConversationHistory(history);
    expect(trimmed[0]).toEqual(user('edit it'));
    const callIndex = trimmed.findIndex(m => m.tool_calls?.[0]?.id === 'c1');
    const resultIndex = trimmed.findIndex(m => m.role === 'tool' && m.tool_call_id === 'c1');
    expect(callIndex).toBeGreaterThanOrEqual(0);
    expect(resultIndex).toBe(callIndex + 1);
    // Every kept tool result has its call in the kept window.
    for (const m of trimmed.filter(m => m.role === 'tool')) {
      expect(trimmed.some(k => k.tool_calls?.some(c => c.id === m.tool_call_id))).toBe(true);
    }
  });

  it('respects an explicit keepTurns', () => {
    const trimmed = trimConversationHistory(exchanges(5), 2);
    expect(trimmed).toHaveLength(4);
    expect(trimmed[0]).toEqual(user('turn 4'));
  });

  it('handles empty and non-array input', () => {
    expect(trimConversationHistory([])).toEqual([]);
    expect(trimConversationHistory(undefined)).toEqual([]);
    expect(trimConversationHistory(null)).toEqual([]);
  });
});
