# DeepStack v0.3.13 — Phase 2 Reconciliation & Readiness Audit (2026-12-14)

## 1. Executive Summary & Four-Tier Qualification Verdict

- **Candidate Branch**: `feat/v0.3.13-g0-g4` (forked from `main@c7034a1a2c1247e0f57a3a9f450b0e8d9f27b2a9`, `v0.3.12`)
- **Host / Runtime Environment**: macOS `arm64`, Node.js `v26.13.0`, `@agegr/pi-web@0.22.2` (isolated `/tmp` lab), `pi` CLI `1.9.1`, MiniMax Code Desktop `3.1.26` (`mcode-tools@0.0.6`), Claude Code `2.1.345`.

| Qualification Tier | Verdict | Notes |
| --- | --- | --- |
| 1. Software Release Candidate (`v0.3.13`) | **NOT_READY_FOR_RELEASE** | Code, gates, four-environment exact-SHA CI and two independent reviews pass. Release is blocked only by §8's real-host end-to-end acceptance (R2-03 BLOCKED: no operable install/MCP interface on ZCode or MiniMax Code), R2-04's closed loop (needs a second host; `pi` cannot start here), and R2-01A's post-R1 re-run. |
| 2. OPS Pinned Experimental Consumption | **QUALIFIED_EXPERIMENTAL** | Isolated `ops-piweb-gateway.mjs` + `sdk-client.mjs` + `mcp-stdio-server.mjs` verified against `@agegr/pi-web@0.22.2`; `.90` VM live cutover remains `NOT_RUN` (OPS-owned). |
| 3. OPS Pinned Production Consumption | **NOT_QUALIFIED** | Production `.90`/`.93` trust root, formal ledger, and production deployment are out of 0.3.13 software scope (`NOT_RUN` / OPS-gated). |
| 4. Formal Managed Production Operation | **NOT_QUALIFIED (OFF)** | `DEEPSTACK_MANAGED_EXPERIMENTAL` remains opt-in experimental and disabled by default; cannot be enabled from UI. |

---

## 2. Current Status Index (R2, updated 2026-12-14)

> 本节为当前真值索引；§3 矩阵保留撰写时点结论。矩阵中的 PASS（含 Isolated Lab）只证明隔离环境验证成立，不构成产品化或真实宿主验收结论。按 PR #34 审计与 R2 指令：真实 ZCode MCP client 与真实 MiniMax Code Plugin（§9 items 1–4、9–10）为 **NOT_RUN**；G1-B/C/D/E 产品化与 G3 搜索等价（§7/§8/§12）为 **NOT_STARTED**。

- **当前候选**：分支 `feat/v0.3.13-g0-g4`；K01–K04 闭包证据绑定候选 `331b0e6`（tree `8f210d85…`、构建 manifest `4575e3f7…`、82 制品，含 `adapters/` 产品面；重绑提交 `543c868`，由 D-01 修复引起）。最终候选以四环境 exact-SHA CI 全绿的 head 为准。
- **R2-01 正确性整改**（均已提交并本地实测）：
  - R2-01A 脚本修正 `94b08ac`；**真实重跑待补**（沙盒阻断 unlink/rename：npm 缓存重定向到可写目录后 `_cacache/tmp` 仍 EPERM，2026-12-14 实测无效；须真实通道重跑）。
  - R2-01B reviewer 证据绑定候选 sha+tree：`ef61ae6`。
  - R2-01C workbench 绑定真实 bridge 会话 + review 证据合同：`6c056e1`（证据重绑 `60b945d`）。
  - R2-01D 七场景核验与两项 §2D 双派发缺陷修复：`3988855`/`df894c6`（反例）+ `1ce3479`（修复）——信封重放门控，重放时快照存在则返回既有状态（`deduplicated:true`），快照丢失则 fail-closed 409 `task-already-dispatched-unconfirmed` 并给出对账提示；相关测试改为断言正确行为，6/6 通过，五个网关测试文件零回归。
  - R2-01E `adapters/` 并入构建 manifest 闭包：`a6419b1`（证据重绑 `b7af91d`）；d4-d5-kit 4/4、managed-auth 6/6、全仓无旧哈希残留。
