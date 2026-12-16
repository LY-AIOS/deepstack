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

### 2.1 分发状态（截至 2026-12-16，v0.3.14 正式发布）

v0.3.13 曾以 `@ly-aios/deepstack@0.3.13` 发布到 npm 与 GitHub Release，但正式 tarball 缺少插件清单与 Skill 引用的文档（Issue #36：解包根 `check-plugin` 12 ERROR）。v0.3.14 修复了分发闭包并已正式发布（GitHub Tag/Release `v0.3.14`）；NPM 分发为独立通道，按同一已验证 tarball 单独登记。

- `package.json` 的 `files` 现包含 `.claude-plugin/`、`.zcode-plugin/` 与 Skill 引用闭包的 7 份 `docs/*.md`（以及 `CHANGELOG.md`）；不打包 `docs/evidence/`、`tests/`、`fixtures/`、`templates/` 等非运行时材料。解包根可直接运行 `node scripts/check-plugin.mjs`（期望 `OK plugin manifests=3 skills=14 route_cases=10`）。
- 公开制品门禁 `node scripts/release-artifact.mjs` 执行真实 `npm pack` → 全新空目录解包 → 解包根 `check-plugin` → Skill 文档引用闭包 → Pi-Web 扩展与 14 项 Skills 模拟宿主注册（mock API，非真实宿主进程）→ MiniMax Code 暂存（含 7 份 docs 闭包、被引用的 `evals/*.json` 与暂存根引用校验）及运行依赖 → CLI 入口真实行为 → 文件清单/哈希/敏感信息/零外部依赖导入闭包；完整记录见 `docs/evidence/v0.3.14/release-artifact.json`。真实宿主加载与真实模型任务的证据等级见 `docs/VERIFICATION.md` 与 `docs/evidence/v0.3.14/host-artifact-smoke.json`。
- `deepstack-verify` 不再作为公开 CLI 发布；`scripts/verify.mjs` 是源码仓库开发门禁，在安装包内会显式返回 `SOURCE_REPOSITORY_ONLY`（退出码 2）。安装与校验步骤见 `docs/INSTALL-v0.3.14.md`。
- 发布身份不变：npm 包名为 `@ly-aios/deepstack`；`publishConfig.access` 为 `public`。插件身份仍为无作用域的 `deepstack`（`plugin.json`、`.claude-plugin`、`.zcode-plugin` 三处一致），`check-plugin` 比较 npm 名时剥离 scope，并有测试覆盖「允许 scope、禁止 basename 不一致」。
- 分发状态：GitHub Tag/Release `v0.3.14` 已发布；`npm publish` 独立执行并单独登记结果。
- pi-web 包源解析已验证支持 `npm:` 前缀与绝对路径；官方安装为路径式（`install.mjs` → `<agent-dir>/extensions/`，已实测被 Pi-Web 0.22.2 加载），不依赖 npm 名称解析，名称占用不影响上述安装路径。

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

---

## 7. Managed 实验模式信任边界（默认关闭，未准入）

> `DEEPSTACK_MANAGED_EXPERIMENTAL=1` 仅用于隔离实验。正式 `Managed:YES` 需要本节全部条件、外部控制平面 A–E 与真实联合验收同时成立；扩展自身不会把实验授权写成正式集成权。

### 7.1 信任根、祖先路径与文件所有权

- `trust.json`、`grant.json`、`revocation.json` 及其**全部祖先目录**必须由 root 或专用可信部署者 UID 持有；执行 UID 不得拥有、不得可写。`uid === 0`、属主为执行 UID、`o+w`、或执行 UID 实际可写均 fail-closed。代码只能证明“执行 UID 不是属主且实际不可写”；“由 root/专用部署者持有”是部署者必须保证的运维前提，不由扩展自证。
- 信任文件建议 `0444`，信任目录 `0555`；禁止符号链接；每次启动/刷新都校验祖先链，**不因文件 SHA-256 正确而放行可写目录**。
- 信任根、公钥与 `expectedBuildManifestSha256` 只能由外部控制面写入；扩展不提供写入信任配置的命令，也不把信任材料放进 Agent 可读的工作区。

### 7.2 实际执行身份

