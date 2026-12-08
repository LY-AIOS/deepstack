# AGENTS.md — DeepStack

DeepStack is a cross-host engineering workflow plugin and deterministic governance toolkit written in pure Node.js ESM (`.mjs`) with zero external npm dependencies.

## Repository Layout

- `skills/` — Agent Skills; `skills/deepstack/SKILL.md` is the single user-facing router, with supporting references loaded on demand.
- `scripts/` — deterministic CLI entry points; `lib/` — pure Node.js ESM libraries backing them.
- `evals/` — routing/model fixtures and `evals/hosts.json`, the single source of truth for host capabilities.
- `tests/` — `node:test` suites; `templates/hooks/` — opt-in hooks (never auto-installed); `docs/` — architecture, contracts, and evidence.

## Verification

Run `node scripts/verify.mjs`. It runs the entire `tests/` suite, `check-plugin`, host negative checks and fixtures, quality-gate/readonly-guard/goal-state suites, and the Windows CI test-list drift check. Report actual output before claiming completion.

## Enforced Invariants

These are enforced by code; do not restate or weaken them:

- Zero external dependencies, hidden network, shell, or dynamic execution: `tests/security-audit.test.mjs` (static tripwires, not a sandbox).
- Router 5-field block, route vocabulary, skill byte budgets, manifest/version coherence: `scripts/check-plugin.mjs`.
- Full offline suite and CI test-list drift: `scripts/verify.mjs`.
- Acceptance-defining files, including this file, are protected from silent modification: `lib/review-evidence.mjs`.

## Boundaries

- **Honest evidence**: never fabricate live host results, set `ciAsserts: true` on `manualObservations`, or claim an unexecuted gate passed. Current status is in `evals/hosts.json`; `HISTORICAL_ONLY` is not current evidence.
- **Opt-in**: never auto-install Git/host hooks or mutate `~/.claude`, `~/.codex`, `~/.pi`, or external project Authorities without explicit authorization.
- **Scope**: DeepStack is a protocol/toolkit, never a distributed scheduler or a second project authority. Parallelism uses the Writer lease + Task Envelope; implementation and remaining targets are in `docs/TASK-ENVELOPE.md` and `tests/ds-par.test.mjs`. This repository stays free of downstream project internals (networks, credentials, private contracts, server paths, raw run records).
