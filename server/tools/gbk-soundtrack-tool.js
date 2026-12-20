// add_soundtrack: generates an original music track with GBK's hosted MCP
// (create → edit → render → poll status → get artifacts) and returns the WAV to the
// editor, which mixes it in as the soundtrack (web: ffmpeg.wasm, iOS: on device).
// Off switch: SOUNDTRACK_ENABLED=0. Auth: GBK_MCP_TOKEN, a Bearer token for FinalCap's
// GBK service principal (gbk:compositions.write, gbk:renders.create, gbk:artifacts.read).
import express from 'express';
import { createHash, randomUUID } from 'crypto';
import { SOUNDTRACK_MIN_SECONDS, SOUNDTRACK_MAX_SECONDS, SOUNDTRACK_STYLES } from '../../src/server/soundtrackTool.js';
import { humanizeSoundtrackError, isStaleRevisionError } from '../../src/server/soundtrackErrors.js';
import { openProgressStream, wantsProgressStream } from '../../src/server/progressStream.js';
import { videoProcessLimiter, requireAuthenticatedUser, requireInferenceAccess } from '../../src/server/middleware.js';

export const GBK_MCP_URL = process.env.GBK_MCP_URL || 'https://compose.grepawk.com/mcp';
const POLL_DEADLINE_MS = 150_000;
/** After a render completes, its artifacts record can lag; poll this long before believing there is no audio. */
const ARTIFACTS_WAIT_MS = 30_000;
const ARTIFACTS_POLL_MS = 2_000;
/** Stage labels sent to clients that ask for progress (SSE). */
export const SOUNDTRACK_STAGES = { composing: 'Composing track…', rendering: 'Rendering audio…', downloading: 'Downloading audio…' };
const CACHE_MAX = 50;

export class SoundtrackError extends Error {
  constructor(code, status, message) { super(message); this.name = 'SoundtrackError'; this.code = code; this.status = status; }
}

/** Validate the body of POST /api/soundtrack/generate. Throws SoundtrackError. */
export function parseSoundtrackRequest(body = {}) {
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim().slice(0, 500) : '';
  if (!prompt) throw new SoundtrackError('invalid_request', 400, 'A soundtrack prompt is required');
  const d = Number(body.duration_seconds);
  if (!Number.isFinite(d) || d <= 0) throw new SoundtrackError('invalid_request', 400, 'duration_seconds is required');
  const style = SOUNDTRACK_STYLES.includes(body.style) ? body.style : 'pop';
  const tempo = Number.isFinite(body.tempo) ? Math.min(200, Math.max(40, body.tempo)) : undefined;
  const instrumentation = Array.isArray(body.instrumentation)
    ? body.instrumentation.filter(s => typeof s === 'string' && s.trim()).map(s => s.trim().slice(0, 32)).slice(0, 12) : undefined;
  return {
    prompt, style, tempo,
    mood: typeof body.mood === 'string' && body.mood.trim() ? body.mood.trim().slice(0, 120) : undefined,
    instrumentation: instrumentation?.length ? instrumentation : undefined,
    durationSeconds: Math.round(Math.min(SOUNDTRACK_MAX_SECONDS, Math.max(SOUNDTRACK_MIN_SECONDS, d))),
  };
}

