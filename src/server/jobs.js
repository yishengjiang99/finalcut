import express from 'express';
import { promises as fs } from 'fs';
import path from 'path';
import { createHash, randomBytes, randomUUID } from 'crypto';
import { TMP_DIR, APP_BASE_URL } from './config.js';
import {
  apiLimiter,
  videoProcessLimiter,
  requireAuthenticatedUser,
  requireInferenceAccess,
  requireActiveSubscription,
  uploadSingle,
  getBaseUrlFromRequest,
  isValidSampleModeRequest,
} from './middleware.js';
import {
  processMediaToFile,
  OpValidationError,
  assertOperationSupported,
  buildVisualFilter,
  resolveImageOutputMeta,
  validateVideoOperation,
} from './ffmpegOps.js';
import { detectMediaType, MEDIA_TYPE_IMAGE, MEDIA_TYPE_VIDEO } from './mediaType.js';
import { analyzeMediaFile, fingerprintFile, mediaAnalysisEnabled } from './mediaAnalysis.js';
import { searchMediaIndex, summarizeMediaIndex } from './mediaIndex.js';
import { getMediaIndexStore } from './mediaIndexStore.js';
import { validateEditRange } from './editTarget.js';

/** @type {Map<string, object>} */
const jobs = new Map();

const JOBS_DIR = path.join(TMP_DIR, 'finalcut-jobs');

// Job state lives in this process's memory (and TMP_DIR, which systemd's PrivateTmp wipes on every
// restart), and every push to main restarts the service. Job ids therefore carry a per-process boot
// id, so a poll for an id from before a restart can be told apart from a plain unknown id and
// answered with a retryable code (`job_lost`) instead of a bare 404.
let BOOT_ID = randomBytes(4).toString('hex');
const JOB_ID_RE = /^j([0-9a-f]{8})_[0-9a-f-]{36}$/;

export function newJobId() {
  return `j${BOOT_ID}_${randomUUID()}`;
}

/** 'job_lost' (made by a previous process: restart/deploy), 'job_expired' (this process dropped it), or undefined. */
export function missingJobCode(id) {
  const m = JOB_ID_RE.exec(String(id || ''));
  if (!m) return undefined;
  return m[1] === BOOT_ID ? 'job_expired' : 'job_lost';
}

/** 404 body for an unknown job id. `error` keeps its old text; `code` and `retryable` are additive. */
export function jobNotFoundBody(id, error = 'Job not found') {
  const code = missingJobCode(id);
  return code ? { error, code, retryable: true } : { error };
}

/** Jobs a restart would break: still running, or finished but not yet picked up by the client. */
export function pendingJobCount() {
  let n = 0;
  for (const j of jobs.values()) {
    if (j.status === 'queued' || j.status === 'running') n += 1;
    else if (j.status === 'succeeded' && (j.resultJson || j.resultPath) && !j.resultFetched) n += 1;
  }
  return n;
}

/**
 * Graceful shutdown helper: wait (up to maxMs) until no job is pending, so a deploy does not kill the
 * jobs of users who are mid-request. Resolves with the number still pending.
 */
export async function waitForJobsToSettle({ maxMs = 45_000, pollMs = 500 } = {}) {
  const deadline = Date.now() + maxMs;
  while (pendingJobCount() > 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
  }
  return pendingJobCount();
}

/** Test hook: forget every job and pretend the process restarted (new boot id). */
export function _simulateRestartForTests() {
  jobs.clear();
  BOOT_ID = randomBytes(4).toString('hex');
}

async function ensureJobsDir() {
  await fs.mkdir(JOBS_DIR, { recursive: true });
}

export function publicJob(job, baseUrl) {
  const body = {
    jobId: job.id,
    status: job.status,
    progress: job.progress,
    error: job.error || undefined,
    // Machine-readable failure code (e.g. "unsupported_image_format" for undecodable HEIC).
    code: job.errorCode || undefined,
    operation: job.operation,
    // "image" for photos, "video" otherwise — lets clients pick an image vs player view.
    mediaType: job.mediaType || MEDIA_TYPE_VIDEO,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
  };
  // Small tool-specific result metadata (e.g. lyric_captions: song title/artist/link).
  if (job.status === 'succeeded' && job.summary) body.summary = job.summary;
  if (job.status === 'succeeded' && job.resultContentType) {
    body.resultUrl = `${baseUrl}/api/jobs/${job.id}/result`;
    body.contentType = job.resultContentType;
  }
  return body;
}

