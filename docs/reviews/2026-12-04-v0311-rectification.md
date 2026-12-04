# DeepStack v0.3.11 核心安全、并行协议与工程可靠性专项整改复核报告

日期：2026-12-04  
规范仓库：`https://github.com/LY-AIOS/deepstack`  
审计起点：`1251176f34f2aded1ba37087c28ee60ac39708ae`  
版本清单状态：保持 `0.3.10`（未提前发布 `v0.3.11` Tag/Release）

---

## 1. 核验分类总表（严格反例驱动）

> 严格区分 `FIXED` / `ALREADY_FIXED` / `NOT_REPRODUCED` / `FALSE_POSITIVE` / `BLOCKED` / `NOT_RUN`；绝不将 `BLOCKED` 或 `NOT_RUN` 记为 `PASS`。

| 编号 | 领域 | 基线复现结论 | 最终状态 | 核验证据 |
|---|---|---|---|---|
| **H01** | 公共 `lib/task-envelope.mjs` 仅凭公开 `leaseId` 写入（缺 secret `writerToken`） | **REPRODUCED**（`claim/suspend/resume/handoff/transfer/complete` 6 入口无 token 全部 `PASS`） | **FIXED** | `authorizeWriterOp`（`lib/task-envelope.mjs:867`）与 `scripts/task-envelope.mjs` 统一强制 `verifyWriter(repo, writerToken)`，`tests/envelope-security-concurrency.test.mjs` |
| **H04** | 跨事件状态竞争（`escalate↔redispatch` 等）与跨层撤销竞争 | **REPRODUCED**（进程屏障复现 `redispatch-after-escalation:1`） | **FIXED** | 方案 A 两级锁：Level 1 `<taskDir>/.tx.lock` + Level 2 `writer.active/*.op` 排空；11 类竞争矩阵 + worktree + 并行任务 + SIGKILL 恢复测试 |
| **Phase 3.1 (H05)** | `latestTransferBefore`、权威修订继承、部分包参数、循环集成声明、`redispatch` 空 `authorityRevision` | 前 4 项 `ALREADY_FIXED`；`redispatch` 空 `authorityRevision` **REPRODUCED** | 前 4 项 **ALREADY_FIXED**；空修订 **FIXED** | `tests/ds-par.test.mjs` 新增多跳 `A→B→C` 与空 `authorityRevision` 回归 |
| **Phase 3.2** | Goal 延迟低版本 `renameSync` 覆盖、`goal.md` 修复回退、损坏 `.goal-*.commit` 静默跳过 | **REPRODUCED** | **FIXED** | `scripts/goal-state.mjs`：`assertNoCorruptClaims` + 无锁单调投影 `syncGoalProjection`；`tests/goal-state.test.mjs` |
| **Phase 3.3** | 非 `origin` `--remote` 查错仓库；9 处 git/gh 子进程缺 `cleanGitEnv` | **REPRODUCED** | **FIXED** | `scripts/review-evidence.mjs` `parseGithubSlug` + `-R <slug>` / restricted-local；`lib/staged-check.mjs` 保留 `GIT_INDEX_FILE`，其余全量接入 `cleanGitEnv()` |
| **H02** | 仅正则校验 40 位 SHA，伪造未入库 commit/tree 仍 `verifyTask PASS` | **REPRODUCED** | **FIXED** | `verifyTask(..., { verifyGitObjects })` / CLI `--verify-git-objects` + `evidenceBinding` 显式标注 |
| **H03** | `resultStatus: 'stopped'` 回执可经 verify+review 升格 `REVIEWED` / `reviewRecorded: true` | **REPRODUCED** | **FIXED** | `stopped` 回执保留事后复盘审查，但永远 `deliveryEligible: false`、`reviewRecorded: false`、`evidenceState != 'REVIEWED'` |
| **H06** | `host-gates` / `check-plugin` 允许跨不同 `hostVersion` 拼接并行能力证据 | **REPRODUCED** | **FIXED** | `lib/host-gates.mjs` 与 `scripts/check-plugin.mjs` 强制单一连贯 `hostVersion` 与非空 `kind`，硬编码改为 `gatedCaps.has` |
| **H07** | 正常 `handoff→transfer→redispatch` 接力消耗失败返工预算 `reworkCap=2` | **REPRODUCED** | **FIXED** | 分离失败 `reworkCount` 与正常接力 `relayCount`（`DEFAULT_RELAY_CAP=4`，总上限 `1+reworkCap+relayCap`） |
| **H08** | 公开仓库内部标识清理 + Token 零落盘扫描 | Token 无泄漏；内部主机/端口文本 **REPRODUCED** | **FIXED** | 脱敏 `evals/hosts.json` 与 `docs/HOST-VALIDATION.md`；零 token 落盘 |
| **H09** | `evals/goal-adapters.json` 与文档规则漂移 | **REPRODUCED** | **FIXED** | 对齐 `pi-web` recovery、Goal/信封/宿主文档及架构图 |
| **Phase 5** | `verify.mjs` 重复检测与临时文件、`host-acceptance` `shell:false`/`error` 事件、`security-audit` 静态扫描盲区 | **REPRODUCED** | **FIXED** | `scripts/verify.mjs`、`scripts/host-acceptance.mjs`、`scripts/readonly-guard.mjs`、`tests/security-audit.test.mjs` |
| **Phase 6** | Pi CLI `1.7.0` 扩展装载探测与 Pi-Web `0.15.0` 实机准入 | Pi CLI `/tmp` 隔离探测成功；Pi-Web 服务未启动（`.next` 缺失） | Pi CLI **PASS（扩展机制验证）**；Pi-Web 实机 **BLOCKED / NOT_RUN** | `/tmp` 隔离 `pi --no-extensions -e ... --mode rpc` exit 0；Pi-Web 服务未运行如实记为 `BLOCKED` |

