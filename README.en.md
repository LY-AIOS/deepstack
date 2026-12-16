<div align="center">

# DeepStack

**Think the problem through first, then write as little code as possible — code you can prove.**

[![Release](https://img.shields.io/github/v/release/LY-AIOS/deepstack?label=Release&color=2563eb)](https://github.com/LY-AIOS/deepstack/releases/tag/v0.3.14)
[![npm](https://img.shields.io/npm/v/%40ly-aios%2Fdeepstack?label=npm&color=cb3837)](https://www.npmjs.com/package/@ly-aios/deepstack)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](LICENSE)
[![Node.js ESM](https://img.shields.io/badge/Node.js-ESM%20%C2%B7%20Zero%20Deps-339933.svg)](package.json)

**Language**: [中文](README.md) | **English**

[Quick Start](#-quick-start) · [Workbench & Bridge](#-workbench--cross-host-bridge) · [Capabilities](#-core-capabilities) · [Host Support](#-supported-hosts--verification-boundaries) · [Changelog](CHANGELOG.md) · [Docs](#-documentation)

</div>

---

> [!NOTE]
> DeepStack is a cross-host, evidence-driven engineering governance plugin and deterministic protocol toolkit for coding agents (pure Node.js ESM, zero external dependencies). You invoke a single entry point — `/deepstack` — and the plugin classifies the task and risk tier, then composes only the internal workflows, deterministic quality gates, and verifiable evidence chains that task actually needs. Built on the `pstack` skeleton; see [docs/INSPIRATIONS.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/INSPIRATIONS.md) for inspirations and boundaries.

---

## ✨ What Problems It Solves

| Problem | DeepStack's Engineering Approach |
|---|---|
| **Fragmented commands & workflows** | **Single-entry routing**: `/deepstack` automatically routes investigation, pickup, bug-fix, refactor, feature, delivery, and goal workflows without forcing users to memorize internal skill names. |
| **Unbounded models & self-review** | **Risk tiers & honest degradation**: deterministic preflight assigns `L0 / L1 / L2`; single-model environments explicitly report `SAME_MODEL_REVIEW` / `未确认`, never disguising self-review as independent review. |
| **Unverified "should be fixed" claims** | **Evidence over prose**: unrun checks are marked `UNVERIFIED` / `NOT_CONFIGURED`; commits and reviews must bind to real test runs, staging consistency, and exact-SHA CI evidence. |
| **Concurrent write races & crash loss** | **Recoverable protocols**: cooperative Writer lease per Git `common-dir` (token persisted only as SHA-256 digest) + Task Envelope supporting suspend, handoff, and recovery while rejecting stale receipts. |
| **Cross-host behavior drift** | **Contract & single source of truth**: the 5-field routing contract is enforced verbatim by `check-plugin.mjs`; host capabilities live in [evals/hosts.json](evals/hosts.json). |

---

## 📦 Quick Start

> [!TIP]
> The canonical version is the `version` field in [plugin.json](plugin.json). If a stale version is shown, disable and reinstall; results from a cached old copy may only be recorded as `ROUTER_UNVERIFIED`. Use a temporary or recoverable workspace for initial verification.

<details open>
<summary><b>Pi / Pi-Web (package <code>@ly-aios/deepstack@0.3.14</code>)</b></summary>

1. **Install the official npm package** (includes `pi-package` extension, 14 skills, workbench UI, and cross-host adapters):

```bash
npm install -g @ly-aios/deepstack
```

Or download `ly-aios-deepstack-0.3.14.tgz` from the GitHub Release (with `SHA256SUMS` and the Chinese install guide [docs/INSTALL-v0.3.14.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/INSTALL-v0.3.14.md); the formal tag/release and npm publish require explicit authorization). From 0.3.14 the tarball is self-contained: plugin manifests and Skill-referenced docs ship inside, so `node scripts/check-plugin.mjs` passes in the unpack root (`OK plugin manifests=3 skills=14 route_cases=10`); the v0.3.13 tarball failed there with 12 ERRORs (Issue #36).

2. **Install via source installer** (supports `dev-link` symlink mode and `--mode pinned` immutable build verification):

```bash
node extensions/deepstack-pi/install.mjs --agent-dir <Pi agent dir> --install --source-root <DeepStack repo root>
```

- `dev-link` is the default for local development; use `--mode pinned` for immutable builds (with git-drift and build-manifest verification).
- Preview with `--dry-run` before writing to disk; see [docs/PI-EXTENSION.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/PI-EXTENSION.md) for install, uninstall, rollback, and drift semantics.

</details>

<details>
<summary><b>Claude Code</b></summary>

```text
/plugin marketplace add LY-AIOS/deepstack
/plugin install deepstack@deepstack
```

</details>

<details>
<summary><b>Codex CLI</b></summary>

```text
codex plugin marketplace add LY-AIOS/deepstack
codex plugin add deepstack@deepstack
```

</details>

<details>
<summary><b>ZCode</b></summary>

Add this repository in the plugin marketplace and install `deepstack`, or import via Git URL:

```text
https://github.com/LY-AIOS/deepstack.git
```

</details>

<details>
<summary><b>MiniMax Code</b></summary>

Open **Plugins & Skills → More Create Options → Import from Git Repository**, paste `https://github.com/LY-AIOS/deepstack.git`, and enable the plugin in the management view.

</details>

<details>
<summary><b>Other Agent Skills Hosts</b></summary>

Install `skills/` into the host's skill directory and invoke `/deepstack` (or `$deepstack`). Hosts without skill commands can load [skills/deepstack/SKILL.md](skills/deepstack/SKILL.md) as a project rule entry (routing and quality-gate automation depend on the host).

</details>

---

## 🖥️ Workbench & Cross-Host Bridge

### Pi-Web Engineering Workbench (`/deepstack`)

Running `/deepstack` in Pi-Web claims a right-hand side panel via ADR 0008 `pi-web/v1/claim-ui` (with Pi CLI TUI fallback) and registers the read-only `deepstack_status` tool card. The workbench provides **8 live projection tabs** (Overview, Tasks/Leases, Quality/Acceptance, Recovery Diagnostics, Perf/Search, Advisor/Hive, Remote Bridge, Settings), projecting candidate trees, independent review records, and evidence grades.

### MiniMax Code Console & MCP Gateway (Isolated Lab)

The MiniMax Code adapter provides a read-only engineering console Mini App (`adapters/minimax-code/deepstack-console`) and a cross-host MCP bridge (`adapters/mcp-bridge`):

```bash
# 1. Stage a self-contained plugin package with canonical skills (refuses repo root or ~/.minimax)
node adapters/minimax-code/stage-package.mjs /tmp/deepstack-console-lab

# 2. Start the cross-host gateway with explicit config (no default token; Worker/Advisor/Reviewer roles)
node adapters/mcp-bridge/serve-gateway.mjs --config /path/to/bridge-config.json
```

- **Default Simplified Chinese + English Switch**: UI presentation layers default to Simplified Chinese with persisted locale preference (`.git/deepstack/workbench-prefs.json` for Pi-Web, browser local storage for Mini App). API/MCP tool names, JSON fields, enums, paths, and config keys remain unchanged.
- **Configuration & Permissions**: See [docs/AGENT-BRIDGE-CONFIG.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/AGENT-BRIDGE-CONFIG.md) for role grants, advisor request/answer loop, and error codes.

---

## ⚡ Minimal Example

```text
/deepstack fix the lost-last-row CSV export bug; reproduce first, change local code only, and provide test evidence
```

The model begins its final response with the verbatim **five-field route contract**, then executes with verifiable evidence:

```text
路由器状态：已路由            (routed)
路由：bug-fix                (primary workflow)
模型策略：L0                 (risk tier L0/L1/L2)
降级：无                     (degradation: none)
可用模型：未确认             (available models: unconfirmed)
```

---

## 🧩 Core Capabilities

| Capability | Description |
|---|---|
| **Single-entry routing** | Natural language → `investigation` / `pickup` / `delivery` / `goal` / `bug-fix` / `refactor` / `feature`; probe-only tasks return just the five fields. |
| **Model policy** | Deterministic `L0 / L1 / L2` risk preflight + `budget-sandwich` reasoning preset; explicit degradation on single-model hosts. |
| **Quality gates** | Project-declared entry points only (`scripts` / `Makefile` / `manifest`-authorized commands); nothing auto-installed. |
| **Writer lease** | Cooperative mutual exclusion across one Git `common-dir`; token stored only as SHA-256 digest; human `break` recovery. |
| **Task envelope** | `dispatch → claim → execute → verify → review` event chain, sticky attempts, stale-receipt rejection, bounded `suspend` / `handoff` / `escalate`. |
| **Batch chain runner** | Executes the 8-step delivery chain in one process (`8 → 1` host round-trips), stopping and releasing its lease on failure (see [docs/CHAIN-RUNNER.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/CHAIN-RUNNER.md)). |
| **Advisor & Hive** | Read-only contract, secret stripping, UTF-8 byte truncation, cross-platform `mkdir` exclusive lock, and durable budget ledger (`lib/advisor-contract.mjs` / `lib/advisor-request-registry.mjs`). |
| **Recovery diagnostics** | Separates `stateReadable` / `executionReconciled` / `storageSettled` with evidence-based `next` recovery guidance (never auto-deletes locks). |
| **Conservative search rewrite** | Default-off `grep`/`find` → `rg`/`fd` whitelist rewrite (`lib/search-rewrite.mjs`), rejecting metacharacters and semantic drift. |
| **Parallel protocol (DS-PAR)** | Execution-package binding, workspace vs. integration-right separation, cross-workspace `transfer` relay, and per-capability current-version admission (DS-0310-B). |
| **Goal mode** | Prefers host-native Goal/session recovery; falls back to `.deepstack/goal.md` only when cross-session persistence is explicitly needed. |

---

## 🌐 Supported Hosts & Verification Boundaries

[evals/hosts.json](evals/hosts.json) is the single source of truth for host capabilities (probe protocol: [docs/HOST-CAPABILITIES.md](docs/HOST-CAPABILITIES.md); live records: [docs/HOST-VALIDATION.md](docs/HOST-VALIDATION.md)).

- **Current-version boundary**: no new live host observation was performed for `0.3.14`; every host (including the `0.3.13` isolated-lab `pi-web` observation and the `0.3.13` `minimax-code` observation, both moved to historical) is `HISTORICAL_ONLY`; capabilities without current evidence keep degrading sequentially.
- **Historical evidence never auto-promotes**: parallel admission requires `verifiedAtCurrentVersion=true` and per-capability current-version PASS evidence (DS-0310-B); unconfirmed capabilities degrade sequentially (`DECLINE` from `skill-gate` is expected).
- **4-tier qualification boundary**: Software release is `RELEASED`; OPS experimental consumption follows isolated lab evidence; **OPS production consumption** and **formal Managed** remain `NOT_QUALIFIED` / `OFF`.

---

## 🛡️ Optional Hooks & Security Boundaries

- **Zero third-party dependencies, zero hidden network**: `scripts/` and `lib/` use only `node:*` built-ins and local relative imports; no `fetch`, `eval`, or `shell:true` (enforced by [tests/security-audit.test.mjs](https://github.com/LY-AIOS/deepstack/blob/main/tests/security-audit.test.mjs)).
- **Opt-in hooks**: [scripts/hook-runner.mjs](scripts/hook-runner.mjs) handles `stop-gate`, `pre-commit`, `pre-push`, and opt-in `pre-tool-use` with hard interception of `hooks.protectedPaths` (exit code `2`). Preview: `node scripts/install-hooks.mjs <repo> --claude --git --dry-run`. Details: [docs/HOOKS.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/HOOKS.md).
- **No silent privilege escalation**: `~/.claude`, `~/.codex`, `~/.pi`, `~/.minimax`, and other host-global configs are never modified; commits, pushes, publishing, and persistent-memory changes require explicit authorization.

---

## 📚 Documentation

| Document | Contents |
|---|---|
| [AGENTS.md](https://github.com/LY-AIOS/deepstack/blob/main/AGENTS.md) | Repository invariants, DS-PAR boundaries, and verification requirements |
| [docs/ENGINEERING-GOVERNANCE.md](docs/ENGINEERING-GOVERNANCE.md) | Governance kernel, read-only guards, unimplemented boundaries |
| [docs/MODEL-POLICY.md](docs/MODEL-POLICY.md) | Risk tiers and degradation policy |
| [docs/TASK-ENVELOPE.md](docs/TASK-ENVELOPE.md) | Task envelope protocol, lease binding, and recovery manual |
| [docs/CHAIN-RUNNER.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/CHAIN-RUNNER.md) | Governance batch chain runner: usage, boundaries, durability modes |
| [docs/GOAL-MODE.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/GOAL-MODE.md) | Goal mode and fallback checkpoints |
| [docs/PI-EXTENSION.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/PI-EXTENSION.md) | Optional Pi / Pi-Web extension install, config, and rollback guide |
| [docs/AGENT-BRIDGE-CONFIG.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/AGENT-BRIDGE-CONFIG.md) | Cross-host bridge config, role grants, Mini App & advisor loop |
| [docs/HOST-ACCEPTANCE.md](docs/HOST-ACCEPTANCE.md) | Host acceptance workflow and evidence import |
| [docs/HOST-CAPABILITIES.md](docs/HOST-CAPABILITIES.md) | Host capability probing protocol |
| [docs/COMPATIBILITY.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/COMPATIBILITY.md) | 0.3.8 ↔ 0.3.13/0.3.14 cross-version boundaries (`.tx.lock`, relay, circuit breakers, MCP gateway tracking) |
| [docs/INSTALL-v0.3.14.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/INSTALL-v0.3.14.md) | v0.3.14 Chinese install guide and artifact verification |
| [docs/VERIFICATION.md](docs/VERIFICATION.md) | Offline verification contract: source-development gate vs public artifact gate |
| [docs/INSPIRATIONS.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/INSPIRATIONS.md) | Design inspirations and implementation boundaries |
| [CHANGELOG.md](CHANGELOG.md) | Full version history |

---

## 🧪 Verification & Contributing

Recommended cross-platform entry point:

```bash
node scripts/verify.mjs
```

Full offline gates:

```bash
node --test tests/*.test.mjs
node scripts/check-plugin.mjs
node scripts/offline-bench.mjs --markdown
node scripts/host-acceptance.mjs suite
```

Public distribution artifact gate (real `npm pack` -> clean-directory unpack; also run in CI):

```bash
node scripts/release-artifact.mjs
```

`verify` is the source-development gate (requires `tests/`, `fixtures/` and CI workflows that are not shipped; inside an installed package it exits 2 with `SOURCE_REPOSITORY_ONLY`). `release-artifact` verifies the public artifact itself: unpack-root `check-plugin`, Skill/doc reference closure, simulated host registration for the Pi-Web extension and 14 Skills (not a real host process), MiniMax Code staging (including the 7-file docs closure and reference validation) and runtime deps, packaged CLI behavior, manifest/hash/secret scan and zero-dependency import closure. Evidence levels for actual host loading vs real model tasks are defined in `docs/VERIFICATION.md`. Contributions must preserve zero external dependencies and honest evidence reporting; version bumps must keep all release manifests in sync (`check-plugin.mjs` blocks drift).

---

## License

[MIT](LICENSE)
