// Web executor for the Phase A media analysis tools (analyze_media /
// search_media, definitions in src/server/mediaAnalysisTools.js).
//
// The web editor is local-first: media never leaves the device unless the
// user agrees. Analysis cannot run in the browser (there is no browser
// analyzer), so this executor asks for upload consent first, then runs the
// analysis on the server through the jobs API — the same surface the cloud
// edits use (POST /api/jobs/analyze-media, poll, POST /api/jobs/:id/search).
// Nothing here invents a parallel upload path.
//
// What comes back to the model is the summary form only (counts, statuses,
// loudness — see summarizeIndex / the server's summarizeMediaIndex): no asset
// bytes, no transcript text. Search results are evidence (IDs, intervals,
// short snippets), formatted by formatSearchResults.
//
// Deps are injectable (fetch, headers, consent, poll, sha256) in the style of
// lyricCaptionsClient.js so tests can drive the real module against a real
// server with only the browser seams replaced.

import { pollJob, sameOriginJobUrl } from './lyricCaptionsClient.js';

export const MEDIA_ANALYSIS_FEATURES = Object.freeze(['scenes', 'silence', 'loudness', 'black', 'transcript']);

/**
 * Schema v2 visual signals. Kept in the same order as VISION_FEATURES in
 * mediaIndex.js (a vitest locks the two lists together). The browser does not
 * import that module: it uses Node's crypto.
 */
export const VISION_FEATURE_NAMES = Object.freeze(['faces', 'people', 'animals', 'label', 'aesthetic', 'horizon']);

const FINGERPRINT_CHUNK_BYTES = 1024 * 1024;
const MAX_RESULT_TEXT = 560; // the chat loop caps tool-result text at 600 chars

async function subtleSha256Hex(bytes) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Content fingerprint of in-memory bytes, byte-for-byte the server's
 * fingerprintFile (mediaAnalysis.js): sha256 over `size:<n>\n`, the first
 * 1 MiB, and (for larger files) the last 1 MiB. Lets the client cache an
 * analysis under the same key the server mints evidence IDs from.
 */
export async function fingerprintBytes(bytes, { sha256 = subtleSha256Hex } = {}) {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const size = data.length;
  const head = data.subarray(0, Math.min(FINGERPRINT_CHUNK_BYTES, size));
  const tail = size > FINGERPRINT_CHUNK_BYTES ? data.subarray(size - FINGERPRINT_CHUNK_BYTES) : null;
  const prefix = new TextEncoder().encode(`size:${size}\n`);
  const input = new Uint8Array(prefix.length + head.length + (tail ? tail.length : 0));
  input.set(prefix, 0);
  input.set(head, prefix.length);
  if (tail) input.set(tail, prefix.length + head.length);
  return sha256(input);
}

/**
 * The summary form of a MediaIndex, mirroring the server's
 * summarizeMediaIndex: counts, statuses and silence intervals — never
 * transcript text, never asset bytes. Adds featureDetails (the analyzer's own short failure
 * notes) when a feature did not complete, so a partial index can be reported
 * honestly instead of just counted.
 */
export function summarizeIndex(index) {
  if (!index || typeof index !== 'object') return null;
  const features = {};
  const featureDetails = {};
  for (const name of MEDIA_ANALYSIS_FEATURES) {
    const feature = index.features?.[name];
    features[name] = feature?.status || 'skipped';
    if (feature?.detail && feature.status !== 'complete') featureDetails[name] = String(feature.detail).slice(0, 240);
  }
  // Visual signals are statuses only. The server skip detail is the same
  // sentence six times; copying it into the model-facing summary would blow
  // the 600-character tool-result cap. A failed visual signal (not the
  // ordinary server skip) still keeps its detail.
  for (const name of VISION_FEATURE_NAMES) {
    const feature = index.features?.[name];
    features[name] = feature?.status || 'skipped';
    if (feature?.detail && feature.status === 'failed') featureDetails[name] = String(feature.detail).slice(0, 240);
  }
  return {
    assetId: index.assetId,
    durationSeconds: index.durationSeconds ?? null,
    hasAudio: Boolean(index.hasAudio),
    range: index.range ?? null,
    status: index.status,
    truncated: Boolean(index.truncated),
    features,
    ...(Object.keys(featureDetails).length ? { featureDetails } : {}),
    counts: {
      shots: Array.isArray(index.shots) ? index.shots.length : 0,
      silences: Array.isArray(index.silences) ? index.silences.length : 0,
      blackSegments: Array.isArray(index.blackSegments) ? index.blackSegments.length : 0,
      transcriptSegments: Array.isArray(index.transcript) ? index.transcript.length : 0,
    },
    // Mirror of the server summary: silence intervals travel with the
    // summary so a "where is it quiet?" follow-up is answered from the
    // measured intervals, not invented (see mediaIndex.js).
    silenceIntervals: (Array.isArray(index.silences) ? index.silences : []).slice(0, 20)
      .map(s => ({ start: s.start, end: s.end })),
    blackIntervals: (Array.isArray(index.blackSegments) ? index.blackSegments : []).slice(0, 20)
      .map(s => ({ start: s.start, end: s.end })),
    loudness: index.loudness ?? null,
    analyzer: index.analyzer ?? null,
  };
}

