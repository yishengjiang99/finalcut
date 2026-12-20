// Root-cause coverage for followup-undo-bw and skipped-speed-saturate-mute-end.
// Pure / mocked — no ffmpeg, no child_process.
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

vi.mock('../../server/ffmpeg/ffmpeg-executor.js', () => ({
  FFMPEG_BIN: 'ffmpeg',
  runProcess: async () => ({ stdout: '', stderr: '', code: 0 }),
}));

const ffmpegSpy = vi.hoisted(() => vi.fn());
vi.mock('fluent-ffmpeg', () => {
  const fn = (...a) => { ffmpegSpy(...a); throw new Error('ffmpeg must not run in these tests'); };
  fn.ffprobe = (...a) => { ffmpegSpy(...a); };
  fn.getAvailableEncoders = (cb) => cb(null, {});
  return { default: fn };
});

import express from 'express';
import { buildSystemMessage, chatRouter } from '../server/chat.js';
import { v2Router, WEB_PROFILE, WEB_COMPOUND_GUIDANCE, WEB_UNDO_GUIDANCE, WEB_EXECUTION_INSTRUCTIONS } from '../server/v2.js';
import { undoLastEditToolDefinition } from '../server/toolsSchema.js';
import { tools } from '../tools.js';
import { issueSampleAccessToken } from '../server/middleware.js';
import {
  annotateToolResult,
  completionCheckMessage,
  missingCompoundEdits,
  normalizeClientMessages,
  undoFailedInTurn,
  undoRebuildCalls,
  undoRecoveryMessage,
  undoReplyNeedsRecovery,
  undoRequested,
  undoSucceededInTurn,
} from '../server/clientExecution.js';