- **R2-05 可靠性补验 + 搜索核验**（沙盒实测完成）：六项补验 `tests/v0313-r2-05-reliability-verification.test.mjs` 5/5——真实持租执行者 SIGKILL 中断、真实写入中断（残留即证据、escalation 为唯一诚实出口）、真实 Bridge 进程崩溃后重启重放（回执去重、stub 发送数不变）、零删锁的 release/handoff/redispatch/重新领取全链、真实 v0.3.12 制品（git tag 抽取）读写 HEAD 状态 + 外来 schema 事件明确拒绝；未用任何禁止模式（无关 setInterval 代理、直接删锁）。搜索八项核验 `tests/v0313-r2-05-search-verification.test.mjs` 8/8，据此 `lib/search-rewrite.mjs` 五处保守修正（`-h`→`--no-filename`、stdin/无路径 DECLINE、非递归 DECLINE、find 收窄至字面 `-name`+`-type f`、`-H` 文件名等价），`extensions/deepstack-pi` 接入 rg/fd 可用性探测（无工具宿主 fail-closed）。发现并修复真实库缺陷：`lib/recovery-diagnostics.mjs` 以不存在的 `ok` 字段判读，健康信封被误报 `stateReadable=false`。搜索性能一次性实测（真实语料 5 轮交替）：grep→rg 约 3 倍且输出字节一致，find→fd 收益可忽略；自动转换保持默认关闭。证据：`docs/evidence/v0.3.13/r2-05-reliability-verification.r2.json`、`r2-05-search-verification.r2.json`。
- **已完成**：R2-02 Pi-Web 产品化 + 真实浏览器验证（含 D-01 修复：`331b0e6` 修复 + `543c868` 重绑 K01–K04 闭包证据 + `19913e8` 证据文档；单元红绿 + 真实 pi-web 双 claim 证据见 `docs/evidence/v0.3.13/r2-02-d01-remediation.json`）。
- **BLOCKED（宿主无可操作接口）**：R2-03 真实 ZCode / MiniMax Code 宿主验收 —— 实测 ZCode 无 mcpServers 配置面、无 CLI；MiniMax Code 已装 60 个插件但无 deepstack，且 app 命名空间无「本地插件安装」操作。逐项人工步骤见 `docs/evidence/v0.3.13/r2-03-host-acceptance.json`。
- **BLOCKED（缺第二宿主 + pi 无法在本环境启动）**：R2-04 Advisor/Hive/Mac↔Pi-Web 最小真实闭环 —— 十步中第 1/5 步需真实宿主（随 R2-03 阻塞）；本轮实测 `pi` 启动即失败（EPERM rmdir `~/.pi/agent/trust.json.lock`，退出码 1、244ms、零模型输出），无法重跑真实模型顾问。逐项状态见 `docs/evidence/v0.3.13/r2-04-advisor-hive-closed-loop.json`。
- **exact-SHA CI 实测通过**：候选 `f50846b` 在 ubuntu-20 / ubuntu-22 / macos / windows 四个环境全部 success；`validate.yml` 首道门即 `node scripts/verify.mjs`（内部跑完整个 `tests/` 套件），故本机 8 个失败确证为沙盒权限伪失败，真实通道全量通过。
- **R2-06 已完成（代码/门禁/CI/独立审查四支全绿）**：`check-plugin`/`offline-bench`/`git diff --check`/`npm pack` 实测通过；四环境 exact-SHA CI 全 success（`verify.mjs` 为其首道门，内含整个 `tests/` 套件）。两位独立 Reviewer（各自独立会话，均非子代理、均未用 Codex）：#1 审 D-01 范围给 **APPROVE** 并独立用 `git archive` 复现红测；#2 审**完整 0.3.13 交付**给 **APPROVE_WITH_COMMENTS、无 P0/P1**，其两条 P2（真值索引绑定行过期、G1-D 引用 pre-R1 历史证据）已在 `dcea586` 修复。见 `docs/evidence/v0.3.13/r2-06-final-acceptance.json`。
- **门禁现状（沙盒实测）**：`verify.mjs` 30/31（唯一失败为已知沙盒伪失败：npm 缓存 EPERM / hooks 路径权限签名，与代码无关）；`check-plugin.mjs` 通过（`manifests=3 skills=14 route_cases=10`）。全量门禁须在真实通道复跑（R2-06）。
- **#33 验收状态**：文档对账与状态索引已完成（本文件、`2026-12-11-v0312-release-qualification.md`、`V0.3.12-D4-D5-ACCEPTANCE-CONTRACT.md` 的状态索引头），`check-plugin` 通过；issue 保持 OPEN，待真实通道全量测试套件转绿（R2-06）后关闭。
- **发布边界不变**：候选不写成正式 Latest；不合并、不建 Tag/Release、不发布 NPM、Managed 默认关闭、`.90`/`.93` 未触碰。

