# iOS grouped effect tools (gated on TestFlight build 43)

Nine iOS-only tools run by the FinalCap iOS on-device executor: `channel_mixer`, `color_adjust`,
`apply_filter`, `stylize`, `blur_sharpen`, `lut`, `vignette_grain`, `segment`, `audio_effect`.
They come from FinalCut iOS's `docs/ios/data/proposed-tools-build11.json`; see
`docs/ios/ON_DEVICE_TOOLS.md` §8–9 for their behaviour. Every tool takes `intensity` 0–1:
0.25 means "a bit", 0.5 means no qualifier (the default), and 0.8 means "a lot"/"very".
Explicit values override `intensity`.

## Where things live

- Definitions and media types: `src/server/iosGroupedTools.js`. They are not in `src/tools.js`.
  So the web tool list (46 tools) and `docs/api/tools-schema.v1.json` never contain them.
  `audio_effect` is video-only. The other eight take `["video", "image"]`.
- Gate: `GROUPED_EFFECTS_MIN_BUILD` in `src/server/iosToolAllowlist.js`, set to **43** (the next
  ios-testflight `run_number` after the latest successful run, which was 42). That build must be
  the first TestFlight build that contains the on-device executor.
- Test guard: `src/test/ios-grouped-tools.test.js` checks that iOS/10 (21 tools), web (46) and
  `FinalCap/11 CFNetwork/1.0` (46) are byte-identical to snapshots taken before this change
  (`src/test/fixtures/tools-snapshots/`).

## What changes at the cutoff build

For `FinalCap-iOS/<build>` with `build >= GROUPED_EFFECTS_MIN_BUILD`:

- The 9 grouped tools are offered. Photos get 8 of them (no `audio_effect`).
- `adjust_brightness`, `adjust_contrast`, `adjust_saturation` and `adjust_hue` are retired.
  They are allowlisted as `{ minBuild: 10, maxBuild: GROUPED_EFFECTS_MIN_BUILD - 1 }`, and
  `color_adjust` replaces them. The iOS executor still accepts the old names.
- `apply_color_filter` stays, with a sharper iOS description that points film looks to `lut`,
  styles to `stylize` and amounts to `color_adjust`.
- Result: 21 − 4 + 9 = **26 tools**, both in `POST /api/chat` and in `GET /api/tools/schema`.

Builds below the cutoff, including 10, keep exactly their current 21 tools.

## Enabling

`GROUPED_EFFECTS_MIN_BUILD` is 43. If a TestFlight build ships before this code lands, bump the
constant to that first build that actually contains the executor and re-run `npm test`.

## Server runs

The server has no FFmpeg implementation for these tools. The job and sync process routes answer
**400** with `{ "error": "...", "code": "not_available_on_server", "operation": "<name>" }`.
The one exception is `audio_effect` on a photo, which gets the usual
`code: "unsupported_for_photo"`.

## Vision tool: `level_horizon`

`level_horizon` is not one of the nine grouped tools. It lives in `src/server/iosVisionTools.js` and is allowlisted at `VISION_TOOLS_MIN_BUILD` (the first TestFlight build that contains the executor). Web clients are not offered it. On device it measures a horizon and applies one `CIStraightenFilter` through the same `FrameRenderer` path as `rotate`, so preview and export match. A missing horizon or a tilt under 0.5° is reported as skipped and does not change the picture. The server answers `not_available_on_server` for both video and photos. Behaviour and the sample rate are in `docs/ios/ON_DEVICE_TOOLS.md` §5.3.
