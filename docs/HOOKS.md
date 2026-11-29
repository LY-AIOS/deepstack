# DeepStack 原生 Hooks 适配指南（Opt-in）

DeepStack 不会在插件安装时自动注入或覆盖宿主的 Hook、Git Hook 或全局配置；所有模板集中放在 `templates/hooks/` 目录，供项目或开发者**显式按需启用**。

## 1. 为什么提供原生 Hooks 模板

- **Prompt 规则是软约束**：模型在复杂长对话中可能遗忘手动调用 `agent-preflight.mjs`、`staged-check.mjs` 或遵守只读护栏。
- **跨平台纯 Node.js 硬门禁**：统一由 [`scripts/hook-runner.mjs`](../scripts/hook-runner.mjs) 承接 `PreToolUse`、`Stop`、`pre-commit`、`pre-push` 事件（兼容 macOS / Linux / Windows，不再在 Shell 中内嵌复杂逻辑）。
- **边界声明**：Hook 属于流程门禁，不等于操作系统级沙箱，也不能替代远程分支保护与人工授权。

## 2. 一键按需安装（`install-hooks.mjs`）

提供安全、非破坏性的按需安装入口（不会自动触发，必须手动运行）：

```bash
# 预览将进行的变更（不写入任何文件）
node /path/to/deepstack/scripts/install-hooks.mjs /path/to/target-repo --claude --git --dry-run

# 安全合并到目标仓库 .claude/settings.json（保留既有配置，幂等不重复）
node /path/to/deepstack/scripts/install-hooks.mjs /path/to/target-repo --claude

# 安装 Git pre-commit / pre-push（若已存在非 DeepStack 托管钩子会自动跳过，需 --force 才会覆盖）
node /path/to/deepstack/scripts/install-hooks.mjs /path/to/target-repo --git
```

## 3. Claude Code 模板接入（含 `PreToolUse` 硬拦截）

参考配置见 [`templates/hooks/claude-code.settings.json`](../templates/hooks/claude-code.settings.json)：

- `SessionStart`：执行 `node "${DEEPSTACK_ROOT}/scripts/agent-preflight.mjs"`，向会话注入只读仓库摘要。
- `PreToolUse`（matcher: `Edit|Write|MultiEdit|NotebookEdit`）：执行 `node "${DEEPSTACK_ROOT}/scripts/hook-runner.mjs" pre-tool-use --compact`。
  - 默认不拦阻任何文件；当目标项目 `deepstack.config.json` 声明 `hooks.protectedPaths`（或环境传入 `DEEPSTACK_PROTECTED_PATHS="evals/,deepstack-quality-gate.json"` / `DEEPSTACK_READONLY_LOCK=1`）时，写入受保护路径将直接返回退出码 `2` 并输出精简 `BLOCKED` JSON 硬拦截。
- `Stop`：执行 `node "${DEEPSTACK_ROOT}/scripts/hook-runner.mjs" stop-gate --compact`：
  - 非 Git 目录或无暂存改动时**直接退出 `0`**，不阻塞只读分析与问答。
  - 若工作区存在暂存（staged）改动，则调用 `staged-check.mjs inspect --compact` 核对工作树是否与暂存区一致。

## 4. Git `pre-commit` / `pre-push` 包装模板

[`templates/hooks/git-pre-commit.sh`](../templates/hooks/git-pre-commit.sh) 与 [`templates/hooks/git-pre-push.sh`](../templates/hooks/git-pre-push.sh) 已收口为极简转发入口（或直接由 `install-hooks.mjs --git` 生成），最终统一执行：

- `pre-commit` → `node "$DEEPSTACK_ROOT/scripts/hook-runner.mjs" pre-commit --compact`
- `pre-push` → `node "$DEEPSTACK_ROOT/scripts/hook-runner.mjs" pre-push --compact`（未配置 `deepstack.config.json` 时自动退出 `0`）
