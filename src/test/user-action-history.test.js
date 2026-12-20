// @vitest-environment node
// History-aware suggestion chips: action recording, classification, and the
// ranking that promotes a user's frequent + recent actions in the pill list.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import {
  CAPTION_TRANSLATE_PREFIX,
  actionScores,
  classifyToolCall,
  createUserActionHistoryStore,
  normalizeLanguage,
  pillPrimaryAction,
  rankPills,
  recordSuccessfulTurnActions,
  scorePill,
  successfulTurnActions,
} from '../server/userActionHistory.js';
import { suggestionsFor, validateSuggestionsConfig } from '../server/iosSuggestions.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = validateSuggestionsConfig(JSON.parse(readFileSync(path.join(here, '..', '..', 'config', 'ios-suggestions.json'), 'utf8')));
const VIDEO_PILLS = CONFIG.video;
const ZH_PILL = VIDEO_PILLS.find(p => p.id === 'v-captions-zh');
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 19, 12, 0, 0); // Dec 19, 2026
const ev = (action, daysAgo, extraMs = 0) => ({ action, createdAt: NOW - daysAgo * DAY - extraMs });

describe('normalizeLanguage', () => {
  it('maps Chinese variants to zh', () => {
    for (const v of ['zh', 'zh-Hans', 'zh-Hant', 'zh-CN', 'Chinese', 'Mandarin']) {
      expect(normalizeLanguage(v)).toBe('zh');
    }
  });
  it('maps names and codes, rejects junk', () => {
    expect(normalizeLanguage('Spanish')).toBe('es');
    expect(normalizeLanguage('es')).toBe('es');
    expect(normalizeLanguage('ja')).toBe('ja');
    expect(normalizeLanguage('')).toBeNull();
    expect(normalizeLanguage('auto')).toBeNull();
    expect(normalizeLanguage(42)).toBeNull();
    expect(normalizeLanguage(undefined)).toBeNull();
  });
});

describe('classifyToolCall', () => {
  it('keeps the target language for caption translation', () => {
    expect(classifyToolCall('lyric_captions', { target_language: 'zh-Hans' })).toBe('caption_translate:zh');
    expect(classifyToolCall('lyric_captions', { target_language: 'Spanish' })).toBe('caption_translate:es');
    expect(classifyToolCall('lyric_captions', { target_language: 'en', bidirectional_with: 'zh-Hant' })).toBe('caption_translate:zh');
    expect(classifyToolCall('lyric_captions', {})).toBe('lyric_captions');
    expect(classifyToolCall('generate_captions', { translate_language: 'Chinese' })).toBe('caption_translate:zh');
    expect(classifyToolCall('generate_captions', {})).toBe('generate_captions');
    expect(classifyToolCall('generate_captions', { language: 'en' })).toBe('generate_captions');
  });
  it('records plain tool names and skips reads/info tools', () => {
    expect(classifyToolCall('add_soundtrack', {})).toBe('add_soundtrack');
    expect(classifyToolCall('trim_video', { start: 0 })).toBe('trim_video');
    expect(classifyToolCall('get_project_timeline', {})).toBeNull();
    expect(classifyToolCall('list_project_assets', {})).toBeNull();
    expect(classifyToolCall('read_speech', {})).toBeNull();
    expect(classifyToolCall('not a tool!', {})).toBeNull();
    expect(classifyToolCall(null, {})).toBeNull();
  });
});

