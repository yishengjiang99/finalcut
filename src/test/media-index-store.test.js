// @vitest-environment node
// Phase A item 4: MediaIndex persistence. A fresh store instance (server
// restart) still serves search by jobId, fingerprint lookup stays per-user,
// and retention keeps the directory bounded. The jobs-route restart check
// stubs analyzeMediaFile so this unit test never shells out to ffmpeg.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createMediaIndexStore,
  setMediaIndexStoreForTests,
} from '../server/mediaIndexStore.js';
import { buildMediaIndex, searchMediaIndex } from '../server/mediaIndex.js';

vi.mock('../db.js', () => ({
  enqueueChatInteraction: vi.fn(async () => {}),
  findUserByApiToken: vi.fn(async (token) => {
    if (token === 'tok-a') return { id: 1, email: 'a@test', has_subscription: true };
    if (token === 'tok-b') return { id: 2, email: 'b@test', has_subscription: true };
    return null;
  }),
  consumeDailyInference: vi.fn(async () => ({ allowed: true })),
  recordDailyInference: vi.fn(async () => {}),
}));

vi.mock('../server/mediaAnalysis.js', async (importOriginal) => {
  const real = await importOriginal();
  const { buildMediaIndex: build } = await import('../server/mediaIndex.js');
  return {
    ...real,
    fingerprintFile: vi.fn(async () => 'f'.repeat(64)),
    analyzeMediaFile: vi.fn(async ({ transcriptSegments } = {}) => build({
      assetId: 'asset_persist',
      fingerprint: 'f'.repeat(64),
      durationSeconds: 9,
      hasAudio: true,
      status: 'complete',
      features: { scenes: { status: 'complete' }, transcript: { status: 'complete', provenance: 'supplied_captions' } },
      shots: [{ start: 0, end: 9, confidence: 1, provenance: 'ffmpeg-scdet' }],
      transcript: (Array.isArray(transcriptSegments) && transcriptSegments.length
        ? transcriptSegments
        : [{ start: 0.2, end: 1.2, text: 'restart proof phrase' }]
      ).map(segment => ({
        start: segment.start,
        end: segment.end,
        text: segment.text,
        confidence: null,
        provenance: 'supplied_captions',
      })),
    })),
  };
});

import {
  jobsRouter,
  _simulateRestartForTests,
} from '../server/jobs.js';
import { videoProcessLimiter, apiLimiter } from '../server/middleware.js';

function sampleIndex(fingerprint = 'a'.repeat(64)) {
  return buildMediaIndex({
    assetId: 'asset_persist',
    fingerprint,
    durationSeconds: 9,
    hasAudio: true,
    status: 'complete',
    features: { scenes: { status: 'complete' }, transcript: { status: 'complete', provenance: 'supplied_captions' } },
    shots: [{ start: 0, end: 9, confidence: 1, provenance: 'ffmpeg-scdet' }],
    transcript: [{ start: 2, end: 4, text: 'the summit at sunrise', confidence: null, provenance: 'supplied_captions' }],
  });
}