const round1 = (n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : n);

/** One-sentence summary of an analysis for the model (and the chat log). */
export function formatAnalyzeSummary(summary, label = 'the clip', { cached = false } = {}) {
  const name = label && label !== 'the clip' ? `"${label}"` : 'The clip';
  if (!summary) return `${name} could not be analyzed.`;
  const parts = [`${name} analyzed on the server${cached ? ' (cached result)' : ''}: ${summary.status}.`];
  const counts = summary.counts || {};
  parts.push(`${counts.shots ?? 0} shots, ${counts.silences ?? 0} silences, ${counts.blackSegments ?? 0} black segments, ${counts.transcriptSegments ?? 0} transcript segments.`);
  const spans = Array.isArray(summary.silenceIntervals) ? summary.silenceIntervals : [];
  if (spans.length) {
    const shown = spans.slice(0, 5).map(s => `${round1(s.start)}–${round1(s.end)}s`).join(', ');
    parts.push(`Silence at ${shown}${spans.length > 5 ? `, and ${spans.length - 5} more` : ''}.`);
  }
  const blackSpans = Array.isArray(summary.blackIntervals) ? summary.blackIntervals : [];
  if (blackSpans.length) {
    const shown = blackSpans.slice(0, 5).map(s => `${round1(s.start)}–${round1(s.end)}s`).join(', ');
    parts.push(`Black at ${shown}${blackSpans.length > 5 ? `, and ${blackSpans.length - 5} more` : ''}.`);
  }
  if (summary.loudness) {
    parts.push(`Loudness ${round1(summary.loudness.integratedLufs)} LUFS${summary.loudness.truePeakDbtp != null ? `, true peak ${round1(summary.loudness.truePeakDbtp)} dBTP` : ''}.`);
  }
  const features = summary.features || {};
  const signalNames = [...MEDIA_ANALYSIS_FEATURES, ...VISION_FEATURE_NAMES];
  parts.push(`Signals: ${signalNames.map(f => `${f} ${features[f] || 'skipped'}`).join(', ')}.`);
  if (summary.featureDetails) {
    for (const [feature, detail] of Object.entries(summary.featureDetails)) {
      parts.push(`${feature}: ${detail}`);
    }
  }
  if (summary.truncated) parts.push('The analysis window was truncated at the 30-minute cap.');
  parts.push(`Asset ${summary.assetId}.`);
  return parts.join(' ');
}

function formatHit(item) {
  const span = `${round1(item.start)}–${round1(item.end)}s`;
  let text = `${item.evidenceId} [${span}] ${item.kind}`;
  const quotesText = item.kind === 'transcript' || item.kind === 'label' || item.kind === 'animals';
  if (quotesText && typeof item.text === 'string' && item.text) {
    text += ` "${item.text.slice(0, 60)}"`;
  } else if (item.rationale) {
    text += ` — ${String(item.rationale).slice(0, 80)}`;
  }
  return text;
}

/** Compact evidence list for the model: whole hits packed up to the result-text budget. */
export function formatSearchResults(body, label = 'the clip') {
  const name = label && label !== 'the clip' ? `"${label}"` : 'the clip';
  const results = Array.isArray(body?.results) ? body.results : [];
  const total = Number.isFinite(body?.total) ? body.total : results.length;
  if (!results.length) {
    return `No matching moments in ${name}: the search of its analyzed index returned 0 results.`;
  }
  const head = `Found ${total} moment${total === 1 ? '' : 's'} in ${name}: `;
  let text = head;
  let shown = 0;
  for (const item of results) {
    const line = `${shown ? '; ' : ''}${formatHit(item)}`;
    if (shown && (text + line).length > MAX_RESULT_TEXT) break;
    text += line;
    shown += 1;
  }
  const remaining = total - shown;
  if (body?.nextCursor) {
    text += ` ${remaining > 0 ? `${remaining} more not shown. ` : ''}Call search_media again with cursor "${body.nextCursor}" to page further.`;
  } else if (remaining > 0) {
    text += ` ${remaining} more not shown.`;
  }
  return text;
}

