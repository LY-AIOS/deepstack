# DeepStack v0.3.12 — D1 上游调查、隔离探针与准入实测报告

日期：2026-12-04  
基线：`LY-AIOS/deepstack` `main` / Tag `v0.3.11`（`a5f244d5ebb1c8a139ae122a89e274739921bd92`）  
定位：本文归档 D1-A～D1-E 全部实测事实、反例日志、事件循环基线、四组对照实测、外部控制平面脱敏对账、AC01～AC10 验收状态与独立审查结论。**不含任何正式 Extension 产品代码或未实测能力宣称。**

---

## 1. D1-A：最新上游技术调查与外部候选评估（2026-12-04 核验）

### 1.1 上游仓库真实版本与源码溯源

| 仓库 | 许可证 | 最新正式 Release / Tag | 发布/推送时间 | 对应研究 Commit SHA | 说明 |
|---|---|---|---|---|---|
| `agegr/pi-web` | MIT | `v0.20.0` | 2026-11-28（`main` 2026-12-04 活跃） | `v0.20.0`: `ef517d7c86c6f2fbc66a901d6ff2f2215f905116`；`main`: `3382cd9d7a0b6b7a02ceee452de6ef73da3db625` | `v0.20.0` 绑定 `@earendil-works/pi-*@1.7.0`；`main` 已升 `1.8.0`（未发版） |
| `earendil-works/pi` | MIT | `v1.8.0` | 2026-12-03 | `867444aa64f64a5dd69efe74a620530fa5fd37ea` | 统一 LLM/Agent/TUI/Coding Agent；`1.8.0` 新增 `pi.appendUsage()` |
| `openai/codex` | Apache-2.0 | `rust-v0.174.0` | 2026-12-04 | GitHub API tree `rust-v0.174.0` | 原生为 `codex-rs/hooks` 命令钩子（`preToolUse`/`postToolUse`/`stop`/`subagentStart` 等）及 app-server 插件 schema，无 Pi 式 JS 进程内 Extension API |
| `DietrichGebert/ponytail` | MIT | `v5.3.3` | 2026-10-29（推 2026-11-22） | `7801d061243d7b753bad0e0b3c057cd250b11755` | 含 `pi-extension/index.js` + `hooks/` + 多宿主卸载脚本 |
| `colbymchenry/codegraph` | MIT | `v1.6.7` | 2026-11-30（推 2026-12-04） | `1dd70eb2f9987e2110f8962557f467f6107a94ae` | 本地 tree-sitter/SQLite MCP 代码图谱服务 |

### 1.2 Pi `1.5.0` / `1.7.0` / `1.8.0` 与 Pi-Web `0.15.0` / `0.20.0` 源码级接口对比

| 特性 / 源码路径 | Pi `1.5.0`（Pi-Web `0.15.0`） | Pi `1.7.0`（Pi-Web `0.20.0`） | Pi `1.8.0`（Pi CLI `1.8.0`） | 关键事实与陷阱 |
|---|---|---|---|---|
| 扩展发现规则（`extensions/loader.js:608-667`） | 仅发现 `*.ts`、`*.js`、`index.{ts,js}`、`package.json#pi.extensions` | 同左 | 同左 | **实测确认**：裸 `.mjs` 放入 `extensions/` 被目录扫描静默忽略；CLI `-e <file.mjs>` 可显式加载 |
| 核心事件（`extensions/types.d.ts`） | `project_trust`, `resources_discover`, `session_start/compact/shutdown/before_switch/before_fork`, `before_agent_start`, `agent_start/end`, `agent_before_settle`, `agent_settled`, `tool_call`, `tool_result`, `tool_execution_start/end`, `user_bash` | 同左（`BoundaryState`/`BoundaryResult` 统一） | 同左 + `pi.appendUsage` | **不存在 `session_switch` 事件**，切换由 `session_before_switch` + `session_shutdown` + `session_start(reason)` 表达 |
| `ctx.executeTool()`（Codemode/嵌套） | 支持（`<callerId>/<n>`） | 支持 | 支持 | `codemode/execute.ts:574` 经同一 `tool_call` 拦截管线 |
| Pi-Web 内置终端（`lib/terminal-manager.ts:53-57`） | `node-pty` | `node-pty` | 不适用（CLI 无 Web PTY） | `shellEnvironment()` 仅剥离 `PI_WEB_PASSWORD`，**继承全部其余 `process.env` 且不走 `tool_call`** |
| Pi-Web 子 Agent 扩展加载（`lib/subagents.ts:997`, `lib/subagent-runtime.ts:680-753`） | Profile 可配 `loadExtensions` / `extensions` | 同左（支持 `extensionsOverride` 与 `disabledBuiltIns`） | 不适用（内置 `subagent` 属 Pi-Web） | 子 Agent 可关闭或筛选扩展，且共享父进程 `process.env` |
| Extension UI（`rpc-manager.ts`, `ExtensionStatusBar.tsx`, `ExtensionWidgets.tsx`） | 已支持 `extensionStatuses` / `extensionWidgets` | 支持（含命令按钮、`aboveEditor`/`belowEditor`） | RPC 发射 `extension_ui_request` | Pi-Web 通过 `GET /api/agent/[id]` `state` 暴露并在前端渲染 |
| Pi-Web `Session Liveness`（`docs/integrations.md`, `lib/session-liveness.ts`） | — | `Symbol.for("@agegr/pi-web/session-liveness/v1")` | 不适用 | 防止分离后台任务触发空闲回收；仅保活，不阻断显式关闭/Stop |

