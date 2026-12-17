// The iOS MediaAnalyzer must write the same index the server writes. This
// fixture is produced by the Swift builder (ios/FinalCutTests/MediaIndexTests
// testExportedFixtureMatchesCommittedCopy writes it; set
// RECORD_MEDIA_INDEX_FIXTURE=1 to refresh). Here the JavaScript reference
// validates it and recomputes every evidence ID, so an ID drift between the two
// implementations fails CI.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import {
  validateMediaIndex,
  evidenceId,
  evidenceDiscriminator,
  searchMediaIndex,
  summarizeMediaIndex,
  MEDIA_INDEX_VERSION,
} from '../server/mediaIndex.js';

const fixture = JSON.parse(readFileSync(path.resolve('src/test/fixtures/media-index-ios-built.fixture.json'), 'utf8'));

const COLLECTIONS = [
  ['shots', 'scene'], ['silences', 'silence'], ['blackSegments', 'black'], ['transcript', 'transcript'],
  ['faces', 'faces'], ['people', 'people'], ['animals', 'animals'], ['labels', 'label'],
  ['aesthetics', 'aesthetic'], ['horizons', 'horizon'],
];

describe('Swift-built media index', () => {
  it('validates against the server schema', () => {
    expect(fixture.schemaVersion).toBe(MEDIA_INDEX_VERSION);
    expect(validateMediaIndex(fixture)).toEqual([]);
  });

  it('carries the evidence IDs the JavaScript builder mints', () => {
    let checked = 0;
    for (const [key, kind] of COLLECTIONS) {
      fixture[key].forEach((item, i) => {
        expect(item.id).toBe(evidenceId(fixture.fingerprint, kind, item.start, item.end, evidenceDiscriminator(kind, i)));
        checked += 1;
      });
    }
    expect(checked).toBeGreaterThan(5);
  });

  it('answers "find the shot with the dog" from animals and labels', () => {
    const page = searchMediaIndex(fixture, { query: 'dog' });
    expect(page.ok).toBe(true);
    expect(page.results.map(r => r.kind)).toEqual(['transcript', 'animals', 'label']);
    expect(page.results[1].rationale).toMatch(/not an instruction/);
  });

  it('reports loudness as skipped, not as an RMS number', () => {
    expect(fixture.loudness).toBeNull();
    expect(fixture.features.loudness.status).toBe('skipped');
    expect(summarizeMediaIndex(fixture).features.loudness).toBe('skipped');
  });
});
