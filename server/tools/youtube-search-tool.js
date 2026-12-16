// YouTube search for the soundtrack flow: the chat's youtube_search tool (web profile,
// answered on the server — see src/server/v2.js) and GET /api/youtube/search both run
// through here. Uses the YouTube Data API v3 with the key from the YOUTUBE_API_KEY env
// var; without a key the feature is simply off and every caller gets a stable
// `youtube_search_not_configured` error (the chat then asks for a pasted link instead).
// Search results carry the videoId, so the pick feeds youtube_soundtrack directly —
// see docs/api/YOUTUBE_SOUNDTRACK.md.
import express from 'express';
import { apiLimiter, requireAuthenticatedUser } from '../../src/server/middleware.js';

const SEARCH_URL = 'https://www.googleapis.com/youtube/v3/search';
const VIDEOS_URL = 'https://www.googleapis.com/youtube/v3/videos';

/** Results per search: enough to choose from, small enough to keep the model focused. */
export const YOUTUBE_SEARCH_MAX_RESULTS = 8;

/** Longest query accepted (the Data API itself is not picky; this is a sanity cap). */
export const YOUTUBE_SEARCH_MAX_QUERY_CHARS = 200;

export class YouTubeSearchError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = 'YouTubeSearchError';
    this.code = code;
    this.status = status;
  }
}

const notConfigured = () => new YouTubeSearchError(
  'youtube_search_not_configured', 503, 'YouTube search is not set up on the server'
);
const searchFailed = () => new YouTubeSearchError(
  'youtube_search_failed', 502, 'YouTube search failed'
);

/** The API key: env wins, read at call time so tests and deploys can set it late. */
export function youtubeApiKey(env = process.env) {
  const key = env?.YOUTUBE_API_KEY;
  return typeof key === 'string' && key.trim() ? key.trim() : null;
}

/** Data API titles arrive HTML-escaped ("Beethoven&#39;s"); decode the common entities. */
export function decodeEntities(text) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** ISO-8601 duration from videos.list contentDetails ("PT4M13S", "PT1H2M3S") → seconds. */
export function parseIso8601Duration(text) {
  if (typeof text !== 'string') return null;
  const m = /^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?$/.exec(text);
  if (!m) return null;
  const total = Number(m[1] || 0) * 3600 + Number(m[2] || 0) * 60 + Number(m[3] || 0);
  return total > 0 ? total : null;
}

/**
 * Search YouTube for videos. Resolves a trimmed list:
 * [{ videoId, title, channel, durationSeconds|null, thumbnail|null, url }].
 * Throws YouTubeSearchError with a stable `code` for every expected failure.
 * `deps`: { fetch, apiKey, env, maxResults } — fetch defaults to the global one.
 */
export async function searchYouTubeVideos(query, deps = {}) {
  const doFetch = deps.fetch ?? globalThis.fetch;
  const apiKey = deps.apiKey ?? youtubeApiKey(deps.env ?? process.env);
  const maxResults = Math.min(
    YOUTUBE_SEARCH_MAX_RESULTS,
    Math.max(1, Math.floor(deps.maxResults ?? YOUTUBE_SEARCH_MAX_RESULTS) || YOUTUBE_SEARCH_MAX_RESULTS)
  );
  const q = typeof query === 'string' ? query.trim() : '';
  if (!q) {
    throw new YouTubeSearchError('invalid_youtube_query', 400, 'A search query is required');
  }
  if (q.length > YOUTUBE_SEARCH_MAX_QUERY_CHARS) {
    throw new YouTubeSearchError('invalid_youtube_query', 400, 'That search query is too long');
  }
  if (!apiKey) throw notConfigured();
  if (typeof doFetch !== 'function') throw searchFailed();

  const searchParams = new URLSearchParams({
    part: 'snippet', type: 'video', maxResults: String(maxResults), q, key: apiKey,
  });
  let searchData;
  try {
    const res = await doFetch(`${SEARCH_URL}?${searchParams}`);
    if (!res?.ok) throw searchFailed();
    searchData = await res.json();
  } catch (e) {
    if (e instanceof YouTubeSearchError) throw e;
    throw searchFailed();
  }

  const items = Array.isArray(searchData?.items) ? searchData.items : [];
  const results = [];
  for (const item of items) {
    const videoId = item?.id?.videoId;
    if (typeof videoId !== 'string' || !videoId) continue;
    const snippet = item?.snippet || {};
    const thumbs = snippet.thumbnails || {};
    const thumb = thumbs.medium?.url || thumbs.default?.url || null;
    results.push({
      videoId,
      title: decodeEntities(snippet.title || ''),
      channel: decodeEntities(snippet.channelTitle || ''),
      durationSeconds: null,
      thumbnail: typeof thumb === 'string' ? thumb : null,
      url: `https://www.youtube.com/watch?v=${videoId}`,
    });
  }
  if (!results.length) return results;

  // Durations are one extra videos.list call for the whole page (1 quota unit):
  // the chat needs them to judge the 10-minute soundtrack cap before picking.
  try {
    const videosParams = new URLSearchParams({
      part: 'contentDetails', id: results.map(r => r.videoId).join(','), key: apiKey,
    });
    const res = await doFetch(`${VIDEOS_URL}?${videosParams}`);
    if (res?.ok) {
      const videosData = await res.json();
      const byId = new Map();
      for (const v of Array.isArray(videosData?.items) ? videosData.items : []) {
        if (typeof v?.id === 'string') byId.set(v.id, parseIso8601Duration(v?.contentDetails?.duration));
      }
      for (const r of results) r.durationSeconds = byId.get(r.videoId) ?? null;
    }
  } catch { /* durations stay null; titles/channels are the essential part */ }

  return results;
}

/** Error body for a failed search: the codebase shape { error, code }. */
export function youtubeSearchErrorBody(err) {
  if (err instanceof YouTubeSearchError) {
    return { status: err.status, body: { error: err.message, code: err.code } };
  }
  return { status: 500, body: { error: 'YouTube search failed', code: 'youtube_search_failed' } };
}

export const youtubeSearchRouter = express.Router();

// Search is a read-only lookup behind the same session auth as the rest of the API;
// it is NOT inference-gated (the chat turn that may call it already passed that chain).
youtubeSearchRouter.get('/api/youtube/search', apiLimiter, requireAuthenticatedUser, async (req, res) => {
  try {
    const results = await searchYouTubeVideos(req.query?.q);
    return res.json({ results });
  } catch (e) {
    const { status, body } = youtubeSearchErrorBody(e);
    if (status >= 500 && !(e instanceof YouTubeSearchError)) console.error('youtube search error:', e);
    return res.status(status).json(body);
  }
});
