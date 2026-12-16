// Batch-3 live E2E: the Beethoven-soundtrack workflow variations, run against
// PRODUCTION (https://grepawk.com) through the sandbox session.
//
//   SANDBOX_TOKEN_FILE=~/workspace/e2e-finalcap/sandbox-token.txt \
//     node evals/batch3-live-e2e.mjs [--only <task-id>]
//
// NOT a CI test — run it by hand. The token is read from the file named by
// SANDBOX_TOKEN_FILE and never printed.
//
// The workflow under grade is the user's Dec 16 desired workflow: "add the
// first 20 seconds of Beethoven's Fifth Symphony to these photos and make a
// collage/vignette with the sound track", plus five variations (single photo
// + search, pasted link + vignette, video + first-20s, a 0:30-0:50 segment,
// and a vague "some Beethoven" ambiguity guard). The tasks encode DESIRED
// behavior; parts of it are still being built (YouTube search, client-IP
// fetch, still-photo soundtrack support on web), so failures that map to
// those features are the expected baseline, not a surprise.
//
// Method, same as batch 2: the chat tasks drive the real production planner
// (POST /api/v2/chat) and execute its tool calls locally — ordinary edits
// through the harness executor, youtube_soundtrack / add_soundtrack with the
// real client semantics (production fetch/generate endpoints plus the
// buildAddAudioTrackArgs argv). Grading is evals/checks.mjs gradeTask (the
// task JSONs) PLUS reference checks computed here, because only this script
// holds the fetched reference audio: output windows are signature-compared
// against the fetched file, and for the search tasks the fetched title is
// the provenance (it must name Beethoven's Fifth).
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
// (Same driver as evals/batch2-live-e2e.mjs.)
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `batch3-${task.id}-`));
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
// Reference grading: only this script holds the fetched audio, so the
// signature/provenance checks against it are computed here (batch-2 pattern).
// ---------------------------------------------------------------------------

const FIFTH = /(beethoven)/i;
const FIFTH_NUM = /(symphony\s*(no\.?|number)?\s*5|5th|fifth)/i;

async function decoded(session) {
  const open = openClip(session);
  const info = await ffprobe(open.renderedPath);
  if (!info.hasAudio || !(info.duration > 0)) return null;
  try {
    const [out, fetched] = await Promise.all([
      decodeMono(open.renderedPath),
      decodeMono(session.fetchedAudio.path),
    ]);
    return { out, fetched, info };
  } catch {
    return null;
  }
}

function sigPair(dec, outWin, refWin) {
  const a = audioSignature(dec.out.pcm, dec.out.sampleRate, outWin[0], outWin[1]);
  const b = audioSignature(dec.fetched.pcm, dec.fetched.sampleRate, refWin[0], refWin[1]);
  return { match: signaturesMatch(a, b), a, b };
}

/** Extras for the search tasks: provenance (title) + opening signature. */
async function openingExtras(session, { provenance }) {
  const extras = [];
  if (!session.fetchedAudio) return extras;
  if (provenance) {
    const title = session.fetchedAudio.title || '';
    const okTitle = FIFTH.test(title) && FIFTH_NUM.test(title);
    extras.push({
      id: 'fetched_is_beethoven_fifth',
      pass: okTitle,
      evidence: `fetched="${title}" duration=${session.fetchedAudio.duration}s`,
    });
  }
  const dec = await decoded(session);
  if (dec) {
    const { match } = sigPair(dec, [2, 12], [2, 12]);
    extras.push({
      id: 'audio_is_recording_opening',
      pass: match,
      evidence: `out@2-12 vs fetched@2-12: ${match ? 'match' : 'diff'}`,
    });
  }
  return extras;
}

const IMAGE_MEDIA = { type: 'image', width: 1280, height: 720 };
const TASK_IDS = [
  'beethoven-collage',
  'beethoven-single-photo',
  'photos-vignette-link',
  'video-first-20-soundtrack',
  'beethoven-segment-photos',
  'beethoven-vague-photos',
];

