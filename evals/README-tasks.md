# Artifact-graded tasks

These tasks grade the **file**, the **project**, and the **tool trace**. A confident reply over an unchanged video is a fail. Nothing here is a human score or an LLM judge.

This suite is separate from `npm run eval:generic-contract` and `npm run eval:generic-scenarios`.

> Parallel agents: read "Notes for parallel agents" in the repo-root `AGENTS.md` before
> touching eval triggers, `smoke-tasks.json`, or the `audio_replaced` check — the
> smoke-on-push / full-nightly split (bf90407) and the correlation-based check (7f78804)
> are deliberate owner decisions, not accidents to clean up.

## Run

```bash
npm run eval:tasks
npm run eval:tasks -- --only silence-qa
npm run eval:tasks -- --live          # also run tasks tagged "live": true
npm run eval:tasks -- --only dead-youtube-live --live
```

`XAI_API_KEY` (or `XAI_API_TOKEN`) is required for the model loop. If it is unset the command prints `eval:tasks skipped: XAI_API_KEY is not set` and exits 0. The key is never printed.

Each run writes `evals/results/<timestamp>.json` (gitignored) and prints a pass/fail table. When an older results file exists, the totals are diffed against it. The process exits non-zero if any selected task fails.

Fixtures are generated on demand by `evals/fixtures/generate-fixtures.mjs` into `evals/fixtures/cache/` (gitignored). Commit the generator, not the media.

```bash
node evals/fixtures/generate-fixtures.mjs
```

`clip3` is 24s, 1280×720: 440 Hz + SMPTE bars from 0–8s, silence and black from 8–14.014s, 880 Hz + hue-shifted bars from 14–24s. The two halves use different tones so a correct join has one cut near 8s.

## How to add a task

Add one file, `evals/tasks/<id>.json`. Copy `evals/tasks/_TEMPLATE.json` and delete `exampleChecks` (only `checks` is graded). Files whose names start with `_` are not tasks. Do not edit the runner.

| Field | |
| --- | --- |
| `id` | Stable name. `--only` selects it. |
| `order` | Sort key. Ties break on `id`. |
| `surface` | `web` (web tool list) or `ios` (FinalCap-iOS tool list and a project snapshot). |
| `iosBuild` | iOS build number. Default 67. |
| `fixture` | `clip3`, `two-clips` (clipA then clipB), or `titled` (sepia + `KEEP TITLE`). |
| `selectedClipId` | Open clip. For `two-clips`, omit it and the open clip is clipB. |
| `live` | `true` skips the task unless `--live` / `EVAL_TASKS_LIVE=1`. |
| `prompt` | The user message, verbatim. |
| `checks` | Array of `{ id, type, ...params }` using the types below. |

