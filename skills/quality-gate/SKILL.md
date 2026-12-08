---
name: quality-gate
description: Project-aware verification gate. Detects existing formatting, lint, typecheck, test, and security commands, runs only authorized checks, and reports evidence without installing tools.
user-invocable: false
---

# Quality gate 质量门

内部步骤，不要求用户记住或直接调用。

## 执行

1. `node "$DEEPSTACK_ROOT/scripts/quality-gate.mjs" plan <repo>` 发现项目已有命令；只发现，不执行。
2. `node "$DEEPSTACK_ROOT/scripts/quality-gate.mjs" run <repo> --manifest <file> --mode <readonly|write-authorized>` 执行授权检查；只读任务用 `readonly`。
3. 原样报告脚本返回的 `format` / `lint` / `type` / `test` / `security` 状态；状态枚举与拒绝原因以 `evals/quality-gate.json` 和脚本输出为准。

只接受脚本判定的可信 manifest（schema 2 要求与 HEAD 字节一致）；模型不得自行放宽命令白名单或把未授权命令包装成“已发现”。脚本不可访问时，按项目已有配置手动核对，缺项标 `NOT_CONFIGURED` / `UNVERIFIED`。不安装工具、不替换项目工具链；`NOT_CONFIGURED`、`SKIPPED`、`NOT_RUN`、`TIMEOUT`、`REJECTED` 都不能写成通过。