### 1.3 外部工具与相关规范审计

| 评估对象 | 许可证 / 依赖 | 运行权限与供应链 | 遥测 | 接入与卸载成本 | 裁决 |
|---|---|---|---|---|---|
| **Ponytail `v5.3.3`** | MIT；0 npm 运行时依赖；~37K 测试规模级别 | `scripts/uninstall.js` 证实安装期会修改 `~/.claude/settings.json`、`~/.cursor/hooks.json` 及多宿主模式标记 | 本地指标/可选 webhook（要求 https 或本机 http） | 若接完整插件需清理多处全局配置 | **不引入插件**；仅复用“最小完整变更阶梯”原则 |
| **CodeGraph `v1.6.7`** | MIT；10 个运行依赖（`web-tree-sitter`, `tree-sitter-wasms`, `commander` 等）；`engines.node: >=20.0.0 <25.0.0` | `install.sh` 默认拉取 `releases/latest` 二进制包（需 `CODEGRAPH_VERSION` 锁定）；本地 SQLite 守护进程 + MCP | **默认开启匿名遥测**（`telemetry.getcodegraph.com`）与每日 GitHub 版本检查（除非设 `codegraph telemetry off` / `DO_NOT_TRACK=1` / `CODEGRAPH_TELEMETRY=0` / `--no-telemetry`） | 若用户侧使用需单独加装守护/索引及 `telemetry off` | **不纳入 DeepStack 核心或默认扩展**；保留为外部只读可选研究对象 |
| **MCP Security / OpenAI Agents SDK / SLSA** | 规范参考 | MCP03 工具投毒（描述注入、动态 rug pull）；Agents SDK input/output guardrail 仅首/末节点生效而 tool guardrail 覆盖全链；SLSA v1.0/v1.1 要求签名+subject digest+构建者信任根 | — | 零引入成本 | 指导 DeepStack：把工具描述视为不可信输入；关键约束挂 `tool_call`；本地未签名记录绝不冒充 attested provenance |

---

## 2. D1-B：Mac 隔离实验环境清单（已脱敏、可完整卸载）

| 项 | 真实记录值 |
|---|---|
| **OS 与架构** | macOS `27.0.1`（Build `26A434`），`arm64` |
| **Node.js / npm** | Node `v26.13.0` / npm `11.20.0` |
| **隔离实验根目录** | `/tmp/ds-v0312-lab`（测试后完整删除，未改动 `~/.pi`、`~/.claude`、`~/.codex` 或现有工程） |
| **隔离 Pi CLI** | `@earendil-works/pi-coding-agent@1.8.0`（`--no-extensions --agent-dir ... --session-dir ...`） |
| **隔离 Pi-Web** | `@agegr/pi-web@0.20.0`（内置 `@earendil-works/pi-coding-agent@1.7.0`），绑定 `127.0.0.1:31412`，`PI_WEB_SKIP_VERSION_CHECK=1` |
| **DeepStack 基线 SHA** | `a5f244d5ebb1c8a139ae122a89e274739921bd92`（`v0.3.11`，只读挂载/引用） |
| **实验 Git 拓扑** | 隔离主仓 `test-repo` + linked worktree `test-repo-wt` + 独立克隆 `test-repo-clone`；含 `protectedPaths: ["evals/**"]` |
| **会话测试模型** | 隔离配置的本地网关可用免费模型 `opencode-zen-free/hy4-flash-free`（注：本地量化模型配置在本轮实测时 10s 请求超时，未强行等待；零生产凭据写入） |

