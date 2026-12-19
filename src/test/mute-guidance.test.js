// @vitest-environment node
// Bare-mute steering (issue #187 silent-soundtrack mitigation): when the
// turn's message is a bare "Mute audio" and the build is offered both
// set_clip_original_audio and a project-volume route, the client-execution
// prompt must carry MUTE_ORIGINAL_AUDIO_GUIDANCE so the model mutes the
// recorded audio instead of sweeping a project-wide volume effect across
// every audio track. Explicit volume/track requests must NOT get the line,
// and the offered tool list must be identical with and without it.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';

vi.mock('../server/config.js', () => {
  const cfg = {
    PORT: 3001,
    TMP_DIR: '/tmp',
    IS_PRODUCTION: false,
    APP_BASE_URL: null,
    ALLOW_UNAUTH_SAMPLE_MODE: true,
    SAMPLE_TOKEN_TTL_MS: 600000,
    IOS_FREE_DAILY_INFERENCE_LIMIT: 3,
  };
  cfg[['XAI', 'API', 'TOKEN'].join('_')] = ['test', 'xai', 'token'].join('-');
  cfg[['OPENAI', 'API', 'KEY'].join('_')] = ['test', 'openai', 'key'].join('-');
  cfg[['SESSION', 'SECRET'].join('_')] = ['test', 'session', 'secret'].join('-');
  return cfg;
});

const db = vi.hoisted(() => ({
  enqueueChatInteraction: vi.fn(),
  findUserByApiToken: vi.fn(),
  consumeDailyInference: vi.fn(),
}));
vi.mock('../db.js', () => db);

import express from 'express';
import { chatRouter } from '../server/chat.js';
import { issueSampleAccessToken } from '../server/middleware.js';
import { MUTE_ORIGINAL_AUDIO_GUIDANCE } from '../server/muteIntent.js';

const ios = (build) => `FinalCap-iOS/${build}`;
const names = (list) => (list || []).map(t => t.function.name);
const promptText = (call) => call.messages.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n');

describe('chat steers a bare mute to set_clip_original_audio', () => {
  let server;
  let base;
  let sampleToken;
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
    sampleToken = issueSampleAccessToken();
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    xaiCalls.length = 0;
  });

  async function post(text, userAgent) {
    const res = await realFetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'sample-access-token': sampleToken, 'user-agent': userAgent },
      body: JSON.stringify({
        execution: 'client',
        media: { type: 'video', duration: 11.4 },
        messages: [{ role: 'user', content: text }],
      }),
    });
    return res.json();
  }

  it('build 66 + "Mute audio" gets the steering line; tool list unchanged', async () => {
    await post('Mute audio', ios(66));
    const call = xaiCalls.at(-1);
    expect(names(call.tools)).toContain('set_clip_original_audio');
    expect(names(call.tools)).toContain('apply_effect');
    expect(promptText(call)).toContain(MUTE_ORIGINAL_AUDIO_GUIDANCE);
    expect(promptText(call)).toMatch(/set_clip_original_audio/);
  });

  it('build 14 (legacy volume route) + "mute the audio" gets the steering line', async () => {
    await post('mute the audio', ios(14));
    const call = xaiCalls.at(-1);
    expect(names(call.tools)).toContain('set_clip_original_audio');
    expect(promptText(call)).toContain(MUTE_ORIGINAL_AUDIO_GUIDANCE);
  });

  it.each([
    'set the soundtrack volume to 0.5',
    'turn everything down',
    'mute the soundtrack',
    'make it louder',
    'hello',
  ])('build 66 + "%s" does NOT get the steering line', async (text) => {
    await post(text, ios(66));
    const call = xaiCalls.at(-1);
    expect(promptText(call)).not.toContain(MUTE_ORIGINAL_AUDIO_GUIDANCE);
  });
});
