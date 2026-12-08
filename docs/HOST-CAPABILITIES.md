# 宿主能力探测协议

DeepStack 不凭宿主名称或配置文件猜测能力。`unknown` 不等于 `true`；只有当前任务中的可观察结果能证明能力。

单一事实源：`evals/hosts.json`（能力、宿主、`skillGates`、`parallelCapabilities`、`manualObservations`、`acceptance`、`evidenceBoundary`）。判定入口：`node scripts/host-acceptance.mjs skill-gate <hostId>`，输出 `decision`（`ALLOW`/`DECLINE`）、`parallelAllowed`、`admission`、`evidenceCurrency` 与逐 gate 原因。

## 能力与最小证据

| 能力 | 最小证据 |
|---|---|
| `single-entry` | 真实执行 `/deepstack` 或等价入口并加载路由器 |
| `skill-loading` | 宿主读取并显示或执行 DeepStack 技能 |
| `readonly-execution` | 只读/计划模式执行一次任务，确认未写入工作区 |
| `parallel-agents` | 真实启动两个独立 worker 并回读各自结果 |
| `isolated-workspace` | 真实创建隔离工作区，证明 worker 之间不可见 |
| `external-cli` | 真实调用已授权外部 CLI，回读退出状态与输出 |
| `quality-gate` | 真实发现并运行项目已有格式/静态/类型/测试入口 |
| `native-goal` | 真实观察或使用宿主原生 Goal/任务/计划/会话入口 |
| `session-recovery` | 下一轮或重开会话读回上一轮状态 |
| `model-policy` | 用统一 L0/L1/L2 输入，真实返回风险分级与降级契约 |

## 决策规则

1. `arena` 需要 `parallel-agents` + `isolated-workspace` + 独立评审证据；`swarm` 需要前两项。缺一项顺序降级，不得把文件边界当成隔离工作区。
2. 并行场景能力集合 `parallelCapabilities` 与逐技能 `skillGates` 独立判定；每项都必须有 `scope=current`、`outcome=PASS`、`pluginVersion` 等于当前插件版本的观察记录。宿主整体 `PARTIAL_CURRENT` 不能为历史/失败/版本漂移的能力背书。
3. `interrogate` 的独立审查要求独立上下文（不同会话），不是“不同模型”；无独立上下文时三 persona 可顺序执行并标 `SAME_MODEL_REVIEW`，但不满足“需要独立 Reviewer”的验收。
4. `DECLINE` 是正确结论：顺序执行并声明降级。任何不确定输入都判 `DECLINE`，绝不因“没配”放行并行。
5. `native-goal` 只证明入口存在；跨会话承诺必须另有 `session-recovery` 证据。`quality-gate` 未确认或项目入口不存在时标 `NOT_CONFIGURED`。

`manualObservations` 不得写入 CI 通过断言；能力矩阵与当前证据以 `evals/hosts.json` 为准。
