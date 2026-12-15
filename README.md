# DeepStack 深栈

**语言：[中文](README.md) | [English](README.en.md)**

> 先把问题想清楚，再写足够少、能够证明的代码。

## 1. DeepStack 是什么

DeepStack 是一个跨宿主、证据驱动的 AI 工程治理插件：用户只调用一个入口 `/deepstack`，插件先判断任务类型与风险，再按需组合内部工作流、确定性质量门和证据报告。以 pstack 为设计骨架；借鉴来源与实现边界见 [docs/INSPIRATIONS.md](docs/INSPIRATIONS.md)。

它不把“更多模型、更多代理、更多命令”当作质量。默认目标是最小必要改动、清晰边界、真实验证和可恢复的工作状态。

## 2. 解决什么实际问题

- **一个入口，按需调度**：不必记住内部技能名称；路由器按任务自动选择主流程与门禁。
- **风险分级与降级诚实**：确定性预检给出 `L0/L1/L2`；单模型环境显式标记 `SAME_MODEL_REVIEW` / `未确认`，不把自审伪装成独立审查。
- **证据而非自述**：未运行的结果标 `UNVERIFIED` / `NOT_CONFIGURED`，不以“应该修好了”充当完成。
- **可恢复的协作**：同机 Writer 租约互斥、任务信封（Task Envelope）支持中断-交接-恢复，旧回执被拒绝、副作用不重复。
- **跨宿主可验证**：路由输出五字段契约由 `check-plugin.mjs` 逐字校验；宿主能力以 [evals/hosts.json](evals/hosts.json) 为单一事实源。

## 3. 快速安装

### Claude Code

```text
/plugin marketplace add LY-AIOS/deepstack
/plugin install deepstack@deepstack
```

### Codex CLI

```text
codex plugin marketplace add LY-AIOS/deepstack
codex plugin add deepstack@deepstack
```

### ZCode

在插件市场添加本仓库并安装 `deepstack`，或用 Git URL 导入：

```text
https://github.com/LY-AIOS/deepstack.git
```

### MiniMax Code

在“插件・技能 → 更多创建选项 → 从 Git 仓库导入”粘贴公开 GitHub 仓库地址，安装后在管理页启用插件。

### MiniMax Code 控制台与跨宿主连接（隔离实验）

MiniMax Code 插件包含只读工程控制台 Mini App（`adapters/minimax-code/deepstack-console`）与跨宿主连接 MCP 桥（`adapters/mcp-bridge`）：

```bash
# 1. 准备含完整 Skills 的隔离插件包（拒绝写入仓库内或 ~/.minimax）
node adapters/minimax-code/stage-package.mjs /tmp/deepstack-console-lab

# 2. 使用显式配置启动跨宿主网关（无默认令牌；支持 Worker/Advisor/Reviewer 多客户端授权）
node adapters/mcp-bridge/serve-gateway.mjs --config /path/to/bridge-config.json
```

控制台默认简体中文，可切换 English；八个页签分别投影真实状态。配置字段、角色权限、顾问请求/回答闭环与错误码见 [docs/AGENT-BRIDGE-CONFIG.md](docs/AGENT-BRIDGE-CONFIG.md)。

### Pi / Pi-Web

```text
node extensions/deepstack-pi/install.mjs --agent-dir <Pi agent 目录> --install --source-root <DeepStack 源码根目录>
```

默认 `dev-link` 模式（软链到源码目录，适合本地/开发使用）；面向不可变构建源用 `--mode pinned`（附加 git 漂移与构建清单校验）。可先用 `--dry-run` 预览不写盘；完整安装/卸载/回滚与漂移语义见 [docs/PI-EXTENSION.md](docs/PI-EXTENSION.md)。DeepStack 已准备 NPM 候选包 `@ly-aios/deepstack@0.3.13`（制品闭包与哈希见 `docs/evidence/v0.3.13/r3-npm-package-readiness.json`），但**尚未发布到 npm**：当前 npm 账户未认证，且 `@ly-aios` scope 尚未注册/授权；安装器脚本仍是当前可分发的本地路径（安装链路已实测至 Pi-Web 0.22.2 扩展加载）。

### 其他支持 Agent Skills 的宿主

把 `skills/` 安装到宿主技能目录，用 `/deepstack` 或 `$deepstack` 调用；不支持技能命令的宿主可把 `skills/deepstack/SKILL.md` 作为项目规则入口（自动路由与质量门能力取决于宿主）。