---

## 2. H01 与 H04 架构裁决与锁秩序

### 2.1 H01 公共入口边界

所有 6 个受 Writer 保护的任务状态转换（`claimTask`、`completeTask`、`handoffTask`、`recordTransfer`、`suspendTask`、`resumeTask`）均通过统一的 `authorizeWriterOp(repo, taskId, params, fn)` 鉴权：
1. 必须在调用链入口提供非空字符串 `writerToken`（缺失即返 `writer-token-required`，不再仅凭 `inspectWriter` 可读的公开 `leaseId` 放行）。
2. 先在触碰任务目录前预检 `verifyWriter(repo, writerToken)` 与可选 `leaseId === live.id`。
3. 在持有 `<taskDir>/.tx.lock` 与 `writer.active/*.op` 之后，**锁内二次调用 `verifyWriter`** 与 `view.leaseId === live.id` 校验（包含所有幂等重放分支）。
4. Token 绝不写入 `task.json`、`*.json` 事件、CLI 参数、标准输出或错误信息。协调者/只读操作（`createTask`、`recordVerification`、`recordReview`、`escalateTask`、`redispatchTask`、`verifyTask`、`showEnvelope`）维持无写锁可用，避免错误锁死协作职责。
5. 边界声明：DeepStack 是协作式工程治理内核，不是防同 UID 恶意进程的操作系统安全沙箱。

### 2.2 H04 三种方案比较与最终裁决

| 方案 | 机制 | 优势 | 失败/代价边界 | 裁决 |
|---|---|---|---|---|
| **A（采用）** | **单任务 `.tx.lock`（Level 1）+ `writer.active/*.op` 活跃排空栅栏（Level 2）** | 独立任务完全并行；保持纯文件事件与零外部依赖；不破坏既有 `release` vs `break` `replacedBy` 竞态契约；无死锁风险 | 持锁进程遭 `SIGKILL` 后需人工 `recover-lock` / `recover-op-lock --force --reason` 显式清理 | **采用** |
| **B** | Git ref CAS / 事务提交头 | 利用 Git 原子更新语义 | 与现有事件目录双权威、worktree / GC / 跨平台原子发布重构成本高 | 拒绝 |
| **C** | 引入 SQLite 单事务库 | 原生 ACID | 违背 Node 20–26 零外部依赖约束及人类可读纯文本事件约定 | 拒绝 |

