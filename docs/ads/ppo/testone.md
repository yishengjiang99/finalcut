# Product Page Optimization test: "Header & Screenshots Refresh — Dec 2026" — FinalCap

Log for the App Store Connect Product Page Optimization (PPO) test and its
creatives. Files for Treatment A live in `testone-treatment-a/` next to this
document.

## Test record

| Field | Value |
|---|---|
| Platform | App Store Connect, Product Page Optimization |
| App | FinalCap - AI Video Editor (bundle `com.ragnus.w2`, Apple ID `6815060815`) |
| Test name | Header & Screenshots Refresh — Dec 2026 (created as "testone"; renamed 2026-12-18) |
| Locale | en-US |
| Traffic | 50% Treatment A / 50% original product page |
| Status | Stopped by developer 2026-12-31 (13 days), at the owner's direction; see History |
| Treatments | Original (control) vs Treatment A |

## Hypothesis

The original page has no header asset and no search-results asset, and two of
its seven screenshots run without a headline. A designed header plus a fully
headlined screenshot set, with the privacy promise ("No upload to edit") made
visible in the header and in a dedicated screenshot, will convert product-page
and search traffic better than the current page.

## Treatment A — contents and exact copy

All assets use the live set's design system: dark gradient background
(#0B0B0C to #16161A), Inter ExtraBold white headline at the top, real app
capture in a rounded frame below. Every phone visual is a real app capture
from the committed store frames / device captures in `docs/asc/screenshots/`;
no UI was drawn or fabricated.

### Header asset (new; the original page has none)

| File | Size | Copy |
|---|---|---|
| `testone-treatment-a/header-5244x2950.png` | 5244 × 2950 | Wordmark "FinalCap" with app icon; headline "Edit videos by chatting"; amber line "No upload to edit"; phone visual = real chat-editor capture (same capture as iPhone screenshot 01) |
| `testone-treatment-a/header-3840x1646.png` | 3840 × 1646 | Same design and copy, wide/short layout, phone height-fitted |

### Search Results asset (new; the original page has none)

| File | Size | Copy |
|---|---|---|
| `testone-treatment-a/search-results-3840x2560.png` | 3840 × 2560 | App icon; wordmark "FinalCap"; headline "Edit videos by chatting"; amber line "No upload to edit"; phone visual = real chat-editor capture, bleeding off the bottom edge |

### iPhone 6.9" screenshots (1320 × 2868), Treatment A order

| # | File | Headline (verbatim) | Source |
|---|---|---|---|
| 1 | `iphone-01-chat-the-edit.png` | "Edit videos by chatting" | Existing live frame `iphone-69-02-chat-the-edit.png`, unchanged |
| 2 | `iphone-02-captions.png` | "Captions in your language" | Existing live real device capture `iphone-69-03-captions.png` (Chinese caption translation in progress on screen), headline added in the set's style |
| 3 | `iphone-03-see-it-first.png` | "See every change first" | Existing live frame `iphone-69-05-see-it-first.png`, unchanged |
| 4 | `iphone-04-add-a-title.png` | "Add titles in seconds" | Existing live frame `iphone-69-06-add-a-title.png`, unchanged |
| 5 | `iphone-05-color-on-command.png` | "Color looks on command" | Existing live frame `iphone-69-07-color-on-command.png`, unchanged |
| 6 | `iphone-06-save-to-photos.png` | "Save to Photos. Stays on device." + amber sub-line "Export without an upload" | New frame adapting the unused iPad library design `ipad-13-06-save-to-photos.png` (same copy). Its phone visual is a drawn mock, so the iPhone frame uses the closest real capture instead: the real editor capture embedded in `iphone-69-04-say-the-trim.png` (finished clip loaded, Export in the top bar). Note: no real capture of the current export/save sheet exists in the repo (the only export captures are build-11 stubs); swap in a real export capture before upload if one is taken |
| 7 | `iphone-07-timeline.png` | "A real timeline when you need it" | Existing live real device capture `iphone-69-01-timeline.png`, headline added in the set's style |

Dropped from the original order: "Just say what you want"
(`iphone-69-04-say-the-trim.png`) — it duplicates screenshot 01's message
(chat the edit). Its capture is reused as the visual for screenshot 06.

### iPad

Unchanged. Treatment A's iPad set mirrors the original (5 frames); the test's
variables are the header/search assets and the iPhone set.

### Preview

`testone-treatment-a/contact-sheet.png` (2800 × 3212) shows all nine
Treatment A assets in order, labeled.

### Generator

`testone-treatment-a/build_treatment_a.py` built the new frames, the header,
the search asset, and the contact sheet (Pillow; Inter variable font at
weight 800 for headlines, 600 for the amber lines; the repo's bundled
`scripts/asc/fonts/Inter-Bold.ttf` is the fallback). It reads the committed
frames in `docs/asc/screenshots/en-US/` and writes to `out/`; the files in
`testone-treatment-a/` are copies of that output.

## Original product page (control), for comparison

- Header asset: none.
- Search Results asset: none.
- iPhone 6.9" screenshots (1320 × 2868), 7, in order:
  1. Timeline — no headline (real device capture, full bleed)
  2. "Edit videos by chatting"
  3. Captions / Translating 85% — no headline (real device capture, full bleed)
  4. "Just say what you want"
  5. "See every change first"
  6. "Add titles in seconds"
  7. "Color looks on command"
- iPad 13" screenshots: 5, same designs minus the timeline and captions frames.

## App Store Connect setup — 2026-12-18

- **Renamed.** The test was renamed in App Store Connect from "testone" to
  "Header & Screenshots Refresh — Dec 2026". The test was still in Draft at
  the time; the rename changed nothing else (50% traffic, en-US).
- **Treatment A populated.**
  - Header asset: `header-5244x2950.png` (1 of 1).
  - Search Results asset: `search-results-3840x2560.png` (1 of 1).
  - iPhone screenshots: the seven Treatment A frames uploaded to the 6.9"
    set ("iPhone with Dynamic Island (large display)") in this order:
    01 chat-the-edit, 02 captions, 03 see-it-first, 04 add-a-title,
    05 color-on-command, 06 save-to-photos, 07 timeline. The inherited
    originals were removed from Treatment A first. The Original product
    page was not touched, and the iPad set was left as-is.
  - Size-class finding: the test page's "medium display" screenshot set is
    the 6.1"/6.3" class and rejects 1320 × 2868 files; the 6.9" files
    belong in the "large display" set.
  - Screenshot 06 was uploaded as built (real editor capture); no real
    export-sheet capture was taken beforehand.
- **Preview verified.** The header renders "Edit videos by chatting"; the
  search asset renders "FinalCap / Edit videos by chatting / No upload to
  edit".
- **Submitted for review.** Start Test required App Review. Submitted
  2026-12-18 ~10:20 AM PT as a NEW submission (not attached to the older
  Oct 25 / Sep 30 draft submissions). Apple: "1 Item Submitted"; review
  can take up to 48 hours. Test status: Waiting for Review (not yet
  running).

## Results

| Field | Value |
|---|---|
| Submitted | 2026-12-18 ~10:20 AM PT (new App Review submission) |
| Status | Stopped by developer 2026-12-31 |
| Start date | 2026-12-18 |
| End date | 2026-12-31 |
| Impressions (original / Treatment A) | 1,626 / 1,577 (final, 2026-12-31) |
| Conversion rate (original / Treatment A) | 0.31% / 0.25% (final, 2026-12-31) |
| Lift | Treatment A improvement -18.15%, confidence 0% (final; inconclusive to the end) |
| Decision | Stopped early at the owner's direction (see History). Per the pre-written rule in `testtwo.md`, the leader — the Original — is the baseline for test two; Treatment A was NOT applied, and the Original remains the live product page |

## History

- 2026-12-18: Treatment A creatives built and logged here. Nothing uploaded
  to App Store Connect; the test remains in Draft.
- 2026-12-18: Test renamed to "Header & Screenshots Refresh — Dec 2026";
  Treatment A populated in App Store Connect (header, search-results asset,
  seven iPhone screenshots); preview verified; Start Test submitted to App
  Review as a new submission. Status: Waiting for Review. See "App Store
  Connect setup — 2026-12-18" above.
- 2026-12-19: Check (App Store Connect, ~10:30 AM PT): test approved and
  Running (1 Day), start date Dec 18, 2026, 50/50 traffic. Analytics still
  in Collecting Data: Original 0 unique impressions, 0.00% conversion;
  Treatment A 0 unique impressions, 0.00% conversion, improvement 0.00%,
  confidence 0%. No conclusive signal; keep running.
- 2026-12-21: Check (App Store Connect, ~11:30 AM MST): test Running
  (3 Days), still Collecting Data, but first results are in. Original:
  194 unique impressions, 0.76% conversion. Treatment A: 173 unique
  impressions, 0.81% conversion, improvement +6.19%, confidence 0%.
  Direction is positive but confidence is 0%, so no conclusive signal;
  keep running, do not stop or apply a winner.
- 2026-12-23: Check (App Store Connect, ~11:30 AM MST): test Running
  (5 Days), still Collecting Data. Original: 678 unique impressions,
  0.41% conversion. Treatment A: 666 unique impressions, 0.48%
  conversion, improvement +18.06%, confidence 0%. Improvement trend
  dipped to about -10% on Dec 19, then rose above baseline to roughly
  +20% by Dec 21 and held through Dec 22. Direction remains positive
  but confidence is still 0%, so no conclusive signal; keep running,
  do not stop or apply a winner.
- 2026-12-25: Check (App Store Connect, ~11:30 AM MST): test Running
  (7 Days), still Collecting Data. Original: 924 unique impressions,
  0.30% conversion. Treatment A: 880 unique impressions, 0.36%
  conversion, improvement +19.25%, confidence 0%. Improvement chart
  (Dec 18-24) plateaued around +23% to +24% from Dec 21 through
  Dec 24 after the Dec 19 dip. Direction remains positive but
  confidence is still 0%, so no conclusive signal; keep running,
  do not stop or apply a winner.
- 2026-12-27: Check (App Store Connect, ~10:30 AM PT): test Running
  (9 Days), still Collecting Data. Original: 1,227 unique impressions,
  0.29% conversion. Treatment A: 1,201 unique impressions, 0.29%
  conversion, improvement +0.79%, confidence 0%. Improvement chart
  (Dec 18-26) plateaued around +23% from Dec 21 through Dec 25, then
  fell sharply on Dec 26 to just above baseline. The earlier lead has
  largely evaporated and confidence is still 0%, so no conclusive
  signal; keep running, do not stop or apply a winner.
- 2026-12-29: Check (App Store Connect, ~10:30 AM PT): test Running
  (11 Days), still Collecting Data. Original: 1,373 unique impressions,
  0.37% conversion. Treatment A: 1,362 unique impressions, 0.30%
  conversion, improvement -18.85%, confidence 0%. Improvement chart
  (Dec 18-28) held above +20% from Dec 21 through Dec 25, then declined
  steadily, crossing baseline around Dec 26 and continuing down to
  about -19% by Dec 28. The swing to negative is not conclusive at 0%
  confidence and the test is at day 11 of the 14+ day minimum, so no
  conclusive signal either way; keep running, do not stop or apply a
  winner.
- 2026-12-31: Check (App Store Connect, ~10:30 AM PT): test Running
  (13 Days), still Collecting Data. Original: 1,626 unique impressions,
  0.31% conversion. Treatment A: 1,577 unique impressions, 0.25%
  conversion, improvement -18.15%, confidence 0%. Improvement chart
  (Dec 18-30) held above +20% from Dec 21 through Dec 25, then declined,
  crossing baseline around Dec 26 and flattening near -20% from Dec 28
  through Dec 30. The negative trend persists but confidence is still
  0%, so no conclusive signal; the test is at day 13, just short of the
  14+ day minimum. Keep running, do not stop or apply a winner.
- 2026-12-31: Next test designed (this test unchanged and still
  running): Treatment B, "Opening Frames — Say It. Done.", makes one
  bolder change — the first three screenshots go full-bleed under
  oversized headlines ("Say it. Done." / "See it before you keep it" /
  "Captions, translated") — because the day-11 numbers (1,373 / 0.37%
  vs 1,362 / 0.30%, −18.85% at 0% confidence) show this test's changes
  are not readable at this traffic. The stop / keep rule for the next
  test, and the call rule for THIS test (first of ≥ 90% confidence,
  3,700 unique impressions per version, or day 90 on 2027-03-18; the
  winner — or the leader at the cap — becomes the next baseline), are
  pre-set in `testtwo.md`; creatives are in `testtwo-treatment-b/`.
  The −18.15% at 0% confidence is not a verdict and does not end this
  test; it keeps running until the call rule fires.
- 2026-12-31: Test STOPPED by developer at the owner's direction
  ("Make it sooner" — the owner chose to call it early rather than
  wait for the pre-set call rule's first trigger, 3,700 unique
  impressions per version, ≈ day 30 on 2027-01-17). Final numbers:
  Original 1,626 unique impressions, 0.31% conversion; Treatment A
  1,577 unique impressions, 0.25% conversion, improvement −18.15%,
  confidence 0% — inconclusive to the end. Per the pre-written rule
  in `testtwo.md`, the leader at the call — the Original — is the
  baseline for test two: Treatment A was NOT applied, and the
  Original remains the live product page. Test two, "Full-Bleed
  Story — Treatment B", was created and submitted the same day;
  see `testtwo.md`.
