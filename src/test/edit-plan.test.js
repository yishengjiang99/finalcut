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
import { v2Router } from '../server/v2.js';
import { issueSampleAccessToken } from '../server/middleware.js';
import { offeredToolsFor } from '../server/toolsSchema.js';
import { timelineAgentInstructions } from '../server/iosTimelineTools.js';
import { EDIT_PLAN_MIN_BUILD, EFFECT_REGISTRY_MIN_BUILD } from '../server/iosToolAllowlist.js';
import { RUN_FILTER_GRAPH_MIN_BUILD } from '../server/iosHeavyEdits.js';
import {
  MAX_CONSECUTIVE_STALLED_ROUNDS,
  MAX_TOOL_ROUNDS,
  annotateToolResult,
  assessToolRounds,
  toolRoundStopMessage,
} from '../server/clientExecution.js';
import {
  durationBeforeRangeIssue,
  parseStepRef,
  planFailureDetail,
  resolveStepValue,
  runEditPlan,
  validatePlanStructure,
  StepRefError,
} from '../editPlan.js';
import { webToolsFor } from '../server/v2.js';

const ios = (build) => `FinalCap-iOS/${build}`;
const names = (list) => list.map(t => t.function.name);

describe('run_edit_plan references and ordering', () => {
  it('resolves $stepId.field and rejects forward or unknown references', () => {
    expect(parseStepRef('$s1.rightClipId')).toEqual({ step: 's1', field: 'rightClipId' });
    expect(parseStepRef('$s2.clipId')).toEqual({ step: 's2', field: 'clipId' });
    expect(parseStepRef('clip-2')).toBeNull();
    const outputs = { s1: { rightClipId: 'clip-right', clipId: 'clip-right' } };
    const resolved = resolveStepValue(
      { target: { clipId: '$s1.rightClipId' }, effect: 'blur' },
      outputs,
      { priorIds: new Set(['s1']), allIds: new Set(['s1', 's2']) },
    );
    expect(resolved.target.clipId).toBe('clip-right');
    expect(() => resolveStepValue('$s2.clipId', outputs, { priorIds: new Set(['s1']), allIds: new Set(['s1', 's2']) }))
      .toThrow(StepRefError);
    expect(() => resolveStepValue('$s2.clipId', outputs, { priorIds: new Set(['s1']), allIds: new Set(['s1', 's2']) }))
      .toThrow(/has not run yet/);
    expect(() => resolveStepValue('$nope.clipId', outputs, { priorIds: new Set(['s1']), allIds: new Set(['s1']) }))
      .toThrow(/unknown step/);
    expect(() => resolveStepValue('$s1.missing', outputs, { priorIds: new Set(['s1']), allIds: new Set(['s1']) }))
      .toThrow(/did not produce/);
  });

  it('runs steps in order and stops at the failing step with nothing after it', async () => {
    const applied = [];
    const result = await runEditPlan({
      steps: [
        { id: 's1', tool: 'split_video_clip', arguments: { clipId: 'left', atProjectTime: 4 } },
        { id: 's2', tool: 'apply_effect', arguments: { target: { clipId: '$s1.rightClipId' }, effect: 'blur' } },
        { id: 's3', tool: 'set_clip_speed', arguments: { clipId: '$s2.clipId', speed: 2 } },
      ],
    }, {
      runStep: async (tool, args) => {
        applied.push({ tool, args });
        if (tool === 'split_video_clip') {
          return { ok: true, output: { leftClipId: 'left', rightClipId: 'right', clipId: 'right', duration: 10 } };
        }
        if (tool === 'apply_effect') return { ok: false, error: 'clip_not_found' };
        return { ok: true, output: {} };
      },
    });
    expect(applied.map(step => step.tool)).toEqual(['split_video_clip', 'apply_effect']);
    expect(applied[1].args.target.clipId).toBe('right');
    expect(result.ok).toBe(false);
    expect(result.output.failedStepId).toBe('s2');
    expect(result.output.failedStepIndex).toBe(1);
    expect(result.message).toBe(planFailureDetail(1, 3, { id: 's2', tool: 'apply_effect' }, 'clip_not_found'));
    expect(result.message).toContain('Nothing was applied');
  });

  it('orders duration-changing steps before range edits', () => {
    const good = [
      { id: 'cut', tool: 'trim_video_clip', arguments: { clipId: 'c', sourceStart: 0, sourceEnd: 5 } },
      { id: 'look', tool: 'apply_effect', arguments: { target: { clipId: 'c' }, effect: 'blur', range: { start: 1, end: 2 } } },
    ];
    expect(durationBeforeRangeIssue(good)).toBeNull();
    const bad = [good[1], good[0]];
    expect(durationBeforeRangeIssue(bad)).toMatch(/changes duration after range edit "look"/);
    expect(durationBeforeRangeIssue(bad)).toMatch(/trim/);
    const silence = [
      { id: 'look', tool: 'apply_effect', arguments: { range: { start: 0, end: 4 } } },
      { id: 'gaps', tool: 'remove_silences', arguments: {} },
    ];
    expect(durationBeforeRangeIssue(silence)).toMatch(/remove_silences/);
    const speedFirst = [
      { id: 'fast', tool: 'set_clip_speed', arguments: { speed: 2, range: { start: 0, end: 2 } } },
      { id: 'blur', tool: 'apply_effect', arguments: { effect: 'blur', range: { start: 0, end: 1 } } },
    ];
    expect(durationBeforeRangeIssue(speedFirst)).toBeNull();
  });

  it('rejects a plan that puts a trim after a range, a cloud step, or a forward reference', () => {
    const known = new Set(['split_video_clip', 'apply_effect', 'trim_video_clip', 'set_clip_speed', 'remove_silences', 'run_filter_graph']);
    const base = { surface: 'ios', knownTools: known };
    expect(validatePlanStructure({
      steps: [
        { id: 's1', tool: 'split_video_clip', arguments: { clipId: 'c', atProjectTime: 4 } },
        { id: 's2', tool: 'apply_effect', arguments: { target: { clipId: '$s1.rightClipId' }, effect: 'blur', range: { start: 1, end: 3 } } },
      ],
    }, base)).toBeNull();
    expect(validatePlanStructure({
      steps: [
        { id: 'look', tool: 'apply_effect', arguments: { target: { project: true }, effect: 'blur', range: { start: 1, end: 3 } } },
        { id: 'cut', tool: 'trim_video_clip', arguments: { clipId: 'c', sourceStart: 0, sourceEnd: 4 } },
      ],
    }, base)).toMatch(/changes duration after range/);
    expect(validatePlanStructure({
      steps: [
        { id: 'gaps', tool: 'remove_silences', arguments: { target: { project: true } } },
        { id: 'look', tool: 'apply_effect', arguments: { target: { project: true }, effect: 'blur', range: { start: 1, end: 2 } } },
      ],
    }, base)).toMatch(/cloud job/);
    expect(validatePlanStructure({
      steps: [
        { id: 's2', tool: 'apply_effect', arguments: { target: { clipId: '$s1.clipId' }, effect: 'blur' } },
        { id: 's1', tool: 'split_video_clip', arguments: { clipId: 'c', atProjectTime: 2 } },
      ],
    }, base)).toMatch(/has not run yet/);
    expect(validatePlanStructure({
      steps: [{ id: 's1', tool: 'run_edit_plan', arguments: { steps: [] } }],
    }, base)).toMatch(/cannot be nested/);
  });
});

