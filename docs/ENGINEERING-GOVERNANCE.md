# DeepStack 工程治理内核（Node.js）

> 该模块以原生 Node.js 实现可复用的工程治理门禁，不包含任何特定外部项目的状态、业务契约、标签、原始脚本或私有记录。**外部项目既有的流程工具与 Authority 独立保留，DeepStack 不删除、不修改、不自动替换。** 各项目仓库仍然是各自唯一事实源。

## 当前边界

- Git：`main-only` 和 `branch-pr` 两种**显式**项目工作流。没有配置时不猜测模式，也不自动授予写入。
- 协作：同一 Git common-dir 内的协作式 Writer 锁；**不是跨主机分布式锁**，也不能代替服务端分支保护或用户授权。
- 证据：提交前检查与推送前重核真实远端基线；精确 SHA、必需工作流的 GitHub Actions 验证。没有工作流列表、网络不可用或数据缺失时返回 `UNKNOWN`，不能当作 `PASS`。
- 质量：保留 schema 1 的既有 `npm run` 清单；schema 2 以仓库内**已提交且工作区内容与 HEAD 完全一致**的 manifest 授权 argv 形式的 Python/Node 等检查命令。它是**可信项目命令执行器**，不是对不可信仓库的沙箱。
- 任务：DeepStack 的 Goal 与项目既有 CURRENT/TODO 不得并列为同一事实的第二份状态。项目已有权威任务入口时必须复用。

## 项目配置（示例，不自动向其他项目写入）

项目根目录 `deepstack.config.json`：

```json
{
  "git": {
    "workflow": "main-only",
    "baseBranch": "main",
    "remote": "origin",
    "writerPolicy": "local"
  }
}
```

`branch-pr` 使用 `"workflow": "branch-pr"`，没有声明 `writerPolicy` 时默认为 `none`；main-only 默认为 `local`。这是工作流配置，不是运行时进度数据库，也不修改 git 分支规则。已有 Git Hook、仓库 Authority 和实际 CI 仍须独立满足。

## 写入准入与 Git 工作流

当目标项目是外部仓库时，先将 `$DEEPSTACK_ROOT` 设为 DeepStack 插件根目录（优先级：`${CLAUDE_PLUGIN_ROOT}` → `${DEEPSTACK_ROOT}` → 插件包根目录）；以下示例均可通过 `node "$DEEPSTACK_ROOT/scripts/..."` 直接对目标项目运行：

```bash
# 设置 DEEPSTACK_ROOT 指向 DeepStack 源/插件目录，下方路径换为目标项目仓库：
node "$DEEPSTACK_ROOT/scripts/scm-workflow.mjs" check /path/to/project
node "$DEEPSTACK_ROOT/scripts/writer-lease.mjs" status /path/to/project
node "$DEEPSTACK_ROOT/scripts/writer-lease.mjs" acquire /path/to/project my-agent
# acquire 返回一次性 token；安全地设置到当前会话环境，不提交或输出到仓库日志。
export DEEPSTACK_WRITER_TOKEN='<acquire-token>'
node "$DEEPSTACK_ROOT/scripts/scm-workflow.mjs" preflight /path/to/project
# 按项目 Authority 完成授权的开发、测试、diff review 与 commit。
node "$DEEPSTACK_ROOT/scripts/scm-workflow.mjs" push-check /path/to/project
# 在远端未发生变化、拥有推送授权且验证通过的前提下，由调用方安全推送。
node "$DEEPSTACK_ROOT/scripts/writer-lease.mjs" release /path/to/project
# 仅在人工确认原持有会话已结束后才可解锁；--expect-id 必须是 status 刚显示的 lease id，锁已被他人接管则拒绝：
# node "$DEEPSTACK_ROOT/scripts/writer-lease.mjs" break /path/to/project --force --reason "confirmed dead agent" --expect-id '<lease-id>'
```

`check` 仅检查 Git 与真实远端，不签发写入权限。`preflight` 仅在干净、与远端同步且满足本地 Writer 规则时生成 `.git/deepstack/preflight.json`；失败不会生成有效凭证。`push-check` 允许本地 HEAD 在原基线上增量提交，但远端不得发生变化；禁止使用 force push、reset 或历史重写来消除失败。

