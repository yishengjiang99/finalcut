#!/usr/bin/env bash
# Build the three condition snapshots (A full, B domain-only, C minimal root) from this repo.
# usage: evals/agent-text/make_snaps.sh OUT_DIR   (run from the repo root)
set -euo pipefail
out=$(realpath -m "$1"); base=4735eeb; prune=5e3b21a
wt=$(mktemp -d); git worktree add -q --detach "$wt" "$base"
git -C "$wt" -c user.email=e@x -c user.name=eval revert --no-edit 4f0c025 >/dev/null
rm -rf "$out"; mkdir -p "$out"/{A,B,C}
git -C "$wt" archive HEAD | tar -x -C "$out/A"
git worktree remove --force "$wt"
cp -a "$out/A/." "$out/B/"
git diff --name-status "$base" "$prune" | awk '$1=="D"{print $2}' | (cd "$out/B" && xargs rm -f)
for f in AGENTS.md ios/README.md docs/asc/README.md docs/asc/CHECKLIST.md docs/DECISIONS.md; do git show "$prune:$f" > "$out/B/$f"; done
rmdir "$out/B/docs/playbooks" "$out/B/tasks"
cp -a "$out/B/." "$out/C/"
rm "$out/C/blog/AGENTS.md"
(cd "$out/C" && find docs -name '*.md' ! -path docs/ios/native-tools.md ! -path docs/ios/ON_DEVICE_TOOLS.md -delete)