describe('mediaIndexStore', () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-index-store-'));
  });

  it('survives a fresh store instance and keeps evidence IDs', async () => {
    const index = sampleIndex();
    const first = createMediaIndexStore({ dir });
    await first.save({ jobId: 'jabc_11111111-1111-1111-1111-111111111111', userId: 1, mediaIndex: index });
    const restarted = createMediaIndexStore({ dir });
    const loaded = await restarted.getByJobId('jabc_11111111-1111-1111-1111-111111111111');
    expect(loaded.userId).toBe(1);
    expect(loaded.mediaIndex.shots[0].id).toBe(index.shots[0].id);
    const found = searchMediaIndex(loaded.mediaIndex, { query: 'summit' });
    expect(found.results[0].evidenceId).toBe(index.transcript[0].id);
  });

  it('looks up a persisted index by fingerprint for the same user only', async () => {
    const index = sampleIndex('b'.repeat(64));
    const store = createMediaIndexStore({ dir });
    await store.save({ jobId: 'jabc_22222222-2222-2222-2222-222222222222', userId: 1, mediaIndex: index, transcriptKey: 'asr' });
    const hit = await store.getByFingerprint({ userId: 1, fingerprint: index.fingerprint, transcriptKey: 'asr' });
    expect(hit.mediaIndex.fingerprint).toBe(index.fingerprint);
    expect(await store.getByFingerprint({ userId: 2, fingerprint: index.fingerprint, transcriptKey: 'asr' })).toBeNull();
  });

  it('isolates a corrupt record instead of poisoning every save (#227)', async () => {
    const store = createMediaIndexStore({ dir });
    await store.save({ jobId: 'jabc_good0000-0000-0000-0000-000000000001', userId: 1, mediaIndex: sampleIndex('f'.repeat(64)) });
    // A truncated/corrupt record lands in the jobs directory (interrupted
    // write, disk fault). Before the fix, readJson threw on it, so cleanup()
    // — and therefore every subsequent save() — failed and route handlers
    // could throw on lookup.
    const corruptPath = path.join(dir, 'jobs', 'jabc_corrupt0-0000-0000-0000-000000000002.json');
    fs.writeFileSync(corruptPath, '{"jobId":"jabc_corrupt0","mediaIndex":{');
    await expect(store.save({
      jobId: 'jabc_good0000-0000-0000-0000-000000000003',
      userId: 1,
      mediaIndex: sampleIndex('0'.repeat(64)),
    })).resolves.toBeTruthy();
    expect(await store.getByJobId('jabc_good0000-0000-0000-0000-000000000001')).toBeTruthy();
    expect(await store.getByJobId('jabc_corrupt0-0000-0000-0000-000000000002')).toBeNull();
    // The corrupt file is quarantined by the save's cleanup pass.
    expect(fs.existsSync(corruptPath)).toBe(false);
    await expect(store.cleanup()).resolves.toBeUndefined();
  });

  it('drops expired records during cleanup so disk use stays bounded', async () => {
    let now = 1_000_000;
    const store = createMediaIndexStore({ dir, maxRecords: 2, maxAgeMs: 1000, now: () => now });
    await store.save({ jobId: 'jabc_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', userId: 1, mediaIndex: sampleIndex('c'.repeat(64)) });
    now += 10;
    await store.save({ jobId: 'jabc_bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb', userId: 1, mediaIndex: sampleIndex('d'.repeat(64)) });
    now += 10;
    await store.save({ jobId: 'jabc_cccccccc-cccc-cccc-cccc-cccccccccccc', userId: 1, mediaIndex: sampleIndex('e'.repeat(64)) });
    expect(await store.getByJobId('jabc_aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa')).toBeNull();
    expect(await store.getByJobId('jabc_cccccccc-cccc-cccc-cccc-cccccccccccc')).toBeTruthy();
    now += 5000;
    await store.cleanup();
    expect(await store.getByJobId('jabc_cccccccc-cccc-cccc-cccc-cccccccccccc')).toBeNull();
  });
});

describe('POST /api/jobs/:id/search after a simulated restart', () => {
  let server;
  let base;
  let dir;
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-index-restart-'));
    setMediaIndexStoreForTests(createMediaIndexStore({ dir }));
    const app = express();
    app.use(express.json());
    app.use(jobsRouter);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    setMediaIndexStoreForTests(null);
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(async () => {
    for (const limiter of [videoProcessLimiter, apiLimiter]) {
      for (const key of ['127.0.0.1', '::ffff:127.0.0.1']) await limiter.resetKey(key);
    }
  });

  async function analyzeAs(token) {
    const form = new FormData();
    form.append('video', new Blob([Uint8Array.from([0, 1, 2, 3, 4, 5, 6, 7])]), 'clip.mp4');
    form.append('transcript', JSON.stringify([{ start: 0.2, end: 1.2, text: 'restart proof phrase' }]));
    const started = await realFetch(`${base}/api/jobs/analyze-media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    expect(started.status).toBe(202);
    const { jobId } = await started.json();
    for (let i = 0; i < 100; i += 1) {
      const poll = await realFetch(`${base}/api/jobs/${jobId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      const body = await poll.json();
      if (body.status === 'succeeded' || body.status === 'failed') {
        expect(body.status).toBe('succeeded');
        return jobId;
      }
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('analyze-media job did not finish');
  }

  it('serves matching evidence IDs after memory is cleared, and 404s the other user', async () => {
    const jobId = await analyzeAs('tok-a');
    const before = await realFetch(`${base}/api/jobs/${jobId}/search`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'restart proof' }),
    });
    expect(before.status).toBe(200);
    const beforeBody = await before.json();
    expect(beforeBody.results).toHaveLength(1);
    const evidenceId = beforeBody.results[0].evidenceId;

    _simulateRestartForTests();

    const after = await realFetch(`${base}/api/jobs/${jobId}/search`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'restart proof' }),
    });
    expect(after.status).toBe(200);
    const afterBody = await after.json();
    expect(afterBody.results[0].evidenceId).toBe(evidenceId);

    const other = await realFetch(`${base}/api/jobs/${jobId}/search`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-b', 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'restart proof' }),
    });
    expect(other.status).toBe(404);
    expect(await other.json()).toMatchObject({ code: 'media_index_not_found' });
  });
});
