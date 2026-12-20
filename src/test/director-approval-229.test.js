// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest';
import { buildMediaIndex } from '../server/mediaIndex.js';
import { criticizeEditProposal } from '../server/directorMode.js';
import {
  dryRunDirectorEdit,
  criticForCommit,
  clearApprovedProposals,
  rememberApprovedProposal,
  approvedProposal,
  APPROVAL_TTL_MS,
} from '../directorModeClient.js';

function sampleIndex() {
  return buildMediaIndex({
    assetId: 'asset_229',
    fingerprint: 'b'.repeat(64),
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

describe('#229 approval consumption and expiry', () => {
  beforeEach(() => clearApprovedProposals());

  it('a successful commit check consumes the approval — the same proposalId cannot commit twice', async () => {
    const index = sampleIndex();
    const dry = await dryRunDirectorEdit({ args: planArgs(index), index });
    expect(dry.ok).toBe(true);

    const first = await criticForCommit({ proposalId: dry.proposal.proposalId, index });
    expect(first.ok).toBe(true);

    const second = await criticForCommit({ proposalId: dry.proposal.proposalId, index });
    expect(second.ok).toBe(false);
    expect(second.message).toMatch(/proposalId/);
  });

  it('approvals carry an expiry and read back as missing once it passes', () => {
    rememberApprovedProposal({ proposalId: 'dir_test_expiry' }, { steps: [] }, 10);
    const entry = approvedProposal('dir_test_expiry');
    expect(entry).not.toBeNull();
    expect(entry.expiresAt).toBeGreaterThan(Date.now());
    expect(entry.expiresAt).toBeLessThanOrEqual(Date.now() + APPROVAL_TTL_MS + 1000);

    entry.expiresAt = Date.now() - 1;
    expect(approvedProposal('dir_test_expiry')).toBeNull();
  });
});

describe('#229 critic steps/cuts consistency', () => {
  it('refuses a proposal whose steps and cuts describe different edits', async () => {
    const index = sampleIndex();
    const shot = index.shots[0];
    const silence = index.silences[0];
    const proposal = {
      schemaVersion: 1,
      brief: { schemaVersion: 1, intent: 'Remove the silent middle' },
      storyboard: {
        schemaVersion: 1,
        beats: [{ id: 'b1', start: silence.start, end: silence.end, action: 'remove', evidenceIds: [silence.id] }],
      },
      cuts: [{ start: silence.start, end: silence.end, action: 'remove', evidenceIds: [silence.id] }],
      steps: [{
        id: 's1',
        tool: 'remove_range',
        arguments: { start: 0, end: 6 },
        evidenceIds: [shot.id],
      }],
    };
    const critic = await criticizeEditProposal(proposal, index);
    expect(critic.ok).toBe(false);
    expect(critic.violations.map(v => v.code)).toContain('contradictory_steps');
  });

  it('accepts steps that agree with the cuts', async () => {
    const index = sampleIndex();
    const silence = index.silences[0];
    const proposal = {
      schemaVersion: 1,
      brief: { schemaVersion: 1, intent: 'Remove the silent middle' },
      storyboard: {
        schemaVersion: 1,
        beats: [{ id: 'b1', start: silence.start, end: silence.end, action: 'remove', evidenceIds: [silence.id] }],
      },
      cuts: [{ start: silence.start, end: silence.end, action: 'remove', evidenceIds: [silence.id] }],
      steps: [{
        id: 's1',
        tool: 'remove_range',
        arguments: { start: silence.start, end: silence.end },
        evidenceIds: [silence.id],
      }],
    };
    const critic = await criticizeEditProposal(proposal, index);
    expect(critic.ok).toBe(true);
    expect(critic.expectedDurationSeconds).toBe(10);
  });

  it('a step citing evidence without a finite interval no longer escapes the evidence checks', async () => {
    const index = sampleIndex();
    const shot = index.shots[0];
    const silence = index.silences[0];
    const proposal = {
      schemaVersion: 1,
      brief: { schemaVersion: 1, intent: 'Trim by cited evidence' },
      storyboard: {
        schemaVersion: 1,
        beats: [{ id: 'b1', start: silence.start, end: silence.end, action: 'remove', evidenceIds: [silence.id] }],
      },
      steps: [{
        id: 's1',
        tool: 'remove_range',
        arguments: {},
        evidenceIds: [shot.id],
      }],
    };
    const critic = await criticizeEditProposal(proposal, index);
    expect(critic.ok).toBe(false);
    expect(critic.violations.map(v => v.code)).toContain('interval_out_of_range');
  });

  it('a cut spanning an uncited gap between two cited items fails the coverage check', async () => {
    const index = sampleIndex();
    const silence = index.silences[0];
    const shot = index.shots[0];
    // Two cited items with a real gap between them: silence 8–10 and a
    // fabricated second item is not available, so cite the shot (0–12)
    // split is impossible; instead cite silence plus a beat interval that
    // leaves 2–8 uncited by using two beats and one wide cut.
    const proposal = {
      schemaVersion: 1,
      brief: { schemaVersion: 1, intent: 'Remove a wide stretch' },
      storyboard: {
        schemaVersion: 1,
        beats: [
          { id: 'b1', start: silence.start, end: silence.end, action: 'remove', evidenceIds: [silence.id] },
          { id: 'b2', start: 0, end: 2, action: 'remove', evidenceIds: [shot.id] },
        ],
      },
      cuts: [{ start: 0, end: 10, action: 'remove', evidenceIds: [silence.id, shot.id] }],
    };
    // The shot covers 0–12, so coverage holds here; use only the silence
    // evidence for the wide cut to expose the gap.
    proposal.cuts[0].evidenceIds = [silence.id];
    const critic = await criticizeEditProposal(proposal, index);
    expect(critic.ok).toBe(false);
    expect(critic.violations.map(v => v.code)).toContain('interval_evidence_mismatch');
  });
});
