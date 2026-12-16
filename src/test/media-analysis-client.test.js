// @vitest-environment node
// Web executor for analyze_media / search_media (src/mediaAnalysisClient.js):
// fingerprint parity with the server, the summary form (no transcript text),
// consent, the session cache, and the jobs-API request shapes — all with the
// browser seams (fetch / poll / consent) replaced. The full loop against the
// real server modules lives in media-analysis-web-e2e.test.js.
import { describe, it, expect, vi } from 'vitest';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import {
  fingerprintBytes,
  summarizeIndex,
  formatAnalyzeSummary,
  formatSearchResults,
  createMediaAnalysisExecutor,
  MEDIA_ANALYSIS_FEATURES,
  VISION_FEATURE_NAMES,
} from '../mediaAnalysisClient.js';
import { fingerprintFile } from '../server/mediaAnalysis.js';
import { buildMediaIndex, MEDIA_FEATURES, VISION_FEATURES } from '../server/mediaIndex.js';

function patternedBytes(n) {
  const bytes = new Uint8Array(n);
  let x = 42;
  for (let i = 0; i < n; i += 1) {
    x = (x * 1103515245 + 12345) & 0x7fffffff;
    bytes[i] = x & 0xff;
  }
  return bytes;
}

describe('fingerprintBytes (server parity)', () => {
  it.each([0, 1000, 1024 * 1024, 1024 * 1024 + 500_000, 3 * 1024 * 1024 + 7])(
    'matches fingerprintFile for a %i-byte file',
    async (size) => {
      const bytes = patternedBytes(size);
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'fp-parity-'));
      const file = path.join(dir, 'clip.bin');
      try {
        await fs.writeFile(file, bytes);
        expect(await fingerprintBytes(bytes)).toBe(await fingerprintFile(file));
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );

  it('changes when the bytes change', async () => {
    const a = patternedBytes(2048);
    const b = patternedBytes(2048);
    b[100] ^= 0xff;
    expect(await fingerprintBytes(a)).not.toBe(await fingerprintBytes(b));
  });
});

function sampleIndex() {
  return buildMediaIndex({
    assetId: 'asset_fixture',
    fingerprint: 'b'.repeat(64),
    durationSeconds: 9,
    hasAudio: true,
    status: 'partial',
    features: {
      scenes: { status: 'complete' },
      silence: { status: 'complete' },
      loudness: { status: 'failed', detail: 'loudness pass produced no measurements' },
      transcript: { status: 'complete' },
    },
    shots: [
      { start: 0, end: 5, confidence: 1, provenance: 'ffmpeg-scdet' },
      { start: 5, end: 9, confidence: 0.4, provenance: 'ffmpeg-scdet' },
    ],
    silences: [{ start: 6, end: 7.5, confidence: 1, provenance: 'ffmpeg-silencedetect' }],
    loudness: null,
    transcript: [{ start: 2, end: 4, text: 'the secret summit words', confidence: null, provenance: 'supplied-transcript' }],
  });
}

describe('summarizeIndex', () => {
  it('keeps counts and statuses only — no transcript text anywhere', () => {
    const summary = summarizeIndex(sampleIndex());
    expect(summary.counts).toEqual({ shots: 2, silences: 1, blackSegments: 0, transcriptSegments: 1 });
    expect(summary.features.loudness).toBe('failed');
    expect(JSON.stringify(summary)).not.toContain('secret summit');
    expect(summary.featureDetails.loudness).toContain('no measurements');
  });

  it('carries the measured silence intervals (mirrors the server summary)', () => {
    const summary = summarizeIndex(sampleIndex());
    expect(summary.silenceIntervals).toEqual([{ start: 6, end: 7.5 }]);
  });

  it('carries black-segment counts and intervals when the index has them', () => {
    const index = buildMediaIndex({
      assetId: 'asset_black', fingerprint: 'c'.repeat(64), durationSeconds: 12, hasAudio: true,
      status: 'complete',
      features: { black: { status: 'complete' } },
      blackSegments: [{ start: 8, end: 14, confidence: 1, provenance: 'ffmpeg-blackdetect' }],
    });
    const summary = summarizeIndex(index);
    expect(summary.counts.blackSegments).toBe(1);
    expect(summary.blackIntervals).toEqual([{ start: 8, end: 14 }]);
    expect(formatAnalyzeSummary(summary)).toContain('Black at 8–14s.');
  });

  it('returns null for non-indexes', () => {
    expect(summarizeIndex(null)).toBeNull();
    expect(summarizeIndex('nope')).toBeNull();
  });
});