/** Minimal streamable-HTTP MCP client (GBK requires a session: initialize first). */
export function createMcpClient({ url = GBK_MCP_URL, token, fetchImpl = fetch } = {}) {
  let sessionId = null;
  let nextId = 1;
  async function post(message) {
    const res = await fetchImpl(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json', Accept: 'application/json, text/event-stream',
        Authorization: `Bearer ${token}`, ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      },
      body: JSON.stringify(message),
    });
    if (res.status === 401 || res.status === 403) throw new SoundtrackError('soundtrack_unavailable', 503, 'Music generation is not configured on the server');
    if (!res.ok) {
      const err = new SoundtrackError('soundtrack_failed', 502, `Music service error (${res.status})`);
      err.httpStatus = res.status;
      throw err;
    }
    sessionId = res.headers.get('mcp-session-id') || sessionId;
    if (message.id === undefined) return null;
    const text = await res.text();
    const payloads = /^\s*[{[]/.test(text) ? [text] : text.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5));
    for (const p of payloads) {
      const msg = JSON.parse(p);
      if (msg.id === message.id) return msg;
    }
    throw new SoundtrackError('soundtrack_failed', 502, 'Music service returned no response');
  }
  async function rpc(method, params) {
    const msg = await post({ jsonrpc: '2.0', id: nextId++, method, params });
    if (msg.error) throw new SoundtrackError('soundtrack_failed', 502, msg.error.message || 'Music service error');
    return msg.result;
  }
  return {
    async initialize() {
      await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'finalcap', version: '1' } });
      await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
    },
    /** tools/call → structured result; GBK tool errors become SoundtrackError. */
    async call(name, args) {
      const result = await rpc('tools/call', { name, arguments: args });
      let data = result?.structuredContent;
      if (!data) { try { data = JSON.parse(result?.content?.[0]?.text || '{}'); } catch { data = {}; } }
      if (result?.isError || data.ok === false) {
        const code = data.error?.code;
        if (code === 'QUOTA_EXCEEDED') throw new SoundtrackError('soundtrack_limit', 429, `Music generation limit reached: ${data.error.message}`);
        const err = new SoundtrackError('soundtrack_failed', 502, data.error?.message || `${name} failed`);
        // Keep GBK's own code (e.g. STALE_REVISION) so callers can act on it
        // instead of surfacing the raw error to the user (issue #187 item 3).
        err.gbkCode = code || null;
        throw err;
      }
      return data;
    },
  };
}

const cache = new Map(); // sha256(request) → result; renders are deterministic per inputs + seed

export function soundtrackCacheKey(req) {
  const { prompt, ...inputs } = req; // the structured inputs drive generation; prompt wording does not
  return createHash('sha256').update(JSON.stringify(inputs)).digest('hex');
}

async function readLatestRevision(mcp, compositionId, createArgs, staleError, previousRevision) {
  // Prefer an explicit re-read of the composition. If that tool is missing or
  // returns no newer revision, the create call is idempotent and returns the
  // same composition at its current revision. Last resort: the revision named
  // in GBK's stale-revision error (parsed before the message is humanized).
  try {
    const current = await mcp.call('gbk_get_composition', { compositionId });
    if (Number.isInteger(current?.revision) && current.revision !== previousRevision) return current.revision;
  } catch {
    // Fall through to the idempotent create re-read.
  }
  try {
    const current = await mcp.call('gbk_create_composition', createArgs);
    if (Number.isInteger(current?.revision) && current.revision !== previousRevision) return current.revision;
  } catch {
    // Fall through to the revision named in the error.
  }
  const named = /current revision (\d+)/.exec(staleError?.message || '');
  const fromError = named ? Number(named[1]) : null;
  if (Number.isInteger(fromError) && fromError !== previousRevision) return fromError;
  return null;
}

/** Run the GBK flow; deps.onStage(stage) reports SOUNDTRACK_STAGES keys. Resolves { bytes, mimeType, durationSeconds, compositionId, sha256, cached }. */
export async function generateSoundtrack(req, deps = {}) {
  try {
    return await generateSoundtrackInner(req, deps);
  } catch (e) {
    const mapped = humanizeSoundtrackError(e);
    const err = e instanceof SoundtrackError ? e : new SoundtrackError(mapped.code, mapped.status, mapped.message);
    err.code = mapped.code;
    err.status = mapped.status;
    err.message = mapped.message;
    throw err;
  }
}

