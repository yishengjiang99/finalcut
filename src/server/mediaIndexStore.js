// Disk persistence for completed MediaIndex records (Phase A item 4).
//
// Analyze-media jobs used to keep the index only in the in-memory job map, so
// a process restart (every push to main) made POST /api/jobs/:id/search 404
// with media_index_not_found. Indexes are written here, keyed by jobId (with
// userId so another user's lookup still 404s) and by fingerprint (so a later
// analysis of the same media can reuse the stored index).
//
// TMP_DIR is not used: production sets systemd PrivateTmp=true, which wipes
// /tmp on every restart. Records live under the process working directory
// (`data/media-indexes`), which survives deploys. Tests pass their own dir.

import { randomUUID } from 'crypto';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';
import { MEDIA_ANALYZER, validateMediaIndex } from './mediaIndex.js';

export const MEDIA_INDEX_STORE_MAX_RECORDS = 400;
export const MEDIA_INDEX_STORE_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const MEDIA_INDEX_STORE_MAX_BYTES = 80 * 1024 * 1024;

const JOB_ID_SAFE = /^[A-Za-z0-9._-]{1,80}$/;
const FINGERPRINT_SAFE = /^[A-Za-z0-9._-]{1,128}$/;

export function defaultMediaIndexStoreDir(cwd = process.cwd()) {
  return path.join(cwd, 'data', 'media-indexes');
}

function jobFile(dir, jobId) {
  return path.join(dir, 'jobs', `${jobId}.json`);
}

function fingerprintFile(dir, userId, fingerprint, analyzerVersion) {
  const user = (userId == null ? 'anon' : String(userId)).replace(/[^A-Za-z0-9._-]/g, '_');
  const version = String(analyzerVersion || MEDIA_ANALYZER.version).replace(/[^A-Za-z0-9._-]/g, '_');
  return path.join(dir, 'fingerprints', `${user}__${fingerprint}__${version}.json`);
}

function cacheKey({ fingerprint, analyzerVersion, range, features, transcriptKey }) {
  const rangeKey = range && Number.isFinite(range.start) && Number.isFinite(range.end)
    ? `${range.start}:${range.end}`
    : 'full';
  const featureKey = Array.isArray(features) && features.length
    ? [...features].map(String).sort().join(',')
    : '*';
  return `${fingerprint}|${analyzerVersion || MEDIA_ANALYZER.version}|${rangeKey}|${featureKey}|${transcriptKey || 'none'}`;
}

