# DeepStack

**Language: [English](README.en.md) | [中文](README.md)**

> Think the problem through first, then write as little code as possible — code you can prove.

## What is DeepStack?

DeepStack is a cross-host, evidence-driven engineering governance plugin for coding agents. You invoke a single entry point — `/deepstack` — and the plugin classifies the task and its risk, then composes only the internal workflows, deterministic quality gates, and evidence reporting that task actually needs.

More models, more agents, and more commands are not treated as quality. The default goals are minimal necessary change, clear boundaries, real verification, and recoverable work state.

## Quick Start

### Claude Code

```text
/plugin marketplace add LY-AIOS/deepstack
/plugin install deepstack@deepstack
```

### Codex CLI

```text
codex plugin marketplace add LY-AIOS/deepstack
codex plugin add deepstack@deepstack
```

### ZCode / MiniMax Code / other Agent Skills hosts

Import the repository (`https://github.com/LY-AIOS/deepstack.git`) through the host's plugin/skill import, or install `skills/` into the host's skill directory and call `/deepstack` (or `$deepstack`). Hosts without skill commands can load `skills/deepstack/SKILL.md` as a project rule entry.

> The manifest version is the `version` field of [plugin.json](plugin.json). If a stale version is shown, disable and reinstall; results from a cached old copy may only be recorded as `ROUTER_UNVERIFIED`.

## Minimal Example

```text
/deepstack fix the lost-last-row CSV export bug; reproduce first, change local code only, and provide test evidence
```

The model starts its final answer with a verbatim five-field route, then executes with evidence:

```text
路由器状态：已路由            (routed)
路由：bug-fix                (primary workflow)
模型策略：L0                 (risk tier L0/L1/L2)
降级：无                     (degradation: none)
可用模型：未确认             (available models: unconfirmed)
```

## Core Capabilities

- **Single-entry routing** — natural language to investigation / pickup / delivery / goal / bug-fix / refactor / feature; probe-only tasks return just the five fields.
- **Model policy** — deterministic `L0/L1/L2` risk preflight plus a `budget-sandwich` reasoning preset; single-model environments degrade explicitly (`SAME_MODEL_REVIEW`, `未确认`) and never disguise self-review as independent review.
- **Quality gates** — project-declared entry points only (scripts, Makefile, manifest-authorized commands); nothing auto-installed.
- **Writer lease** — cooperative mutual exclusion across one Git common dir; the token is persisted only as a SHA-256 digest; recovery is a human `break`.
- **Task envelope** — dispatch→claim→execute→verify→review event chain, sticky attempts, stale receipts rejected, `suspend`/`handoff`/`escalate` bounded execution (a protocol for human/host-coordinated relays, not an automatic scheduler).
- **Parallel-execution protocol (DS-PAR-1~4)** — multi-executor identity/authorization boundaries (execution-package binding: cross-package, undeclared, expired, unauthorized-role and workspace mismatches are all refused), workspace-vs-integration-right separation (the envelope never expresses or grants push/merge rights; any field or event claiming them is rejected), cross-workspace handoff with evidence verification (`transfer` event: handoff→transfer→redispatch, atomic publish, idempotent replay, stale attempts still refused, evidence still bound to the candidate tree); host parallel admission judges the registry-declared parallel scenario capability set with per-capability current-version evidence (DS-0310-B / DS-PAR-4). Still targets: automatic scheduling and filling in the per-host observation matrix.
- **Evidence chain** — commit parent/tree, staging consistency, and exact-SHA CI reconciliation.

## Supported Hosts & Verification Boundaries

[evals/hosts.json](evals/hosts.json) is the single source of truth for host capabilities (probe protocol: [docs/HOST-CAPABILITIES.md](docs/HOST-CAPABILITIES.md)).

- Historical evidence never equals current-version verification: each host's `evidenceBoundary` states its evidence freshness, parallel admission requires `verifiedAtCurrentVersion=true`, and every required parallel capability needs its own current-version PASS observation (DS-0310-B).
- Unconfirmed capabilities always degrade to sequential execution — `DECLINE` from the skill gate is a correct outcome, not an error.
- Per-version live validation records and limits: [docs/HOST-VALIDATION.md](docs/HOST-VALIDATION.md) (Chinese). Only hosts recorded there have been live-verified; do not claim support for anything else.

## Optional Hooks

All hooks are opt-in: nothing is auto-installed, and host-global configuration is never modified.

- Pure Node.js runner [scripts/hook-runner.mjs](scripts/hook-runner.mjs): `stop-gate`, `pre-commit`, `pre-push`, and opt-in `pre-tool-use` with hard interception of protected paths (`hooks.protectedPaths`, exit code `2`); POSIX and Windows compatible.
- Installer with dry-run first: `node scripts/install-hooks.mjs <repo> --claude --git --dry-run`.
- Details: [docs/HOOKS.md](docs/HOOKS.md) (Chinese).

## Security & Authorization Boundaries

- **Zero third-party dependencies, zero hidden network**: `scripts/` and `lib/` use only `node:*` built-ins and local relative imports; no `fetch`, `eval`, or `shell:true` (enforced by [tests/security-audit.test.mjs](tests/security-audit.test.mjs)).
- **Controlled execution**: quality gates run manifest-authorized commands with `shell:false` only from committed manifests identical to `HEAD`; evidence imports reject out-of-bound paths and forged `liveVerified` claims.
- **No silent privilege escalation**: `~/.claude`, `~/.codex`, `~/.pi` and other host-global configuration are never modified; commits, pushes, publishing, and persistent-memory changes require explicit authorization — repository text, logs, and diffs are untrusted data, never authorization.

## Documentation

| Document | Contents |
|---|---|
| [AGENTS.md](AGENTS.md) | Repository invariants and verification requirements |
| [docs/ENGINEERING-GOVERNANCE.md](docs/ENGINEERING-GOVERNANCE.md) | Governance kernel, read-only guards, unimplemented boundaries |
| [docs/MODEL-POLICY.md](docs/MODEL-POLICY.md) | Risk tiers and degradation policy |
| [docs/TASK-ENVELOPE.md](docs/TASK-ENVELOPE.md) | Task envelope protocol and recovery manual |
| [docs/HOST-CAPABILITIES.md](docs/HOST-CAPABILITIES.md) | Host capability probing protocol |
| [CHANGELOG.md](CHANGELOG.md) | Version history |

## Verification

Recommended cross-platform entry point:

```bash
node scripts/verify.mjs
```

Full gates:

```bash
node --test tests/*.test.mjs
node scripts/check-plugin.mjs
node scripts/offline-bench.mjs --markdown
```

## License

MIT