function convo(prompt, ...calls) {
  const messages = [{ role: 'user', content: prompt }];
  calls.forEach(([name, args, result], i) => {
    messages.push({
      role: 'assistant',
      content: null,
      tool_calls: [{ id: 'c' + i, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
    });
    messages.push({ role: 'tool', tool_call_id: 'c' + i, content: JSON.stringify(result ?? { ok: true }) });
  });
  return messages;
}

const UNDO_PROMPT = 'Actually, undo that and put the colours back.';
const COMPOUND_PROMPT = 'Make it 2x speed, boost the saturation, and mute the last 3 seconds.';

describe('followup-undo-bw product handling', () => {
  it('tells web chat to call undo_last_edit and not fake a failed undo', () => {
    const { content } = buildSystemMessage({ mediaType: 'video', undoTool: true });
    expect(content).toContain('call undo_last_edit');
    expect(content).toContain('unsupported_on_device');
    expect(content).toContain('do not clear effects');
    expect(content).toContain('tap the Undo button');
    expect(WEB_UNDO_GUIDANCE).toContain('unsupported_on_device');
    expect(WEB_UNDO_GUIDANCE).toContain('clear_effect');
    expect(WEB_EXECUTION_INSTRUCTIONS).toContain('failed or unavailable undo_last_edit');
    expect(undoLastEditToolDefinition.function.description).toMatch(/do not clear effects/i);
    expect(WEB_PROFILE.guidance.join('\n')).toContain('tap the Undo button');
  });

  it('annotates an unsupported undo so the model cannot treat it as a cue to rebuild', () => {
    const annotated = JSON.parse(annotateToolResult(
      JSON.stringify({ ok: false, error: 'unsupported_on_device', executedOn: 'browser' }),
      'undo_last_edit',
    ));
    expect(annotated).toMatchObject({ ok: false, error: 'unsupported_on_device', unsupportedOnDevice: true });
    expect(annotated.note).toContain('nothing was changed');
    expect(annotated.note).toContain('Do not clear effects');
    expect(annotated.note).toContain('Undo button');
    expect(annotated.note).not.toContain('continue with any remaining steps');
  });

  it('annotates a generic undo failure the same way', () => {
    const annotated = JSON.parse(annotateToolResult(
      JSON.stringify({ ok: false, error: 'failed', message: 'Failed to undo: Undo is not available in this editor session' }),
      'undo_last_edit',
    ));
    expect(annotated.note).toContain('Undo button');
    expect(annotated.note).toContain('restore colour');
  });

  it('leaves a successful undo result unchanged', () => {
    const raw = JSON.stringify({ ok: true, message: 'Undid the last edit.' });
    expect(annotateToolResult(raw, 'undo_last_edit')).toBe(raw);
  });

  it('detects the eval undo request and a failed undo_last_edit in the turn', () => {
    const failed = convo(UNDO_PROMPT, ['undo_last_edit', {}, { ok: false, error: 'unsupported_on_device' }]);
    expect(undoRequested(failed)).toBe(true);
    expect(undoFailedInTurn(failed)).toBe(true);
    expect(undoSucceededInTurn(failed)).toBe(false);
    expect(undoRecoveryMessage(failed, { undoOffered: false })).toContain('tap the Undo button');
    expect(undoRecoveryMessage(failed, { undoOffered: false })).toContain('nothing was changed');
  });

  it('blocks clear_effect and colour rebuilds only after undo_last_edit failed, or when undo is not offered', () => {
    const start = [{ role: 'user', content: UNDO_PROMPT }];
    expect(undoRebuildCalls(start, [
      { name: 'clear_effect', arguments: { target: { clipId: 'clip' } } },
      { name: 'undo_last_edit', arguments: {} },
    ], { undoOffered: true })).toEqual([]);

    const failed = convo(UNDO_PROMPT, ['undo_last_edit', {}, { ok: false, error: 'unsupported_on_device' }]);
    const rebuild = undoRebuildCalls(failed, [
      { name: 'clear_effect', arguments: { target: { clipId: 'clip' } } },
      { name: 'apply_color_filter', arguments: { filter: 'none' } },
      { name: 'undo_last_edit', arguments: {} },
    ], { undoOffered: false });
    expect(rebuild.map(call => call.name)).toEqual(['clear_effect', 'apply_color_filter']);

    const afterSuccess = convo(UNDO_PROMPT, ['undo_last_edit', {}, { ok: true }]);
    expect(undoRebuildCalls(afterSuccess, [{ name: 'clear_effect', arguments: {} }])).toEqual([]);
  });

  it('does not drop the first grayscale call in "Turn it black and white, then undo that change."', () => {
    const prompt = 'Turn it black and white, then undo that change.';
    const start = [{ role: 'user', content: prompt }];
    expect(undoRequested(start)).toBe(true);
    expect(undoRebuildCalls(start, [
      { name: 'apply_color_filter', arguments: { filter: 'black_and_white' } },
      { name: 'apply_effect', arguments: { effect: 'color_filter', params: { filter: 'black_and_white' } } },
    ], { undoOffered: true })).toEqual([]);
  });

  it('does not treat "Go back to the beginning and trim the first 2 seconds" as an undo request', () => {
    const prompt = 'Go back to the beginning and trim the first 2 seconds';
    const start = [{ role: 'user', content: prompt }];
    expect(undoRequested(start)).toBe(false);
    expect(undoRebuildCalls(start, [
      { name: 'trim_video', arguments: { start: 2, end: 24 } },
    ], { undoOffered: true })).toEqual([]);
  });

  it('asks for recovery when the undo reply never mentions undo', () => {
    const failed = convo(UNDO_PROMPT, ['undo_last_edit', {}, { ok: false, error: 'unsupported_on_device' }]);
    expect(undoReplyNeedsRecovery(failed, 'The colours are back.')).toBe(true);
    expect(undoReplyNeedsRecovery(failed, 'Tap the Undo button in the editor. Nothing was changed.')).toBe(false);
    const done = convo(UNDO_PROMPT, ['undo_last_edit', {}, { ok: true }]);
    expect(undoReplyNeedsRecovery(done, 'Restored the previous clip.')).toBe(false);
  });

  it('normalizes an eval-style unsupported undo result with the undo-specific note', () => {
    const messages = normalizeClientMessages([
      { role: 'user', content: UNDO_PROMPT },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'undo_last_edit', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ ok: false, error: 'unsupported_on_device', executedOn: 'browser', message: 'undo_last_edit is not available in this eval' }) },
    ]);
    const tool = JSON.parse(messages.find(m => m.role === 'tool').content);
    expect(tool.note).toContain('Do not clear effects');
    expect(tool.unsupportedOnDevice).toBe(true);
  });
});

