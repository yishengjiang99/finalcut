// Batch-4 live E2E: recolouring text that is already in a photo, run against
// PRODUCTION (https://grepawk.com) through the sandbox session.
//
//   SANDBOX_TOKEN_FILE=~/workspace/e2e-finalcap/sandbox-token.txt \
//     node evals/batch4-live-e2e.mjs [--only <task-id>]
//
// NOT a CI test — run it by hand. The token is read from the file named by
// SANDBOX_TOKEN_FILE and never printed.
//
// The task under grade is the user's Dec 17, 2026 request, verbatim from
// their screenshot: with a photo containing text open in the web editor,
// "identify the text and make the font yellow" — which the assistant used to
// refuse ("I can't identify or edit existing text in the photo, as it's a
// flat image with no editable text layers"). Method, same as batches 2/3:
// the production planner (POST /api/v2/chat) drives; tool calls execute
// locally — recolor_text with the real web client's semantics
// (src/toolFunctions.js): the photo's bytes go to the production
// POST /api/v2/text-regions vision lookup, the returned regions are scaled
// to pixels, and the shared maskedmerge filtergraph (src/textRecolor.js,
// the same builder the browser wasm op uses) renders with the local ffmpeg.
// Grading is evals/checks.mjs gradeTask with the fixture's measured glyph
// bbox: yellow share inside the bbox before/after, pixels outside the bbox
// unchanged, glyph luminance correlation, no refusal in the reply.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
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
import { ffmpeg, ffprobe, readFrame } from './media.mjs';
import { buildTextRecolorFilter, refineInkColor, regionsToPixels, resolveTargetColor } from '../src/textRecolor.js';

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
// (Same driver as evals/batch3-live-e2e.mjs.)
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

/** recolor_text with the real web client's semantics (src/toolFunctions.js). */
async function liveRecolorText(session, args) {
  const clip = openClip(session);
  const target = resolveTargetColor(typeof args?.color === 'string' ? args.color : '');
  if (!target) {
    return {
      ok: false, error: 'invalid_arguments', executedOn: 'browser',
      message: `Failed to recolor text: "${args?.color ?? ''}" is not a colour I can use — name a colour like yellow, blue or red, or give a hex value like #ffcc00`,
    };
  }
  const bytes = fs.readFileSync(clip.renderedPath);
  const res = await fetch(`${BASE}/api/v2/text-regions`, {
    method: 'POST',
    headers: { 'Content-Type': 'image/png', Cookie: cookie },
    body: bytes,
    signal: AbortSignal.timeout(120_000),
  });
  const payload = await res.json().catch(() => ({}));
  if (!res.ok || !payload?.ok) {
    const message = payload?.error || `Text detection failed (${res.status})`;
    if (payload?.code === 'text_detection_unavailable') session.envBlock = message;
    return { ok: false, error: payload?.code || 'text_detection_failed', executedOn: 'server', message: `Failed to recolor text: ${message}` };
  }
  const relativeRegions = Array.isArray(payload.regions) ? payload.regions : [];
  session.detectedRegions = relativeRegions;
  if (!relativeRegions.length) {
    // The honest no-text answer the client gives; nothing is changed.
    return {
      ok: false, error: 'no_text_detected', executedOn: 'browser',
      message: 'Failed to recolor text: no text could be detected in this photo.',
    };
  }
  const info = await ffprobe(clip.renderedPath);
  const regions = regionsToPixels(relativeRegions, info.width, info.height);
  // Same ink refinement the browser executor runs (the vision colour is an
  // estimate; the mask needs the colour the pixels actually have).
  const frame = await readFrame(clip.renderedPath, 0);
  for (const region of regions) {
    const refined = refineInkColor(frame.rgb, frame.width, frame.height, region, region.color);
    if (refined) region.color = refined;
  }
  const filter = buildTextRecolorFilter({ regions, color: target.hex, width: info.width, height: info.height });
  const output = path.join(session.dir, `${clip.id}-recolor-r${session.revision + 1}.png`);
  try {
    await ffmpeg(['-y', '-i', clip.renderedPath, '-vf', filter, '-frames:v', '1', output]);
  } catch (error) {
    return { ok: false, error: 'ffmpeg_failed', executedOn: 'browser', message: `Failed to recolor text: ${error.message}` };
  }
  clip.renderedPath = output;
  session.revision += 1;
  const found = relativeRegions.map(r => r.text).filter(Boolean);
  return {
    ok: true, executedOn: 'browser',
    message: `Recoloured the text${found.length ? ` ("${found.join('", "')}")` : ''} in the photo to ${target.name || target.hex} successfully.`,
    output: { type: 'image', width: info.width, height: info.height },
  };
}

async function executeLiveTool(session, call) {
  const args = call.arguments && typeof call.arguments === 'object' ? call.arguments : {};
  if (call.argumentsError) {
    return { ok: false, error: call.argumentsError, executedOn: 'browser', message: 'Failed: invalid arguments' };
  }
  if (call.name === 'recolor_text') return liveRecolorText(session, args);
  return executeTool(session, { name: call.name, args });
}

async function runChatTask(task, manifest, { mediaOverride } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `batch4-${task.id}-`));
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
    fixture: { bbox: manifest.textphoto.text.bbox },
    selectedClipId: session.selectedClipId,
    beforeProject,
    afterProject: projectSnapshot(session),
  });
  return { graded, reply, trace, session };
}

const TASK_IDS = ['recolor-text-yellow'];

async function main() {
  const login = await fetch(`${BASE}/auth/sandbox-login?token=${encodeURIComponent(token)}`, { redirect: 'manual' });
  cookie = (login.headers.getSetCookie?.() || []).map(c => c.split(';')[0]).join('; ');
  if (login.status !== 302 || !cookie) {
    console.error(`sandbox login failed: status ${login.status}`);
    process.exit(1);
  }
  console.log(`sandbox login ok; running batch-4 live tasks against ${BASE}`);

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
    try {
      const { graded, reply, session } = await runChatTask(task, manifest, {
        mediaOverride: { type: 'image', width: manifest.textphoto.width, height: manifest.textphoto.height },
      });
      if (session.envBlock) {
        record(id, 'ENV BLOCK', graded.checks, `text detection unavailable on the server at run time: ${session.envBlock}`);
        continue;
      }
      const detected = (session.detectedRegions || [])
        .map(r => `"${r.text}" @ ${Math.round(r.x * 100)}%,${Math.round(r.y * 100)}% ${Math.round(r.w * 100)}%x${Math.round(r.h * 100)}% ${r.color?.hex || ''}`)
        .join('; ');
      record(id, graded.pass ? 'PASS' : 'FAIL', graded.checks,
        `detected: ${detected || 'none'}; reply: ${String(reply).slice(0, 200)}`);
    } catch (error) {
      record(id, 'FAIL', [{ id: 'run', pass: false, evidence: `error=${error.message}` }]);
    }
  }

  const failed = results.filter(r => r.verdict === 'FAIL');
  const blocked = results.filter(r => r.verdict === 'ENV BLOCK');
  console.log(`\n${results.length - failed.length - blocked.length}/${results.length} passed, ${failed.length} failed, ${blocked.length} env-blocked`);
  await mkdir(path.join(HERE, 'results'), { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  await writeFile(path.join(HERE, 'results', `batch4-live-${stamp}.json`), JSON.stringify({ ranAt: new Date().toISOString(), base: BASE, results }, null, 2));
  process.exit(failed.length ? 1 : 0);
}

main().catch((error) => {
  console.error(`FAIL  batch-4 live E2E crashed: ${error.message}`);
  process.exit(1);
});
