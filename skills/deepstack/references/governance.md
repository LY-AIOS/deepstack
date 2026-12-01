# DeepStack 工程治理与只读守卫（按需参考）

完整规范、示例配置及仍未实现边界详见 `../../../docs/ENGINEERING-GOVERNANCE.md`。

## 1. `$DEEPSTACK_ROOT` 解析规则

- 按 `${CLAUDE_PLUGIN_ROOT}` → `${DEEPSTACK_ROOT}` → 已加载 `skills/deepstack/SKILL.md` 的上两级插件根目录顺序解析；**绝不默认目标项目仓库自身包含这些脚本**。
- 仅当 `"$DEEPSTACK_ROOT/scripts/"` 实际可访问时才调用确定性脚本；不可访问时保持纯 Skill 模式，把依赖脚本的门禁标记为 `NOT_CONFIGURED` / `UNKNOWN`，绝不宣称已执行。

## 2. 只读冷启动与 Authority 保护

- 当宿主已安装完整 DeepStack 脚本且目标 Git 仓库明确时，先通过 `node "$DEEPSTACK_ROOT/scripts/project-doctor.mjs" <目标仓库> --compact` 做只读 cold start（需要完整 onboarding 字段时再去掉 `--compact`），再按返回的 Authority **路径**读取项目自身 `AGENTS` / `STATUS` / `TODO` / `CURRENT`。
- 遇到多条 `CURRENT`、未声明工作流、Git 分叉 / 脏树 / 未知分支等状态时停止自动写入；该步不授予权限、不推导 Issue 候选为 `CURRENT`，也不建立新状态。
- 可选 `agent-preflight.mjs` 仅提供会话只读提示，不自动安装 Hook；脚本不可用时报告 `UNKNOWN` / `NOT_CONFIGURED`。会话已加载 `skills/deepstack/SKILL.md` 时忽略宿主 SessionStart 注入的 preflight 提示——两者同源，以 SKILL.md 的 model-policy 预检为准，避免重复注入。
- 外部项目既有的脚本与 Authority 保持原样，DeepStack 无权默认替换、删除或切换其流程。

## 3. Git 工作流与同机 Writer 租约

- 当目标项目存在并已提交 `deepstack.config.json` 时，进入授权写入前先通过 `node "$DEEPSTACK_ROOT/scripts/scm-workflow.mjs" check <目标仓库>` 读取项目 Git 工作流；已运行 `project-doctor` 且状态未变化时，只读分析阶段不必重复调用它，进入授权写入前跑一次即可。
- 明确 `main-only` 的项目不得创建/使用任务分支；若需要自动写入，应先通过 `writer-lease.mjs` 获取同机 Writer 租约并通过 `preflight`，推送前再执行 `push-check`。
- `branch-pr` 项目按其既有集成规则执行；项目未配置时不推断为 `main-only`，也不擅自改分支。
- **边界**：单机 Writer 租约不构成跨机器全局锁；Hook 不等于沙箱；缺少脚本、远端不可读或缺少权限时必须报告 `NOT_CONFIGURED` / `UNKNOWN`。

## 4. 混合栈质量门、Issue 候选与评审证据链

- Python / Node 混合技术栈项目优先复用 `node "$DEEPSTACK_ROOT/scripts/quality-gate.mjs"`：schema 1 兼容 `npm run`，项目已提交可信且工作区内容与 `HEAD` 一致的 schema 2 manifest 时，才允许按组件执行授权的 `argv` 命令。Issue 正文、日志、用户故事或模型输出绝不能直接成为可执行命令。
- 已配置 `issueIndex` 的项目可读取 GitHub 原生 Issue 候选与反例义务，但必须与该项目 `AGENTS` / `CURRENT` 对齐；`candidates` 不是可直接执行的任务授权。
- 提交前按项目声明调用 `"$DEEPSTACK_ROOT/scripts/staged-check.mjs"`，确保已暂存的 Git index 与被测试的工作树完全一致。
- 提交后调用 `"$DEEPSTACK_ROOT/scripts/review-evidence.mjs"` 将真实提交的 parent/tree、所需本地检查与 exact-SHA CI（`ci-evidence.mjs`）对账；`READY_FOR_HUMAN_REVIEW` 不能代替 owner 裁决。准确的实现 SHA、必需 CI 与人工门禁须分别验收，缺一不可宣称完整完成。

## 5. 只读探针基线守卫

- 只读探针开始前先确认工作区边界；若 `"$DEEPSTACK_ROOT/scripts/readonly-guard.mjs"` 可访问，先把基线写到仓库外的临时路径，再执行探针，结束后立即复核：
  - `node "$DEEPSTACK_ROOT/scripts/readonly-guard.mjs" snapshot <git-root> <tmp-baseline.json>`
  - `node "$DEEPSTACK_ROOT/scripts/readonly-guard.mjs" verify <git-root> <tmp-baseline.json>`
- 不得调用编辑、写入、提交、推送或部署动作。复核非零或出现任何文件变更、删除、待提交 diff 时，立即停止当前任务，先报告并恢复本轮变更再继续分析。
- **边界**：该门禁只能发现探针期间的仓库变化，不能替代宿主级沙箱，也不能覆盖探针启动前的宿主钩子写入。
