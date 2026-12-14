# DeepStack v0.3.13 — Phase 2 Reconciliation & Readiness Audit (2026-12-14)

## 1. Executive Summary & Four-Tier Qualification Verdict

- **Candidate Branch**: `feat/v0.3.13-g0-g4` (forked from `main@c7034a1a2c1247e0f57a3a9f450b0e8d9f27b2a9`, `v0.3.12`)
- **Host / Runtime Environment**: macOS `arm64`, Node.js `v26.13.0`, `@agegr/pi-web@0.22.2` (isolated `/tmp` lab), `pi` CLI `1.9.1`, MiniMax Code Desktop `3.1.26` (`mcode-tools@0.0.6`), Claude Code `2.1.345`.

| Qualification Tier | Verdict | Notes |
| --- | --- | --- |
| 1. Software Release Candidate (`v0.3.13`) | **READY_FOR_REVIEW** | All offline gates, dual-tarball closure, isolated Pi-Web `0.22.2` Playwright + MCP/MiniApp E2E, live non-Codex Advisor, and P0 drills pass; awaits independent external Reviewer & final user tag/publish authorization. |
| 2. OPS Pinned Experimental Consumption | **QUALIFIED_EXPERIMENTAL** | Isolated `ops-piweb-gateway.mjs` + `sdk-client.mjs` + `mcp-stdio-server.mjs` verified against `@agegr/pi-web@0.22.2`; `.90` VM live cutover remains `NOT_RUN` (OPS-owned). |
| 3. OPS Pinned Production Consumption | **NOT_QUALIFIED** | Production `.90`/`.93` trust root, formal ledger, and production deployment are out of 0.3.13 software scope (`NOT_RUN` / OPS-gated). |
| 4. Formal Managed Production Operation | **NOT_QUALIFIED (OFF)** | `DEEPSTACK_MANAGED_EXPERIMENTAL` remains opt-in experimental and disabled by default; cannot be enabled from UI. |

---

## 2. G0–G4 Full Reconciliation Matrix

