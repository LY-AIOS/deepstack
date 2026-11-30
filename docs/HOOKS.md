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

# 安装 Git pre-commit / pre-push（若已存在非 DeepStack 托管钩子会自动跳过，需 --force 才会覆盖并留下备份）
node /path/to/deepstack/scripts/install-hooks.mjs /path/to/target-repo --git

# 撤销 DeepStack 托管条目（只删除带托管标记的 hook 与命令，不触碰用户自己的 hook）
node /path/to/deepstack/scripts/install-hooks.mjs /path/to/target-repo --claude --git --uninstall
```

安装器的安全边界：

- 目标必须是**仓库根目录**（子目录、`$HOME`、非 Git 目录一律拒绝）。
- `.claude` 目录或 `settings.json` 是符号链接时拒绝写入——否则会把配置写到仓库之外。
- 只要配置了 `core.hooksPath`（仓库/全局/系统任一作用域）就拒绝安装：该值可把 hook 写到仓库之外或所有仓库，而 Windows 短路径（`RUNNER~1`）与 junction 会让词法包含判断失真。自定义 hooks 目录请自行接入，勿交给安装器。
- 覆盖已有 hook 前先写 `<hook>.deepstack-backup-<时间戳>` 备份；标记按整行精确匹配，不做子串匹配。
- 生成的命令使用安装时的 `process.execPath` 绝对路径，避免 PATH 中缺少 `node` 时静默失效。
- 重复安装按「托管脚本 + 子命令」识别条目：旧版本用裸 `node`、缺少 `onFailure` 的条目会被**替换**而不是追加，升级后不会留下一份更弱的旧 hook。
- linked worktree 的默认 hooks 目录属于 common `.git`，安装器允许该目录。

## 3. Claude Code 模板接入（含 `PreToolUse` 硬拦截）

参考配置见 [`templates/hooks/claude-code.settings.json`](../templates/hooks/claude-code.settings.json)：

- `SessionStart`：执行 `node "${DEEPSTACK_ROOT}/scripts/agent-preflight.mjs"`，向会话注入只读仓库摘要。
- `PreToolUse`（matcher: `Edit|Write|MultiEdit|NotebookEdit`）：执行 `node "${DEEPSTACK_ROOT}/scripts/hook-runner.mjs" pre-tool-use --compact`。
  - 默认不拦阻任何文件；当目标项目 `deepstack.config.json` 声明 `hooks.protectedPaths`（或环境传入 `DEEPSTACK_PROTECTED_PATHS="evals/,deepstack-quality-gate.json"` / `DEEPSTACK_READONLY_LOCK=1`）时，写入受保护路径将直接返回退出码 `2` 并输出精简 `BLOCKED` JSON 硬拦截。
  - **Fail-closed 安全边界**：异常 JSON、空载荷、非法 `deepstack.config.json`、写入工具缺少目标路径、符号链接（含悬空/目录/循环符号链接）指向受保护路径、`alias/../` 这类「符号链接 + `..`」绕过、NFC/NFD 变体、以及 Windows/macOS 大小写变体均会返回退出码 `2` 阻断写入。
  - **策略本身受保护**：`deepstack.config.json`、`deepstack-quality-gate.json`、`.github/workflows/`、`.git/` 与 `.gitattributes` 始终受保护，即使规则列表没有列出。Git 的 clean filter 是仓库配置的任意命令，`git hash-object --path`/`git status` 会执行它；因此策略校验会先检查路径是否带 `filter` 属性，带 filter 即 fail-closed 且不执行任何内容命令。策略文件还必须是 **HEAD 已提交且工作区无改动** 的字节，`skip-worktree`/`assume-unchanged` 隐藏改动会直接 fail-closed。
  - **符号链接与 `..`**：相对路径与绝对路径都按「逐段展开符号链接、再把 `..` 应用到已解析前缀」处理；`alias/../protected` 与 `alias -> evals/sub; alias/../cases.json` 都会被解析到真实受保护路径。
  - **嵌套仓库**：目标文件位于子仓库时，子仓库自己提交的 `hooks.protectedPaths` 同样生效（规则会重定位到会话根目录）。
  - **覆盖边界**：matcher 只包含 `Edit|Write|MultiEdit|NotebookEdit`；`Bash` 命令与 MCP 写入工具**不在** PreToolUse 覆盖范围，需要时请结合宿主自身的只读模式或沙箱。受保护规则包含 `.git/`、`.gitattributes` 与策略文件本身：合法的属性/策略修改应走代码审查通道（提交后由人审），而不是让受控 Agent 用 Write 工具直接改。
  - **Windows 路径归一化**：比较受保护规则时按段去除尾部点与空格（`deepstack.config.json `、`.git./config` 等变体会归一到实际文件）。Hook 条目同时设置 `onFailure: "block"` 与 `timeout`，崩溃、缺 node、脚本缺失或超时都会被宿主当作阻断而不是放行。
- `Stop`：执行 `node "${DEEPSTACK_ROOT}/scripts/hook-runner.mjs" stop-gate --compact`：
  - `stop_hook_active: true` 时**直接退出 `0`**，防止 Claude Code `Stop` 钩子陷入死循环。
  - 非 Git 目录、无暂存改动（包括仅存在未暂存工作区修改的暂停/失败会话）时**直接退出 `0`**，允许正常结束或任务暂停。
  - 若工作区存在暂存（staged）改动，则调用 `staged-check.mjs inspect --compact` 核对工作树是否与暂存区一致：一致退出 `0`（PASS），存在暂存区漂移或未跟踪文件冲突时返回 Claude Code 原生阻断退出码 **`2`**（并将 `BLOCKED` JSON 输出到 `stderr`）；畸形输入或脚本内部异常返回非阻断退出码 `1`，避免把宿主锁死在无法停止的循环中。
  - **生命周期语义边界**：`Stop` 钩子只验证「已暂存 Git index 与工作树是否一致」，**不代表任务已成功或交付已完成**；任务完成/交付门禁仍以 `quality-gate.mjs`、`ci-evidence.mjs`、`review-evidence.mjs` 及人工验收为准。

## 4. Git `pre-commit` / `pre-push` 包装模板

[`templates/hooks/git-pre-commit.sh`](../templates/hooks/git-pre-commit.sh) 与 [`templates/hooks/git-pre-push.sh`](../templates/hooks/git-pre-push.sh) 已收口为极简转发入口（或直接由 `install-hooks.mjs --git` 生成），最终统一执行：

- `pre-commit` → `node "$DEEPSTACK_ROOT/scripts/hook-runner.mjs" pre-commit --compact`
- `pre-push` → `node "$DEEPSTACK_ROOT/scripts/hook-runner.mjs" pre-push --compact`（未配置 `deepstack.config.json` 时自动退出 `0`）
