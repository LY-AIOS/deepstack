# 跨版本兼容性边界（0.3.8 ↔ 0.3.13 / 0.3.14）

本文档回应 Issue #37（消费方反馈 OPS-DS-UP），记录 DeepStack 在 0.3.8 / 0.3.12 / 0.3.13 之间已由 AIOS-OPS 实测确认的兼容边界，以及 v0.3.14 的处理口径。v0.3.14 不改变协议 schema / 锁 / 账本语义（仅修复分发闭包、制品门禁与网关库层约束），因此下列实测结论沿用。

## 1. 权威与复用原则

- **单一权威**：Writer 租约与 Task Envelope（`.deepstack/`）是唯一任务账本；MCP Gateway 和任何宿主适配器都只是投影、派发或读取通道，不构成第二套协调器或任务账本。本仓库不复制 OPS 协调器、不修改 OPS 仓库。
- **复用 OPS 实测合同**：跨版本矩阵沿用 AIOS-OPS 仓库的 `srv/aios/governance/autonomy/tests/test-ds-crossversion.py`（0.3.8 / 0.3.12 / 0.3.13 全部 9 个有序“写者×读者”组合，406 过 / 0 败 / 9 跳过；OPS 证据目录 `.90:/srv/aios/governance/evidence/OPS-DS-UP-20261216/`）。DeepStack 侧不另行创建第二套跨版本编排，也不把该矩阵表述为本仓库 CI 的实时结果。
- **不削弱新版本**：0.3.12+ 的 fail-closed 锁、relay 记账与上限断路器不会为了兼容 0.3.8 而放宽；兼容性通过升级/降级前置条件与清晰语义说明解决。
- **OPS 既有任务归属**：OPS 已有任务的远程控制、授权与正式权威由 **AIOS-OPS #21** 负责；DeepStack 网关不承担该角色，也不宣称支持对既有 OPS 信封的远程控制。

## 2. 0.3.8 不识别新版每任务事务锁（`.tx.lock`）

- 0.3.12 / 0.3.13 / 0.3.14 写者在同一任务目录内以 `<taskDir>/.tx.lock/` 串行化“读取 → 校验 → 追加事件”。遇到崩溃遗留锁时，新写者 **fail-closed** 返回 `UNKNOWN envelope-tx-busy`，需通过 `recover-lock` 恢复（0.3.13 只清理被点名的成员）。
- **0.3.8 写者完全无视 `.tx.lock`**，即使锁存在也会继续写入（OPS 实测 `PASS/executed`）。
- 风险：若先把协调器降级到 0.3.8，而此前 0.3.12+ 写者崩溃留下了锁，就会出现“锁存在但旧写者继续写”的双持有者窗口。
- 处置：降级到 0.3.8 前必须停止所有写者并先清锁 / 使用新版本 `recover-lock` 处理遗留锁；不要以“0.3.8 能写”作为锁已清理的证据。

## 3. 旧版本不能完整消费 relay（`transfer`）记账

- 0.3.12 / 0.3.13 / 0.3.14 在 `handoff` 后写入 `<attempt>.transfer.json` 并在折叠视图中维护 `transfers` / `relayCount`。公共折叠字段（`state` / `attempt` / `leaseId` / 候选树等）与 0.3.8 一致。
- **0.3.8 读者看不到 `transfers` / `relayCount`**（OPS 实测：`show` 无这两个字段）。因此 0.3.8 协调器执行 redispatch 时 `relayCap` 对它不生效。
- 处置：发生 relay 后不要把协调器降级到 0.3.8；新版本写者保持严格 relay 上限。跨版本读取的公共折叠一致，但 relay 预算只在 0.3.12+ 完整可见。

## 4. `rework-cap-reached` 与 `relay-cap-reached` 语义差异

二者都是新派发前的 fail-closed 断路器（实现在 `lib/task-envelope.mjs` `redispatchTask`），但触发域与计数来源不同：

| 维度 | `rework-cap-reached` | `relay-cap-reached` |
|---|---|---|
| 触发路径 | 非 relay 重派（当前状态不是 `handed-off`） | relay 重派（当前状态是 `handed-off`） |
| 计数器 | 同一 `failureRootCause` 的 `rootCauses` 计数，或全局 `reworkCount` | 当前持有者已接收的 relay 次数 `relayCount`（不是它自己发布的次数） |
| 阈值 | `reworkCap` | `relayCap` |
| 返回字段 | `rootCause`、`cap`、`occurrences`（全局上限时另带 `scope:'global'`） | `cap`、`relays` |
| 相邻断路器 | 同因、无进展（`no-progress-cap-reached`）、全局预算按信息量依次判定 | 先 `relay-cap-reached`，再 `no-progress-cap-reached` |
| 总体上限 | `attempt >= 1 + reworkCap + relayCap` 时 `attempt-cap-reached` | 同左 |

补充语义：

- 两者都只拦截**真正的新派发**；同一 `dispatched` 事件的幂等重放（完全相同的载荷）会在断路器之前返回 `PASS` + `replayed:true`，不记录新事件。
- 0.3.8 因不折叠 `transfer` 而看不到 `relayCount`，故在旧协调器上 relay 预算失效；0.3.12+ 保持有效。该差异属于版本能力边界，不是 0.3.13 缺陷。

## 5. MCP Gateway 只跟踪经自身 `task_submit` 派发的任务

`serve-gateway` / `createOpsPiWebGateway` 的 `tasks` 映射来自 `.git/deepstack/bridge-state.json` 快照，由网关自身的 `task_submit` 写入。对由外部控制面（如 OPS 协调器通过 DS CLI）创建的任务信封：

- `claimable_tasks` 与 `evidence_query` 直接读盘，可读；
- `task_status`、`events_poll`、`task_message`、`task_control`、`advisor_consult` 一律返回 `404 unknown-task`（`review_submit` 也要求任务被跟踪）；
- 即使该任务出现在 `claimable_tasks` 列表中，也不会因此进入网关跟踪。

口径：当前网关/技术顾问不是 OPS 既有任务的远程控制面。OPS 现有任务的远程控制与授权必须由 **AIOS-OPS #21** 负责；DeepStack 不新增第二调度器或第二账本，也不在 v0.3.14 扩大网关跟踪范围。

## 6. 升级 / 降级操作顺序（操作前置条件）

1. 升级：停止旧执行者 → 核对活动信封与租约 → 切换到目标版本 → 运行目标版本 `check-plugin`（若是分发包则先做解包根自检）。
2. 降级到 0.3.8 之前：停止所有写者；用 0.3.12+ `recover-lock` 清理遗留 `.tx.lock`；确认没有需要继续执行的 relay 记账，再从旧版本继续。禁止新旧版本并发写同一仓库。
3. 网关：只对经网关 `task_submit` 派发的任务使用 `task_status` / `events_poll` / `task_message` / `task_control` / `advisor_consult`；OPS 既有任务继续走 OPS 控制面。

## 7. 证据与来源

- Issue #37（DeepStack 仓库）：消费方反馈原文与实测结论。
- `LY-AIOS/AIOS-OPS`：`srv/aios/governance/autonomy/tests/test-ds-crossversion.py`、`docs/OPS-DS-UP-20261216-ADMISSION.md`、Issue #27（AIOS-OPS）。
- DeepStack 代码：`lib/task-envelope.mjs`（`redispatchTask` 断路器与 replay 顺序）、`adapters/mcp-bridge/ops-piweb-gateway.mjs`（`tasks` 快照与 `unknown-task` 分支）。
