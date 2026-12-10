#!/usr/bin/env bash
# Daily: bring main up to upstream, rebase inhouse on top, typecheck, run the vitest files
# affected by our diff against main (vitest --changed main), push. Stops on conflict and says so.
# Upstream CI covers upstream's own changes. The whole suite (~3.5 h here) is inhouse/full-test.sh,
# which gates release.sh. Logs: inhouse/logs/<step>.log
# Before the rebase it writes the automation-changes report (inhouse/automation-changes.py) and stops until you
# have read it: READ_UPSTREAM=<version it names> inhouse/sync-upstream.sh
# INHOUSE_BRANCH=inhouse-beta rebases that branch onto upstream/main and pushes only it; main and inhouse stay as they are.
set -euo pipefail
export PATH=$HOME/.local/bin:$PATH NODE_OPTIONS=--max-old-space-size=8192
cd "$(dirname "$0")/.."
export INHOUSE_BRANCH=${INHOUSE_BRANCH:-inhouse}
BRANCH=$INHOUSE_BRANCH
BASE=main; [ "$BRANCH" = inhouse ] || BASE=upstream/main
LOG=inhouse/logs; mkdir -p "$LOG"
if [ -n "$(git status --porcelain)" ]; then echo "working tree not clean; commit or stash first" >&2; exit 2; fi
git fetch -q upstream --tags
from=$(git describe --tags --abbrev=0 --match 'v*' "$(git merge-base "$BRANCH" upstream/main)")
to=$(git describe --tags --match 'v*' upstream/main)
if [ "$from" != "$to" ] && [ "${READ_UPSTREAM:-}" != "$to" ]; then
  python3 -I inhouse/automation-changes.py "$from" "$to" >/dev/null
  echo "Upstream $from -> $to. Read inhouse/logs/automation-changes-$from-$to.md (sections 1-3: limits, automation" >&2
  echo "limits, provider terms), decide on anything that would stop a Craven or 8zero8 job, then run:" >&2
  echo "  READ_UPSTREAM=$to INHOUSE_BRANCH=$BRANCH inhouse/sync-upstream.sh" >&2; exit 5
fi
if [ "$BRANCH" = inhouse ]; then git checkout -q main && git merge -q --ff-only upstream/main; fi
git checkout -q "$BRANCH"
before=$(git rev-parse --short HEAD)
if ! git rebase -q "$BASE"; then
  echo "REBASE CONFLICT: fix the files, git add, git rebase --continue (or git rebase --abort)" >&2; exit 3
fi
echo "$BRANCH: $before -> $(git rev-parse --short HEAD) on upstream $(git rev-parse --short "$BASE") (v$(node -p 'require("./package.json").version'))"
step() {
  local name=$1; shift
  if "$@" >"$LOG/$name.log" 2>&1; then echo "ok   $name"
  else echo "FAIL $name  (full log: $LOG/$name.log)"; grep -E "FAIL|Error|failed" "$LOG/$name.log" | head -n 30; tail -n 15 "$LOG/$name.log"; exit 1; fi
}
step install       pnpm install --frozen-lockfile
step typecheck     pnpm typecheck
step changed-tests pnpm vitest run --changed "$BASE" --reporter=dot
if [ "$BRANCH" = inhouse ]; then push=(main inhouse); else push=("$BRANCH"); fi
git push -q origin "${push[@]}" --force-with-lease && echo "pushed ${push[*]} to the fork" || { echo "push FAILED" >&2; exit 4; }