---

## 3. G0–G4 Full Reconciliation Matrix (point-in-time record as written)

| Stage | Scope | Verdict | Concrete Evidence & Honest Boundaries |
| --- | --- | --- | --- |
| **G0** | Post-release truth, 4-tier qualification separation, `AGENTS.md`, `plugin.json`, `package.json`, dual tarball closure | **PASS** | `docs/V0.3.13-CHARTER.md`, `docs/reviews/2026-12-11-v0312-release-qualification.md`, `scripts/check-plugin.mjs` (`OK plugin manifests=3 skills=14 route_cases=10`), `tests/v0313-joint-bridge-and-drills.test.mjs` (both `deepstack-0.3.13.tgz` and `@deepstack/pi-extension-0.3.13.tgz` load without `ERR_MODULE_NOT_FOUND`; `core-loader.js` fails closed when standalone). `private: true` preserved; no unauthorized `npm publish`. |
| **G1-A** | Current-version host matrix (`evals/hosts.json`) | **PARTIAL** | `pi-web@0.22.2` (`PARTIAL_CURRENT`, isolated Playwright + MCP lab), `minimax-code@3.1.26` (`PARTIAL_CURRENT`, isolated staging + MiniApp Node runtime + MCP stdio). `pi-agent`, `claude-code`, `zcode`, `antigravity` remain `HISTORICAL_ONLY`; `codex-cli` remains `HISTORICAL_ONLY` / `NOT_RUN` (Codex quota untouched). `parallel-agents` & `isolated-workspace` remain `unknown` (`SEQUENTIAL_FALLBACK`) across all hosts. |
| **G1-B** | Pi-Web ADR 0008 right-panel `/deepstack` workbench (`8` tabs, `zh-CN`/`en`, light/dark, `onMessage` authz, reload/isolation) | **PASS** | `extensions/deepstack-pi/{index.js,lib/workbench-state.js,web/workbench.js,web/tool-card.js}`, `docs/evidence/v0.3.13/piweb-workbench-audit.json`, `docs/evidence/v0.3.13/screenshots/piweb-workbench-tasks-remote.png`. Verified real `.deepstack/` task/lease/remote/review projection, budget/mode persistence, and fail-closed rejection of forged `enable-managed`/`break-lease`/`exec-shell` UI messages (`rejectedUiMessages`). |
| **G1-C** | Read-only Advisor (`off`/`manual`/`bounded-auto`, `proactive: false` default) & bounded sequential Hive | **PASS** | `lib/advisor-contract.mjs`, `adapters/mcp-bridge/advisor-runner.mjs`, `docs/evidence/v0.3.13/advisor-hive-verification.json`. Verified live non-Codex model (`pi` / `magpie` / `minimax-code/MiniMax-M3.1-Flash`, `27.2s`, secrets redacted, `readOnlyVerified: true`), sequential `Coordinator -> Worker -> Advisor -> Tester -> Independent Reviewer` flow, and counterexamples (Codex blocked, self-review `independence-unsupported`, budget exhaustion at 4, depth=1 recursion, proactive disabled). Auto-parallel Hive remains disabled (`NOT_RUN`). |
| **G1-D** | Cross-host MCP / SDK Agent Bridge (`10` tools, idempotency, SSE/cursor, disconnect/reconnect) | **PASS (Isolated Lab)** / **NOT_RUN (.90 VM)** | `lib/agent-bridge.mjs`, `adapters/mcp-bridge/{ops-piweb-gateway.mjs,sdk-client.mjs,mcp-stdio-server.mjs}`, `docs/evidence/v0.3.13/mcp-joint-closed-loop.json`. Verified Mac `zcode` + `minimax-code` + `reviewer` MCP stdio clients against real `@agegr/pi-web@0.22.2` (`task-joint-0313`, `requestId` deduplication, UI advisor queue -> Mac answer -> `review_submit`, kill/reconnect cursor continuity, stale-attempt `409`, `arbitrary_shell` `400`). `.90` production VM deployment/cutover is `NOT_RUN` (OPS-gated). **证据时点降级**：`mcp-joint-closed-loop.json` 为 04:55Z 历史产物，早于 `bf984f0` 的真实 prompt 派发修复（`run-joint-e2e.mjs` 头注自述「predates bf984f0 real prompt dispatch and never proved this」）；后 R1 的真实派发重跑 R2-01A 因沙盒 EPERM 未产出 `.r2.json` 与 r2 截图。故本行 PASS 仅证明**隔离环境下的桥接行为**，不证明修复后的真实派发链路。 |
| **G1-E** | MiniMax Code `3.1.26` Plugin & MiniApp (`deepstack-console`, single-authority `skills/`) | **PASS (Isolated Lab)** | `adapters/minimax-code/deepstack-console/`, `adapters/minimax-code/stage-package.mjs`, `docs/evidence/v0.3.13/minimax-code-verification.json`, `docs/evidence/v0.3.13/screenshots/minimax-miniapp-console.png`. Verified `start(context)` loopback HTTP + `<2s` `dispose()`, 14 canonical skills staged without git duplication, 10-tool MCP stdio client, and `0.3.13 -> 0.3.12 -> 0.3.13 -> uninstall` in `/tmp` without mutating `/Users/pwl/.minimax`. |
| **G2** | P0 Reliability & Recovery Drills + K01–K04 Runtime Closure | **PASS** | `lib/recovery-diagnostics.mjs` (3-state `stateReadable`/`executionReconciled`/`storageSettled`), `docs/evidence/v0.3.13/p0-reliability-drills.json`, `tests/v0313-joint-bridge-and-drills.test.mjs`, and `docs/evidence/v0.3.12-d4-d5/k01-k04-closure-evidence.json` rebound to the R2-01E shipped-product-closure candidate `a6419b1` (manifest `6dc27c6…`, 82 artifacts; supersedes the earlier 70-artifact binding). Verified SIGKILL child, residual `.tx.lock` + dead holder without auto-lock deletion, corrupted `review-evidence.json` fail-closed, legal T3 recovery, stale/out-of-order events, and upgrade/rollback. |
| **G3 / G3-B** | Performance Percentiles & Conservative Search Rewrite (`--hidden --no-ignore`) | **PASS** | `lib/perf-metrics.mjs`, `lib/search-rewrite.mjs` (default-OFF, exact `--hidden --no-ignore` semantics, `0` omissions vs `grep`/`find`), `docs/evidence/v0.3.13/g3-performance-baseline.json` (`benchChainP50Ms: 88.61`, `recoveryP50Ms: 200.83`, `piWebRoundtripMs.p50Ms: 2.34`, `grepExactOmissions: 0`; opaque LLM stream OS kernel `gitProcessCount` marked `UNKNOWN`). |
| **G4** | Final Candidate & Release Gates | **PASS (gates) / NOT_READY (release)** | Candidate `8c47956` (tree `880357b3…`): offline gates `check-plugin`/`offline-bench`/`git diff --check`/`npm pack` PASS; four-environment exact-SHA CI PASS on both the push and pull_request events (ubuntu-20, ubuntu-22, macos, windows), whose first gate is `verify.mjs` running the whole suite; K01–K04 closure rebound to `331b0e6`; two independent-conversation reviews returned APPROVE and APPROVE_WITH_COMMENTS with the two P2 items fixed in `dcea586`. Release stays **NOT_READY** because §8's real-host end-to-end acceptance is BLOCKED (R2-03) and R2-04's loop needs a second host. Original local-gate note, kept for the record: 5 gates (`verify.mjs`, `node --test`, `check-plugin.mjs`, `offline-bench.mjs`, `git diff --check`) + K01–K04 closure rebind + 4-platform GitHub Actions exact-SHA CI executed after final commit; formal Tag/Release/NPM publish await user authorization. |

---

## 4. Archived Out-of-Scope Long-Term Items (Not in v0.3.13)

- Full NPM tarball closure beyond the runtime manifest: the build manifest intentionally covers the shipped runtime closure only; `skills/`, `templates/`, `LICENSE`, and `README` are documentation/non-runtime and stay outside — the manifest is not the NPM package.
- Automatic multi-host parallel Hive scheduler and cross-host distributed lock manager.
- `.90` / `.93` production trust root, signing keys, formal ledger, and Managed production cutover (owned by `AIOS-OPS`).
- Automated `grep`/`find` shell rewriting enabled by default (kept default-OFF opt-in).