describe('progress-aware tool rounds', () => {
  function turn(rounds) {
    const messages = [{ role: 'user', content: 'edit' }];
    rounds.forEach((round, index) => {
      messages.push({
        role: 'assistant',
        content: null,
        tool_calls: [{ id: `c${index}`, type: 'function', function: { name: round.name, arguments: JSON.stringify(round.args || {}) } }],
      });
      messages.push({ role: 'tool', tool_call_id: `c${index}`, content: JSON.stringify(round.result) });
    });
    return messages;
  }

  it('allows progress up to 15 and stops a run of 3 failures or duplicate reads', () => {
    expect(MAX_TOOL_ROUNDS).toBeGreaterThanOrEqual(12);
    expect(MAX_TOOL_ROUNDS).toBeLessThanOrEqual(15);
    expect(MAX_CONSECUTIVE_STALLED_ROUNDS).toBe(3);
    const progressing = turn(Array.from({ length: 14 }, (_, i) => ({
      name: 'apply_effect',
      args: { effect: 'blur', n: i },
      result: { ok: true, output: { revision: i + 1 } },
    })));
    expect(assessToolRounds(progressing)).toMatchObject({ rounds: 14, consecutiveStalled: 0, stop: false });
    const capped = turn(Array.from({ length: 15 }, (_, i) => ({
      name: 'set_clip_speed',
      args: { speed: 1 + i },
      result: { ok: true },
    })));
    const cap = assessToolRounds(capped);
    expect(cap).toMatchObject({ rounds: 15, stop: true, reason: 'cap' });
    expect(toolRoundStopMessage(cap)).toMatch(/Tool-call limit \(15 rounds\)/);

    const stalled = assessToolRounds(turn([
      { name: 'apply_effect', result: { ok: false, error: 'boom' } },
      { name: 'apply_effect', result: { ok: false, error: 'boom' } },
      { name: 'apply_effect', result: { ok: false, error: 'boom' } },
    ]));
    expect(stalled).toMatchObject({ rounds: 3, consecutiveStalled: 3, stop: true, reason: 'stalled' });
    expect(toolRoundStopMessage(stalled)).toMatch(/no progress/);

    const reset = assessToolRounds(turn([
      { name: 'apply_effect', result: { ok: false, error: 'boom' } },
      { name: 'apply_effect', result: { ok: false, error: 'boom' } },
      { name: 'trim_video_clip', result: { ok: true, output: { revision: 2 } } },
      { name: 'apply_effect', result: { ok: false, error: 'boom' } },
    ]));
    expect(reset).toMatchObject({ consecutiveStalled: 1, stop: false });

    const duplicateRead = assessToolRounds(turn([
      { name: 'get_project_timeline', args: {}, result: { ok: true, output: { revision: 1 } } },
      { name: 'get_project_timeline', args: {}, result: { ok: true, output: { revision: 1 } } },
      { name: 'get_project_timeline', args: {}, result: { ok: true, output: { revision: 1 } } },
      { name: 'get_project_timeline', args: {}, result: { ok: true, output: { revision: 1 } } },
    ]));
    expect(duplicateRead.reason).toBe('stalled');
    const freshRead = assessToolRounds(turn([
      { name: 'get_project_timeline', args: {}, result: { ok: true } },
      { name: 'get_clip_details', args: { clipId: 'a' }, result: { ok: true } },
      { name: 'list_effects', args: {}, result: { ok: true } },
    ]));
    expect(freshRead.stop).toBe(false);
  });
});

