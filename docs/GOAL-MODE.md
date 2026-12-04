# 目标模式

目标模式用于需要多个阶段、长时间推进或跨会话恢复的工程任务。它由 `/deepstack` 自动判断，不需要用户记住额外命令。

目标模式优先调用宿主原生的 Goal、任务、计划或会话恢复能力，不重新实现一个平行的长任务系统。只有宿主没有可用的原生持久化能力、且用户明确要求跨会话恢复时，才使用一个小型回退文件：`.deepstack/goal.md`。文件由 `scripts/goal-state.mjs` 以严格 frontmatter 维护，记录目标、范围、非目标、完成标准、约束、当前阶段、已完成证据、阻塞项和下一步；没有明确的长期目标时不创建它。

当前已确认的宿主适配面：

| 宿主 | 原生入口 | 跨会话恢复证据 |
|---|---|---|
| MiniMax Code | 对话中的 Goal 控件 | 未验证 |
| ZCode | 对话命令 `/goal` | 任务内持久化已确认；跨会话未验证 |
| Claude Code | `plan` 权限模式和可恢复会话 | 已验证 |
| Codex CLI | 持久线程和 `exec resume` | 已验证 |
| Pi Agent | 会话文件、`--session` 和 `--resume` | 已验证 |
| Pi Web | Web 会话与 `pi-web` 会话恢复 | 已验证（v0.3.10）；并行能力 `unknown` |

这些入口的语义不同：MiniMax 和 ZCode 提供显式 Goal；其他三个已确认的是计划或可恢复会话。`goal-adapters.json` 另外记录 `recovery`：原生 Goal 入口只能证明当前目标能力，不能自动证明跨会话恢复。DeepStack 只负责选择适配面和报告证据，不把它们伪装成同一种 API。

机器可读的适配表见 [goal-adapters.json](../evals/goal-adapters.json)。宿主能力未确认时，适配器只能走 `pickup` 或回退检查点，不能假设原生 Goal 已可用。

### 回退检查点协议

只有用户明确要求跨会话恢复、且宿主原生持久化不可用时，才执行：

```text
node scripts/goal-state.mjs init <repo> \
  --goal "完成一次可恢复的数据库迁移" \
  --scope "当前仓库" \
  --acceptance "迁移可回滚" \
  --acceptance "测试通过"
node scripts/goal-state.mjs validate <repo>
node scripts/goal-state.mjs summary <repo>            # 读取 revision 与当前阶段
node scripts/goal-state.mjs update <repo> --expect-revision 1 --phase "2" \
  --evidence "迁移脚本通过回滚检查" --next-step "运行受影响测试"
```

`validate` 是恢复前的硬门。脚本不启动后台进程、不安装依赖，也不执行任务文本中的任意命令。

| 规则 | 行为 |
|---|---|
| 原子保存 | 临时文件写完后 `rename`；进程在保存中被强杀，磁盘上永远是最后一个完整检查点 |
| 原子提交 | 先写临时文件并 `fsync`，再通过硬链接 `fs.linkSync` 独占发布 `.goal-<N>.commit` 认领文件（失败者得到 `revision-conflict`）；全部历史 `.goal-<N>.commit` 围栏予以保留，`goal.md` 通过无锁单调投影收敛至最高合法 revision（永不被旧 revision 降级覆盖），且损坏的 `.goal-<N>.commit` 认领文件会直接 fail-closed 报错 |
| 并发冲突 | `update` 必须携带 `summary` 给出的 `--expect-revision`；检查点已被别的会话推进时返回 `revision-conflict`，不覆盖 |
| 重放安全 | 同一条证据、阻塞项重复追加是幂等的；丢失结果的更新可以直接重放 |
| 状态 | `active` / `blocked` / `complete`；`blocked` 必须有未解决阻塞项，其他状态不得有 |
| 完成 | `complete` 需要至少一条证据；离开 `complete` 需要 `--status active\|blocked --reopen "<原因>"` |
| 范围变更 | 修改目标、范围、验收标准、约束或非目标需要 `--amend "<原因>"`，原因记入 `amendments`，续接时可见 |
| 未知输入 | 未知的、缺值的或重复的 flag 一律报错，不会静默成功 |

并发更新由 revision 认领文件串行化：两个会话不可能同时提交同一 revision，后到者必须重新 `summary`。仍应保持"同一仓库同时一个 Writer"（见[工程治理内核](ENGINEERING-GOVERNANCE.md)的 Writer 锁）；认领文件与 `goal.md` 是独立 inode，读取时校验内容，崩溃留下的部分写入被忽略并由下一次提交清理。`.deepstack/` 下的 `goal.md` 与 `.goal-<N>.commit` 都不要提交：回退文件会让工作树变脏，用 `.git/info/exclude` 本地排除。项目已有 CURRENT/TODO 等 Authority 时不得创建回退检查点。

#### 执行、验证、审查、验收是四件事

| 概念 | 含义 | 记录在哪里 |
|---|---|---|
| EXECUTED | 执行者声称工作已完成 | 仅 Goal 的 `status: complete`；`summary` 会同时标注它只代表 EXECUTED |
| VERIFIED | 确定性检查通过并绑定到具体提交 | `review-evidence`：本地检查绑定父提交与树、exact-SHA CI 通过 |
| REVIEWED | 独立审查完成 | 审查者必须是与执行者不同的会话；以项目原生的审查记录为准，不以模型自述为准 |
| ACCEPTED | 满足项目最终验收条件 | 项目 Authority（已合并的 PR、已关闭的 Issue、人工签署） |

DeepStack 没有任何脚本会写入或推断 ACCEPTED：Goal 文件被设为 `complete`，不代表任务通过验证、审查或验收。

每次运行只推进一个可验证阶段。阶段完成、遇到阻塞或需要外部授权时更新检查点并停止。下一次运行先读取检查点、工作区、分支和差异，再继续剩余阶段。

目标模式不承诺后台运行，也不绕过提交、推送、合并、发布或部署的授权边界。宿主无法提供原生持久化、且回退文件也不可用时，必须把检查点输出给用户并标记跨会话恢复为 `UNVERIFIED`。

推荐输入：

```text
/deepstack
目标：完成一次可恢复的数据库迁移
范围：当前仓库
完成标准：迁移可回滚、测试通过、给出发布前检查结果
约束：先只读调查，分阶段推进，每阶段记录检查点
```