| Stage | Scope | Verdict | Concrete Evidence & Honest Boundaries |
| --- | --- | --- | --- |
| **G0** | Post-release truth, 4-tier qualification separation, `AGENTS.md`, `plugin.json`, `package.json`, dual tarball closure | **PASS** | `docs/V0.3.13-CHARTER.md`, `docs/reviews/2026-12-11-v0312-release-qualification.md`, `scripts/check-plugin.mjs` (`OK plugin manifests=3 skills=14 route_cases=10`), `tests/v0313-joint-bridge-and-drills.test.mjs` (both `deepstack-0.3.13.tgz` and `@deepstack/pi-extension-0.3.13.tgz` load without `ERR_MODULE_NOT_FOUND`; `core-loader.js` fails closed when standalone). `private: true` preserved; no unauthorized `npm publish`. |
| **G1-A** | Current-version host matrix (`evals/hosts.json`) | **PARTIAL** | `pi-web@0.22.2` (`PARTIAL_CURRENT`, isolated Playwright + MCP lab), `minimax-code@3.1.26` (`PARTIAL_CURRENT`, isolated staging + MiniApp Node runtime + MCP stdio). `pi-agent`, `claude-code`, `zcode`, `antigravity` remain `HISTORICAL_ONLY`; `codex-cli` remains `HISTORICAL_ONLY` / `NOT_RUN` (Codex quota untouched). `parallel-agents` & `isolated-workspace` remain `unknown` (`SEQUENTIAL_FALLBACK`) across all hosts. |
| **G1-B** | Pi-Web ADR 0008 right-panel `/deepstack` workbench (`8` tabs, `zh-CN`/`en`, light/dark, `onMessage` authz, reload/isolation) | **PASS** | `extensions/deepstack-pi/{index.js,lib/workbench-state.js,web/workbench.js,web/tool-card.js}`, `docs/evidence/v0.3.13/piweb-workbench-audit.json`, `docs/evidence/v0.3.13/screenshots/piweb-workbench-tasks-remote.png`. Verified real `.deepstack/` task/lease/remote/review projection, budget/mode persistence, and fail-closed rejection of forged `enable-managed`/`break-lease`/`exec-shell` UI messages (`rejectedUiMessages`). |
| **G1-C** | Read-only Advisor (`off`/`manual`/`bounded-auto`, `proactive: false` default) & bounded sequential Hive | **PASS** | `lib/advisor-contract.mjs`, `adapters/mcp-bridge/advisor-runner.mjs`, `docs/evidence/v0.3.13/advisor-hive-verification.json`. Verified live non-Codex model (`pi` / `magpie` / `minimax-code/MiniMax-M3.1-Flash`, `27.2s`, secrets redacted, `readOnlyVerified: true`), sequential `Coordinator -> Worker -> Advisor -> Tester -> Independent Reviewer` flow, and counterexamples (Codex blocked, self-review `independence-unsupported`, budget exhaustion at 4, depth=1 recursion, proactive disabled). Auto-parallel Hive remains disabled (`NOT_RUN`). |
| **G1-D** | Cross-host MCP / SDK Agent Bridge (`10` tools, idempotency, SSE/cursor, disconnect/reconnect) | **PASS (Isolated Lab)** / **NOT_RUN (.90 VM)** | `lib/agent-bridge.mjs`, `adapters/mcp-bridge/{ops-piweb-gateway.mjs,sdk-client.mjs,mcp-stdio-server.mjs}`, `docs/evidence/v0.3.13/mcp-joint-closed-loop.json`. Verified Mac `zcode` + `minimax-code` + `reviewer` MCP stdio clients against real `@agegr/pi-web@0.22.2` (`task-joint-0313`, `requestId` deduplication, UI advisor queue -> Mac answer -> `review_submit`, kill/reconnect cursor continuity, stale-attempt `409`, `arbitrary_shell` `400`). `.90` production VM deployment/cutover is `NOT_RUN` (OPS-gated). |
| **G1-E** | MiniMax Code `3.1.26` Plugin & MiniApp (`deepstack-console`, single-authority `skills/`) | **PASS (Isolated Lab)** | `adapters/minimax-code/deepstack-console/`, `adapters/minimax-code/stage-package.mjs`, `docs/evidence/v0.3.13/minimax-code-verification.json`, `docs/evidence/v0.3.13/screenshots/minimax-miniapp-console.png`. Verified `start(context)` loopback HTTP + `<2s` `dispose()`, 14 canonical skills staged without git duplication, 10-tool MCP stdio client, and `0.3.13 -> 0.3.12 -> 0.3.13 -> uninstall` in `/tmp` without mutating `/Users/pwl/.minimax`. |
| **G2** | P0 Reliability & Recovery Drills + K01–K04 Runtime Closure | **PASS** | `lib/recovery-diagnostics.mjs` (3-state `stateReadable`/`executionReconciled`/`storageSettled`), `docs/evidence/v0.3.13/p0-reliability-drills.json`, `tests/v0313-joint-bridge-and-drills.test.mjs`, and `docs/evidence/v0.3.12-d4-d5/k01-k04-closure-evidence.json` rebound to final `0.3.13` runtime commit. Verified SIGKILL child, residual `.tx.lock` + dead holder without auto-lock deletion, corrupted `review-evidence.json` fail-closed, legal T3 recovery, stale/out-of-order events, and upgrade/rollback. |
| **G3 / G3-B** | Performance Percentiles & Conservative Search Rewrite (`--hidden --no-ignore`) | **PASS** | `lib/perf-metrics.mjs`, `lib/search-rewrite.mjs` (default-OFF, exact `--hidden --no-ignore` semantics, `0` omissions vs `grep`/`find`), `docs/evidence/v0.3.13/g3-performance-baseline.json` (`benchChainP50Ms: 88.61`, `recoveryP50Ms: 200.83`, `piWebRoundtripMs.p50Ms: 2.34`, `grepExactOmissions: 0`; opaque LLM stream OS kernel `gitProcessCount` marked `UNKNOWN`). |
| **G4** | Final Candidate & Release Gates | **PENDING_CI_AND_REVIEW** | Local 5 gates (`verify.mjs`, `node --test`, `check-plugin.mjs`, `offline-bench.mjs`, `git diff --check`) + K01–K04 closure rebind + 4-platform GitHub Actions exact-SHA CI executed after final commit; formal Tag/Release/NPM publish await user authorization. |

---

## 3. Archived Out-of-Scope Long-Term Items (Not in v0.3.13)

- Automatic multi-host parallel Hive scheduler and cross-host distributed lock manager.
- `.90` / `.93` production trust root, signing keys, formal ledger, and Managed production cutover (owned by `AIOS-OPS`).
- Automated `grep`/`find` shell rewriting enabled by default (kept default-OFF opt-in).