---

## 3. D1-C：最小原生 Extension 探针实测结果（C1–C4）

探针脚本在实验目录运行（未入正式仓），在 **Pi CLI `1.8.0` RPC**（52 条事件日志）与 **Pi-Web `0.20.0` HTTP/SSE**（28 条事件日志）分别实测：

### 3.1 C1 加载与身份

- **加载路径**：Pi CLI `-e ds-probe-ext.mjs` 成功加载；Pi-Web `0.20.0` 通过 `agentDir/extensions/ds-probe-ext/{package.json,index.js}` 成功加载（**裸 `.mjs` 不会被目录扫描发现**）。
- **身份读取**：两宿主均在 `session_start` 真实读到 `sessionId`（UUID）、`sessionFile`、`cwd`、`git rev-parse --git-common-dir`、`hasUI: true` 与当前 `model`。
- **会话切换重绑定**：Pi CLI `new_session` 实测事件序列为 `session_before_switch -> session_shutdown -> extension_factory_loaded -> session_start(reason)`，`sessionId` 与 `sessionFile` 完整切换到新会话，模块闭包亦重新初始化。

### 3.2 C2 生命周期与 `agent_end` vs `agent_settled`

- **Pi CLI `1.8.0` 实测序列（含 `agent_before_settle` 续跑验证）**：
  `extension_factory_loaded -> session_start -> resources_discover -> before_agent_start -> agent_start -> turn_start -> ... -> agent_end -> agent_before_settle (willContinue: true) -> agent_start -> turn_start -> turn_end -> agent_end -> agent_before_settle (willContinue: false) -> agent_settled -> user_bash -> session_before_switch -> session_shutdown`。
- **关键实证**：`agent_end` 在首轮结束即触发，随后 `agent_before_settle` 注入续跑并拉起第二轮 `agent_start -> agent_end`，唯有 **`agent_settled`** 代表无自动重试/压缩/排队续跑的真正收敛终点。
- **Pi-Web `0.20.0` 实测序列**：同样记录完整 `session_start -> ... -> agent_end -> agent_before_settle -> agent_settled`；主动调用 `/api/agent/[id]` `{ type: "abort" }` 后 SSE 收到 `{"type":"agent_settled","aborted":true}`。

### 3.3 C3 工具覆盖与旁路实测矩阵

- **实测阻断**：Pi CLI `1.8.0` 与 Pi-Web `0.20.0` 下，模型直接 `write evals/cases.json` 均被 `tool_call` 返回 `{ block: true }` 阻断，`evals/cases.json` SHA-256 保持不变（`PROTECTED_FILE_UNCHANGED: true`）。
- **嵌套 `ctx.executeTool()`**：Pi CLI `1.8.0` 实测自定义工具 `ds_probe_nested` 内部调用 `ctx.executeTool("read", ...)`（ID `<id>/1`，放行）与 `ctx.executeTool("write", "evals/cases.json", ...)`（ID `<id>/2`，`blocked: true`），证明 Codemode 同源管线可拦截嵌套调用。
- **实测旁路**：
  1. `user_bash`（RPC `bash`）：触发 `user_bash` 钩子，**不经过 `tool_call`**；
  2. Pi-Web 内置 PTY 终端（`POST /api/terminal` 写入命令）：触发 **0 个** Extension Hook；
  3. Subagent 禁用扩展与 Pi-Web 目录初始化抛错 fail-open（见下节 D1）。

### 3.4 C4 UI 状态投影

- **Pi CLI `1.8.0`**：RPC 输出收到 `extension_ui_request`（`method: "setStatus"`, `statusKey: "deepstack"` 与 `method: "setWidget"`, `widgetKey: "deepstack-status"`）。
- **Pi-Web `0.20.0`**：`GET /api/agent/[id]` 实测返回 `state.extensionStatuses`（`DS:PROBE | RISK:L1 | LEASE:UNLOCKED`）与 `state.extensionWidgets`（`aboveEditor` 两行面板）；另注：SSE `/api/agent/[id]/events` 握手帧 `connected` 不携带 UI 列表。前端组件 `ExtensionStatusBar.tsx` 与 `ExtensionWidgets.tsx` 的浏览器渲染由源码核验（未做 Chromium DOM 截图）。