async function generateSoundtrackInner(req, deps = {}) {
  const env = deps.env ?? process.env;
  const token = deps.token ?? env.GBK_MCP_TOKEN;
  if (!token) throw new SoundtrackError('soundtrack_unavailable', 503, 'Music generation is not configured on the server');
  const fetchImpl = deps.fetchImpl ?? fetch;
  const sleep = deps.sleep ?? (ms => new Promise(r => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const onStage = deps.onStage ?? (() => {});
  const key = soundtrackCacheKey(req);
  if (cache.has(key)) return { ...cache.get(key), cached: true };

  onStage('composing');
  const mcp = createMcpClient({ url: deps.url ?? env.GBK_MCP_URL ?? GBK_MCP_URL, token, fetchImpl });
  await mcp.initialize();
  const seed = parseInt(key.slice(0, 7), 16);
  const createArgs = {
    title: `FinalCap soundtrack ${key.slice(0, 8)}`, style: req.style, durationSeconds: req.durationSeconds, seed,
    ...(req.mood ? { mood: req.mood } : {}), ...(req.tempo ? { tempo: req.tempo } : {}),
    idempotencyKey: `fc-create-${key.slice(0, 40)}`,
  };
  const created = await mcp.call('gbk_create_composition', createArgs);
  const compositionId = created.compositionId;
  const operations = [{ type: 'generate_arrangement', style: req.style, seed, ...(Number.isInteger(created.bars) ? { bars: created.bars } : {}),
    ...(req.tempo ? { tempo: req.tempo } : {}), ...(req.instrumentation ? { instrumentation: req.instrumentation } : {}) }];
  const editOnce = (expectedRevision) => mcp.call('gbk_edit_composition', { compositionId, expectedRevision, operations });
  let edited;
  try {
    edited = await editOnce(created.revision ?? 0);
  } catch (e) {
    if (!isStaleRevisionError(e)) throw e;
    // The revision create returned is already stale by the time edit runs
    // (issue #187 item 3: "expectedRevision 1 does not match current revision
    // 2; re-read the composition and retry" surfaced verbatim to the user).
    // Re-read the latest composition revision and retry the edit once under
    // the hood. A second stale failure is humanized by generateSoundtrack.
    const previous = created.revision ?? 0;
    const revision = await readLatestRevision(mcp, compositionId, createArgs, e, previous);
    if (revision === null) throw e;
    edited = await editOnce(revision);
  }
  onStage('rendering');
  let job = await mcp.call('gbk_render_composition', {
    compositionId, ...(Number.isInteger(edited.revision) ? { revision: edited.revision } : {}), headless: true, includeMidi: false, tailSeconds: 1, waitSeconds: 50,
  });
  const deadline = now() + POLL_DEADLINE_MS;
  while (!['completed', 'failed', 'cancelled'].includes(job.status)) {
    if (!job.jobId || now() > deadline) throw new SoundtrackError('soundtrack_timeout', 504, 'The music is taking too long to render; please ask again');
    job = await mcp.call('gbk_get_render_status', { jobId: job.jobId, waitSeconds: 30 });
    if (!['completed', 'failed', 'cancelled'].includes(job.status)) await sleep(1000);
  }
  if (job.status !== 'completed') throw new SoundtrackError('soundtrack_failed', 502, job.error?.message || 'Music render failed');
  onStage('downloading');
  let arts = await mcp.call('gbk_get_artifacts', { compositionId });
  let wav = arts.latest?.wav;
  // The artifacts record can lag render completion (issue #187 item 3: a
  // completed render answered "Music render produced no audio" on the first
  // attempt). Poll briefly before believing there is no audio.
  const artifactsDeadline = now() + ARTIFACTS_WAIT_MS;
  while (!wav?.downloadUrl && !wav?.artifactId && now() < artifactsDeadline) {
    await sleep(ARTIFACTS_POLL_MS);
    arts = await mcp.call('gbk_get_artifacts', { compositionId });
    wav = arts.latest?.wav;
  }
  if (!wav?.downloadUrl && !wav?.artifactId) throw new SoundtrackError('soundtrack_failed', 502, 'Music render produced no audio');
  let bytes;
  if (wav.downloadUrl) {
    const dl = await fetchImpl(wav.downloadUrl);
    if (!dl.ok) throw new SoundtrackError('soundtrack_failed', 502, 'Could not download the rendered music');
    bytes = Buffer.from(await dl.arrayBuffer());
  } else {
    // GBK's export gate withholds downloadUrl unless the composition's owner
    // is Pro (the FinalCap service principal is not), so a completed render
    // used to fail here with "no audio" even though the WAV exists. The
    // bytes are still served inline to the owning principal — only the
    // ?download=1 attachment form is Pro-gated — at the MCP origin's
    // artifacts endpoint, with the same Bearer token (gbk:artifacts.read).
    const origin = new URL(deps.url ?? env.GBK_MCP_URL ?? GBK_MCP_URL).origin;
    const dl = await fetchImpl(`${origin}/api/mcp/artifacts/${wav.artifactId}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!dl.ok) throw new SoundtrackError('soundtrack_failed', 502, 'Could not download the rendered music');
    bytes = Buffer.from(await dl.arrayBuffer());
  }
  const result = { bytes, mimeType: wav.mimeType || 'audio/wav', durationSeconds: req.durationSeconds, compositionId, sha256: wav.sha256 || '' };
  if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value);
  cache.set(key, result);
  return { ...result, cached: false };
}

export const _clearSoundtrackCache = () => cache.clear();

export const soundtrackRouter = express.Router();

// Same access chain as youtube-audio: a generation counts as one AI edit for free-tier installs.
soundtrackRouter.post('/api/soundtrack/generate', express.json({ limit: '10kb' }),
  videoProcessLimiter, requireAuthenticatedUser, requireInferenceAccess, async (req, res) => {
    const started = Date.now();
    let parsed;
    try { parsed = parseSoundtrackRequest(req.body || {}); } catch (e) { return sendFailure(res, e, started); }
    // Accept: text/event-stream → stage + heartbeat events, then the WAV as base64 in `result`.
    // Heartbeats also keep proxies (60s read timeouts) from cutting a long render.
    if (wantsProgressStream(req)) {
      const stream = openProgressStream(res);
      try {
        const out = await generateSoundtrack(parsed, { onStage: s => stream.progress(s, SOUNDTRACK_STAGES[s]) });
        logCompleted(out, started);
        return stream.result({ mimeType: out.mimeType, durationSeconds: out.durationSeconds, cached: out.cached, audioBase64: out.bytes.toString('base64') });
      } catch (e) {
        const f = failure(e, started);
        return stream.error({ error: f.message, code: f.code, status: f.status });
      }
    }
    try {
      const out = await generateSoundtrack(parsed);
      logCompleted(out, started);
      res.set('Content-Type', out.mimeType);
      res.set('X-Audio-Duration', String(out.durationSeconds));
      res.set('X-Audio-Cached', out.cached ? 'true' : 'false');
      return res.send(out.bytes);
    } catch (e) {
      return sendFailure(res, e, started);
    }
  });

function logCompleted(out, started) {
  console.log(JSON.stringify({ event: 'soundtrack_generation_completed', ms: Date.now() - started, cached: out.cached, id: randomUUID() }));
}

function failure(e, started) {
  const mapped = humanizeSoundtrackError(e);
  console.log(JSON.stringify({ event: 'soundtrack_generation_failed', ms: Date.now() - started, code: mapped.code || 'internal' }));
  if (!(e instanceof SoundtrackError)) console.error('soundtrack error:', e);
  return { status: mapped.status || 500, message: mapped.message, code: mapped.code || 'soundtrack_failed' };
}

function sendFailure(res, e, started) {
  const f = failure(e, started);
  return res.status(f.status).json({ error: f.message, code: f.code });
}
