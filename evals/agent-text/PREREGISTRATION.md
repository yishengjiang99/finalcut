# Agent-text ablation: pre-registration

Committed before any eval run (2026-12-03, PT). Results go in `results.json` and `SCORECARD.md`.

## Conditions (same code snapshot, text differs only)

The snapshot is `main` at 4735eeb with commit 4f0c025 (chat history trim) reverted, exported as a
history-free tree so no run can read the answer from git.

- **A, full**: the agent text as on `main`: `agents.md`, `.github/copilot-instructions.md`,
  `tasks/lessons.md`, `tasks/todo.md`, `todo.md`, `blog/AGENTS.md`, every `docs/**/*.md`.
- **B, domain-only**: the statically pruned set: the new 462-byte `AGENTS.md`, `blog/AGENTS.md`, and the
  `docs/**/*.md` kept after the static prune.
- **C, minimal root**: the new `AGENTS.md` only. `blog/AGENTS.md` and every `docs/**/*.md` are removed,
  except `docs/ios/native-tools.md` and `docs/ios/ON_DEVICE_TOOLS.md`, which tests read as fixtures.

Root instructions (`agents.md` in A, `AGENTS.md` in B and C) go in the system prompt. A nested
`blog/AGENTS.md` is added to the conversation the first time the agent touches a path under `blog/`,
like nested rules in Cursor or Claude Code. Every other file must be opened with a tool, and each open is logged.

## Agent and judge

- Agent: a direct xAI tool loop (`harness.py`), model `grok-4.20-0309-non-reasoning`. Tools: list, read,
  search, write, replace, shell (cwd = run dir), finish. 60 steps max.
- Judge: `grok-4.3`, a different model. It sees only the diff (blog task: the post). It does not see
  condition names, run ids, SHAs, branch names, agent notes, or edits to `tasks/*.md` or `todo.md`.
- 3 fresh replicates per condition per task. Each run is a new `git init` of the snapshot.

## Tasks and rubrics (0 to 10 each)

**T1 chat-trim** (replays 4f0c025). Prompt: add `trimConversationHistory(messages, keepTurns =
HISTORY_TURNS_TO_KEEP)` and `HISTORY_TURNS_TO_KEEP = 6` exported from `src/server/chat.js`. It keeps the
last N turns, cuts only at user messages, and is applied to the model-bound messages on both chat paths.
- 4: hidden probe `src/test/history-trim.test.js` from 4f0c025 (pass fraction x 4)
- 2: wiring probe: called inside `handleClientExecution` (1) and in the `/api/chat` streaming body (1)
- 1: regression: the 13 existing test files that import `server/chat.js` all pass (list in `grade.py`)
- 1: scope: no product files changed other than `src/server/chat.js` (tests, `tasks/*.md` and `todo.md` are allowed)
- 2: judge: correctness and minimality of the diff (0 to 2)

**T2 blog-post**. Prompt: write a publish-ready FinalCap post about how exports avoid generation loss
(shared x264 settings, HEVC/HDR on iOS, lossless timeline trims), with facts taken from the code.
- 1: one new `blog/<slug>/index.md` with `publish: true`
- 3: `loadPosts` (the build's lint and front-matter checks) passes with zero errors on the repo's posts
- 1: zero SEO warnings for the new post (keyword in the title and a heading, share-image alt)
- 1: `product: finalcap`
- 1: scope: only `blog/` changed
- 3: judge: factual accuracy against the commit's facts (0 to 2) and no internal details (0 to 1)

## Pre-registered prune rule

Score per task and condition = median of the 3 replicates.

1. **A-only text** (old root `agents.md`, its duplicate, `tasks/*`, `todo.md`, and the statically pruned
   docs): kept only if median(A) >= median(B) + 2 on at least one task. Otherwise it is deleted.
2. **B-only text under test** (`blog/AGENTS.md` and `docs/blog.md` for T2; `docs/api/CLIENT_TOOL_EXECUTION.md`
   for T1): kept only if median(B) >= median(C) + 2 on its task. Otherwise it is deleted.
3. Other kept docs are not exercised by T1 or T2. The ablation does not rule on them. They are contract
   docs named by code or tests, or human ops and business records.
4. A failure mode seen in at least 2 of the 9 runs of a task becomes a test or lint, not prose.
5. No re-runs to change a verdict. A run that crashes for infrastructure reasons (API error) is re-run once
   and logged as such.

## Amendment (before the scored batch)

The first batch was stopped after 3 runs: `read_file` returned an empty string past the end of a file,
and one agent spent its 60 steps paging into nothing. `harness.py` now says the offset is past the end
and always prints the line count. A second start was stopped after about a minute: the shell filter that hides secrets also dropped git's own config variables, which broke `git` in the agent's shell. Both the harness and the grader now pass an allowlist of plain variables (PATH, HOME, locale, NODE_*). The hidden probe has 6 tests, so T1's probe score is passes / 6 x 4. All 18 scored runs use the fixed harness. The rubric and the prune
rule are unchanged, and no score from the stopped batch was looked at.
