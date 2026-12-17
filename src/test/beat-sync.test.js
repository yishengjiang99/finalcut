// @vitest-environment node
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
import { offeredToolsFor, buildToolsSchema } from '../server/toolsSchema.js';
import { BEAT_SYNC_MIN_BUILD, IOS_TOOL_ALLOWLIST, isToolAllowedForIosBuild } from '../server/iosToolAllowlist.js';
import {
  BEAT_SYNC_GUIDANCE,
  SYNC_CUTS_TO_BEATS_TOOL_NAME,
  validateBeatSyncArguments,
} from '../server/beatSyncTool.js';
import { isIosPlanTool, validatePlanStructure, isDurationChangingTool } from '../editPlan.js';
import { tools } from '../tools.js';

const ios = (build) => `FinalCap-iOS/${build}`;
const names = (list) => list.map(t => t.function.name);

describe('sync_cuts_to_beats gating', () => {
  it('ships at build 71 and stays off the web tool list', () => {
    expect(BEAT_SYNC_MIN_BUILD).toBe(71);
    expect(IOS_TOOL_ALLOWLIST.sync_cuts_to_beats).toBe(71);
    expect(isToolAllowedForIosBuild('sync_cuts_to_beats', 70)).toBe(false);
    expect(isToolAllowedForIosBuild('sync_cuts_to_beats', 71)).toBe(true);
    expect(names(offeredToolsFor({ userAgent: ios(70), mediaType: 'video' }))).not.toContain('sync_cuts_to_beats');
    const offered = offeredToolsFor({ userAgent: ios(71), mediaType: 'video' });
    const tool = offered.find(t => t.function.name === 'sync_cuts_to_beats');
    expect(tool).toBeTruthy();
    expect(tool.function.description).toMatch(/cut to the beat/i);
    expect(tool.function.description).toMatch(/no_music_track/);
    expect(tool.function.description).toMatch(/no_clear_beat/);
    expect(tool.function.description).not.toMatch(/still video/i);
    expect(tool.function.parameters.properties.interval.enum).toEqual(['beat', 'every_2nd', 'bar']);
    expect(names(offeredToolsFor({ userAgent: ios(71), mediaType: 'image' }))).not.toContain('sync_cuts_to_beats');
    expect(names(offeredToolsFor({ userAgent: ios(99), mediaType: 'image' }))).not.toContain('sync_cuts_to_beats');
    expect(tools.map(t => t.function.name)).not.toContain('sync_cuts_to_beats');
    expect(names(offeredToolsFor({ mediaType: 'video' }))).not.toContain('sync_cuts_to_beats');
    const schema = buildToolsSchema({ userAgent: ios(71) });
    expect(schema.mediaTypes.sync_cuts_to_beats).toEqual(['video']);
    expect(names(buildToolsSchema({ userAgent: ios(70) }).tools)).not.toContain('sync_cuts_to_beats');
  });

  it('is one plan step and must run before a ranged edit', () => {
    expect(isIosPlanTool(SYNC_CUTS_TO_BEATS_TOOL_NAME)).toBe(true);
    expect(isDurationChangingTool('sync_cuts_to_beats')).toBe(true);
    const known = new Set(['sync_cuts_to_beats', 'apply_effect']);
    const check = (tool, args) => (tool === 'sync_cuts_to_beats' ? validateBeatSyncArguments(args, { allowStepRefs: true }) : null);
    expect(validatePlanStructure({
      steps: [
        { id: 's1', tool: 'sync_cuts_to_beats', arguments: { interval: 'every_2nd' } },
        { id: 's2', tool: 'apply_effect', arguments: { effect: 'blur', target: { project: true }, range: { start: 1, end: 2 } } },
      ],
    }, { surface: 'ios', knownTools: known, checkStepArguments: check })).toBeNull();
    expect(validatePlanStructure({
      steps: [
        { id: 'look', tool: 'apply_effect', arguments: { effect: 'blur', range: { start: 1, end: 2 } } },
        { id: 'beat', tool: 'sync_cuts_to_beats', arguments: {} },
      ],
    }, { surface: 'ios', knownTools: known, checkStepArguments: check })).toMatch(/changes duration/);
    expect(validatePlanStructure({
      steps: [{ id: 's1', tool: 'sync_cuts_to_beats', arguments: { interval: 'eighth' } }],
    }, { surface: 'ios', knownTools: known, checkStepArguments: check })).toMatch(/interval/);
  });

  it('rejects a bad interval, transition, and range, and allows a step reference', () => {
    expect(validateBeatSyncArguments({})).toBeNull();
    expect(validateBeatSyncArguments({ interval: 'bar', transition: 'crossDissolve' })).toBeNull();
    expect(validateBeatSyncArguments({ interval: 'half' })).toMatch(/interval/);
    expect(validateBeatSyncArguments({ transition: 'wipe' })).toMatch(/transition/);
    expect(validateBeatSyncArguments({ transitionDuration: 9 })).toMatch(/transitionDuration/);
    expect(validateBeatSyncArguments({ range: { start: 2, end: 2 } })).toMatch(/range.end/);
    expect(validateBeatSyncArguments({ surprise: true })).toMatch(/not a supported argument/);
    expect(validateBeatSyncArguments({ trackId: '$s1.trackId' })).toMatch(/trackId/);
    expect(validateBeatSyncArguments({ trackId: '$s1.trackId' }, { allowStepRefs: true })).toBeNull();
    expect(validateBeatSyncArguments({ range: { start: '$s1.duration', end: 4 } }, { allowStepRefs: true })).toBeNull();
  });
});

describe('chat tells the model how to cut to the beat', () => {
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
  });

  afterAll(async () => {
    globalThis.fetch = realFetch;
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    xaiCalls.length = 0;
    token = issueSampleAccessToken();
  });

  async function post(body, userAgent) {
    const res = await realFetch(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'sample-access-token': token, 'user-agent': userAgent },
      body: JSON.stringify(body),
    });
    return res.json();
  }

  it('build 71 hears the beat-sync guidance; build 70 does not', async () => {
    const body = {
      execution: 'client',
      media: { type: 'video', duration: 12 },
      messages: [{ role: 'user', content: 'Cut to the beat.' }],
    };
    await post(body, ios(70));
    const older = xaiCalls.at(-1);
    expect(names(older.tools)).not.toContain('sync_cuts_to_beats');
    expect(older.messages.map(m => m.content).join('\n')).not.toContain('BEAT SYNC');

    await post(body, ios(71));
    const newer = xaiCalls.at(-1);
    expect(names(newer.tools)).toContain('sync_cuts_to_beats');
    expect(names(newer.tools)).toContain('run_edit_plan');
    const text = newer.messages.map(m => (typeof m.content === 'string' ? m.content : '')).join('\n');
    expect(text).toContain(BEAT_SYNC_GUIDANCE);
    expect(text).toMatch(/no_music_track/);
    expect(text).toMatch(/every_2nd/);
    expect(text).toMatch(/ONE run_edit_plan/);
  });
});
