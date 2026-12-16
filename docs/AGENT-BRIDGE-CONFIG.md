# 跨宿主连接网关配置指南（Agent Bridge）

> 适用版本：DeepStack v0.3.14（包名 `@ly-aios/deepstack`）。自 v0.3.14 起，`createOpsPiWebGateway` 库层也会拒绝非 `isolated-experimental-lab` 环境与非回环监听 host（仅接受 `127.0.0.1` / `::1`，不接受依赖系统 hosts 解析的 `localhost`，Issue #35）；正式入口 `serve-gateway` 配置层约束保持不变。MCP 网关仅跟踪自派发任务等跨版本边界见 [COMPATIBILITY.md](./COMPATIBILITY.md)。
> 定位：本机回环（`127.0.0.1`）、隔离实验环境（`isolated-experimental-lab`）下的最小跨宿主协作入口。
> 边界：不新增认证服务、不引入数据库或第二控制平面、不签发正式 Managed 授权；正式 Managed 生产资格仍为 `NOT_QUALIFIED`。

## 1. 正式启动入口

```bash
node adapters/mcp-bridge/serve-gateway.mjs --config <bridge-config.json>
```

也可通过环境变量 `DEEPSTACK_BRIDGE_CONFIG` 指定配置文件；`--help` 输出中文用法说明。

- **无默认访问令牌**：不再存在 `deepstack-local` 之类的固定默认令牌；每个客户端必须显式声明 `token` 或 `tokenEnv`，令牌至少 16 字节，且禁止使用已移除的默认值。
- **仅本机回环**：监听地址固定为 `127.0.0.1`，不可配置为外部网卡。
- **仅隔离实验环境**：`environment` 只接受 `isolated-experimental-lab`；其他取值（如 `production`）会以 `environment-not-admitted` 拒绝启动。
- **令牌不回显**：启动日志与标准输出不打印任何令牌。

## 2. 配置文件（schema 1）

```json
{
  "schema": 1,
  "repoRoot": "/abs/path/to/repo",
  "port": 8791,
  "piWebBaseUrl": "http://127.0.0.1:8787",
  "environment": "isolated-experimental-lab",
  "clients": [
    { "tokenEnv": "DEEPSTACK_WORKER_TOKEN", "clientId": "worker-1", "hostId": "pi-web", "role": "Worker" },
    { "tokenEnv": "DEEPSTACK_ADVISOR_TOKEN", "clientId": "advisor-1", "hostId": "advisor-host", "role": "Advisor" },
    { "tokenEnv": "DEEPSTACK_REVIEWER_TOKEN", "clientId": "reviewer-1", "hostId": "minimax-code", "role": "Reviewer" }
  ],
  "grants": [
    { "id": "gWorker", "clientId": "worker-1", "role": "Worker", "repo": "/abs/path/to/repo", "allowedTools": ["task_submit", "task_message", "task_control", "advisor_consult"] },
    { "id": "gAdvisor", "clientId": "advisor-1", "role": "Advisor", "allowedTools": ["advisor_consult"] },
    { "id": "gReviewer", "clientId": "reviewer-1", "role": "Reviewer", "allowedTools": ["review_submit"] }
  ]
}
```

字段说明：

| 字段 | 说明 |
|---|---|
| `schema` | 必须为 `1` |
| `repoRoot` | 目标仓库绝对路径（或相对配置文件运行目录）；必须存在且为目录 |
| `port` | 监听端口，默认 `8791`，仅绑定 `127.0.0.1` |
| `piWebBaseUrl` | Pi-Web 宿主地址，默认 `http://127.0.0.1:8787` |
| `environment` | 仅允许 `isolated-experimental-lab` |
| `clients[]` | 多客户端列表：`clientId`、`hostId`、`role` 以及 `token` / `tokenEnv` 二选一 |
| `grants[]` | 最小授权：`id`、`clientId`、可选 `role`（必须与客户端角色一致）、`allowedTools`（不得超出角色上限）、可选 `repo`（必须等于 `repoRoot`）、`expiresAt`、`revoked` |

### 角色与工具上限（最小权限）

| 角色 | 允许的工具上限 |
|---|---|
| `Worker`（执行者） | `project_query`、`claimable_tasks`、`task_submit`、`task_status`、`task_message`、`task_control`、`events_poll`、`evidence_query`、`advisor_consult` |
| `Advisor`（技术顾问） | `project_query`、`claimable_tasks`、`task_status`、`events_poll`、`evidence_query`、`advisor_consult` |
| `Reviewer`（独立评审者） | `project_query`、`claimable_tasks`、`task_status`、`events_poll`、`evidence_query`、`review_submit` |

授权只能收紧上限，不能越权放宽；`review_submit` 仅接受 `Reviewer` 身份，`advisor_consult` 的请求方必须为 `Worker`、回答方必须为 `Advisor`。

## 3. 宿主 MCP 与 Mini App 接入

宿主 MCP 入口（`adapters/mcp-bridge/mcp-stdio-server.mjs`）通过环境变量接入：

```text
DEEPSTACK_BRIDGE_URL=http://127.0.0.1:8791
DEEPSTACK_BRIDGE_TOKEN=<该客户端在配置中声明的令牌>
DEEPSTACK_BRIDGE_GRANT_ID=<可选，绑定客户端的最小授权编号>
DEEPSTACK_BRIDGE_CLIENT_ID=<可选，覆盖客户端标识>
DEEPSTACK_BRIDGE_HOST_ID=<可选，覆盖宿主标识>
```

