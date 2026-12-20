import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { getWebMcpManifest, invokeEditingSkill, listEditingSkills } from '../server/editingSkills.js';
import { buildMediaIndex } from '../server/mediaIndex.js';

function sampleIndex() {
  return buildMediaIndex({
    assetId: 'asset_233',
    fingerprint: 'c'.repeat(64),
    durationSeconds: 12,
    hasAudio: true,
    status: 'complete',
    features: {
      scenes: { status: 'complete' },
      silence: { status: 'complete' },
      loudness: { status: 'complete' },
      black: { status: 'complete' },
      transcript: { status: 'complete', provenance: 'supplied_captions' },
    },
    shots: [{ start: 0, end: 12, confidence: 1, provenance: 'ffmpeg-scdet' }],
    silences: [{ start: 8, end: 10, confidence: 1, provenance: 'ffmpeg-silencedetect' }],
    loudness: { integratedLufs: -18, truePeakDbtp: -2, loudnessRangeLu: 3 },
    transcript: [{ start: 1, end: 3, text: 'hello', confidence: 0.9, provenance: 'supplied_captions' }],
  });
}

const here = path.dirname(fileURLToPath(import.meta.url));

describe('#233 manifest mock disclosure', () => {
  it('the align_music_to_video manifest description discloses the mock planner', () => {
    const manifest = getWebMcpManifest();
    const tools = manifest.tools || manifest.skills || [];
    const align = tools.find((t) => (t.name || t.id) === 'align_music_to_video');
    expect(align).toBeTruthy();
    expect(align.description).toMatch(/mock/i);
    const listed = listEditingSkills().find((s) => s.id === 'align_music_to_video');
    expect(listed.description).toMatch(/mock/i);
  });

  it('adaptive_score_brief discloses its mock scorer', () => {
    const listed = listEditingSkills().find((s) => s.id === 'adaptive_score_brief');
    expect(listed.description).toMatch(/mock/i);
  });
});

describe('#233 invoke gating and output schemas', () => {
  it('the invoke route carries requireInferenceAccess like its sibling inference routes', () => {
    const src = readFileSync(path.join(here, '../server/editingSkillsRouter.js'), 'utf8');
    expect(src).toMatch(/requireInferenceAccess/);
    expect(src).toMatch(/router\.post\('\/api\/skills\/:skillId\/invoke', apiLimiter, requireAuthenticatedUser, requireInferenceAccess/);
  });

  it('real skill results pass their declared output schemas', async () => {
    const index = sampleIndex();
    const analyzed = await invokeEditingSkill('analyze_and_summarize', { mediaIndex: index }, { userId: 'u1' });
    expect(analyzed.ok).toBe(true);
    const brief = await invokeEditingSkill('adaptive_score_brief', { mediaIndex: index, includeScore: true }, { userId: 'u1' });
    expect(brief.ok).toBe(true);
    expect(brief.result.brief).toBeTruthy();
  });
});
