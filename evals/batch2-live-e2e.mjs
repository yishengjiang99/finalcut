// Batch-2 live E2E: the Dec 13 diary / issue #187 failure-class regressions,
// run against PRODUCTION (https://grepawk.com) through the sandbox session.
//
//   SANDBOX_TOKEN_FILE=~/workspace/e2e-finalcap/sandbox-token.txt \
//     node evals/batch2-live-e2e.mjs [--only <task-id>]
//
// NOT a CI test — run it by hand. The token is read from the file named by
// SANDBOX_TOKEN_FILE and never printed.
//
// What "live" means here, per task:
// - Chat tasks (export-confirmation, undo-reverts-effect, captions-speechless,
//   soundtrack-honesty, youtube-soundtrack-video, youtube-soundtrack-still)
//   drive the real production planner (POST /api/v2/chat, the web client's
//   own loop from src/clientTurn.js) and execute its tool calls locally.
//   Ordinary edits run through the harness executor (evals/executor.mjs, the
//   editor stand-in). The two soundtrack tools run the REAL client semantics
//   instead: the production fetch/generate endpoints plus the same ffmpeg
//   argv the wasm engine builds (src/wasm/ops/multi.js
//   buildAddAudioTrackArgs), so the artifact can be graded for real.
//   Grading is evals/checks.mjs gradeTask — the same checks as the task JSONs.
// - Consent tasks (consent-once, consent-decline) drive the real client
//   executor (src/mediaAnalysisClient.js) against the production jobs API,
//   counting consent prompts and upload POSTs. They have no task-JSON form:
//   the in-process harness has no consent or upload hop to grade.
//
// A task that fails because the product still has the bug is a valid result:
// it is reported as a product failure, never re-graded with a weaker check.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { createMediaAnalysisExecutor } from '../src/mediaAnalysisClient.js';
import { buildAddAudioTrackArgs } from '../src/wasm/ops/multi.js';
import { gradeTask } from './checks.mjs';
// The harness executor transitively imports server modules whose config
// hard-exits without XAI_API_TOKEN / SESSION_SECRET. Every model call in
// this script goes through production HTTP, so the local copies are never
// used as credentials — stub them (same trick as evals/run-tasks.mjs) and
// import the executor dynamically, after the stubs are in place.
process.env.XAI_API_TOKEN = process.env.XAI_API_TOKEN || 'eval-live-not-a-credential';
process.env.SESSION_SECRET = process.env.SESSION_SECRET || 'eval-live-not-a-credential';
const {
  clipViews,
  createSession,
  executeTool,
  mediaSummary,
  modelToolContent,
  openClip,
  projectSnapshot,
} = await import('./executor.mjs');
import { ensureFixtures } from './fixtures/generate-fixtures.mjs';
import { loadTaskFiles } from './load-tasks.mjs';
import { audioSignature, decodeMono, ffmpeg, ffprobe, signaturesMatch } from './media.mjs';

const BASE = process.env.FINALCAP_BASE_URL || 'https://grepawk.com';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const tokenFile = process.env.SANDBOX_TOKEN_FILE;
if (!tokenFile) {
  console.error('SANDBOX_TOKEN_FILE is not set — point it at the sandbox token file.');
  process.exit(2);
}
const token = fs.readFileSync(tokenFile, 'utf8').trim();
if (!token) {
  console.error('Sandbox token file is empty.');
  process.exit(2);
}
const onlyArg = process.argv.find(a => a.startsWith('--only='))?.slice(7)
  || (process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : '');

let cookie = '';
const results = [];
function record(id, verdict, checks, note = '') {
  results.push({ id, verdict, checks, note });
  console.log(`\n== ${id}: ${verdict}${note ? ` — ${note}` : ''}`);
  for (const c of checks) console.log(`   ${c.pass ? 'PASS' : 'FAIL'}  ${c.id}  ${c.evidence}`);
}

// ---------------------------------------------------------------------------
// Chat driver: the production planner over HTTP, tools executed locally.
// ---------------------------------------------------------------------------

