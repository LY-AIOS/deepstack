#!/usr/bin/env sh
set -eu

# Opt-in Claude Code Stop hook adapter forwarding to cross-platform hook-runner.mjs.
SCRIPT_DIR="$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)"
DEEPSTACK_ROOT="${DEEPSTACK_ROOT:-$(CDPATH= cd -- "$SCRIPT_DIR/../.." && pwd)}"

if [ ! -f "$DEEPSTACK_ROOT/scripts/hook-runner.mjs" ]; then
  echo "deepstack stop-gate: hook-runner.mjs not found under DEEPSTACK_ROOT=$DEEPSTACK_ROOT" >&2
  exit 1
fi

exec node "$DEEPSTACK_ROOT/scripts/hook-runner.mjs" stop-gate --compact
