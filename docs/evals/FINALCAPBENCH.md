# FinalCapBench — release-quality gates

FinalCapBench is the Phase I release gate from [issue #186](https://github.com/yishengjiang99/finalcut/issues/186).
`npm run test:bench` must stay green before a phase is treated as shipped.

Run it with:

```bash
npm run test:bench
```

The bench is pure and mocked. Unit tests never shell out to `ffmpeg` through
`child_process` (`execSync` / `spawnSync`). CI already runs the full `npm test`
suite on pull requests.

## Where the suites live

| Path | Role |
| --- | --- |
| `src/test/finalcap-bench.test.js` | Vitest entry. Phases A–C, F, and the Dec 12 false-success gates. Imports the D/E/G/H suites. |
| `src/test/helpers/finalcapBench.js` | Output-changed helpers and the duration-faithful mock engine. |
| `evals/finalcapbench/` | Phase D, E, G, and H release suites. |
| `docs/evals/FINALCAPBENCH.md` | This document. |

`package.json` keeps `test:bench` pointed at `src/test/finalcap-bench.test.js`.
That file side-effect-imports `evals/finalcapbench/register.js`, so one command
enforces every phase.

## Output-changed rule

Every editing tool must prove the output actually changed, or return an
honest failure. A bare `"Done"` claim is never a passing result.

Output-changed means at least one of:

- **dimensions** — frame width or height
- **duration** — measured length of the clip
- **pixel / effect state** — rendered bytes or the effect stack
- **clip target** — the named clip that was edited, not whichever clip happened to be open

On a no-op or mismatch the tool must fail honestly (`Failed…` and/or
`Nothing was changed`) and leave the clip untouched.

## Suites and gates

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

### Phase D — Intelligent reframing & keyframes

Module: `src/server/reframeKeyframes.js`. Suite: `evals/finalcapbench/phase-d.js`.

- 16:9 → 9:16 portrait reframe compiles a ffmpeg 4.4.2-compatible **fixed-window** crop (`crop=W:H` with constant `w`/`h`; only `x`/`y` may follow `t`)
- 9:16 platform safe areas keep the tracked subject inside the reserved insets
- a brief occlusion holds the last stable crop, then drifts toward the fallback
- multi-subject hysteresis keeps the primary subject from thrashing
- a manual keyframe override takes precedence and blends with the auto path
- missing, empty, or low-confidence tracking degrades to `mode: "static_fallback"` and still emits a valid crop filter

### Phase E — Transcript-first editing

Module: `src/server/transcriptEdit.js` (planner) and `delete_transcript_segments` (tool).
Suite: `evals/finalcapbench/phase-e.js`.

- citing transcript segments compiles exact deletion intervals and the complementary remaining keep intervals
- `target.project: true` is rejected cleanly (`Failed…` / `Nothing was changed`) and no clip is mutated
- a non-open `target.clipId` edits that clip only; the open clip stays unchanged
- multi-segment deletions keep audio and video on the same `remove_range` windows so A/V stay in sync, and the joined duration matches the plan

### Phase F — Creative branching

- a saved branch survives a fresh store instance (restart)
- re-analysis of the same fingerprint still lists the branch
- fingerprint mismatch on a different clip is rejected and the clip is left unchanged
- diff reports changed / same / added steps; switch replay executes the stored plan and changes output

### Phase G — Non-destructive multi-layer RenderGraph

Modules: `src/server/renderGraph.js`, `src/server/renderGraphCompiler.js`.
Suite: `evals/finalcapbench/phase-g.js`.

- a video + image overlay + title + captions + audio-track graph validates cleanly
- compile is deterministic: layers composite in unified `z` order, and `audioTrack.end` becomes `volume=0:enable='gte(t,end)'`
- malformed caption colors fail `COLOR_RE` in both the validator and the compiler
- validator and compiler both reject `inputId` values that name a missing source or another layer

### Phase H — Reusable editing skills & WebMCP manifest/dispatcher

Modules: `src/server/editingSkills.js`, `src/server/editingSkillsRouter.js`.
Suite: `evals/finalcapbench/phase-h.js`.

- the eight built-in A–G skills list, validate, and execute deterministically
- custom caller inputs (observations, phrases, graphs, manual keyframes) run on the same contracts
- `getWebMcpManifest()` exposes well-formed tool descriptors (`name`, `description`, `inputSchema`, `annotations`)
- unknown or invalid skill/tool dispatches return structured `{ ok: false, code }` errors and do not throw

### Phase I — FinalCapBench itself

- the output-changed invariant is stated and a bare `"Done"` claim fails the gate
- Dec 12 E2E false-success class: cross-clip targeting, whole-project scope, selective `clear_effect` re-render, brightness clamp, honest `remove_range` / `concat_videos` duration mismatch, honest `rotate` / `crop` when frame size does not change

## Adding a per-phase fixture

1. Put new phase suites under `evals/finalcapbench/` and register them from `evals/finalcapbench/register.js`. Keep Vitest entry wiring in `src/test/`.
2. Build inputs with the same constructors production uses (`planReframeKeyframes`, `compileTranscriptEditPlan`, `createRenderGraph`, `invokeEditingSkill`, …). Do not invent a parallel schema.
3. Drive the real tool or contract. Mock only the ffmpeg / network seams. Never spawn `ffmpeg` from a bench test.
4. Snapshot output **before** and **after** when a tool mutates a clip. A success path must change duration, dimensions, bytes, effect state, or clip target. A no-op path must return an honest failure and keep the snapshot.
5. If the phase talks to the model, assert context hygiene: summaries and briefs must not contain transcript text or a raw index dump.
6. Run `npm run test:bench`.

A new phase is gated when its fixture can fail the bench: if the tool starts
claiming success without changing output, or a contract regresses, `npm run test:bench` goes red.
