// Browser client for Phase H editing skills and Phase B Director Mode.
// Discovery hits GET /api/skills/manifest; invocation hits POST /api/skills/:id/invoke.
// Director preview/commit reuse the same dry-run critic as plan_director_edit
// and the approved-proposal store that commit_director_edit reads.

import { dryRunDirectorEdit } from './directorModeClient.js';

export const SKILLS_MANIFEST_PATH = '/api/skills/manifest';

export const BUILTIN_EDITING_SKILLS = Object.freeze([
  {
    id: 'analyze_and_summarize',
    title: 'Analyze clip',
    description: 'Summarize shots, silences, loudness, and analysis status for the open clip.',
    category: 'Analysis',
    tags: ['summary', 'read-only'],
    mutation: 'read_only',
  },
  {
    id: 'director_plan_and_critic',
    title: 'Check a director plan',
    description: 'Dry-run a Director Mode proposal against the clip. The critic checks cited evidence. The clip is not changed.',
    category: 'Director',
    tags: ['storyboard', 'dry-run'],
    mutation: 'dry_run',
  },
  {
    id: 'adaptive_score_brief',
    title: 'Music score brief',
    description: 'Build a compact music brief from the clip, with optional mock scoring.',
    category: 'Music',
    tags: ['score', 'read-only'],
    mutation: 'read_only',
  },
  {
    id: 'align_music_to_video',
    title: 'Align music to picture',
    description: 'Snap shot boundaries onto a music beat grid and return a cue plan. Does not edit the clip. Planning is a deterministic mock: no audio is analyzed and no real alignment engine runs yet.',
    category: 'Music',
    tags: ['beats', 'dry-run'],
    mutation: 'dry_run',
  },
  {
    id: 'plan_intelligent_reframe',
    title: 'Plan a vertical reframe',
    description: 'Plan a smoothed 9:16 crop path from faces and people in the clip. Nothing is rendered.',
    category: 'Reframe',
    tags: ['vertical', 'dry-run'],
    mutation: 'dry_run',
  },
  {
    id: 'plan_transcript_cut',
    title: 'Plan a transcript cut',
    description: 'Turn a spoken phrase into deletion intervals and a dry-run cut plan. Spoken words stay out of the result.',
    category: 'Transcript',
    tags: ['speech', 'dry-run'],
    mutation: 'dry_run',
  },
  {
    id: 'manage_edit_branches',
    title: 'List edit branches',
    description: 'List saved edit branches for this account. Creating or deleting a branch stays in chat.',
    category: 'Branches',
    tags: ['versions', 'read-only'],
    mutation: 'read_only',
  },
  {
    id: 'compose_render_graph',
    title: 'Compose a render graph',
    description: 'Validate or compile a render graph. This skill does not run ffmpeg or write media.',
    category: 'Render',
    tags: ['export', 'dry-run'],
    mutation: 'dry_run',
  },
]);

const BUILTIN_BY_ID = new Map(BUILTIN_EDITING_SKILLS.map((skill) => [skill.id, skill]));

const PHASE_CATEGORY = Object.freeze({
  A: 'Analysis',
  B: 'Director',
  C: 'Music',
  D: 'Reframe',
  E: 'Transcript',
  F: 'Branches',
  G: 'Render',
});

const CRITIC_COPY = Object.freeze({
  missing_evidence_id: 'A storyboard beat is missing a real evidence citation.',
  fabricated_evidence_id: 'A storyboard beat cited evidence that is not in this clip.',
  interval_out_of_range: 'A planned cut sits outside the clip.',
  interval_evidence_mismatch: 'A planned cut does not line up with the cited evidence.',
  empty_plan: 'This brief does not produce a cut the editor can apply.',
  unsupported_tool: 'The plan asked for an edit Director Mode cannot run.',
  duplicate_step: 'The plan repeated the same cut.',
  contradictory_steps: 'The plan both keeps and removes the same stretch.',
  invalid_schema: 'The director plan is incomplete.',
  constraint_violation: 'The planned result is longer than the brief allows.',
  duration_unknown: 'This clip has no measured duration yet.',
  invalid_index: 'This clip has not been analyzed yet.',
});

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

const EVIDENCE_ID = /^ev_[0-9a-f]{16}$/;

