# FinalCapBench — release-quality gates

FinalCapBench is the Phase I release gate from [issue #186](https://github.com/yishengjiang99/finalcut/issues/186).
It lives in Vitest (`src/test/finalcap-bench.test.js`) with reusable helpers in
`src/test/helpers/finalcapBench.js`. It does **not** live under `evals/`: the
live agentic eval harness stays untouched.

Run it with:

```bash
npm run test:bench
```

CI already runs the full `npm test` suite on pull requests, so these gates
run with every PR. The bench is pure and mocked: unit tests never shell out
to `ffmpeg` through `child_process`.

## Output-changed rule

Every editing tool must prove the output actually changed, or return an
honest failure. A bare `"Done"` claim is never a passing result.

Output-changed means at least one of:

- **dimensions** — frame width or height
- **duration** — measured length of the clip
- **pixel / effect state** — rendered bytes or the effect stack
- **clip target** — the named clip that was edited, not whichever clip happened to be open

On a no-op or mismatch the tool must fail honestly (`Failed…` and/or
`Nothing was changed`) and leave the clip untouched. Helpers:

| Helper | Role |
| --- | --- |
| `outputChanged(before, after)` | True when duration, dimensions, bytes, effect state, or clip target moved |
| `gateToolResult(...)` | Success requires a real change; no-ops must fail honestly |
| `isBareDoneClaim(message)` | Rejects `"Done"` / `"ok"` / `"success"` with no proof |
| `isHonestFailure(message)` | Accepts `Failed…` and `Nothing was changed` |

`gateToolResult({ expectChanged: true })` fails a success string that left
the snapshot unchanged. `gateToolResult({ expectChanged: false })` fails a
success string on a sabotaged no-op, and also fails an honest error that
still installed a new clip.

## What the bench covers today

Phases merged on `main` when this gate landed:

### Phase A — MediaIndex

- schemaVersion **2** shape and validation
- persistence across a fresh store restart (search still returns the same `ev_…` IDs)
- cross-user isolation (`POST /api/jobs/:id/search` is a 404 for another user)
- transcript provenance: caller-supplied captions are `supplied_captions`; server ASR is `asr`
- `summarizeMediaIndex` model-context hygiene: counts and statuses only, no raw transcript text

### Phase B — Director Mode

- `CreativeBrief` → `Storyboard` → `EditProposal`
- critic rejection of missing evidence IDs, fabricated `ev_…` IDs, and out-of-range intervals
- dry-run preview leaves the clip untouched
- explicit commit executes the compiled `run_edit_plan` and the duration actually changes

### Phase C — Adaptive scoring

- deterministic video-to-music and music-to-video round-trips that cite real `ev_…` IDs
- strict schema rejection of malformed requests

### Phase F — Creative branching

- a saved branch survives a fresh store instance (restart)
- re-analysis of the same fingerprint still lists the branch
- fingerprint mismatch on a different clip is rejected and the clip is left unchanged
- diff reports changed / same / added steps; switch replay executes the stored plan and changes output

### Dec 12 E2E false-success class

- cross-clip targeting edits the named clip, not the active clip
- whole-project scope edits every clip
- selective `clear_effect` re-renders the remaining stack
- `brightness` 50 is clamped to the effect max of 1
- `remove_range` and `concat_videos` fail honestly on duration mismatch
- `rotate` / `crop` fail honestly when output frame dimensions do not change

Phases D, E, and G (`renderGraph*`, `reframe*`, `transcriptEdit*`) are out of
scope for this bench until those contracts land.

## Adding a per-phase fixture

1. Keep the fixture in `src/test/` (or a helper next to `finalcapBench.js`). Do not add files under `evals/`.
2. Build inputs with the same constructors production uses (`buildMediaIndex`, `compileEditProposal`, `createEditBranchStore`, …). Do not invent a parallel schema.
3. Drive the real tool or contract. Mock only the ffmpeg / network seams (`processMedia`, `probeMedia`, injected `run` / `transcribe`, in-process `fetch`).
4. Snapshot output **before** and **after**. Call `gateToolResult`. A success path must change duration, dimensions, bytes, effect state, or clip target. A no-op path must return an honest failure and keep the snapshot.
5. If the phase talks to the model, assert context hygiene: summaries and briefs must not contain transcript text or a raw index dump.
6. Add the case to `src/test/finalcap-bench.test.js` under the matching `describe` block, then run `npm run test:bench`.

A new phase is gated when its fixture can fail the bench: if the tool starts
claiming success without changing output, `npm run test:bench` goes red.
