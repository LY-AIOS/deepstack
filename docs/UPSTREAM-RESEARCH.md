# 上游项目源码研究与融合裁决

本文记录 DeepStack v0.3.7 对两个外部开源项目的**源码级**研究结论与融合裁决。研究以真实克隆的源码、测试与提交历史为依据，不依据 README 宣传。研究期间没有执行被研究项目的代码，也没有向 DeepStack 引入任何第三方依赖。

## 1. 溯源与供应链

| 项 | dsh-agent-teams | agent-autoloop |
|---|---|---|
| 仓库 | `github.com/NanmiCoder/dsh-agent-teams` | `github.com/KKKKhazix/agent-autoloop` |
| 研究 commit | `d80316b23d37be49a8521108a20855086a128a3d` | `54bae76d14a505ea0c3ef8f42f29cdf7c8629dbf` |
| 版本 | `v0.1.31`（npm 同名包） | `v1.11.0-3-g54bae76`（仓库 `private: true`，无 npm 发布） |
| 许可证 | MIT | MIT |
| 最后提交 | 2026-11-19 | 2026-11-30 |
| 运行时依赖 | 0（24 个 optional peer，全部 `@deepseek-ai/*`） | 0 |
| 宿主门槛 | `engines.dsh >= 0.1.2-alpha.2`，Node ^22.19 / >=24 | Node >= 24（`node:sqlite`、`import.meta.main`） |
| 安装脚本 | 无 pre/postinstall | 无 pre/postinstall；但官方安装方式是 `curl \| sh install.sh`（取自 main，未固定 SHA）并自动注册 launchd/systemd |
| 规模 | TS 产品约 12.9k 行 + 49 个测试文件 | TS 产品约 11k 行 + 21k 行测试 |

## 2. 研究问题摘要

### dsh-agent-teams（DeepSeek Harness 的进程内插件）

| 维度 | 机制与可靠性 |
|---|---|
| 角色 | `role` 是自由字符串，只拼进 persona 文本；成员被拒绝 10 个队长工具，且每个工具在锁内重新鉴权；成员不能建队或升为队长 |
| DAG | 邻接表 `dependencies: string[]`，仅上游全部 `completed` 才可认领；环检测在计划阶段；上游失败后下游永久阻塞，无级联取消 |
| 认领/并发 | 进程内 Promise 链互斥 + "先写 `team.json` 再派发"；并发度 = 空闲成员数；**跨进程无文件锁** |
| 合同 | 任务上的结构化字段（objective/inScope/acceptance/verify），创建与完成时机器校验，仅队长可改，修改进 `revisions[]` 账本；但证据（commandsRun/changedPaths）由成员自报 |
| 审查 | 默认上限（代码 3 轮、需求 4 轮、自动修复 2 次）；`reject` 立即升级；**没有检查"审查者是否就是实现者"** |
| 终止 | 停队取消未完成任务并排空成员；无成员超时/心跳/看门狗；`team.escalated` 只置位、从不清除，团队永久不可交付 |
| 宿主耦合 | 依赖 `Symbol.for('dsh.subagent.queuePrompt')` 等私有 Symbol 并对宿主方法做猴子补丁 |

源码与文档矛盾（已核实）：`requiredReviewers` / `requirementsMinRounds` 只被解析与校验、从未被执行；`docs/quality-gates.md` 声称的"用 git/工作区 diff 做完成时范围审计"在运行时不存在（只审计成员自报的 `changedPaths`）。

### agent-autoloop（常驻事件溯源中台）

| 维度 | 机制与可靠性 |
|---|---|
| 事件 | 全部"拉取"：HTTP、webhook、cron、回执、卡片回答、定时器；`(source, id)` 在 `BEGIN IMMEDIATE` 事务内去重，重发返回同一 ack 且零事实 |
| 派发 | worker 长轮询领取任务并带 token；同 `claim` 重放拿回同一 run（换 token）；过期视图提交得 409 |
| 持久化 | SQLite `journal_mode=WAL; synchronous=FULL`；事实日志与投影同事务；worker 侧文件 tmp+rename；**全仓库无 fsync** |
| 重试 | 指数退避、`MAX_ATTEMPTS=10`、事件链 `MAX_HOPS=8`；**没有通用熔断器，没有 half-open 探测** |
| 空转 | `later` 自唤醒无限重查、hops 继承不递增 → 空转不产生新事实也不触发熔断，只能靠人看 wakeups |
| 审批 | `askFirst` 只是写进提示词的请求；`SECURITY.md` 自认"Agent 不照做，中台也拦不住" |
| 撤销 | 删除 key 立即让长轮询 401，但**不停止正在运行的 agent**；`stop` 需要 worker 在线 |
| 事故 | 仓库记录过一次断线导致 **12 次成功重做、耗 111 万输入 Token** 的真实事故 |
| 测试方法 | 固定种子模型级仿真 + 独立重放 oracle + 变异测试（逐个删守卫验证被抓到）+ 有界穷举 + 真实 SIGKILL |