describe('revision conflict snapshot note', () => {
  it('tells the model the snapshot is already in the result', () => {
    const withSnapshot = annotateToolResult(JSON.stringify({
      ok: false,
      error: 'project_revision_conflict',
      output: { currentRevision: 4, project: { revision: 4 }, clipDurations: [{ id: 'c', duration: 8 }] },
    }), 'apply_effect');
    const parsed = JSON.parse(withSnapshot);
    expect(parsed.revisionConflict).toBe(true);
    expect(parsed.note).toMatch(/snapshot is already in this result/);
    expect(parsed.note).toMatch(/do not call get_project_timeline unless/i);
    const bare = JSON.parse(annotateToolResult(JSON.stringify({
      ok: false,
      error: 'project_revision_conflict',
      output: { currentRevision: 4 },
    }), 'trim_video_clip'));
    expect(bare.note).toMatch(/Call get_project_timeline once/);
  });
});

describe('build gating for run_edit_plan', () => {
  it('keeps batch_timeline_edits through build 65 and switches at 66; web gets the plan now', () => {
    expect(EDIT_PLAN_MIN_BUILD).toBe(66);
    expect(RUN_FILTER_GRAPH_MIN_BUILD).toBe(64);
    expect(EFFECT_REGISTRY_MIN_BUILD).toBe(65);
    for (const build of [64, 65]) {
      const offered = names(offeredToolsFor({ userAgent: ios(build), mediaType: 'video' }));
      expect(offered, `build ${build}`).toContain('batch_timeline_edits');
      expect(offered, `build ${build}`).not.toContain('run_edit_plan');
      expect(timelineAgentInstructions({ editPlan: false })).toContain('batch_timeline_edits');
      expect(timelineAgentInstructions({ editPlan: false })).not.toContain('ONE run_edit_plan');
    }
    const next = names(offeredToolsFor({ userAgent: ios(66), mediaType: 'video' }));
    expect(next).toContain('run_edit_plan');
    expect(next).not.toContain('batch_timeline_edits');
    expect(next).toContain('apply_effect');
    expect(next).toContain('run_filter_graph');
    const planPrompt = timelineAgentInstructions({ editPlan: true });
    expect(planPrompt).toContain('ONE run_edit_plan');
    expect(planPrompt).toContain('$s1.rightClipId');
    expect(planPrompt).toContain('range {start, end}');
    expect(planPrompt).not.toContain('prefer ONE batch_timeline_edits');
    expect(planPrompt).toMatch(/snapshot/);
    const web = names(webToolsFor({ mediaType: 'video' }));
    expect(web).toContain('run_edit_plan');
    expect(web).not.toContain('batch_timeline_edits');
  });
});

