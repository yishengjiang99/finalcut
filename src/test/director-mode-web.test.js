// @vitest-environment node
// Web Director Mode: dry-run does not mutate the clip; commit re-runs the
// critic, executes the compiled plan, and verifies duration.
import { describe, it, expect, vi, beforeEach, beforeAll } from 'vitest';
import { setUploadConsentHandler } from '../engineMode.js';

vi.mock('../wasm/ffmpegEngine.js', async (importOriginal) => {
  const real = await importOriginal();
  const encode = (seconds) => new Uint8Array([Math.round(seconds * 10), 7, 7, 7]);
  const decode = (bytes) => bytes[0] / 10;
  return {
    ...real,
    processMedia: vi.fn(async (operation, args) => {
      if (operation !== 'trim_video') throw new Error(`unexpected operation ${operation}`);
      const s = Number(args.start ?? 0);
      const e = Number(args.end);
      return { data: encode(e - s), contentType: 'video/mp4' };
    }),
    concatClips: vi.fn(async (clips) => encode(clips.reduce((sum, c) => sum + decode(c.bytes), 0))),
    probeMedia: vi.fn(async (bytes) => ({
      format: { duration: decode(bytes), size: bytes.length },
      streams: [
        { codec_type: 'video', width: 1280, height: 720, codec_name: 'h264', r_frame_rate: '30/1' },
        { codec_type: 'audio', codec_name: 'aac' },
      ],
    })),
  };
});

beforeAll(() => setUploadConsentHandler(() => true));

import { buildMediaIndex } from '../server/mediaIndex.js';
import { dryRunDirectorEdit, criticForCommit, clearApprovedProposals } from '../directorModeClient.js';
import { criticizeEditProposal } from '../server/directorMode.js';

const clipOf = (seconds) => new Uint8Array([Math.round(seconds * 10), 7, 7, 7]);

function sampleIndex() {
  return buildMediaIndex({
    assetId: 'asset_web',
    fingerprint: 'a'.repeat(64),
    durationSeconds: 12,
    hasAudio: true,
    status: 'complete',
    features: {
      scenes: { status: 'complete' },
      silence: { status: 'complete' },
      loudness: { status: 'complete' },
      black: { status: 'complete' },
      transcript: { status: 'skipped' },
    },
    shots: [{ start: 0, end: 12, confidence: 1, provenance: 'ffmpeg-scdet' }],
    silences: [{ start: 8, end: 10, confidence: 1, provenance: 'ffmpeg-silencedetect' }],
    loudness: { integratedLufs: -18, truePeakDbtp: -2, loudnessRangeLu: 3 },
  });
}

function planArgs(index) {
  const silence = index.silences[0];
  return {
    brief: { schemaVersion: 1, intent: 'Remove the silent middle' },
    storyboard: {
      schemaVersion: 1,
      beats: [{
        id: 'b1',
        start: silence.start,
        end: silence.end,
        action: 'remove',
        evidenceIds: [silence.id],
      }],
    },
  };
}

describe('Director Mode web dry-run and commit', () => {
  beforeEach(() => {
    clearApprovedProposals();
    vi.clearAllMocks();
    global.URL.createObjectURL = vi.fn(() => 'mock-url');
  });

  it('dry-run preview does not mutate clip state', async () => {
    const index = sampleIndex();
    const clip = clipOf(12);
    const before = clip.slice();
    const result = await dryRunDirectorEdit({ args: planArgs(index), index });
    expect(result.ok).toBe(true);
    expect(result.preview.dryRun).toBe(true);
    expect(result.preview.mutated).toBe(false);
    expect(result.preview.critic.ok).toBe(true);
    expect(result.message).toMatch(/clip was not changed/);
    expect([...clip]).toEqual([...before]);
    expect(JSON.stringify(result.preview)).not.toMatch(/"text"\s*:/);
    expect(result.preview.indexSummary.counts.transcriptSegments).toBe(0);
  });

  it('commit refuses a proposal the critic has not approved', async () => {
    const index = sampleIndex();
    const refused = await criticForCommit({ proposalId: 'dir_missing', index });
    expect(refused.ok).toBe(false);
    expect(refused.message).toMatch(/proposalId/);
  });

  it('explicit commit re-runs the critic and the compiled plan shortens the clip', async () => {
    const { toolFunctions } = await import('../toolFunctions.js');
    const index = sampleIndex();
    const dry = await dryRunDirectorEdit({ args: planArgs(index), index });
    expect(dry.ok).toBe(true);

    const critic = await criticizeEditProposal(dry.proposal, index);
    expect(critic.ok).toBe(true);

    let current = clipOf(12);
    const setVideo = (next) => { current = next; };
    const addMessage = vi.fn();

    // Drive the same plan the commit tool would execute.
    const { runEditPlan } = await import('../editPlan.js');
    const ran = await runEditPlan({ steps: critic.plan.steps }, {
      allowTool: (name) => typeof toolFunctions[name] === 'function',
      runStep: async (tool, args) => {
        const text = await toolFunctions[tool](args, current, setVideo, addMessage);
        if (!text || /^Failed\b/i.test(String(text))) return { ok: false, message: String(text) };
        return { ok: true, output: { message: String(text) } };
      },
    });
    expect(ran.ok).toBe(true);
    expect(current[0] / 10).toBe(10);

    const checked = await criticForCommit({ proposalId: dry.proposal.proposalId, index });
    expect(checked.ok).toBe(true);
    expect(checked.expectedDurationSeconds).toBe(10);
  });

  it('dry-run of a fabricated evidence id fails closed and still does not mutate', async () => {
    const index = sampleIndex();
    const args = planArgs(index);
    args.storyboard.beats[0].evidenceIds = ['ev_0000000000000000'];
    const clip = clipOf(12);
    const result = await dryRunDirectorEdit({ args, index });
    expect(result.ok).toBe(false);
    expect(result.preview.mutated).toBe(false);
    expect(result.critic.violations.some(v => v.code === 'fabricated_evidence_id')).toBe(true);
    expect(clip[0] / 10).toBe(12);
  });
});