describe('successfulTurnActions', () => {
  const turn = (calls, results, userText = 'do it') => ([
    { role: 'user', content: userText },
    { role: 'assistant', content: null, tool_calls: calls },
    ...results,
  ]);
  const call = (id, name, args) => ({ id, type: 'function', function: { name, arguments: JSON.stringify(args) } });
  const result = (id, content) => ({ role: 'tool', tool_call_id: id, content: typeof content === 'string' ? content : JSON.stringify(content) });

  it('records only successful, classified actions, once per turn', () => {
    const conversation = turn(
      [call('a', 'lyric_captions', { target_language: 'zh-Hans' }), call('b', 'trim_video', {}), call('c', 'lyric_captions', { target_language: 'zh-Hans' })],
      [result('a', { ok: true }), result('b', { ok: false, error: 'invalid_arguments' }), result('c', { ok: true })],
    );
    expect(successfulTurnActions(conversation)).toEqual(['caption_translate:zh']);
  });

  it('ignores previous turns and info tools', () => {
    const conversation = [
      { role: 'user', content: 'earlier' },
      { role: 'assistant', content: null, tool_calls: [call('x', 'add_soundtrack', {})] },
      result('x', { ok: true }),
      ...turn([call('y', 'get_project_timeline', {})], [result('y', { ok: true })], 'now'),
    ];
    expect(successfulTurnActions(conversation)).toEqual([]);
  });

  it('recognizes an exact chip prompt as that chip\u2019s action', () => {
    const conversation = turn(
      [call('a', 'generate_captions', {})],
      [result('a', { ok: true })],
      ZH_PILL.prompt,
    );
    const actions = successfulTurnActions(conversation, { userText: ZH_PILL.prompt, pills: VIDEO_PILLS });
    expect(actions).toContain('caption_translate:zh');
    expect(actions).toContain('generate_captions');
  });

  it('does not recognize near-miss prompts', () => {
    const conversation = turn([call('a', 'generate_captions', {})], [result('a', { ok: true })], 'add chinese captions please');
    const actions = successfulTurnActions(conversation, { userText: 'add chinese captions please', pills: VIDEO_PILLS });
    expect(actions).toEqual(['generate_captions']);
  });
});

describe('pillPrimaryAction', () => {
  it('maps the Chinese captions pill to caption_translate:zh', () => {
    expect(pillPrimaryAction(ZH_PILL)).toBe('caption_translate:zh');
    expect(pillPrimaryAction(VIDEO_PILLS.find(p => p.id === 'v-captions'))).toBe('generate_captions');
    expect(pillPrimaryAction(VIDEO_PILLS.find(p => p.id === 'v-trim-15'))).toBe('trim_video');
  });
});

describe('user action history store', () => {
  it('records deduped actions in one batch insert', async () => {
    const calls = [];
    const store = createUserActionHistoryStore({ query: async (sql, params) => { calls.push([sql, params]); return [{}]; } });
    await expect(store.record(7, ['caption_translate:zh', 'caption_translate:zh', 'add_soundtrack'])).resolves.toBe(2);
    expect(calls).toHaveLength(1);
    expect(calls[0][1]).toEqual([[[7, 'caption_translate:zh'], [7, 'add_soundtrack']]]);
  });
  it('rejects bad input without touching the DB', async () => {
    const query = vi.fn(async () => [[]]);
    const store = createUserActionHistoryStore({ query });
    await expect(store.record(null, ['x'])).resolves.toBe(0);
    await expect(store.record(7, [])).resolves.toBe(0);
    expect(query).not.toHaveBeenCalled();
  });
  it('reads recent events newest-first and fails soft', async () => {
    const store = createUserActionHistoryStore({
      query: async () => [[
        { action: 'caption_translate:zh', created_at: new Date(NOW - DAY) },
        { action: 'add_soundtrack', created_at: '2026-12-19T04:00:00.000Z' },
      ]],
    });
    const events = await store.recent(7);
    expect(events.map(e => e.action)).toEqual(['caption_translate:zh', 'add_soundtrack']);
    expect(events[0].createdAt).toBe(NOW - DAY);
    const broken = createUserActionHistoryStore({ query: async () => { throw new Error('db down'); } });
    await expect(broken.recent(7)).resolves.toEqual([]);
    await expect(broken.record(7, ['x'])).resolves.toBe(0);
  });
  it('recordSuccessfulTurnActions never throws', () => {
    const store = { record: vi.fn(async () => 1) };
    const conversation = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'a', type: 'function', function: { name: 'add_soundtrack', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'a', content: '{"ok":true}' },
    ];
    expect(() => recordSuccessfulTurnActions(7, conversation, { store })).not.toThrow();
    expect(store.record).toHaveBeenCalledWith(7, ['add_soundtrack']);
    expect(() => recordSuccessfulTurnActions(null, conversation, { store })).not.toThrow();
    expect(() => recordSuccessfulTurnActions(7, null, { store })).not.toThrow();
  });
});

