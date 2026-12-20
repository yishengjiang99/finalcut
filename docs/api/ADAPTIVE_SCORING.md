# Adaptive scoring: video-to-music and music-to-video (Phase C)

Versioned contracts for GBK adaptive scoring against the shared
**MediaIndex** vocabulary (`shots`, `silences`, `loudness`, `ev_...`
evidence IDs). This repo owns the schema, the compact brief builders, the
deterministic mock scorer, and the tests. Live GBK composition stays on
the GBK side; GBK Social can implement the server against this document
without any change landing here first.

Code: `src/server/adaptiveScoring.js` (contracts, builders, validators),
`src/server/adaptiveScoringMock.js` (seeded mock). Tests:
`src/test/adaptive-scoring.test.js`. Schema version **1**.

Times are **source seconds**. Evidence IDs are the same `ev_` + sha256
slice MediaIndex mints. Beats are not a MediaIndex v2 signal; the scoring
contract extends the same ID scheme (`kind` `beat` / `energy`) so a cue
can cite a beat the way a cut cites a shot.

## Model-context hygiene

Only the compact **AdaptiveScoreBrief** (or a cue plan / score result)
may enter model context. Builders never copy:

- transcript text, speaker names, animal names, or classifier labels
- the raw `shots` / `silences` / `transcript` arrays
- asset bytes

Speech intervals become **ducking windows** that cite the transcript
evidence IDs and carry `reason: "speech"` — no words. Validators reject a
payload that still contains a `"transcript"` array or a raw index dump
(`briefLeaksIndex`). Feature-status keys such as `featureStatuses.transcript`
are allowed; a transcript *array* is not.

## Video → music

### AdaptiveScoreBrief

`buildAdaptiveScoreBrief(mediaIndex)` returns `{ ok, brief }` or
`{ ok: false, errors }`. The brief is bounded:

| Field | Bound | Source |
| --- | --- | --- |
| `energyCurve` | 32 points | shot starts, silence edges, 0, duration; energy 0..1 from silence / black / speech / integrated LUFS |
| `shotCues` | 40 | each shot `start`, citing the shot `ev_` id |
| `silencePockets` | 20 | MediaIndex silences |
| `duckingWindows` | 20 | transcript intervals, **IDs only** |
| `citedEvidenceIds` | 64 | union of the IDs above, plus the loudness evidence ID |
| `loudnessTargets` | object or `null` | measured LUFS / true peak / LRA; `null` when loudness was not measured (never estimated) |

A partial or failed MediaIndex still produces a brief: missing signals
stay empty, `indexStatus` is copied, and loudness is `null` when it was
not measured. An index with no duration is rejected (`duration_unknown`).

```jsonc
{
  "schemaVersion": 1,
  "assetId": "asset_abc",
  "fingerprint": "<sha256 hex>",
  "durationSeconds": 12,
  "hasAudio": true,
  "indexStatus": "complete",
  "truncated": false,
  "featureStatuses": { "scenes": "complete", "silence": "complete", "loudness": "complete", "transcript": "complete", "black": "complete" },
  "energyCurve": [{ "t": 0, "energy": 0.74, "evidenceIds": ["ev_…"] }],
  "loudnessTargets": {
    "integratedLufs": -16.2,
    "truePeakDbtp": -1.1,
    "loudnessRangeLu": 4.2,
    "targetLufs": -16.2,
    "evidenceIds": ["ev_…"]
  },
  "shotCues": [{ "time": 0, "kind": "start", "shotIndex": 0, "evidenceIds": ["ev_…"] }],
  "silencePockets": [{ "start": 6, "end": 7.5, "evidenceIds": ["ev_…"] }],
  "duckingWindows": [{ "start": 1, "end": 3, "reason": "speech", "evidenceIds": ["ev_…"] }],
  "citedEvidenceIds": ["ev_…"]
}
```

### VideoToMusicScoreRequest

```jsonc
{
  "schemaVersion": 1,
  "direction": "video_to_music",
  "brief": { /* AdaptiveScoreBrief */ },
  "style": "ambient",          // optional: pop | ambient | jazz | classical | baroque
  "mood": "quiet",             // optional, ≤ 120 chars
  "tempoHint": 96,             // optional, 40..200
  "seed": "eval-1",            // optional; mock uses brief.fingerprint when omitted
  "durationSeconds": 12        // optional; mock clamps to the soundtrack 5..300 s window
}
```

`buildVideoToMusicRequest(index, extras)` briefs the index and validates
the request.

### Score result (mock and future GBK)

```jsonc
{
  "schemaVersion": 1,
  "direction": "video_to_music",
  "assetId": "asset_abc",
  "durationSeconds": 12,
  "tempoBpm": 96,
  "style": "ambient",
  "mood": "quiet",
  "loudnessTargetLufs": -16.2,
  "sections": [{ "start": 0, "end": 5, "energy": 0.7, "role": "intro", "evidenceIds": ["ev_…"] }],
  "hitPoints": [{ "time": 5, "kind": "shot_change", "evidenceIds": ["ev_…"] }],
  "ducking": [{ "start": 1, "end": 3, "gainDb": -8, "evidenceIds": ["ev_…"] }],
  "citedEvidenceIds": ["ev_…"]
}
```

