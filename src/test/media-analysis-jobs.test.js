// Phase A jobs surface: the analyze-media job's search half. HTTP glue
// (upload, auth, ownership) follows the existing jobs routes; the query
// behavior is exercised here through mediaSearchForJob without HTTP.
import { describe, it, expect } from 'vitest';
import { mediaSearchForJob } from '../server/jobs.js';
import { buildMediaIndex } from '../server/mediaIndex.js';

function analyzedJob() {
  const mediaIndex = buildMediaIndex({
    assetId: 'asset_job',
    fingerprint: 'a'.repeat(64),
    durationSeconds: 9,
    hasAudio: true,
    status: 'complete',
    features: { scenes: { status: 'complete' }, transcript: { status: 'complete' } },
    shots: [{ start: 0, end: 9, confidence: 1, provenance: 'ffmpeg-scdet' }],
    transcript: [{ start: 2, end: 4, text: 'the summit at sunrise', confidence: null, provenance: 'supplied-transcript' }],
  });
  return { id: 'j_test', operation: 'analyze_media', userId: 1, mediaIndex };
}

describe('mediaSearchForJob', () => {
  it('answers a transcript search over the job index', () => {
    const { status, body } = mediaSearchForJob(analyzedJob(), { query: 'summit' });
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    expect(body.results).toHaveLength(1);
    expect(body.results[0]).toMatchObject({ kind: 'transcript', start: 2, end: 4 });
  });

  it('404s for jobs that are not analysis jobs or have no index yet', () => {
    expect(mediaSearchForJob(null, {})).toMatchObject({ status: 404, body: { code: 'media_index_not_found' } });
    expect(mediaSearchForJob({ operation: 'process_video' }, {})).toMatchObject({ status: 404 });
    expect(mediaSearchForJob({ operation: 'analyze_media' }, {})).toMatchObject({ status: 404 });
  });

  it('400s on invalid search arguments with the search code', () => {
    const { status, body } = mediaSearchForJob(analyzedJob(), { kinds: ['faces'] });
    expect(status).toBe(400);
    expect(body.code).toBe('invalid_arguments');
  });
});
