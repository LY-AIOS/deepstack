# v0.3.10 原始测评证据（DS-0310-H/F/E）

供后续数据分析的原始样本记录。结论性数字见 [CHANGELOG](../../../CHANGELOG.md) 0.3.10 节与 [HOST-VALIDATION](../../HOST-VALIDATION.md)；本目录只存逐样本数据与协议事件，不含任何 token/凭据（信封事件仅存 leaseId，Pi Web 会话原文因内嵌 Writer token 未入库，存档于 `~/Downloads/DeepStack-v0.3.10-evidence-20261202/`）。

## `h-t1-bench.csv` — T1 只读调查成本对照（pi CLI headless）

- 环境：macOS arm64，pi CLI `1.7.0`，本地网关量化模型（strata-a qwen3.8-flash next abliterated q5_k_xl），宿主工具面 `read,grep,find,ls`（无 bash：确定性预检脚本不可执行，故本数据集**不**用于模型策略声明）。
- 变体：`A` 无 DeepStack；`B` v0.3.8 技能树；`C` v0.3.9 技能树；`D` 候选树（`9927dac`，SKILL.md 与 v0.3.9 逐字节一致）。
- 每行一个样本：`wall_s` 端到端秒数；`tokens_input/output/cache_read` 由 `--mode json` 的 `message_end.usage` 汇总（多数 token 走网关缓存，故 `cache_read` 是主要体积项）；`tool_calls` 工具调用数；`five_field_block` 是否在转录中出现 `路由器状态` 契约块（合规判据）；`result_line_ok` 任务结果正确性。
- 样本量 n=3（A/B）/6（C/D），小样本指示性；已知方差主因是小模型对五字段契约的双峰遵从（合规样本慢、非合规样本直接答题），分析时建议按 `five_field_block` 分层，勿直接混合均值。

## `relay-envelope/` — 两次真实接力的信封事件（ground truth）

- `piweb-e0310/`：Pi Web 0.15.0（引擎 pi 1.5.0）三个独立浏览器会话完成的人工协调接力（任务 `e0310-relay`），事件推进至 `2.reviewed.json`；执行者/审查者会话 id 记录在 `2.reviewed.json`。
- `pi-cli-f0310/`：纯 bash 外部协调者经 `pi -p --session-id` 自动派发的接力（任务 `f0310`，F-RELAY-PASS），推进至 `2.reviewed.json`，流程内部零人工搬运报告。
- 两组事件均来自各自隔离 scratch 仓库的 `<git-common-dir>/deepstack/envelopes/`，可用 `node scripts/task-envelope.mjs verify <repo> --task-id <id>` 在同一树重放校验结构绑定（不带 `--verify-git-objects` 时报告 `evidenceBinding: structural-only`；如在真实 Git 仓库验证真实候选提交/树存在性与一致性，可加 `--verify-git-objects`）。

## 生成来源

原始逐样本 JSONL、F 接力日志与 verify 日志在发布当日保存于 `/tmp/ds0310/`，同批归档 tar（sha256 前缀 `e5a0c7fb`）位于 `~/Downloads/DeepStack-v0.3.10-evidence-20261202/`。本目录的 CSV 由该批 JSONL 离线重算生成（解析器仅读 `message_end.usage` 与 `tool_execution_start` 事件）。