export const SKILL_BLOCK_REASONS = Object.freeze({
  align_music_to_video: 'Requires a music track in project',
  align_music_no_beats: 'Your project has a music track, but the panel has no beat grid for it yet. Ask in chat to sync cuts to the beat.',
  compose_render_graph: 'Use chat to supply a custom render graph',
});

function beatTime(beat) {
  if (typeof beat === 'number') return beat;
  if (isPlainObject(beat) && Number.isFinite(beat.time)) return beat.time;
  return NaN;
}

function beatHasEvidence(beat, fingerprint) {
  if (isPlainObject(beat) && typeof beat.id === 'string' && EVIDENCE_ID.test(beat.id)) return true;
  return Boolean(fingerprint);
}

/** True when a music object can be sent to align_music_to_video without failing validation. */
export function isUsableMusicInput(music) {
  if (!isPlainObject(music)) return false;
  if (typeof music.assetId !== 'string' || !music.assetId.trim()) return false;
  if (!Number.isFinite(music.durationSeconds) || music.durationSeconds <= 0) return false;
  if (!Array.isArray(music.beats) || music.beats.length === 0) return false;
  const fingerprint = typeof music.fingerprint === 'string' && music.fingerprint.trim()
    ? music.fingerprint.trim()
    : '';
  return music.beats.every((beat) => {
    const time = beatTime(beat);
    return Number.isFinite(time) && time >= 0 && beatHasEvidence(beat, fingerprint);
  });
}

function musicFromCandidate(candidate) {
  if (!isPlainObject(candidate)) return null;
  if (isUsableMusicInput(candidate.music)) return candidate.music;
  const music = {
    assetId: String(candidate.assetId || candidate.id || '').trim(),
    durationSeconds: Number(candidate.durationSeconds ?? candidate.duration),
    beats: candidate.beats,
    ...(typeof candidate.fingerprint === 'string' && candidate.fingerprint
      ? { fingerprint: candidate.fingerprint }
      : {}),
    ...(Array.isArray(candidate.energySections) ? { energySections: candidate.energySections } : {}),
  };
  if (isUsableMusicInput(music)) return music;
  if (Array.isArray(candidate.clips)) {
    for (const clip of candidate.clips) {
      const nested = musicFromCandidate({ ...clip, kind: candidate.kind || clip?.kind });
      if (nested) return nested;
    }
  }
  return null;
}

function looksLikeMusicTrack(item) {
  if (!isPlainObject(item)) return false;
  const kind = String(item.kind || item.type || item.role || '').toLowerCase();
  if (kind === 'music' || kind === 'soundtrack' || kind === 'audio') return true;
  if (item.isAudio) return true;
  return String(item.mimeType || '').startsWith('audio/');
}

/** Find a music object with beats on the active project or media list. */
export function findProjectMusic({ project, media } = {}) {
  if (isUsableMusicInput(project?.music)) return project.music;
  const tracks = [
    ...(Array.isArray(project?.audioTracks) ? project.audioTracks : []),
    ...(Array.isArray(project?.musicTracks) ? project.musicTracks : []),
  ];
  for (const track of tracks) {
    const music = musicFromCandidate(track);
    if (music) return music;
  }
  for (const item of Array.isArray(media) ? media : []) {
    if (!looksLikeMusicTrack(item) && !isUsableMusicInput(item?.music) && !Array.isArray(item?.beats)) {
      continue;
    }
    const music = musicFromCandidate(item);
    if (music) return music;
  }
  return null;
}

/**
 * Find the project's music TRACK in the shapes the app actually provides:
 * a media item that is audio (isAudio / audio MIME / music-ish kind), or the
 * App bridge's getMusicTrack(). Returns the item as-is, or null. A track is
 * not a usable align input by itself — it carries no beat grid (#237).
 */
export function findProjectMusicTrack({ project, media } = {}) {
  if (typeof project?.getMusicTrack === 'function') {
    const track = project.getMusicTrack();
    if (isPlainObject(track)) return track;
  }
  for (const item of Array.isArray(media) ? media : []) {
    if (looksLikeMusicTrack(item)) return item;
  }
  return null;
}