MiniMax Code Mini App（`adapters/minimax-code/deepstack-console`）：

- 安装/试运行：`node adapters/minimax-code/stage-package.mjs /tmp/deepstack-console-lab`（脚本会拒绝仓库内目标、用户数据目录与未由它创建的目录）。
- Mini App 的“设置”页提供网关地址、访问令牌、授权编号三个字段；**改动即时生效**（输入防抖 500ms 或失焦触发），只提交被编辑字段，服务端按字段合并，不会清空其他值。
- 配置仅保存在运行时内存；如需持久默认值，在插件环境变量中提供 `DEEPSTACK_BRIDGE_URL` / `DEEPSTACK_BRIDGE_TOKEN` / `DEEPSTACK_BRIDGE_GRANT_ID`。
- 八个页签分别展示真实业务投影：概览、任务与租约、质量验收（含独立评审记录与证据等级）、恢复诊断、性能（网关调用指标）、技术顾问（请求/回答/预算）、远程连接、设置。默认简体中文，可切换 English；语言偏好保存在本地浏览器。

## 4. 技术顾问（Advisor）真实闭环

1. **Worker 请求**：调用 `advisor_consult`，携带 `taskId`、`attempt`、`sessionId`、`question`、`authorization.grantId`。网关校验任务存在、attempt 与 session 精确匹配、请求方为 `Worker`、授权允许 `advisor_consult`、预算未耗尽（每任务最多 3 次）。
2. **登记**：请求经唯一加锁事务入口（`lib/advisor-request-registry.mjs`，Gateway 与 Pi-Web 共用）写入 `.git/deepstack/bridge-requests.json`（状态 `PENDING_ADVISOR`，绑定任务/attempt/会话/请求者）：同一锁内完成预算检查与登记，预算事实持久化在 `advisorCallsByTask` 账本（不依赖最多 50 条的展示历史，重启不重置），待处理请求不会被普通历史淘汰；成功后返回 `queued:true` 与真实 `bridgeRequestId`，并追加 `advisor_requested` 事件。读取/写入失败或登记状态无法核验时拒绝准入，不返回或显示虚假成功。写入旧版（无 `advisorCallsByTask`）登记文件时会先把历史中未拒绝的顾问请求折算进账本再裁剪；同一 `requestId` 的并发重放、历史裁剪后的重试与回执快照丢失后的重试由登记层幂等合并为一次登记与一次预算扣减（比对完整请求指纹，含 evidence 与截断前内容；requestId 账本独立有界保留），内容不一致返回 `idempotency-key-conflict`。锁目录带本地 pid/主机身份成员，本地已死持有者的残锁可回收，存活持有者的锁绝不抢占。
3. **轮询**：`events_poll` 返回增量事件、`pendingRequests`、`advisorRequests`（含已回答结果）与 `advisorBudget`。
4. **Advisor 回答**：由 `Advisor` 身份调用 `advisor_consult`，携带 `bridgeRequestId`、匹配的 `taskId`、`attempt`、`sessionId` 与结构化 `response`。网关严格校验：
   - 响应必须是对象，`recommendation` 为非空字符串（UTF-8 不超过 4096 字节）；
   - `risks` / `verifications` 若提供必须是字符串数组（每项非空、≤1000 字节、最多 20 项）；
   - 整体响应序列化 ≤16 KiB；未声明的额外字段被丢弃；
   - 请求必须仍为 `PENDING_ADVISOR`，不得跨任务/attempt/会话/请求，禁止同一客户端自问自答；
   - 回答不消耗新的顾问调用预算。
5. **结果展示**：回答写回 `ANSWERED` 与 `risks` / `verifications` / `answeredBy` / `answeredAt`，追加 `advisor_answered` 事件；Pi-Web 工作台与 Mini App 技术顾问页展示请求状态、问题、建议、风险与建议验证项。
6. **有界输入**：送交顾问的上下文经凭据字段脱敏，并按 UTF-8 字节精确截断到策略上限（默认 24 KiB），不会截断多字节字符。

离线顾问运行器（`adapters/mcp-bridge/advisor-runner.mjs`）只接受 `pi` / `claude` 只读运行器并输出严格 JSON；任意非空标准输出不会被当作有效顾问结果（`advisor-response-not-structured`）。

## 5. 常见拒绝原因（节选）

| 原因 | 含义 |
|---|---|
| `write-operation-requires-authorization-grant` | 写操作（含顾问请求/回答）缺少授权编号 |
| `grant-tool-denied:<tool>` / `grant-role-mismatch` | 授权未允许该工具或与客户端角色不符 |
| `advisor-requester-role-required` / `advisor-role-required` | 请求方必须为 Worker / 回答方必须为 Advisor |
| `advisor-budget-exhausted` | 任务顾问预算（3 次）已用尽 |
| `advisor-registry-unavailable` / `advisor-registry-corrupt` / `advisor-registry-read-failed` / `advisor-registry-write-failed` / `advisor-registry-busy` | 登记文件不可用/损坏/读写失败/锁忙：fail-closed，不登记、不消耗预算 |
| `stale-attempt:*` / `advisor-request-attempt-mismatch` / `advisor-request-session-mismatch` | 任务尝试或会话绑定不一致 |
| `advisor-request-not-pending:*` / `unknown-advisor-request` | 请求不存在或已被回答 |
| `missing-question` / `invalid-risks-item` / `recommendation-too-large` | 请求或回答不满足结构与字节限制 |
