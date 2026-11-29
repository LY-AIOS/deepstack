#!/usr/bin/env sh
set -eu

# Opt-in Git pre-commit hook: verifies Git index matches worktree before commit.
# Requires DEEPSTACK_ROOT pointing to your DeepStack installation.

if [ -z "${DEEPSTACK_ROOT:-}" ] || [ ! -f "$DEEPSTACK_ROOT/scripts/staged-check.mjs" ]; then
  echo "deepstack pre-commit: set DEEPSTACK_ROOT to a valid DeepStack checkout/plugin root" >&2
  exit 1
fi

REPO_ROOT="$(git rev-parse --show-toplevel)"
exec node "$DEEPSTACK_ROOT/scripts/staged-check.mjs" inspect "$REPO_ROOT"