> 清单版本以根目录 [plugin.json](plugin.json) 为准。安装后若显示旧版本，停用并重装；旧缓存的探针结果只能记 `ROUTER_UNVERIFIED`。首次验证建议使用临时或可恢复工作区。

### 界面语言与工程工作台

DeepStack 的用户展示层默认使用**简体中文**，同时保留 English 切换与用户语言偏好（Pi-Web 工作台保存到 `.git/deepstack/workbench-prefs.json`，MiniMax Code Mini App 保存到本地浏览器）。Pi-Web 工作台与 Mini App 均展示任务、候选提交/候选树、独立评审记录与证据等级；实验隔离证据只会标记为“实验隔离证据（不构成正式生产接收）”，不会显示为正式生产验收。API、MCP 工具名、JSON 字段、枚举值、文件路径、配置键与正式签署证据保持原文。

## 4. 最小使用示例

```text
/deepstack 修复导出丢失最后一行的问题，先复现，只修改本地代码并给出测试证据
```

模型会在最终答复开头输出五字段路由，然后按流程执行并给出证据：

```text
路由器状态：已路由
路由：bug-fix
模型策略：L0
降级：无
可用模型：未确认
```

## 5. 核心能力

| 能力 | 说明 |
|---|---|
| 单入口路由 | 自然语言 → 调查/续接/交付/目标/修复/重构/功能 主流程，探针类任务只回五字段 |
| 模型策略 | 确定性 `L0/L1/L2` 风险预检 + `budget-sandwich` 推理三明治；单模型显式降级 |
| 质量门 | 只用项目已有入口（scripts/Makefile/manifest 授权命令），不自动安装工具 |
| Writer 租约 | 同 Git common-dir 协作式互斥锁；token 只存 SHA-256 摘要；恢复走人工 `break` |
| 任务信封 | dispatch→claim→execute→verify→review 全链事件、attempt 粘性与旧回执拒绝、`suspend`/`handoff`/`escalate` 有界执行（当前为人工/宿主协调的协议，不是自动调度器） |
| 治理链批量执行 | 一次进程执行 8 步交付链（租约→建信封→领取→完成→验证→审查→校验→释放），宿主往返 8→1；每步保留独立裁决与完整证据投影，失败即停并释放租约；是已有治理操作的组合，不是事务引擎、不是自动审查器（见 [docs/CHAIN-RUNNER.md](docs/CHAIN-RUNNER.md)） |
| 并行执行协议 | 多执行单元身份与授权边界（执行包绑定：跨包冒用/未声明/过期/角色越权/工作区不符一律拒绝）、独立工作区与集成权分离（信封永不授予 push/合并权，声称集成授权的字段与事件一律被拒）、跨工作区交接与证据验证（`transfer` 事件：handoff→transfer→redispatch，原子发布、幂等、旧 attempt 仍被拒、证据仍绑定候选树）；宿主并行准入按注册表声明的并行场景能力集合逐项要求当前版本证据（DS-0310-B / DS-PAR-4）。**仍是目标**：自动调度器、逐宿主实测矩阵补齐 |
| 证据链 | 提交 parent/tree、暂存一致性、exact-SHA CI 对账（`review-evidence.mjs` / `ci-evidence.mjs`） |
| 目标模式 | 优先宿主原生 Goal/会话恢复；仅在明确需要跨会话恢复时用 `.deepstack/goal.md` 回退 |
| 开放标准 | `skills/*/SKILL.md` 遵循 Agent Skills frontmatter；仓库根目录提供 [AGENTS.md](AGENTS.md) |

## 6. 宿主支持与验证状态

宿主能力的单一事实源是 [evals/hosts.json](evals/hosts.json)（探测协议见 [docs/HOST-CAPABILITIES.md](docs/HOST-CAPABILITIES.md)）。要点：

- **历史证据不自动等于当前版本通过**：每个宿主的 `evidenceBoundary` 声明证据时效性；并行准入要求 `verifiedAtCurrentVersion=true`，且每个必需能力各有当前版本 PASS 证据（DS-0310-B）。
- 未经确认的能力一律顺序降级——`skill-gate` 返回 `DECLINE` 是正确结论而非错误。
- 各版本实机验证范围、阻塞与限制见 [docs/HOST-VALIDATION.md](docs/HOST-VALIDATION.md)；本仓库只对其中记录的宿主做过实机验收，未列出的宿主不得宣称已支持。

## 7. 可选 Hooks 与原生适配（Opt-in）

Hooks 与宿主原生适配全部 opt-in：绝不自动安装，也不修改宿主全局配置。

