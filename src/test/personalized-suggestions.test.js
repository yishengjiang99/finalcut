// @vitest-environment node
// Personalized suggestion endpoints: GET /api/ios/suggestions with an
// optional Bearer identity, and the web tool-filtering mode of
// suggestionsFor used by GET /api/v2/suggestions.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import {
  createIosSuggestionsRouter,
  createSuggestionsStore,
  suggestionsFor,
  validateSuggestionsConfig,
} from '../server/iosSuggestions.js';
import { readFileSync } from 'fs';
import { fileURLToPath } from 'url';

const here = path.dirname(fileURLToPath(import.meta.url));
const CONFIG = validateSuggestionsConfig(JSON.parse(readFileSync(path.join(here, '..', '..', 'config', 'ios-suggestions.json'), 'utf8')));
const DAY = 24 * 60 * 60 * 1000;
const noLimit = (req, res, next) => next();
const ids = (body) => body.suggestions.map(s => s.id);

const tmp = mkdtempSync(path.join(os.tmpdir(), 'personalized-suggestions-'));
const logger = { warn: vi.fn() };
let server;
let base;

// A user whose history is heavy on Chinese caption translation.
const zhEvents = [1, 3, 4, 6, 8].map(d => ({ action: 'caption_translate:zh', createdAt: Date.now() - d * DAY }));

beforeAll(async () => {
  const app = express();
  app.use(createIosSuggestionsRouter({
    store: createSuggestionsStore({ checkIntervalMs: 0, logger }),
    limiter: noLimit,
    historyStore: {
      recent: async (userId) => (userId === 7 ? zhEvents : []),
    },
    resolveBearerUser: async (req) => (req.headers.authorization === 'Bearer good-token' ? { id: 7 } : null),
  }));
  await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}`;
});

afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(tmp, { recursive: true, force: true });
});

describe('GET /api/ios/suggestions personalization', () => {
  it('anonymous callers get config order and a public cache header', async () => {
    const res = await fetch(`${base}/api/ios/suggestions?build=77&media=video`);
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('public');
    const body = await res.json();
    expect(ids(body)).toEqual(ids({ suggestions: suggestionsFor(CONFIG, { build: 77, media: 'video' }) }));
    expect(body.suggestions[0].id).toBe('v-captions');
  });

  it('an invalid token is ignored, never a 401', async () => {
    const res = await fetch(`${base}/api/ios/suggestions?build=77&media=video`, { headers: { authorization: 'Bearer wrong' } });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.suggestions[0].id).toBe('v-captions');
  });

  it('a valid Bearer user gets history order and a private cache header', async () => {
    const res = await fetch(`${base}/api/ios/suggestions?build=77&media=video`, { headers: { authorization: 'Bearer good-token' } });
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toContain('private');
    const body = await res.json();
    expect(body.suggestions[0].id).toBe('v-captions-zh');
    // Same membership as the anonymous response — only the order changed.
    const anon = await (await fetch(`${base}/api/ios/suggestions?build=77&media=video`)).json();
    expect(ids(body).sort()).toEqual(ids(anon).sort());
  });

  it('a user with no history gets config order', async () => {
    const app2 = express();
    app2.use(createIosSuggestionsRouter({
      store: createSuggestionsStore({ checkIntervalMs: 0, logger }),
      limiter: noLimit,
      historyStore: { recent: async () => [] },
      resolveBearerUser: async () => ({ id: 42 }),
    }));
    const srv = await new Promise((resolve) => { const s = app2.listen(0, '127.0.0.1', () => resolve(s)); });
    try {
      const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/ios/suggestions?build=77&media=video`, { headers: { authorization: 'Bearer x' } });
      const body = await res.json();
      expect(body.suggestions[0].id).toBe('v-captions');
      expect(res.headers.get('cache-control')).toContain('public');
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});

describe('pinChineseCaptionsSecond (web starter row)', () => {
  it('moves the Chinese captions pill back to second when ranking pushed it down', async () => {
    const { pinChineseCaptionsSecond } = await import('../server/v2.js');
    // A ranked order where two boosted pills outrank the catalog pair: the
    // starter row would show neither caption chip's catalog seat.
    const ranked = ['v-vertical', 'v-trim-15', 'v-captions', 'v-captions-zh', 'v-title']
      .map(id => ({ id }));
    const pinned = pinChineseCaptionsSecond(ranked);
    expect(pinned.map(p => p.id)).toEqual(['v-vertical', 'v-captions-zh', 'v-trim-15', 'v-captions', 'v-title']);
    // Membership is unchanged — only the pill's position moved.
    expect(pinned.map(p => p.id).sort()).toEqual(ranked.map(p => p.id).sort());
  });

  it('leaves lists already in catalog order, photo lists, and empty lists untouched', async () => {
    const { pinChineseCaptionsSecond } = await import('../server/v2.js');
    const ordered = [{ id: 'v-captions' }, { id: 'v-captions-zh' }, { id: 'v-trim-15' }];
    expect(pinChineseCaptionsSecond(ordered).map(p => p.id)).toEqual(['v-captions', 'v-captions-zh', 'v-trim-15']);
    const photo = [{ id: 'p-bw' }, { id: 'p-brighten' }];
    expect(pinChineseCaptionsSecond(photo).map(p => p.id)).toEqual(['p-bw', 'p-brighten']);
    expect(pinChineseCaptionsSecond([])).toEqual([]);
  });
});

describe('suggestionsFor web mode (toolNames)', () => {
  it('filters by the given tool set and ignores iOS build bounds', () => {
    const onlyCaptions = new Set(['generate_captions']);
    const body = suggestionsFor(CONFIG, { media: 'video', toolNames: onlyCaptions });
    expect(body.map(p => p.id)).toEqual(['v-captions']);
    // lyric_captions alone unlocks the Chinese pill even though its config
    // entry carries an iOS minBuild — build bounds do not apply to the web.
    const lyricOnly = new Set(['lyric_captions']);
    expect(suggestionsFor(CONFIG, { media: 'video', toolNames: lyricOnly }).map(p => p.id)).toEqual(['v-captions-zh']);
  });
});