function getJobBaseUrl(req, job) {
  if (job.baseUrl) return job.baseUrl;
  if (APP_BASE_URL) return APP_BASE_URL.replace(/\/+$/, '');
  return getBaseUrlFromRequest(req);
}

async function runProcessVideoJob(job) {
  job.status = 'running';
  job.progress = 0;
  job.updatedAt = new Date().toISOString();
  try {
    await ensureJobsDir();
    const outputPath = job.mediaType === MEDIA_TYPE_IMAGE
      ? path.join(JOBS_DIR, `${job.id}.out.${job.expectedOutputExt || 'img'}`)
      : path.join(JOBS_DIR, `${job.id}.out`);
    const { contentType, outputExt, mediaType } = await processMediaToFile({
      mediaType: job.mediaType,
      imageFormat: job.imageFormat,
      inputPath: job.inputPath,
      inputMime: job.inputMime,
      operation: job.operation,
      args: job.args,
      outputPath,
    });
    job.resultPath = outputPath;
    job.resultContentType = contentType;
    job.resultExt = outputExt;
    job.mediaType = mediaType || job.mediaType;
    job.status = 'succeeded';
    job.progress = 1;
    job.updatedAt = new Date().toISOString();
  } catch (err) {
    console.error(`Job ${job.id} failed:`, err);
    job.status = 'failed';
    job.error = err.message || 'Processing failed';
    if (err instanceof OpValidationError) job.errorCode = err.code;
    job.updatedAt = new Date().toISOString();
  } finally {
    if (job.inputPath) {
      fs.unlink(job.inputPath).catch(() => {});
      job.inputPath = null;
    }
  }
}

/**
 * Register a custom async job (same store, poll and result routes as process-video).
 * `runner(job)` writes job.resultPath/resultContentType (and optionally job.summary) and may
 * update job.progress; a thrown error with `.code` becomes the job's machine-readable code.
 */
export async function enqueueCustomJob(fields, runner) {
  await ensureJobsDir();
  const now = new Date().toISOString();
  const job = {
    id: newJobId(),
    status: 'queued',
    progress: 0,
    error: null,
    mediaType: MEDIA_TYPE_VIDEO,
    resultPath: null,
    resultContentType: null,
    createdAt: now,
    updatedAt: now,
    ...fields,
  };
  jobs.set(job.id, job);
  setImmediate(async () => {
    job.status = 'running';
    job.updatedAt = new Date().toISOString();
    try {
      await runner(job);
      job.status = 'succeeded';
      job.progress = 1;
    } catch (err) {
      console.error(`Job ${job.id} (${job.operation}) failed:`, err?.message || err);
      job.status = 'failed';
      job.error = err?.message || 'Processing failed';
      if (err?.code && typeof err.code === 'string') job.errorCode = err.code;
    } finally {
      job.updatedAt = new Date().toISOString();
      if (job.inputPath) {
        fs.unlink(job.inputPath).catch(() => {});
        job.inputPath = null;
      }
    }
  });
  return job;
}

export { JOBS_DIR, getJobBaseUrl };

/**
 * Search one analyze-media job's stored MediaIndex (the search_media query
 * half, docs/api/MEDIA_ANALYSIS.md). Pure over the job object so it can be
 * unit-tested without HTTP. Returns { status, body } for the route.
 */
export function mediaSearchForJob(job, args = {}) {
  if (!job || job.operation !== 'analyze_media' || !job.mediaIndex) {
    return { status: 404, body: { error: 'Media index not found', code: 'media_index_not_found' } };
  }
  const source = args && typeof args === 'object' ? args : {};
  const result = searchMediaIndex(job.mediaIndex, {
    query: source.query,
    kinds: source.kinds,
    range: source.range,
    limit: source.limit,
    cursor: source.cursor,
  });
  if (!result.ok) return { status: 400, body: { error: result.error, code: result.code } };
  return { status: 200, body: result };
}

function transcriptCacheKey(transcript) {
  if (!Array.isArray(transcript) || !transcript.length) return 'asr';
  return createHash('sha256').update(JSON.stringify(transcript)).digest('hex').slice(0, 16);
}

/** Rebuild a succeeded analyze-media job from a persisted index (after a restart). */
export function jobFromPersistedIndex(record) {
  if (!record?.mediaIndex) return null;
  return {
    id: record.jobId,
    userId: record.userId ?? null,
    operation: 'analyze_media',
    status: 'succeeded',
    progress: 1,
    error: null,
    mediaIndex: record.mediaIndex,
    resultJson: record.mediaIndex,
    resultContentType: 'application/json',
    summary: record.summary || summarizeMediaIndex(record.mediaIndex),
    createdAt: record.createdAt,
    updatedAt: record.createdAt,
    mediaType: 'video',
  };
}