- 仅 POSIX：`process.getuid()` / `process.geteuid()` 必须可用且均不为 0。有效 UID（euid）用于文件属主/写权限判定与 `grant.audience.osUid` 绑定；real UID 为 0 也拒绝（可重新提权）。
- 内核 `access(2)` 的 `W_OK` 探针在部分 POSIX 实现按 real UID/GID 判定。正常部署 real==euid；若使用 setuid-like 启动使 real≠euid（且两者均非 root），ACL 仅授予 euid 的写权限可能漏判，此类部署必须由 OS 隔离与部署审计兜底，不能只依赖本扩展。
- `grant.audience.hostId` 必须匹配 `trust.json` 的 `hostId`；声明了 `hostSessionId` 的 grant 必须匹配宿主真实 `sessionId`。`sessionId` 只证明宿主上下文，不构成角色可信。
- Windows 或无法取得 POSIX UID 时 Managed 准入失败，**不得**降级为 Observe 后宣称受管。

### 7.3 跨重启撤销水位（外部控制面持久化）

- 扩展内的 `managedWatermarksByTrust` 仅存活于当前进程：同进程内 epoch/generation 单调递增，**进程重启后归零**。
- 跨重启防重放**必须**由外部可信控制面持久化已观察到的最大 `lastRevocationEpoch` / `lastGrantGeneration`，并在每次部署时把不低于该值的 `minRevocationEpoch` / `minGrantGeneration` 写入只读 `trust.json`；控制面还必须在 `maxOfflineGraceSeconds` 内换发新的签名撤销快照。
- DeepStack **不写本地水位文件**、不建立第二套持久化权威。`/deepstack-status` 输出的 `managedRevocationEpoch` 仅报告本进程实际验证过的 epoch，供控制面核对。
- 未设置外部下限的部署只具备进程内防重放，**不得**宣称具备跨重启撤销保证。

### 7.4 正式接收（formal）绑定

`evaluateExternalAcceptancePolicy({ acceptanceMode: 'formal' })` 要求显式且完整的绑定，缺一即拒收：

- **候选**：`candidateSha` 与 `candidateTreeSha` 均必填；envelope 的 `taskId`、`attempt`、`candidateHeadSha`、`candidateTreeSha`、`binding.packageId` 必填并与候选一致。
- **身份**：executor/reviewer 均须 `identityTrust === 'authority-authorized'`；双方 grant 的 `authorityId`、`packageId`、`taskId`、`attempt`、`project`、`audience`、`hostSessionId` 必填，双方 `authorityId` 一致，且 `revocationEpoch` 为正整数。
- **审阅**：独立会话、与双方 grant 的 `hostSessionId` 一致、绑定候选 SHA/tree/task/attempt/grantId，且时间位于 reviewer grant 窗口内。
- **CI 与外部验收门**：CI 必须 PASS 且绑定候选 SHA/tree/project；验收门必须 `ACCEPTED` 且携带候选 SHA/tree、`taskId`、`attempt`、`project`。
- `lab-experimental` 保留既有宽松输入契约，但**永远不得**产生 `formalAcceptance: true`。

---

## 8. 工程工作台（/deepstack）界面说明

- **默认简体中文，可切换 English**：TUI 回退与 Pi-Web 右侧面板均默认中文；语言偏好通过界面消息 `set-locale` 持久化到 `.git/deepstack/workbench-prefs.json`（仅接受 `zh` / `en`），并随属性投影在下次打开时恢复。
- **任务/候选/评审投影**：工作台展示当前任务信封状态、attempt（事件文件按数值 attempt 与规范类别顺序折叠，attempt≥10 不再受字典序影响）、候选提交与候选树、CI 证据绑定、独立评审记录（评审者、评审会话、绑定任务/attempt/候选 SHA/候选树、独立性、身份信任、证据引用与摘要）以及证据等级。
- **证据等级不越权展示**：`experimental-isolated-lab` 或未授予正式接收的评审只显示为“实验隔离证据（不构成正式生产接收）”；未绑定/无法验证的评审显示为 UNKNOWN/未验证；`formalAcceptance` 始终为 `NOT_QUALIFIED`。
- **技术顾问请求必须绑定**：工作台发起的咨询请求会绑定当前任务的 `taskId`、`attempt` 与桥接会话 `sessionId`；缺少任一绑定或任务信封 attempt 与桥接会话 attempt 不一致即拒绝并记录本地拒绝原因，不再写出无法回答的悬空请求。请求通过共享加锁登记事务写入 `.git/deepstack/bridge-requests.json`，以持久化账本执行每任务预算准入，并在登记成功后才展示为待回答；登记失败（锁忙、读写失败、文件损坏）显示本地拒绝原因，不显示虚假成功；登记文件不可读或损坏时用量显示为未知，不显示为 0/3。请求与回答经该登记文件与顾问闭环同步，工作台展示待回答/已回答结果、建议、风险与建议验证项。
