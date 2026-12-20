# Director Mode (Phase B)

Evidence-grounded edit proposals on top of the Phase A MediaIndex and
`run_edit_plan`. Implemented in `src/server/directorMode.js` (schemas, critic,
compiler) and `src/server/directorTools.js` (chat tools).

## Flow

1. `analyze_media` builds the index. The model sees `summarizeMediaIndex`
   (counts and statuses) only.
2. `search_media` returns evidence IDs and intervals.
3. `plan_director_edit` dry-runs a `CreativeBrief` → `Storyboard` →
   `EditProposal`. Every beat and cut cites at least one real `ev_...` ID.
   The critic checks the proposal against the real index. The clip is not
   changed. The preview lists chosen intervals, cited IDs, compiled steps,
   and the critic result — never the full index or transcript text.
4. `commit_director_edit` takes the approved `proposalId`, re-runs the critic,
   executes the compiled `run_edit_plan`, and verifies output duration.

## Critic codes

`missing_evidence_id`, `fabricated_evidence_id`, `interval_out_of_range`,
`interval_evidence_mismatch`, `empty_plan`, `unsupported_tool`,
`duplicate_step`, `contradictory_steps`, `invalid_schema`.

A failed critic returns `{ ok: false, violations }` so the caller can revise.