async function loadAnalyzeJob(id) {
  const live = jobs.get(id);
  if (live) return live;
  const record = await getMediaIndexStore().getByJobId(id);
  return jobFromPersistedIndex(record);
}

const router = express.Router();

/**
 * Detect photo vs video for an uploaded file and validate the operation for it.
 * Throws OpValidationError (400) for unsupported/invalid ops.
 */
export async function classifyAndValidateUpload({ buffer, mimetype, filename, inputPath, operation, args, probe }) {
  const detected = await detectMediaType({ buffer, mimetype, filename, inputPath, probe });
  assertOperationSupported(operation, detected.mediaType);
  let expectedOutputExt = null;
  if (detected.mediaType === MEDIA_TYPE_IMAGE) {
    buildVisualFilter(operation, args, MEDIA_TYPE_IMAGE);
    expectedOutputExt = resolveImageOutputMeta(detected.imageFormat, operation, args).outputExt;
  } else {
    validateVideoOperation(operation, args);
  }
  return { ...detected, expectedOutputExt };
}

/**
 * Enqueue an async process-video job (multipart — mobile-friendly).
 * Accepts videos and photos (jpg/png/webp/heic). Sync POST /api/process-video is separate.
 *
 * POST /api/jobs/process-video
 * multipart fields: video (file — a video or a photo), operation (string), args (JSON string, optional)
 * → 202 { jobId, status: "queued", mediaType: "image"|"video", pollUrl }
 * → 400 { error } for unsupported operations (e.g. trim_video on a photo) or invalid args
 */
router.post(
  '/api/jobs/process-video',
  videoProcessLimiter,
  requireAuthenticatedUser,
  requireInferenceAccess,
  uploadSingle('video'),
  async (req, res) => {
    let inputPath = null;
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No video file provided (multipart field "video")' });
      }
      const operation = req.body?.operation;
      if (!operation || typeof operation !== 'string') {
        return res.status(400).json({ error: 'operation is required' });
      }

      let args = {};
      if (req.body?.args) {
        try {
          args = typeof req.body.args === 'string' ? JSON.parse(req.body.args) : req.body.args;
        } catch {
          return res.status(400).json({ error: 'args must be valid JSON', code: 'invalid_arguments' });
        }
      }

      if (!args || typeof args !== 'object' || Array.isArray(args)) args = {};

      await ensureJobsDir();
      const id = newJobId();
      inputPath = path.join(JOBS_DIR, `${id}.in`);
      await fs.writeFile(inputPath, req.file.buffer);

      const detected = await classifyAndValidateUpload({
        buffer: req.file.buffer,
        mimetype: req.file.mimetype,
        filename: req.file.originalname,
        inputPath,
        operation,
        args,
      });

      const baseUrl = getBaseUrlFromRequest(req);
      const job = {
        id,
        userId: req.user?.id ?? null,
        sampleMode: isValidSampleModeRequest(req),
        status: 'queued',
        progress: 0,
        error: null,
        operation,
        args,
        inputPath,
        inputMime: req.file.mimetype || 'video/mp4',
        mediaType: detected.mediaType,
        imageFormat: detected.imageFormat,
        expectedOutputExt: detected.expectedOutputExt,
        resultPath: null,
        resultContentType: null,
        baseUrl,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      jobs.set(id, job);
      inputPath = null; // owned by the job now

      setImmediate(() => {
        runProcessVideoJob(job).catch((err) => {
          console.error(`Unhandled job error ${id}:`, err);
          job.status = 'failed';
          job.error = err.message || 'Processing failed';
          job.updatedAt = new Date().toISOString();
        });
      });

      return res.status(202).json({
        jobId: id,
        status: 'queued',
        mediaType: job.mediaType,
        pollUrl: `${baseUrl}/api/jobs/${id}`,
      });
    } catch (error) {
      if (inputPath) fs.unlink(inputPath).catch(() => {});
      if (error instanceof OpValidationError) {
        return res.status(error.statusCode).json(error.toJSON());
      }
      console.error('Error enqueueing process-video job:', error);
      return res.status(500).json({ error: 'Failed to enqueue job' });
    }
  }
);

/** Parse an optional JSON multipart field. Returns { value } or { error }. */
function parseAnalysisJsonField(value, label) {
  if (value === undefined || value === null || value === '') return { value: undefined };
  if (typeof value !== 'string') return { value };
  try {
    return { value: JSON.parse(value) };
  } catch {
    return { error: `${label} must be valid JSON` };
  }
}