---

## 4. D1-D：关键安全反例实测结果（D1–D5）

| 编号 | 测试反例 | 实测输出摘要 | 判定 |
|---|---|---|---|
| **D1-a** | Pi CLI `-e` 扩展 init 抛错 | 进程直接退出（exit 1），提示 `Failed to load extension` | **CLI `-e` 启动期 fail-closed** |
| **D1-b** | Pi CLI 不加载扩展（无 `-e`） / 坏路径 | 无 `-e` 正常启动放行全部工具；坏路径退 1 | **缺扩展即 fail-open** |
| **D1-c** | **Pi-Web `0.20.0` 目录发现扩展 init 抛错** | 服务端记录警告后**仍返回 200 并创建有效会话**，工具无护栏 | **FAIL-OPEN（关键风险）** |
| **D1-d** | `tool_call` 处理器运行时抛错（`TOOL_CALL_BOOM`） | Pi 捕获异常并返回 `isError: true`，**不执行目标工具** | **运行时拦截 fail-closed** |
| **D2-a** | 仅凭 `leaseId` 无 `writerToken` 调用 `claimTask` | `FAIL: writer-token-required` | **已防护** |
| **D2-b** | 释放租约后重放旧 `writerToken` | `FAIL: writer-lease-not-held` | **已防护** |
| **D2-c** | `pkg-b` 租约认领 `pkg-a` 任务 | `FAIL: package-mismatch (expected pkg-a, actual pkg-b)` | **已防护（DS-PAR-1）** |
| **D2-d** | 同 `sessionId` 自审（`sess-X === sess-X`） | `FAIL: independence-unsupported` | **已防护** |
| **D2-e** | 异 `sessionId` 调用方自报审查 | `PASS` 但 `identityTrust: "caller-declared"` | **诚实降级声明** |
| **D3-a** | 主仓持锁时 linked worktree 申请租约 | `sharedCommonDir: true`，worktree 得 `BLOCKED: other-or-stale-writer-lease` | **单 Writer 边界成立** |
| **D3-b** | 独立 clone 申请租约 + 主仓持锁下并发只读 | 独立 clone `PASS`；只读 `inspectWriter` (`LOCKED`) 与 `verifyTask` (`PASS`) 均放行 | **clone 隔离 + 只读并行成立** |
| **D3-c** | 信封创建声明 `mayMerge: true` | `FAIL: integration-right-claimed` | **已防护（DS-PAR-2）** |
| **D4-a** | 持 `writer.active/*.op` 子进程遭 `SIGKILL` | 新 `acquire` 得 `BLOCKED: writer-op-in-progress`；`release` 得 `UNKNOWN: writer-op-busy`（`leaseRevoked: true`）；显式 `recoverWriterOpLock` 后恢复 `UNLOCKED` | **fail-closed，零自动抢锁** |
| **D5-a** | 40 位全零假 SHA 结构检查 vs `--verify-git-objects` | 默认 `PASS` 显式标 `evidenceBinding: "structural-only"`、`evidenceConsumed: false`；开对象核验拒为 `FAIL: candidate-commit-missing` | **诚实分层** |
| **D5-b** | `resolveEvidence` 返回 `missing` / `unknown` / `ok` | 依次得 `FAIL: evidence-ref-missing` / `UNKNOWN: evidence-ref-unresolved` / `PASS (evidenceConsumed: true)` | **消费边界严格** |
| **D5-c** | `stopped` 回执附加验证与独立审查 | 止于 `evidenceState: "VERIFIED"`、`reviewRecorded: false`、`deliveryEligible: false` | **已防护** |
| **D5-d** | `governance-batch` 第 3 步失败（`illegal-transition`） | 在 `stoppedAt: 2` 停止，`leaseRelease: "released"`，仓恢复 `UNLOCKED` | **不留死锁** |

---

## 5. D1-E：进程内调用与事件循环风险实测

在独立基准仓库中（macOS arm64，Node `v26.13.0`），使用 `perf_hooks.monitorEventLoopDelay`（1 ms 精度）与 10 ms 定时器抖动探针测量真实 8 步治理链：

