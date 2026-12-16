// YouTube search (Data API v3) behind the chat's youtube_search tool and
// GET /api/youtube/search: the upstream API is mocked — no network, no real key.
// Pins the not-configured contract (no YOUTUBE_API_KEY → stable 503 code), the
// trimmed result shape the soundtrack flow consumes (videoId + url + duration),
// and the web wiring (offered for video, not photos; the shared iOS schema in
// src/tools.js does NOT gain the web-only range parameter).
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  searchYouTubeVideos,
  youtubeSearchErrorBody,
  parseIso8601Duration,
  decodeEntities,
  YouTubeSearchError,
  YOUTUBE_SEARCH_MAX_RESULTS,
} from '../../server/tools/youtube-search-tool.js';
import { webToolsFor, WEB_PROFILE, YOUTUBE_SEARCH_TOOL_NAME } from '../server/v2.js';
import { tools } from '../tools.js';

const SEARCH_PAGE = {
  items: [
    {
      id: { videoId: 'n3EiRynr1Us' },
      snippet: {
        title: 'Beethoven: Symphony No. 5, First movement (Benjamin Zander)',
        channelTitle: 'Boston Philharmonic',
        thumbnails: { medium: { url: 'https://i.ytimg.com/vi/n3EiRynr1Us/mqdefault.jpg' } },
      },
    },
    {
      id: { videoId: '_4IRMYuE1hI' },
      snippet: {
        title: 'Beethoven&#39;s 5th Symphony &amp; more',
        channelTitle: 'castout888',
        thumbnails: { default: { url: 'https://i.ytimg.com/vi/_4IRMYuE1hI/default.jpg' } },
      },
    },
    { id: { kind: 'youtube#channel' }, snippet: { title: 'not a video', channelTitle: 'x' } },
  ],
};

const VIDEOS_PAGE = {
  items: [
    { id: 'n3EiRynr1Us', contentDetails: { duration: 'PT7M58S' } },
    { id: '_4IRMYuE1hI', contentDetails: { duration: 'PT33M1S' } },
  ],
};