Section `role` is one of `intro`, `body`, `build`, `drop`, `outro`.
Every cited ID on the result is an ID that was already on the brief.

## Music → video

### MusicToVideoAlignRequest

```jsonc
{
  "schemaVersion": 1,
  "direction": "music_to_video",
  "videoIndex": { /* MediaIndex */ },     // or "videoBrief": AdaptiveScoreBrief
  "music": {
    "assetId": "asset_track",
    "fingerprint": "<sha256 hex>",       // required to mint beat IDs when beats omit them
    "durationSeconds": 12,
    "beats": [{ "time": 0, "strength": 1 }, { "id": "ev_…", "time": 0.5 }],
    "energySections": [{ "start": 0, "end": 4, "energy": 0.3, "label": "intro" }]
  },
  "snapToleranceSeconds": 0.12,          // optional, 0..1; default 0.12
  "seed": "eval-1"
}
```

Beats may be `{ time }` or a bare number; missing IDs are minted from
`music.fingerprint`. Energy section `label` is one of `intro`, `verse`,
`build`, `drop`, `breakdown`, `outro`, `body`.

### AdaptiveCutCuePlan

`buildMusicToVideoCues(request)` maps shot boundaries (and energy-section
starts) onto the beat grid:

1. For each shot boundary, find the nearest beat.
2. If `|shotTime − beatTime| ≤ snapToleranceSeconds`, the cue lands on
   the beat (`snappedTo: "beat"`) and cites **both** the shot ID and the
   beat ID.
3. Otherwise the cue stays on the shot time (`snappedTo: "none"`) and is
   listed in `unsnappedShotCues`.
4. Energy-section starts snap the same way. Two cues that land on the
   same millisecond merge their evidence IDs.

Default tolerance is **120 ms**. The plan is deterministic: the same
request always yields the same cue times and IDs.

```jsonc
{
  "schemaVersion": 1,
  "direction": "music_to_video",
  "videoAssetId": "asset_abc",
  "musicAssetId": "asset_track",
  "durationSeconds": 12,
  "snapToleranceSeconds": 0.12,
  "cues": [{
    "time": 5.0,
    "sourceTime": 5.02,
    "kind": "shot_change",
    "snappedTo": "beat",
    "snapDeltaSeconds": 0.02,
    "beatId": "ev_…",
    "evidenceIds": ["ev_shot", "ev_beat"]
  }],
  "unsnappedShotCues": [],
  "citedEvidenceIds": ["ev_…"],
  "status": "complete"
}
```

Cue `kind` is `start`, `shot_change`, `beat`, `section`, or `end`.
`status` is `partial` when the video index is partial/failed or the beat
grid is empty.

## Validators

Every validator returns `{ ok: boolean, errors: [{ code, message, path? }] }`.
`ok` is true only when `errors` is empty.

| Function | Input |
| --- | --- |
| `validateAdaptiveScoreBrief` | AdaptiveScoreBrief |
| `validateVideoToMusicScoreRequest` | VideoToMusicScoreRequest |
| `validateVideoToMusicScoreResult` | score result |
| `validateMusicToVideoAlignRequest` | MusicToVideoAlignRequest |
| `validateAdaptiveCutCuePlan` | AdaptiveCutCuePlan |

Error `code` values: `invalid_schema`, `invalid_index`, `duration_unknown`,
`bound_exceeded`, `missing_evidence_id`, `interval_out_of_range`,
`context_leak`.

## Deterministic mock scorer

`mockScoreVideoToMusic(request)` and `mockAlignMusicToVideo(request)`
implement both directions without calling GBK. Same seed + same request
always produces the same output. Provenance is
`finalcap-adaptive-scoring-mock` / mock version `1.0.0`.

The mock video-to-music path:

- picks tempo from `tempoHint`, else from median shot length (one bar per
  typical shot), else from mean energy
- picks style from the request, else from mean energy (quiet → `ambient`)
- lays sections on shot cues, hit points on shot changes, ducking at
  −8 dB on speech windows
- copies `citedEvidenceIds` from the brief

The mock music-to-video path is `buildMusicToVideoCues` plus mock
provenance. `mockBeatGrid({ fingerprint, durationSeconds, tempoBpm })`
builds an even grid with minted beat IDs for tests and evals.

GBK Social implementing the live server should accept the same request
shapes and return the same result shapes. The mock is the executable
fixture until that server exists.

## What this phase does not do

- No live GBK call, no change to `add_soundtrack`, no GBK-repo change.
- No new chat tools, jobs routes, feature flags, or kill switches.
- No ffmpeg in the scoring modules or in `adaptive-scoring.test.js`.
