#!/usr/bin/env sh
set -eu

# Opt-in Git pre-push hook: enforces scm-workflow push-check for configured projects.
# Requires DEEPSTACK_ROOT pointing to your DeepStack installation.

if [ -z "${DEEPSTACK_ROOT:-}" ] || [ ! -f "$DEEPSTACK_ROOT/scripts/scm-workflow.mjs" ]; then
  echo "deepstack pre-push: set DEEPSTACK_ROOT to a valid DeepStack checkout/plugin root" >&2
  exit 1
fi

REPO_ROOT="$(git rev-parse --show-toplevel)"
if [ ! -f "$REPO_ROOT/deepstack.config.json" ]; then
  exit 0
fi

exec node "$DEEPSTACK_ROOT/scripts/scm-workflow.mjs" push-check "$REPO_ROOT"
