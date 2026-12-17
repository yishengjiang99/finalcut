// @vitest-environment node
// End-to-end: web chat turn → toolFunctions web executor → real jobs API →
// real MediaIndex → search_media with matching evidence IDs. The browser-side
// seams are the same ones the app uses: runClientTurn drives the turn,
// toolFunctions executes the tools, captionTrack supplies the transcript
// segments, and engineMode's consent handler gates the upload. Only the model
// (xAI) and the db/config modules are mocked.
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

vi.mock('../server/config.js', () => ({
  XAI_API_TOKEN: '<MASKED_SECRET_001>',
  PORT: 0,
  TMP_DIR: fs.mkdtempSync(path.join(os.tmpdir(), 'ma-web-e2e-')),
  IS_PRODUCTION: false,
  OPENAI_API_KEY: null,
  SESSION_SECRET: '<MASKED_SECRET_002>',
  APP_BASE_URL: 'http://localhost',
  ALLOW_UNAUTH_SAMPLE_MODE: true,
  SAMPLE_TOKEN_TTL_MS: 60_000,
  IOS_FREE_DAILY_INFERENCE_LIMIT: 3,
}));

const USERS = {
  'tok-a': { id: 1, email: 'a@test', has_subscription: true },
  'tok-b': { id: 2, email: 'b@test', has_subscription: true },
};
vi.mock('../db.js', () => ({
  enqueueChatInteraction: vi.fn(async () => {}),
  findUserByApiToken: vi.fn(async (token) => USERS[token] || null),
  consumeDailyInference: vi.fn(async () => ({ allowed: true })),
  recordDailyInference: vi.fn(async () => {}),
}));

import { runClientTurn } from '../clientTurn.js';
import { toolFunctions, setSampleModeEnabled, setSampleModeAccessToken, getLastExecution, resetMediaAnalysisConsentMemory } from '../toolFunctions.js';
import { createMediaAnalysisExecutor, formatAnalyzeSummary } from '../mediaAnalysisClient.js';
import { setUploadConsentHandler } from '../engineMode.js';
import { setTrack } from '../captionTrack.js';
import { v2Router } from '../server/v2.js';
import { jobsRouter } from '../server/jobs.js';
import { issueSampleAccessToken } from '../server/middleware.js';
import { webToolsFor } from '../server/v2.js';
import { offeredToolsFor } from '../server/toolsSchema.js';
import { MEDIA_ANALYSIS_GUIDANCE } from '../server/mediaAnalysisTools.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;

const CAPTION_LINES = [
  { start: 0.5, end: 1.8, text: 'the local first approach wins' },
  { start: 3.0, end: 4.2, text: 'local first again at the summit' },
  { start: 5.0, end: 5.8, text: 'nothing else matters' },
];

let server;
let base;
let fixtureA; // Uint8Array: 3 hard-cut scenes + a ≥2s silent gap
let analyzePosts = 0;
let xaiBodies = [];
let sampleToken;

const realFetch = globalThis.fetch;

function xaiResponder(body) {
  xaiBodies.push(body);
  const toolResults = (body.messages || []).filter((m) => m.role === 'tool');
  const last = toolResults[toolResults.length - 1];
  const call = (name, args) => ({
    ok: true,
    json: async () => ({
      choices: [{
        message: {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: `call-${name}`, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
        },
        finish_reason: 'tool_calls',
      }],
      usage: { total_tokens: 10 },
    }),
  });
  if (!last) return call('analyze_media', {});
  if (String(last.content).includes('analyzed on the server')) {
    return call('search_media', { query: 'local first' });
  }
  return {
    ok: true,
    json: async () => ({
      choices: [{ message: { role: 'assistant', content: 'Done — see the analysis above.' }, finish_reason: 'stop' }],
      usage: { total_tokens: 10 },
    }),
  };
}