**锁顺序与跨层撤销边界（死锁免疫）**：
- 严格单向加锁顺序：**Level 1（`<taskDir>/.tx.lock`） → Level 2（`<git-common-dir>/deepstack/writer.active/<pid>.<uuid>.op`）**。
- `releaseWriter` / `breakWriter` **绝不获取 `.tx.lock`**，而是先 `unlink` `writer.lock/<id>.json`（立即阻断新 `verifyWriter`），再等待 `writer.active/*.op` 排空（最长 3000ms，超时 fail-closed 返回 `UNKNOWN: writer-op-busy`），最后删除空目录。在排空窗口期 `writer.lock` 目录保持存在，并发 `acquireWriter` 必然 `BLOCKED`。
- `SIGKILL` 故障绝不按时间戳自动抢锁；恢复须由人工确认进程终止后执行显式恢复命令。

---

## 3. Pi-Web Native Extension 准入与架构备忘录

基于对本地 Pi-Web `0.15.0`（Pi 引擎 `1.5.0`）、本地 `pi` CLI `1.7.0` 及扩展生命周期的只读盘点：

1. **已验证的真实扩展接口与钩子**：
   - `project_trust`、`resources_discover`、`session_start/shutdown/compact/switch/fork`、`input`、`before_agent_start`、`agent_start/end`、**`agent_before_settle`**（可拦截过早收敛）、`agent_settled`、`tool_call`（可返回 `{ block: true, reason }`，抛错 fail-closed）、`tool_result`、`user_bash`、`pi.registerTool()`、`/reload`。
2. **工具覆盖面与旁路约束**：
   - `tool_call` 覆盖内置编码工具、扩展注册工具、MCP 工具及嵌套 `ctx.executeTool()`。
   - **明确旁路**：`!` / `!!` 走 `user_bash`；Web UI 集成终端（PTY 会话）不经过 `tool_call`；同进程 Subagent 默认不加载宿主扩展且共享宿主 `process.env`。因此 Native Extension 不能被宣称为操作系统级写隔离沙箱，仍须配合工作树/只读检查与确定性门禁。
3. **Secret `DEEPSTACK_WRITER_TOKEN` 内存隔离设计约束**：
   - 由于宿主的命令环境构造、集成终端 TTY、扩展命令辅助及子 Agent 会读取或继承宿主 `process.env`，Pi-Web Native Extension **严禁** 将 `DEEPSTACK_WRITER_TOKEN` 写入全局 `process.env`、系统提示词、`appendEntry` 会话历史或命令行 argv。
   - 必须将 token 存放在扩展进程私有内存 `Map<(sessionId, repoRoot), token>` 中（`session_shutdown` 时显式销毁），仅在调用 DeepStack CLI 时通过单次 `child_process.spawn(..., { shell: false, env: perChildEnv })` 注入到受控子进程，且剥离/拒绝模型直接发起的写租约越权操作。
4. **当前实机与隔离探测事实**：
   - **Pi CLI `1.7.0` 隔离加载探针（PASS）**：在临时目录执行 `pi --no-extensions --session-dir <tmp> --agent-dir <tmp> -e <probe-ext.mjs> --mode rpc` 发送 `get_state`，退出码 `0`，成功触发扩展加载及 `session_start`/`tool_call` 注册（未接触 `~/.pi` 或外围代码库）。
   - **Pi-Web WebUI/服务实机准入（BLOCKED / NOT_RUN）**：本地环境未运行 Pi-Web 服务且缺少 `.next` 构建产物，不构成实时浏览器/UI 与全工具链实机通过证据；`evals/hosts.json` 中 `pi-web` 的 `parallel-agents` / `isolated-workspace` 维持 `unknown`，`skill-gate` 维持 `DECLINE` 顺序降级。

---

## 4. 独立审查（Independent Reviewer）与修复闭环

- 第一轮独立审查子 Agent（只读 `research`）审查全部代码修改与反例测试后给出：`H01: PASS`、`H04: PASS`，并实测发现两处工程回归（`tests/synthetic-acceptance.test.mjs` `archetype ②` 在 H07 后首次露出的 `no-progress-cap-reached` vs `rework-cap-reached` 顺序问题；`scripts/verify.mjs` `readonly-guard` baseline 路径落在仓库内引发 `dirty` 及 `scripts/readonly-guard.mjs` macOS `/var` 规范化缺口）及一处测试弱断言（`tests/project-doctor.test.mjs` `headSha`）。
- 上述缺陷已全部完成最小必要修复，随后重新执行全仓离线门禁验证通过。
