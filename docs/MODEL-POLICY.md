# 模型能力分级与升级策略

DeepStack 不根据模型品牌、版本号或宣传名称判断能力。能力必须由当前任务中的可观察结果证明。模型分级描述本轮需要的保证强度，不是对某个模型的永久评级。

## 三个等级

| 等级 | 适用任务 | 最小流程 | 不能省略的证据 |
|---|---|---|---|
| `L0` 常规 | 范围小、目标清楚、可逆、没有外部写入 | 单模型执行 + 项目已有质量门 | 受影响检查通过或明确未配置 |
| `L1` 工程 | 多文件、需求有歧义、需要设计或回归保护 | 目标/方案 → 实现 → 质量门 → 自检 | 方案、改动范围、测试和未验证项 |
| `L2` 关键 | 安全、数据迁移、权限、生产、外部写入或高代价错误 | 架构判断 → 实现 → 独立上下文/模型审查 → 人工或授权门 | 独立审查证据、回滚方案和明确授权 |

## 自动升级触发器

只要命中一项，就至少升到 `L1`；命中关键风险时升到 `L2`：

- 跨模块、跨仓库或改变数据/权限边界
- 数据迁移、删除、认证、安全或生产配置
- 外部写入、提交、推送、合并、发布或部署
- 需求无法形成可观察验收标准
- 质量门失败、同一问题反复返工或模型无法解释失败
- diff 大、影响面不明或缺少回归测试

任务风险降低时可以回到较低等级，但必须说明原因。升级是增加证据和审查，不是盲目增加代理数量。

## 只有一种模型时

单模型是合法运行方式，不需要为了形式再造多个代理：

1. `L0` 直接执行并运行确定性质量门。
2. `L1` 让同一模型分离“方案、实现、自检”三个阶段；每阶段重新检查目标、范围和证据。
3. `L2` 优先暂停外部写入，要求人工确认或切换到独立模型/独立上下文。
4. 如果只能继续使用同一模型，执行顺序化多视角审查，但结果必须标记 `SAME_MODEL_REVIEW`，不能称为独立审查。
5. 任何质量门失败、证据缺失或连续两次返工，都应停止扩大范围，输出阻塞和升级建议。

## 输出契约

每次调用的最终答复开头逐字报告（唯一权威副本是 `skills/deepstack/SKILL.md`，`check-plugin.mjs` 会核对字段名与枚举）：

```text
路由器状态：<已路由 / UNVERIFIED>
路由：<主流程>
模型策略：<L0 / L1 / L2>
降级：<无 / 未确认 / SAME_MODEL_REVIEW / ROUTER_UNVERIFIED>
可用模型：<当前注册表中的名称 / 未确认>
```

字段名必须逐字使用上面的五个名称；不得用 `主流程`、`升级触发` 或 `本轮降级` 代替它们。

模型名称只能作为记录，不能作为能力证据。真实测试、质量门和独立审查结果优先于模型自述。

仓库内的 `scripts/model-policy.mjs` 只根据任务文字与失败升级标志给出 `riskTier`（兼容字段 `tier`）、`reasoningBudget` 与 `reviewRequirement`。它看不到宿主有几个模型，默认 `independentReview` 为 `unknown`；这时 `L2` 的 `fallback` 是 `未确认`，不能写成 `SAME_MODEL_REVIEW`，也不能写成已经有独立审查。调用方证明没有独立审查时，才传 `--independent-review absent` 或 `--single-model`，`L2` 才标 `SAME_MODEL_REVIEW`。证明已有独立审查时传 `--independent-review present`，`fallback` 为 `无`，`可用模型` 仍是 `未确认`。原有调用方式不变：位置参数和标准输入仍是任务原文。模型判断不得低于脚本给出的 `riskTier`。否定只覆盖同一分句里、重新提出要求之前的那个动作；后一句里的生产、认证、部署或数据破坏仍然算数。否定词必须能修饰动作：`no downtime`、`no data loss`、`区别/个别/特别/甄别/鉴别/派别` 里的"别"是词的一部分，不算否定；`别部署`、`先别合并` 才算。裸英文 `no`/`without` 不当作否定标记——`No production changes` 会被保守地评为 L2（宁可高估风险，不可低估）。

预检是**建议**而非强制：`riskTier` 只被离线判定（`route-adjudicate.mjs`、`host-acceptance.mjs`）和路由器提示消费，运行期没有任何门禁会因它拦截动作。`triggers` 为空只表示关键词没有命中，不证明任务安全，模型仍须按上表自行定级且不得低于脚本结果。未知选项会让脚本以退出码 2 结束，不会被静默忽略。`--compact` 供低噪声调用：默认预设下清晰 `L0`（无升档）只输出 `tier`/`riskTier`/`triggers`/`fallback` 转录字段，升档、`L1/L2` 或非默认预设时保持完整载荷。

可选推理三明治预设与失败升级参数：
- `node scripts/model-policy.mjs --preset budget-sandwich [--stage plan|implement|verify] "<任务>"`：将**推理预算建议**（`reasoningBudget.suggestedTier` / `reasoningBudget.level`）与**任务风险等级**（`riskTier` / `tier`）分离。`plan` / `verify` 阶段可将推理预算建议提升至至少 `L1`，非 `L2` 的 `implement` 阶段可建议 `L0`（`economy`）以节省推理预算；**但 `riskTier` 与 `tier` 绝不因推理预算优化而降级**（例如 `L1` 工程任务在 `implement` 阶段仍保持 `tier: "L1"` / `riskTier: "L1"` 与 `structured-self-review` 要求；`v0.3.5` 旧调用方若曾直接读取 `tier` 获取三明治阶段预算，应迁移读取 `reasoningBudget.suggestedTier`）。
- `--gate-failed` / `--missing-evidence` / `--rework-count <n>`：当门禁失败、证据缺失或发生返工时，自动将 `riskTier` 升一级（`L0 -> L1`、`L1 -> L2`），并在 `reworkCount >= 2` 或 `L2` 处触发 `escalation.stopAndEscalate: true`。

如果宿主没有确认 `single-entry`、`skill-loading` 和 `model-policy`，自动升级状态必须标记为 `ROUTER_UNVERIFIED`。没有读取当前宿主模型注册表或得到真实模型探测结果时，`可用模型` 必须写 `未确认`。此时只能报告模型自身的建议，不能把它称为 DeepStack 的 `L0/L1/L2` 决策，也不能把模型列出的名称当成可用模型清单。

## 历史探针记录

手工路由探针的摘要只保存在 [hosts.json](../evals/hosts.json) 的 `manualObservations`（含宿主版本、插件版本与 `historical` / `current` 范围）；本文件与 `model-policy.json` 不再保存第二份结果。`model-policy.json` 的 `executableCases` 是离线可执行的确定性用例，`check-plugin.mjs` 每次都会真实运行它们。
