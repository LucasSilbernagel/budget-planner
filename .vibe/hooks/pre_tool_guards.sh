#!/usr/bin/env bash
# Runs the danube credential guard and the prod soft-deny against a Vibe
# pre_tool payload (shape matches: tool_input.command). Exit 2 blocks the call
# with the reason on stderr; exit 0 allows. Fails closed only when the payload
# mentions danube, so a missing python3 cannot brick every Bash call.
set -uo pipefail

payload=$(cat)
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if ! command -v python3 >/dev/null 2>&1; then
  if printf '%s' "$payload" | grep -q 'danube'; then
    printf 'BLOCKED: the danube guards cannot run (missing python3) and this command mentions `danube`.\n' >&2
    exit 2
  fi
  exit 0
fi

printf '%s' "$payload" | python3 "$here/danube_guard.py" || exit $?
printf '%s' "$payload" | python3 "$here/danube_prod_guard.py" || exit $?
exit 0