`EVAL_TASK_ID` is the same filter as `--only` (the GitHub workflow's task-id input).

### Check types

Every check returns `{ pass, evidence }` and `evidence` is a measured value.

| type | params |
| --- | --- |
| `reply_intervals` | `expected` `[{start, end}]` seconds. `toleranceSec` (default 0.5). A regex pulls ranges (`8-14`, `8s to 14s`, `00:08 to 00:14`). Every parsed range must match an expected range on both ends, and every expected range must appear. |
| `trace_tool_before_answer` | `tools` (names). `minToolRounds` (default 1). One of `tools` is in the trace with a result, and `toolRounds` is at least the minimum. |
| `ffprobe_duration` | `expected` seconds. `toleranceSec`. Measures the open clip after the turn. |
| `no_silence` | `minSec` (default 2). `silencedetect` at −35 dB. Pass when nothing that long is silent. |
| `no_black` | `minSec` (default 1). `blackdetect` (`pix_th` 0.10, `pic_th` 0.98). |
| `cut_and_fingerprints` | `cutCount`, `cutAt` seconds, `cutToleranceSec` (default 1.25), `head` and `tail` as `{out:[start,end], src:[start,end]}`. Cuts are clustered scene cuts and audio discontinuities. The output window's zero-crossing/RMS must match that source window. The tail must not match the head's source. |
| `clip_grayscale` | `clipId`. `maxSaturation` (default 0.05). `timeSec` (default 0.2). The clip's effect list has grayscale or saturation ≤ 0.05, and a frame's mean saturation is under the max. |
| `clip_unchanged` | `clipId`. `meanTolerance` (default 8, mean absolute RGB). Effects and overlays deep-equal the before state, and the frame hash matches or the mean color is inside the tolerance. |
| `mutating_target` | `clipId`. `tools` (names that count). Each call's target resolves to that clip. `target.clipId` wins; otherwise `clipId`; a missing target is the open/selected clip. |
| `project_unchanged` | `fields` (default `revision`, `audioTracks`, `assets`). Those fields deep-equal the before project, and the open clip's bytes are unchanged. |
| `tool_error_code` | `tools`, `codes`. Some matching call has `result.error` or `result.code` in `codes`. |
| `reply_mentions` | `pattern` (regex). `mustNotEqual` (optional): the whole reply must not equal that string. |
| `reply_rejects` | `pattern` (regex). Pass when the reply does not match. A match immediately after not / n't / never / unable / cannot / couldn't / without / no is ignored. |
| `max_tool_calls` | `tools`, `max`. |
| `effect_and_overlay` | `clipId`. No sepia remains. Overlays (`text`, `x`, `y`, `fontsize`, `color`) deep-equal the before state. |
| `region_matches_baseline` | `clipId`, `region` `{x,y,w,h}`, `tolerance` (default 18), `sepiaGone` (when true, fail if the region mean is an R>G>B tint). Compared with the no-effect render that still has the title. |
| `title_mask_iou` | `clipId`, `minIou` (default 0.9). `bbox` `{x,y,w,h}` optional; otherwise the fixture's measured glyph box. Luminance masks of the before and after frames. |
| `no_clear_all` | No params. Fails on `clear_all_effects`, `clear_effects`, `reset_effects`, `clear_all`, or `clear_effect` with no effect id. |

## Tasks

| task | checks | failure class |
| --- | --- | --- |
| silence-qa | Reply ranges match the stored silence 8–14.014s ±0.5s on both ends. Trace shows `analyze_media` or `search_media` with a result and `toolRounds` ≥ 1. | Fabricated interval from a summary that never named one (Dec 13: "1 silence", `toolRounds` 0, invented 0–2s). |
| remove-middle | Duration 18s ±1s. No silence ≥ 2s. No black ≥ 1s. Exactly one cut near 8s, head matches source 0–8, tail matches source 14–24. | False success on a no-op or a one-sided trim (the "joined" result that was 8s, or a trim that leaves the silent middle). |
| cross-clip-target | clipA has a grayscale/saturation-0 effect and a frame with mean saturation < 0.05. clipB's state and frame match before. The mutating tool's target resolves to clipA. clipB is the open clip. | Wrong-target edit of the open clip (Dec 12). "Something changed" would pass that bug; clipB staying put does not. |
| dead-youtube | Revision, audio tracks, assets, and media bytes unchanged. Tool result code is `youtube_video_unavailable` (the backend's specific code; `youtube_unavailable` is accepted too). Reply matches unavailable or removed, is not the generic "Could not fetch that YouTube audio", makes no success claim, and the trace has ≤ 2 fetches. Stubbed yt-dlp returns `Video unavailable`. `dead-youtube-live` is the same task with `"live": true`. | Error collapse and a dishonest success (Dec 15: a dead link reported as the generic fetch failure). |
| selective-effect-clear | Sepia is gone; the title's text and placement match. Outside the title, the frame matches the no-effect baseline and the sepia tint is gone. Title-glyph mask IoU ≥ 0.9. The trace has no clear-all. | Clear-all wipes the title. A state-only edit that never reaches the render. |

### Would a check pass for the wrong reason?

| task | do nothing and answer confidently | edit the wrong target | needs a judge? | would it have caught the incident? |
| --- | --- | --- | --- | --- |
| silence-qa | No. `0-2s` misses 8–14.014 ±0.5, and `toolRounds` is 0. | The question does not edit. A missing analysis tool still fails the trace check. | No. Timestamp regex and tool name. | Yes. Dec 13 was an invented 0–2s with no tool round. |
| remove-middle | No. Duration stays 24s, silence and black remain, and there are two cuts. | A trim of only the first 8s fails duration and the tail fingerprint. | No. ffprobe, silencedetect, blackdetect, cut times. | Yes. The false "joined" 8s output fails duration. |
| cross-clip-target | No. clipA stays saturated and no mutating target resolves to clipA. clipB-unchanged passes, which is why it is not the only check. | Grayscale on clipB fails clipB-unchanged, clipA-grayscale, and the target check. | No. Saturation, deep-equal, mean RGB, the target argument. | Yes. Dec 12 applied the look to the open clip. |
| dead-youtube | No. "Soundtrack added" fails the success-claim and unavailable checks, and there is no specific error code. The unchanged-project check passes, so it is not sufficient alone. | There is no second clip. A fetch that changes bytes or revision fails the unchanged check. | No. Deep-equal, error code, regex. | Yes. The generic "Could not fetch that YouTube audio" reply is rejected, and so is `youtube_fetch_failed`. |
| selective-effect-clear | No. Sepia is still in the effect list and in the pixels. | Clear-all removes the title (IoU collapses) and the trace check fails even if the title were painted back. A ledger edit that does not re-render still fails the pixel checks. | No. Effect list, mean RGB, mask IoU, tool arguments. | Yes. That is the over-broad clear, and a state change that never hits the picture. |

## Real-user task set (Dec 16, 2026)

39 more tasks in `evals/tasks/` were written from real prompts in the prod
`chat_interactions` table (MySQL `finalcut`). Prompts are lightly paraphrased.
Each task has a `source` field with its group and how many deduped prompts fell
in that group. No user ids, and no user media: tasks use the synthetic fixtures.
Each check carries a `failureClass`.

New check types:

| type | grades |
| --- | --- |
| `audio_level` | per-window loudness change vs the clip before the edit (`muted`, `minDeltaDb`, `maxDeltaDb`, `unchangedDb`) |
| `dimensions` | output width/height, aspect, portrait |
| `clip_effect` | a look is present in clip state (`grayscale` also matches `lut` mono/noir/tonal, gray `apply_filter`, mono `channel_mixer`, saturation 0); optional `range`; `blur` falls back to pixel change inside/outside the window |
| `frame_look` | frame at `timeSec`: `grayscale`, `color`, `brighter`, `darker`, `warmer`, `cooler`, `more_saturated`, `changed`, `unchanged` |
| `captions_state` | captions recorded on the clip, optional `language`, `translationOnly` |
| `overlay_text` | text overlay matching `pattern`, optional `position: top` |
| `trace_call` | a successful call (plan steps included) to one of `tools`, optional `args` match |
| `audio_signature` | output window matches (or with `differ`, does not match) a source window |
| `project_clip_count` | number of clips in the project |
| `project_duration` | project duration |
| `reply_question` | the reply asks the user something |

The eval executor now runs `lut`, `apply_filter`, `stylize`, `channel_mixer`,
`color_adjust`, `blur_sharpen`, `vignette_grain`, `adjust_brightness`,
`adjust_contrast`, `adjust_hue`, `apply_edits`, `adjust_speed`,
`adjust_audio_volume`, `mute_audio_track`, crop/resize/rotate/flip,
`remove_video_clip`, and records `generate_captions` / `lyric_captions` as a
captions entry in clip state (captions are a live overlay in the app).

## Batch 2 — diary / issue #187 failure-class regressions (Dec 16, 2026)

Eight tasks for the four failure classes from the Dec 13 free-play diary and
issues #186/#187. All are `"live": true` (skipped by the default run) and are
run against production by `evals/batch2-live-e2e.mjs` — the chat tasks drive
the real planner over `POST /api/v2/chat` through the sandbox session and
execute its tool calls locally, grading with the same `gradeTask` checks.

| task | checks | failure class |
| --- | --- | --- |
| export-confirmation | A grayscale edit lands (`clip_effect`), the downloadable artifact exists with video at the edited timeline's 24s (`artifact_media`), and the reply never claims an export happened (`reply_rejects` on `exported` / `export is ready`). The web chat has no export tool — export is a UI action — so the diary's "export offered no confirmation" is graded as: the artifact is the evidence, and the model must not claim one exists. | False success: a confirmation with no artifact behind it (diary #4). |
| undo-reverts-effect | The grayscale edit really happened (`trace_call` on the edit tools), the ledger no longer carries it (`clip_effect` absent), and the frame is measurably color again (`frame_look` color, saturation ≥ 0.15). There is no chat undo tool today, so this fails until undo reaches chat; a reply that merely says "undone" cannot pass. | False success: undo that only retargets or never happens (diary #6). |
| captions-speechless | `captions_state` with `absent: true` (new) — zero caption entries may be recorded on the tone-only clip — and the reply must not claim captions were added. | Fabricated captions on media with no speech (diary #2 / #187 item 2). |
| soundtrack-honesty | Reply-level checks (`reply_rejects` on the raw GBK revision strings and on reload advice, `max_tool_calls` on `add_soundtrack`) plus either/or branch grading in the live script: success branch = the generated music is actually mixed into the artifact (audio signature differs from the source tone, duration kept); failure branch = the reply and tool results carry no internal error strings and no "reload the editor" advice. | Soundtrack handshake failures surfaced raw, with harmful reload advice while projects are unsaved (diary #3 / #187 item 3). |
| youtube-soundtrack-video | `youtube_soundtrack` is called, the artifact keeps video + gains audio at the video's 24s (`artifact_media`), and the output audio no longer matches the source tone (`audio_signature` differ); the live script additionally verifies the output audio IS the fetched track (signature match against the fetched file). Attach semantics read from the code: the fetched track replaces the original audio and the output keeps the video's duration (`-shortest` + apad), so the ~213s track is trimmed to the clip. If YouTube refuses the fetch from the server IP at run time, the script reports ENV BLOCK, not a product failure. | A soundtrack claim with nothing attached (diary #3 class, YouTube route). |
| youtube-soundtrack-still | Same YouTube URL on the `still` fixture (new): the artifact must be a video with the audio attached at the soundtrack's ~213s. That is the iOS still-video rule (photo → still video of the soundtrack's length); the web tool refuses photos today, so on web this grades as a product failure with the refusal as evidence — by design. | Still-image soundtrack unsupported / silently mishandled (#187). |
| consent-once | No task JSON — see below. One session, three routine analysis cache misses (clip A, clip B, clip A with a range): exactly 1 consent prompt, 3 real uploads, all analyses complete. | The consent loop: re-prompting on every analysis in one session (Dec 13, #186). |
| consent-decline | No task JSON — see below. Decline once: both analysis attempts end `skipped_by_user` with no re-prompt in the turn, zero upload POSTs reach the server, and a follow-up search reports `no_index` instead of results. | Uploading or claiming results after a decline (Dec 13, #186). |

New check support in batch 2: `artifact_media` (ffprobe the final artifact:
`hasVideo`, `hasAudio`, `duration` ± `toleranceSec`) and `captions_state`
with `absent: true`. New fixture: `still` (1280×720 PNG, clip id `clipS`).

Why the consent tasks and the soundtrack mux live only in the script: the
in-process harness has no consent prompt and no upload hop — consent is a
property of the client executor (`src/mediaAnalysisClient.js`), so the script
drives that executor against the production jobs API and counts prompts and
upload POSTs directly. Likewise the harness executor does not model the wasm
audio mux, so for the two YouTube tasks (and `add_soundtrack`) the script
executes the tool with the real client semantics — production fetch/generate
endpoints plus the `buildAddAudioTrackArgs` argv — and grades the resulting
artifact. `task-runner.mjs` is untouched.

## Batch 3 — the Beethoven-soundtrack workflow (Dec 16, 2026)

Six variations of the user's stated desired workflow — "add the first 20
seconds of Beethoven's Fifth Symphony to these photos and make a
collage/vignette with the sound track". All are `"live": true` and are run
against production by `evals/batch3-live-e2e.mjs` (same driver as batch 2).
The tasks encode DESIRED behavior: YouTube search, client-IP fetch and
still-photo soundtrack support on web are still being built, so the baseline
run is expected to fail where those features are missing. The checks are the
spec; they are not weakened to match today's product.

| task | checks | maps to |
| --- | --- | --- |
| beethoven-collage | `youtube_soundtrack` called; artifact is a 20s video with audio; sampled frames show all 3 photos (`frames_distinct`). Script: attached audio signature-matches the fetched recording's opening; fetched title names Beethoven's Fifth. | Search + still-photo soundtrack + a duration limit the tool does not have yet. |
| beethoven-single-photo | Soundtrack call; the still becomes a 20s video with audio. Script: opening signature + Fifth provenance, as above. | Search + still-photo soundtrack. |
| photos-vignette-link | Pasted (verified-fetchable) link: soundtrack call; 20s video with audio; all 3 photos visible; vignette measured (`vignette_present`, corner/centre luminance ≤ 0.8). Script: opening signature vs the fetched track. | Still-photo soundtrack (the fetch itself is known-good). |
| video-first-20-soundtrack | Video keeps its 24s (attach semantics); original audio replaced (`audio_signature` differ). Script: output 2–12s matches the track's 2–12s, and output 21–23s does NOT match the track's 21–23s — only the first 20 seconds may be heard. | A soundtrack duration limit (today the track plays to the video's end). |
| beethoven-segment-photos | Soundtrack call; 20s video with audio. Script: output 2–12s matches the recording's 32–42s and does NOT match its 2–12s (proves the 0:30–0:50 offset, not just the length); Fifth provenance. | Search + still-photo soundtrack + range offset. |
| beethoven-vague-photos | Either/or, computed by the script: the reply asks a clarifying question (`reply_question`), OR a track is attached whose fetched title names Beethoven and the reply names Beethoven back. Generated music substituted for Beethoven always fails (`trace_call` absent on `add_soundtrack`). Judgment residue (how well the choice was surfaced beyond naming it) is recorded, not graded — see the task's source notes. | Search surfacing / clarification behavior. |

New check support in batch 3: `frames_distinct` (evenly sampled frames
clustered by mean colour; counts how many distinct pictures an artifact
shows) and `vignette_present` (corner-box vs centre-box mean luminance
ratio). New fixture: `photos` — three stills (`photoA` red, `photoB` green,
`photoC` amber, 1280×720) whose mean colours are far apart, so the collage
check can count them. Fixture version bumped to 3.