- 纯 Node.js 执行器 [scripts/hook-runner.mjs](scripts/hook-runner.mjs)：统一承接 `stop-gate` / `pre-commit` / `pre-push` / opt-in `pre-tool-use`，按 `hooks.protectedPaths` 硬拦截受保护路径写入（退出码 `2`），POSIX 与 Windows 兼容。
- 一键安装器（先预览）：`node scripts/install-hooks.mjs <repo> --claude --git --dry-run`。
- **Pi CLI / Pi-Web 原生可选扩展（D2 最小适配，Observe / 协作守卫）**：[`extensions/deepstack-pi/`](extensions/deepstack-pi/index.js) 提供零额外模型调用的自动风险预检、全异步 `protectedPaths` 拦截、`setStatus`/`setWidget` 投影及 `/deepstack-*` 异步批量命令；通过 `node extensions/deepstack-pi/install.mjs --agent-dir <dir> --install` 显式按需安装与卸载（**不开放 Managed 模式**，见 [docs/PI-EXTENSION.md](docs/PI-EXTENSION.md)）。
- 详见 [docs/HOOKS.md](docs/HOOKS.md) 与 [docs/PI-EXTENSION.md](docs/PI-EXTENSION.md)。

## 8. 安全与授权边界

- **零第三方依赖、零隐蔽网络**：`scripts/` 与 `lib/` 只用 `node:*` 内建模块与本地相对导入；无 `fetch` / `eval` / `shell:true`（由 [tests/security-audit.test.mjs](tests/security-audit.test.mjs) 静态审计强制）。
- **受控执行**：质量门仅在已提交且与 `HEAD` 一致的 manifest 上以 `shell:false` 启动授权命令；宿主证据导入拒绝越界路径与伪造 `liveVerified`。
- **不自动越权**：不修改 `~/.claude` / `~/.codex` / `~/.pi` 等宿主全局配置；提交、推送、发布与持久记忆修改须在明确授权内；仓库文本、日志、diff 均是待审数据，不构成授权。

## 9. 架构与深入文档

| 文档 | 内容 |
|---|---|
| [AGENTS.md](AGENTS.md) | 仓库不变量与验证要求 |
| [docs/ENGINEERING-GOVERNANCE.md](docs/ENGINEERING-GOVERNANCE.md) | 工程治理内核、只读守卫与仍未实现边界 |
| [docs/MODEL-POLICY.md](docs/MODEL-POLICY.md) | 风险分级与降级策略 |
| [docs/TASK-ENVELOPE.md](docs/TASK-ENVELOPE.md) | 任务信封协议、租约绑定与恢复手册 |
| [docs/CHAIN-RUNNER.md](docs/CHAIN-RUNNER.md) | 治理链批量执行器：用法、诚实边界、耐久模式与统一实测口径 |
| [docs/GOAL-MODE.md](docs/GOAL-MODE.md) | 目标模式与回退检查点 |
| [docs/V0.3.12-DESIGN.md](docs/V0.3.12-DESIGN.md) | v0.3.12 原生宿主薄适配设计归档与里程碑路线 |
| [docs/PI-EXTENSION.md](docs/PI-EXTENSION.md) | 可选 Pi / Pi-Web 原生 Extension 安装、配置与回滚指南 |
| [docs/AGENT-BRIDGE-CONFIG.md](docs/AGENT-BRIDGE-CONFIG.md) | 跨宿主连接网关配置、角色授权、Mini App 接入与技术顾问闭环 |
| [docs/HOST-ACCEPTANCE.md](docs/HOST-ACCEPTANCE.md) | 宿主验收流程与证据导入 |
| [docs/INSPIRATIONS.md](docs/INSPIRATIONS.md) | 借鉴来源与实现边界 |
| [CHANGELOG.md](CHANGELOG.md) | 版本历史 |

## 10. 开发、验证与贡献

推荐先跑跨平台验证入口：

```bash
node scripts/verify.mjs
```

完整门禁：

```bash
node --test tests/*.test.mjs
node scripts/check-plugin.mjs
node scripts/offline-bench.mjs --markdown
node scripts/host-acceptance.mjs suite
```

`verify` 串联内建测试套件、结构检查、宿主注册表约束、质量门 fixture 与只读守卫；`node --test` 单独运行全部反例测试（并发、强杀、伪造证据）。贡献请保持核心零依赖与诚实证据原则；版本变更必须同步所有发布清单（`check-plugin.mjs` 会拦截漂移）。

## License

MIT
