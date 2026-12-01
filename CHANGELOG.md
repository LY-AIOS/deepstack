# 更新日志

所有重要变更记录在本文件。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本遵循 [SemVer](https://semver.org/lang/zh-CN/) 三段式。历史内容依据真实 Git 提交整理；未列入小版本（v0.2.5 之前）的迭代见 `git log`。

## [0.3.9] — 2026-12-01

### Added

- 版本一致性门禁：规范版本强制三段式 SemVer；`evals/hosts.json` 各宿主 `evidenceBoundary.currentPluginVersion` 必须与发布清单一致；任意发布清单版本漂移都会被 `check-plugin.mjs` 拦截（DS-039-B）。
- 宿主证据币种门（DS-039-C）：`skill-gate` 并行准入额外要求 `verifiedAtCurrentVersion=true` 且 status 为 `VERIFIED_CURRENT`/`PARTIAL_CURRENT`；`check-plugin` 镜像同一规则为 CI 不变量，并新增 status⇔verified 一致性、观测版本 SemVer 与 `scope=current` 必须对齐规范版本的校验。
- Writer/信封恢复反例（DS-039-D/DS-039-I）：混合 schema-2+schema-3 目录两步恢复、明文 token 不可 release、持有者崩溃后 claim/complete/redispatch 全拒绝（唯一出口人工 break+escalate）、schema-2 释放后 schema-3 无残留接管、崩溃临时文件清扫只清 >300s 陈旧文件、suspend 持锁边界、失锁 resume fail-closed、handoff 长等待安全交接（新 attempt + 新租约，旧执行者 stale-attempt 拒绝）。
- 轻量 L0 路径（DS-039-G）：`model-policy.mjs --compact`（清晰 L0 仅输出转录字段，569B→74B）；bug-fix playbook L0 短路（单文件已复现可跳过 deep-fix/architect/tdd/quality-gate 四份 SKILL 读取，运行证据义务不变）；L0 只读任务免四行补充与范例段。
- `README.en.md`（英文入口，与中文互链）与本 CHANGELOG。

### Changed

- README 按首次使用者视角重构：安装与最小示例前置，历史版本叙述下沉到 `docs/HOST-VALIDATION.md`；README 不再硬编码当前版本（以 `plugin.json` 为准）。
- governance 参考：cold start 优先 `project-doctor --compact`；`scm-workflow check` 进入授权写入前执行一次；会话已加载技能时忽略 SessionStart preflight 注入。

### Security

- 移除 `evals/hosts.json` 中无消费者且无版本维度的 `liveExecutionVerified` 字段；能力币种语义统一由 `evidenceBoundary` 表达，防止“历史实机通过”被误读为当前版本可用。

## [0.3.8] — 2026-12-01

### Added

- 任务信封协议（DS-01/DS-02）：dispatch→claim→execute→verify→review 全链事件、attempt 粘性、旧回执拒绝、幂等重放；`suspend`/`handoff`/`escalate` 有界执行与双熔断（同因返工上限、无进展连击、全局预算）。
- 证据阶梯（DS-03）与有界执行（DS-04）；宿主适配矩阵与三类原型验收（DS-05）。
- 身份可信度标记：审查者身份只能按宿主自 attest 记录，`separate-session` 需要两个不同会话 id。

### Security

- Writer 租约 schema 2→3：锁文件只持久化 token 的 SHA-256 摘要，明文 token 不再落盘（DS-038-Y）；schema 2 明文成员按外来污染 fail-closed。

### Changed

- 发布时全部宿主 `evidenceBoundary` 诚实降级为 `HISTORICAL_ONLY`、`verifiedAtCurrentVersion:false`；0.3.7 及更早观察全部改记 `scope: historical`。

### 升级注意

- schema 2↔3 租约不兼容：必须在**无活动租约**时升级（`writer-lease status` 确认 `UNLOCKED`）；升级时点的 v0.3.7 活动租约呈 `CORRUPT`，唯一恢复是人工 `break --force --reason --expect-id unknown`（混合目录需两步）。丢失 token 即失去租约。
- 不要让 pre-0.3.8 二进制对新锁目录执行 `break`：旧版会把健康 schema 3 租约误读为 CORRUPT 并一步删除。

## [0.3.7] — 2026-12-01

### Added

- 可靠性内核：原子化 Writer 租约（目录型 schema 2，mkdir/rmdir 原子性）、崩溃安全的 goal 检查点、证据信任分级、按宿主限定能力声明。
- 真实任务 A/B 评测记录与 hooks 对照组（`docs/REAL-TASK-AB-EVAL.md`）。

### Fixed

- Windows：超时时整树终止（修复 fail-open）、hooksPath 门禁 fail-closed、file-URL 预载、大小写路径。
- 所有子进程显式 timeout（修复 6 小时 CI 死锁）；六进程 churn 公平性去 flake。

## [0.3.6] — 2026-11-30

### Added

- 工程契约：Hook 退出码与循环守卫（`Stop` exit `2` / `stop_hook_active`）、悬空与循环符号链接拦截；Git `pre-push` 原生参数与目标引用校验；CI Workflow/Job 身份与抗基线削弱门禁。
- 风险分级、推理预算与审查要求三者分离并支持失败升级。

### Changed

- 统一路由枚举与宿主证据边界；`pi-web` 与 `pi-agent` 分离记录。

## [0.3.5] — 2026-11-29

### Fixed

- Windows CI 对齐：`shell:false` 下经 `node npm-cli.js` 解析 npm；`realpathSync.native` 路径规范化、CRLF manifest 处理、非法 hook 配置 fail-closed。

## [0.3.4] — 2026-11-29

### Added

- Onboarding Card、`budget-sandwich` 推理三明治、pickup 四行交接单。
- 跨平台 `hook-runner`、`PreToolUse` 守卫、`install-hooks`；playbook 正反范例；离线确定性基准。

### Changed

- `--compact` 输出扩展 `nextAction`；新增跨平台 CI 矩阵。

## [0.3.0] — 2026-11-29

### Added

- `quality-gate` 与 `project-doctor` 的 `--compact` 低噪声输出。
- 根 `AGENTS.md`、opt-in 原生 hook 模板与静态安全审计测试。

### Changed

- 深栈入口按渐进披露瘦身。

## [0.2.5] — 2026-11-28

### Added

- 初始公开基线：单入口路由与确定性质量门（PR #1）。