/** Find a render graph or migrate spec already attached to the project. */
export function findProjectRenderInput(project) {
  if (!isPlainObject(project)) return null;
  if (isPlainObject(project.renderGraph)) return { graph: project.renderGraph };
  if (isPlainObject(project.graph)) return { graph: project.graph };
  if (isPlainObject(project.renderSpec)) return { spec: project.renderSpec };
  if (isPlainObject(project.spec) && (project.spec.plan || project.spec.steps || project.spec.inputs || project.spec.clips)) {
    return { spec: project.spec };
  }
  // The App bridge exposes the session's actually-applied plan steps as a
  // single-chain migrate spec (#237). Only a non-empty step list counts.
  if (typeof project.getRenderSpec === 'function') {
    const spec = project.getRenderSpec();
    if (isPlainObject(spec) && Array.isArray(spec.steps) && spec.steps.length > 0) {
      return { spec };
    }
  }
  return null;
}

/**
 * Decide whether a skill can run from the Skills panel with the inputs
 * currently on the clip/project. Missing required extras disable the button
 * instead of letting a guaranteed invoke error through.
 */
export function skillRunReadiness(skillId, context = {}) {
  const extra = isPlainObject(context.extra) ? { ...context.extra } : {};
  if (context.phrase && extra.phrase == null) extra.phrase = context.phrase;

  if (skillId === 'align_music_to_video') {
    const music = isUsableMusicInput(extra.music) ? extra.music : findProjectMusic(context);
    if (!music) {
      // Distinguish "no music at all" from "a music track exists but the
      // panel has no beat grid for it" — the two states need different
      // user actions, and the second must not claim music is missing (#237).
      if (findProjectMusicTrack(context)) {
        return { canRun: false, reason: SKILL_BLOCK_REASONS.align_music_no_beats, extra };
      }
      return { canRun: false, reason: SKILL_BLOCK_REASONS.align_music_to_video, extra };
    }
    extra.music = music;
    return { canRun: true, reason: '', extra };
  }

  if (skillId === 'compose_render_graph') {
    if (isPlainObject(extra.graph) || isPlainObject(extra.spec)) {
      return { canRun: true, reason: '', extra };
    }
    const derived = findProjectRenderInput(context.project);
    if (!derived) {
      return { canRun: false, reason: SKILL_BLOCK_REASONS.compose_render_graph, extra };
    }
    Object.assign(extra, derived);
    return { canRun: true, reason: '', extra };
  }

  return { canRun: true, reason: '', extra };
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function round1(n) {
  return Math.round(n * 10) / 10;
}

export function friendlySkillsError(error, fallback = 'Something went wrong. Try again.') {
  if (!error) return fallback;
  if (typeof error === 'string') return friendlySkillsError({ message: error }, fallback);
  const status = error.status;
  const code = error.code;
  if (status === 401 || code === 'unauthenticated') {
    return 'Sign in to run editing skills on this clip.';
  }
  if (code === 'unknown_skill') return 'That editing skill is not available.';
  if (code === 'not_found') return 'The clip analysis or saved branch could not be found.';
  if (code === 'skipped_by_user') {
    return 'Clip analysis was skipped because the upload was declined. Nothing was changed.';
  }
  if (code === 'network' || /network error while checking the job/i.test(String(error.message || error.error || ''))) {
    return 'Could not finish analyzing this clip. Check your connection and try again.';
  }
  if (code === 'no_clip') return 'Add a video or audio file, then run a skill on it.';
  if (code === 'needs_index') {
    return 'Analyze this clip first so skills can cite real evidence. Nothing was changed.';
  }
  if (code === 'needs_music') {
    return 'Aligning music needs a soundtrack with beats. Add music in the editor, then try again.';
  }
  if (code === 'needs_phrase') {
    return 'Type a spoken phrase to cut, or open Transcript to pick lines.';
  }
  if (code === 'needs_graph') {
    return 'Composing a render graph needs a graph from chat. Ask the editor to build one first.';
  }
  if (code === 'needs_prompt') return 'Describe the edit you want, then preview the storyboard.';
  if (code === 'critic_rejected') {
    return error.message || 'The director critic rejected this plan. Nothing was changed.';
  }
  const message = String(error.message || error.error || '').trim();
  if (!message) return fallback;
  if (/^failed\b/i.test(message) || /[{[]/.test(message)) {
    return fallback;
  }
  return message;
}

export function criticNote(critic) {
  if (!critic) return 'The critic did not return a result.';
  if (critic.ok) return 'The critic approved this plan. The clip has not been changed yet.';
  const first = critic.violations?.[0];
  const mapped = first?.code ? CRITIC_COPY[first.code] : null;
  const extra = (critic.violations?.length || 0) > 1
    ? ` ${critic.violations.length - 1} more issue${critic.violations.length === 2 ? '' : 's'} to fix.`
    : '';
  return `${mapped || first?.message || 'The critic rejected this plan.'}${extra} Nothing was changed.`;
}

function titleFromId(id) {
  return String(id || '')
    .split('_')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

export function normalizeSkill(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || raw.name || '').trim();
  if (!id) return null;
  const builtin = BUILTIN_BY_ID.get(id);
  const mutation = raw.mutation || builtin?.mutation || 'dry_run';
  const category = raw.category || builtin?.category || PHASE_CATEGORY[raw.phase] || 'Editing';
  const tags = Array.isArray(raw.tags) && raw.tags.length
    ? raw.tags.map(String)
    : (builtin?.tags || [mutation === 'read_only' ? 'read-only' : mutation === 'mutating' ? 'applies edits' : 'dry-run']);
  return {
    id,
    title: raw.title || builtin?.title || titleFromId(id),
    description: String(builtin?.description || raw.description || 'Run this editing skill on the open clip.'),
    category,
    tags,
    mutation,
    phase: raw.phase || builtin?.phase || null,
  };
}

export function builtinSkillCatalog() {
  return BUILTIN_EDITING_SKILLS.map((skill) => ({ ...skill, tags: [...skill.tags] }));
}

async function readJson(response) {
  const body = await response.json().catch(() => ({}));
  return body && typeof body === 'object' ? body : {};
}

export function parseDirectorBrief(prompt) {
  const intent = String(prompt || '').trim().slice(0, 500);
  const durationMatch = intent.match(/(\d+(?:\.\d+)?)\s*(?:s|sec|secs|second|seconds)\b/i);
  const maxDurationSeconds = durationMatch ? Number(durationMatch[1]) : undefined;
  return {
    schemaVersion: 1,
    intent: intent || 'Tighten this clip',
    ...(Number.isFinite(maxDurationSeconds) && maxDurationSeconds > 0
      ? { constraints: { maxDurationSeconds } }
      : {}),
  };
}

function indexEvidence(index) {
  const rows = [];
  for (const field of ['shots', 'silences', 'blackSegments', 'transcript', 'faces', 'people', 'animals', 'labels', 'aesthetics', 'horizons']) {
    for (const item of index?.[field] || []) {
      if (typeof item?.id === 'string' && Number.isFinite(item.start) && Number.isFinite(item.end) && item.end > item.start) {
        rows.push(item);
      }
    }
  }
  return rows;
}

function evidenceCovering(index, start, end) {
  const pool = indexEvidence(index);
  const overlapping = pool.filter((item) => item.start < end && item.end > start);
  if (!overlapping.length) return [];
  const minStart = Math.min(...overlapping.map((item) => item.start));
  const maxEnd = Math.max(...overlapping.map((item) => item.end));
  if (start >= minStart - 0.05 && end <= maxEnd + 0.05) {
    return overlapping.map((item) => item.id);
  }
  const cover = pool.find((item) => start >= item.start - 0.05 && end <= item.end + 0.05);
  return cover ? [cover.id] : [];
}

function pushBeat(beats, cuts, beat) {
  beats.push(beat);
  if (beat.action === 'keep' || beat.action === 'remove') {
    cuts.push({
      start: beat.start,
      end: beat.end,
      action: beat.action,
      evidenceIds: [...beat.evidenceIds],
    });
  }
}

/**
 * Build a CreativeBrief + Storyboard + cuts from a short prompt and a real
 * MediaIndex. Every beat cites evidence IDs that already exist on the index.
 */
export function buildDirectorProposalFromPrompt(prompt, index) {
  const brief = parseDirectorBrief(prompt);
  if (index?.assetId) brief.assetId = index.assetId;
  const duration = Number(index?.durationSeconds);
  const beats = [];
  const cuts = [];
  const silences = Array.isArray(index?.silences) ? index.silences : [];
  const blacks = Array.isArray(index?.blackSegments) ? index.blackSegments : [];
  const shots = Array.isArray(index?.shots) ? index.shots : [];

  silences.forEach((silence, i) => {
    if (!silence?.id || !(silence.end > silence.start)) return;
    pushBeat(beats, cuts, {
      id: `sil${i + 1}`,
      start: round3(silence.start),
      end: round3(silence.end),
      action: 'remove',
      evidenceIds: [silence.id],
      label: 'Remove silent stretch',
    });
  });
  blacks.forEach((black, i) => {
    if (!black?.id || !(black.end > black.start)) return;
    pushBeat(beats, cuts, {
      id: `blk${i + 1}`,
      start: round3(black.start),
      end: round3(black.end),
      action: 'remove',
      evidenceIds: [black.id],
      label: 'Remove black frames',
    });
  });

  shots.forEach((shot, i) => {
    if (!shot?.id || !(shot.end > shot.start)) return;
    beats.push({
      id: `shot${i + 1}`,
      start: round3(shot.start),
      end: round3(shot.end),
      action: 'emphasize',
      evidenceIds: [shot.id],
      label: `Shot ${i + 1}`,
    });
  });

  const max = brief.constraints?.maxDurationSeconds;
  if (Number.isFinite(max) && Number.isFinite(duration) && duration > max + 0.05) {
    const removed = cuts
      .filter((cut) => cut.action === 'remove')
      .reduce((sum, cut) => sum + (cut.end - cut.start), 0);
    const remaining = duration - removed;
    if (remaining > max + 0.05) {
      const tailStart = round3(Math.max(0, duration - (remaining - max)));
      const ids = evidenceCovering(index, tailStart, duration);
      if (ids.length && duration > tailStart) {
        pushBeat(beats, cuts, {
          id: 'tail',
          start: tailStart,
          end: round3(duration),
          action: 'remove',
          evidenceIds: ids,
          label: `Trim to about ${round1(max)}s`,
        });
      }
    }
  }

  if (!beats.length && Number.isFinite(duration) && duration > 0) {
    const ids = evidenceCovering(index, 0, duration);
    if (ids.length) {
      beats.push({
        id: 'full',
        start: 0,
        end: round3(duration),
        action: 'emphasize',
        evidenceIds: ids,
        label: 'Whole clip',
      });
    }
  }

  return {
    brief,
    storyboard: { schemaVersion: 1, beats },
    ...(cuts.length ? { cuts } : {}),
  };
}

export function defaultSkillInput(skillId, context = {}) {
  const mediaIndex = context.mediaIndex || null;
  const extra = isPlainObject(context.extra) ? context.extra : {};
  switch (skillId) {
    case 'analyze_and_summarize':
    case 'adaptive_score_brief':
      if (!mediaIndex) {
        const error = new Error('Analyze this clip first so skills can cite real evidence. Nothing was changed.');
        error.code = 'needs_index';
        throw error;
      }
      return skillId === 'adaptive_score_brief'
        ? { mediaIndex, includeScore: extra.includeScore !== false }
        : { mediaIndex };
    case 'director_plan_and_critic': {
      if (!mediaIndex) {
        const error = new Error('Analyze this clip first so skills can cite real evidence. Nothing was changed.');
        error.code = 'needs_index';
        throw error;
      }
      const proposal = extra.proposal || buildDirectorProposalFromPrompt(
        extra.prompt || 'Tighten this clip by removing silent stretches',
        mediaIndex,
      );
      return { mediaIndex, brief: proposal.brief, storyboard: proposal.storyboard, ...(proposal.cuts ? { cuts: proposal.cuts } : {}) };
    }
    case 'plan_intelligent_reframe': {
      if (!mediaIndex) {
        const error = new Error('Analyze this clip first so skills can cite real evidence. Nothing was changed.');
        error.code = 'needs_index';
        throw error;
      }
      const sourceWidth = Number(extra.sourceWidth || context.sourceWidth || 1920);
      const sourceHeight = Number(extra.sourceHeight || context.sourceHeight || 1080);
      return {
        mediaIndex,
        sourceWidth,
        sourceHeight,
        preset: extra.preset || '9:16',
      };
    }
    case 'plan_transcript_cut': {
      if (!mediaIndex) {
        const error = new Error('Analyze this clip first so skills can cite real evidence. Nothing was changed.');
        error.code = 'needs_index';
        throw error;
      }
      const phrase = String(extra.phrase || context.phrase || '').trim();
      if (!phrase) {
        const error = new Error('Type a spoken phrase to cut, or open Transcript to pick lines.');
        error.code = 'needs_phrase';
        throw error;
      }
      return { mediaIndex, phrase };
    }
    case 'align_music_to_video': {
      if (!extra.music) {
        const error = new Error('Aligning music needs a soundtrack with beats. Add music in the editor, then try again.');
        error.code = 'needs_music';
        throw error;
      }
      return {
        ...(mediaIndex ? { mediaIndex } : {}),
        music: extra.music,
      };
    }
    case 'manage_edit_branches':
      return { action: extra.action || 'list' };
    case 'compose_render_graph': {
      if (!extra.graph && !extra.spec) {
        const error = new Error('Composing a render graph needs a graph from chat. Ask the editor to build one first.');
        error.code = 'needs_graph';
        throw error;
      }
      return {
        action: extra.action || (extra.graph ? 'validate' : 'migrate'),
        ...(extra.graph ? { graph: extra.graph } : {}),
        ...(extra.spec ? { spec: extra.spec } : {}),
      };
    }
    default: {
      const error = new Error('That editing skill is not available.');
      error.code = 'unknown_skill';
      throw error;
    }
  }
}

export function formatSkillResult(skillId, payload) {
  const result = payload?.result && typeof payload.result === 'object' ? payload.result : payload;
  if (!result || typeof result !== 'object') {
    return 'The skill finished.';
  }
  if (skillId === 'analyze_and_summarize') {
    const summary = result.summary || {};
    const duration = summary.durationSeconds ?? summary.duration;
    const shots = summary.counts?.shots ?? summary.shotCount;
    const silences = summary.counts?.silences ?? summary.silenceCount;
    const lufs = summary.loudness?.integratedLufs;
    const bits = [];
    if (Number.isFinite(duration)) bits.push(`${round1(duration)}s`);
    if (Number.isFinite(shots)) bits.push(`${shots} shot${shots === 1 ? '' : 's'}`);
    if (Number.isFinite(silences)) bits.push(`${silences} silent stretch${silences === 1 ? '' : 'es'}`);
    if (Number.isFinite(lufs)) bits.push(`loudness ${round1(lufs)} LUFS`);
    return bits.length ? `Clip summary: ${bits.join(', ')}.` : 'Clip analysis is ready.';
  }
  if (skillId === 'director_plan_and_critic') {
    if (result.critic?.ok) return 'The director critic approved this dry-run. The clip was not changed.';
    return criticNote(result.critic);
  }
  if (skillId === 'adaptive_score_brief') {
    const cues = result.brief?.shotCues?.length;
    return Number.isFinite(cues)
      ? `Music brief ready with ${cues} shot cue${cues === 1 ? '' : 's'}.`
      : 'Music brief ready.';
  }
  if (skillId === 'align_music_to_video') {
    const cues = result.plan?.cues?.length;
    return Number.isFinite(cues)
      ? `Aligned ${cues} music cue${cues === 1 ? '' : 's'} to the picture. The clip was not changed.`
      : 'Music alignment plan is ready. The clip was not changed.';
  }
  if (skillId === 'plan_intelligent_reframe') {
    const frames = result.plan?.keyframes?.length;
    return Number.isFinite(frames)
      ? `Reframe plan ready with ${frames} keyframe${frames === 1 ? '' : 's'}. Nothing was rendered.`
      : 'Reframe plan ready. Nothing was rendered.';
  }
  if (skillId === 'plan_transcript_cut') {
    const n = result.citedEvidenceIds?.length || result.deletedIntervals?.length || 0;
    const left = result.expectedDurationSec;
    if (Number.isFinite(left)) {
      return `Transcript cut plan ready: ${n} cited stretch${n === 1 ? '' : 'es'}, about ${round1(left)}s remaining. The clip was not changed.`;
    }
    return 'Transcript cut plan ready. The clip was not changed.';
  }
  if (skillId === 'manage_edit_branches') {
    const n = result.branches?.length;
    if (Number.isFinite(n)) return n ? `${n} saved edit branch${n === 1 ? '' : 'es'}.` : 'No saved edit branches yet.';
    return 'Edit branches updated.';
  }
  if (skillId === 'compose_render_graph') {
    return 'Render graph checked. ffmpeg was not run.';
  }
  return 'The skill finished. The clip was not changed.';
}

export function createSkillsDirectorClient({
  fetch: fetchImpl = (...args) => fetch(...args),
  headers = () => ({}),
  planDirector = dryRunDirectorEdit,
  timeoutMs = 30000,
} = {}) {
  // Every skills request carries a deadline: a hung fetch must reject so
  // callers' finally blocks clear their busy state instead of leaving the
  // panel (and chat send) blocked until reload (#237).
  async function fetchWithTimeout(url, options = {}) {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || typeof AbortController === 'undefined') {
      return fetchImpl(url, options);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchImpl(url, { ...options, signal: controller.signal });
    } catch (error) {
      if (error?.name === 'AbortError' && !error.code) error.code = 'network';
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  async function listSkills() {
    try {
      const response = await fetchWithTimeout(SKILLS_MANIFEST_PATH, {
        method: 'GET',
        headers: { ...headers() },
      });
      if (!response?.ok) {
        return { skills: builtinSkillCatalog(), source: 'fallback' };
      }
      const body = await readJson(response);
      const raw = Array.isArray(body.skills) ? body.skills : [];
      const skills = raw.map(normalizeSkill).filter(Boolean);
      if (!skills.length) return { skills: builtinSkillCatalog(), source: 'fallback' };
      return { skills, source: 'manifest' };
    } catch {
      return { skills: builtinSkillCatalog(), source: 'fallback' };
    }
  }

  async function invokeSkill(skillId, input) {
    const id = String(skillId || '').trim();
    if (!id) {
      const error = new Error('That editing skill is not available.');
      error.code = 'unknown_skill';
      throw error;
    }
    if (!isPlainObject(input)) {
      const error = new Error('This skill needs clip details before it can run.');
      error.code = 'invalid_input';
      throw error;
    }
    const response = await fetchWithTimeout(`/api/skills/${encodeURIComponent(id)}/invoke`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...headers(),
      },
      body: JSON.stringify({ input }),
    });
    const body = await readJson(response);
    if (!response.ok || body.ok === false) {
      const error = new Error(friendlySkillsError({
        status: response.status,
        code: body.code,
        message: body.error || body.message,
      }, 'The skill could not run. Try again.'));
      error.code = body.code || (response.status === 401 ? 'unauthenticated' : 'invoke_failed');
      error.status = response.status;
      throw error;
    }
    return body;
  }

  async function runSkill({ skillId, mediaIndex, extra, sourceWidth, sourceHeight, phrase } = {}) {
    const input = defaultSkillInput(skillId, { mediaIndex, extra, sourceWidth, sourceHeight, phrase });
    const invoked = await invokeSkill(skillId, input);
    return {
      ok: true,
      skillId,
      mutation: invoked.mutation,
      result: invoked.result,
      summary: formatSkillResult(skillId, invoked),
    };
  }

  async function previewDirectorEdit({ prompt, index } = {}) {
    const text = String(prompt || '').trim();
    if (!text) {
      const error = new Error('Describe the edit you want, then preview the storyboard.');
      error.code = 'needs_prompt';
      throw error;
    }
    if (!index) {
      const error = new Error('Analyze this clip first so Director Mode can cite real evidence. Nothing was changed.');
      error.code = 'needs_index';
      throw error;
    }
    const args = buildDirectorProposalFromPrompt(text, index);
    if (!args.storyboard.beats.length) {
      const error = new Error('This clip has no cited shots or silences to storyboard yet. Analyze it, then preview again.');
      error.code = 'needs_index';
      throw error;
    }
    const planned = await planDirector({ args, index });
    return {
      ...planned,
      args,
      criticNote: criticNote(planned.critic || planned.preview?.critic),
    };
  }

  return {
    listSkills,
    invokeSkill,
    runSkill,
    previewDirectorEdit,
  };
}

export const skillsDirectorClient = createSkillsDirectorClient();
