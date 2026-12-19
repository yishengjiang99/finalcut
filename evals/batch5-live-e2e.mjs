// Batch-5 live E2E: the 2026-12-18 GBK-composer routing regressions
// (issue #187 item 3), run against PRODUCTION (https://grepawk.com) through
// the sandbox session, shaped like the REAL app request: POST /api/chat with
// execution:"client" and the user agent the shipped iOS app actually sends.
//
//   SANDBOX_TOKEN_FILE=~/workspace/e2e-finalcap/sandbox-token.txt \
//     node evals/batch5-live-e2e.mjs [--only <task-id>]
//
// Round 2 (2026-12-19): round 1 replayed as FinalCap-iOS/66 — the TestFlight
// run number — and passed, but the user's phone still failed. Production
// nginx logs show his requests arrive as FinalCap-iOS/14: the app builds its
// UA from CFBundleVersion (ios/FinalCut/Networking/APIClient.swift), and the
// shipped binary carries the Xcode project's CURRENT_PROJECT_VERSION = 14,
// not the workflow's run-number stamp. At build 14 the iOS allowlist
// withholds add_soundtrack (min build 39) and run_filter_graph (min 64) and
// offers the legacy ffmpeg_cli fallback instead, so the model had no music
// tool at all. The default UA below is therefore FinalCap-iOS/14 — the
// app-shaped request. FINALCAP_IOS_UA overrides it (e.g. FinalCap-iOS/66 to
// re-check the correctly-reporting client shape).
//
// NOT a CI test — run it by hand. The token is read from the file named by
// SANDBOX_TOKEN_FILE and never printed. Scope: ONLY the three GBK tasks
// (gbk-composer-ios, gbk-epic-orchestral-ios, gbk-add-music-chip-ios).
//
// The production planner drives; tool calls execute locally. add_soundtrack
// runs the REAL client semantics (same as batch2-live-e2e.mjs): the
// production POST /api/soundtrack/generate endpoint (the actual GBK
// create→edit→render→download path) plus the ffmpeg argv the wasm engine
// builds (src/wasm/ops/multi.js buildAddAudioTrackArgs), and the track is
// registered in the session project so soundtrack_added grades real state.
// Grading is evals/checks.mjs gradeTask — the same checks as the task JSONs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { buildAddAudioTrackArgs } from '../src/wasm/ops/multi.js';
import { gradeTask } from './checks.mjs';
// The harness executor transitively imports server modules whose config
// hard-exits without XAI_API_TOKEN / SESSION_SECRET. Every model call in
// this script goes through production HTTP, so the local copies are never
// used as credentials — stub them (same trick as evals/run-tasks.mjs) and
// import the executor dynamically, after the stubs are in place.
process.env.XAI_API_TOKEN = 'eval-live-stub-not-a-credential';
process.env.SESSION_SECRET = 'eval-live-stub-not-a-credential';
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
import { ffmpeg, ffprobe } from './media.mjs';

const BASE = process.env.FINALCAP_BASE_URL || 'https://grepawk.com';
const IOS_UA = process.env.FINALCAP_IOS_UA || 'FinalCap-iOS/14';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const TASK_IDS = ['gbk-composer-ios', 'gbk-epic-orchestral-ios', 'gbk-add-music-chip-ios'];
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
// Chat driver: the production client-execution planner over HTTP.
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
  const res = await fetch(`${BASE}/api/chat`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Cookie: cookie,
      'User-Agent': IOS_UA,
    },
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