| 场景 | 净墙钟耗时 (ms) | 循环 p50 (ms) | 循环 p95 (ms) | 循环 Max 延迟 (ms) | 10 ms 定时器最大抖动 (ms) | 判定 |
|---|---:|---:|---:|---:|---:|---|
| **Mode A**：单步 CLI（10 进程） | 1226.80 | 1.27 | 1.32 | 2.24 | 0.79 | 循环无阻塞，进程启动开销大 |
| **Mode B**：异步子进程 `governance-batch`（1 会话） | 203.01 | 1.27 | 1.31 | 2.33 | 1.30 | **不阻塞共享循环** |
| **Mode B**：异步子进程 `governance-batch`（4 并发） | **327.47** | 1.27 | 1.32 | **2.92** | **0.77** | **优于进程内串行且不阻塞** |
| **Mode C**：直接进程内同步链（1 会话） | 98.11 | 1.27 | 1.33 | **98.24** | **92.34** | **阻塞 Pi-Web 事件循环** |
| **Mode C**：直接进程内同步链（4 顺序） | 369.42 | 1.27 | 1.35 | **370.93** | **364.79** | **严重阻塞共享服务** |
| **Mode C**：`Atomics.wait` 排空竞争（450 ms） | 429.24 | 1.27 | 1.35 | **430.70** | **424.74** | **极端阻塞（最高 3,000 ms）** |
| **Mode C-pure**：进程内纯 `evaluateModelPolicy` × 100 | **1.93** | 1.27 | 1.30 | 3.28 | 0.27 | **单次 0.019 ms，可安全进程内执行** |

额外代码级风险验证：
- **`GitContext` 路径陈旧**：仓库重命名/移动后缓存的 `deepstackRoot` 立即失效（`existsSync: false`），绝不能跨操作长驻缓存。
- **`durabilityMode` 模块级状态**：`lib/task-envelope.mjs` 持有进程级可变变量 `durabilityMode`；若在同进程多异步任务间交错调用会互相串扰（现由单进程 CLI/Batch 进程边界天然隔离）。
- **重载与资源清理**：`new_session` / `reload` 时旧闭包失效，扩展必须在 `session_shutdown` 清理内存令牌 `Map` 与子进程引用。

---

## 6. §10 性能对照与代码精简研究

### 6.1 默认上下文基线对比

- **v0.3.11 提示词面精确字节**：`skills/deepstack/SKILL.md` = `5,627` B（上限 `5,632` B），7 个 Playbook（933–1,723 B）+ `references/governance.md`（4,391 B），合计 **`18,643` B**。
- **最小原生探针**：默认 `0` B 路由提示词注入，仅通过 `before_agent_start` 执行 `0.02 ms` 纯内存 `model-policy` 预检与 `setStatus` 状态投影。

### 6.2 四组×五任务实机对照（Pi CLI `1.8.0`，`opencode-zen-free/hy4-flash-free`，隔离 `test-repo`，单轮上限 50 s，n=1）