预检凭证是可复核的**本地缓存证据**，不是加密授权票据、操作系统隔离或网络分布式租约。跨机器写入必须另外使用已有的共享 Writer 控制、项目级权限和受保护的集成通道。

Writer 租约**故意没有 TTL 或心跳**：租约代表"谁有权写"，不是"进程是否活着"，自动过期会让两个写者同时获得资格。代价是执行者会话死亡后 PM 层锁会悬挂，直到人工用 `writer-lease.mjs break --expect-id <id>` 核实并清除（`status` 的 `ageMs` 与 `acquirePidAlive` 只用于人判断，不代表持有者存活；pid 复用也不转移所有权）。需要无人值守补偿时，应由治理侧告警钩子提醒人工，而不是让租约自行回收。

Writer 锁的所有者是**持有 token 的 Agent 会话**，不是某个进程。`acquire` 由一次性 CLI 执行，`status` 中的 `pid` / `acquirePidAlive` 只描述那个早已退出的 CLI，对持有会话是否存活**不提供任何信息**；PID 不存在、被复用或长时间无活动都不会转移所有权。锁遗留时**不自动抢锁**，处理顺序固定为：`status` → 人工与持有会话确认 → `break --force --reason <text> --expect-id <status 显示的 id>`。获取（`mkdir`）与释放（只删除自己的成员文件，再移除空目录）都是原子操作：旧 Writer 的过期 `release` 最多返回 `replacedBy`，不会删除接管者的锁；`break` 绑定人工实际看到的锁，锁在观察之后被替换即拒绝。锁成员文件只保存 token 的 SHA-256 摘要（schema 3），token 本体只在 `acquire` 结果里交付一次，读盘（包括同 UID 的其他会话）不可还原为可用凭据；丢失 token 即失去租约，恢复只能走人工 `break`。获取过程中被强杀会留下 `EMPTY` 或 `CORRUPT` 状态，同样只能由人工以 `--expect-id unknown` 清除。

## 任务信封与接管协议（可选，仅多执行者时启用）

多执行者协作（派发→领取→回执→接管）需要可核验的写资格与证据边界时才启用协议层，协议定义见 [TASK-ENVELOPE.md](./TASK-ENVELOPE.md)。要点：

- 信封是纯数据（id / git SHA / 引用），**不是任务事实源**：权威仍是项目的 CURRENT/Issue/Goal；秘密只走环境变量。
- 事件文件在 `<git-common-dir>/deepstack/envelopes/` 原子发布（临时文件 → fsync → `link()`），跨 worktree 共享；独占名下的非法内容视为外来污染，**只人工清理**，协议不会自动删除。
- 执行者命令（claim/complete/handoff/suspend/resume）必须持活动租约；旧 attempt 的写入被 `stale-attempt` 拒绝；回执与交接共用同一终态名，结构上不可能双终态。
- 独立审查要求**双方可信会话 id 在场且不同**；仅模型名不同不算独立，身份不可验证时状态停在 VERIFIED。
- 有界执行：根因按 canonical 键计数、候选树不变视为无进展；达到上限后必须 `escalate` 安全停止，不得静默再试。

## 质量门：混合 Python + Node 项目

项目根目录声明并提交 `deepstack-quality-gate.json`：

```json
{
  "schema": 2,
  "readonlySkipCategories": ["format"],
  "components": {
    "backend": {
      "cwd": ".",
      "allow": {
        "test": {"executable": "python3", "args": ["-m", "unittest", "discover", "-s", "tests"]}
      }
    },
    "web": {
      "cwd": "web",
      "allow": {
        "test": {"executable": "npm", "args": ["run", "test"]},
        "type": {"executable": "npm", "args": ["run", "typecheck"]}
      }
    }
  }
}
```

