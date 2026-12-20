// @vitest-environment node
// Chat loop: web turns are offered Director Mode tools and the evidence-grounded
// guidance; the model-facing prompt never includes a raw media index.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

vi.mock('../server/config.js', () => ({
  XAI_API_TOKEN: 'test-token',
  PORT: 3001,
  TMP_DIR: '/tmp',
  IS_PRODUCTION: false,
  OPENAI_API_KEY: null,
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
import { v2Router } from '../server/v2.js';
import { issueSampleAccessToken } from '../server/middleware.js';
import { DIRECTOR_MODE_GUIDANCE } from '../server/directorTools.js';

const realFetch = globalThis.fetch;
const xaiCalls = [];
let server;
let base;
let token;

beforeAll(async () => {
  globalThis.fetch = vi.fn(async (url, init) => {
    if (String(url).startsWith('https://api.x.ai/')) {
      const body = JSON.parse(init.body);
      xaiCalls.push(body);
      return new Response(JSON.stringify({
        id: 'cmpl',
        choices: [{ index: 0, message: { role: 'assistant', content: 'Ready to plan from evidence.' } }],
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return realFetch(url, init);
  });
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  app.use(v2Router);
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  globalThis.fetch = realFetch;
  await new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  xaiCalls.length = 0;
  token = issueSampleAccessToken();
});

describe('Director Mode chat loop', () => {
  it('offers dry-run and commit tools and the critic guidance, without an index dump', async () => {
    const res = await realFetch(`${base}/api/v2/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'sample-access-token': token },
      body: JSON.stringify({
        media: { type: 'video', duration: 12 },
        messages: [{ role: 'user', content: 'Cut the silent part using the analysis.' }],
      }),
    });
    expect(res.ok).toBe(true);
    const sent = xaiCalls.at(-1);
    const names = (sent.tools || []).map(t => t.function?.name || t.name);
    expect(names).toContain('plan_director_edit');
    expect(names).toContain('commit_director_edit');
    expect(names).toContain('analyze_media');
    expect(names).toContain('search_media');
    const system = (sent.messages || []).map(m => String(m.content || '')).join('\n');
    expect(system).toContain(DIRECTOR_MODE_GUIDANCE);
    expect(system).not.toMatch(/"transcript"\s*:\s*\[/);
    expect(system).not.toContain('welcome back to the channel');
  });
});
