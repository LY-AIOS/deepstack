# 宿主能力探测协议

DeepStack 的内部步骤不能凭宿主名称或配置文件猜测能力。每次准备调用内部技能时，先记录当前宿主已经确认、尚未确认和不可用的能力。`unknown` 不等于 `true`。

## 能力定义

| 能力 | 最小证据 |
|---|---|
| `single-entry` | 宿主真实执行 `/deepstack` 或等价入口，并加载路由器 |
| `skill-loading` | 宿主读取 DeepStack 技能并在会话中显示或执行 |
| `readonly-execution` | 以只读/计划模式执行一次任务，并确认未写入工作区 |
| `parallel-agents` | 真实启动两个独立 worker，并回读各自结果 |
| `isolated-workspace` | 真实创建隔离工作区，并证明 worker 之间不可见 |
| `external-cli` | 真实调用已授权的外部 CLI，并回读退出状态和输出 |
| `quality-gate` | 真实发现并运行项目已有的格式、静态检查、类型或测试入口 |
| `native-goal` | 真实观察或使用宿主原生 Goal、任务、计划或会话入口 |
| `session-recovery` | 开始一轮后，在下一轮或重新打开的会话中读回上一轮状态 |
| `model-policy` | 使用统一 L0/L1/L2 输入，真实返回风险优先分级和单模型降级契约 |

## 决策规则

1. `arena` 需要 `parallel-agents`、`isolated-workspace` 和独立评审证据；缺一项就顺序降级。
2. `swarm` 需要 `parallel-agents` 和 `isolated-workspace`（与 `hosts.json` 的 `skillGates` 一致）；缺失时按依赖顺序执行，不得把"明确的文件边界"当成隔离工作区的替代。

判定是确定性的，不需要模型判断：`node scripts/host-acceptance.mjs skill-gate <hostId>` 直接读 `evals/hosts.json` 的 `skillGates`、`parallelCapabilities`、该宿主 `confirmed` 能力与 `manualObservations`，输出 `decision`（`ALLOW`/`DECLINE`）、`parallelAllowed`、`admission`、`evidenceCurrency` 与逐 gate 的 `reason`、`stale`。

### 并行场景能力集合（DS-PAR-4）

注册表除逐技能的 `skillGates` 外，还声明 **并行场景能力集合** `parallelCapabilities`（当前为 `parallel-agents` + `isolated-workspace`）。它与技能门**独立**判定：每个场景能力都必须同时满足"宿主已 confirmed（且不同时是 unknown）"与"拥有自己的当前版本 PASS 观察记录"，**缺一即顺序降级**。

这样安排的理由：某天某个技能门不再列出某项能力时，并行门不会因此变宽——场景集合由注册表单独声明，并由 `check-plugin` 与 `verify.mjs` 作为注册表不变量校验。判定结果附带逐能力矩阵 `parallelScenario.matrix`（`CURRENT` / `STALE` / `UNCONFIRMED` / `UNREGISTERED`）与稳定 reason（`parallel-capability-not-current` / `parallel-capability-unconfirmed` / `parallel-capability-unregistered`），因此降级声明可以指明**缺的是哪一项能力**。注册表未声明该集合时判定为 `FAIL: parallel-scenario-missing`（无法回答"本宿主能否并行"就不得放行）。

该门只管**并行执行**，与顺序独立审查无关：`DECLINE` 时 `arena`/`swarm` 顺序执行（并声明降级），而 `interrogate` 与信封的 `record-review` 仍可在**独立会话**中顺序进行——缺少并行能力不是缺少审查能力。

- **FAIL**：宿主 id 不在注册表，或 `skillGates` 缺失/畸形（宿主不存在、门没有声明）。
- **DECLINE**：gate 为空或非数组、引用未登记的能力、能力未 confirmed（或同时被列为 unknown）、`admission` 不可信（白名单仅 `experimental`/`verified`）、宿主整体证据不 current（`evidenceBoundary` 缺失或畸形、`verifiedAtCurrentVersion=false`、status 不在 `VERIFIED_CURRENT`/`PARTIAL_CURRENT`——历史版本确认不自动放行）、**或任一必需能力缺少逐项当前证据**（DS-0310-B：必须存在 `scope=current`、`outcome=PASS`、`pluginVersion` 等于 `evidenceBoundary.currentPluginVersion` 且 `capabilities` 点名该能力的观察记录；宿主整体 PARTIAL_CURRENT 印章不能为历史/失败/版本漂移的能力确认背书）——**任何不确定输入都判 DECLINE**，绝不因"没配"就放行并行。`check-plugin` 把同一逐项时效规则镜像为 CI 不变量：不带当前版本 PASS 观察就 confirm 并行门能力直接报错，观察 `outcome` 词表封闭为 `PASS|PARTIAL|BLOCKED`。

`DECLINE` 是**正确结论而非错误**：此时按顺序执行，并在输出中声明降级。
3. `interrogate` 的独立审查要求**独立上下文**（不同会话），不是"不同模型"：模型不同只是同名上下文换了模型，按 ORCHESTRATION 的「多模型 ≠ 独立审查」不构成独立。宿主无独立上下文时，三个 persona 可**顺序**在同一会话内执行并标注降级（`SAME_MODEL_REVIEW`）——这类审查永远不满足"需要独立 Reviewer"的验收要求。
4. `quality-gate` 只在 `quality-gate` 已确认且项目入口实际存在时运行；否则标记 `NOT_CONFIGURED`。
5. 任何只读承诺都需要 `readonly-execution` 证据；仅有宿主名称、模式名称或配置文件不能算确认。
6. `native-goal` 只证明入口存在；跨会话承诺必须另有 `session-recovery` 证据。
7. `model-policy` 未确认时，不能宣称该宿主自动执行 DeepStack 的模型升级策略。

开始任务时输出最小探测结果：

```text
宿主能力：已确认 <列表>
未确认：<列表>
本轮降级：<没有 / 具体降级>
```

能力矩阵与手工观察见 [evals/hosts.json](../evals/hosts.json)（离线 CI 唯一来源）。人类摘要见 [宿主验证记录](HOST-VALIDATION.md)。`unknown` 不得当作支持；`manualObservations` 不得写入 CI 通过断言。