```bash
node scripts/quality-gate.mjs plan /path/to/project --manifest /path/to/project/deepstack-quality-gate.json
node scripts/quality-gate.mjs run /path/to/project --manifest /path/to/project/deepstack-quality-gate.json --component backend --category test
node scripts/quality-gate.mjs run /path/to/project --manifest /path/to/project/deepstack-quality-gate.json --component web --category test
# 可选 --compact：供 Agent 消费的单行降噪输出（含 nextAction；quality-gate FAIL/TIMEOUT 另附去 ANSI 报错摘要）
node scripts/quality-gate.mjs run /path/to/project --manifest /path/to/project/deepstack-quality-gate.json --component backend --category test --compact
```

> 除 `quality-gate.mjs` 与 `project-doctor.mjs` 外，`staged-check.mjs`、`ci-evidence.mjs`、`review-evidence.mjs`、`host-acceptance.mjs`、`goal-state.mjs`、`issue-governance.mjs`、`check-plugin.mjs`、`model-policy.mjs`（清晰 L0 仅输出转录字段 tier/triggers/fallback，升档或非默认预设时保持全量）也均支持 `--compact`：输出单行精简 JSON，并在失败/阻断时附带 `nextAction` 修复指引；不传 `--compact` 时保持完整默认输出不变。

执行器以 `spawnSync(executable, args, {shell:false})` 执行，拒绝相对工作目录越界、仓库外或未提交 manifest、与 HEAD 不一致的 manifest、动态覆盖和 shell wrapper。**manifest 是与源码同等可信的可执行配置**；目前只允许执行 HEAD 已提交且未被本地改写的 manifest。如果需要新增或修改 manifest，应先在项目正常代码审查流程中提交它，再使用新的授权命令。它授权的脚本仍可能改变文件或访问资源。`readonly` 仅限制指定的类别，不是操作系统只读沙箱。缺少命令不构成测试通过。

## CI 验证与诚实完成条件

```bash
node scripts/ci-evidence.mjs /path/to/project <完整40位实现提交SHA> --required '<必需工作流名>'
```

结果：`PASS` / `FAIL` / `UNKNOWN`，且必须逐个报告要求的工作流。当前使用已有 `gh` CLI 和 GitHub Actions；仅验证真实执行记录，不能证实模型语义评审或人工验收。项目的人工门禁不能被脚本代签。

## 离线测试

`node scripts/verify.mjs` 会额外执行本模块的 Node 内建测试，包含分支限制、远端变化、脏工作树、锁冲突、凭证伪造、混合栈命令、越界拒绝、超时及 CI 缺失等反例。现有 Goal、宿主路由和质量门 schema 1 均保留。

## Agent 项目冷启动（第四批：只读）

`/deepstack` 的宿主 Agent 必须优先确认**目标仓库**及项目 Authority。DeepStack 新增只读 Node.js 入口，不复制外部项目任务、状态或规则，也不从 Issue 候选直接决定执行。

```bash
# 在 DeepStack 安装目录运行；可以传目标 Git 仓库或其任意子目录（加 --compact 输出精简单行 JSON）
node scripts/project-doctor.mjs /path/to/project
```

输出 `READONLY_READY` / `BLOCKED` / `CONFLICT` / `UNKNOWN` / `NOT_CONFIGURED`；其中 `BLOCKED` 指不能自动写入，**不妨碍人工只读排障**。结果包括真实 Git 工作流检查、仓库权威文件**路径**、`.project/TODO.md` 中 `[>]` 声明的数量及有限摘要、根目录 Python/Node 探测。读取单条 CURRENT 只是识别**项目声明**，**不等于任务范围、Owner 授权或 Writer 准入**。遇到多条 CURRENT 会明确标记 `CONFLICT`；没有项目 `deepstack.config.json`，不猜测为 main-only，也不自行创建项目配置。探测不到技术栈不代表可以跳过验证；真正执行的检查仍由项目已授权的质量门清单定义。

可选会话启动适配器：

```bash
# 当前 Agent 宿主允许配置 SessionStart 命令时，将此脚本作为命令钩子。
# 宿主可通过 stdin 传入 JSON，包含 cwd；也可设置 DEEPSTACK_PROJECT_ROOT。
node /path/to/deepstack/scripts/agent-preflight.mjs
```

