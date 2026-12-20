// Per-user recent-action history for suggestion chips (issue #187 follow-up:
// "make the auto suggestion box based somewhat on user recent history").
//
// What this is: the chat flow records the actions a signed-in user actually
// completes (a caption translation to Chinese, a soundtrack add, a trim…),
// and the suggestion endpoints reorder the existing config pills so the
// user's frequent + recent actions come first. History only REORDERS the
// pill list the config already produces — it never adds or removes pills,
// and a user with no history gets exactly the config order (cold start =
// today's behavior).
//
// Privacy: rows are (user_id, action, created_at) only. An action is a tool
// name or a coarse intent key like `caption_translate:zh` (tool + target
// language). No prompt text, no media, no project content is stored.
//
// Ranking rule (documented so it can be tuned in one place):
//   - Window: the last HISTORY_WINDOW_DAYS days of history.
//   - Each recorded turn contributes its actions once (turn-level dedupe).
//   - Per action per UTC day at most PER_DAY_CAP events count, so one long
//     testing session cannot outrank weeks of steady use.
//   - An event's weight decays with a DECAY_HALF_LIFE_DAYS half-life.
//   - Pill score = the decayed score of the actions that pill stands for
//     (see scorePill). Pills with score > 0 sort first by score (ties keep
//     config order); the rest follow in config order.

import { getPool } from '../db.js';
import { INFO_TOOLS, parseToolResult, toolRoundsInTurn } from './clientExecution.js';

export const HISTORY_WINDOW_DAYS = 30;
export const DECAY_HALF_LIFE_DAYS = 7;
export const PER_DAY_CAP = 3;
export const MAX_RECENT_EVENTS = 1000;

export const CHINESE_CAPTIONS_PILL_ID = 'v-captions-zh';
export const CAPTION_TRANSLATE_PREFIX = 'caption_translate:';

const LANGUAGE_NAMES = {
  chinese: 'zh', mandarin: 'zh', cantonese: 'zh',
  spanish: 'es', japanese: 'ja', korean: 'ko', french: 'fr', german: 'de',
  english: 'en', portuguese: 'pt', italian: 'it', russian: 'ru', hindi: 'hi',
  arabic: 'ar', vietnamese: 'vi', thai: 'th', indonesian: 'id', dutch: 'nl',
  polish: 'pl', turkish: 'tr', ukrainian: 'uk', swedish: 'sv',
};

/** "zh-Hans" / "Chinese" / "es" → a primary language code ("zh", "es"), or null. */
export function normalizeLanguage(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  if (!v) return null;
  if (LANGUAGE_NAMES[v]) return LANGUAGE_NAMES[v];
  const primary = v.split(/[-_]/)[0];
  if (primary === 'zh') return 'zh';
  return /^[a-z]{2,3}$/.test(primary) ? primary : null;
}

/**
 * The history action for one tool call, or null when the call is not a
 * user-facing action worth remembering (reads/info tools, unknown shapes).
 * Caption translation keeps its target language: that is what distinguishes
 * the "Chinese captions" habit from captioning in general.
 */
export function classifyToolCall(name, args = {}) {
  if (typeof name !== 'string' || !/^[a-z0-9_]+$/.test(name)) return null;
  if (INFO_TOOLS.has(name)) return null;
  const a = args && typeof args === 'object' ? args : {};
  if (name === 'lyric_captions') {
    const langs = [a.target_language, a.bidirectional_with].map(normalizeLanguage).filter(Boolean);
    if (langs.includes('zh')) return `${CAPTION_TRANSLATE_PREFIX}zh`;
    if (langs.length) return `${CAPTION_TRANSLATE_PREFIX}${langs[0]}`;
    return 'lyric_captions';
  }
  if (name === 'generate_captions') {
    const translated = normalizeLanguage(a.translate_language);
    if (translated) return `${CAPTION_TRANSLATE_PREFIX}${translated}`;
    return 'generate_captions';
  }
  return name;
}