function mockFetch({ searchOk = true, videosOk = true } = {}) {
  const calls = [];
  const fn = vi.fn(async (url) => {
    calls.push(String(url));
    if (String(url).includes('/youtube/v3/search')) {
      return { ok: searchOk, status: searchOk ? 200 : 403, json: async () => SEARCH_PAGE };
    }
    if (String(url).includes('/youtube/v3/videos')) {
      return { ok: videosOk, status: videosOk ? 200 : 500, json: async () => VIDEOS_PAGE };
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  return { fn, calls };
}

describe('parseIso8601Duration', () => {
  it('parses the contentDetails shapes', () => {
    expect(parseIso8601Duration('PT4M13S')).toBe(253);
    expect(parseIso8601Duration('PT1H2M3S')).toBe(3723);
    expect(parseIso8601Duration('PT45S')).toBe(45);
    expect(parseIso8601Duration('PT2H')).toBe(7200);
    expect(parseIso8601Duration('P0D')).toBeNull();
    expect(parseIso8601Duration('PT0S')).toBeNull();
    expect(parseIso8601Duration('nonsense')).toBeNull();
    expect(parseIso8601Duration(undefined)).toBeNull();
  });
});

describe('decodeEntities', () => {
  it('decodes the entities the Data API emits', () => {
    expect(decodeEntities('Beethoven&#39;s &amp; &quot;Fate&quot;')).toBe('Beethoven\'s & "Fate"');
    expect(decodeEntities('plain')).toBe('plain');
    expect(decodeEntities(undefined)).toBe('');
  });
});

describe('searchYouTubeVideos', () => {
  it('requires a query', async () => {
    for (const q of ['', '   ', undefined, 42]) {
      await expect(searchYouTubeVideos(q, { apiKey: 'K', fetch: mockFetch().fn }))
        .rejects.toMatchObject({ code: 'invalid_youtube_query', status: 400 });
    }
  });

  it('fails with the stable not-configured code when no key is available', async () => {
    const { fn, calls } = mockFetch();
    await expect(searchYouTubeVideos('beethoven', { env: {}, fetch: fn }))
      .rejects.toBeInstanceOf(YouTubeSearchError);
    await expect(searchYouTubeVideos('beethoven', { env: {}, fetch: fn }))
      .rejects.toMatchObject({ code: 'youtube_search_not_configured', status: 503 });
    expect(calls).toHaveLength(0);
  });

  it('returns trimmed results with durations, decoded titles and soundtrack-ready urls', async () => {
    const { fn, calls } = mockFetch();
    const results = await searchYouTubeVideos('Beethoven 5th symphony', { apiKey: 'TESTKEY', fetch: fn });
    expect(results).toHaveLength(2);
    expect(results[0]).toEqual({
      videoId: 'n3EiRynr1Us',
      title: 'Beethoven: Symphony No. 5, First movement (Benjamin Zander)',
      channel: 'Boston Philharmonic',
      durationSeconds: 478,
      thumbnail: 'https://i.ytimg.com/vi/n3EiRynr1Us/mqdefault.jpg',
      url: 'https://www.youtube.com/watch?v=n3EiRynr1Us',
    });
    expect(results[1].title).toBe("Beethoven's 5th Symphony & more");
    expect(results[1].durationSeconds).toBe(1981);
    expect(calls[0]).toContain('part=snippet');
    expect(calls[0]).toContain('type=video');
    expect(calls[0]).toContain('key=TESTKEY');
    expect(calls[1]).toContain('part=contentDetails');
    expect(calls[1]).toContain('id=n3EiRynr1Us%2C_4IRMYuE1hI');
    expect(YOUTUBE_SEARCH_MAX_RESULTS).toBe(8);
  });

  it('maps an upstream failure to youtube_search_failed', async () => {
    const { fn } = mockFetch({ searchOk: false });
    await expect(searchYouTubeVideos('x', { apiKey: 'K', fetch: fn }))
      .rejects.toMatchObject({ code: 'youtube_search_failed', status: 502 });
  });

  it('still returns results when the durations call fails', async () => {
    const { fn } = mockFetch({ videosOk: false });
    const results = await searchYouTubeVideos('x', { apiKey: 'K', fetch: fn });
    expect(results).toHaveLength(2);
    expect(results[0].durationSeconds).toBeNull();
  });
});

describe('youtubeSearchErrorBody', () => {
  it('uses the codebase error shape', () => {
    expect(youtubeSearchErrorBody(new YouTubeSearchError('youtube_search_not_configured', 503, 'nope')))
      .toEqual({ status: 503, body: { error: 'nope', code: 'youtube_search_not_configured' } });
    expect(youtubeSearchErrorBody(new Error('boom')))
      .toEqual({ status: 500, body: { error: 'YouTube search failed', code: 'youtube_search_failed' } });
  });
});

describe('web wiring', () => {
  const savedKey = process.env.YOUTUBE_API_KEY;
  afterEach(() => {
    if (savedKey === undefined) delete process.env.YOUTUBE_API_KEY;
    else process.env.YOUTUBE_API_KEY = savedKey;
  });

  it('offers youtube_search for video and audio chats, never for photos', () => {
    for (const mediaType of ['video', 'audio', undefined]) {
      expect(webToolsFor({ mediaType }).map(t => t.function.name)).toContain(YOUTUBE_SEARCH_TOOL_NAME);
    }
    expect(webToolsFor({ mediaType: 'image' }).map(t => t.function.name)).not.toContain(YOUTUBE_SEARCH_TOOL_NAME);
  });

  it('the web youtube_soundtrack copy gains duration_seconds; the shared definition does not', () => {
    const webTool = webToolsFor({ mediaType: 'video' }).find(t => t.function.name === 'youtube_soundtrack');
    expect(webTool.function.parameters.properties.duration_seconds).toMatchObject({ type: 'number', maximum: 600 });
    expect(webTool.function.description).toMatch(/duration_seconds/);
    const sharedTool = tools.find(t => t.function.name === 'youtube_soundtrack');
    expect(sharedTool.function.parameters.properties).not.toHaveProperty('duration_seconds');
  });

  it('the profile answers youtube_search on the server (not configured without a key)', async () => {
    delete process.env.YOUTUBE_API_KEY;
    await expect(WEB_PROFILE.serverTools[YOUTUBE_SEARCH_TOOL_NAME]({ query: 'beethoven' }))
      .rejects.toMatchObject({ code: 'youtube_search_not_configured' });
  });
});