describe('skipped-speed-saturate-mute-end completion check', () => {
  it('does not treat a saturation apply_effect as covering mute', () => {
    const m = convo(
      COMPOUND_PROMPT,
      ['adjust_speed', { speed: 2 }],
      ['apply_effect', { effect: 'saturation', params: { saturation: 1.5 } }],
    );
    expect(missingCompoundEdits(m)).toEqual(['mute']);
    expect(completionCheckMessage(['mute'])).toContain('last 3 seconds');
  });

  it('does not treat a mute apply_effect as covering saturation', () => {
    const m = convo(
      COMPOUND_PROMPT,
      ['adjust_speed', { speed: 2 }],
      ['apply_effect', { effect: 'volume', params: { volume: 0 }, range: { start: 9, end: 12 } }],
    );
    expect(missingCompoundEdits(m)).toEqual(['saturation']);
  });

  it('flags every skipped part when the model answers with no successful edits', () => {
    const m = [{ role: 'user', content: COMPOUND_PROMPT }];
    expect(missingCompoundEdits(m)).toEqual(['speed', 'saturation', 'mute']);
  });

  it('flags a skipped speed change after saturation and mute', () => {
    const m = convo(
      COMPOUND_PROMPT,
      ['apply_effect', { effect: 'color_controls', params: { saturation: 1.4 } }],
      ['apply_effect', { effect: 'volume', params: { volume: 0 }, range: { start: 21, end: 24 } }],
    );
    expect(missingCompoundEdits(m)).toEqual(['speed']);
  });

  it('passes when speed, saturation, and a volume-0 mute all succeeded', () => {
    const m = convo(
      COMPOUND_PROMPT,
      ['adjust_speed', { speed: 2 }],
      ['apply_effect', { effect: 'saturation', params: { saturation: 1.5 } }],
      ['apply_effect', { effect: 'volume', params: { volume: 0 }, range: { start: 9, end: 12 } }],
    );
    expect(missingCompoundEdits(m)).toEqual([]);
  });

  it('counts mute_audio_track and nested apply_edits saturation', () => {
    const m = convo(
      COMPOUND_PROMPT,
      ['adjust_speed', { speed: 2 }],
      ['apply_edits', { edits: [{ op: 'adjust_saturation', saturation: 1.4 }] }],
      ['mute_audio_track', { muted: true, range: { start: 9, end: 12 } }],
    );
    expect(missingCompoundEdits(m)).toEqual([]);
  });

  it('does not count a non-zero volume change as the mute step', () => {
    const m = convo(
      COMPOUND_PROMPT,
      ['adjust_speed', { speed: 2 }],
      ['apply_effect', { effect: 'saturation', params: { saturation: 1.6 } }],
      ['apply_effect', { effect: 'volume', params: { volume: 0.5 }, range: { start: 9, end: 12 } }],
    );
    expect(missingCompoundEdits(m)).toEqual(['mute']);
  });

  it('does not treat a louder/volume-up compound request as a missing mute', () => {
    const prompt = 'Make it vertical for TikTok, add the title "SALE" in the centre, and turn the volume up.';
    const done = convo(
      prompt,
      ['resize_video_preset', { preset: '9:16' }],
      ['add_text', { text: 'SALE' }],
      ['apply_effect', { effect: 'volume', params: { volume: 1.5 } }],
    );
    expect(missingCompoundEdits(done)).toEqual([]);

    const louder = convo(
      'Make it vertical, add a title that says SALE, and make it louder.',
      ['resize_video_preset', { preset: '9:16' }],
      ['add_text', { text: 'SALE' }],
      ['adjust_audio_volume', { volume: 1.5 }],
    );
    expect(missingCompoundEdits(louder)).toEqual([]);
  });

  it('tells the model that last-N-seconds mutes use the post-speed timeline', () => {
    const { content } = buildSystemMessage({ mediaType: 'video', undoTool: true });
    expect(content).toContain('the last 3 seconds');
    expect(content).toContain('current timeline');
    expect(content).toContain('do not scale it');
    expect(WEB_COMPOUND_GUIDANCE).toContain('last 3 seconds of the new duration');
    const speed = tools.find(t => t.function.name === 'adjust_speed');
    expect(speed.function.description).toContain('last 3 seconds');
  });
});

