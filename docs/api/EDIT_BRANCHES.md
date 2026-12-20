# Edit branches (Phase F)

Persistent alternative edits over `run_edit_plan`. A branch is a named plan
plus the content fingerprint of the clip it was written against, so it stays
valid after re-analysis of the same media and after a server restart.

Implemented in `src/server/editBranches.js` (schema + disk store),
`src/server/editBranchesRouter.js` (HTTP), `src/server/editBranchTools.js`
(chat tools), and `src/editBranchesClient.js` (web executor).

## Record

```jsonc
{
  "schemaVersion": 1,
  "id": "br_<16 hex>",
  "userId": "1",
  "name": "tighter cut",
  "baseFingerprint": "<sha256 hex: size + first/last 1 MiB>",
  "parentBranchId": null,
  "plan": { "steps": [{ "id": "s1", "tool": "trim_video", "arguments": { "start": 0, "end": 8 } }] },
  "citedEvidenceIds": ["ev_…"],
  "summary": "Trim to 8s.",
  "createdAt": "…",
  "updatedAt": "…"
}
```

Records live under `data/edit-branches/<sanitizedUserId>/`. Another user's
branch is a 404.

## HTTP

Authenticated (`requireAuthenticatedUser`):

- `POST /api/edit-branches` create
- `POST /api/edit-branches/:id/fork` fork
- `POST /api/edit-branches/:id/rename` rename `{ name }`
- `GET /api/edit-branches?baseFingerprint=` list
- `GET /api/edit-branches/:id` get
- `POST /api/edit-branches/diff` `{ leftId, rightId }`
- `DELETE /api/edit-branches/:id` delete

## Chat tools (web)

`save_edit_branch`, `list_edit_branches`, `compare_edit_branches`,
`switch_edit_branch`. Switching fingerprints the open clip (and project
clips) and replays the stored plan only when a fingerprint matches.
A mismatch is reported as a failure; the clip is left unchanged.