function routeFetch(url, init) {
  const u = String(url);
  if (u.startsWith('https://api.x.ai/')) return xaiResponder(JSON.parse(init.body));
  if (u.startsWith('/')) return realFetch(base + u, init);
  // The jobs API returns pollUrls built from APP_BASE_URL (http://localhost in
  // this harness, no port) — rewrite them onto the test server.
  if (u.startsWith('http://localhost/')) return realFetch(base + u.slice('http://localhost'.length), init);
  return realFetch(url, init);
}

async function postChat(body) {
  const res = await realFetch(`${base}/api/v2/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'sample-access-token': sampleToken },
    body: JSON.stringify(body),
  });
  if (!res.ok) throw new Error(`chat ${res.status}: ${await res.text()}`);
  return res.json();
}

function sampleExecutor() {
  return createMediaAnalysisExecutor({
    headers: () => ({ 'sample-access-token': sampleToken }),
    requestConsent: async () => true,
  });
}

beforeAll(async () => {
  if (!hasFfmpeg) return;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-web-e2e-fixtures-'));
  const out = path.join(dir, 'fixture-a.mp4');
  const res = spawnSync('ffmpeg', [
    '-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10',
    '-f', 'lavfi', '-i', 'color=c=red:duration=2:size=320x240:rate=10',
    '-f', 'lavfi', '-i', 'color=c=blue:duration=2:size=320x240:rate=10',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
    '-filter_complex', "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v];[3:a]volume=0:enable='between(t,2.5,4.8)'[a]",
    '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', out,
  ], { encoding: 'utf8' });
  expect(res.status, res.stderr).toBe(0);
  fixtureA = new Uint8Array(fs.readFileSync(out));
  setTrack(fixtureA, { lines: CAPTION_LINES }, { persist: false });

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (req.method === 'POST' && req.path === '/api/jobs/analyze-media') analyzePosts += 1;
    next();
  });
  app.use(jobsRouter); // both routers carry absolute /api/... paths, mounted at root like server.js
  app.use(v2Router);
  await new Promise((resolve) => { server = app.listen(0, resolve); });
  base = `http://127.0.0.1:${server.address().port}`;

  sampleToken = issueSampleAccessToken();
  setSampleModeEnabled(true);
  setSampleModeAccessToken(sampleToken);
  setUploadConsentHandler(() => true);
  globalThis.fetch = routeFetch;
}, 120_000);

afterAll(async () => {
  globalThis.fetch = realFetch;
  if (server) await new Promise((resolve) => server.close(resolve));
});