async function readJson(file) {
  try {
    return JSON.parse(await fs.readFile(file, 'utf8'));
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    // A corrupt record reads as missing. One bad file must never poison
    // every save/cleanup/lookup that touches the store (#227).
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
  const created = Date.parse(record?.createdAt || '');
  if (!Number.isFinite(created)) return false;
  return now - created <= maxAgeMs;
}

/**
 * @param {{ dir?: string, maxRecords?: number, maxAgeMs?: number, maxBytes?: number, now?: () => number }} [opts]
 */
export function createMediaIndexStore({
  dir = defaultMediaIndexStoreDir(),
  maxRecords = MEDIA_INDEX_STORE_MAX_RECORDS,
  maxAgeMs = MEDIA_INDEX_STORE_MAX_AGE_MS,
  maxBytes = MEDIA_INDEX_STORE_MAX_BYTES,
  now = () => Date.now(),
} = {}) {
  async function ensure() {
    await fs.mkdir(path.join(dir, 'jobs'), { recursive: true });
    await fs.mkdir(path.join(dir, 'fingerprints'), { recursive: true });
  }

  async function listJobRecords() {
    await ensure();
    const names = await fs.readdir(path.join(dir, 'jobs')).catch(() => []);
    const records = [];
    for (const name of names) {
      if (!name.endsWith('.json')) continue;
      const file = path.join(dir, 'jobs', name);
      let record = null;
      try {
        record = await readJson(file);
      } catch {
        record = null;
      }
      if (record && typeof record === 'object') {
        records.push(record);
        continue;
      }
      // Unreadable/corrupt record: quarantine it so a single bad file cannot
      // fail every subsequent save() via cleanup(), and does not linger.
      await fs.unlink(file).catch(() => {});
    }
    return records;
  }

  async function removeRecord(record) {
    if (record?.jobId && JOB_ID_SAFE.test(record.jobId)) {
      await fs.unlink(jobFile(dir, record.jobId)).catch(() => {});
    }
    if (record?.fingerprint && FINGERPRINT_SAFE.test(record.fingerprint)) {
      const pointerPath = fingerprintFile(dir, record.userId, record.fingerprint, record.analyzerVersion);
      const pointer = await readJson(pointerPath);
      // A newer job may already own this fingerprint pointer; leave it alone.
      if (!pointer || pointer.jobId === record.jobId) {
        await fs.unlink(pointerPath).catch(() => {});
      }
    }
  }

  async function cleanup() {
    const records = await listJobRecords();
    const stamp = now();
    const ranked = records
      .map(record => ({ record, created: Date.parse(record.createdAt || '') || 0, bytes: Buffer.byteLength(JSON.stringify(record)) }))
      .sort((a, b) => a.created - b.created);
    let totalBytes = ranked.reduce((sum, row) => sum + row.bytes, 0);
    const keep = [];
    for (const row of ranked) {
      const expired = !isFresh(row.record, stamp, maxAgeMs);
      if (expired) {
        await removeRecord(row.record);
        totalBytes -= row.bytes;
        continue;
      }
      keep.push(row);
    }
    while (keep.length > maxRecords || totalBytes > maxBytes) {
      const oldest = keep.shift();
      if (!oldest) break;
      await removeRecord(oldest.record);
      totalBytes -= oldest.bytes;
    }
  }

  return {
    dir,
    cacheKey,

    async save({ jobId, userId = null, mediaIndex, summary = null, range = null, features = null, transcriptKey = 'none' }) {
      if (!jobId || !JOB_ID_SAFE.test(String(jobId))) throw new Error('mediaIndexStore.save: jobId is invalid');
      const errors = validateMediaIndex(mediaIndex);
      if (errors.length) throw new Error(`mediaIndexStore.save: invalid index: ${errors.join('; ')}`);
      await ensure();
      const record = {
        jobId: String(jobId),
        userId: userId == null ? null : userId,
        fingerprint: mediaIndex.fingerprint,
        analyzerVersion: mediaIndex.analyzer?.version || MEDIA_ANALYZER.version,
        range: range ?? mediaIndex.range ?? null,
        features: Array.isArray(features) ? features : null,
        transcriptKey,
        cacheKey: cacheKey({
          fingerprint: mediaIndex.fingerprint,
          analyzerVersion: mediaIndex.analyzer?.version,
          range: range ?? mediaIndex.range,
          features,
          transcriptKey,
        }),
        mediaIndex,
        summary,
        createdAt: new Date(now()).toISOString(),
      };
      await writeJsonAtomic(jobFile(dir, record.jobId), record);
      if (FINGERPRINT_SAFE.test(record.fingerprint)) {
        await writeJsonAtomic(fingerprintFile(dir, record.userId, record.fingerprint, record.analyzerVersion), {
          jobId: record.jobId,
          userId: record.userId,
          cacheKey: record.cacheKey,
          createdAt: record.createdAt,
        });
      }
      await cleanup();
      return record;
    },

    async getByJobId(jobId) {
      if (!jobId || !JOB_ID_SAFE.test(String(jobId))) return null;
      const record = await readJson(jobFile(dir, String(jobId)));
      if (!record || !isFresh(record, now(), maxAgeMs)) return null;
      if (validateMediaIndex(record.mediaIndex).length) return null;
      return record;
    },

    async getByFingerprint({ userId = null, fingerprint, analyzerVersion = MEDIA_ANALYZER.version, range = null, features = null, transcriptKey = 'none' } = {}) {
      if (!fingerprint || !FINGERPRINT_SAFE.test(String(fingerprint))) return null;
      const pointer = await readJson(fingerprintFile(dir, userId, fingerprint, analyzerVersion));
      if (!pointer?.jobId) return null;
      const record = await this.getByJobId(pointer.jobId);
      if (!record) return null;
      if (record.userId !== (userId == null ? null : userId) && String(record.userId) !== String(userId)) return null;
      const want = cacheKey({ fingerprint, analyzerVersion, range, features, transcriptKey });
      if (record.cacheKey !== want) return null;
      return record;
    },

    /**
     * Every evidence-entry id in this user's persisted indexes for one media
     * fingerprint (#228): lets other stores resolve cited `ev_` ids against a
     * real index instead of trusting the string shape.
     */
    async evidenceIdsForUser(userId, fingerprint) {
      const ids = new Set();
      if (userId == null || !fingerprint) return ids;
      const records = await listJobRecords();
      for (const record of records) {
        if (String(record.userId ?? '') !== String(userId)) continue;
        if (record.fingerprint !== fingerprint) continue;
        const index = record.mediaIndex;
        if (!index || typeof index !== 'object') continue;
        for (const value of Object.values(index)) {
          if (!Array.isArray(value)) continue;
          for (const item of value) {
            if (item && typeof item.id === 'string') ids.add(item.id);
          }
        }
      }
      return ids;
    },

    cleanup,
  };
}

let defaultStore = null;

export function getMediaIndexStore() {
  if (!defaultStore) {
    // Tests must not write into the repo working tree. Production persists
    // under cwd/data so indexes survive PrivateTmp restarts.
    const dir = process.env.VITEST === 'true'
      ? path.join(process.env.FINALCUT_TMP_DIR || os.tmpdir(), 'finalcut-media-indexes-test')
      : defaultMediaIndexStoreDir();
    defaultStore = createMediaIndexStore({ dir });
  }
  return defaultStore;
}

/** Test hook: replace the process-wide store (or pass null to restore the default). */
export function setMediaIndexStoreForTests(store) {
  defaultStore = store;
}
