# 多 Agent 编排架构裁决（v0.3.7 视角）

> 后续设计入口：[v0.3.11 核心安全语义收口（未实施）](V0.3.11-DESIGN.md)；历史候选与现行实现需以实际版本及 [TASK-ENVELOPE.md](TASK-ENVELOPE.md) 为准。

本文给出 DeepStack 未来编排能力的职责模型、不可违背的不变量，以及 v0.3.8 / v0.3.9 的最小任务包。**本轮不提前实施调度器。**

## 1. 现状与目标

DeepStack 目前提供三件彼此独立的东西：单入口路由（`skills/deepstack/SKILL.md`）、确定性治理脚本（Writer 租约、Goal、证据链、质量门）、以及参考性的多 Agent 技能（`arena` / `swarm` / `interrogate`）。编排的目标不是再造一个 Agent Runtime，而是**让"是否该并行、谁有权写、完成由谁判定"三件事可验证**。

```mermaid
flowchart TB
  G[目标与验收标准<br/>项目 Authority] --> C[Coordinator<br/>方案选择与统一裁决]
  C --> E[Explorer<br/>只读调查]
  C --> P[Planner<br/>任务分解与依赖]
  P --> X[Executor<br/>持有 Writer 租约的受控执行者]
  X --> V[Verifier<br/>确定性检查 / Git / CI 证据]
  V --> R[Reviewer<br/>独立上下文审查]
  R -->|反例| C
  V -->|PASS| C
  C -->|WAIT_HUMAN| H[人工验收]
```

这些是**逻辑职责**，不是每次必须启动的六个 Agent。简单任务使用单 Agent；只有风险、依赖、独立性与预算都允许时才启用团队模式。

## 2. 不可违背的不变量

| 不变量 | 含义 | 当前落地 |
|---|---|---|
| 多 Agent ≠ 多 Writer | 同一 Git common-dir 同时只有一个 Writer；子 Agent 只读或由 Writer 代写 | `writer-lease.mjs`（mkdir 原子认领、`break --expect-id`） |
| 多模型 ≠ 独立审查 | 独立审查要求不同上下文/会话；同模型顺序审查必须标 `SAME_MODEL_REVIEW` | `model-policy.mjs` 的 `reviewRequirement` |
| 模型自述 ≠ 执行证据 | 完成声明不计入验证；验证只看确定性命令、exact-SHA CI 与人工裁决 | `review-evidence.mjs`、`ci-evidence.mjs`、`Goal status: complete = EXECUTED only` |
| 自动执行 ≠ 自动授权 | 任何外部写入/合并/发布都必须有显式授权 | SKILL 共同不变量 + `scm-workflow.mjs` |
| DAG 不重复建设项目任务权威 | 依赖关系只能引用项目已有 Issue/CURRENT/Goal 阶段，不另建任务数据库 | Goal 回退文件只记录最小检查点 |
| 外部控制器不能同时拥有同一任务的调度权 | 引入外部编排器时必须明确单一调度方 | 未引入，本文禁止双调度 |
| 无宿主并行能力时安全降级 | 未确认 `parallel-agents` + `isolated-workspace` 时禁止并行 | `hosts.json` 的 `skillGates` + `host-acceptance.mjs skill-gate <host>` 确定性判定 + SKILL 降级说明；当前没有任何宿主确认这两项 |
| 等待外部资源时不轮询 | 等待 CI/审批/人工时挂起，不用模型轮询消耗预算 | `Goal` 的 blocked/next_step；Writer 租约不自动续期 |

## 3. 职责与证据边界

| 角色 | 可以做 | 不能做 | 必须产出 |
|---|---|---|---|
| Coordinator | 理解目标、选择主流程、裁决冲突、决定是否组队 | 代替人工验收；自称独立审查 | 方案、风险、降级声明 |
| Explorer | 只读取证、最小上下文提取 | 写文件、改状态 | 文件/行号证据、未知项 |
| Planner | 分解任务、标注依赖、估算风险 | 新建第二套任务权威 | 阶段与依赖（引用已有 Issue/Goal 阶段） |
| Executor | 在 Writer 租约内实现与测试 | 绕过租约写入；自报完成 | 改动、命令、真实结果 |
| Verifier | 运行确定性检查、绑定 exact SHA、生成证据 | 修改被验证内容 | 可复现命令与退出码 |
| Reviewer | 独立反例与逻辑审查 | 与执行者共享上下文却称独立 | 反例、风险、裁决建议 |

## 4. v0.3.8 最小任务包

1. **任务信封（task envelope）协议**：为"派发—执行—回执"定义纯数据格式（`taskId`、`attempt`、`expectedRevision`、`evidenceRefs[]`），落地为 JSON 文件或 Goal 字段，**不引入数据库**。
   - 验收：同一任务重复派发时，旧 attempt 的回执被拒绝；回执丢失后可幂等重放。
2. **委派合同（handoff contract）**：`swarm`/`arena` 的交接单必须引用证据（命令 + 退出码 + 文件哈希），并声明 Writer 租约持有者。交接单不是完成声明。
   - 验收：无证据的交接单在 review 时返回 `INCOMPLETE`。
3. **无进展检测**：同一 Goal 阶段连续两次返工（`--rework-count 2`）即 `stopAndEscalate`，禁止无界重试。
   - 验收：反例测试覆盖"空转循环"。
4. **并行安全门**：只有 `hosts.json` 同时确认 `parallel-agents` 与 `isolated-workspace` 时才允许 `arena`/`swarm` 并行；否则顺序执行并在输出中声明降级。
5. **路由器接线**（v0.3.8 已完成）：`arena`/`swarm`/`interrogate` 经 SKILL.md 按需加载条件引用接线；**并行门只管辖 `arena`/`swarm`**（`interrogate` 与信封的 `record-review` 不受并行门约束——缺少并行能力不等于缺少独立审查能力），判定由 `skill-gate` 确定性给出，SKILL.md 预算 ≤ 5.5 KB 保持。

## 5. v0.3.9 候选（必须先有反例）

1. **依赖图校验器**：只校验（环、缺失依赖、跨仓库引用），依赖来源必须是项目已有 Issue/CURRENT/Goal 阶段；不存储调度状态。
2. **CI/审批挂起语义**：等待 CI 时写 `blocked` 检查点并退出，不轮询；恢复时重读远端 exact SHA。
3. **审查者身份记录**：review-evidence 增加"审查会话 ≠ 执行会话"的可核对记录（仅当 A/B 评测证明有收益时实现）。

## 6. 明确不建设

- 常驻调度守护进程、跨主机分布式锁、Agent Runtime、任务数据库、Web 管理界面。
- 双调度：外部编排器与 DeepStack 不得同时拥有同一任务的派发权。
- "接受但不生效"的配置、不可解除的升级状态、提示级审批、自由文本回执解析。
- 以模型自述替代证据的任何"自动完成"路径。

> 裁决依据见 [UPSTREAM-RESEARCH.md](UPSTREAM-RESEARCH.md)：两个上游项目证明"进程内锁 + 整文件状态"和"无熔断自唤醒"在真实事故中会付出重复执行与 Token 成本，DeepStack 只吸收协议，不吸收运行时。
