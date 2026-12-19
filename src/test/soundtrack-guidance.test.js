// @vitest-environment node
// add_soundtrack routing guidance: the client-execution system prompt must
// name add_soundtrack as the GBK composer whenever the tool is offered, so
// music requests route to it instead of detouring into FFmpeg discovery
// (live failure 2026-12-18, iOS build 66: six music prompts, zero calls).
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

vi.mock('../server/config.js', () => ({
  XAI_API_TOKEN: 'test-token',
  PORT: 3001,
  TMP_DIR: '/tmp',
  IS_PRODUCTION: false,
  OPENAI_API_KEY: 'test-openai',
  SESSION_SECRET: 'test-secret',
  APP_BASE_URL: null,
  ALLOW_UNAUTH_SAMPLE_MODE: true,
  SAMPLE_TOKEN_TTL_MS: 600000,
  IOS_FREE_DAILY_INFERENCE_LIMIT: 3,
}));

const db = vi.hoisted(() => ({
  enqueueChatInteraction: vi.fn(),
  findUserByApiToken: vi.fn(),
  consumeDailyInference: vi.fn(),
}));
vi.mock('../db.js', () => db);

import express from 'express';
import { chatRouter } from '../server/chat.js';
import { issueSampleAccessToken } from '../server/middleware.js';
import { ADD_SOUNDTRACK_TOOL_NAME, SOUNDTRACK_GUIDANCE } from '../server/soundtrackTool.js';
import { ADD_SOUNDTRACK_MIN_BUILD } from '../server/iosToolAllowlist.js';

const ios = (build) => `FinalCap-iOS/${build}`;
const names = (list) => (list || []).map(t => t.function.name);

describe('chat tells the model generated music is add_soundtrack (the GBK composer)', () => {
  let server;
  let base;
  let token;
  const xaiCalls = [];
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    globalThis.fetch = vi.fn(async (url, init) => {
      if (String(url).startsWith('https://api.x.ai/')) {
        xaiCalls.push(JSON.parse(init.body));
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: 'Done.' }, finish_reason: 'stop' }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return realFetch(url, init);
    });
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use(chatRouter);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
    token = issueSampleAccessToken();
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    xaiCalls.length = 0;
  });

  async function post(body, userAgent) {
    const res = await realFetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'sample-access-token': token, 'user-agent': userAgent },
      body: JSON.stringify(body),
    });
    return res.json();
  }

  // A neutral prompt: generated-music requests no longer reach the model at
  // all (the deterministic pre-route answers them, see
  // soundtrack-preroute.test.js); the guidance assertions below are about
  // what the model is told when it does get a turn.
  const body = {
    execution: 'client',
    media: { type: 'video', duration: 11.4 },
    messages: [{ role: 'user', content: 'hello' }],
  };

  it('build 66 (a correctly-reporting build) gets the tool and the guidance', async () => {
    await post(body, ios(66));
    const call = xaiCalls.at(-1);
    expect(names(call.tools)).toContain(ADD_SOUNDTRACK_TOOL_NAME);
    const text = call.messages.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n');
    expect(text).toContain(SOUNDTRACK_GUIDANCE);
    expect(text).toMatch(/GBK composer/);
    expect(text).toMatch(/never research music generation with run_filter_graph discover/);
  });

  it('a build below the soundtrack gate gets neither the tool nor the guidance', async () => {
    await post(body, ios(ADD_SOUNDTRACK_MIN_BUILD - 1));
    const call = xaiCalls.at(-1);
    expect(names(call.tools)).not.toContain(ADD_SOUNDTRACK_TOOL_NAME);
    const text = call.messages.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n');
    expect(text).not.toContain(SOUNDTRACK_GUIDANCE);
  });
});