describe('formatAnalyzeSummary / formatSearchResults', () => {
  it('summarizes an analysis in one bounded sentence block', () => {
    const text = formatAnalyzeSummary(summarizeIndex(sampleIndex()), 'clip A');
    expect(text).toContain('"clip A" analyzed on the server: partial.');
    expect(text).toContain('2 shots, 1 silences, 0 black segments, 1 transcript segments.');
    expect(text).toContain('Silence at 6–7.5s.');
    expect(text).toContain('loudness failed');
    expect(text).toContain('loudness pass produced no measurements');
    expect(text).toContain('faces skipped');
    expect(text).toContain('horizon skipped');
    expect(text.length).toBeLessThan(600);
  });

  it('quotes animal names and visual labels the same way it quotes speech', () => {
    const text = formatSearchResults({
      ok: true,
      total: 1,
      results: [{ evidenceId: 'ev_dog', kind: 'animals', start: 2, end: 5.5, text: 'Dog', rationale: 'Animal name matches "dog".' }],
    }, 'clip A');
    expect(text).toContain('animals "Dog"');
    expect(text).toContain('2–5.5s');
  });

  it('keeps the client feature lists aligned with the server schema', () => {
    expect([...MEDIA_ANALYSIS_FEATURES, ...VISION_FEATURE_NAMES]).toEqual([...MEDIA_FEATURES]);
    expect([...VISION_FEATURE_NAMES]).toEqual([...VISION_FEATURES]);
  });

  it('formats hits with evidence IDs and a paging note, and zero hits plainly', () => {
    const body = {
      ok: true, total: 3, nextCursor: 'cur123',
      results: [
        { evidenceId: 'ev_aaa', kind: 'transcript', start: 2, end: 4, text: 'the secret summit words', rationale: 'Transcript segment.' },
        { evidenceId: 'ev_bbb', kind: 'scene', start: 5, end: 9, rationale: 'Shot 2: a scene change starts here.' },
      ],
    };
    const text = formatSearchResults(body, 'clip A');
    expect(text).toContain('Found 3 moments');
    expect(text).toContain('ev_aaa');
    expect(text).toContain('2–4s');
    expect(text).toContain('cursor "cur123"');
    expect(formatSearchResults({ ok: true, total: 0, results: [] }, 'clip A')).toContain('0 results');
  });
});

const SUMMARY = {
  assetId: 'asset_fixture', durationSeconds: 9, hasAudio: true, range: null,
  status: 'complete', truncated: false,
  features: { scenes: 'complete', silence: 'complete', loudness: 'complete', transcript: 'complete' },
  counts: { shots: 2, silences: 1, transcriptSegments: 1 },
  loudness: { integratedLufs: -16.2, truePeakDbtp: -1.1, loudnessRangeLu: 4.2 },
  analyzer: { name: 'finalcap-media-analysis', version: '1.0.0' },
};

function stubDeps(overrides = {}) {
  const calls = { posts: [], searches: [] };
  const deps = {
    requestConsent: async () => true,
    poll: async () => ({ status: 'succeeded', summary: SUMMARY }),
    fetch: async (url, init) => {
      if (String(url).endsWith('/api/jobs/analyze-media')) {
        calls.posts.push({ url, init });
        return { ok: true, status: 202, json: async () => ({ jobId: 'job-1', pollUrl: 'http://test/api/jobs/job-1' }) };
      }
      if (String(url).includes('/search')) {
        calls.searches.push({ url, init });
        return { ok: true, status: 200, json: async () => ({ ok: true, total: 0, results: [], nextCursor: null }) };
      }
      throw new Error(`unexpected fetch ${url}`);
    },
    ...overrides,
  };
  return { deps, calls };
}