/** The action a suggestion pill stands for, for chip-tap recognition. */
export function pillPrimaryAction(pill) {
  if (!pill || typeof pill !== 'object') return null;
  if (pill.id === CHINESE_CAPTIONS_PILL_ID) return `${CAPTION_TRANSLATE_PREFIX}zh`;
  for (const tool of pill.tools || []) {
    const action = classifyToolCall(tool, {});
    if (action) return action;
  }
  return null;
}

function parseCallArguments(call) {
  const raw = call?.function?.arguments ?? call?.arguments;
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Actions completed in the current turn of a client-execution conversation:
 * one entry per distinct action whose tool result came back `ok: true`,
 * plus the recognized chip action when the user's message is exactly a
 * known pill prompt (a chip tap — or the user typing the same words).
 * Callers gate this on the turn having completed (≥1 ok result), so a chip
 * tap that only produced a clarifying question records nothing.
 */
export function successfulTurnActions(conversation, { userText = '', pills = [] } = {}) {
  const actions = new Set();
  for (const round of toolRoundsInTurn(conversation || [])) {
    const callsById = new Map(round.calls.map(call => [call.id, call]));
    for (const resultMessage of round.results) {
      if (parseToolResult(resultMessage?.content)?.ok !== true) continue;
      const call = callsById.get(resultMessage.tool_call_id);
      const action = call ? classifyToolCall(call.function?.name ?? call.name, parseCallArguments(call)) : null;
      if (action) actions.add(action);
    }
  }
  const text = typeof userText === 'string' ? userText.trim().replace(/\s+/g, ' ') : '';
  if (text) {
    for (const pill of pills) {
      if (typeof pill?.prompt === 'string' && pill.prompt.trim().replace(/\s+/g, ' ') === text) {
        const action = pillPrimaryAction(pill);
        if (action) actions.add(action);
        break;
      }
    }
  }
  return [...actions];
}

// ─── Store ──────────────────────────────────────────────────────────────────

/**
 * MySQL-backed store (table created by initDatabase in src/db.js).
 * `query` is injectable for tests. Every method fails soft: personalization
 * must never break chat or suggestions, so errors are logged, not thrown.
 */
export function createUserActionHistoryStore({ query } = {}) {
  const run = query || ((sql, params) => getPool().query(sql, params));
  return {
    async record(userId, actions) {
      if (!Number.isSafeInteger(userId) || userId <= 0 || !Array.isArray(actions) || !actions.length) return 0;
      const clean = [...new Set(actions.filter(a => typeof a === 'string' && a.length > 0 && a.length <= 64))];
      if (!clean.length) return 0;
      try {
        await run('INSERT INTO user_action_history (user_id, action) VALUES ?', [clean.map(a => [userId, a])]);
        return clean.length;
      } catch (error) {
        console.error('Failed to record user action history:', error.message);
        return 0;
      }
    },
    /** Newest first: [{ action, createdAt }] within the ranking window. */
    async recent(userId, { days = HISTORY_WINDOW_DAYS, limit = MAX_RECENT_EVENTS } = {}) {
      if (!Number.isSafeInteger(userId) || userId <= 0) return [];
      try {
        const [rows] = await run(
          'SELECT action, created_at FROM user_action_history WHERE user_id = ? AND created_at >= (NOW() - INTERVAL ? DAY) ORDER BY created_at DESC LIMIT ?',
          [userId, days, limit],
        );
        return (rows || []).map(r => ({
          action: r.action,
          createdAt: r.created_at instanceof Date ? r.created_at.getTime() : new Date(r.created_at).getTime(),
        })).filter(e => typeof e.action === 'string' && Number.isFinite(e.createdAt));
      } catch (error) {
        console.error('Failed to read user action history:', error.message);
        return [];
      }
    },
  };
}

export const userActionHistoryStore = createUserActionHistoryStore();

/**
 * Fire-and-forget recording for the chat flow, in the spirit of
 * enqueueChatInteraction: synchronous classification, async insert, and it
 * never throws into request handling.
 */
export function recordSuccessfulTurnActions(userId, conversation, { userText = '', pills = [], store = userActionHistoryStore } = {}) {
  try {
    if (!Number.isSafeInteger(userId) || userId <= 0) return;
    const actions = successfulTurnActions(conversation, { userText, pills });
    if (!actions.length) return;
    void store.record(userId, actions);
  } catch (error) {
    console.error('Failed to record user action history:', error.message);
  }
}

// ─── Ranking ────────────────────────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Decayed per-action scores from history events ([{ action, createdAt }]).
 * Per action per UTC day only the PER_DAY_CAP most recent events count.
 */
export function actionScores(events, now = Date.now()) {
  const byActionDay = new Map(); // `${action}\n${utcDay}` → [createdAt, ...]
  for (const event of events || []) {
    if (!event || typeof event.action !== 'string' || !Number.isFinite(event.createdAt)) continue;
    const ageMs = now - event.createdAt;
    if (ageMs < -DAY_MS || ageMs > HISTORY_WINDOW_DAYS * DAY_MS) continue;
    const day = new Date(event.createdAt).toISOString().slice(0, 10);
    const key = `${event.action}\n${day}`;
    const list = byActionDay.get(key) || [];
    list.push(event.createdAt);
    byActionDay.set(key, list);
  }
  const scores = new Map();
  for (const [key, times] of byActionDay) {
    const action = key.slice(0, key.indexOf('\n'));
    times.sort((a, b) => b - a);
    let sum = scores.get(action) || 0;
    for (const t of times.slice(0, PER_DAY_CAP)) {
      const ageDays = Math.max(0, (now - t) / DAY_MS);
      sum += 2 ** (-ageDays / DECAY_HALF_LIFE_DAYS);
    }
    scores.set(action, sum);
  }
  return scores;
}

/**
 * How much a pill is boosted by the user's history. A pill stands for the
 * tools it can fire; the Chinese-captions pill stands specifically for
 * caption translation INTO Chinese, and the plain Captions pill gets a
 * smaller share of translation activity (a user who translates captions
 * also captions).
 */
export function scorePill(pill, scores) {
  if (!pill || !scores || scores.size === 0) return 0;
  if (pill.id === CHINESE_CAPTIONS_PILL_ID) {
    return (scores.get(`${CAPTION_TRANSLATE_PREFIX}zh`) || 0) + 0.5 * (scores.get('lyric_captions') || 0);
  }
  let score = 0;
  let translationShare = 0;
  for (const [action, value] of scores) {
    if (action.startsWith(CAPTION_TRANSLATE_PREFIX)) translationShare += value;
  }
  for (const tool of pill.tools || []) {
    if (INFO_TOOLS.has(tool)) continue;
    if (tool === 'generate_captions') {
      score += (scores.get('generate_captions') || 0) + 0.34 * translationShare;
    } else if (tool !== 'lyric_captions') {
      score += scores.get(tool) || 0;
    }
  }
  return score;
}

/**
 * Reorder pills by the user's history: boosted pills first (score desc,
 * config order breaks ties), the rest in config order. The list itself —
 * membership and length — is exactly what the config produced, so a cold
 * start (no events) returns the input order untouched.
 */
export function rankPills(pills, events, now = Date.now()) {
  const list = Array.isArray(pills) ? pills : [];
  if (!list.length || !Array.isArray(events) || !events.length) return [...list];
  const scores = actionScores(events, now);
  if (!scores.size) return [...list];
  const decorated = list.map((pill, index) => ({ pill, index, score: scorePill(pill, scores) }));
  const boosted = decorated.filter(d => d.score > 0).sort((a, b) => (b.score - a.score) || (a.index - b.index));
  if (!boosted.length) return [...list];
  const rest = decorated.filter(d => d.score <= 0);
  return [...boosted, ...rest].map(d => d.pill);
}