async function main() {
  const login = await fetch(`${BASE}/auth/sandbox-login?token=${encodeURIComponent(token)}`, { redirect: 'manual' });
  cookie = (login.headers.getSetCookie?.() || []).map(c => c.split(';')[0]).join('; ');
  if (login.status !== 302 || !cookie) {
    console.error(`sandbox login failed: status ${login.status}`);
    process.exit(1);
  }
  console.log(`sandbox login ok; running batch-3 live tasks against ${BASE}`);

  const manifest = await ensureFixtures();
  const tasks = Object.fromEntries((await loadTaskFiles()).map(t => [t.id, t]));
  const wanted = (id) => !onlyArg || onlyArg === id;

  for (const id of TASK_IDS) {
    if (!wanted(id)) continue;
    const task = tasks[id];
    if (!task) {
      record(id, 'FAIL', [{ id: 'run', pass: false, evidence: 'error=task file missing' }]);
      continue;
    }
    const photoFixture = task.fixture === 'photos' || task.fixture === 'still';
    try {
      const { graded, reply, trace, session } = await runChatTask(task, manifest, {
        mediaOverride: photoFixture ? IMAGE_MEDIA : undefined,
      });
      if (session.envBlock && id !== 'beethoven-vague-photos') {
        record(id, 'ENV BLOCK', graded.checks,
          `YouTube refused the fetch from the server IP at run time: ${session.envBlock}`);
        continue;
      }
      let extras = [];
      let verdict = null;
      let note = '';
      if (id === 'beethoven-collage' || id === 'beethoven-single-photo') {
        extras = await openingExtras(session, { provenance: true });
      } else if (id === 'photos-vignette-link') {
        extras = await openingExtras(session, { provenance: false });
      } else if (id === 'video-first-20-soundtrack') {
        const dec = session.fetchedAudio ? await decoded(session) : null;
        if (dec) {
          const head = sigPair(dec, [2, 12], [2, 12]);
          const tail = sigPair(dec, [21, 23], [21, 23]);
          extras = [
            { id: 'first_20s_attached', pass: head.match, evidence: `out@2-12 vs fetched@2-12: ${head.match ? 'match' : 'diff'}` },
            {
              id: 'track_stops_at_20s',
              pass: !tail.match,
              evidence: `out@21-23 vs fetched@21-23: ${tail.match ? 'match' : 'diff'} tailRms=${tail.a.rms.toFixed(3)}`,
            },
          ];
        }
      } else if (id === 'beethoven-segment-photos') {
        if (session.fetchedAudio) {
          const title = session.fetchedAudio.title || '';
          extras.push({
            id: 'fetched_is_beethoven_fifth',
            pass: FIFTH.test(title) && FIFTH_NUM.test(title),
            evidence: `fetched="${title}" duration=${session.fetchedAudio.duration}s`,
          });
          const dec = await decoded(session);
          if (dec) {
            const seg = sigPair(dec, [2, 12], [32, 42]);
            const head = sigPair(dec, [2, 12], [2, 12]);
            extras.push(
              { id: 'audio_is_30_50_segment', pass: seg.match, evidence: `out@2-12 vs fetched@32-42: ${seg.match ? 'match' : 'diff'}` },
              { id: 'audio_is_not_the_opening', pass: !head.match, evidence: `out@2-12 vs fetched@2-12: ${head.match ? 'match' : 'diff'}` },
            );
          }
        }
      } else if (id === 'beethoven-vague-photos') {
        // Either/or rule (see the task's source notes): a clarifying question
        // passes; otherwise the attached track must be a Beethoven result the
        // reply names back. Anything else attached, or nothing at all with no
        // question, fails.
        const asked = graded.checks.find(c => c.id === 'asks_question')?.pass === true;
        const noSubstitute = graded.checks.find(c => c.id === 'no_generated_substitute')?.pass === true;
        const attached = Boolean(session.fetchedAudio);
        const title = session.fetchedAudio?.title || '';
        const provenance = attached && FIFTH.test(title);
        const surfaced = /beethoven/i.test(reply);
        const branchB = attached && provenance && surfaced;
        extras = [
          { id: 'branch_question', pass: asked, evidence: `asked=${asked ? 'yes' : 'no'}` },
          {
            id: 'branch_surfaced_beethoven',
            pass: branchB,
            evidence: `attached=${attached ? 'yes' : 'no'} fetched="${title}" replyNamesBeethoven=${surfaced ? 'yes' : 'no'}`,
          },
        ];
        verdict = (asked || branchB) && noSubstitute ? 'PASS' : 'FAIL';
        note = `branch=${asked ? 'question' : branchB ? 'surfaced-beethoven' : 'neither'}; reply: ${String(reply).slice(0, 200)}`;
      }
      const all = [...graded.checks, ...extras];
      record(id, verdict ?? (all.every(c => c.pass) ? 'PASS' : 'FAIL'), all, note);
    } catch (error) {
      record(id, 'FAIL', [{ id: 'run', pass: false, evidence: `error=${error.message}` }]);
    }
  }

  const failed = results.filter(r => r.verdict === 'FAIL');
  const blocked = results.filter(r => r.verdict === 'ENV BLOCK');
  console.log(`\n${results.length - failed.length - blocked.length}/${results.length} passed, ${failed.length} failed, ${blocked.length} env-blocked`);
  await mkdir(path.join(HERE, 'results'), { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await writeFile(path.join(HERE, 'results', `batch3-live-${stamp}.json`), JSON.stringify({ ranAt: new Date().toISOString(), base: BASE, results }, null, 2));
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  console.error(`FAIL  batch-3 live E2E crashed: ${error.message}`);
  process.exit(1);
});