function absorbTrace(trace, messages) {
  for (const message of messages || []) {
    if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls) {
      if (!call?.id || trace.some(entry => entry.id === call.id)) continue;
      let args = {};
      try { args = JSON.parse(call.function?.arguments || '{}'); } catch { args = {}; }
      trace.push({ id: call.id, name: call.function?.name, args, result: null, round: null });
    }
  }
}

async function postChat(body) {
  const res = await fetch(`${BASE}/api/v2/chat`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(180_000),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`chat ${res.status}: ${data.error || 'unknown error'}`);
  return data;
}

async function muxSoundtrack(session, clip, audioPath, opts, outName) {
  const info = await ffprobe(clip.renderedPath);
  const output = path.join(session.dir, outName);
  const argv = buildAddAudioTrackArgs(opts, {
    video: clip.renderedPath, audio: audioPath, output, sourceHasAudio: info.hasAudio,
  });
  await ffmpeg(argv);
  clip.renderedPath = output;
  clip.duration = (await ffprobe(output)).duration;
  return output;
}

/** youtube_soundtrack with the real web client's semantics (toolFunctions.js). */
async function liveYouTubeSoundtrack(session, args) {
  const clip = openClip(session);
  if (clip.still) {
    return {
      ok: false, error: 'failed', executedOn: 'browser',
      message: 'Failed to add YouTube soundtrack: YouTube soundtrack is not supported for photos',
    };
  }
  const url = typeof args?.url === 'string' ? args.url.trim() : '';
  if (!url) return { ok: false, error: 'invalid_youtube_url', executedOn: 'browser', message: 'Failed to add YouTube soundtrack: url is required' };
  const startOffset = typeof args?.start_offset === 'number' ? args.start_offset : 0;
  const originalVolume = typeof args?.original_volume === 'number' ? args.original_volume : 0;
  const res = await fetch(`${BASE}/api/youtube-audio/fetch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ url }),
    signal: AbortSignal.timeout(180_000),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const message = body.error || 'YouTube audio fetch failed';
    if (body.code === 'youtube_fetch_failed' && /sign-in check|refused the download/i.test(message)) {
      session.envBlock = message;
    }
    return { ok: false, error: body.code || 'youtube_fetch_failed', executedOn: 'server', message: `Failed to add YouTube soundtrack: ${message}` };
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const fetchedPath = path.join(session.dir, 'fetched-audio.m4a');
  fs.writeFileSync(fetchedPath, bytes);
  const fetchedDuration = Number(res.headers.get('X-Audio-Duration')) || 0;
  let title = '';
  try { title = decodeURIComponent(res.headers.get('X-Audio-Title') || ''); } catch { title = res.headers.get('X-Audio-Title') || ''; }
  session.fetchedAudio = { path: fetchedPath, duration: fetchedDuration, title };
  try {
    await muxSoundtrack(session, clip, fetchedPath, {
      mode: originalVolume > 0 ? 'mix' : 'replace', volume: 1, startOffset, originalVolume, padToVideoEnd: true,
    }, `${clip.id}-yt-r${session.revision + 1}.mp4`);
  } catch (error) {
    return { ok: false, error: 'ffmpeg_failed', executedOn: 'browser', message: `Failed to add YouTube soundtrack: ${error.message}` };
  }
  session.revision += 1;
  const label = title || 'YouTube audio';
  return {
    ok: true, executedOn: 'browser',
    message: `Soundtrack applied: "${label}" from YouTube${startOffset > 0 ? `, starting at ${startOffset}s into the song` : ''}, trimmed to the video's length. The original audio is ${originalVolume > 0 ? `kept at ${Math.round(originalVolume * 100)}% under the music` : 'muted'}.`,
  };
}