describe('createMediaAnalysisExecutor', () => {
  const bytes = patternedBytes(4096);

  it('uploads once, then serves repeat and narrower analyze calls from the cache', async () => {
    const { deps, calls } = stubDeps();
    const executor = createMediaAnalysisExecutor(deps);
    const first = await executor.analyzeClip({ bytes, mimeType: 'video/mp4' });
    expect(first.cached).toBe(false);
    expect(first.summary).toMatchObject({ status: 'complete' });
    expect(calls.posts).toHaveLength(1);
    const form = calls.posts[0].init.body;
    expect(form).toBeInstanceOf(FormData);
    expect(form.get('video')).toBeTruthy();

    const second = await executor.analyzeClip({ bytes, mimeType: 'video/mp4' });
    expect(second.cached).toBe(true);
    expect(second.jobId).toBe('job-1');
    const narrower = await executor.analyzeClip({ bytes, mimeType: 'video/mp4', features: ['scenes'] });
    expect(narrower.cached).toBe(true);
    expect(calls.posts).toHaveLength(1);
  });

  it('re-runs with the union of features when a wider analysis is requested', async () => {
    const { deps, calls } = stubDeps();
    const executor = createMediaAnalysisExecutor(deps);
    await executor.analyzeClip({ bytes, mimeType: 'video/mp4', features: ['scenes'] });
    await executor.analyzeClip({ bytes, mimeType: 'video/mp4', features: ['scenes', 'loudness'] });
    expect(calls.posts).toHaveLength(2);
    expect(JSON.parse(calls.posts[1].init.body.get('features'))).toEqual(['scenes', 'loudness']);
  });

  it('never uploads without consent: a decline throws skipped_by_user before any fetch', async () => {
    const { deps, calls } = stubDeps({ requestConsent: async () => false });
    const executor = createMediaAnalysisExecutor(deps);
    await expect(executor.analyzeClip({ bytes, mimeType: 'video/mp4' })).rejects.toMatchObject({ code: 'skipped_by_user' });
    expect(calls.posts).toHaveLength(0);
  });

  // The free-play consent loop: every cache miss used to re-ask, and cache
  // misses are routine mid-flow — a wider feature set, a different range,
  // another clip of the project, the next step of a plan — so the dialog
  // came back after every run. A grant must be asked for exactly once.
  it('asks for consent exactly once per session across re-runs, ranges and clips', async () => {
    let prompts = 0;
    const { deps, calls } = stubDeps({ requestConsent: async () => { prompts += 1; return true; } });
    const executor = createMediaAnalysisExecutor(deps);
    // Plan shape: two analysis steps in one plan — first a narrow pass, then
    // a wider one over a range (a cache miss and a union re-run).
    await executor.analyzeClip({ bytes, mimeType: 'video/mp4', features: ['scenes'] });
    await executor.analyzeClip({ bytes, mimeType: 'video/mp4', features: ['scenes', 'silence'], range: { start: 1, end: 4 } });
    // Project shape: a second clip analyzed in the same turn.
    await executor.analyzeClip({ bytes: patternedBytes(2048), mimeType: 'video/mp4' });
    expect(calls.posts).toHaveLength(3); // the analyses still ran…
    expect(prompts).toBe(1); // …but the user was asked only once
  });

  it('remembers a decline for the rest of the turn, then asks again after the turn reset', async () => {
    let prompts = 0;
    let answer = false;
    const { deps, calls } = stubDeps({ requestConsent: async () => { prompts += 1; return answer; } });
    const executor = createMediaAnalysisExecutor(deps);
    await expect(executor.analyzeClip({ bytes, mimeType: 'video/mp4' })).rejects.toMatchObject({ code: 'skipped_by_user' });
    // A model retry in the same turn (even for another clip) must not re-ask.
    await expect(executor.analyzeClip({ bytes: patternedBytes(2048), mimeType: 'video/mp4' })).rejects.toMatchObject({ code: 'skipped_by_user' });
    expect(prompts).toBe(1);
    expect(calls.posts).toHaveLength(0);
    // Next turn: the user can be asked again, and a grant then sticks.
    executor.resetDeclinedConsent();
    answer = true;
    const granted = await executor.analyzeClip({ bytes, mimeType: 'video/mp4' });
    expect(granted.cached).toBe(false);
    expect(prompts).toBe(2);
    await executor.analyzeClip({ bytes: patternedBytes(2048), mimeType: 'video/mp4', features: ['loudness'] });
    expect(prompts).toBe(2);
  });

  it('searches the cached job and refuses to search before any analysis', async () => {
    const { deps, calls } = stubDeps();
    const executor = createMediaAnalysisExecutor(deps);
    await expect(executor.searchClip({ bytes, query: 'summit' })).rejects.toMatchObject({ code: 'no_index' });
    await executor.analyzeClip({ bytes, mimeType: 'video/mp4' });
    const body = await executor.searchClip({ bytes, query: 'summit', kinds: ['transcript'], limit: 5 });
    expect(body.ok).toBe(true);
    expect(calls.searches).toHaveLength(1);
    expect(calls.searches[0].url).toContain('/api/jobs/job-1/search');
    expect(JSON.parse(calls.searches[0].init.body)).toMatchObject({ query: 'summit', kinds: ['transcript'], limit: 5 });
  });

  it('surfaces server search errors with their code', async () => {
    const { deps } = stubDeps({
      fetch: async (url) => {
        if (String(url).includes('/search')) {
          return { ok: false, status: 400, json: async () => ({ error: 'kinds must be chosen from scene, silence, loudness, transcript', code: 'invalid_arguments' }) };
        }
        return { ok: true, status: 202, json: async () => ({ jobId: 'job-1', pollUrl: 'http://test/api/jobs/job-1' }) };
      },
    });
    const executor = createMediaAnalysisExecutor(deps);
    await executor.analyzeClip({ bytes, mimeType: 'video/mp4' });
    await expect(executor.searchClip({ bytes, kinds: ['faces'] })).rejects.toMatchObject({ code: 'invalid_arguments' });
  });

  it('falls back to the result JSON when the poll body has no summary', async () => {
    const index = sampleIndex();
    const { deps } = stubDeps({
      poll: async () => ({ status: 'succeeded' }),
      fetch: async (url, init) => {
        if (String(url).endsWith('/api/jobs/analyze-media')) {
          return { ok: true, status: 202, json: async () => ({ jobId: 'job-9', pollUrl: 'http://test/api/jobs/job-9' }) };
        }
        if (String(url).endsWith('/result')) return { ok: true, status: 200, json: async () => index };
        throw new Error(`unexpected fetch ${url}`);
      },
    });
    const executor = createMediaAnalysisExecutor(deps);
    const { summary } = await executor.analyzeClip({ bytes, mimeType: 'video/mp4' });
    expect(summary.counts).toEqual({ shots: 2, silences: 1, blackSegments: 0, transcriptSegments: 1 });
    expect(summary.featureDetails.loudness).toContain('no measurements');
  });
});
