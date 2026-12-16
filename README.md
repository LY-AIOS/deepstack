<div align="center">

# DeepStack 深栈

**先想清楚问题，再写足够少、能够证明的代码。**

[![Release](https://img.shields.io/github/v/release/LY-AIOS/deepstack?label=Release&color=2563eb)](https://github.com/LY-AIOS/deepstack/releases/tag/v0.3.14)
[![npm](https://img.shields.io/npm/v/%40ly-aios%2Fdeepstack?label=npm&color=cb3837)](https://www.npmjs.com/package/@ly-aios/deepstack)
[![License: MIT](https://img.shields.io/badge/License-MIT-10b981.svg)](LICENSE)
[![Node.js ESM](https://img.shields.io/badge/Node.js-ESM%20%C2%B7%20Zero%20Deps-339933.svg)](package.json)

**语言**：**简体中文** | [English](README.en.md)

[快速安装](#-快速安装) · [工作台与跨宿主](#-工程工作台与跨宿主连接) · [核心能力](#-核心能力) · [宿主状态](#-宿主支持与验证状态) · [更新日志](CHANGELOG.md) · [深入文档](#-架构与深入文档)

</div>

---

> [!NOTE]
> DeepStack 是一个跨宿主、证据驱动的 AI 工程治理插件与确定性协议工具包（纯 Node.js ESM，核心零第三方依赖）。用户只调用单一入口 `/deepstack`，插件先判断任务类型与风险等级，再按需调度内部工作流、确定性质量门与可验证证据链。以 `pstack` 为设计骨架，借鉴来源与实现边界见 [docs/INSPIRATIONS.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/INSPIRATIONS.md)。

---

## ✨ 解决什么实际问题

| 痛点 | DeepStack 的工程解法 |
|---|---|
| **命令繁杂、流程割裂** | **单入口按需路由**：统一 `/deepstack` 入口，自动识别调查、续接、修复、重构、功能、交付与目标模式，不强迫记忆内部技能名。 |
| **盲目堆叠模型与自审** | **风险分级与降级诚实**：确定性预检给出 `L0 / L1 / L2`；单模型环境显式标出 `SAME_MODEL_REVIEW` / `未确认`，绝不把自审伪装成独立审查。 |
| **口头“已修复”缺少实证** | **证据优先**：未运行的检查一律标记 `UNVERIFIED` / `NOT_CONFIGURED`，提交与评审必须绑定真实测试、暂存一致性与 CI 证据。 |
| **多会话并发写冲突与崩溃丢失** | **可恢复协议**：同 Git `common-dir` Writer 租约互斥（token 仅存 SHA-256 摘要）+ 任务信封（Task Envelope）支持中断、交接与恢复，拒绝旧回执、不重复副作用。 |
| **跨宿主行为漂移** | **契约与单一事实源**：路由输出五字段契约由 `check-plugin.mjs` 逐字校验；宿主能力以 [evals/hosts.json](evals/hosts.json) 为唯一事实源。 |

---

## 📦 快速安装

> [!TIP]
> 清单版本以根目录 [plugin.json](plugin.json) 为准。安装后若显示旧版本，请停用并重装；旧缓存探针结果只能记 `ROUTER_UNVERIFIED`。首次验证建议使用临时或可恢复工作区。

<details open>
<summary><b>Pi / Pi-Web（正式包 <code>@ly-aios/deepstack@0.3.14</code>）</b></summary>

1. **通过 npm 安装正式包**（包含 `pi-package` 扩展、14 项技能、工作台前端及跨宿主适配器）：

```bash
npm install -g @ly-aios/deepstack
```

或从 GitHub Release 下载 `ly-aios-deepstack-0.3.14.tgz`（附 `SHA256SUMS` 校验文件与中文安装说明 [docs/INSTALL-v0.3.14.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/INSTALL-v0.3.14.md)；正式 Tag/Release 与 npm 发布需显式授权）。**0.3.14 起 tarball 自包含插件清单与 Skill 引用文档，解包根可直接运行 `node scripts/check-plugin.mjs` 自检（期望 `OK plugin manifests=3 skills=14 route_cases=10`）**；v0.3.13 正式 tarball 曾因缺少这些文件在该步骤报 12 ERROR（Issue #36）。

2. **通过源码安装器安装**（支持 `dev-link` 软链开发模式与 `--mode pinned` 不可变构建校验模式）：

```bash
node extensions/deepstack-pi/install.mjs --agent-dir <Pi agent 目录> --install --source-root <DeepStack 源码根目录>
```

- 默认 `dev-link` 模式适合本地开发；面向不可变构建源可使用 `--mode pinned`（附带 git 漂移与构建清单校验）。
- 可先加 `--dry-run` 预览不写盘；完整安装、卸载、回滚与漂移语义见 [docs/PI-EXTENSION.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/PI-EXTENSION.md)。

</details>

<details>
<summary><b>Claude Code</b></summary>

```text
/plugin marketplace add LY-AIOS/deepstack
/plugin install deepstack@deepstack
```

</details>

<details>
<summary><b>Codex CLI</b></summary>

```text
codex plugin marketplace add LY-AIOS/deepstack
codex plugin add deepstack@deepstack
```

</details>

<details>
<summary><b>ZCode</b></summary>

在插件市场添加本仓库并安装 `deepstack`，或使用 Git URL 导入：

```text
https://github.com/LY-AIOS/deepstack.git
```

</details>

<details>
<summary><b>MiniMax Code</b></summary>

在 **插件・技能 → 更多创建选项 → 从 Git 仓库导入** 粘贴公开 GitHub 仓库地址 `https://github.com/LY-AIOS/deepstack.git`，安装后在管理页启用插件。

</details>

<details>
<summary><b>其他支持 Agent Skills 的宿主</b></summary>

将 `skills/` 安装到宿主技能目录，通过 `/deepstack` 或 `$deepstack` 调用；不支持技能命令的宿主可将 [skills/deepstack/SKILL.md](skills/deepstack/SKILL.md) 作为项目规则入口（自动路由与质量门能力取决于宿主）。

</details>

---

## 🖥️ 工程工作台与跨宿主连接

### Pi-Web 工程工作台（`/deepstack`）

在 Pi-Web 中执行 `/deepstack` 可通过 ADR 0008 `pi-web/v1/claim-ui` 打开右侧独立工程工作台（兼容 Pi CLI TUI 回退），并提供只读 `deepstack_status` 工具卡片。工作台提供 **8 个真实投影页签**（概览、任务/租约、质量/验收、恢复诊断、性能/搜索、顾问/Hive、远程连接、设置），可投影候选树、独立评审记录与证据等级。

### MiniMax Code 控制台与 MCP 网关（隔离实验）

MiniMax Code 插件包含只读工程控制台 Mini App（`adapters/minimax-code/deepstack-console`）与跨宿主 MCP 桥（`adapters/mcp-bridge`）：

```bash
# 1. 准备含完整 Skills 的隔离插件包（脚本拒绝写入仓库目录或 ~/.minimax）
node adapters/minimax-code/stage-package.mjs /tmp/deepstack-console-lab

# 2. 使用显式配置启动跨宿主网关（无默认令牌；支持 Worker/Advisor/Reviewer 多客户端授权）
node adapters/mcp-bridge/serve-gateway.mjs --config /path/to/bridge-config.json
```

- **默认简体中文 + English 切换**：用户展示层默认简体中文并持久化语言偏好（Pi-Web 写入 `.git/deepstack/workbench-prefs.json`，Mini App 写入浏览器本地存储）；API、MCP 工具名、JSON 字段、枚举值、路径与配置键保持原文。
- **配置与权限参考**：角色授权、技术顾问闭环与错误码见 [docs/AGENT-BRIDGE-CONFIG.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/AGENT-BRIDGE-CONFIG.md)。

---

## ⚡ 最小使用示例

```text
/deepstack 修复导出丢失最后一行的问题，先复现，只修改本地代码并给出测试证据
```

模型在最终答复开头输出 **五字段路由契约**，随后按对应流程执行并汇报可核验的证据：

```text
路由器状态：已路由
路由：bug-fix
模型策略：L0
降级：无
可用模型：未确认
```

---

## 🧩 核心能力

| 能力 | 说明 |
|---|---|
| **单入口路由** | 自然语言 → `investigation` / `pickup` / `delivery` / `goal` / `bug-fix` / `refactor` / `feature` 主流程；探针类任务仅回五字段 |
| **模型策略** | 确定性 `L0 / L1 / L2` 风险预检 + `budget-sandwich` 推理三明治；单模型环境显式降级 |
| **质量门** | 仅使用项目既有入口（`scripts` / `Makefile` / `manifest` 授权命令），绝不自动安装工具 |
| **Writer 租约** | 同 Git `common-dir` 协作式互斥锁；token 仅存 SHA-256 摘要；异常恢复走人工 `break` |
| **任务信封** | `dispatch → claim → execute → verify → review` 全链事件、attempt 粘性与旧回执拒绝、`suspend` / `handoff` / `escalate` 有界执行 |
| **治理链批量执行** | 单进程执行 8 步交付链（租约→建信封→领取→完成→验证→审查→校验→释放），宿主往返 `8→1`，失败即停并释放租约（见 [docs/CHAIN-RUNNER.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/CHAIN-RUNNER.md)） |
| **技术顾问与蜂巢协作** | 只读契约、凭据脱敏、UTF-8 字节截断、跨平台 `mkdir` 排他锁与持久化预算账本（`lib/advisor-contract.mjs` / `lib/advisor-request-registry.mjs`） |
| **三态恢复诊断** | 分离 `stateReadable` / `executionReconciled` / `storageSettled`，给出基于证据的 `next` 恢复建议（不自动删锁） |
| **保守搜索优化** | 默认关闭的 `grep`/`find` → `rg`/`fd` 保守白名单改写（`lib/search-rewrite.mjs`），拒绝元字符与语义漂移 |
| **并行执行协议** | 执行包绑定、独立工作区与集成权分离、跨工作区 `transfer` 交接与宿主并行准入逐项验证（DS-0310-B / DS-PAR） |
| **目标模式** | 优先使用宿主原生 Goal / 会话恢复；跨会话回退使用 `.deepstack/goal.md` |

---

## 🌐 宿主支持与验证状态

宿主能力的单一事实源是 [evals/hosts.json](evals/hosts.json)（探测协议见 [docs/HOST-CAPABILITIES.md](docs/HOST-CAPABILITIES.md)，实机范围见 [docs/HOST-VALIDATION.md](docs/HOST-VALIDATION.md)）。

- **当前版本验证边界**：`0.3.14` 未进行新的真实宿主观测，全部宿主（含 `pi-web` 的 `0.3.13` 隔离实验观测与 `minimax-code` 的 `0.3.13` 观测，均已转为历史）为 `HISTORICAL_ONLY`；未确认能力继续顺序降级。
- **历史证据不自动继承**：并行准入要求 `verifiedAtCurrentVersion=true` 且每个必需能力各自具备当前版本 PASS 证据（DS-0310-B）；未确认能力一律顺序降级（`skill-gate` 返回 `DECLINE`）。
- **四级资格边界**：软件发布为 `RELEASED`；OPS 实验消费依据隔离实验真实证据；**OPS 生产消费** 与 **正式 Managed** 均为 `NOT_QUALIFIED` / `OFF`。

---

## 🛡️ 可选 Hooks 与安全边界

- **零第三方依赖、零隐蔽网络**：`scripts/` 与 `lib/` 仅使用 `node:*` 内建模块与本地相对导入，禁止 `fetch` / `eval` / `shell:true`（由 [tests/security-audit.test.mjs](https://github.com/LY-AIOS/deepstack/blob/main/tests/security-audit.test.mjs) 静态审计强制）。
- **全 opt-in Hooks 与扩展**：[scripts/hook-runner.mjs](scripts/hook-runner.mjs) 统一承接 `stop-gate` / `pre-commit` / `pre-push` / opt-in `pre-tool-use`，按 `hooks.protectedPaths` 硬拦截受保护路径写入（退出码 `2`）。预览安装：`node scripts/install-hooks.mjs <repo> --claude --git --dry-run`。详见 [docs/HOOKS.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/HOOKS.md)。
- **不自动越权**：绝不自动修改 `~/.claude` / `~/.codex` / `~/.pi` / `~/.minimax` 等全局配置；提交、推送、发布须在明确授权内执行。

---

## 📚 架构与深入文档

| 文档 | 内容 |
|---|---|
| [AGENTS.md](https://github.com/LY-AIOS/deepstack/blob/main/AGENTS.md) | 仓库工程不变量、多执行器并行协议与验证要求 |
| [docs/ENGINEERING-GOVERNANCE.md](docs/ENGINEERING-GOVERNANCE.md) | 工程治理内核、只读守卫与仍未实现边界 |
| [docs/MODEL-POLICY.md](docs/MODEL-POLICY.md) | 风险分级与降级策略 |
| [docs/TASK-ENVELOPE.md](docs/TASK-ENVELOPE.md) | 任务信封协议、租约绑定与恢复手册 |
| [docs/CHAIN-RUNNER.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/CHAIN-RUNNER.md) | 治理链批量执行器：用法、诚实边界、耐久模式与实测口径 |
| [docs/GOAL-MODE.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/GOAL-MODE.md) | 目标模式与回退检查点 |
| [docs/PI-EXTENSION.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/PI-EXTENSION.md) | 可选 Pi / Pi-Web 原生 Extension 安装、配置与回滚指南 |
| [docs/AGENT-BRIDGE-CONFIG.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/AGENT-BRIDGE-CONFIG.md) | 跨宿主连接网关配置、角色授权、Mini App 接入与技术顾问闭环 |
| [docs/HOST-ACCEPTANCE.md](docs/HOST-ACCEPTANCE.md) | 宿主验收流程与证据导入 |
| [docs/COMPATIBILITY.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/COMPATIBILITY.md) | 0.3.8 ↔ 0.3.13/0.3.14 跨版本兼容边界（`.tx.lock`、relay、断路器、MCP 网关跟踪范围） |
| [docs/INSTALL-v0.3.14.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/INSTALL-v0.3.14.md) | v0.3.14 中文安装说明与制品校验 |
| [docs/VERIFICATION.md](docs/VERIFICATION.md) | 离线验证契约：源码开发门禁与公开分发制品门禁 |
| [docs/V0.3.12-DESIGN.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/V0.3.12-DESIGN.md) | 原生宿主薄适配设计归档与里程碑路线 |
| [docs/INSPIRATIONS.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/INSPIRATIONS.md) | 借鉴来源与实现边界 |
| [CHANGELOG.md](CHANGELOG.md) | 完整版本变更记录 |

---

## 🧪 开发、验证与贡献

推荐先运行跨平台统一验证入口：

```bash
node scripts/verify.mjs
```

完整离线门禁：

```bash
node --test tests/*.test.mjs
node scripts/check-plugin.mjs
node scripts/offline-bench.mjs --markdown
node scripts/host-acceptance.mjs suite
```

公开分发制品门禁（实际 `npm pack` → 全新空目录解包验收，CI 同步执行）：

```bash
node scripts/release-artifact.mjs
```

`verify` 是源码开发门禁，串联内建测试套件、结构检查、宿主注册表约束、质量门 fixture 与只读守卫（依赖不随包分发的 `tests/`、`fixtures/` 与 CI 工作流，在安装包内会显式返回 `SOURCE_REPOSITORY_ONLY`）；`release-artifact` 验收公开制品本身：解包根 `check-plugin`、Skill 文档引用闭包、Pi-Web 扩展与 14 项 Skills 模拟宿主注册（非真实宿主进程）、MiniMax Code 暂存（含 7 份 docs 闭包与引用校验）与运行依赖、包内 CLI 行为、文件清单/哈希/敏感信息与零外部依赖导入闭包。真实宿主加载与真实模型任务的证据等级区分见 `docs/VERIFICATION.md`。`node --test` 运行全部反例测试（并发、强杀、伪造证据）。贡献请保持核心零依赖与诚实证据原则；版本变更须同步所有发布清单（`check-plugin.mjs` 会拦截漂移）。

---

## License

[MIT](LICENSE)
