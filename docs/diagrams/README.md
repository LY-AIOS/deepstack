# DeepStack 架构图索引

2026-12-02：从可见历史讨论重绘的独立 SVG，设计示意而非实际运行证据。

- [Writer 凭据与公共入口](v0311-01-writer-boundary.svg)：CLI 与公共 lib 入口统一强制 secret `writerToken` 校验（H01 已收口）。
- [证据关联与交付准入](v0311-02-evidence-chain.svg)：区分结构正确、Git 对象核验（`--verify-git-objects`）和 `stopped`/`completed` 交付资格（H02/H03 已收口）。
- [宿主能力级证据](v0311-03-host-evidence.svg)：绑定同一非空 `hostVersion` 与当前插件构建，禁止跨环境拼接（H06 已收口）。
- [正常交接与返工预算](v0311-04-wait-budget.svg)：分离 `relayCount`（`DEFAULT_RELAY_CAP=4`）与 `reworkCount`（`reworkCap`）并保留 `noProgressStreak`（H07 已收口）。
- [跨事件类别并发竞争](v0311-05-transition-race.svg)：单任务短临界区 `.tx.lock` 与 `writer.active` 排空栅栏（方案 A 两级锁，H04 已收口）。
- [宿主轻量执行](v0311-06-host-fast-path.svg)：v0.3.12 候选：程序负责约束与格式，模型负责理解。
- [代码探索：原生与可选图谱](v0311-07-codegraph.svg)：v0.3.12 候选；实际收益必须以对照实验验证。
- [Ponytail × CodeGraph × DeepStack](v0311-08-integration.svg)：职责组合而非插件堆叠；后续候选。
- [v0.3.12 四层架构与职责边界](v0312-01-layered-architecture.svg)：外部控制平面、Pi/Pi-Web 宿主、DeepStack 内核与薄适配层、OS/容器/VM 隔离（D0/D1 归档）。
- [v0.3.12 宿主生命周期、拦截与混合执行](v0312-02-lifecycle-and-interception.svg)：Pi/Pi-Web 生命周期实测映射、`tool_call` 覆盖与旁路边界、进程内+异步子进程混合路径。

对应 [v0.3.11 设计](../V0.3.11-DESIGN.md)、[v0.3.12 设计](../V0.3.12-DESIGN.md) 与 [讨论纪要](../reviews/2026-12-02-v0310-to-v0311.md)。后续图件优先更新对应语义文件，不为样式重复建图。