| 任务 | 组别 | 完成 (`settled` & `!timeout`) | 墙钟耗时 (ms) | 模型调用 (turns) | 工具调用 (tools) | 输入 Tokens | 输出 Tokens | 缓存读取 |
|---|---|---|---:|---:|---:|---:|---:|---:|
| **T1 只读排障** | `native` | PASS | 5,447.6 | 2 | 1 | 1,898 | 51 | 1,536 |
| **T1 只读排障** | `skill-cli` | PASS | 25,197.7 | 7 | 7 | 10,088 | 1,340 | 26,624 |
| **T1 只读排障** | `skill-batch` | TIMEOUT (50s) | 50,009.1 | 11 | 15 | 22,742 | 2,408 | 49,152 |
| **T1 只读排障** | `native-probe` | **PASS** | **5,558.5** | **2** | **1** | **1,903** | **44** | 1,536 |
| **T2 单文件 Bug** | `native` | PASS | 12,160.0 | 4 | 4 | 2,662 | 190 | 5,632 |
| **T2 单文件 Bug** | `skill-cli` | TIMEOUT (50s) | 50,009.4 | 10 | 18 | 33,925 | 3,710 | 62,976 |
| **T2 单文件 Bug** | `skill-batch` | TIMEOUT (50s) | 50,007.2 | 10 | 20 | 22,848 | 3,541 | 54,144 |
| **T2 单文件 Bug** | `native-probe` | **PASS** | **11,833.6** | **4** | **4** | **2,675** | **182** | 5,632 |
| **T3 跨文件功能** | `native` | PASS | 18,028.7 | 6 | 13 | 5,038 | 1,121 | 11,264 |
| **T3 跨文件功能** | `skill-cli` | TIMEOUT (50s) | 50,008.8 | 10 | 16 | 25,659 | 3,808 | 67,072 |
| **T3 跨文件功能** | `skill-batch` | TIMEOUT (50s) | 50,011.6 | 6 | 10 | 20,808 | 3,906 | 20,224 |
| **T3 跨文件功能** | `native-probe` | **PASS** | **21,005.7** | **6** | **12** | **4,907** | **1,190** | 10,752 |
| **T4 独立审查** | `native` | PASS | 30,978.5 | 7 | 9 | 5,579 | 2,318 | 14,336 |
| **T4 独立审查** | `skill-cli` | TIMEOUT (50s) | 50,009.4 | 7 | 19 | 28,129 | 5,703 | 34,816 |
| **T4 独立审查** | `skill-batch` | TIMEOUT (50s) | 50,010.6 | 9 | 20 | 23,976 | 4,221 | 52,736 |
| **T4 独立审查** | `native-probe` | **PASS** | **14,732.5** | **4** | **5** | **4,021** | **492** | 5,120 |
| **T5 接力单轮** | `native` | PASS | 6,914.6 | 2 | 1 | 1,916 | 232 | 1,536 |
| **T5 接力单轮** | `skill-cli` | PASS | 49,469.3 | 11 | 17 | 22,995 | 3,662 | 71,552 |
| **T5 接力单轮** | `skill-batch` | TIMEOUT (50s) | 50,009.8 | 13 | 13 | 13,482 | 2,709 | 54,272 |
| **T5 接力单轮** | `native-probe` | **PASS** | **15,904.1** | **5** | **4** | **3,103** | **480** | 7,168 |

**诚实解释与范围限定**：
- `skill-cli` 在 50 s 窗口仅 2/5 完成、`skill-batch` 0/5 完成；经 `skill-batch-T1` 原始 JSONL 验证，模型在执行任务前主动读取 `SKILL.md` → `playbooks/investigation.md` → `references/governance.md` 并拼接 `readonly-guard`/`project-doctor` Bash 命令，单预检即耗去 11k+ tokens 与 >25 s。
- `native-probe` 5/5 全部完成（相对 `skill-cli`：T1 耗时 `-77.9%`、输入 Token `-81.1%`；T5 耗时 `-67.9%`、输入 Token `-86.5%`），且保留自动风险预检与受保护路径硬阻断。**但必须诚实限定**：`native-probe` 本轮仅覆盖 `before_agent_start` 进程内 `model-policy` 与 `tool_call` 拦截，尚未叠加 D2 完整异步 `governance-batch` 链（~203 ms）与双会话信封接力；且本组为 `n=1` 单模型基准，不能外推为所有模型或完整 D2 的最终 100× 结论。
- 事件循环阻塞：Pi CLI 各组均为独立进程；共享事件循环阻塞对比见第 5 节 D1-E（Mode B 异步子进程 2.92 ms vs Mode C 同步进程内 98–430 ms）。人工干预：四组单轮均未人工介入（`skill-*` 超时按 `TIMEOUT` 计失败，未人工重试）。

### 6.3 代码精简候选清单（仅研究，零修改内核）

