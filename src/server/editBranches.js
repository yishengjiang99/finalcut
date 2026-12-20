// Phase F — creative branching and alternative edits (issue #186).
//
// An EditBranch is a named alternative over `run_edit_plan`: the plan steps
// plus the content fingerprint of the clip they were written against. Because
// the branch binds to `baseFingerprint` (not a job id or an analysis run), it
// stays valid after re-analysis of the same media and after a server restart.
//
// Persistence lives under the process working directory (`data/edit-branches`)
// so records survive deploys. TMP_DIR is not used: production sets systemd
// PrivateTmp=true, which wipes /tmp on every restart. Tests pass their own dir.

import { createHash, randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { EDIT_PLAN_MAX_STEPS, validatePlanStructure } from '../editPlan.js';
import { tools } from '../tools.js';
import { MEDIA_ANALYSIS_TOOLS } from './mediaAnalysisTools.js';
import { DIRECTOR_TOOLS } from './directorTools.js';
import { EDIT_BRANCH_TOOLS } from './editBranchTools.js';
import { TRANSCRIPT_EDIT_TOOLS } from './transcriptEditTools.js';
import { STABILIZE_VIDEO_TOOL, REMOVE_SILENCES_TOOL } from './iosHeavyEdits.js';
import { getMediaIndexStore } from './mediaIndexStore.js';

export const EDIT_BRANCH_SCHEMA_VERSION = 1;
export const EDIT_BRANCH_STORE_MAX_RECORDS = 80;
export const EDIT_BRANCH_STORE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
export const EDIT_BRANCH_STORE_MAX_BYTES = 40 * 1024 * 1024;
export const EDIT_BRANCH_MAX_NAME = 80;
export const EDIT_BRANCH_MAX_SUMMARY = 500;
export const EDIT_BRANCH_MAX_EVIDENCE_IDS = 40;

const BRANCH_ID_RE = /^br_[a-f0-9]{16,32}$/;
const FINGERPRINT_RE = /^[A-Za-z0-9._-]{8,128}$/;
const EVIDENCE_ID_RE = /^ev_[a-f0-9]{16}$/;
const SAFE_USER_RE = /^[A-Za-z0-9._-]{1,80}$/;

export function defaultEditBranchStoreDir(cwd = process.cwd()) {
  return path.join(cwd, 'data', 'edit-branches');
}

/**
 * Map a userId onto a single path segment. Safe ids are kept as-is so
 * numeric accounts stay readable; anything else is hashed so `../` and
 * other traversal cannot escape the store directory, and two different
 * raw ids cannot collide after sanitization.
 */
export function sanitizeUserId(userId) {
  if (userId == null) {
    const error = new Error('userId is required');
    error.code = 'invalid_user';
    throw error;
  }
  const raw = String(userId).trim();
  if (!raw) {
    const error = new Error('userId is required');
    error.code = 'invalid_user';
    throw error;
  }
  if (SAFE_USER_RE.test(raw) && raw !== '.' && raw !== '..') return raw;
  return `u_${createHash('sha256').update(raw).digest('hex').slice(0, 32)}`;
}

export function isBranchId(value) {
  return typeof value === 'string' && BRANCH_ID_RE.test(value);
}

export function isFingerprint(value) {
  return typeof value === 'string' && FINGERPRINT_RE.test(value);
}

function fail(message, code = 'invalid_arguments') {
  const error = new Error(message);
  error.code = code;
  return error;
}

function nowIso(now) {
  return new Date(now()).toISOString();
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

/**
 * Every tool name a branch plan step may reference (#228): the registered
 * tool catalogs a web client can be offered. Before this allowlist, any
 * invented tool name was accepted into a persisted plan (validatePlanStructure
 * only rejected the known meta/read tools when knownTools was null); a stored
 * name that later became a real tool would have replayed with no
 * re-confirmation. Web-only definitions that live in v2.js (importing v2.js
 * here would cycle) are listed by name.
 */
const WEB_ONLY_PLAN_TOOL_NAMES = [
  'apply_edits', 'concat_videos', 'remove_range',
  'run_ffmpeg', 'search_ffmpeg_capabilities', 'youtube_search', 'recolor_text',
  'undo_last_edit',
];
/**
 * Legacy op names the web executor (src/toolFunctions.js) dispatches directly
 * as plan steps even though they are not in the model-facing catalogs (the
 * apply_edits op set and the audio-op family). A drift-guard test asserts
 * every toolFunctions key is covered by BRANCH_PLAN_KNOWN_TOOLS.
 */
const EXECUTOR_OP_TOOL_NAMES = [
  'adjust_volume', 'adjust_audio_volume', 'audio_fade',
  'highpass_filter', 'lowpass_filter', 'audio_highpass', 'audio_lowpass',
  'echo_effect', 'audio_echo', 'delay_audio', 'audio_delay',
  'bass_adjustment', 'adjust_bass', 'treble_adjustment', 'adjust_treble',
  'equalizer', 'audio_equalizer', 'normalize_audio',
  'audio_compressor', 'audio_dynamic_normalize', 'audio_gate', 'audio_limiter',
  'audio_chorus', 'audio_flanger', 'audio_phaser', 'audio_tremolo', 'audio_vibrato',
  'audio_stereo_widen', 'audio_reverse', 'audio_silence_remove', 'audio_pan',
  'adjust_brightness', 'adjust_contrast', 'adjust_hue', 'adjust_saturation',
  'apply_color_filter', 'convert_to_format', 'resize_to_aspect_ratio',
  'get_video_info', 'ffmpeg_cli',
];
export const BRANCH_PLAN_KNOWN_TOOLS = new Set([
  ...tools.map((tool) => tool.function.name),
  ...MEDIA_ANALYSIS_TOOLS.map((tool) => tool.function.name),
  ...DIRECTOR_TOOLS.map((tool) => tool.function.name),
  ...EDIT_BRANCH_TOOLS.map((tool) => tool.function.name),
  ...TRANSCRIPT_EDIT_TOOLS.map((tool) => tool.function.name),
  STABILIZE_VIDEO_TOOL.function.name,
  REMOVE_SILENCES_TOOL.function.name,
  ...WEB_ONLY_PLAN_TOOL_NAMES,
  ...EXECUTOR_OP_TOOL_NAMES,
]);

/** Normalize a run_edit_plan payload to `{ steps }` and reject invalid plans. */
export function normalizeBranchPlan(plan) {
  let steps = null;
  if (Array.isArray(plan)) steps = plan;
  else if (plan && typeof plan === 'object' && Array.isArray(plan.steps)) steps = plan.steps;
  if (!steps) throw fail('plan must be run_edit_plan steps (an array or { steps })');
  if (steps.length < 1) throw fail('plan needs at least 1 edit');
  if (steps.length > EDIT_PLAN_MAX_STEPS) throw fail(`plan allows at most ${EDIT_PLAN_MAX_STEPS} edits`);
  const normalized = steps.map((step, index) => {
    if (!step || typeof step !== 'object') throw fail(`plan.steps[${index}] must be an object`);
    const id = typeof step.id === 'string' && step.id.trim() ? step.id.trim() : `s${index + 1}`;
    const tool = typeof step.tool === 'string' ? step.tool.trim() : '';
    const args = step.arguments && typeof step.arguments === 'object' && !Array.isArray(step.arguments)
      ? step.arguments
      : {};
    return { id, tool, arguments: cloneJson(args) };
  });
  const issue = validatePlanStructure({ steps: normalized }, { surface: 'web', knownTools: BRANCH_PLAN_KNOWN_TOOLS });
  if (issue) throw fail(issue);
  return { steps: normalized };
}

function normalizeName(name) {
  if (typeof name !== 'string') throw fail('name is required');
  const trimmed = name.trim();
  if (!trimmed) throw fail('name is required');
  if (trimmed.length > EDIT_BRANCH_MAX_NAME) throw fail(`name allows at most ${EDIT_BRANCH_MAX_NAME} characters`);
  return trimmed;
}

function normalizeSummary(summary) {
  if (summary == null || summary === '') return '';
  if (typeof summary !== 'string') throw fail('summary must be a string');
  return summary.trim().slice(0, EDIT_BRANCH_MAX_SUMMARY);
}

function normalizeEvidenceIds(ids) {
  if (ids == null) return [];
  if (!Array.isArray(ids)) throw fail('citedEvidenceIds must be an array');
  if (ids.length > EDIT_BRANCH_MAX_EVIDENCE_IDS) {
    throw fail(`citedEvidenceIds allows at most ${EDIT_BRANCH_MAX_EVIDENCE_IDS} ids`);
  }
  const out = [];
  const seen = new Set();
  for (const id of ids) {
    if (typeof id !== 'string' || !EVIDENCE_ID_RE.test(id)) {
      throw fail('citedEvidenceIds must be ev_ evidence IDs from search_media');
    }
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function normalizeFingerprint(value) {
  if (!isFingerprint(value)) throw fail('baseFingerprint must be a content fingerprint');
  return value;
}

function publicBranch(record) {
  return {
    schemaVersion: record.schemaVersion,
    id: record.id,
    userId: record.userId,
    name: record.name,
    baseFingerprint: record.baseFingerprint,
    parentBranchId: record.parentBranchId,
    plan: cloneJson(record.plan),
    citedEvidenceIds: [...record.citedEvidenceIds],
    summary: record.summary,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function stepKey(step, index) {
  return step?.id || `idx:${index}`;
}

function stepsEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

/**
 * Structured step-by-step diff of two alternative branches on the same base
 * fingerprint. Steps are aligned by id when both sides have one, otherwise
 * by index.
 */
export function diffBranchPlans(left, right) {
  if (!left || !right) throw fail('both branches are required', 'not_found');
  if (left.baseFingerprint !== right.baseFingerprint) {
    throw fail('branches must share the same baseFingerprint', 'fingerprint_mismatch');
  }
  const leftSteps = left.plan?.steps || [];
  const rightSteps = right.plan?.steps || [];
  const rightById = new Map(rightSteps.map((step, index) => [stepKey(step, index), { step, index }]));
  const seenRight = new Set();
  const steps = [];

  leftSteps.forEach((leftStep, leftIndex) => {
    const key = stepKey(leftStep, leftIndex);
    const match = rightById.get(key);
    if (!match) {
      steps.push({
        id: key,
        status: 'left_only',
        leftIndex,
        rightIndex: null,
        left: cloneJson(leftStep),
        right: null,
      });
      return;
    }
    seenRight.add(key);
    steps.push({
      id: key,
      status: stepsEqual(leftStep, match.step) ? 'same' : 'changed',
      leftIndex,
      rightIndex: match.index,
      left: cloneJson(leftStep),
      right: cloneJson(match.step),
    });
  });

  rightSteps.forEach((rightStep, rightIndex) => {
    const key = stepKey(rightStep, rightIndex);
    if (seenRight.has(key)) return;
    steps.push({
      id: key,
      status: 'right_only',
      leftIndex: null,
      rightIndex,
      left: null,
      right: cloneJson(rightStep),
    });
  });

  return {
    baseFingerprint: left.baseFingerprint,
    left: { id: left.id, name: left.name, parentBranchId: left.parentBranchId },
    right: { id: right.id, name: right.name, parentBranchId: right.parentBranchId },
    same: steps.every((row) => row.status === 'same') && leftSteps.length === rightSteps.length,
    steps,
  };
}

/**
 * A branch may be replayed only on a clip whose content fingerprint matches
 * the fingerprint it was saved against.
 */
export function matchBranchFingerprint(branch, clipFingerprint) {
  if (!branch) {
    return { ok: false, code: 'not_found', error: 'Edit branch not found.' };
  }
  if (!isFingerprint(clipFingerprint)) {
    return {
      ok: false,
      code: 'fingerprint_mismatch',
      error: 'The open clip has no content fingerprint, so this branch cannot be replayed. Nothing was changed.',
    };
  }
  if (branch.baseFingerprint !== clipFingerprint) {
    return {
      ok: false,
      code: 'fingerprint_mismatch',
      error: `This branch was saved for a different clip (branch ${branch.baseFingerprint.slice(0, 12)}…, open clip ${String(clipFingerprint).slice(0, 12)}…). Open the matching base clip and try again. Nothing was changed.`,
    };
  }
  return { ok: true };
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    // Same isolation as the media index store (#227): a corrupt record reads
    // as missing instead of poisoning every list/cleanup for the user.
    if (error instanceof SyntaxError) return null;
    throw error;
  }
}

async function writeJsonAtomic(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(value));
  await fs.rename(tmp, file);
}

function isFresh(record, now, maxAgeMs) {
  const stamp = Date.parse(record?.updatedAt || record?.createdAt || '');
  if (!Number.isFinite(stamp)) return false;
  return now - stamp <= maxAgeMs;
}

/**
 * @param {{ dir?: string, maxRecords?: number, maxAgeMs?: number, maxBytes?: number, now?: () => number }} [opts]
 */
export function createEditBranchStore({
  dir = defaultEditBranchStoreDir(),
  maxRecords = EDIT_BRANCH_STORE_MAX_RECORDS,
  maxAgeMs = EDIT_BRANCH_STORE_MAX_AGE_MS,
  maxBytes = EDIT_BRANCH_STORE_MAX_BYTES,
  now = () => Date.now(),
  // Optional async ({ userId, baseFingerprint }) => Set<string> of evidence
  // ids that actually exist for that user+clip (#228). When wired, a branch
  // citing an unresolvable ev_ id is refused at save time instead of storing
  // fabricated evidence. The production singleton wires the media index
  // store; bare stores (unit tests) leave it null.
  resolveEvidenceIds = null,
} = {}) {
  const root = path.resolve(dir);

  function userDir(userId) {
    const safe = sanitizeUserId(userId);
    const resolved = path.resolve(root, safe);
    if (resolved !== root && !resolved.startsWith(root + path.sep)) {
      throw fail('userId is invalid', 'invalid_user');
    }
    return resolved;
  }

  function branchFile(userId, branchId) {
    if (!isBranchId(branchId)) return null;
    const folder = userDir(userId);
    const resolved = path.resolve(folder, `${branchId}.json`);
    if (!resolved.startsWith(folder + path.sep)) return null;
    return resolved;
  }

  async function ensureUser(userId) {
    await fs.mkdir(userDir(userId), { recursive: true });
  }

  async function listUserRecords(userId) {
    await ensureUser(userId);
    const folder = userDir(userId);
    const names = await fs.readdir(folder).catch(() => []);
    const records = [];
    for (const name of names) {
      if (!name.endsWith('.json') || name.endsWith('.tmp')) continue;
      const id = name.slice(0, -5);
      if (!isBranchId(id)) continue;
      const file = path.join(folder, name);
      let record = null;
      try {
        record = await readJson(file);
      } catch {
        record = null;
      }
      if (record && typeof record === 'object' && record.id === id) {
        records.push(record);
        continue;
      }
      if (record === null) {
        // Corrupt record file: quarantine it so it cannot fail every future
        // list/cleanup for this user.
        await fs.unlink(file).catch(() => {});
      }
    }
    return records;
  }

  async function cleanupUser(userId) {
    const records = await listUserRecords(userId);
    const stamp = now();
    const ranked = records
      .map((record) => ({
        record,
        updated: Date.parse(record.updatedAt || record.createdAt || '') || 0,
        bytes: Buffer.byteLength(JSON.stringify(record)),
      }))
      .sort((a, b) => a.updated - b.updated);
    let totalBytes = ranked.reduce((sum, row) => sum + row.bytes, 0);
    const keep = [];
    for (const row of ranked) {
      if (!isFresh(row.record, stamp, maxAgeMs)) {
        const file = branchFile(userId, row.record.id);
        if (file) await fs.unlink(file).catch(() => {});
        totalBytes -= row.bytes;
        continue;
      }
      keep.push(row);
    }
    while (keep.length > maxRecords || totalBytes > maxBytes) {
      const oldest = keep.shift();
      if (!oldest) break;
      const file = branchFile(userId, oldest.record.id);
      if (file) await fs.unlink(file).catch(() => {});
      totalBytes -= oldest.bytes;
    }
  }

  async function readOwned(userId, branchId) {
    const file = branchFile(userId, branchId);
    if (!file) return null;
    const record = await readJson(file);
    if (!record || record.id !== branchId) return null;
    if (String(record.userId) !== String(userId)) return null;
    if (!isFresh(record, now(), maxAgeMs)) return null;
    return record;
  }

  async function writeRecord(record) {
    const file = branchFile(record.userId, record.id);
    if (!file) throw fail('branch id is invalid');
    await writeJsonAtomic(file, record);
    await cleanupUser(record.userId);
    return publicBranch(record);
  }

  function mintId() {
    return `br_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
  }

  const store = {
    dir: root,

    async createBranch({
      userId,
      name,
      baseFingerprint,
      parentBranchId = null,
      plan,
      citedEvidenceIds = [],
      summary = '',
      _skipEvidenceCheck = false,
    } = {}) {
      sanitizeUserId(userId);
      const fingerprint = normalizeFingerprint(baseFingerprint);
      const evidenceIds = normalizeEvidenceIds(citedEvidenceIds);
      if (parentBranchId != null && parentBranchId !== '') {
        if (!isBranchId(parentBranchId)) throw fail('parentBranchId is invalid');
        const parent = await readOwned(userId, parentBranchId);
        if (!parent) throw fail('parent branch not found', 'not_found');
        if (parent.baseFingerprint !== fingerprint) {
          throw fail('parent branch belongs to a different baseFingerprint', 'fingerprint_mismatch');
        }
      }
      if (!_skipEvidenceCheck && resolveEvidenceIds && evidenceIds.length) {
        const known = await resolveEvidenceIds({ userId, baseFingerprint: fingerprint });
        const missing = evidenceIds.filter((id) => !known || !known.has(id));
        if (missing.length) {
          throw fail(
            `citedEvidenceIds do not resolve to a saved media index for this clip: ${missing.join(', ')}`,
            'invalid_arguments',
          );
        }
      }
      const stamp = nowIso(now);
      const record = {
        schemaVersion: EDIT_BRANCH_SCHEMA_VERSION,
        id: mintId(),
        userId: String(userId),
        name: normalizeName(name),
        baseFingerprint: fingerprint,
        parentBranchId: parentBranchId || null,
        plan: normalizeBranchPlan(plan),
        citedEvidenceIds: evidenceIds,
        summary: normalizeSummary(summary),
        createdAt: stamp,
        updatedAt: stamp,
      };
      return writeRecord(record);
    },

    async forkBranch({
      userId,
      branchId,
      name,
      plan,
      citedEvidenceIds,
      summary,
    } = {}) {
      const parent = await readOwned(userId, branchId);
      if (!parent) throw fail('parent branch not found', 'not_found');
      return store.createBranch({
        userId,
        name: name == null || name === '' ? `${parent.name} (fork)` : name,
        baseFingerprint: parent.baseFingerprint,
        parentBranchId: parent.id,
        plan: plan == null ? parent.plan : plan,
        citedEvidenceIds: citedEvidenceIds == null ? parent.citedEvidenceIds : citedEvidenceIds,
        summary: summary == null ? parent.summary : summary,
        // Inherited citations were resolved when the parent was created; only
        // re-resolve when the fork supplies new ones.
        _skipEvidenceCheck: citedEvidenceIds == null,
      });
    },

    async listBranches({ userId, baseFingerprint } = {}) {
      sanitizeUserId(userId);
      if (baseFingerprint != null && baseFingerprint !== '' && !isFingerprint(baseFingerprint)) {
        throw fail('baseFingerprint must be a content fingerprint');
      }
      const records = await listUserRecords(userId);
      const stamp = now();
      return records
        .filter((record) => String(record.userId) === String(userId))
        .filter((record) => isFresh(record, stamp, maxAgeMs))
        .filter((record) => !baseFingerprint || record.baseFingerprint === baseFingerprint)
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
        .map(publicBranch);
    },

    async getBranch({ userId, id } = {}) {
      sanitizeUserId(userId);
      const record = await readOwned(userId, id);
      return record ? publicBranch(record) : null;
    },

    async diffBranches({ userId, leftId, rightId } = {}) {
      const left = await store.getBranch({ userId, id: leftId });
      const right = await store.getBranch({ userId, id: rightId });
      if (!left || !right) throw fail('edit branch not found', 'not_found');
      return diffBranchPlans(left, right);
    },

    async renameBranch({ userId, id, name } = {}) {
      sanitizeUserId(userId);
      const record = await readOwned(userId, id);
      if (!record) return null;
      record.name = normalizeName(name);
      record.updatedAt = nowIso(now);
      return writeRecord(record);
    },

    async deleteBranch({ userId, id } = {}) {
      sanitizeUserId(userId);
      const record = await readOwned(userId, id);
      if (!record) return false;
      const file = branchFile(userId, id);
      if (file) await fs.unlink(file).catch(() => {});
      return true;
    },

    cleanupUser,
  };

  return store;
}

let defaultStore = null;

export function getEditBranchStore() {
  if (!defaultStore) {
    const storeDir = process.env.VITEST === 'true'
      ? path.join(process.env.FINALCUT_TMP_DIR || os.tmpdir(), 'finalcut-edit-branches-test')
      : defaultEditBranchStoreDir();
    defaultStore = createEditBranchStore({
      dir: storeDir,
      // Production resolves cited ev_ ids against the user's persisted media
      // indexes (#228). Under VITEST the singleton points at throwaway dirs
      // and tests inject their own stores/resolvers.
      resolveEvidenceIds: process.env.VITEST === 'true'
        ? null
        : ({ userId, baseFingerprint }) => getMediaIndexStore().evidenceIdsForUser(userId, baseFingerprint),
    });
  }
  return defaultStore;
}

/** Test hook: replace the process-wide store (or pass null to restore the default). */
export function setEditBranchStoreForTests(store) {
  defaultStore = store;
}

export async function createBranch(input) {
  return getEditBranchStore().createBranch(input);
}
export async function forkBranch(input) {
  return getEditBranchStore().forkBranch(input);
}
export async function listBranches(input) {
  return getEditBranchStore().listBranches(input);
}
export async function getBranch(input) {
  return getEditBranchStore().getBranch(input);
}
export async function diffBranches(input) {
  return getEditBranchStore().diffBranches(input);
}
export async function renameBranch(input) {
  return getEditBranchStore().renameBranch(input);
}
export async function deleteBranch(input) {
  return getEditBranchStore().deleteBranch(input);
}
