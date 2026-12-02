# DeepStack 架构图索引

2026-12-02：从可见历史讨论重绘的独立 SVG，设计示意而非实际运行证据。

- [Writer 凭据与公共入口](v0311-01-writer-boundary.svg)：CLI 与 lib 的一致性；静态风险待复现。
- [证据关联与交付准入](v0311-02-evidence-chain.svg)：区分结构正确、运行真实和权威验收。
- [宿主能力级证据](v0311-03-host-evidence.svg)：从整体状态向同一真实运行环境逐项核验。
- [正常交接与返工预算](v0311-04-wait-budget.svg)：当前全局 cap 计入 redispatch；示例默认 cap=2。
- [跨事件类别并发竞争](v0311-05-transition-race.svg)：单文件独占发布不等于状态转换原子性。
- [宿主轻量执行](v0311-06-host-fast-path.svg)：v0.3.12 候选：程序负责约束与格式，模型负责理解。
- [代码探索：原生与可选图谱](v0311-07-codegraph.svg)：v0.3.12 候选；实际收益必须以对照实验验证。
- [Ponytail × CodeGraph × DeepStack](v0311-08-integration.svg)：职责组合而非插件堆叠；后续候选。

对应 [v0.3.11 设计](../V0.3.11-DESIGN.md) 与 [讨论纪要](../reviews/2026-12-02-v0310-to-v0311.md)。后续图件优先更新对应语义文件，不为样式重复建图。
