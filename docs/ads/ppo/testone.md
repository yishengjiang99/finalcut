# Product Page Optimization test: "testone" — FinalCap

Log for the App Store Connect Product Page Optimization (PPO) test and its
creatives. Files for Treatment A live in `testone-treatment-a/` next to this
document.

## Test record

| Field | Value |
|---|---|
| Platform | App Store Connect, Product Page Optimization |
| App | FinalCap - AI Video Editor (bundle `com.ragnus.w2`, Apple ID `6815060815`) |
| Test name | testone |
| Locale | en-US |
| Traffic | 50% Treatment A / 50% original product page |
| Status | Draft (creatives prepared 2026-12-18; not yet uploaded, test not started) |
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

## Results

| Field | Value |
|---|---|
| Start date | (not started) |
| End date | |
| Impressions (original / Treatment A) | |
| Conversion rate (original / Treatment A) | |
| Lift | |
| Decision | |

## History

- 2026-12-18: Treatment A creatives built and logged here. Nothing uploaded
  to App Store Connect; the test remains in Draft.