describe.skipIf(!hasFfmpeg)('web media analysis — full loop', () => {
  it('chat turn runs analyze_media then search_media against the real jobs API, once', async () => {
    const uiMessages = [];
    let nextId = 100;
    const messages = [{ role: 'user', content: 'Analyze this clip: when do I say "local first"?', id: 1 }];
    const outcome = await runClientTurn({
      messages,
      videoFileData: fixtureA,
      post: postChat,
      signal: undefined,
      ui: {
        setProcessing() {}, setVideoFileData() {}, onStatus() {}, onToolStart() {},
        addMessage: (m) => uiMessages.push(m),
        addAssistantMessage: () => { nextId += 1; return nextId; },
        nextId: () => { nextId += 1; return nextId; },
        uploadedVideos: [],
        project: {
          listClips: () => [{ id: 'clip-a', label: 'fixture A' }],
          loadClips: async (ids) => ids.map(() => ({ bytes: fixtureA, mimeType: 'video/mp4' })),
        },
      },
    });

    // The model was offered the tools and the guidance line.
    const firstBody = xaiBodies[0];
    const toolNames = (firstBody.tools || []).map((t) => t.function?.name || t.name);
    expect(toolNames).toContain('analyze_media');
    expect(toolNames).toContain('search_media');
    const systemText = (firstBody.messages || []).map((m) => String(m.content || '')).join('\n');
    expect(systemText).toContain(MEDIA_ANALYSIS_GUIDANCE);

    // The executor uploaded exactly once and the turn completed.
    expect(analyzePosts).toBe(1);
    expect(outcome).toBe('done');
    expect(messages.some((m) => m.role === 'assistant' && String(m.content).includes('Done'))).toBe(true);

    // The search tool result (visible in the follow-up model request) carries
    // an evidence ID that exists in the server-side index for the same job.
    const toolResults = xaiBodies.flatMap((b) => (b.messages || []).filter((m) => m.role === 'tool'));
    const searchResult = toolResults.find((m) => String(m.content).includes('Found 2 moments'));
    expect(searchResult, JSON.stringify(toolResults)).toBeTruthy();
    const evidenceId = /ev_[0-9a-f]{16}/.exec(searchResult.content)?.[0];
    expect(evidenceId).toBeTruthy();

    const executor = sampleExecutor();
    const { jobId } = await executor.analyzeClip({ bytes: fixtureA, mimeType: 'video/mp4', transcriptSegments: CAPTION_LINES });
    expect(analyzePosts).toBe(2); // a fresh executor instance has its own cache — one more upload
    const indexRes = await realFetch(`${base}/api/jobs/${jobId}/result`, {
      headers: { 'sample-access-token': sampleToken },
    });
    expect(indexRes.ok).toBe(true);
    const index = await indexRes.json();
    const allIds = [
      ...index.shots, ...index.silences, ...index.transcript,
    ].map((item) => item.evidenceId || item.id);
    expect(allIds).toContain(evidenceId);
  }, 120_000);

  it('follow-up searches reuse the cached analysis (analyzer ran once)', async () => {
    const before = analyzePosts;
    const text = await toolFunctions.search_media(
      { query: 'local first' }, fixtureA, () => {}, () => {}, null,
    );
    expect(text).toContain('Found 2 moments');
    expect(analyzePosts).toBe(before);
    const again = await toolFunctions.analyze_media({}, fixtureA, () => {}, () => {}, null);
    expect(again).toContain('analyzed on the server');
    expect(analyzePosts).toBe(before);
  }, 60_000);

  it('kind filters, range filter, cursor pagination, and miss queries behave', async () => {
    const executor = sampleExecutor();
    const { jobId } = await executor.analyzeClip({
      bytes: fixtureA, mimeType: 'video/mp4', transcriptSegments: CAPTION_LINES,
    });

    const silences = await executor.searchClip({ jobId, kinds: ['silence'] });
    expect(silences.results.length).toBeGreaterThanOrEqual(1);
    expect(silences.results.every((h) => h.kind === 'silence')).toBe(true);
    expect(silences.results[0].end - silences.results[0].start).toBeGreaterThanOrEqual(2);

    const scenes = await executor.searchClip({ jobId, kinds: ['scene'] });
    expect(scenes.results.length).toBeGreaterThanOrEqual(2);
    expect(scenes.results.every((h) => h.kind === 'scene')).toBe(true);

    const ranged = await executor.searchClip({ jobId, query: 'local first', range: { start: 4.5, end: 6 } });
    expect(ranged.results).toHaveLength(0);

    const page1 = await executor.searchClip({ jobId, query: 'local first', limit: 1 });
    expect(page1.results).toHaveLength(1);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = await executor.searchClip({ jobId, query: 'local first', limit: 1, cursor: page1.nextCursor });
    expect(page2.results).toHaveLength(1);
    expect(page2.results[0].evidenceId).not.toBe(page1.results[0].evidenceId);
    expect(page2.nextCursor).toBeFalsy();

    const miss = await executor.searchClip({ jobId, query: 'zanzibar quixotic' });
    expect(miss.results).toHaveLength(0);
  }, 60_000);

  it('the model-facing summary carries counts and statuses only — no transcript text', async () => {
    const executor = sampleExecutor();
    const { summary } = await executor.analyzeClip({
      bytes: fixtureA, mimeType: 'video/mp4', transcriptSegments: CAPTION_LINES,
    });
    const text = formatAnalyzeSummary(summary);
    expect(text).toContain('analyzed on the server');
    expect(text).not.toContain('local first');
    expect(text).not.toContain('summit');
    expect(text).not.toContain('data:');
    expect(JSON.stringify(summary)).not.toContain('local first');
  }, 60_000);

  it('a corrupt file surfaces as a failed tool result, never fabricated content', async () => {
    const garbage = new Uint8Array(4096);
    for (let i = 0; i < garbage.length; i += 1) garbage[i] = (i * 31) % 251;
    const text = await toolFunctions.analyze_media({}, garbage, () => {}, () => {}, null);
    expect(text.startsWith('Failed to analyze')).toBe(true);
    expect(getLastExecution().errorCode).toBe('analysis_failed');
    expect(text).not.toMatch(/ev_[0-9a-f]{16}/);
  }, 60_000);

  it('declined upload consent skips the tool without any upload', async () => {
    // A fresh session: earlier tests granted consent, and a grant is now
    // remembered for the session — reset so this scenario starts un-asked.
    resetMediaAnalysisConsentMemory();
    setUploadConsentHandler(() => false);
    try {
      const before = analyzePosts;
      const fresh = new Uint8Array(fixtureA); // different bytes object → cache miss
      const text = await toolFunctions.analyze_media({}, fresh, () => {}, () => {}, null);
      expect(text).toContain('skipped');
      expect(getLastExecution().errorCode).toBe('skipped_by_user');
      expect(analyzePosts).toBe(before);
    } finally {
      setUploadConsentHandler(() => true);
    }
  }, 60_000);

  it('another user cannot poll or search the job (404)', async () => {
    const execA = createMediaAnalysisExecutor({
      headers: () => ({ Authorization: 'Bearer tok-a' }),
      requestConsent: async () => true,
    });
    const execB = createMediaAnalysisExecutor({
      headers: () => ({ Authorization: 'Bearer tok-b' }),
      requestConsent: async () => true,
    });
    const { jobId } = await execA.analyzeClip({
      bytes: fixtureA, mimeType: 'video/mp4', transcriptSegments: CAPTION_LINES,
    });
    await expect(execB.searchClip({ jobId, query: 'local' })).rejects.toMatchObject({ status: 404 });
    const pollB = await realFetch(`${base}/api/jobs/${jobId}`, { headers: { Authorization: 'Bearer tok-b' } });
    expect(pollB.status).toBe(404);
    const pollA = await realFetch(`${base}/api/jobs/${jobId}`, { headers: { Authorization: 'Bearer tok-a' } });
    expect(pollA.status).toBe(200);
  }, 60_000);
});