describe('web chat recovery for the two eval failures', () => {
  const realFetch = globalThis.fetch;
  const xaiCalls = [];
  let xaiResponder = null;
  let server;
  let base;
  let token;

  const jsonResponse = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  const completion = (message) => ({ id: 'cmpl', choices: [{ index: 0, message: { role: 'assistant', ...message } }] });
  const toolCall = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });

  beforeAll(async () => {
    globalThis.fetch = vi.fn(async (url, init) => {
      if (String(url).startsWith('https://api.x.ai/')) {
        const body = JSON.parse(init.body);
        xaiCalls.push(body);
        return xaiResponder(body);
      }
      return realFetch(url, init);
    });
    const app = express();
    app.use(express.json({ limit: '10mb' }));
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
    xaiResponder = null;
    ffmpegSpy.mockClear();
    token = issueSampleAccessToken();
  });

  const post = (body) => realFetch(`${base}/api/v2/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'sample-access-token': token },
    body: JSON.stringify(body),
  });

  it('does not send clear_effect to the browser after a failed undo', async () => {
    xaiResponder = () => (xaiCalls.length === 1
      ? jsonResponse(completion({ content: null, tool_calls: [toolCall('c2', 'clear_effect', { target: { clipId: 'clip' } })] }))
      : jsonResponse(completion({ content: 'Tap the Undo button in the editor. Nothing was changed.' })));
    const res = await post({
      messages: [
        { role: 'user', content: UNDO_PROMPT },
        { role: 'assistant', content: null, tool_calls: [toolCall('c1', 'undo_last_edit', {})] },
        { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ ok: false, error: 'unsupported_on_device', executedOn: 'browser', message: 'undo_last_edit is not available in this eval' }) },
      ],
      media: { type: 'video', duration: 24, width: 1280, height: 720 },
    });
    const body = await res.json();
    expect(body.status).toBe('final');
    expect(body.message).toMatch(/undo/i);
    expect(xaiCalls).toHaveLength(2);
    expect(xaiCalls[1].messages.at(-1).content).toContain('tap the Undo button');
    expect(ffmpegSpy).not.toHaveBeenCalled();
  });

  it('forwards the first grayscale call for "Turn it black and white, then undo that change."', async () => {
    xaiResponder = () => jsonResponse(completion({
      content: null,
      tool_calls: [toolCall('c1', 'apply_effect', { target: { clipId: 'clip' }, effect: 'color_filter', params: { filter: 'black_and_white' } })],
    }));
    const res = await post({
      messages: [{ role: 'user', content: 'Turn it black and white, then undo that change.' }],
      media: { type: 'video', duration: 24, width: 1280, height: 720 },
    });
    const body = await res.json();
    expect(body.status).toBe('tool_calls');
    expect(body.toolCalls.map(call => call.name)).toEqual(['apply_effect']);
    expect(ffmpegSpy).not.toHaveBeenCalled();
  });

  it('re-prompts a compound answer that skipped the mute step', async () => {
    xaiResponder = () => (xaiCalls.length === 1
      ? jsonResponse(completion({ content: 'Done: 2x speed and more saturation.' }))
      : jsonResponse(completion({
        content: null,
        tool_calls: [toolCall('c3', 'apply_effect', { target: { clipId: 'clip' }, effect: 'volume', params: { volume: 0 }, range: { start: 9, end: 12 } })],
      })));
    const res = await post({
      messages: [
        { role: 'user', content: COMPOUND_PROMPT },
        { role: 'assistant', content: null, tool_calls: [toolCall('c1', 'adjust_speed', { speed: 2 })] },
        { role: 'tool', tool_call_id: 'c1', content: JSON.stringify({ ok: true, executedOn: 'browser', output: { duration: 12 } }) },
        { role: 'assistant', content: null, tool_calls: [toolCall('c2', 'apply_effect', { target: { clipId: 'clip' }, effect: 'saturation', params: { saturation: 1.5 } })] },
        { role: 'tool', tool_call_id: 'c2', content: JSON.stringify({ ok: true, executedOn: 'browser' }) },
      ],
      media: { type: 'video', duration: 12, width: 1280, height: 720 },
    });
    const body = await res.json();
    expect(body.status).toBe('tool_calls');
    expect(body.toolCalls.map(call => call.name)).toEqual(['apply_effect']);
    expect(xaiCalls[1].messages.at(-1).content).toContain('mute');
    expect(ffmpegSpy).not.toHaveBeenCalled();
  });
});
