---
name: goal
description: Internal long-running goal workflow. Use only when a task has explicit phases, checkpoints, or cross-session continuation; keep state small and human-readable.
user-invocable: false
---

# Goal 目标模式

目标模式是可恢复的多阶段执行协议，不是后台守护进程，也不适用于单步普通任务。

## 持久化优先级

1. 先读 `../../docs/HOST-CAPABILITIES.md` 与 `../../evals/goal-adapters.json`，核对 `native-goal` 与 `recovery`。
2. 宿主提供原生 Goal/计划/会话恢复（MiniMax Goal、ZCode `/goal`、Claude Code、Codex、Pi）时优先使用，不建平行文件。
3. 仅原生缺失且用户明确要求跨会话恢复时，用 `.deepstack/goal.md` 作最小回退；普通任务不写状态文件。
4. `native-goal` 已用不等于跨会话恢复；仅 `recovery: verified` 或 `session-recovery` 已确认时可报已验证。

## 执行规则

1. 拆为有限阶段，每阶段设可观察完成标准。
2. 每次推进一个有边界阶段；完成、阻塞或需授权时写检查点。
3. 新阶段开始前读状态与工作区现场，不靠记忆补历史。
4. 证据须对应当前阶段与提交，未运行项标 `UNVERIFIED` / `NOT_RUN`。
5. 提交、推送、合并、发布、部署须先获明确授权。
6. 目标、范围或验收标准变更须记录 `--amend` 原因，禁静默扩围。
7. `complete` 只是执行者声明完成；验证看 review-evidence，审查与验收不在 Goal 文件里。

## 范例（正 / 反）

- **正例**：`分 3 阶段重构并支持断点续跑` → 查 `goal-adapters.json` → 优先用宿主原生入口；仅原生缺失且需落盘时调 `goal-state.mjs init`，输出证据与下一步。
- **反例**：`修单行拼写错误` 时新建 `.deepstack/goal.md`，或未经 `recovery: verified` 即宣称跨会话恢复已验证。

## 按需协议细则

回退模板、命令参数与完成输出以 `node "$DEEPSTACK_ROOT/scripts/goal-state.mjs"` 的用法输出与脚本结果为准；脚本不可用时保持纯 Skill 模式并标 `NOT_CONFIGURED` / `UNVERIFIED`。
