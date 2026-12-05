# DeepStack v0.3.12 D2 Reproducible Evidence Archive

本目录归档 DeepStack v0.3.12 **D2 最小原生 Extension** 的脱敏可复现证据（R12-06），供独立复核与跨环境重放。**不含任何真实凭据、API Key、内网地址、私人主目录路径或原始会话日志。**

## 1. 目录清单

- [repro-lab.mjs](repro-lab.mjs)：脱敏离线 + 可选实机 Pi CLI 复现脚本（全临时目录运行并在 `finally` 清理）。
- [d2-acceptance-summary.json](d2-acceptance-summary.json)：`D2-AC01`–`D2-AC13` 机器可读汇总。
- [d2-perf-benchmark.json](d2-perf-benchmark.json)：`n=3` 性能对照与异步批量链事件循环实测数据。
- 完整验收说明见 [2026-12-05 D2 验收报告](../../reviews/2026-12-05-v0312-d2-acceptance.md) 与 [Pi Extension 使用说明](../../PI-EXTENSION.md)。

## 2. 固定环境版本（2026-12-05 实测）

| 项 | 实测版本 |
|---|---|
| OS / Arch | `macOS 27.0.1 (Build 26A434)` / `arm64` |
| Node.js | `v26.13.0` |
| Pi CLI | `@earendil-works/pi-coding-agent@1.8.0` |
| Pi-Web（主验） | `@agegr/pi-web@0.20.0`（内置 Pi `1.7.0`） |
| Pi-Web（历史候选） | `0.15.0`（内置 Pi `1.5.0`，**本轮 D2 为 `NOT_RUN`**） |
| DeepStack 正式版本清单 | 保持 `0.3.11`（`v0.3.11` Tag 基线 `a5f244d5`） |
| D2 预修正基线 | `f1a4ee1` |

## 3. 复现命令

```bash
# 1. 全量离线门禁（含 Extension 单元测试与静态安全审计）
node scripts/verify.mjs
node --test tests/pi-extension-security.test.mjs tests/pi-extension.test.mjs

# 2. 隔离安装 -> 异步路径阻断 -> async governance-batch -> 卸载不删锁
node docs/evidence/v0.3.12-d2/repro-lab.mjs

# 3. 带隔离模型实机 Pi CLI RPC 写拦截复现（需自备隔离 agent-dir）
node docs/evidence/v0.3.12-d2/repro-lab.mjs --live-pi --agent-dir /tmp/my-isolated-agent-dir --model <provider/model-id>
```
