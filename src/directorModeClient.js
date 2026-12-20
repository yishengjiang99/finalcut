// Web executor helpers for Director Mode. The MediaIndex stays here and in
// the media-analysis cache; the model only sees the dry-run preview.

import {
  criticizeEditProposal,
  directorPreview,
  formatDirectorPreview,
  proposalFromPlanArgs,
} from './server/directorMode.js';

const approved = new Map();

// An approval is a single-use, short-lived capability (#229): it is
// consumed by the first successful commit check and expires after
// APPROVAL_TTL_MS, so a proposalId the model captured earlier cannot be
// replayed indefinitely by just calling commit_director_edit again.
export const APPROVAL_TTL_MS = 30 * 60 * 1000;

export function rememberApprovedProposal(proposal, plan, expectedDurationSeconds) {
  if (!proposal?.proposalId) return;
  approved.set(proposal.proposalId, {
    proposal,
    plan,
    expectedDurationSeconds,
    expiresAt: Date.now() + APPROVAL_TTL_MS,
  });
}

export function approvedProposal(proposalId) {
  const entry = approved.get(proposalId) || null;
  if (entry && Number.isFinite(entry.expiresAt) && Date.now() > entry.expiresAt) {
    approved.delete(proposalId);
    return null;
  }
  return entry;
}

export function consumeApprovedProposal(proposalId) {
  return approved.delete(proposalId);
}

export function clearApprovedProposals() {
  approved.clear();
}

export async function dryRunDirectorEdit({ args, index, knownTools = null }) {
  if (!index) {
    return {
      ok: false,
      preview: null,
      message: 'Failed: this clip has not been analyzed yet — call analyze_media first, then search_media, then plan_director_edit. Nothing was changed.',
    };
  }
  const proposal = proposalFromPlanArgs(args || {});
  const critic = await criticizeEditProposal(proposal, index, { knownTools, surface: 'web' });
  const preview = directorPreview({
    proposal: critic.ok ? critic.proposal : proposal,
    plan: critic.ok ? critic.plan : { steps: [] },
    critic,
    index,
  });
  if (!critic.ok) {
    return { ok: false, preview, message: formatDirectorPreview(preview), critic };
  }
  rememberApprovedProposal(critic.proposal, critic.plan, critic.expectedDurationSeconds);
  return {
    ok: true,
    preview,
    proposal: critic.proposal,
    plan: critic.plan,
    expectedDurationSeconds: critic.expectedDurationSeconds,
    message: formatDirectorPreview(preview),
    critic,
  };
}

export async function criticForCommit({ proposalId, index, knownTools = null }) {
  const stored = approvedProposal(proposalId);
  if (!stored) {
    return {
      ok: false,
      message: 'Failed: commit_director_edit needs a proposalId from a critic-approved plan_director_edit dry-run. Nothing was changed.',
    };
  }
  if (!index) {
    return {
      ok: false,
      message: 'Failed: this clip has not been analyzed yet, so the proposal cannot be re-checked. Nothing was changed.',
    };
  }
  const critic = await criticizeEditProposal(stored.proposal, index, { knownTools, surface: 'web' });
  if (!critic.ok) {
    const preview = directorPreview({
      proposal: stored.proposal,
      plan: stored.plan,
      critic,
      index,
    });
    return { ok: false, critic, preview, message: formatDirectorPreview(preview) };
  }
  // Single-use: a successful commit check consumes the approval (#229), so
  // the same proposalId cannot be committed twice.
  consumeApprovedProposal(proposalId);
  return {
    ok: true,
    proposal: critic.proposal,
    plan: critic.plan,
    expectedDurationSeconds: critic.expectedDurationSeconds,
    critic,
  };
}