describe('web media analysis — gating', () => {
  it('web offers the tools for video, never for stills; iOS keeps the build-74 gate', () => {
    const webVideo = webToolsFor({ mediaType: 'video' }).map((t) => t.function.name);
    expect(webVideo).toContain('analyze_media');
    expect(webVideo).toContain('search_media');
    const webImage = webToolsFor({ mediaType: 'image' }).map((t) => t.function.name);
    expect(webImage).not.toContain('analyze_media');

    const ios73 = offeredToolsFor({ userAgent: 'FinalCap-iOS/73', mediaType: 'video' }).map((t) => t.function.name);
    expect(ios73).not.toContain('analyze_media');
    const ios74 = offeredToolsFor({ userAgent: 'FinalCap-iOS/74', mediaType: 'video' }).map((t) => t.function.name);
    expect(ios74).toContain('analyze_media');
    expect(ios74).toContain('search_media');
  });

  it('MEDIA_ANALYSIS=off removes the web tools', () => {
    process.env.MEDIA_ANALYSIS = 'off';
    try {
      const names = webToolsFor({ mediaType: 'video' }).map((t) => t.function.name);
      expect(names).not.toContain('analyze_media');
    } finally {
      delete process.env.MEDIA_ANALYSIS;
    }
  });

  // The jobs server in beforeAll starts only when ffmpeg can build a fixture.
  it.skipIf(!hasFfmpeg)('MEDIA_ANALYSIS=off 404s the analyze route', async () => {
    process.env.MEDIA_ANALYSIS = 'off';
    try {
      const res = await realFetch(`${base}/api/jobs/analyze-media`, {
        method: 'POST',
        headers: { 'sample-access-token': sampleToken },
      });
      expect(res.status).toBe(404);
    } finally {
      delete process.env.MEDIA_ANALYSIS;
    }
  });
});
