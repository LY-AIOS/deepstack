# 离线验证契约

`node scripts/verify.mjs` 是单一离线入口，依次运行完整 `tests/` 套件、Windows CI 测试清单漂移检查、`check-plugin`、宿主负例与 fixture、质量门/readonly-guard/goal-state 套件，并输出 JSON 摘要（`ran`/`passed`/`failed`/`limitations`/`results`）。GitHub Actions 的 `validate` 调用同一命令。

## 保证与不保证

| 保证 | 不保证 |
|---|---|
| `model-policy` 对 `executableCases` 的分级与触发器 | 任意宿主上的 `/deepstack` 自然语言路由 |
| 质量门对 manifest 白名单内命令的执行结果 | 未授权/动态命令；宿主沙箱 |
| `readonly-guard` 对 git 根目录 delta 的检测 | 探针启动前已有写入 |
| `hosts.json` 能力矩阵内部一致性 | 把 `unknown` 当支持；把手工笔记当 CI 通过 |
| Goal 回退文件的 schema 与 blocked 约束 | 原生 Goal 跨重启恢复 |

## 裁决词表（各域独立，不跨域混用）

| 域 | 词表 | 语义 |
|---|---|---|
| 治理链/信封 | `PASS` / `FAIL` / `UNKNOWN`（0/1/3） | `UNKNOWN` 只表示无法断言，不是失败，也绝不等于通过 |
| 质量门单项 | `PASS` / `FAIL` / `NOT_CONFIGURED` / `SKIPPED` / `TIMEOUT` / `REJECTED` | “没跑”不能计为“跑过” |
| 质量门计划 | `NOT_RUN` | 未执行项保持 `NOT_RUN`，不得升格 |
| 宿主证据 | `VERIFIED_CURRENT` / `PARTIAL_CURRENT` / `HISTORICAL_ONLY` / `BLOCKED` / `UNVERIFIED` | 只有前两者为当前插件版本说话 |
| 钩子 PreToolUse | `BLOCKED` / 放行 | 无法判定写目标时 fail-closed |
| 路由/降级 | `已路由`/`UNVERIFIED`；`无`/`SAME_MODEL_REVIEW`/`ROUTER_UNVERIFIED`/`未确认` | 唯一权威在 `lib/route-contract.mjs` |

## 证据边界

`evals/hosts.json` 是能力 confirmed/unknown 与 `manualObservations` 的唯一机器可读来源；与人类摘要冲突时以它为准。`verify` 不宣称真实模型遵守技能 Markdown，也不代替宿主实测；没有 `DEEPSTACK_HOST_ACCEPTANCE` 时 live 探针为 `BLOCKED_NOT_CONFIGURED`（非失败）。
