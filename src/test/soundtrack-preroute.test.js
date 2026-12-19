// @vitest-environment node
// Deterministic generated-music route at the handler level (issue #187
// item 3, round 2): for the request shape the shipped iOS app actually
// sends — User-Agent FinalCap-iOS/14, whose CFBundleVersion is the Xcode
// project's static version, so the build allowlist withholds add_soundtrack —
// an unambiguous generated-music request must come back as an add_soundtrack
// tool call WITHOUT a model round-trip. Non-matching requests must reach the
// model untouched.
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

const ios = (build) => `FinalCap-iOS/${build}`;
const CHIP = 'Add a music soundtrack to this video. Generate an original track that fits it, about 11 seconds long, and add it as the music track.';

describe('soundtrack pre-route (app-shaped iOS requests)', () => {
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

  beforeEach(() => { xaiCalls.length = 0; });

  async function post(body, userAgent) {
    const res = await realFetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'sample-access-token': token, 'user-agent': userAgent },
      body: JSON.stringify(body),
    });
    return res.json();
  }

  const videoBody = (content) => ({
    execution: 'client',
    media: { type: 'video', duration: 11.4 },
    messages: [{ role: 'user', content }],
  });

  it('build 14 (the shipped app UA): the chip prompt is routed to add_soundtrack with no model call', async () => {
    const out = await post(videoBody(CHIP), ios(14));
    expect(out.status).toBe('tool_calls');
    expect(out.toolCalls).toHaveLength(1);
    expect(out.toolCalls[0].name).toBe('add_soundtrack');
    expect(out.toolCalls[0].arguments.duration_seconds).toBe(11);
    expect(out.toolCalls[0].arguments.prompt).toBe(CHIP);
    expect(xaiCalls).toHaveLength(0);
  });

  it('build 14: "Use gbk composer to general original sound track" is routed too', async () => {
    const out = await post(videoBody('Use gbk composer to general original sound track'), ios(14));
    expect(out.status).toBe('tool_calls');
    expect(out.toolCalls[0].name).toBe('add_soundtrack');
    expect(xaiCalls).toHaveLength(0);
  });

  it('build 14: the epic prompt mutes the original audio and picks classical', async () => {
    const out = await post(videoBody('Remove original audio, compose new epic sound clip with orchestral instruments to fit the track'), ios(14));
    expect(out.status).toBe('tool_calls');
    expect(out.toolCalls[0].arguments.original_volume).toBe(0);
    expect(out.toolCalls[0].arguments.style).toBe('classical');
    expect(xaiCalls).toHaveLength(0);
  });

  it('build 66 is routed the same way (the route does not depend on the allowlist)', async () => {
    const out = await post(videoBody('Use gbk composer'), ios(66));
    expect(out.status).toBe('tool_calls');
    expect(out.toolCalls[0].name).toBe('add_soundtrack');
    expect(xaiCalls).toHaveLength(0);
  });

  it('a YouTube soundtrack request is NOT hijacked', async () => {
    const out = await post(videoBody('Use this as the soundtrack: https://www.youtube.com/watch?v=dQw4w9WgXcQ'), ios(14));
    expect(out.status).toBe('final');
    expect(xaiCalls).toHaveLength(1);
  });

  it('an existing-asset request is NOT hijacked', async () => {
    const out = await post(videoBody('add the audio file from my recording to this video'), ios(14));
    expect(out.status).toBe('final');
    expect(xaiCalls).toHaveLength(1);
  });

  it('an ordinary edit reaches the model', async () => {
    const out = await post(videoBody('trim the first 2 seconds'), ios(14));
    expect(out.status).toBe('final');
    expect(xaiCalls).toHaveLength(1);
  });

  it('a photo request is NOT routed (soundtrack needs a video timeline)', async () => {
    const out = await post({ execution: 'client', media: { type: 'image' }, messages: [{ role: 'user', content: CHIP }] }, ios(14));
    expect(out.status).toBe('final');
    expect(xaiCalls).toHaveLength(1);
  });

  it('a continuation request (tool result last) is NOT routed', async () => {
    const out = await post({
      execution: 'client',
      media: { type: 'video', duration: 11.4 },
      messages: [
        { role: 'user', content: 'Use gbk composer' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ffmpeg_cli', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'c1', content: '{"ok":true,"executedOn":"device"}' },
      ],
    }, ios(14));
    expect(out.status).toBe('final');
    expect(xaiCalls).toHaveLength(1);
  });

  it('the continuation of a pre-routed turn tells the model the result is real', async () => {
    const out = await post({
      execution: 'client',
      media: { type: 'video', duration: 11.4 },
      messages: [
        { role: 'user', content: 'Use gbk composer' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_preroute_abc123', type: 'function', function: { name: 'add_soundtrack', arguments: '{"prompt":"Use gbk composer","duration_seconds":11}' } }] },
        { role: 'tool', tool_call_id: 'call_preroute_abc123', content: '{"ok":true,"executedOn":"device","message":"Original soundtrack generated and added."}' },
      ],
    }, ios(14));
    expect(out.status).toBe('final');
    expect(xaiCalls).toHaveLength(1);
    const text = xaiCalls[0].messages.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n');
    expect(text).toContain('issued by the server router');
    expect(text).toContain('Present the outcome as done');
  });

  it('a model-chosen add_soundtrack call does NOT get the router note', async () => {
    await post({
      execution: 'client',
      media: { type: 'video', duration: 11.4 },
      messages: [
        { role: 'user', content: 'add music' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_9f2', type: 'function', function: { name: 'add_soundtrack', arguments: '{"prompt":"add music","duration_seconds":11}' } }] },
        { role: 'tool', tool_call_id: 'call_9f2', content: '{"ok":true,"executedOn":"device"}' },
      ],
    }, ios(66));
    expect(xaiCalls).toHaveLength(1);
    const text = xaiCalls[0].messages.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n');
    expect(text).not.toContain('issued by the server router');
  });
});
