# DeepStack Native Pi Extension (`extensions/deepstack-pi/`)

> 定位：DeepStack v0.3.12 **D2 最小原生薄适配层**（兼容 Pi CLI `1.8.0` 与 Pi-Web `0.20.0` / Pi `1.7.0`；`Pi-Web 0.15.0` 为历史兼容候选）。  
> 当前开放模式：**Standalone 兼容**、**Observe 自动治理增强**、**Observe 下明确配置的协作式工具守卫**。**Managed（受管自动防逃逸）模式保持未准入。**

---

## 1. 设计边界与保证

- **零外部 npm 依赖**：`extensions/deepstack-pi/package.json` 零第三方依赖，复用意向库 `lib/model-policy.mjs`、`lib/flag-schema.mjs` 与 `lib/hook-runner.mjs` 的纯逻辑规则。
- **不阻塞宿主共享事件循环**：扩展运行时（`index.js`、`lib/*.js`）零 `spawnSync`、零 `exec`/`execSync`、零 `Atomics.wait`、零 `fs.*Sync`、零模块顶层可变状态。路径解析使用 `node:fs/promises`，Git/租约/信封/门禁全部通过 `child_process.spawn(..., { shell: false })` 异步子进程执行。
- **自动预检零额外消耗**：`before_agent_start` 在进程内执行确定性 `evaluateModelPolicy`（`< 0.1 ms`），不增加模型调用、不向默认系统提示词注入路由器长文、不在普通只读任务上创建任务信封或获取 Writer 租约。
- **独立命名空间**：状态栏 key `deepstack`、面板 key `deepstack-status`、命令 `/deepstack-status`、`/deepstack-batch`、`/deepstack-rollback-check`，避免与下游项目级质量扩展冲突。

---

## 2. 可重复安装与卸载（Opt-in）

DeepStack **绝不**自动安装到用户全局 `~/.pi`、`~/.claude` 或 `~/.codex` 目录；需显式指定目标 `--agent-dir`：

```bash
# 1. 预览开发链接安装（不写盘）
node extensions/deepstack-pi/install.mjs --agent-dir /path/to/agent-dir --install --dry-run

# 2. 本地开发链接安装（dev-link，指向当前工作树；pinned 模式用于不可变/clean detached 构建）
node extensions/deepstack-pi/install.mjs --agent-dir /path/to/agent-dir --install --mode dev-link

# 2b. 固定不可变构建安装（pinned，拒绝脏工作区或可变分支头）
node extensions/deepstack-pi/install.mjs --agent-dir /path/to/agent-dir --install --mode pinned --source-root /path/to/immutable-deepstack

# 3. 检查安装健康度与版本/提交/源码漂移状态
node extensions/deepstack-pi/install.mjs --agent-dir /path/to/agent-dir --status

# 4. 零安装单次试用（Pi CLI 显式加载）
pi -e /path/to/deepstack/extensions/deepstack-pi/index.js
```

> 说明：由于 Pi CLI 与 Pi-Web 的目录发现机制（`loader.js`）仅识别 `*.ts`、`*.js`、`index.{ts,js}` 与 `package.json#pi.extensions` 而静默忽略裸 `*.mjs`，安装器与正式扩展包统一以 `.js` + `package.json` 形态分发。

### R12-05 受控回滚与卸载步骤

卸载前不得自动删除残留 `.tx.lock` 或 `writer.active/*.op`，应按以下四步顺序回滚：

1. **停止新操作**：停止发起新的 `/deepstack-batch` 或子进程治理调用（可运行 `/deepstack-rollback-check` 将桥接置为 `draining`）。
2. **排空并确认活动子进程**：等待正在执行的异步子进程完成或确认已退出。
3. **核查未决任务与租约**：只读运行 `node scripts/writer-lease.mjs status <repo>` 与 `task-envelope.mjs show/inspect-lock`，若存在未释放租约或未决任务，须人工确认处理，**绝不自动强删锁文件**。
4. **安全回滚卸载与人工强制移除扩展包（R12-05 / R12-07）**：正常回滚 `--uninstall` **必须**提供 `--repo <path>`，仅当 `UNLOCKED`、`activeOps === 0`、零未排空子进程、无其他活跃会话且无 `.tx.lock` / 未终结信封时才执行移除；否则退出 1 并保持扩展与锁文件原封不动。若确需在挂起状态下人工移除扩展包，使用 `--force-remove`（与安全回滚明确区分，**仍绝不删除任何协议锁**）：

```bash
# 安全回滚卸载（需仓库无锁/无活跃操作/无未完任务）
node extensions/deepstack-pi/install.mjs --agent-dir /path/to/agent-dir --uninstall --repo /path/to/repo

# 人工强制仅移除扩展包（保留全部协议锁供后续排障）
node extensions/deepstack-pi/install.mjs --agent-dir /path/to/agent-dir --uninstall --force-remove --repo /path/to/repo
```

安装器若发现未托管同名目录会拒绝覆盖或移除（除非显式 `--force`）。

---

## 3. 配置与工具守卫策略

在目标 Git 仓库提交 `deepstack.config.json`：

```json
{
  "hooks": {
    "protectedPaths": ["evals/", "fixtures/golden.json"],
    "userBashPolicy": "observe"
  }
}
```

