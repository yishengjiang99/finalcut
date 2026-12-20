// @vitest-environment node
// Phase A item 4: MediaIndex persistence. A fresh store instance (server
// restart) still serves search by jobId, fingerprint lookup stays per-user,
// and retention keeps the directory bounded.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  createMediaIndexStore,
  setMediaIndexStoreForTests,
} from '../server/mediaIndexStore.js';
import { buildMediaIndex, searchMediaIndex } from '../server/mediaIndex.js';
import {
  jobsRouter,
  _simulateRestartForTests,
  waitForJobsToSettle,
} from '../server/jobs.js';
import { issueSampleAccessToken, videoProcessLimiter, apiLimiter } from '../server/middleware.js';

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

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;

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

describe.skipIf(!hasFfmpeg)('POST /api/jobs/:id/search after a simulated restart', () => {
  let server;
  let base;
  let dir;
  let fixture;
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-index-restart-'));
    setMediaIndexStoreForTests(createMediaIndexStore({ dir }));
    fixture = path.join(dir, 'clip.mp4');
    const made = spawnSync('ffmpeg', [
      '-y', '-hide_banner', '-nostdin',
      '-f', 'lavfi', '-i', 'testsrc=duration=2:size=160x120:rate=10',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', fixture,
    ], { encoding: 'utf8' });
    expect(made.status, made.stderr).toBe(0);

    const app = express();
    app.use(express.json());
    app.use(jobsRouter);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  }, 60_000);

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
    form.append('video', new Blob([fs.readFileSync(fixture)]), 'clip.mp4');
    form.append('transcript', JSON.stringify([{ start: 0.2, end: 1.2, text: 'restart proof phrase' }]));
    const started = await realFetch(`${base}/api/jobs/analyze-media`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: form,
    });
    expect(started.status).toBe(202);
    const { jobId } = await started.json();
    await waitForJobsToSettle({ maxMs: 30_000, pollMs: 20 });
    return jobId;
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
  }, 60_000);
});
