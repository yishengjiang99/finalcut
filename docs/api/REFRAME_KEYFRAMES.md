# Keyframes, tracking, and intelligent reframing (Phase D)

Server-side subject tracking for social crops. The planner in
`src/server/reframeKeyframes.js` turns MediaIndex v2 visual observations
(face / person / animal boxes with timestamps, confidence, and `ev_`
evidence IDs) into a bounded crop path. `reframe_video` still accepts the
phone-supplied `keyframes` from PR #192; when tracking options are present
and those observations are supplied, the server plans the path itself.

## Planner

`planReframeKeyframes(input)` is pure and deterministic. It never throws.
Missing, empty, or low-confidence observations return
`mode: "static_fallback"` and a valid center crop.

Inputs:

- `sourceWidth` / `sourceHeight`
- `preset`: `9:16`, `1:1`, `4:5`, `16:9`, or a custom `W:H`
- `observations` or `mediaIndex` (schemaVersion 2 faces / people / animals)
- `selectedSubjectId` or `anchor: { cx, cy }`
- `manualKeyframes`: `{ time, cx, cy, zoom }` — these take precedence and
  blend with the auto path
- `safeArea`: `true` for platform insets, or `{ top, bottom, left, right }`
- `minZoom` / `maxZoom`
- `smoothing`: `{ tau, maxPanFractionPerSec, maxZoomPerSec }`

The path is temporally smoothed, pan velocity and zoom rate are clamped,
the crop stays inside the source frame, and the target aspect is preserved
within even-pixel rounding. Brief occlusions hold the last stable crop,
then drift toward the fallback. Multiple subjects use a deterministic
score (size, confidence, centeredness, kind) with hysteresis so the
primary subject does not ping-pong.

## FFmpeg

`compileKeyframeCropFilter(plan)` emits a fixed `crop` window — ffmpeg
4.4.2 evaluates `crop` `w`/`h` once at `config_input`, so those cannot
follow `t`. `x`/`y` stay piecewise-linear (`if` / `lt` / `min` / `max`).
The locked window is the largest crop in the plan so a zoomed-in keyframe
cannot clip a subject. The filter then scales to the output size.
Existing `reframe_video` callers that pass only `preset` or phone
`keyframes` keep the original filter strings.

`buildReframeFilter` accepts the new options: `selectedSubjectId`,
`manualKeyframes`, `safeArea`, `maxZoom`, `smoothing`, plus
`observations` / `mediaIndex`.