- **默认强制保护路径**（即使未配置也生效）：`deepstack.config.json`、`deepstack-quality-gate.json`、`.github/workflows/`、`.git/`、`.gitattributes`。
- **环境变量覆盖/补充**：
  - `DEEPSTACK_PROTECTED_PATHS`：逗号分隔追加受保护相对路径；
  - `DEEPSTACK_USER_BASH_POLICY`：`observe`（默认，仅计数观测）、`block`（阻断 `!` / `!!` 直接执行，返回退出码 126）、`readonly-block`（仅当 `DEEPSTACK_READONLY_LOCK=1` 时阻断）；
  - `DEEPSTACK_READONLY_LOCK=1`：在 `tool_call` 中拒绝所有受管写入工具（`write`/`edit`/`multiedit`/`notebookedit`）。
- **Fail-closed 配置与 Git 故障分类（R12-08 / R12-10）**：`deepstack.config.json` 若为符号链接、目录、JSON 损坏、规则非法、包含 Git content filter（`check-attr`）、工作区内容与 `HEAD` 不一致，或**已提交 `HEAD:deepstack.config.json` 在工作区被删除**，写入工具与 `user_bash` 均 fail-closed 阻断。Git 查询明确区分真实非仓库（`NOT_GIT`）与 Git 缺失/超时/权限错误/损坏 `.git`（`UNKNOWN`），主工作区或跨仓库写入遇 `UNKNOWN` 均立即阻断。
- **异步路径与实时重绑（R12-04 / R12-13）**：按段异步展开符号链接后再处理 `..`（防御 `alias/../protected` 绕过），支持尚未创建的目标文件、跨仓库与嵌套仓库路径，并在 `before_agent_start`、写工具 `tool_call`、`user_bash` 与命令前实时重绑仓库上下文与策略，不在工作区重克隆或切换后复用过期快照。

---

## 4. 覆盖边界与诚实限制（非 OS 沙箱）

| 面 | 行为 | 限制说明 |
|---|---|---|
| `write` / `edit` / `multiedit` / `notebookedit`（含嵌套 `ctx.executeTool`） | 可观察、可阻断（`tool_call` 返回 `{ block: true }`） | 路径检查与 OS 写入间仍存在 TOCTOU 竞态窗口，不可替代第 4 层 OS 隔离 |
| `read` / `grep` / `find` / `ls` | 仅观察 | 只读工具计数 |
| `bash` / `powershell` / 其他自定义工具 | 诚实记为 `unknown-shell-side-effects` / `unknown-tool-side-effects` | **不编写自研通用 Shell 字符串解析器**，无法阻断 shell 重定向或子进程写入 |
| `user_bash`（`!` / `!!`） | 独立钩子观测，可按 `userBashPolicy` 策略阻断 | 不经过 `tool_call` |
| **Pi-Web `/api/terminal` (PTY)** | **不触发 Extension Hook** | 宿主旁路 #1；Managed 模式准入阻断条件 |
| **Subagent（`loadExtensions: false` / 裁剪）** | **可关闭或裁剪扩展** | 宿主旁路 #2；Managed 模式准入阻断条件 |
| **Pi-Web 目录发现 init 抛错** | **宿主 fail-open 启动会话** | 宿主旁路 #3；不可仅凭目录存在宣称受管 |

---

## 5. 内置斜杠命令（`deepstack` 命名空间）

| 命令 | 用途 | 行为边界 |
|---|---|---|
| `/deepstack-status [taskId]` | 按需只读查询 | 异步执行 `writer-lease status` + `staged-check inspect`（可选 `task-envelope verify --verify-git-objects`），更新状态栏与 widget |
| `/deepstack-batch [--plan] <file.json> [--durability strict\|relaxed] [--allow-external-plan]` | 显式用户触发批量治理链 | 先校构建身份、非符号链接、≤64 KiB 与仓内路径边界，按 `lib/flag-schema.mjs` 封闭检验顶层/步骤键、禁 `lock-recover`/`writerToken`/`leaseId` 与同会话自审；`DEEPSTACK_READONLY_LOCK=1` 时拒绝写类型计划（放行只读 `verify`/`show`）；显式附加 `authorizationBoundary`（`caller-declared`、无写/集成授权），绝不是可信 Coordinator/Reviewer 身份或正式写授权来源 |
| `/deepstack-rollback-check` | R12-05 / R12-07 回滚前检查 | 暂停桥接接收新任务、按进程组排空活动子进程、检查其他活跃会话、`UNLOCKED`+`activeOps=0` 与 `.tx.lock`/未终结信封，绝不自动删锁 |

---

## 6. 生命周期与证据语义

- `agent_end` **不是**任务完成（`agent_before_settle` 可继续拉起新一轮）。
- `agent_settled`（含 `aborted: true`）仅表示单轮结束且无自动续跑，**绝不等于任务成功**，也**绝不会**自动生成 `record-verified`、`record-review` 或正式交付记录。
- 会话状态绑定在工厂实例私有 `Map<(sessionId, gitCommonDir), state>` 中；Pi-Web 中保留源会话的 `fork` 不触发父会话 `session_shutdown`，子会话通过独立 `sessionId` 隔离存储。