describe('chat offers the plan and the round budget', () => {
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

  async function post(path, body, userAgent) {
    const res = await realFetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'sample-access-token': token, 'user-agent': userAgent },
      body: JSON.stringify(body),
    });
    return res.json();
  }

  it('build 65 still describes batch_timeline_edits; build 66 describes run_edit_plan', async () => {
    const project = {
      schemaVersion: 1,
      projectId: 'project-1',
      revision: 1,
      duration: 10,
      canvas: { width: 1920, height: 1080, fps: 30 },
      assets: [{ id: 'asset-1', type: 'video', label: 'clip.mov', duration: 10, hasAudio: true }],
      videoClips: [{ id: 'clip-1', assetId: 'asset-1', timelineStart: 0, sourceStart: 0, sourceEnd: 10 }],
      audioTracks: [],
    };
    await post('/api/chat', {
      execution: 'client',
      media: { type: 'video', duration: 10 },
      project,
      messages: [{ role: 'user', content: 'Trim then blur the middle.' }],
    }, ios(65));
    const older = xaiCalls.at(-1);
    expect(names(older.tools)).toContain('batch_timeline_edits');
    expect(names(older.tools)).not.toContain('run_edit_plan');
    expect(older.messages.at(-1).content).toContain('batch_timeline_edits');
    expect(older.messages.at(-1).content).not.toContain('ONE run_edit_plan');

    await post('/api/chat', {
      execution: 'client',
      media: { type: 'video', duration: 10 },
      project,
      messages: [{ role: 'user', content: 'Trim then blur the middle.' }],
    }, ios(66));
    const newer = xaiCalls.at(-1);
    expect(names(newer.tools)).toContain('run_edit_plan');
    expect(names(newer.tools)).not.toContain('batch_timeline_edits');
    expect(newer.messages.at(-1).content).toContain('ONE run_edit_plan');
    expect(newer.messages.at(-1).content).toContain('$s1.rightClipId');
    expect(newer.messages.at(-1).content).toMatch(/complete every clause|Finish every clause/);
  });

  it('web chat is offered run_edit_plan and the multi-part guidance', async () => {
    await post('/api/v2/chat', {
      media: { type: 'video', duration: 10 },
      messages: [{ role: 'user', content: 'Trim the start and blur the middle.' }],
    }, 'Mozilla/5.0');
    const sent = xaiCalls.at(-1);
    expect(names(sent.tools)).toContain('run_edit_plan');
    const system = sent.messages.map(m => m.content).join('\n');
    expect(system).toMatch(/complete every clause/);
    expect(system).toMatch(/\$stepId\.field/);
    expect(system).toMatch(/before any step that passes range/);
  });

  it('stops the model after 3 failed rounds and still allows a long progressing turn', async () => {
    const failed = [{ role: 'user', content: 'keep going' }];
    for (let i = 0; i < 3; i += 1) {
      failed.push({ role: 'assistant', content: null, tool_calls: [{ id: `c${i}`, type: 'function', function: { name: 'apply_effect', arguments: '{}' } }] });
      failed.push({ role: 'tool', tool_call_id: `c${i}`, content: { ok: false, error: 'boom' } });
    }
    await post('/api/chat', { execution: 'client', media: { type: 'video' }, messages: failed }, ios(66));
    expect(xaiCalls.at(-1).tools).toBeUndefined();
    expect(xaiCalls.at(-1).messages.at(-1).content).toMatch(/no progress/);

    const progressing = [{ role: 'user', content: 'keep going' }];
    for (let i = 0; i < 14; i += 1) {
      progressing.push({ role: 'assistant', content: null, tool_calls: [{ id: `p${i}`, type: 'function', function: { name: 'apply_effect', arguments: JSON.stringify({ n: i }) } }] });
      progressing.push({ role: 'tool', tool_call_id: `p${i}`, content: { ok: true, output: { revision: i + 1 } } });
    }
    await post('/api/chat', { execution: 'client', media: { type: 'video' }, messages: progressing }, ios(66));
    expect(names(xaiCalls.at(-1).tools)).toContain('apply_effect');
  });
});
