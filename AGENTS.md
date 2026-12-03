# AGENTS.md — DeepStack

DeepStack is a cross-host engineering workflow plugin and deterministic governance toolkit written in pure Node.js ESM (`.mjs`) with zero external npm dependencies.

## Repository Layout

- `skills/` — Agent Skills (`skills/deepstack/SKILL.md` is the single user-facing router; `skills/deepstack/playbooks/` and `skills/deepstack/references/` are loaded on demand).
- `scripts/` — Deterministic CLI entry points (`verify.mjs`, `check-plugin.mjs`, `model-policy.mjs`, `project-doctor.mjs`, `quality-gate.mjs`, `scm-workflow.mjs`, `writer-lease.mjs`, `staged-check.mjs`, `review-evidence.mjs`, `ci-evidence.mjs`, `readonly-guard.mjs`, `route-adjudicate.mjs`, `host-acceptance.mjs`, `agent-preflight.mjs`, `goal-state.mjs`, `hook-runner.mjs`, `install-hooks.mjs`, `issue-governance.mjs`, `offline-bench.mjs`).
- `lib/` — Pure Node.js ESM libraries backing `scripts/`.
- `evals/` — Routing cases, model policy fixtures, and `evals/hosts.json` (single source of truth for host capabilities).
- `tests/` — Built-in `node:test` suites covering governance, gates, host acceptance, concurrency/crash counterexamples, and static security auditing. `verify.mjs` enumerates this directory; the Windows CI job keeps an explicit list that `verify` checks for drift.
- `templates/hooks/` — Opt-in Claude Code and Git hook adapters (never auto-installed).
- `docs/` — Architecture, capability probing, hook setup, verification contracts, upstream research, and the orchestration decision record.

## Verification Requirements

Run both offline gates after any edit and report actual results before claiming completion:

```bash
node scripts/verify.mjs
node --test tests/*.test.mjs
```

## Engineering & Security Invariants

1. **Zero external dependencies**: Files in `scripts/` and `lib/` may only import `node:*` built-ins and local relative modules (`./` or `../`). Never add third-party packages or root `node_modules`.
2. **Zero hidden network or shell execution**: Never use `node:http`, `node:https`, `node:net`, `node:dgram`, `node:tls`, `node:dns`, `fetch()`, `WebSocket`, `eval()`, `new Function()`, `createRequire`, `process.getBuiltinModule`, `node:worker_threads`, any `shell:` option other than `false`, `exec()`, or `execSync()` in `scripts/` or `lib/`. External VCS calls go exclusively through explicit `git` / `gh` invocations with `shell: false`; `tests/security-audit.test.mjs` enforces these patterns as static tripwires (not a sandbox).
3. **5-field route output contract**: Changes to `skills/deepstack/SKILL.md` must preserve the verbatim 5-field block (`路由器状态`, `路由`, `模型策略`, `降级`, `可用模型`), its enum vocabularies, and the progressive disclosure budgets (`skills/deepstack/SKILL.md` <= 5632 bytes, `skills/goal/SKILL.md` <= 2200 bytes); `check-plugin.mjs` enforces all three.
4. **Honest capability & CI claims**: Never fabricate live host results, set `ciAsserts: true` on `manualObservations` in `evals/hosts.json`, or claim unexecuted gates passed.
5. **Opt-in boundaries**: Never auto-install Git/host hooks or mutate `~/.claude`, `~/.codex`, `~/.pi`, or external project Authorities without explicit authorization.

## Multi-Executor Parallelism (DS-PAR, 2026-12-03)

Parallel capability is expressed through the existing Writer lease + Task Envelope protocols; DeepStack remains a protocol/toolkit, never a distributed scheduler or a second project authority.

- Multi-executor identity and authorization boundaries, workspace-vs-integration-right separation, cross-workspace handoff and evidence verification, and current-version host parallel-capability verification are compiled as tracked issues (DS-PAR series). Design targets must not be claimed as implemented capabilities anywhere.
- Host parallel admission requires per-capability current-version PASS evidence (DS-0310-B); unconfirmed capabilities degrade to sequential execution.
- This repository stays free of any single downstream project's internals: networks, credentials, private contracts, server paths, and raw run records never enter this public repo.
