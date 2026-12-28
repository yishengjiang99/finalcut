# FinalCap (finalcut repo)

Web editor (Vite + React, `src/`), Node API (`server.js`, `src/server/`), iOS app (`ios/`, Swift),
public blog posts (`blog/<slug>/index.md`).

- Every push to `main` deploys grepawk.com (`.github/workflows/deploy-grepawk.yml`). Keep
  `npm run build` passing.
- Before pushing, run the vitest files you touched (`npx vitest --run <file>`); CI runs the full
  `npm test` on PRs.
- Never commit, print or log secrets or `.env` values.

## Notes for parallel agents (Grok and others) — deliberate decisions, do not overwrite

Decided by the repo owner and shipped on purpose (Dec 19–20, 2026). Do not "fix", revert,
or simplify these away; if one looks wrong, raise it instead of changing it.

- **Eval triggers (bf90407):** `.github/workflows/eval-tasks.yml` runs only the smoke
  subset (`evals/smoke-tasks.json`, 12 tasks) on push, the full set nightly at 10:30 UTC,
  and `workflow_dispatch` defaults to full. A full run costs ≈$1.10 in xAI tokens; running
  it on every push burned ~$35–48 in five days (50 runs). Do not restore full-runs-on-push
  or drop the schedule trigger. Edit the smoke subset in `evals/smoke-tasks.json` (data),
  never as a hardcoded list in the workflow or runner.
  **Amended 2026-12-28 (9bb1eed):** the owner directed the opposite of the trigger policy
  above — the push and schedule triggers were removed from `eval-tasks.yml`, and the
  harness is now manual-run only (`workflow_dispatch`; `scope=smoke` runs the smoke
  subset, `scope=full` the full set). Do not re-add automatic triggers (push, schedule,
  or any other) without the owner's explicit word. The pricing/scope history above is
  kept as background for why the triggers were set the way they were.
- **`audio_replaced` check (7f78804):** `evals/checks.mjs` / `evals/media.mjs` grade audio
  replacement by waveform correlation — pass is max |corr| < 0.4 over ±0.25 s lags — not
  zero-crossing rate. ZCR false-failed `gbk-epic-orchestral-ios` on six straight runs
  (30–35): the fixture's 330 Hz stand-in sits within ZCR tolerance of the source. Measured
  with correlation: replaced 0.000, untouched 1.000, mixed-under-original 0.944. Do not
  revert to ZCR or loosen the 0.4 bar.
- **Suggestion personalization (039102b):** suggestion ranking by per-user history is
  server-side only (`user_action_history` table + ranking in `src/server/`). The pinned iOS
  tool schema is untouched: do not bump `TOOLS_SCHEMA_VERSION` or change `src/tools.js`
  offerings for it. The shipped iOS app does not consume the personalized order yet
  (pre-login fetch, on-device catalog) — known and accepted, not a bug.