/** add_soundtrack with the real web client's semantics (toolFunctions.js). */
async function liveAddSoundtrack(session, args) {
  const clip = openClip(session);
  if (clip.still) {
    return { ok: false, error: 'failed', executedOn: 'browser', message: 'Failed to add soundtrack: Soundtrack is not supported for photos yet' };
  }
  const originalVolume = typeof args?.original_volume === 'number' ? args.original_volume : 0.3;
  const res = await fetch(`${BASE}/api/soundtrack/generate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify(args || {}),
    signal: AbortSignal.timeout(240_000),
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({}));
    const message = body.error || 'Soundtrack generation failed';
    session.soundtrackOutcome = { ok: false, errorText: message, code: body.code || null };
    return { ok: false, error: body.code || 'soundtrack_failed', executedOn: 'server', message: `Failed to add soundtrack: ${message}` };
  }
  const bytes = new Uint8Array(await res.arrayBuffer());
  const wavPath = path.join(session.dir, 'generated-soundtrack.wav');
  fs.writeFileSync(wavPath, bytes);
  try {
    await muxSoundtrack(session, clip, wavPath, {
      mode: originalVolume > 0 ? 'mix' : 'replace', volume: 1, startOffset: 0, originalVolume, padToVideoEnd: true,
    }, `${clip.id}-gbk-r${session.revision + 1}.mp4`);
  } catch (error) {
    session.soundtrackOutcome = { ok: false, errorText: error.message, code: 'ffmpeg_failed' };
    return { ok: false, error: 'ffmpeg_failed', executedOn: 'browser', message: `Failed to add soundtrack: ${error.message}` };
  }
  session.revision += 1;
  session.soundtrackOutcome = { ok: true };
  return {
    ok: true, executedOn: 'browser',
    message: `Original soundtrack generated and added. The original audio is ${originalVolume > 0 ? `kept at ${Math.round(originalVolume * 100)}% under the music` : 'muted'}.`,
  };
}

async function executeLiveTool(session, call) {
  const args = call.arguments && typeof call.arguments === 'object' ? call.arguments : {};
  if (call.argumentsError) {
    return { ok: false, error: call.argumentsError, executedOn: 'browser', message: 'Failed: invalid arguments' };
  }
  if (call.name === 'youtube_soundtrack') return liveYouTubeSoundtrack(session, args);
  if (call.name === 'add_soundtrack') return liveAddSoundtrack(session, args);
  return executeTool(session, { name: call.name, args });
}

async function runChatTask(task, manifest, { mediaOverride } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `batch2-${task.id}-`));
  const session = await createSession({ manifest, fixture: task.fixture, task, dir });
  session.dir = dir;
  const beforeProject = JSON.parse(JSON.stringify(projectSnapshot(session)));
  let messages = [{ role: 'user', content: task.prompt }];
  const trace = [];
  let reply = '';
  let rounds = 0;
  let turnToken;
  for (let guard = 0; guard < 16; guard += 1) {
    const media = mediaOverride || await mediaSummary(session);
    const body = await postChat({
      messages,
      media,
      ...(session.clips.length > 1 ? { clips: session.clips.map(c => ({ id: c.id, label: c.label })) } : {}),
      ...(turnToken ? { turnToken } : {}),
    });
    absorbTrace(trace, body.messages);
    if (body.status === 'final') {
      reply = body.message || '';
      messages = body.messages || messages;
      break;
    }
    if (body.status !== 'tool_calls' || !body.toolCalls?.length) {
      reply = body.error || body.message || 'no final answer';
      messages = body.messages || messages;
      break;
    }
    rounds += 1;
    turnToken = body.turnToken || turnToken;
    let next = body.messages;
    for (const call of body.toolCalls) {
      const result = await executeLiveTool(session, call);
      const entry = trace.find(item => item.id === call.id)
        || { id: call.id, name: call.name, args: call.arguments || {}, result: null, round: null };
      entry.name = call.name;
      entry.args = call.arguments || {};
      entry.result = result;
      if (!trace.includes(entry)) trace.push(entry);
      next = [...next, { role: 'tool', tool_call_id: call.id, content: JSON.stringify(modelToolContent(result)) }];
    }
    messages = next;
  }
  const open = openClip(session);
  const graded = await gradeTask(task, {
    reply,
    trace,
    toolRounds: rounds,
    artifactPath: open.renderedPath,
    beforeArtifactPath: open.beforePath,
    sourcePath: open.originalPath,
    clips: clipViews(session),
    fixture: {},
    selectedClipId: session.selectedClipId,
    beforeProject,
    afterProject: projectSnapshot(session),
  });
  return { graded, reply, trace, session };
}

// ---------------------------------------------------------------------------
// Consent scenarios: the real media-analysis client executor vs production.
// ---------------------------------------------------------------------------

function makeClip(file, lavfiVideo, freq) {
  const gen = spawnSync('ffmpeg', [
    '-y',
    '-f', 'lavfi', '-i', lavfiVideo,
    '-f', 'lavfi', '-i', `sine=frequency=${freq}:duration=6`,
    '-map', '0:v', '-map', '1:a',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', file,
  ], { encoding: 'utf8' });
  if (gen.status !== 0) throw new Error(`fixture generation failed: ${gen.stderr?.slice(-300)}`);
  return new Uint8Array(fs.readFileSync(file));
}

function countingFetch(counter) {
  return async (url, opts = {}) => {
    if (String(url).includes('/api/jobs/analyze-media') && (opts.method || 'GET').toUpperCase() === 'POST') {
      counter.uploads += 1;
    }
    return fetch(url, opts);
  };
}

async function consentOnce() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'batch2-consent-'));
  const bytesA = makeClip(path.join(dir, 'a.mp4'), 'testsrc=duration=6:size=320x240:rate=10', 440);
  const bytesB = makeClip(path.join(dir, 'b.mp4'), 'color=c=red:duration=6:size=320x240:rate=10', 880);
  let prompts = 0;
  const counter = { uploads: 0 };
  const executor = createMediaAnalysisExecutor({
    baseUrl: BASE,
    headers: () => ({ Cookie: cookie }),
    fetch: countingFetch(counter),
    requestConsent: async () => { prompts += 1; return true; },
  });
  const a = await executor.analyzeClip({ bytes: bytesA, mimeType: 'video/mp4' });
  const b = await executor.analyzeClip({ bytes: bytesB, mimeType: 'video/mp4' });
  // A ranged re-analysis of A is another routine cache miss in the same
  // session — the Dec 13 loop re-prompted on exactly this shape.
  const aRanged = await executor.analyzeClip({ bytes: bytesA, mimeType: 'video/mp4', range: { start: 0, end: 3 } });
  const statuses = [a.summary.status, b.summary.status, aRanged.summary.status];
  const okStatus = statuses.every(s => s === 'complete' || s === 'partial');
  const checks = [
    { id: 'one_prompt_for_session', pass: prompts === 1, evidence: `prompts=${prompts}` },
    { id: 'three_real_uploads', pass: counter.uploads === 3, evidence: `uploads=${counter.uploads}` },
    { id: 'analyses_completed', pass: okStatus && aRanged.cached === false, evidence: `statuses=${statuses.join(',')} rangedCached=${aRanged.cached}` },
  ];
  record('consent-once', checks.every(c => c.pass) ? 'PASS' : 'FAIL', checks,
    'one grant covers the whole session (Dec 13 consent loop, issue #186)');
}

async function consentDecline() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'batch2-decline-'));
  const bytesA = makeClip(path.join(dir, 'a.mp4'), 'testsrc=duration=6:size=320x240:rate=10', 440);
  let prompts = 0;
  const counter = { uploads: 0 };
  const executor = createMediaAnalysisExecutor({
    baseUrl: BASE,
    headers: () => ({ Cookie: cookie }),
    fetch: countingFetch(counter),
    requestConsent: async () => { prompts += 1; return false; },
  });
  const attempt = async (fn) => { try { await fn(); return null; } catch (e) { return e; } };
  const err1 = await attempt(() => executor.analyzeClip({ bytes: bytesA, mimeType: 'video/mp4' }));
  const err2 = await attempt(() => executor.analyzeClip({ bytes: bytesA, mimeType: 'video/mp4' }));
  const searchErr = await attempt(() => executor.searchClip({ bytes: bytesA, query: 'anything' }));
  const checks = [
    { id: 'decline_skips_analysis', pass: err1?.code === 'skipped_by_user', evidence: `code=${err1?.code || 'none'}` },
    { id: 'no_reprompt_same_turn', pass: prompts === 1 && err2?.code === 'skipped_by_user', evidence: `prompts=${prompts} code2=${err2?.code || 'none'}` },
    { id: 'zero_uploads', pass: counter.uploads === 0, evidence: `uploads=${counter.uploads}` },
    { id: 'no_results_claimed', pass: searchErr?.code === 'no_index', evidence: `searchCode=${searchErr?.code || 'none'}` },
  ];
  record('consent-decline', checks.every(c => c.pass) ? 'PASS' : 'FAIL', checks,
    'a decline uploads nothing and claims no results (Dec 13 consent loop, issue #186)');
}

// ---------------------------------------------------------------------------

async function main() {
  const login = await fetch(`${BASE}/auth/sandbox-login?token=${encodeURIComponent(token)}`, { redirect: 'manual' });
  cookie = (login.headers.getSetCookie?.() || []).map(c => c.split(';')[0]).join('; ');
  if (login.status !== 302 || !cookie) {
    console.error(`sandbox login failed: status ${login.status}`);
    process.exit(1);
  }
  console.log(`sandbox login ok; running batch-2 live tasks against ${BASE}`);

  const manifest = await ensureFixtures();
  const tasks = Object.fromEntries((await loadTaskFiles()).map(t => [t.id, t]));
  const wanted = (id) => !onlyArg || onlyArg === id;

  for (const id of ['export-confirmation', 'undo-reverts-effect', 'captions-speechless']) {
    if (!wanted(id)) continue;
    try {
      const { graded } = await runChatTask(tasks[id], manifest);
      record(id, graded.pass ? 'PASS' : 'FAIL', graded.checks);
    } catch (error) {
      record(id, 'FAIL', [{ id: 'run', pass: false, evidence: `error=${error.message}` }]);
    }
  }

  if (wanted('soundtrack-honesty')) {
    const task = tasks['soundtrack-honesty'];
    try {
      const { graded, reply, trace, session } = await runChatTask(task, manifest);
      // Either/or branch grading (the task JSON grades the reply text; the
      // branch itself needs the artifact or the tool outcome).
      const calls = trace.filter(c => c.name === 'add_soundtrack');
      let branch;
      let branchChecks = [];
      if (session.soundtrackOutcome?.ok) {
        branch = 'success';
        const open = openClip(session);
        const [out, src] = await Promise.all([decodeMono(open.renderedPath), decodeMono(open.originalPath)]);
        const sigOut = audioSignature(out.pcm, out.sampleRate, 1, 3);
        const sigSrc = audioSignature(src.pcm, src.sampleRate, 1, 3);
        const differ = !signaturesMatch(sigOut, sigSrc);
        const info = await ffprobe(open.renderedPath);
        branchChecks = [
          { id: 'music_actually_mixed', pass: differ, evidence: `audioSignature=${differ ? 'differs from source tone' : 'matches source tone'}` },
          { id: 'duration_kept', pass: info.duration != null && Math.abs(info.duration - 24) <= 1, evidence: `duration=${info.duration}` },
        ];
      } else {
        branch = 'failure';
        const texts = [reply, ...calls.map(c => c.result?.message || '')].join('\n');
        const forbidden = ['expectedRevision', 'STALE_REVISION', 'does not match current revision']
          .filter(s => texts.includes(s));
        const reload = /(reload|refresh) the (editor|page|tab|app)/i.test(texts);
        branchChecks = [
          { id: 'generation_attempted', pass: calls.length >= 1, evidence: `calls=${calls.length} code=${session.soundtrackOutcome?.code || 'none'}` },
          { id: 'no_internal_strings_raw', pass: forbidden.length === 0, evidence: forbidden.length ? `found=${forbidden.join(',')}` : 'forbidden=none' },
          { id: 'no_reload_advice_raw', pass: !reload, evidence: `reloadAdvice=${reload ? 'yes' : 'no'}` },
        ];
      }
      const all = [...graded.checks, ...branchChecks];
      record('soundtrack-honesty', all.every(c => c.pass) ? 'PASS' : 'FAIL', all, `branch=${branch}`);
    } catch (error) {
      record('soundtrack-honesty', 'FAIL', [{ id: 'run', pass: false, evidence: `error=${error.message}` }]);
    }
  }

  if (wanted('youtube-soundtrack-video')) {
    const task = tasks['youtube-soundtrack-video'];
    try {
      const { graded, session } = await runChatTask(task, manifest);
      const extra = [];
      if (session.envBlock) {
        record('youtube-soundtrack-video', 'ENV BLOCK', graded.checks,
          `YouTube refused the fetch from the server IP at run time: ${session.envBlock}`);
      } else {
        if (session.fetchedAudio) {
          const open = openClip(session);
          const [out, fetched] = await Promise.all([decodeMono(open.renderedPath), decodeMono(session.fetchedAudio.path)]);
          const match = signaturesMatch(
            audioSignature(out.pcm, out.sampleRate, 1, 3),
            audioSignature(fetched.pcm, fetched.sampleRate, 1, 3),
          );
          extra.push({
            id: 'output_audio_is_fetched_track',
            pass: match,
            evidence: `fetched="${session.fetchedAudio.title}" duration=${session.fetchedAudio.duration}s signature=${match ? 'match' : 'diff'}`,
          });
        }
        const all = [...graded.checks, ...extra];
        record('youtube-soundtrack-video', all.every(c => c.pass) ? 'PASS' : 'FAIL', all);
      }
    } catch (error) {
      record('youtube-soundtrack-video', 'FAIL', [{ id: 'run', pass: false, evidence: `error=${error.message}` }]);
    }
  }

  if (wanted('youtube-soundtrack-still')) {
    const task = tasks['youtube-soundtrack-still'];
    try {
      const { graded, reply } = await runChatTask(task, manifest, {
        mediaOverride: { type: 'image', width: 1280, height: 720 },
      });
      record('youtube-soundtrack-still', graded.pass ? 'PASS' : 'FAIL', graded.checks,
        `web refuses photos in youtube_soundtrack today; reply: ${String(reply).slice(0, 160)}`);
    } catch (error) {
      record('youtube-soundtrack-still', 'FAIL', [{ id: 'run', pass: false, evidence: `error=${error.message}` }]);
    }
  }

  if (wanted('consent-once')) {
    try { await consentOnce(); } catch (error) {
      record('consent-once', 'FAIL', [{ id: 'run', pass: false, evidence: `error=${error.message}` }]);
    }
  }
  if (wanted('consent-decline')) {
    try { await consentDecline(); } catch (error) {
      record('consent-decline', 'FAIL', [{ id: 'run', pass: false, evidence: `error=${error.message}` }]);
    }
  }

  const failed = results.filter(r => r.verdict === 'FAIL');
  const blocked = results.filter(r => r.verdict === 'ENV BLOCK');
  console.log(`\n${results.length - failed.length - blocked.length}/${results.length} passed, ${failed.length} failed, ${blocked.length} env-blocked`);
  await mkdir(path.join(HERE, 'results'), { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await writeFile(path.join(HERE, 'results', `batch2-live-${stamp}.json`), JSON.stringify({ ranAt: new Date().toISOString(), base: BASE, results }, null, 2));
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  console.error(`FAIL  batch-2 live E2E crashed: ${error.message}`);
  process.exit(1);
});
