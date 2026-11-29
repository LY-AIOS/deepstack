#!/usr/bin/env sh
set -eu

# Opt-in Git pre-push hook forwarding to cross-platform hook-runner.mjs.
if [ -z "${DEEPSTACK_ROOT:-}" ] || [ ! -f "$DEEPSTACK_ROOT/scripts/hook-runner.mjs" ]; then
  echo "deepstack pre-push: set DEEPSTACK_ROOT to a valid DeepStack checkout/plugin root" >&2
  exit 1
fi

exec node "$DEEPSTACK_ROOT/scripts/hook-runner.mjs" pre-push --compact -- "$@"
