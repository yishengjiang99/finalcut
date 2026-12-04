# Agent-text audit: scorecard

Audit of agent-facing text in this repo (Yisheng's prompt, 2026-12-03). Scope: root instruction files,
`tasks/`, `todo.md`, `blog/AGENTS.md`, and every `docs/**/*.md`. Published blog posts and READMEs are not in scope.

## Bytes

| set | before | after |
| --- | ---: | ---: |
| always in context (root instructions; Copilot also loads its copy) | 5,832 (2 identical files) | 462 |
| root + tasks/todo files | 10,427 | 462 |
| all agent-facing text (65 files before, 45 after) | 728,819 | 515,618 |

## Enforced instead of written

- `src/test/agent-text.test.js` (runs in CI with `npm test`) checks four things:
  - The repo has one root instruction file, `AGENTS.md`, under 1 KB. A second copy (`agents.md`,
    `CLAUDE.md`, `.github/copilot-instructions.md`, `.cursorrules`, `.cursor/rules`) fails the test.
  - Every repo path in backticks in `AGENTS.md` and `blog/AGENTS.md` exists.
  - Every `docs/**/*.md` path named in code, workflows or config exists.
  - Every relative Markdown link in `docs/`, READMEs and AGENTS files resolves.
- The App Store build/version rule that was prose in `agents.md` is already enforced by
  `scripts/asc/submit_version_with_subscriptions.py` (it exits on a mismatch), so the prose was dropped.
- The blog writing rules were already enforced by `scripts/blog/lint.mjs` and `scripts/build-blog.mjs`.

## Ablation (pre-registered in `PREREGISTRATION.md`)

**Status: not scored.** The xAI team behind the box key ran out of credits or hit its monthly
spending limit (HTTP 403 `permission-denied`), right after the discarded first batch (about 20M prompt tokens across 11 runs) at about 21:40 PT on 2026-12-03, before the scored
batch began. Scored runs: 0 of 18. No scores are reported and no verdict was applied. The pre-registered
rules 1 and 2 are still open. Nothing that is under test was deleted on the strength of the ablation.

To resume when credits are back:

```
evals/agent-text/make_snaps.sh /tmp/snaps
python3 evals/agent-text/run_all.py /tmp/snaps /tmp/runs 6
python3 evals/agent-text/grade.py /tmp/runs
```

Informal leak audit (from the discarded first batch, 11 runs that used the buggy harness; no scores were looked at):

- Condition A runs opened `tasks/lessons.md` and `tasks/todo.md` on 4 of 5 runs, because the old root
  file told them to. Neither file holds anything relevant to either task.
- No run opened any `docs/**/*.md` except `docs/blog.md`, once (B, blog task).
- `docs/api/CLIENT_TOOL_EXECUTION.md` was never opened on the chat task.
- `blog/AGENTS.md` was auto-loaded on every blog-task run in A and B, as designed.

## Inventory and decisions (claims classified per file)

| file | bytes | decision |
| --- | ---: | --- |
| `.github/copilot-instructions.md` | 2916 | **deleted**. Restates: byte-identical copy of agents.md. |
| `agents.md` | 31 | **deleted**. Mixed. Generic workflow advice (plan mode, subagents, lessons loop): judgment, but generic and not repo-specific; it also sent agents to tasks/*.md on every task. App Store paragraph: restates `scripts/asc/submit_version_with_subscriptions.py`, which already fails loudly on a version/build mismatch. Replaced by a 462 B `AGENTS.md`. |
| `blog/AGENTS.md` | 10457 | Kept for now. Blog convention used by 4 repos and Blog Writer. Most writing rules are already lint (scripts/blog/lint.mjs, build-blog.mjs). Under test in T2. |
| `docs/DECISIONS.md` | 7819 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/DEPLOYMENT.md` | 19251 | **deleted**. Manual DigitalOcean/pm2 deploy; contradicts the Actions deploy (`deploy-grepawk.yml` documents the real one). |
| `docs/DEVELOPER_GUIDE_TRANSITIONS.md` | 5358 | **deleted**. Restates transitions code (2026-03). |
| `docs/FEATURE_IDEAS.md` | 26705 | **deleted**. Brainstorm list from 2026-03. |
| `docs/FUNCTIONALITY.md` | 3051 | **deleted**. Restates the app (2026-03). |
| `docs/GOOGLE_AUTH_SETUP.md` | 6413 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/IOS_IAP_AUTH.md` | 3013 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/IOS_V1_UX.md` | 6384 | **deleted**. MVP design handoff (2026-09); superseded by the shipped app. |
| `docs/LEARNINGS_FROM_GROK_CAMERA.md` | 7364 | **deleted**. One-time cross-project handoff (2026-09). |
| `docs/LIVE_CAPTIONS_E2E.md` | 813 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/PHOTO_SUPPORT.md` | 6351 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/QUICK-REFERENCE.md` | 6330 | **deleted**. Same stale manual deploy. |
| `docs/QUICKSTART.md` | 5587 | **deleted**. Duplicates GOOGLE_AUTH_SETUP.md. |
| `docs/STRIPE.md` | 9805 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/TRANSCRIPTION.md` | 19438 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/TRANSITIONS.md` | 6259 | **deleted**. Restates transitions code (2026-03). |
| `docs/TROUBLESHOOTING.md` | 12506 | **deleted**. Same stale manual deploy. |
| `docs/USAGE_EXAMPLE.md` | 2143 | **deleted**. Restates one tool schema (2026-03). |
| `docs/USER_FLOW.md` | 8267 | **deleted**. Restates UI code (2026-03). |
| `docs/ads/verdict-packet-2026-11-09.md` | 8458 | Kept: business record or human runbook, not agent instructions. |
| `docs/ads/verdict-packet-2026-11-16.md` | 8971 | Kept: business record or human runbook, not agent instructions. |
| `docs/ads/verdict-packet-2026-11-23.md` | 8966 | Kept: business record or human runbook, not agent instructions. |
| `docs/ads/verdict-packet-2026-11-30.md` | 9859 | Kept: business record or human runbook, not agent instructions. |
| `docs/agentic-eval.md` | 1686 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/api/CLIENT_TOOL_EXECUTION.md` | 16906 | Kept: API contract named by code. Under test in T1. |
| `docs/api/FREE_EDITS_IOS.md` | 5082 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/api/HEALTH.md` | 1331 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/api/IOS_GROUPED_TOOLS.md` | 2598 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/api/IOS_SUGGESTIONS.md` | 11586 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/api/IOS_TIMELINE_TOOLS.md` | 9848 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/api/LYRIC_CAPTIONS.md` | 27358 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/api/STREAMING_CAPTIONS.md` | 26603 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/api/YOUTUBE_SOUNDTRACK.md` | 6228 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/asc/CHECKLIST.md` | 3976 | Kept: App Store listing and review content (human/ASC source). |
| `docs/asc/EXPORT_COMPLIANCE.md` | 849 | Kept: App Store listing and review content (human/ASC source). |
| `docs/asc/INFO_PLIST_KEYS.md` | 1109 | Kept: App Store listing and review content (human/ASC source). |
| `docs/asc/LISTING.md` | 5475 | Kept: App Store listing and review content (human/ASC source). |
| `docs/asc/PRIVACY_NUTRITION.md` | 4325 | Kept: App Store listing and review content (human/ASC source). |
| `docs/asc/README.md` | 922 | Kept: App Store listing and review content (human/ASC source). |
| `docs/asc/REVIEW_NOTES.md` | 2605 | Kept: App Store listing and review content (human/ASC source). |
| `docs/asc/SCREENSHOT_BRIEF.md` | 2784 | Kept: App Store listing and review content (human/ASC source). |
| `docs/asc/STOREKIT.md` | 2031 | Kept: App Store listing and review content (human/ASC source). |
| `docs/blog.md` | 7374 | Kept: named by build-blog.mjs. Under test in T2. |
| `docs/ffmpeg-wasm-fork-handoff.md` | 8564 | **deleted**. One-off handoff; the fork shipped. |
| `docs/ffmpeg-wasm-fork-prompt.md` | 9258 | **deleted**. One-off agent prompt; the fork shipped (package.json pins its releases). |
| `docs/filmcraft-agent.md` | 6962 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/ios/NATIVE_EDIT_UX.md` | 18484 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/ios/ON_DEVICE_TOOLS.md` | 158838 | Kept: tests read it as a fixture (ios-tool-allowlist, ios-grouped-tools). |
| `docs/ios/multiclip-timeline.md` | 5494 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/ios/native-tools.md` | 23864 | Kept: tests read it as a fixture (ios-tool-allowlist, ios-grouped-tools). |
| `docs/marketing/ad-conversions.md` | 11078 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/marketing/grepawk-marketing-plan.md` | 15667 | Kept: business record or human runbook, not agent instructions. |
| `docs/playbooks/ios-app-from-scratch.md` | 7479 | **deleted**. Generic cross-project playbook (2026-09); the app has shipped. |
| `docs/prompts/finalcap-lightweight-release.md` | 9847 | Kept: an unbuilt feature spec uploaded at the owner's direction, not standing instructions. |
| `docs/push-lifecycle.md` | 9674 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/seo/search-console.md` | 4492 | Kept: business record or human runbook, not agent instructions. |
| `docs/telemetry.md` | 3613 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `docs/web-ffmpeg-plan.md` | 68404 | **deleted**. Stale plan ("spike in progress, not merged"); shipped. Decisions stay in DECISIONS.md. |
| `docs/webmcp.md` | 6430 | Kept: contract or ops doc named by code, or human setup steps. Not covered by T1/T2. |
| `tasks/lessons.md` | 241 | **deleted**. Restates nothing: empty template. |
| `tasks/todo.md` | 4607 | **deleted**. Stale task log; the commits hold the same record. |
| `todo.md` | 2632 | **deleted**. Stale status (last updated 2026-10-09). |
