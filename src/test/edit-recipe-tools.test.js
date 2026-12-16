// @vitest-environment node
// Saved looks are offered only to FinalCap-iOS builds that can run edit_recipe.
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
import { chatRouter } from '../server/chat.js';
import { issueSampleAccessToken } from '../server/middleware.js';
import { offeredToolsFor, mediaTypesForTool } from '../server/toolsSchema.js';
import { EDIT_RECIPE_MIN_BUILD, IOS_TOOL_ALLOWLIST } from '../server/iosToolAllowlist.js';
import { EDIT_RECIPE_TOOL_NAME, EDIT_RECIPE_GUIDANCE, EDIT_RECIPE_TOOL } from '../server/editRecipeTools.js';

const ios = (build) => `FinalCap-iOS/${build}`;
const names = (list) => list.map((tool) => tool.function.name);

describe('edit_recipe gating', () => {
  it('ships at build 67 and is absent below that and on the web', () => {
    expect(EDIT_RECIPE_MIN_BUILD).toBe(67);
    expect(IOS_TOOL_ALLOWLIST[EDIT_RECIPE_TOOL_NAME]).toBe(EDIT_RECIPE_MIN_BUILD);
    expect(EDIT_RECIPE_TOOL.function.name).toBe('edit_recipe');
    expect(EDIT_RECIPE_TOOL.function.parameters.required).toEqual(['action']);
    expect(EDIT_RECIPE_TOOL.function.parameters.properties.action.enum).toEqual([
      'save', 'apply', 'list', 'rename', 'delete',
    ]);
    expect(mediaTypesForTool('edit_recipe')).toEqual(['video', 'image', 'audio']);

    for (const build of [65, 66]) {
      expect(names(offeredToolsFor({ userAgent: ios(build), mediaType: 'video' }))).not.toContain('edit_recipe');
    }
    const video = offeredToolsFor({ userAgent: ios(67), mediaType: 'video' });
    expect(names(video)).toContain('edit_recipe');
    const definition = video.find((tool) => tool.function.name === 'edit_recipe');
    expect(definition.function.description).toContain('ONE undo');
    expect(definition.function.description).not.toContain('turns it into a still video');
    expect(names(offeredToolsFor({ userAgent: ios(67), mediaType: 'image' }))).toContain('edit_recipe');
    expect(names(offeredToolsFor({ mediaType: 'video' }))).not.toContain('edit_recipe');
    expect(EDIT_RECIPE_GUIDANCE).toContain('save this as my');
    expect(EDIT_RECIPE_GUIDANCE).toContain('one undo');
  });
});

describe('chat tells the model about saved looks only when the tool is offered', () => {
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
          choices: [{ message: { role: 'assistant', content: 'Answer:\nDone.' }, finish_reason: 'stop' }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return realFetch(url, init);
    });
    const app = express();
    app.use(express.json({ limit: '2mb' }));
    app.use(chatRouter);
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

  async function post(userAgent) {
    const res = await realFetch(`${base}/api/chat`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'sample-access-token': token,
        'user-agent': userAgent,
      },
      body: JSON.stringify({
        execution: 'client',
        media: { type: 'video', duration: 8 },
        messages: [{ role: 'user', content: 'save this as my vlog look' }],
      }),
    });
    return res.json();
  }

  it('build 66 has no edit_recipe guidance; build 67 does', async () => {
    await post(ios(66));
    const older = xaiCalls.at(-1);
    expect(names(older.tools)).not.toContain('edit_recipe');
    expect(older.messages.at(-1).content).not.toContain('Saved looks:');

    await post(ios(67));
    const newer = xaiCalls.at(-1);
    expect(names(newer.tools)).toContain('edit_recipe');
    expect(newer.messages.at(-1).content).toContain('Saved looks:');
    expect(newer.messages.at(-1).content).toContain('one undo');
    expect(newer.messages.at(-1).content).toContain('vlog look');
  });
});