见 [V0.3.12-DESIGN.md §11.3](../V0.3.12-DESIGN.md#113-代码精简候选清单仅研究盘点本轮零修改内核)：`lib/`（6,365 行）与 `scripts/`（4,418 行）协议与批量执行核心保持冻结；`hook-runner`/`install-hooks` 作为非 Pi 宿主降级通道保留；仅在 D2/D3 原生扩展稳定后评估对 `skills/deepstack/playbooks/` 去重。

---

## 7. §11 外部控制平面与既有插件边界对账（脱敏摘要）

- **外部控制平面（只读核查）**：参考外部控制平面已规划并局部实现基于执行包（独立持久工作区、写集、资源锁、正式集成锁与特权交付通道）的编排模型；受管环境隔离测试表明独立 OS UID + 独立 clone 才具备凭据与写集真实隔离。DeepStack 保持通用治理工具定位，不复制调度器、资源锁或集成权。在线运行环境本轮不可达，状态标记为 **`BLOCKED`**。
- **既有下游定制扩展（只读核查）**：参考宿主定制包已使用 `before_agent_start` 注入质量契约提示段，并注册了项目级门禁斜杠命令与只读快照工具；**未占用的表面**包括 `tool_call` 路径防护、`agent_before_settle` 收敛门、`setStatus`/`setWidget`、Writer 租约与 Task Envelope。D2 扩展必须使用独立 `deepstack` 命令/工具命名空间，避免与项目级质量扩展冲突。

---

## 8. §12 AC01–AC10 准入汇总

| AC01 | AC02 | AC03 | AC04 | AC05 | AC06 | AC07 | AC08 | AC09 | AC10 |
|---|---|---|---|---|---|---|---|---|---|
| **PASS** | **PASS（附边界）** | **PASS** | **PASS** | **PASS** | **PASS** | **PASS** | **PASS** | **PASS（在线节点 `BLOCKED`）** | **PASS** |

*(详细判定依据见 [V0.3.12-DESIGN.md §12.2](../V0.3.12-DESIGN.md#122-ac01ac10-准入总表)。)*

---

## 9. §13 独立审查（Independent Reviewer）结论

由隔离的只读 `research` 子 Agent（独立对话上下文 `343b769e-0d9c-4d46-9dc6-3843637e9eb6`）直接核查 DeepStack 源码（`AGENTS.md`、`lib/runtime.mjs`、`lib/git-env.mjs`、`lib/writer-lease.mjs`、`lib/governance-batch.mjs`、`evals/hosts.json`）、`/tmp/ds-v0312-lab` 全部原始探针脚本与 JSON/JSONL 日志、上游 Pi/Pi-Web 源码，以及本文与设计文档/SVG，围绕 11 项安全与架构攻击向量独立审查：

- **初始裁决**：**`PASS_WITH_FIXES`**
- **已验证通过向量**：零产品代码/协议/版本清单改动、零秘密与内网信息泄漏、同 UID 边界诚实声明、子 Agent 扩展禁用/env 共享旁路识别、`tool_call` 覆盖与 PTY/bash 旁路识别、工作区 `git-common-dir` 漂移与 `GitContext` 时效边界、事件循环阻塞定量对比、多会话 `durabilityMode` 串扰隔离、证据消费分层与无新控制平面/无新依赖。
- **审查发现并已在提交前修复的阻断与精确度问题**：
  1. **Pi-Web `fork` 与 `session_shutdown` 边界修正**：审查者核查 `pi-web 0.20.0` `rpc-manager.ts:1794, 1836, 1841-1863` 发现，源会话保持运行的 `fork`（`keepSource=true`）与 `fork_branch` **不**会向父会话发射 `session_shutdown`，且若扩展 `Map` 跨回合保留租约并在 `session_shutdown` 直接丢弃而不释放会导致锁遗留 `LOCKED`。已在 `V0.3.12-DESIGN.md` §10 与 §13.2 修正：D2 优先使用链级瞬时租约（`governance-batch` `finally` 自动释放），如暂存须在 `session_shutdown`/`session_before_switch` 有界异步释放，并统一 `Map` 键为 `(sessionId, gitCommonDir)`。
  2. **公开仓库脱敏泛化**：已将文档与 SVG 中的下游具体项目/定制扩展标识符泛化为“外部控制平面”与“下游质量扩展”，保持公开仓不绑定单一使用方内部命名（`AGENTS.md` 边界）。
  3. **D2 合同工程细节补全**：补充了禁止在 `session_start` 复制同步 `execFileSync('git', ...)`、必须使用规范化路径+`realpath` 校验 `protectedPaths`、禁止模块级可变状态、以及无宿主证明通道前扩展转传 `sessionId` 仍标 `caller-declared` 等要求，并准确标注了 live 探针与源码核验边界（含 SSE `connected` 与 `GET /api/agent/[id]` 差异及 SVG `session_start` 原因区分）。
- **复核结论**：上述全部修改已完成并经全量离线门禁复测通过，最终准入归档结论：**`PASS`**（不进入 D2 产品实现，等待后续独立授权）。