## 3. 融合裁决

| 内容 | 裁决 | 理由 |
|---|---|---|
| 任务状态机 + attempt 围栏（先落盘再派发、失败按 attempt_id 回滚） | **协议借鉴**（v0.3.8 候选） | 纯数据与规则，与宿主解耦；能直接补上"重复执行"的根因 |
| 合同 + 修订账本（`revisions[]`） | **已在 Goal 落地（`amendments`）** | v0.3.7 用 `--amend` 记录目标/范围/验收标准变更 |
| 内容绑定的审查结论 | **已在 review-evidence 落地** | exact SHA + 父提交/树 + CI job 证据；不返回 owner ACCEPTED |
| 事件幂等三元组（执行序号 + 内容 hash + 新 token） | **协议借鉴**（v0.3.8 候选） | 对应回执丢失场景；不需要 SQLite |
| due 表 + 单定时器 | **不引入** | 需要常驻进程；DeepStack 明确不建后台守护进程 |
| SQLite / HTTP 长轮询 / 跨主机中台 | **不引入** | 违反零依赖、无隐藏网络、无后台进程三条不变量 |
| 进程内 Promise 锁 / 整文件重写邮箱 | **不引入** | 多进程（多个 agent 同时开在同一仓库）下不成立；v0.3.7 的 Writer 租约用 `mkdir`/`rmdir` 原子语义替代 |
| 私有 Symbol + 猴子补丁接宿主 | **不引入** | 维护成本高、安全面大；DeepStack 只依赖各宿主公开的 CLI/配置文件 |
| `requiredReviewers` 这类"接受但不生效"的配置 | **不引入（反例）** | 违反诚实能力声明；DeepStack 的 check-plugin 现在会校验声明的能力必须有观测覆盖 |
| 不可解除的 `escalated` | **不引入（反例）** | 死胡同式状态；DeepStack 的 Goal 用显式 `--reopen` 保留恢复路径 |
| 无熔断的 `later` 自唤醒 | **不引入（反例）** | 空转不产生进展；DeepStack 的 `reworkCount`/`stopAndEscalate` 与 Writer 租约都不自动续期 |
| 提示级审批 | **不引入（反例）** | 无强制力；DeepStack 只承认可验证的审批证据与人工裁决 |
| 变异测试 + 真实 SIGKILL 反例 | **已采纳** | v0.3.7 新增 24 个真实多进程 / 强杀 / 并发反例测试 |

## 4. 对 DeepStack 的具体影响

1. **Writer 租约**：`mkdir` 原子认领 + 只删除自己的成员文件 + `break --expect-id` 绑定人工观察的锁；旧 Writer 的过期 `release` 只能返回 `replacedBy`，不能删除接管者的锁。
2. **Goal 检查点**：tmp+fsync+rename 原子保存；`--expect-revision` 冲突检测；离开 `complete` 必须 `--reopen` 并记录原因。
3. **证据链**：本地检查报告被明确标注为自报（`checksTrust: self-reported-unsigned`），review 基线改为与基分支的 merge-base；CI job 数据读不到即 `UNKNOWN`。
4. **模型策略**：否定作用域按句切分；未知高危表述不再默认 L0；`triggers` 为空只表示未命中关键词。
5. **不建设**：常驻调度器、跨主机分布式锁、Agent Runtime、独立任务数据库。

## 5. 可复现的研究方式

```bash
# 只读研究，不执行被研究项目的代码
git clone https://github.com/NanmiCoder/dsh-agent-teams.git /tmp/ds-research-teams
git -C /tmp/ds-research-teams rev-parse HEAD   # d80316b23d37be49a8521108a20855086a128a3d
git clone https://github.com/KKKKhazix/agent-autoloop.git /tmp/ds-research-autoloop
git -C /tmp/ds-research-autoloop rev-parse HEAD # 54bae76d14a505ea0c3ef8f42f29cdf7c8629dbf
```

> 结论边界：两个项目的"可靠性评分"来自代码与测试的静态分析，未在 DeepStack 上运行；`v0.3.8`/`v0.3.9` 的候选能力必须先有可复现的反例测试再实现。
