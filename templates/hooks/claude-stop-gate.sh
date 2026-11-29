#!/usr/bin/env sh
set -eu

# Opt-in Claude Code Stop hook adapter.
# Never blocks non-git directories or sessions with no staged changes.

SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
DEEPSTACK_ROOT="${DEEPSTACK_ROOT:-$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)}"

REPO_ROOT="$(git rev-parse --show-toplevel 2>/dev/null || true)"
if [ -z "$REPO_ROOT" ]; then
  exit 0
fi

# Clean or read-only sessions with no staged changes exit cleanly.
if git -C "$REPO_ROOT" diff --cached --quiet -- 2>/dev/null; then
  exit 0
fi

if [ ! -f "$DEEPSTACK_ROOT/scripts/staged-check.mjs" ]; then
  echo "deepstack stop-gate: staged-check.mjs not found under DEEPSTACK_ROOT=$DEEPSTACK_ROOT" >&2
  exit 1
fi

exec node "$DEEPSTACK_ROOT/scripts/staged-check.mjs" inspect "$REPO_ROOT"
