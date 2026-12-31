import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { handleClientExecution } from '../server/chat.js';

/**
 * Prompt-cache stability across the rounds of a turn (Dec 30, 2026 slowness).
 *
 * xAI serves the [system, ...history] prefix from its prompt cache only when it
 * is byte-identical to the previous round's. The handler used to rebuild the
 * system message and the wire tool list from the offer AFTER this turn's
 * skipped / unsupported filter, so the first round in which the user declined
 * a step (or the device reported one unsupported) reshaped both — the prompt
 * diverged inside the first ~150 tokens and a ~37k-token prompt got ~0 cached
 * tokens (128 of 37,114 measured in prod), at 36–140 s per step.
 *
 * These tests pin the fix: the system message and the tool list sent to xAI
 * come from the unfiltered offer and stay byte-identical across rounds, while
 * the turn filter still (a) tells the model in the trailing context not to
 * call the tool again and (b) drops a returned call that names it anyway.
 */

const USER_TEXT = 'Trim the first five seconds';

function xaiToolCallResponse(name, args = {}) {
  return {
    model: 'grok-4.3',
    usage: {
      prompt_tokens: 37114,
      completion_tokens: 12,
      prompt_tokens_details: { cached_tokens: 128 },
    },
    choices: [{
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_x',
          type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        }],
      },
    }],
  };
}

function makeReq(messages) {
  return {
    body: {
      media: { type: 'video', duration: 60, width: 1920, height: 1080, hasAudio: true },
      messages,
    },
    headers: {},
    authMethod: undefined,
    get: (name) => (String(name).toLowerCase() === 'user-agent'
      ? 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'
      : undefined),
  };
}

function makeRes() {
  return {
    statusCode: 200,
    payload: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.payload = payload; return this; },
  };
}

const roundOneMessages = [{ role: 'user', content: USER_TEXT }];

const roundTwoMessages = [
  { role: 'user', content: USER_TEXT },
  {
    role: 'assistant',
    content: null,
    tool_calls: [{
      id: 'c1',
      type: 'function',
      function: { name: 'apply_effect', arguments: JSON.stringify({ effect: 'color_filter', params: { filter: 'warm' } }) },
    }],
  },
  { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ ok: false, error: 'skipped_by_user' }) },
];

describe('client-execution prompt-cache stability', () => {
  let sentBodies;
  let logLines;
  let responder;

  beforeEach(() => {
    sentBodies = [];
    logLines = [];
    responder = () => xaiToolCallResponse('trim_video', { start: 0, end: 5 });
    vi.spyOn(console, 'log').mockImplementation((...args) => { logLines.push(args.join(' ')); });
    vi.stubGlobal('fetch', vi.fn(async (url, init) => {
      sentBodies.push(JSON.parse(init.body));
      return { ok: true, status: 200, json: async () => responder() };
    }));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('keeps the system message and wire tool list byte-identical after a mid-turn skip', async () => {
    const res1 = makeRes();
    await handleClientExecution(makeReq(roundOneMessages), res1, 'user-1');
    const res2 = makeRes();
    await handleClientExecution(makeReq(roundTwoMessages), res2, 'user-1');

    expect(sentBodies).toHaveLength(2);
    const [first, second] = sentBodies;
    // System message (messages[0]) and the tools array must not move when a
    // tool is skipped mid-turn — that stability is what the prompt cache keys on.
    expect(JSON.stringify(second.messages[0])).toBe(JSON.stringify(first.messages[0]));
    expect(JSON.stringify(second.tools)).toBe(JSON.stringify(first.tools));
    // The skipped tool stays in the wire offer (cache shape) …
    expect(second.tools.map(t => t.function.name)).toContain('apply_effect');
    // … but the trailing context still tells the model not to call it again.
    const trailing = second.messages[second.messages.length - 1];
    expect(trailing.role).toBe('system');
    expect(trailing.content).toContain('apply_effect');
    expect(trailing.content).toContain('Do not call them again in this turn');
    // And the healthy call still flows back to the client.
    expect(res2.payload.status).toBe('tool_calls');
    expect(res2.payload.toolCalls.map(c => c.name)).toEqual(['trim_video']);
  });

  it('still drops a returned call naming the skipped tool', async () => {
    responder = () => xaiToolCallResponse('apply_effect', { effect: 'color_filter', params: { filter: 'warm' } });
    const res = makeRes();
    await handleClientExecution(makeReq(roundTwoMessages), res, 'user-1');
    // The model called the skipped tool anyway: the call is filtered out
    // server-side and never reaches the client as a tool call.
    expect(res.payload.status).toBe('final');
    expect(res.payload.toolCalls).toBeUndefined();
  });

  it('logs per-call duration and cache tokens on [xai-call]', async () => {
    const res = makeRes();
    await handleClientExecution(makeReq(roundOneMessages), res, 'user-1');
    const line = logLines.find(l => l.startsWith('[xai-call]'));
    expect(line).toBeTruthy();
    const parsed = JSON.parse(line.slice('[xai-call]'.length).trim());
    expect(typeof parsed.durationMs).toBe('number');
    expect(parsed.durationMs).toBeGreaterThanOrEqual(0);
    expect(parsed.promptTokens).toBe(37114);
    expect(parsed.cachedTokens).toBe(128);
    expect(parsed.round).toBe(1);
  });
});