/**
 * Enqueue a media-analysis job (Phase A, docs/api/MEDIA_ANALYSIS.md).
 * The upload is analyzed on the server into a MediaIndex; no new media is
 * produced. Poll like any job; GET /api/jobs/:id/result returns the index
 * JSON, and POST /api/jobs/:id/search queries it.
 *
 * POST /api/jobs/analyze-media
 * multipart fields: video (file), features (JSON array, optional),
 * range (JSON {start, end}, optional), transcript (JSON array of caption
 * segments {start, end, speaker, text}, optional), assetId (string, optional)
 * → 202 { jobId, status: "queued", pollUrl }
 */
router.post(
  '/api/jobs/analyze-media',
  videoProcessLimiter,
  requireAuthenticatedUser,
  requireInferenceAccess,
  uploadSingle('video'),
  async (req, res) => {
    if (!mediaAnalysisEnabled()) return res.status(404).json({ error: 'Not found' });
    let inputPath = null;
    try {
      if (!req.file) {
        return res.status(400).json({ error: 'No media file provided (multipart field "video")' });
      }
      const featuresField = parseAnalysisJsonField(req.body?.features, 'features');
      if (featuresField.error) return res.status(400).json({ error: featuresField.error, code: 'invalid_arguments' });
      const features = featuresField.value;
      if (features !== undefined && (!Array.isArray(features) || features.some(f => typeof f !== 'string'))) {
        return res.status(400).json({ error: 'features must be an array of signal names', code: 'invalid_arguments' });
      }
      const rangeField = parseAnalysisJsonField(req.body?.range, 'range');
      if (rangeField.error) return res.status(400).json({ error: rangeField.error, code: 'invalid_arguments' });
      const range = rangeField.value;
      if (range !== undefined && range !== null) {
        const rangeError = validateEditRange(range);
        if (rangeError) return res.status(400).json({ error: rangeError, code: 'invalid_arguments' });
      }
      const transcriptField = parseAnalysisJsonField(req.body?.transcript, 'transcript');
      if (transcriptField.error) return res.status(400).json({ error: transcriptField.error, code: 'invalid_arguments' });
      const transcript = transcriptField.value;
      if (transcript !== undefined && !Array.isArray(transcript)) {
        return res.status(400).json({ error: 'transcript must be an array of caption segments', code: 'invalid_arguments' });
      }
      const assetId = typeof req.body?.assetId === 'string' && req.body.assetId ? req.body.assetId.slice(0, 128) : undefined;

      await ensureJobsDir();
      inputPath = path.join(JOBS_DIR, `${randomUUID()}.in`);
      await fs.writeFile(inputPath, req.file.buffer);
      const baseUrl = getBaseUrlFromRequest(req);
      const job = await enqueueCustomJob({
        userId: req.user?.id ?? null,
        sampleMode: isValidSampleModeRequest(req),
        operation: 'analyze_media',
        args: { features: features ?? null, range: range ?? null },
        inputPath,
        inputMime: req.file.mimetype || 'video/mp4',
        baseUrl,
      }, async (j) => {
        // Read the path from the job, not the route-local variable: the
        // runner executes after the handler returns (and nulls its local).
        const transcriptKey = transcriptCacheKey(transcript);
        let fingerprint = null;
        try {
          fingerprint = await fingerprintFile(j.inputPath);
        } catch {
          fingerprint = null;
        }
        const store = getMediaIndexStore();
        if (fingerprint) {
          const cached = await store.getByFingerprint({
            userId: j.userId,
            fingerprint,
            range: range ?? null,
            features: features ?? null,
            transcriptKey,
          }).catch(() => null);
          if (cached?.mediaIndex && cached.mediaIndex.status !== 'failed') {
            j.mediaIndex = cached.mediaIndex;
            j.resultJson = cached.mediaIndex;
            j.resultContentType = 'application/json';
            j.summary = cached.summary || summarizeMediaIndex(cached.mediaIndex);
            await store.save({
              jobId: j.id,
              userId: j.userId,
              mediaIndex: cached.mediaIndex,
              summary: j.summary,
              range: range ?? null,
              features: features ?? null,
              transcriptKey,
            }).catch((error) => {
              console.error('Failed to persist reused media index:', error?.message || error);
            });
            return;
          }
        }
        const index = await analyzeMediaFile({
          inputPath: j.inputPath,
          assetId,
          features,
          range: range ?? undefined,
          transcriptSegments: transcript,
        });
        j.mediaIndex = index;
        j.resultJson = index;
        j.resultContentType = 'application/json';
        j.summary = summarizeMediaIndex(index);
        await store.save({
          jobId: j.id,
          userId: j.userId,
          mediaIndex: index,
          summary: j.summary,
          range: range ?? null,
          features: features ?? null,
          transcriptKey,
        }).catch((error) => {
          console.error('Failed to persist media index:', error?.message || error);
        });
      });
      inputPath = null; // owned by the job now (deleted when it finishes)
      return res.status(202).json({
        jobId: job.id,
        status: job.status,
        pollUrl: `${baseUrl}/api/jobs/${job.id}`,
      });
    } catch (error) {
      if (inputPath) fs.unlink(inputPath).catch(() => {});
      console.error('Error enqueueing analyze-media job:', error);
      return res.status(500).json({ error: 'Failed to enqueue analysis' });
    }
  }
);