describe('ranking', () => {
  it('cold start: no history returns config order untouched', () => {
    expect(rankPills(VIDEO_PILLS, [], NOW).map(p => p.id)).toEqual(VIDEO_PILLS.map(p => p.id));
    expect(rankPills(VIDEO_PILLS, [ev('some_unrelated_action', 1)], NOW).map(p => p.id)).toEqual(VIDEO_PILLS.map(p => p.id));
  });
  it('promotes frequent + recent actions to the front, membership unchanged', () => {
    const events = [ev('trim_video', 0), ev('trim_video', 1), ev('trim_video', 2), ev('trim_video', 3)];
    const ranked = rankPills(VIDEO_PILLS, events, NOW);
    expect(ranked[0].id).toBe('v-trim-15');
    expect(ranked.map(p => p.id).sort()).toEqual(VIDEO_PILLS.map(p => p.id).sort());
    expect(ranked).toHaveLength(VIDEO_PILLS.length);
  });
  it('caps a single-day burst so steady use across days outranks it', () => {
    const burst = Array.from({ length: 20 }, (_, i) => ev('trim_video', 0, i * 1000));
    const steady = [0, 1, 2, 3, 4].flatMap(d => [ev('adjust_speed', d), ev('adjust_speed', d, 500)]);
    const scores = actionScores([...burst, ...steady], NOW);
    expect(scores.get('adjust_speed')).toBeGreaterThan(scores.get('trim_video'));
    const ranked = rankPills(VIDEO_PILLS, [...burst, ...steady], NOW);
    expect(ranked[0].id).toBe('v-slowmo'); // adjust_speed pill, config-tie with v-speed-2x broken by config order
  });
  it('decays old actions: a month-old habit loses to a fresh one', () => {
    const events = [ev('trim_video', 29), ev('trim_video', 29, 1000), ev('trim_video', 28), ev('adjust_speed', 0)];
    const ranked = rankPills(VIDEO_PILLS, events, NOW);
    expect(ranked[0].id).toBe('v-slowmo');
  });
  it('ignores events outside the 30-day window', () => {
    const ranked = rankPills(VIDEO_PILLS, [ev('trim_video', 45)], NOW);
    expect(ranked.map(p => p.id)).toEqual(VIDEO_PILLS.map(p => p.id));
  });
  it('scorePill: the Chinese pill is driven by caption_translate:zh specifically', () => {
    const zhScores = actionScores([ev('caption_translate:zh', 1), ev('caption_translate:zh', 2)], NOW);
    const esScores = actionScores([ev('caption_translate:es', 1), ev('caption_translate:es', 2)], NOW);
    expect(scorePill(ZH_PILL, zhScores)).toBeGreaterThan(0);
    expect(scorePill(ZH_PILL, esScores)).toBe(0);
  });
});

describe('acceptance: a history shaped like the requesting user\u2019s real one', () => {
  // Aggregated from production chat_interactions for the requesting user
  // (Nov 19 – Dec 19, 2026), anonymized to action/day counts only:
  // caption translation to Chinese on 18 distinct days (his steadiest
  // action by far), plain captions on 4 days, color adjustments on 4 days,
  // and a one-day soundtrack burst (Dec 19 testing) that must NOT outrank
  // the month-long caption habit.
  const events = [
    ...[1, 3, 4, 6, 8, 9, 11, 13, 14, 16, 18, 19, 21, 23, 24, 26, 28, 30].map(d => ev('caption_translate:zh', d)),
    ...[1, 5, 9, 14].map(d => ev('generate_captions', d)),
    ...[2, 6, 10, 15].map(d => ev('apply_effect', d)),
    ...Array.from({ length: 12 }, (_, i) => ev('add_soundtrack', 0, i * 60_000)),
  ];
  it('the Chinese captions pill ranks first for video', () => {
    const ranked = rankPills(VIDEO_PILLS, events, NOW);
    expect(ranked[0].id).toBe('v-captions-zh');
    expect(ranked[1].id).toBe('v-captions');
  });
  it('end to end through suggestionsFor at the user\u2019s build', () => {
    const body = suggestionsFor(CONFIG, { build: 77, media: 'video', events, now: NOW });
    expect(body[0].id).toBe('v-captions-zh');
    expect(body[0].label).toBe('Chinese captions');
    // Membership is the config list for this build — ranking only reorders.
    const anonymous = suggestionsFor(CONFIG, { build: 77, media: 'video' });
    expect(body.map(p => p.id).sort()).toEqual(anonymous.map(p => p.id).sort());
    expect(anonymous[0].id).toBe('v-captions'); // config order when no history is passed
  });
  it('web filtering (toolNames) ranks the same way', () => {
    const webTools = new Set(['generate_captions', 'lyric_captions', 'trim_video', 'add_text', 'resize_video_preset', 'adjust_speed', 'apply_effect', 'apply_color_filter', 'adjust_audio_volume']);
    const body = suggestionsFor(CONFIG, { media: 'video', toolNames: webTools, events, now: NOW });
    expect(body[0].id).toBe('v-captions-zh');
  });
});
