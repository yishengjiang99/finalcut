# Product Page Optimization test two: "Opening Frames — Say It. Done." — FinalCap

Design and log for the NEXT App Store Connect Product Page Optimization
(PPO) test, prepared 2026-12-31 while test one ("Header & Screenshots
Refresh — Dec 2026", see `testone.md`) is still running. Files for
Treatment B live in `testtwo-treatment-b/` next to this document.

**Status update, 2026-12-31: submitted — Waiting for Review.** The
"wait for the trigger" start plan below was superseded at the owner's
direction ("Make it sooner"): test one was called early on 2026-12-31,
and per the pre-written rule the leader — the Original — is the
baseline (Treatment A was not applied; the Original remains the live
product page). This test was created in App Store Connect the same day
as "Full-Bleed Story — Treatment B", with Treatment B exactly as
designed below (full-bleed first three screenshots; positions 4–7 are
the Original baseline's frames, byte-identical; 50/50 traffic;
English (U.S.)). Because a PPO start requires App Review, it was
submitted in a test-only review submission (no app version included)
and is in "Waiting for Review" state; Apple says review can take up
to 48 hours, and the test begins on approval. The stop / keep rule
below stands as written.

## Test record

| Field | Value |
|---|---|
| Platform | App Store Connect, Product Page Optimization |
| App | FinalCap - AI Video Editor (bundle `com.ragnus.w2`, Apple ID `6815060815`) |
| Test name | Full-Bleed Story — Treatment B (created in App Store Connect 2026-12-31; designed here as "Opening Frames — Say It. Done.") |
| Locale | en-US |
| Traffic | 50% Treatment B / 50% baseline (the Original — test one's leader at the early call) |
| Status | Submitted 2026-12-31; Waiting for Review (test-only submission; test begins on approval) |
| Treatments | Baseline (Original product page, unchanged) vs Treatment B |

## Why bolder: the day-11 numbers

Test one changed a lot at once (a new header asset, a new search-results
asset, headlines on every frame, a reordered set) and still produced no
readable signal: at day 11 (2026-12-29) the Original had 1,373 unique
impressions at 0.37% conversion and Treatment A had 1,362 at 0.30% —
improvement −18.85% at **0% confidence**. At day 13 (2026-12-31) it was
1,626 / 0.31% vs 1,577 / 0.25%, −18.15% at 0% confidence. A swing from
+19% (day 7) to −19% (day 11) at 0% confidence is noise, not a verdict,
and it says the first test's differences are too small, too many, or too
late in the set to read at this traffic. So test two makes ONE change,
makes it big, and puts it where every visitor sees it: the first three
screenshots, which are also the frames shown in search results.

## The single change

**Full-bleed opening frames.** In both current sets the opening frames
either run a headline-less pro timeline full-bleed (Original #1, #3) or
float a phone card on a mostly black canvas under a headline (Treatment
A). Treatment B replaces ONLY screenshots 1–3 with edge-to-edge frames:
the real capture fills the full 1320 × 2868 frame width under one
oversized headline (124 px vs ~86 px in the composed set) and one amber
sub-line, and the three frames run as one three-swipe story — ask, see,
translate. Screenshots 4–7, the header asset, the search-results asset,
and the iPad set are NOT changed: they carry over byte-identical from
whichever baseline wins test one. That is the whole variable; if B moves
conversion, it is the opening frames that did it.

Every visual is a real app capture from the committed frames in
`docs/asc/screenshots/en-US/`; no UI was drawn or fabricated, and every
line of copy describes something visible in its own frame.

### Treatment B — contents and exact copy (iPhone 6.9", 1320 × 2868)

| # | File | Headline (verbatim) | Amber sub-line (verbatim) | Capture source |
|---|---|---|---|---|
| 1 | `testtwo-treatment-b/iphone-01-say-it-done.png` | "Say it. Done." | "Video editing in plain words" | Chat capture extracted from live frame `iphone-69-02-chat-the-edit.png` (prompt "Cut the first three seconds" → "Trim · starts at 0:03 ✓ Applied" → "Done.…") |
| 2 | `testtwo-treatment-b/iphone-02-see-it-first.png` | "See it before you keep it" | "Original vs. edited, side by side" | Compare capture extracted from live frame `iphone-69-05-see-it-first.png` (Original \| Edited split, "Make it warmer" → "Color · Warmer ✓ Applied") |
| 3 | `testtwo-treatment-b/iphone-03-captions-translated.png` | "Captions, translated" | "From what's said in the video" | Real device capture `iphone-69-03-captions.png` ("Add Chinese captions translated from what's said in the video." → "Translating… 85%") |

Positions 4–7: the baseline's own frames, unchanged, in the baseline's
order. If the Original is the baseline: 04 "Just say what you want",
05 "See every change first", 06 "Add titles in seconds", 07 "Color looks
on command". If Treatment A is the baseline: 04 "Add titles in seconds",
05 "Color looks on command", 06 "Save to Photos. Stays on device.",
07 "A real timeline when you need it" — plus A's header and
search-results assets, unchanged.

### Preview

`testtwo-treatment-b/contact-sheet.png` (1747 × 2680) shows the Original's
first three frames above Treatment B's first three, labeled — the
before/after of the single variable.

### Generator

`testtwo-treatment-b/build_treatment_b.py` (Pillow; Inter variable font at
weight 800/600 when present, the repo's bundled
`scripts/asc/fonts/Inter-Bold.ttf` otherwise). It reads the committed
frames in `docs/asc/screenshots/en-US/` and writes the three frames plus
the contact sheet into `testtwo-treatment-b/`.

## Baseline rule and re-base procedure

The winner of test one is the baseline for test two — the standing
chaining rule. The three Treatment B frames are baseline-independent by
construction: they replace positions 1–3 wholesale in either set, so no
redesign, re-copy, or re-layout decision is left for start day. The
re-base is mechanical:

- **Treatment A wins test one** → baseline = Treatment A's set as
  uploaded 2026-12-18. Keep A's header and search-results assets. Replace
  A's iPhone positions 1–3 (chat-the-edit, captions, see-it-first) with
  B1–B3. A's positions 4–7 stay, byte-identical.
- **Original wins test one** → baseline = the live Original set. There is
  no header or search-results asset (as today). Replace Original
  positions 1–3 (timeline, chat-the-edit, captions) with B1–B3.
  Positions 4–7 stay, byte-identical.
- **Test one is called inconclusive** (rule below) → the leader-at-cap
  set is the baseline, re-based exactly as in the two cases above.

## Detectable effect sizes — the math, stated plainly

Standard two-proportion planning math (two-sided α = 0.05, 80% power)
at a **30% baseline conversion rate**:

- a **20% relative** improvement (30% → 36%) needs roughly **930
  visitors per version** to detect;
- a **10% relative** improvement (30% → 33%) needs roughly **3,700
  visitors per version**.

That 30% is a planning assumption, stated so the thresholds are
auditable. The rate App Store Connect actually reports for this page is
far lower — 0.31–0.37% across test one's first 13 days. At a 0.3%
baseline, detecting even a 20% relative lift would take on the order of
139,000 visitors per version; at the current pace (~1,600 unique
impressions per version in 13 days, ≈ 120/day) that is years. This is
why test one sits at 0% confidence after 13 days, and it is why the
rules below do not say "run until significant": they pair Apple's own
confidence readout with per-version visitor thresholds and a hard time
cap, with the default at the cap decided now, not improvised later.
Treatment B is designed against the 20% bar: a change this size (the
entire opening sequence, full-bleed) is the smallest change worth
running if only effects of roughly that size or larger are readable at
this traffic.

## When the current test can be called

Call test one at the FIRST of:

1. App Store Connect reports **≥ 90% confidence** for either version; or
2. each version reaches **3,700 unique impressions** (≈ day 30 at the
   current pace); or
3. **day 90** of the test — 2027-03-18.

Outcomes, pre-set:

- **≥ 90% confidence, Treatment A ahead** → A wins; baseline = A.
- **≥ 90% confidence, Original ahead** → Original wins; baseline =
  Original.
- **Threshold or cap reached, still inconclusive** → the version with
  the higher conversion rate at that moment is the baseline ("leader at
  the cap"); an exact tie goes to the Original. The −18% at 0%
  confidence is not a verdict and never by itself picks the baseline —
  this rule does, mechanically. Do not extend the test past the cap
  hoping for confidence; at this conversion rate it will not arrive on
  any useful timescale.

## Stop / keep rule for THIS test (Treatment B)

- Minimum run: **14 days** (the same minimum test one was held to).
- **Keep B** (stop the test, apply B as the product page) when App Store
  Connect reports **≥ 90% confidence in B's favor** at any check after
  day 14.
- **Reject B** (stop the test, keep the baseline) when App Store Connect
  reports **≥ 90% confidence against B** at any check after day 14.
- At **3,700 unique impressions per version** (≈ day 30 at the current
  pace): keep B if it leads by **≥ +10% relative** (the smallest effect
  that threshold detects under the planning math above); otherwise stop
  and keep the baseline.
- **Hard stop at day 90:** the leader at the cap becomes the page; if B
  is not the leader, B is rejected.
- Between ~930 impressions per version and 3,700, a percentage gap alone
  decides nothing — that is the noise band test one's day-11 −18.85%
  fell into. Checks keep logging numbers; nobody calls the test from
  inside the band.

## Start checklist (run when test one is called — nothing else remains)

1. Record test one's final numbers and outcome in `testone.md`
   (Results table + History), per the call rule above.
2. In App Store Connect: end test one. If A won, apply Treatment A as
   the product page; if the Original won or led at the cap as Original,
   leave the live page as is. This set is now the baseline.
3. Create a new PPO test named "Opening Frames — Say It. Done.",
   locale en-US, traffic 50/50.
4. Populate the treatment ("Treatment B"): if the baseline has a header
   and search-results asset (A won), leave them in place unchanged.
   Upload to the 6.9" large-display iPhone set, in order:
   `iphone-01-say-it-done.png`, `iphone-02-see-it-first.png`,
   `iphone-03-captions-translated.png` at positions 1–3, then the
   baseline's own frames at positions 4–7, byte-identical. Leave the
   iPad set mirroring the baseline.
5. Preview: B1–B3 render with the headlines above, order is 1–3 as
   listed, positions 4–7 match the baseline set exactly.
6. Submit Start Test for App Review (a PPO start requires review, as
   test one did on 2026-12-18). Log the submission and each status
   change in the History below.
7. First results check ~48 hours after the test starts running, then on
   the standing check cadence; judge only by the stop / keep rule above.

## Results

| Field | Value |
|---|---|
| Submitted | 2026-12-31 (test-only review submission; no app version included) |
| Status | Waiting for Review (Apple: review can take up to 48 hours; the test begins on approval) |
| Start date | |
| End date | |
| Impressions (baseline / Treatment B) | |
| Conversion rate (baseline / Treatment B) | |
| Lift | |
| Decision | |

## History

- 2026-12-31: Treatment B designed and built (`testtwo-treatment-b/`:
  three full-bleed opening frames, generator, contact sheet) and logged
  here, with the baseline rule, the detectable-effect math, test one's
  call rule, and this test's stop / keep rule all pre-set. Nothing was
  uploaded to App Store Connect and test one is untouched and still
  running; B starts only when test one is called.
- 2026-12-31: Owner directed "Make it sooner" — test one was called
  early and stopped by developer the same day (final numbers and
  close-out in `testone.md`). Per the pre-written rule, the leader —
  the Original — is the baseline; Treatment A was not applied. This
  test was created in App Store Connect as "Full-Bleed Story —
  Treatment B" with Treatment B exactly as designed above (positions
  4–7 = Original baseline frames; 50/50; English (U.S.)), then
  submitted in a test-only review submission (no app version
  included). Status: Waiting for Review; Apple says review can take
  up to 48 hours and the test begins on approval. The stop / keep
  rule above stands as written (minimum 14 days once running; keep at
  ≥ 90% confidence for, reject at ≥ 90% against; at 3,700 unique
  impressions per version keep only if ≥ +10% relative; day-90 hard
  stop, leader becomes the page).