此适配器只把简短的诊断与只读仓库画像（一级目录、`deepstack-quality-gate.json` / `package.json` 已配置命令、`hooks.protectedPaths` 受保护路径）注入当前会话，**不自动安装 Hook**、不取 Writer 锁、不签发开工凭证、不运行测试，也不进行 git commit/push。不同 Agent 的 Hook 注册格式须依各宿主的真实接口配置并单独验收；仅复制 SKILL.md、缺少 Node.js 或不可访问 DeepStack 脚本时，应显示 `NOT_CONFIGURED/UNKNOWN`，不能声称自动冷启动已验证。

当目标仓库存在完整的项目 Authority 时，先由 Agent 读取相应文件和合同，再进入本仓库的受控 Git/质量门流程。避免另建通用任务阶段表、Goal 数据库或与既有 CURRENT 平行的第二套事实源。

## 暂存区一致性与只读评审证据（第三批）

传统的预提交检查常见「已暂存 A、工作区变为 B，却对 B 执行检查后提交 A」的风险。新增纯 Node.js 检查，不重新实现 Python 或 Node 技术栈的测试框架：

```bash
# 在 DeepStack 安装目录运行，下方路径为目标项目
node scripts/staged-check.mjs inspect /path/to/project
node scripts/staged-check.mjs run /path/to/project \
  --manifest /path/to/project/deepstack-quality-gate.json --component backend --category test \
  > /tmp/deepstack-backend-test.json
```

只有 Git index 有变更、暂存内容与工作区一致、没有未跟踪文件，才执行项目可信质量门。测试运行之后再次取 Git HEAD、index tree 与工作区快照，任何暂存区被改、未暂存改动或新生成的未跟踪文件都会使结果变为 `FAIL`。如果未暂存文件参与模块导入，风险尤其明显，故这里保守拒绝未跟踪文件。检查本身并非沙箱；忽略文件和运行中瞬时副作用不能由此保证。运行记录包含 `headSha`（提交前父提交）及 `indexTreeSha`（当时暂存的整棵树）；若测试只在非暂存工作区运行，不构成这种证据。

项目把需要的工程验证配置在**提交过的** `deepstack.config.json` 中：

```json
{
  "verification": {
    "requiredWorkflows": ["validate"],
    "requiredLocalChecks": [
      {"component": "backend", "category": "test"},
      {"component": "web", "category": "test"}
    ]
  }
}
```

其中的 `validate` 只是示例，真实必需工作流由该项目声明。`requiredLocalChecks: []` 必须**显式**写出才允许只用 CI 准备评审；不配置不会默认为零要求。提交前可将多个本地检查的 JSON 记录到仓库外临时路径；提交后运行：

```bash
node scripts/review-evidence.mjs /path/to/project <完整40位实现提交SHA> \
  --check-report /tmp/deepstack-backend-test.json \
  --check-report /tmp/deepstack-web-test.json
```

评审入口**从被评审提交自身及父提交/基线读取版本化 `deepstack.config.json`**，核对真实 Git commit 的父 SHA 与 tree SHA 是否等于检查时的快照，即时查询 GitHub Actions 的 exact-SHA 工作流身份与 Job 实际执行状态（拒绝 0 Job、全 skipped、工作流重名碰撞），并阻止待审提交在未传 `--allow-policy-change` 时削弱基线验证要求或修改 `.github/workflows/`、`deepstack.config.json`、`deepstack-quality-gate.json`。输出 `READY_FOR_HUMAN_REVIEW` / `INCOMPLETE` / `BLOCKED`；`trustBoundaries` 明确区分「本地未签名自报（`caller-self-reported-unsigned`）」、「独立远程 CI（`independent-remote-github-actions`）」与唯一人工裁决字段 `WAIT_HUMAN`。CLI 不直接触发 `git commit`、push、PR 合并或 Issue 状态修改。

这些脚本不取代原有 `node scripts/quality-gate.mjs` 的执行能力，也不要求另建 CI/进度状态数据库。新项目不使用 DeepStack 的暂存区质量门时仍可单独使用原有质量门，但不能把它的检查输出冒充暂存一致性证明。

## GitHub Issues 与反例矩阵（第二批）

