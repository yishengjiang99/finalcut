# Change Verification Gate

`npm run verify:change` is the Before/After gate for the real FinalCap web app. It builds the production bundle, runs smoke and bench tests, boots the production API with the built `dist/`, and drives headless Chromium through desktop and mobile user journeys. The run is compared with `evals/change-verify-baseline.json` and prints a Markdown scorecard.

## Run locally

```bash
npm run verify:change
```

Useful flags:

```bash
npm run verify:change -- --skip-build
npm run verify:change -- --md-out verify-scorecard.md --json-out verify-scorecard.json
npm run verify:change -- --screenshots-dir artifacts/verify-change
npm run verify:change -- --baseline evals/change-verify-baseline.json
```

Screenshots land in `artifacts/verify-change/` (gitignored). The process exits `0` for `PASS` or `IMPROVED`, and `1` for `REGRESSED`.

No third-party API keys are required. The runner starts `server.js` with local dummy session credentials and serves the real production build with the same document isolation headers as grepawk.com (`COOP: same-origin`, `COEP: credentialless`). The host needs `ffmpeg` on `PATH`, because `/api/health` returns 503 when the binary is missing. CI installs it before the gate runs.

## What the gate checks

- Smoke and bench pass counts versus the baseline
- Gzipped JS and CSS bundle size
- Landing render, console errors, page errors, and failed asset requests (`status >= 400`)
- Saved-project `localStorage` flag never bypasses the subscription/auth gate
- Sample editor boot on desktop (1440×900) and mobile (390×844): video preview, Export in viewport, no horizontal overflow
- Creative branches, Skills & Director (missing-input skills stay disabled), Captions / Transcript / Library, and clip removal
- Optional Reframe / Soundtrack controls when those surfaces exist

`REGRESSED` means any browser journey failed, any runtime error or failed asset request, overflow above 1px, smoke/bench counts dropped, or a JS/CSS gzip bundle grew by more than 15% **and** more than 50 KB without an opt-in note.

`IMPROVED` means zero regressions and at least one measurable gain (more passing checks, fewer errors, or a smaller bundle).

`PASS` means zero regressions and all checks green.

## Pull request gate

`.github/workflows/verify-change.yml` runs on pull requests targeting `main`. It builds the app, runs `npm run verify:change`, uploads desktop/mobile screenshots, and posts or updates one sticky PR comment (`<!-- finalcap-verify-change -->`) with the scorecard. The check fails when the verdict is `REGRESSED`.

The workflow compares against the base branch baseline when that file exists on `main`; otherwise it uses the baseline committed on the PR branch.

## Refresh the baseline

When you intentionally ship a larger feature (for example a bigger bundle) and the new numbers are the accepted floor:

```bash
npm run verify:change -- --update-baseline
```

Commit the updated `evals/change-verify-baseline.json`. To allow a one-off bundle increase without rewriting the baseline, pass `--bundle-opt-in "reason"` or set `VERIFY_CHANGE_BUNDLE_OPT_IN`.
