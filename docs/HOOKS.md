# DeepStack 原生 Hooks 适配指南（Opt-in）

DeepStack 不会在插件安装时自动注入或覆盖宿主的 Hook、Git Hook 或全局配置；所有模板集中放在 `templates/hooks/` 目录，供项目或开发者**显式按需启用**。

## 1. 为什么提供原生 Hooks 模板

- **Prompt 规则是软约束**：模型在复杂长对话中可能遗忘手动调用 `agent-preflight.mjs` 或 `staged-check.mjs`。
- **宿主/Git Hook 是确定性硬门禁**：将 DeepStack 确定性脚本接入宿主的 `SessionStart` / `Stop` Hook 或 Git `pre-commit` / `pre-push`，可以在回合开始时注入只读项目上下文，并在提交/推送/宣称完成前自动拦截不一致状态。
- **边界声明**：Hook 属于流程门禁，不等于操作系统级沙箱，也不能替代远程分支保护与人工授权。

## 2. Claude Code 模板接入

参考配置见 [`templates/hooks/claude-code.settings.json`](../templates/hooks/claude-code.settings.json)：

- `SessionStart`：执行 `node "${DEEPSTACK_ROOT}/scripts/agent-preflight.mjs"`，向会话注入只读仓库摘要（Git 工作流、Authority 路径、`CURRENT` 状态与技术栈），不授予任何写权限。
- `Stop`：执行 [`templates/hooks/claude-stop-gate.sh`](../templates/hooks/claude-stop-gate.sh)：
  - 非 Git 目录或无暂存改动时**直接退出 `0`**，不阻塞只读分析与问答。
  - 若工作区存在暂存（staged）改动，则调用 `staged-check.mjs inspect` 核对工作树是否与暂存区一致（拦截“测了 A、暂存 B”或未跟踪源码遗漏）。

将 `templates/hooks/claude-code.settings.json` 中的 `hooks` 片段按需合并到目标项目的 `.claude/settings.json` 或本地配置中，并确保运行环境中导出 `DEEPSTACK_ROOT`（指向 DeepStack 插件目录）。

## 3. Git `pre-commit` / `pre-push` 模板接入

若希望脱离具体 Agent 宿主在 Git 层强制校验，可将脚本链接或复制到目标仓库 `.git/hooks/`（或接入项目既有 Hook 管理器），并导出 `DEEPSTACK_ROOT`：

```bash
export DEEPSTACK_ROOT="/path/to/deepstack"

# 提交前校验暂存区与工作树一致性
cp "$DEEPSTACK_ROOT/templates/hooks/git-pre-commit.sh" .git/hooks/pre-commit
chmod +x .git/hooks/pre-commit

# 推送前校验 deepstack.config.json 工作流与远端基线（未配置 deepstack.config.json 时自动放行）
cp "$DEEPSTACK_ROOT/templates/hooks/git-pre-push.sh" .git/hooks/pre-push
chmod +x .git/hooks/pre-push
```