DeepStack 已提供原生 Node.js 的 `scripts/issue-governance.mjs`：从 GitHub Issues **实时读取**索引标签和验收边界，输出状态分布、按 `REWORK → READY → NEEDS_VERIFY` 排序的**候选列表**及未验证反例矩阵。**候选≠CURRENT≠执行授权**；具体执行仍必须先遵守项目 `AGENTS.md` / CURRENT / 权限约束。工具不修改 GitHub Issue、不维护离线任务数据库，也不会凭评论日期或提交关键词自动判定工程完成。

在项目 `deepstack.config.json` 增加适配声明（下列只是示例，状态标签完全由项目维护）：

```json
{
  "issueIndex": {
    "marker": "delivery-index/v1",
    "statusLabels": {
      "workflow:rework": "REWORK",
      "workflow:ready": "READY",
      "workflow:needs-verify": "NEEDS_VERIFY",
      "workflow:done": "DONE"
    },
    "ownerGateLabels": ["owner:required"],
    "boundarySection": "Acceptance Criteria",
    "matrixDir": ".project/matrices"
  }
}
```

```bash
node scripts/issue-governance.mjs status /path/to/project
node scripts/issue-governance.mjs candidates /path/to/project
node scripts/issue-governance.mjs matrix /path/to/project --issue 123
# 只有明确授权写文件时才指定 --write，且永不覆盖既有人工内容
node scripts/issue-governance.mjs matrix /path/to/project --issue 123 --write
```

其中 `issueIndex` 只描述如何读取已有原生 Issue，不得变成另一套人工维护的任务列表。`matrix` 只输出反例义务和 `UNVERIFIED`，不把文案匹配、测试文件存在或模型自述当作覆盖通过。

## 尚未纳入核心的能力

特定项目的 GitHub Issue 专属父子关系适配、自定义阶段推导、完整 Review Pack、质量记分和进度视图**尚未纳入此核心**。未来如要支持这些能力，需要先抽象通用语义再用 Node.js 实现，且不要求目标项目删除或停用既有流程工具；任何外部项目接入都必须以显式配置和独立验证为前提。

## 多执行单元并行（DS-PAR 边界）

DeepStack 支持的并行形式是"多个独立执行单元 + 协作式租约 + 信封接力"，不是自动调度器：并发准入逐项依赖当前版本证据（DS-0310-B），未确认能力一律顺序降级。工作区（开发权）与正式集成权（push/合并）始终分离，集成权由项目权威侧唯一集成者行使；跨工作区/跨宿主接力经外部协调者表达，协议不引入第二权威、分布式锁或自动任务事实源。

**已实现（协议侧，DS-PAR-1~4）**：

- **执行包绑定**：任务身份可声明执行包（包 id、授权角色、签发者、绑定工作区、有效期），Writer 租约可绑定同一组标识；领取动作比对"当前租约实际绑定的包"，跨包冒用/未声明包/过期包/角色越权/工作区不符一律 fail-closed（`package-*`、`workspace-*`）。身份仍是**调用方声明**，不是已验证凭据。
- **集成权分离**：信封只记录候选与证据，从不授予 push/合并等正式集成权；任何声称携带集成授权的字段或事件一律被拒（`integration-right-claimed`），派生视图显式给出 `integration.rights: 'none'`。
- **跨工作区接力**：`transfer` 事件表达 handoff→transfer→redispatch；原子发布、同载荷幂等、旧 attempt 写入仍被 `stale-attempt` 拒绝、证据仍绑定候选树、目标执行包/工作区强制生效。
- **宿主并行准入矩阵**：注册表声明并行场景能力集合，逐能力要求当前版本 PASS 证据，缺一即顺序降级并给出逐能力矩阵。

**仍是目标**：自动调度器、跨主机分布式锁、逐宿主并行能力实测矩阵补齐、多执行包权威识别与冲突裁决、工作区的实际创建与隔离。

DS-PAR 目标能力清单、已实现与未实现的逐条状态见 [TASK-ENVELOPE.md](./TASK-ENVELOPE.md)「并行执行协议」与「并行执行目标协议」两节。
