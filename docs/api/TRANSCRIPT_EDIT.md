# Transcript-first editing (Phase E)

Edit a clip by its MediaIndex transcript evidence: cite `ev_` IDs (or a
matched phrase), compile deletion intervals, and apply them as one
`run_edit_plan` of `remove_range` steps.

Implemented in `src/server/transcriptEdit.js` (pure planner),
`src/server/transcriptEditTools.js` (tool definition),
`src/server/transcriptEditRoutes.js` (transcript endpoint), and the
web executor / Transcript panel.

## Model-context hygiene

- `analyze_media` still returns `summarizeMediaIndex` counts and statuses only.
- `search_media` is how the model reads spoken words and evidence IDs.
- `delete_transcript_segments` returns cited evidence IDs, deleted intervals,
  expected/actual duration, and a short summary. It does not dump the transcript.
- Full spoken text for the editor UI is `GET /api/jobs/:id/transcript`.

## Planner

`compileTranscriptEditPlan(index, request)`:

1. Resolves `evidenceIds`, `selections` (optional sub-range, phrase, or
   wordFrom/wordTo), and/or `phrase`.
2. Rejects missing, fabricated, or non-transcript IDs.
3. Validates `0 <= start < end <= duration`.
4. Applies optional `paddingSec`, then merges overlapping/adjacent intervals
   (`guardMarginSec`, default 0.05).
5. Rejects empty deletions and whole-clip deletions.
6. Sorts merged intervals by start **descending** so sequential `remove_range`
   steps keep original timestamps.
7. Returns `{ citedEvidenceIds, deletedIntervals, expectedDurationSec, summary, plan }`.

## Tool

`delete_transcript_segments` is offered to web video/audio chats. The browser
loads the clip's MediaIndex, compiles the plan, runs the `remove_range` steps,
and verifies the resulting duration before keeping the edit.

## Transcript endpoint

`GET /api/jobs/:id/transcript` — auth required, same ownership rules as
`POST /api/jobs/:id/search`. Returns `{ ok, assetId, durationSeconds,
transcriptStatus, segmentCount, segments[] }` for the Transcript panel.
Another user's job is a 404.