function httpError(body, status, fallback) {
  const error = new Error(body?.error || fallback);
  if (body?.code) error.code = body.code;
  error.status = status;
  return error;
}

/**
 * The executor. One instance per editor session: its cache maps a clip's
 * fingerprint (+ range + transcript content) to the job that analyzed it, so
 * follow-up search_media calls — and repeat analyze_media calls with the same
 * or narrower features — reuse the same server index instead of re-running
 * the analyzer.
 */
export function createMediaAnalysisExecutor(deps = {}) {
  const fetchImpl = deps.fetch || ((...args) => globalThis.fetch(...args));
  const headers = deps.headers || (() => ({}));
  const baseUrl = deps.baseUrl || '';
  const poll = deps.poll || pollJob;
  const sha256 = deps.sha256;
  const requestConsent = deps.requestConsent || (async () => false);
  const cache = new Map();

  // Consent memory. Without it, every cache miss below re-asked the user —
  // and cache misses are routine mid-flow (a wider feature set, a different
  // range, another clip of the project, the next step of a plan) — so the
  // dialog came back after every analysis run and looked like a loop. A grant
  // is therefore remembered for the whole session: once the user has agreed
  // to upload for analysis, later analyses never prompt again. A decline is
  // remembered for the rest of the turn, so a model retry inside the same
  // turn cannot badger the user; the chat loop calls resetDeclinedConsent()
  // when a new user message starts, so a later explicit request asks again.
  let consentGranted = false;
  let consentDeclined = false;

  async function askUploadConsent() {
    if (consentGranted) return true;
    if (consentDeclined) return false;
    const granted = (await requestConsent({ tool: 'analyze_media', uploads: 'video' })) === true;
    if (granted) consentGranted = true;
    else consentDeclined = true;
    return granted;
  }

  async function analyzeClip({ bytes, mimeType, filename = 'clip', features, range, transcriptSegments, assetId } = {}) {
    if (!bytes) throw new Error('analyzeClip: no media bytes to analyze');
    const fingerprint = await fingerprintBytes(bytes, { sha256 });
    const rangeKey = range ? `${range.start}:${range.end}` : 'full';
    const transcriptHash = Array.isArray(transcriptSegments) && transcriptSegments.length
      ? (await fingerprintBytes(new TextEncoder().encode(JSON.stringify(transcriptSegments)), { sha256 })).slice(0, 16)
      : 'none';
    const key = `${fingerprint}|${rangeKey}|${transcriptHash}`;
    const requested = Array.isArray(features) && features.length ? [...new Set(features)] : null;
    const hit = cache.get(key);
    if (hit && (!requested || requested.every(f => hit.features.has(f)))) {
      return { jobId: hit.jobId, summary: hit.summary, fingerprint, cached: true };
    }

    // Analysis uploads the clip: never silent (the app's consent rule). The
    // ask goes through the session consent memory above, so a grant given for
    // an earlier analysis in this session is reused instead of re-prompting.
    if (!(await askUploadConsent())) {
      const error = new Error('"analyze_media" was skipped: media analysis runs on the server and you chose not to upload the clip.');
      error.code = 'skipped_by_user';
      throw error;
    }

    const runFeatures = requested
      ? [...new Set([...(hit?.features || []), ...requested])]
      : undefined;
    const form = new FormData();
    form.append('video', new Blob([bytes], { type: mimeType || 'application/octet-stream' }), filename);
    if (runFeatures) form.append('features', JSON.stringify(runFeatures));
    if (range) form.append('range', JSON.stringify(range));
    if (Array.isArray(transcriptSegments) && transcriptSegments.length) form.append('transcript', JSON.stringify(transcriptSegments));
    if (assetId) form.append('assetId', String(assetId).slice(0, 128));

    const res = await fetchImpl(`${baseUrl}/api/jobs/analyze-media`, { method: 'POST', headers: headers(), body: form });
    const started = await res.json().catch(() => ({}));
    if (!res.ok) throw httpError(started, res.status, `Analysis request failed (${res.status})`);
    const job = await poll(started.pollUrl || `${baseUrl}/api/jobs/${started.jobId}`, { headers: headers() });

    let summary = job.summary ? { ...job.summary } : null;
    if (!summary || summary.status !== 'complete') {
      // The poll body carries the server summary; fetch the index once when it
      // is missing or when feature details are needed to report a partial or
      // failed analysis honestly. Only the summary form is kept.
      try {
        const resultRes = await fetchImpl(sameOriginJobUrl(started.resultUrl) || `${baseUrl}/api/jobs/${started.jobId}/result`, { headers: headers() });
        if (resultRes.ok) {
          const index = await resultRes.json();
          const local = summarizeIndex(index);
          if (local) summary = summary ? { ...local, ...summary, ...(local.featureDetails ? { featureDetails: local.featureDetails } : {}) } : local;
        }
      } catch { /* the poll summary alone will have to do */ }
    }
    if (!summary) {
      const error = new Error('Analysis finished without a summary');
      error.code = 'no_summary';
      throw error;
    }
    const featuresRun = new Set(runFeatures || [...MEDIA_ANALYSIS_FEATURES, ...VISION_FEATURE_NAMES]);
    cache.set(key, { jobId: started.jobId, summary, features: featuresRun, index: null });
    return { jobId: started.jobId, summary, fingerprint, cached: false };
  }

  function cachedEntryForBytes(fingerprint) {
    for (const [key, value] of cache) {
      if (key.startsWith(`${fingerprint}|`)) return value;
    }
    return null;
  }

  /**
   * Full MediaIndex for a clip that analyze_media already ran. The index stays
   * inside this executor (and Director Mode's critic); callers must not put it
   * in model context. Returns null when the clip has not been analyzed.
   */
  async function loadIndexForClip({ bytes, jobId } = {}) {
    let entry = null;
    let id = jobId || null;
    if (bytes) {
      const fingerprint = await fingerprintBytes(bytes, { sha256 });
      entry = cachedEntryForBytes(fingerprint);
      if (!id && entry) id = entry.jobId;
    }
    if (!id) return null;
    if (entry?.index) return entry.index;
    const resultRes = await fetchImpl(`${baseUrl}/api/jobs/${id}/result`, { headers: headers() });
    if (!resultRes.ok) return null;
    const index = await resultRes.json();
    if (entry) entry.index = index;
    return index;
  }

  /**
   * Transcript segments for a clip that analyze_media already ran. Used by
   * the editor's transcript panel and delete_transcript_segments. Callers
   * must not put this payload in model context.
   */
  async function loadTranscriptForClip({ bytes, jobId } = {}) {
    let id = jobId || null;
    if (!id && bytes) {
      const fingerprint = await fingerprintBytes(bytes, { sha256 });
      const entry = cachedEntryForBytes(fingerprint);
      if (entry) id = entry.jobId;
    }
    if (!id) return null;
    const transcriptRes = await fetchImpl(`${baseUrl}/api/jobs/${id}/transcript`, { headers: headers() });
    if (transcriptRes.ok) {
      const body = await transcriptRes.json().catch(() => null);
      if (body?.ok && Array.isArray(body.segments)) return body;
    }
    const index = await loadIndexForClip({ bytes, jobId: id });
    if (!index) return null;
    const segments = Array.isArray(index.transcript) ? index.transcript.map(segment => ({
      evidenceId: segment.id,
      start: segment.start,
      end: segment.end,
      text: typeof segment.text === 'string' ? segment.text : '',
      ...(segment.speaker ? { speaker: segment.speaker } : {}),
    })) : [];
    return {
      ok: true,
      assetId: index.assetId,
      durationSeconds: index.durationSeconds,
      transcriptStatus: index.features?.transcript?.status || 'skipped',
      segmentCount: segments.length,
      segments,
    };
  }

  async function searchClip({ bytes, jobId, query, kinds, range, limit, cursor } = {}) {
    let id = jobId || null;
    if (!id && bytes) {
      const fingerprint = await fingerprintBytes(bytes, { sha256 });
      const entry = cachedEntryForBytes(fingerprint);
      if (entry) id = entry.jobId;
    }
    if (!id) {
      const error = new Error('This clip has not been analyzed yet — call analyze_media first, then search_media.');
      error.code = 'no_index';
      throw error;
    }
    const res = await fetchImpl(`${baseUrl}/api/jobs/${id}/search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...headers() },
      body: JSON.stringify({ query, kinds, range, limit, cursor }),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.ok === false) throw httpError(body, res.status, `Search failed (${res.status})`);
    return body;
  }

  return {
    analyzeClip,
    searchClip,
    loadIndexForClip,
    loadTranscriptForClip,
    cacheSize: () => cache.size,
    clearCache: () => cache.clear(),
    /** A new user turn starts: a decline from an earlier turn no longer mutes the prompt. */
    resetDeclinedConsent: () => { consentDeclined = false; },
    /** Forget grants too. A page session never calls this — the executor's
     * lifetime IS the session — but tests sharing one executor across
     * scenarios use it to simulate a fresh session. */
    resetConsentMemory: () => { consentGranted = false; consentDeclined = false; },
  };
}