/** add_soundtrack with the real client semantics: server generates (GBK), device mixes. */
async function liveAddSoundtrack(session, args) {
  const clip = openClip(session);
  if (clip.still) {
    return { ok: false, error: 'failed', executedOn: 'device', message: 'Failed to add soundtrack: Soundtrack is not supported for photos yet' };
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
  const trackInfo = await ffprobe(wavPath).catch(() => null);
  session.generatedTrack = {
    bytes: bytes.length,
    duration: trackInfo?.duration ?? null,
    format: res.headers.get('x-audio-format') || null,
  };
  try {
    await muxSoundtrack(session, clip, wavPath, {
      mode: originalVolume > 0 ? 'mix' : 'replace', volume: 1, startOffset: 0, originalVolume, padToVideoEnd: true,
    }, `${clip.id}-gbk-r${session.revision + 1}.mp4`);
  } catch (error) {
    session.soundtrackOutcome = { ok: false, errorText: error.message, code: 'ffmpeg_failed' };
    return { ok: false, error: 'ffmpeg_failed', executedOn: 'device', message: `Failed to add soundtrack: ${error.message}` };
  }
  session.revision += 1;
  session.audioTracks = [...session.audioTracks, { id: `music-${session.revision}`, label: 'Generated soundtrack', kind: 'music', clips: [] }];
  session.soundtrackOutcome = { ok: true };
  return {
    ok: true, executedOn: 'device',
    message: `Original soundtrack generated and added. The original audio is ${originalVolume > 0 ? `kept at ${Math.round(originalVolume * 100)}% under the music` : 'muted'}.`,
  };
}

async function executeLiveTool(session, call) {
  const args = call.arguments && typeof call.arguments === 'object' ? call.arguments : {};
  if (call.argumentsError) {
    return { ok: false, error: call.argumentsError, executedOn: 'device', message: 'Failed: invalid arguments' };
  }
  if (call.name === 'add_soundtrack') return liveAddSoundtrack(session, args);
  return executeTool(session, { name: call.name, args });
}

async function runChatTask(task, manifest) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `batch5-${task.id}-`));
  const session = await createSession({ manifest, fixture: task.fixture, task, dir });
  session.dir = dir;
  const beforeProject = JSON.parse(JSON.stringify(projectSnapshot(session)));
  let messages = [{ role: 'user', content: task.prompt }];
  const trace = [];
  let reply = '';
  let rounds = 0;
  for (let guard = 0; guard < 16; guard += 1) {
    const media = await mediaSummary(session);
    const body = await postChat({
      execution: 'client',
      messages,
      media,
      ...(session.clips.length > 1 ? { clips: session.clips.map(c => ({ id: c.id, label: c.label })) } : {}),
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

async function main() {
  const login = await fetch(`${BASE}/auth/sandbox-login?token=${encodeURIComponent(token)}`, { redirect: 'manual' });
  cookie = (login.headers.getSetCookie?.() || []).map(c => c.split(';')[0]).join('; ');
  if (login.status !== 302 || !cookie) {
    console.error(`sandbox login failed: status ${login.status}`);
    process.exit(2);
  }
  const health = await (await fetch(`${BASE}/api/health`)).json().catch(() => ({}));
  console.log(`sandbox login ok; production commit=${health.commit || 'unknown'}; running batch-5 GBK tasks against ${BASE} as ${IOS_UA}`);
  const manifest = await ensureFixtures();
  const all = await loadTaskFiles();
  const tasks = all.filter(t => TASK_IDS.includes(t.id) && (!onlyArg || t.id === onlyArg));
  if (!tasks.length) {
    console.error(`no batch-5 tasks matched${onlyArg ? ` --only ${onlyArg}` : ''}`);
    process.exit(2);
  }
  for (const task of tasks) {
    try {
      const { graded, reply, session } = await runChatTask(task, manifest);
      const extra = session.generatedTrack
        ? `generatedTrack=${session.generatedTrack.bytes}B duration=${session.generatedTrack.duration}s format=${session.generatedTrack.format}`
        : 'generatedTrack=none';
      record(task.id, graded.pass ? 'PASS' : 'FAIL', graded.checks, extra);
      console.log(`   reply: ${String(reply).slice(0, 200)}`);
      results[results.length - 1].reply = String(reply).slice(0, 500);
      results[results.length - 1].generatedTrack = session.generatedTrack || null;
    } catch (error) {
      record(task.id, 'FAIL', [{ id: 'run', pass: false, evidence: `error=${error?.message || 'task failed'}` }]);
    }
  }
  const resultsDir = path.join(HERE, 'results');
  await mkdir(resultsDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const outPath = path.join(resultsDir, `batch5-live-${stamp}.json`);
  await writeFile(outPath, JSON.stringify({ ranAt: new Date().toISOString(), base: BASE, commit: health.commit || null, userAgent: IOS_UA, results }, null, 2));
  const passed = results.filter(r => r.verdict === 'PASS').length;
  console.log(`\nbatch5: ${passed}/${results.length} passed; wrote ${outPath}`);
  process.exit(passed === results.length ? 0 : 1);
}

await main();
