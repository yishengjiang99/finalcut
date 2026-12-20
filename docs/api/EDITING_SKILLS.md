# Editing skills and WebMCP-style agent interface (Phase H)

Reusable, discoverable editing skills over the stabilized Phase A–G
contracts. Implemented in `src/server/editingSkills.js` (registry,
JSON-schema contracts, dispatcher) and `src/server/editingSkillsRouter.js`
(HTTP). Wired from `src/server/v2.js`. Shipped to every user; there is no
feature flag.

The public manifest is WebMCP-style: each skill has a `name`,
`description`, JSON Schema `inputSchema`, and safety `annotations`
(`readOnlyHint`, mutation class). Browser agents can fetch the catalog
without signing in. Invocation is authenticated.

## Discovery

`GET /api/skills/manifest` — public, no auth, no user data, no secrets.

```jsonc
{
  "schemaVersion": 1,
  "name": "finalcap-editing-skills",
  "version": "1.0.0",
  "protocol": "webmcp",
  "capabilities": {
    "discovery": true,
    "invoke": true,
    "auth": { "manifest": "public", "invoke": "required" },
    "mutations": ["read_only", "dry_run", "mutating"]
  },
  "skills": [ /* EditingSkill records */ ],
  "tools": [ /* WebMCP registerTool shape: name, description, inputSchema, annotations */ ]
}
```

## Invocation

`POST /api/skills/:skillId/invoke` — `requireAuthenticatedUser` (session,
Bearer, or sample token). Body:

```jsonc
{ "input": { /* skill arguments */ } }
```

The authenticated `userId` is passed into skill context. Store-backed
lookups (`jobId`, edit branches) are scoped to that user. Another user's
job or branch is a 404 (`not_found`).

Success:

```jsonc
{ "ok": true, "skillId": "plan_transcript_cut", "mutation": "dry_run", "result": { /* … */ } }
```

Errors use structured codes:

| Code | HTTP | Meaning |
| --- | --- | --- |
| `unknown_skill` | 404 | `skillId` is not in the registry |
| `invalid_input` | 400 | Input is not an object, fails JSON Schema, or is missing a required field |
| `validation_failed` | 400 | Domain validation failed (invalid MediaIndex, graph, plan, …) |
| `not_found` | 404 | Stored index or branch is missing or belongs to another user |

## Skill catalog

| Skill | Phase | Mutation | What it runs |
| --- | --- | --- | --- |
| `analyze_and_summarize` | A | `read_only` | `validateMediaIndex` + `summarizeMediaIndex` |
| `director_plan_and_critic` | B | `dry_run` | `criticizeEditProposal` + `directorPreview` |
| `adaptive_score_brief` | C | `read_only` | `buildAdaptiveScoreBrief`; optional mock score |
| `align_music_to_video` | C | `dry_run` | `buildMusicToVideoAlignRequest` + mock align |
| `plan_intelligent_reframe` | D | `dry_run` | `planReframeKeyframes` |
| `plan_transcript_cut` | E | `dry_run` | `compileTranscriptEditPlan` |
| `manage_edit_branches` | F | `mutating` (list/get/diff are `read_only`) | per-user edit-branch store |
| `compose_render_graph` | G | `dry_run` | validate / compile / migrate RenderGraph v1 |

Each skill record includes `preconditions`, `inputSchema`, `outputSchema`,
`idempotent`, and `evidence` (`required` plus the fields that cite
`ev_...` IDs).

### `analyze_and_summarize`

Input: `{ mediaIndex }` or `{ jobId }`. Output is the Phase A summary:
counts, statuses, silence/black intervals, loudness. Transcript text and
the raw index stay out of the result.

### `director_plan_and_critic`

Input: MediaIndex plus a Director proposal (`proposal`, or `brief` +
`storyboard`). The critic checks cited evidence against the real index.
A rejected proposal still returns `{ ok: true }` with `critic.ok: false`
and machine-readable violations so the caller can revise. The clip is
not changed.

### `adaptive_score_brief` / `align_music_to_video`

Briefs and cue plans cite evidence IDs. Ducking windows carry transcript
IDs and `reason: "speech"` with no spoken words. `includeScore: true`
runs the deterministic Phase C mock scorer.

### `plan_intelligent_reframe`

Plans a bounded crop path from observations or a schemaVersion 2 index.
The result is keyframes plus cited evidence IDs. Nothing is rendered.

### `plan_transcript_cut`

Resolves transcript `ev_` IDs (or a phrase) into deletion intervals and a
`run_edit_plan` of `remove_range` steps. The summary names IDs and
intervals, never the spoken text.

### `manage_edit_branches`

`action`: `list`, `get`, `create`, `fork`, `diff`, `delete`. Records live
in the Phase F per-user store (`sanitizeUserId`). Returned branches omit
`userId`.

### `compose_render_graph`

`action`: `validate`, `compile`, or `migrate`. Compile returns ffmpeg
`argv` and `filterComplex` for 4.4.2. The skill does not spawn ffmpeg.

## Model-context hygiene

Skill results may include counts, statuses, intervals, compiled plans,
and `ev_...` IDs. They must not include:

- a raw MediaIndex dump (`shots` + `silences` arrays together)
- a `transcript` array or spoken words from the index
- another user's store records

`invokeEditingSkill` rejects a result that fails this check.

## Dispatcher

```js
import { getWebMcpManifest, invokeEditingSkill } from './editingSkills.js';

const manifest = getWebMcpManifest();
const invoked = await invokeEditingSkill('director_plan_and_critic', input, { userId });
```

`invokeEditingSkill` validates the skill id and JSON Schema first, then
runs the real A–G module. It does not invent a parallel implementation.