/**
 * Search the MediaIndex of an analyze-media job (the search_media query).
 * POST /api/jobs/:id/search with a JSON body { query, kinds, range, limit, cursor }.
 * Ownership rules match the poll route: another user's job is a 404.
 */
router.post(
  '/api/jobs/:id/search',
  apiLimiter,
  requireAuthenticatedUser,
  requireActiveSubscription,
  async (req, res) => {
    if (!mediaAnalysisEnabled()) return res.status(404).json({ error: 'Not found' });
    const job = await loadAnalyzeJob(req.params.id);
    if (!job) {
      return res.status(404).json(jobNotFoundBody(req.params.id));
    }
    const sample = isValidSampleModeRequest(req);
    if (!sample && job.userId != null && req.user?.id != null && job.userId !== req.user.id) {
      return res.status(404).json({ error: 'Media index not found', code: 'media_index_not_found' });
    }
    const { status, body } = mediaSearchForJob(job, req.body);
    return res.status(status).json(body);
  }
);

/**
 * Poll job status (poll-only v1 — no SSE).
 * GET /api/jobs/:id → { jobId, status, progress?, error?, resultUrl? }
 * status: queued | running | succeeded | failed
 */
router.get(
  '/api/jobs/:id',
  // Status polls are cheap reads; the 20-per-15-min video budget would 429 a client that polls a
  // one-minute job every few seconds.
  apiLimiter,
  requireAuthenticatedUser,
  requireActiveSubscription,
  async (req, res) => {
    let job = jobs.get(req.params.id);
    if (!job) {
      const restored = await loadAnalyzeJob(req.params.id);
      if (restored) job = restored;
    }
    if (!job) {
      return res.status(404).json(jobNotFoundBody(req.params.id));
    }
    const sample = isValidSampleModeRequest(req);
    if (!sample && job.userId != null && req.user?.id != null && job.userId !== req.user.id) {
      // Someone else's job: indistinguishable from an unknown id (no code, nothing to retry).
      return res.status(404).json({ error: 'Job not found' });
    }
    return res.json(publicJob(job, getJobBaseUrl(req, job)));
  }
);

/**
 * Download job result media (absolute resultUrl points here).
 */
router.get(
  '/api/jobs/:id/result',
  videoProcessLimiter,
  requireAuthenticatedUser,
  requireActiveSubscription,
  async (req, res) => {
    let job = jobs.get(req.params.id);
    if (!job) {
      const restored = await loadAnalyzeJob(req.params.id);
      if (restored) job = restored;
    }
    if (!job) return res.status(404).json(jobNotFoundBody(req.params.id, 'Result not available'));
    if (job.status !== 'succeeded' || (!job.resultPath && !job.resultJson)) {
      return res.status(404).json({ error: 'Result not available' });
    }
    const sample = isValidSampleModeRequest(req);
    if (!sample && job.userId != null && req.user?.id != null && job.userId !== req.user.id) {
      return res.status(404).json({ error: 'Result not available' });
    }
    job.resultFetched = true; // no longer holds up a graceful shutdown
    // JSON results (lyric_captions) are kept in memory, never written to disk.
    if (job.resultJson) return res.json(job.resultJson);
    try {
      await fs.access(job.resultPath);
    } catch {
      return res.status(404).json({ error: 'Result file missing' });
    }
    res.set('Content-Type', job.resultContentType || 'application/octet-stream');
    res.set('X-Media-Type', job.mediaType || MEDIA_TYPE_VIDEO);
    if (job.resultExt) {
      res.set('Content-Disposition', `inline; filename="finalcap-${job.id}.${job.resultExt}"`);
    }
    return res.sendFile(path.resolve(job.resultPath), { headers: { 'Content-Type': job.resultContentType || 'application/octet-stream' } });
  }
);

export { router as jobsRouter, jobs as _jobsForTests };
