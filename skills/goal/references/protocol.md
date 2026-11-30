# Goal 目标模式协议细则

本文件承接 `../SKILL.md` 的回退状态模板、脚本用法与完成输出契约，仅在执行持久化或回退操作时按需加载。

## 回退状态模板（`.deepstack/goal.md`）

普通任务不要写入状态文件。仅当宿主无可用原生持久化、且用户明确要求跨会话恢复时，使用仓库确定性脚本维护以下最小结构：

```text
# Goal
目标：
范围：
非目标：
完成标准：
约束与授权：
当前阶段：
已完成与证据：
阻塞项：
变更记录：
下一步：
最后更新：
```

## 脚本用法与安全边界

`$DEEPSTACK_ROOT` 为 DeepStack 插件目录；脚本不可用时保持纯 Skill 模式并标为 `NOT_CONFIGURED` / `UNVERIFIED`：

- **初始化回退文件**：`node "$DEEPSTACK_ROOT/scripts/goal-state.mjs" init <repo> --goal ... --acceptance ...`
- **恢复前校验**：`node "$DEEPSTACK_ROOT/scripts/goal-state.mjs" validate <repo-or-file>`
- **查看当前摘要**：`node "$DEEPSTACK_ROOT/scripts/goal-state.mjs" summary <repo-or-file>`（给出 `revision`）
- **阶段完成更新**：`node "$DEEPSTACK_ROOT/scripts/goal-state.mjs" update <repo-or-file> --expect-revision <revision> ...`
- **发现质量门入口**：`node "$DEEPSTACK_ROOT/scripts/quality-gate.mjs" plan <repo>`

更新规则：

- 每次先 `summary` 取 `revision`，再带 `--expect-revision` 更新；返回 `revision-conflict` 时重新 `summary`，确认改动仍然适用后再做。`.deepstack/` 下的 `.goal-<N>.commit` 认领文件由脚本维护，不要手工创建、修改或删除。
- 加阻塞项必须同时 `--status blocked`；解决最后一个阻塞项必须同时 `--status active|complete`。
- `complete` 需要至少一条证据，只代表 EXECUTED；离开 `complete` 需要 `--reopen "<原因>"`。
- 改目标、范围、验收标准、约束或非目标必须带 `--amend "<原因>"`。

约束：

- 脚本只写用户明确指定的回退文件，不启动后台进程，也不执行任务文本中的任意命令。
- 没有授权和真实执行证据时，质量门结果必须保留为 `NOT_RUN`。
- 若当前宿主或工作区不适合持久化，先在回复中输出同一份检查点，并说明跨会话恢复需要用户再次提供该检查点；不能假装已保存，也不能把回退文件描述成宿主原生 Goal。
- 回退文件会让工作树变脏：用 `.git/info/exclude` 本地排除 `.deepstack/`，不要提交进度状态。

## 完成输出字段

目标模式完成或交接时必须报告：

1. 目标持久化：`原生` / `回退文件` / `未确认`
2. 跨会话恢复：`已确认` / `未验证` / `不可用`（若为 `native-goal + recovery: unverified`，必须明确写成“原生目标已使用，跨会话恢复未验证”）
3. 当前阶段
4. 已完成证据
5. 未完成阶段
6. 阻塞项
7. 下一步
8. 是否需要授权

`complete` 只表示执行者声称完成。验证以 `review-evidence` 为准，审查以独立会话的记录为准，验收以项目 Authority 为准；三者都不得由 Goal 状态推断。
