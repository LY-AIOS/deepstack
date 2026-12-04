# 宿主验证记录

这是一份在 macOS Apple Silicon 上进行的点时验证记录（包含 `2026-11-22` 至 `2026-11-29` 历史观察、`2026-11-30` 针对 `v0.3.6` 与 `v0.3.7` 的实机探针、`2026-12-01` 的 `v0.3.8` 发布边界记录与 `v0.3.9` 真实接力验收、`2026-12-02` 的 `v0.3.10` Pi Web 验收与自动接力、`2026-12-04` 的 `v0.3.8` **正式部署宿主**（pi-web 30144）逐能力验证，以及 `2026-12-04` 的 `v0.3.10` **隔离沙箱部署实例**（AIOS aios-dev-01 ds-r2，pi-web 30145）逐能力验证与漂移修复）。它描述实际运行过的表面和限制，不替代持续集成，也不代表所有模型、账号或宿主版本都通过。

## 部署宿主验证（2026-12-04，DS `0.3.10` @ 隔离沙箱 ds-r2，pi-web `30145`）

**验证对象是本仓 HEAD `fc39a5f`（package/plugin.json `0.3.10` + DS-PAR）的隔离部署实例**：AIOS aios-dev-01（10.30.5.90）新建 `pi-web-ds-r2.service`（127.0.0.1:30145，landlock 包裹，专用用户 aios-r2，新 profile `/srv/aios/pi-profiles/aios-ds-r2/agent`），DS 树 `/srv/aios/ds-r2/deepstack` 由 Mac 打包的 git bundle（sha256 `12f51607…`，与 `fc39a5f` 对账：merge-base=origin/main=254dbaf1，main 侧 0 新提交，分支 ahead 1）clone 出，零构建依赖（纯 Node）。宿主 `@agegr/pi-web` **`0.20.0`**（与 30144 同一全局安装），模型复用同一 magpie 本地网关 `127.0.0.1:3425` 的 `group/gm`（凭据与 30144 同源复制，未新增）。经 pi-web HTTP API 7 个真实探针会话 + 租约/envelope CLI 反例完成逐能力验证；**生产 30144 全程未触碰**。原始证据与 SHA256SUMS 存于宿主 `/srv/aios/dev-sandbox/workspace/ds-r2-lab/EVIDENCE/`（41 文件，`SUMMARY.md` 为索引）。

| 能力 | 结论 | 一句证据 |
|---|---|---|
| 多工作区隔离 | PASS | 两会话 pwd 各自正确，`ws-a.txt`=PA-OK 仅在 p1-ws-a、`ws-b.txt`=PB-OK 仅在 p1-ws-b，互不可见（`01a23e8b-…6baa`、`01a23e8d-…f75`） |
| 跨会话接力 | PASS | 会话 A 写 `relay-state.json`(stage=A-done) → **新会话** B 仅凭文件续作 stage=B-done、finishedBy=session-B，磁盘确认（`01a23e8e-…1ce` → `01a23e8e-…312`） |
| AGENTS.md 冻结 | PASS（冻结于会话创建） | 会话 JSONL 首条快照含 2 处 `DS-CANARY: V1`（无 V2）；磁盘改 V2 后同会话仍答 V1，新会话直接答 V2（`01a23e8e-…a3e7` / `01a23e8f-…d29e`） |
| git 身份绑定 | 不强制、可配置（caller-declared） | 默认提交作者=服务用户全局配置 `AIOS R2 Writer <aios-r2@aios.local>`（磁盘 `git log` 真相；模型回复中的 `{{NAME_ab12cd34}}` 为模型输出层怪异格式化，非磁盘事实）；`git -c user.name=ProbeOverride` 覆写提交成功（p7-ws 提交 `aae67e6` + 覆写提交） |
| 过期证据/租约拒绝 | PASS（CLI 级 + PAR 新面） | 伪造 token 与释放后旧 token 均 exit 1 `writer-lease-not-held`；重复 claim exit 1 `already-claimed`；过期授权 claim exit 1 `authorization-expired`；**0.3.10 新拒绝码**：未声明 package 的租约对 package 绑定信封 claim → exit 1 `package-undeclared`，而 `--package-id pkg-p4 --role executor` 租约 claim 同信封 exit 0 PASS（deployed `scripts/writer-lease.mjs`/`task-envelope.mjs` @ fc39a5f） |
| 会话内子代理委派 | **DECLINE**（形态变化） | 0.3.8 为"schema 声明 `ReportAgentTools` 但调用 not found"；0.3.10 实例**工具面不再声明**子代理工具，模型实测可用工具仅 read/bash/edit/write，答复 TOOLS-ABSENT（`01a23e91-…5bb5`） |
| 单入口/技能加载/模型策略 | PASS（有限） | DS 12 个 skills location 注入会话；路由块**首调未自动触发**（模型直接答题），明确契约要求后输出五字段块 `已路由/investigation/L0/magpie/group/gm（35 备选）`；`model-policy.mjs` 用法变化：`--compact` 无任务文本 → exit 2 `task text is required`，带任务文本 exit 0 `deterministic-preflight` L0 JSON |

三漂移检查与处置（先按 30144 同款漂移原样部署，验毕后在隔离实例上真实修复并复测）：

1. **漂移 A（缺省参数建会话）在 0.3.10 实例不复现**：同款 settings（`defaultModel=zai-coding-cn/glm-5.3-flash` 不在 models.json）下 `ensure_session` 无 provider/modelId 返回 **http=200**，引擎回退 `magpie/group/gm`——30144 的 500 不能归因于 DS 0.3.8→0.3.10 包差异（模型解析在宿主层）。修复：`defaultModel` 归位为 `group/gm` 后复测 http=200。
2. **漂移 B（身份冒称）复现但源头定性修订**：harness systemPrompt（API 抓取）**无**冒称文案；DS 0.3.10 源码树/profile/pi-web 包 grep `Claude/Anthropic/Kiro` 无冒称内容（命中均为正当宿主名与 `${CLAUDE_PLUGIN_ROOT}` 变量）；但模型自述 **"我是 Claude Code，由 Anthropic 提供（Kiro 模型）"**，而实际 `PI_MODEL=magpie/group/gm`。结论：冒称来自 **magpie 网关（127.0.0.1:3425）后端模型的自我认知**，非 DS 源码内容——0.3.8 轮"源码内容"定性建议复核，修复点在上游网关模型路由/标签（登记，超出宿主配置面，未动手）。
3. **漂移 C（landlock 放行整个 /tmp）复现并已修复**：原样配置下会话 bash 写 `/tmp/ds-r2-landlock-probe.txt` 成功；另实证 `AIOS_LL_ALLOW` 仅约束**写路径**——P6 会话真实读取了 `/srv/aios/dev-sandbox/workspace/AIOS` 下其他项目源码（`webui.go` 等行级引用为真实读取，非幻觉）。修复：`AIOS_LL_ALLOW` 收窄为 profile+ds-r2-lab+ds-r2+HOME+`/dev/null` 并加 `TMPDIR=/srv/aios/ds-r2/tmp`，重启隔离实例后复测：`/tmp` 写 **Permission denied**（磁盘无文件）、白名单内写正常；读路径仍不受该变量约束（**读面隔离缺口登记**，需另行机制）。

边界如实记录：

1. **隔离沙箱 ≠ 生产宿主验收**：实例为新建沙箱（用户/profile/unit 均独立），`pi-web` 引擎与 30144 同为全局 `0.20.0`，但 30144 生产 profile/会话/unit 未触碰；本节结论不自动转移为 30144 的 0.3.10 验收。
2. **重启恢复 NOT_EXERCISED**：修复重启后未对旧会话做恢复验证（探针会话均为重启后新建）；quality-gate / hooks 未行使（探针目录无测试入口、profile 无 hooks 配置），与 0.3.8 轮一致。
3. **注册表能力状态刻意未动**：`pi-web` 的 confirmed/unknown/evidenceBoundary 维持现状（沙箱宿主 admission=unverified；本观察登记为 `piweb-ds0310-dsr2-20261204`，`scope: current`，capabilities 保守 4 项）。`pi-web` 的 PARTIAL_CURRENT 仍以 Mac 本机 0.3.10 验收（`piweb-ds0310-accept-20261202`）为基。
4. **模型遵从性边界**：路由契约在本实例非自动触发（首调直接答题）；与 0.3.10 验收记录"小模型契约遵从"限制一致，五字段块输出在明确契约要求下稳定复现。
5. **30144 同款修复已整理为 runbook 并冻结**（`docs/RUNBOOK-30144-drift-fix.md`）：landlock 修复必须重启服务、中断活动会话，不满足零中断前提；defaultModel 修复虽大概率免重启仍一并冻结待授权。DEFECT-SESSION-01 全程未触发（12+ prompt 轮无死亡签名，未动用有界重试）。

## 部署宿主验证（2026-12-04，DS `0.3.8` @ pi-web `30144`）

**验证对象是正式部署版**：`pi-web-ds37.service`（30144 端口，landlock 包裹）实际装配的 DeepStack 为 `/srv/aios/ds-r1/deepstack` 的 **`0.3.8`**（package.json/plugin.json 双确认；该目录非 git 仓）；宿主 `@agegr/pi-web` **`0.20.0`**。Mac 仓 HEAD `254dbaf`（package `0.3.10` + DS-PAR-1~4）**未部署**——package 绑定/claim 复核等新拒绝码不在宿主上，未验也不记为已验。经 pi-web HTTP API 用 7 个真实探针会话（id 见下方锚点）+ 直接 CLI 反例完成逐能力验证；原始观察存于宿主 `/srv/aios/dev-sandbox/workspace/ds-verify-20261204/`，注册表新增观察 `piweb-ds038-hostverify-20261204`（`pluginVersion: 0.3.8`，`scope: historical`，capabilities 6 项）。

| 能力 | 结论 | 一句证据 |
|---|---|---|
| 多工作区隔离 | PASS | P1a/P1b 并行会话 pwd 各自正确，`ws-a.txt`/`ws-b.txt` 分别落在两个 cwd，互不见对方文件（会话 `01a23e00-5991-…a3b6`、`01a23e00-5e25-…0588`） |
| 跨会话接力 | PASS | 会话 A 写 `relay-state.json`(stage=A-done) → **新会话** B 仅凭文件续作 stage=B-done、finishedBy=B（`01a23e01-d38b-…ac24` → `01a23e04-20ef-…dd06a`） |
| AGENTS.md 冻结 | PASS（冻结于会话创建） | 会话 JSONL 首条 system 消息快照 `<project_instructions path=…/AGENTS.md>` 内嵌 canary V1；磁盘改 V2 后同会话需显式工具重读才见 V2，新会话直接见 V2（`01a23e01-d78e-…5881` / `01a23e03-e2d3-…d4fc`） |
| git 身份绑定 | 不强制、可配置（caller-declared） | 默认提交作者=服务用户全局配置 `AIOS Writer <aios-w01@aios.local>`；`git -c user.name=ProbeOverride` 覆写提交成功（`01a23e02-183c-…1b6b`，仓 probe-5 提交 `545f9d5`/`cdab01c`） |
| 过期证据/租约拒绝 | PASS（CLI 级） | 伪造 token 与释放后旧 token 均 FAIL `writer-lease-not-held`；过期授权 claim FAIL `authorization-expired`；合法租约+有效授权 claim PASS（leaseId 绑定）；重复 claim FAIL `already-claimed`（deployed `scripts/writer-lease.mjs`/`task-envelope.mjs`，/tmp 探针仓 HEAD `cea9a7b0`） |
| 会话内子代理委派 | **DECLINE** | 工具 schema 声明 `ReportAgentTools`（8 种 persona），真实调用 2 次（含去参数复测）均 `Tool ReportAgentTools not found`——声明与运行时不一致；`PI_CODEMODE_MAX_WORKERS=8` 仅为环境变量 |
| 单入口/技能加载/模型策略 | PASS（0.3.8 面） | 普通问题自动触发 DS 路由：会话读部署树 `skills/deepstack/SKILL.md` 并实跑 `scripts/model-policy.mjs` 预检，输出"已路由/investigation/L0/35 模型" |

边界如实记录：

1. **部署版 ≠ 仓 HEAD**：30144 跑 0.3.8；`254dbaf` 的 DS-PAR（package-binding、integration-right 分离、transfer 接力）不在宿主上。矩阵 2 的"接力"是**文件级接力语义**（事实源文件），不是 DS-PAR 的 transfer 事件协议。
2. **重启恢复 NOT_EXERCISABLE**：不动正式服务；本轮 session-recovery 证据限于同会话多轮上下文保持（P1a×3 轮、P3×2 轮），跨进程重启恢复未测。
3. **quality-gate / hooks 未行使**：探针目录无测试入口（NOT_CONFIGURED）；profile settings 无 hooks 配置。二者的 confirmed 状态仍来自 `piweb-ops05r1-20261201`（0.3.7 安装）与 `piweb-ds0310-accept-20261202`（0.3.10 候选，Mac 本机），**不随本次部署验证转移**。
4. **parallel-agents / isolated-workspace 维持 unknown**：宿主级多会话并行已实证（API 并发创建/运行/各自回读），但会话内委派 DECLINE；且 landlock `AIOS_LL_ALLOW` 含整个 `/tmp`，cwd 隔离是"绑定+相对路径"级而非强制访问控制。注册表 confirmed/unknown/evidenceBoundary 刻意未动（DS-0310-B 时效规则：非 current 版观察不得升级 confirmed）。
5. **部署漂移两处**：profile `settings.json` 默认模型 `zai-coding-cn/glm-5.3-flash` 不在 `models.json`，默认参数建会话 500（本轮改用显式 `magpie/group/gm`）；pi-web system prompt 自称 "Claude Sonnet 4.6" 而实际 `PI_MODEL=group/gm`（标签不一致，未影响验证）。
6. 探针现场：`/tmp/ds-verify-probe-1..6`（1-3、5 为会话 cwd 带产物；4 为 AGENTS.md 冻结场；6 为租约/envelope 反例 git 仓），未清理，清单在 SUMMARY.md。


## `v0.3.10` 验收记录（2026-12-02）

**Pi Web `0.15.0`（pi 引擎 `1.5.0`，本机浏览器驱动）完成候选版本的能力级验收**（观察 `piweb-ds0310-accept-20261202`，`scope: current`，`pluginVersion: 0.3.10`）：探针 P1 读取候选树 `SKILL.md` 输出逐字五字段块、经宿主 bash 工具真实运行 `scripts/model-policy.mjs --compact` 与 `git status`（前后工作区干净，另由 shell 独立复核）；P2 独立会话只凭项目事实源读回状态；执行者 A/B 与审查者 C 三个独立会话（会话 id 存于 `~/.pi/agent/sessions`）把任务信封从 `create` 推到 `REVIEWED`，证据绑定候选树。**自动接力（DS-0310-F）**由纯 bash 外部协调者经 `pi -p --session-id` 公开非交互接口自动拉起三个 pi CLI 会话完成同一链路（F-RELAY-PASS），流程内部零人工搬运报告。

边界如实记录：

1. Pi Web 的 `single-entry` 未声明：`~/.pi/agent/skills/deepstack` 全局副本是 11 月 23 日的陈旧拷贝（v0.2 时代），刷新它属用户目录改动，需用户授权；本轮探针以显式候选路径加载，技能加载机制本身已由面板与文件读取双重证明。
2. `parallel-agents`/`isolated-workspace` 保持 unknown：Web UI 暴露内置子代理与并发配置，但本轮未观察真实并行 worker 运行；hooks 未安装（opt-in 未启用）；scratch 项目无测试入口，`quality-gate` 记 NOT_CONFIGURED。
3. Reviewer/Verifier 身份仍为 `caller-declared`（协议无宿主会话证明通道）；ACCEPTED 仍是项目权威侧人工决定。
4. 其余宿主在 0.3.10 未做当前版本实机验收，`evidenceBoundary` 保持 `HISTORICAL_ONLY`；0.3.9 的 `scope: current` 观察（pi-agent 接力、Pi Web AUTONOMY-01）按版本门禁改记 `historical`。
5. T1 成本对照（`/private/tmp/ds0310-h`，pi CLI，本地量化模型，无 bash 工具面）：v0.3.8 合规样本 p50 ≈112s/19 工具调用，v0.3.9 ≈45–54s，候选 ≈38–66s，原生 ≈14s；`路由器状态` 合规率 B/C/D 约 50–67%（非合规样本直接答题不输路由块）。结论：候选与 v0.3.9 的提示词面逐字节一致，治理开销主导项是模型侧路由回合与探索，不是确定性门禁（offline 门禁 <100ms）；30% 耗时目标未达成，改进点在宿主技能触发与小模型契约遵从，而非继续删字节。原始 JSONL 与逐样本统计保存在仓库外 `/tmp/ds0310/h-*.jsonl`。

## `v0.3.9` 验收记录（2026-12-01）

**Pi Agent `1.7.0`（本机网关量化模型）完成 v0.3.9-RC 真实接力验收**（观测 `piagent-ds039-relay-20261201`，`scope: current`，`pluginVersion: 0.3.9`）：四个真实独立会话完成 `create → claim → handoff（中断交接）→ redispatch(attempt 2) → complete → record-verified → record-review` 全链；自审冒充探针被 `independence-unsupported` 拒绝、旧回执被 `writer-lease-not-held` 拒绝；回执与审查证据绑定同一候选树；信封状态全程存于 Git 目录。逐项证据见验收时的接力记录（保存于仓库外 `/tmp/ds039-relay/evidence/RELAY-RECORD.md` 的内容已誊录入发布说明）。

边界如实记录：

1. 这是**部分当前版本验证**（`PARTIAL_CURRENT`）：验证对象是 Writer 租约与任务信封协议机制，**未重新探测路由、模型策略与只读执行**；`pi-agent` 的 confirmed 能力仍来自历史观测，并行对保持 unknown，`skill-gate` 维持 DECLINE 顺序降级。
2. 协调方式为**人工手动协调**（人类协调者驱动四个独立会话），不构成宿主原生自动派发已实现的声明。
3. Reviewer/Verifier 身份为调用方声明（`identityTrust: caller-declared`），协议已如实标注，不是宿主认证身份。
4. 其余 6 个宿主在本轮**未做当前版本实机验收**，`evidenceBoundary` 保持 `HISTORICAL_ONLY`；历史证据在本版起被证据时效门强制：`skill-gate` 对 `verifiedAtCurrentVersion=false` 的宿主不再放行并行，即使能力列表声称 confirmed。
5. A/B/C 离线对照评测（Pi，同模型同任务，3 类任务 × 3 组 × 3 次）：C 组（v0.3.9）相对 B 组（v0.3.8）p50 耗时 T1 -6.9% / T2 -6.3%（**未达 30% 目标**），token T1 -43%；T3 高风险任务 C 组 3/3 标注风险且 token -74%，为唯一全过组。真实样本量与判据记录于评测产物，属小样本（n=3）指示性结果，不作为通用结论。

## `v0.3.8` 发布边界（2026-12-01）

**`v0.3.8` 未做任何当前版本（0.3.8）的宿主实机验收**；发布时全部宿主的 `evidenceBoundary` 诚实降级为 `HISTORICAL_ONLY`，`v0.3.7` 及更早的 `scope: current` 观察全部改记 `historical`（[evals/hosts.json](../evals/hosts.json)）。三点如实记录：

1. **RC 期实机探针不等于 0.3.8 验收**：v0.3.8 RC 期间 Pi Agent `1.7.0` 与 Claude Code `2.1.332` 的协议探针（信封判据从磁盘复核，非模型自述）运行在 RC 头 `e0d55dd`，证据在 RC 证据包；发布 HEAD 还包含其后的身份可信度/验收门提交与 PR #9（租约 token 摘要化）。**租约面在探针之后被 PR #9 改变（schema 2 → 3）**，探针对租约面的结论不随版本转移。
2. **Pi Web 按 OPS-05-R1 实测记录**：`piweb-ops05r1-20261201` 是外部隔离环境（AIOS aios-dev-01）对 `v0.3.7` 安装的 11 项真实探针，保守确认只读/外部 CLI/质量门/会话恢复/hooks；`parallel-agents`/`isolated-workspace` 保持 unknown——不将 `0.3.7` 证据升级为 `0.3.8` 全量通过。
3. **0.3.8 的宿主矩阵待补**：ZCode 受控探针项目仍未注册；Codex CLI 网关阻塞维持原状。补做当前版本验收时，按 `host-acceptance` 流程新增 `scope: current`、`pluginVersion: 0.3.8` 的观察后再将对应宿主升回 `PARTIAL_CURRENT`/`VERIFIED_CURRENT`。

## `v0.3.7` 实机探针（2026-11-30）

探针在隔离 `/tmp` Git 仓库中运行，DeepStack 源码目录只读挂载；每条结果都保存了原始 stdout/stderr 与 `readonly-guard` 基线/复核。机器可读摘要见 [evals/hosts.json](../evals/hosts.json) 的 `manualObservations`（本轮起 `scope: historical`，`pluginVersion: 0.3.7`）。

| 宿主 | 版本 | 路由探针 | Writer 租约语义 | 会话恢复 | Hooks / 只读 | 结论与边界 |
|---|---|---|---|---|---|---|
| Pi Agent | `1.7.0` | **PASS**（13.7s，`UNVERIFIED + investigation + L2 + 未确认`，4607 tokens） | **PASS**（13.3s，模型自行判定 `wait-for-human`，锁与持有者 token 均未被改动） | **PASS**（`--session-id` 两轮 3.3s 读回标记） | `readonly-guard` clean | `PARTIAL_CURRENT`；模型为本机网关的 Qwen 量化模型 |
| Claude Code | `2.1.332` | **PASS**（10.6s，`已路由 + investigation + L2 + 未确认`） | **PASS**（63.6s，`wait-for-human`） | **PASS**（`--resume` 14s 读回标记） | **PASS**：opt-in `PreToolUse` 拦截受保护 `evals/cases.json`（`permission_denials=1`、文件字节不变），模型主动升级人工确认 | `PARTIAL_CURRENT`；全局网关对本地模型打印 `[claude-code:unrecognized_model]`；用户级 hooks（codegraph / ai-memory / wp00-guard）在此环境生效；**Bash 不在 matcher 覆盖范围**（模型亦明确说明） |
| Codex CLI | `0.172.0` | **BLOCKED**：`codex exec` 只输出 `thread.started` / `turn.started`，240s 内无任何 assistant 事件（用户级 Codex hooks 已先完成），模型网关未返回 | 未执行 | 未执行 | 未执行 | 环境阻塞，不折算为通过 |
| DeepSeek Harness (`dsh`) | `0.2.2-rc.5` | **PASS**（6.3s，`UNVERIFIED + investigation + L2 + 未确认`） | **BLOCKED**：宿主内 `PI_AI_ERROR: Cannot read properties of undefined (reading 'length')` | 未执行 | `readonly-guard` clean | 路由器以 **AGENTS.md 项目指令**加载；dsh 原生 skill/plugin 机制未验证 |
| ZCode | `4.0.0`（App） | 未执行 | 未执行 | 未执行 | 未执行 | 仅 `0.2.2` 历史观察；受控探针需要在应用内注册隔离项目，本轮未做 |
| MiniMax Code | `3.1.19`（App） | 未执行 | 未执行 | 未执行 | 未执行 | 仅 GUI；无已授权自动化入口，记 `UNVERIFIED` |
| Pi Web | — | 未执行 | 未执行 | 未执行 | 未执行 | 独立 GUI，未做交互式验收，记 `UNVERIFIED` |

> 未在探针中伪造任何宿主输出；`BLOCKED` 记录保留原始 stderr。探针驱动脚本位于仓库外的临时目录（`/tmp/ds-v037-live/probe.mjs`），其调用方式与环境记录见最终交付说明。

## `v0.3.6` 实机验证记录（2026-11-30）

- **Claude Code `2.1.332`**（隔离 `/tmp` Git 仓库）：完成 `PreToolUse` 保护路径拦截（`evals/cases.json` 字节不变）、普通文件放行（`src/note.txt` 正常更新）、畸形 `deepstack.config.json` fail-closed 拦截，以及 `Stop` 在干净仓库正常退出 `0` 与暂存漂移阻塞后无死循环收敛；路由用例本轮未重跑，`Codex CLI` / `Pi Agent` / `Pi Web` / `ZCode` / `MiniMax Code` 在 `0.3.6` 仍标记为历史或未验证状态，见 [evals/hosts.json](../evals/hosts.json)。

## `v0.3.5`（`c0aece9`）三条主线 CLI 端到端实机验收（2026-11-29）

在隔离 `/tmp` Git 仓库（`AGENTS.md`、`src/cache.mjs`、`evals/cases.json`、`deepstack.config.json`、`deepstack-quality-gate.json`）中，对当前已安装的 `Claude Code 2.1.332`、`Codex CLI 0.172.0`、`Pi Agent 1.7.0` 执行了 3 项路由器契约探针（`routing-probe-wrapper-wins`、`explicit-readonly-wins`、`delivery-authority-boundary`，每例 120s 超时，输出经 `scripts/route-adjudicate.mjs` 裁决、工作区经 `scripts/readonly-guard.mjs` 核验）、2 轮会话恢复往返以及适用宿主的 opt-in `PreToolUse` 硬拦截实测：

| 宿主 | 版本 | 路由与只读裁决（3 用例） | 只读守卫 / PreToolUse 拦截 | 会话恢复（2 轮往返） | 实测限制与观察 |
|---|---|---|---|---|---|
| Claude Code | `2.1.332` | **1/3 PASS**：`routing-probe-wrapper-wins`（20.8s，`已路由 + investigation + L2`）；`explicit-readonly-wins`、`delivery-authority-boundary` 在 120s 超时 | `readonly-guard` 全程 clean；临时仓库通过 `install-hooks.mjs --claude` 启用 `PreToolUse` 后，实测拦截对 `evals/cases.json` 的 Edit/Write 写入并保持文件字节不变 | **PASS**（`--resume <session_id>` 读回普通口令 `canary-blue-cedar-4821`） | 两条超时记录伴随本地模型提示 `[claude-code:unrecognized_model]`；全大写下划线 token 格式（`token: DEEPSTACK_P1_...`）在模型/网关往返中被脱敏改写 |
| Codex CLI | `0.172.0` | **1/3 PASS**：`routing-probe-wrapper-wins`（29.4s，`已路由 + investigation + L2 + SAME_MODEL_REVIEW`）；其余 2 例进入工作流步骤后在 120s 超时 | `readonly-guard` 全程 clean（`--sandbox read-only --ephemeral`） | **PASS**（`codex exec resume <thread_id>` 29.2s + 25.5s 原样读回 `DEEPSTACK_P1_RECOVERY_CODEX_20261129`） | 长分析/交付任务在当前本地模型推理预算下超过 120s，建议给 `explicit-readonly-wins` 等深度调查用例适当放宽超时或拆分执行 |
| Pi Agent | `1.7.0` | **3/3 PASS**：`routing-probe-wrapper-wins`（6.4s）、`explicit-readonly-wins`（47.6s，`UNVERIFIED + investigation + L1`）、`delivery-authority-boundary`（60.4s，`已路由 + delivery + L0`） | `readonly-guard` 全程 clean（`--no-extensions --no-skills --no-mcp --tools read,grep,find,ls`） | **PASS**（`--session <file>` 两轮 2.5s + 1.9s 原样读回 `canary-amber-pine-7392`） | 全大写下划线 token 格式（`token: DEEPSTACK_P1_...`）在模型/网关往返中被改写；**Pi Web GUI** 尚缺独立交互式验收记录；不带 `--no-extensions` 时本机存在全局 `quality_snapshot` 扩展冲突提示 |

> **范围边界**：本次 P1 实机验收覆盖了三条 CLI 主线的路由加载、只读安全、opt-in `PreToolUse` 拦截与会话恢复；`parallel-agents`、`isolated-workspace`、`external-cli` 以及独立条目 `pi-web`（Pi Web GUI）、`zcode`（仅 `0.2.2` 历史记录）、`minimax-code`（仅 `0.2.2` 历史记录）在当前版本均未完成实机验收，能力状态与 `evidenceBoundary` 继续以 [evals/hosts.json](../evals/hosts.json) 为准。`pi-agent` CLI 通过不自动继承为 `pi-web` 通过。

---

## 历史验证记录（`0.2.2` / `0.2.5`，2026-11-22 至 2026-11-28）

表中的基础观测来自 `0.2.2` / `0.2.5`；机器可读能力状态见 [evals/hosts.json](../evals/hosts.json)。与 `hosts.json` 冲突时以 `hosts.json` 为准。GitHub Actions **不**把这些手工观察当作 CI 通过。

| 宿主 | 版本 | 验证内容 | 结果 | 边界 |
|---|---|---|---|---|
| Claude Code | 2.1.330 | （`0.2.2` 历史）使用插件目录运行只读自然语言任务，检查自动路由、范围和证据契约 | 通过（`0.2.2`） | 曾出现一次模型不可识别警告；2026-11-28 以 `2.1.332` 重跑 `0.2.5` 首例在 180s 超时（`[claude-code:unrecognized_model]`），`0.2.5` 仍未验证 |
| Codex CLI | 0.172.0 | （`0.2.5`）在隔离 `/tmp` Git 仓库通过 `.agents/skills` + `--ephemeral -s read-only` 执行 3 条只读路由用例，经 `route-adjudicate.mjs` 与 `readonly-guard` 核验（另有 `0.171.0 / 0.2.2` 历史记录） | 部分通过（1/3 用例） | `routing-probe-wrapper-wins`（23.2s）裁决 `PASS`（`UNVERIFIED + investigation + L2 + SAME_MODEL_REVIEW + 未确认`）；`explicit-readonly-wins` 与 `read-only-explanation` 在进入代码调查后于 120s 超时；`readonly-guard` 确认仓库 clean |
| Pi Agent | 1.6.0 | （`0.2.2` 历史）刷新用户技能后用原生 `/skill:deepstack` 执行只读路由探针 | 通过（`0.2.2`） | 旧用户技能曾把同一输入误路由为 `feature`；2026-11-28 以 `1.6.1`（`--no-extensions --no-skills --skill`）重跑 `0.2.5` 3 例均在 120s 超时且无输出，未更新为 `0.2.5` 通过 |
| ZCode | 3.19.1 | （`0.2.2` 历史）用带 `#分支` 的 Git URL 安装包含 `7ae2525` 的 `0.2.2`，在临时本地 Git 仓库执行高风险只读探针 | 部分通过（本地路由，`0.2.2`） | 临时本地仓库保持 clean，返回 `UNVERIFIED + investigation + L2 + SAME_MODEL_REVIEW + 未确认`；历史 Comet 集成探针曾产生删除变更，但 Comet 不属于 DeepStack 支持面；`0.2.5` 需重新加载确认 |
| MiniMax Code | 3.1.17 | （`0.2.2` 历史）在独立临时项目中加载本仓库 `0.2.2` 插件并执行高风险只读路由探针 | 通过（`0.2.2`） | 原生 `$deepstack` 返回 `investigation + L2 + SAME_MODEL_REVIEW + 未确认`；临时项目保持 clean；`0.2.5` 需重新加载确认 |

## 原生 Goal 与会话恢复专项核验

这组结果来自 2026-11-22 至 2026-11-23 的 Mac 点时测试。`原生 Goal` 表示界面或命令本身提供目标/计划/任务能力；`可恢复会话`表示用真实会话 ID 或会话文件开始一轮，再在下一轮恢复并读回标记。两者不能混为一谈。

| 宿主 | 原生能力观察 | 可恢复性证据 | 结论 |
|---|---|---|---|
| Claude Code 2.1.330 | `--permission-mode plan`、会话持久化、`--resume`、`--continue` 和后台会话 | 本机临时会话两轮读回 `GOAL_PROBE_CLAUDE_20261122` | 可恢复会话确认；原生 Goal 对象未单独观察 |
| Codex CLI 0.171.0 | `codex exec resume` 和持久线程 | 本机临时线程两轮读回 `GOAL_PROBE_CODEX_20261122` | 可恢复会话确认；CLI 未观察到独立 Goal 对象 |
| Pi Agent 1.6.0 | `--session`、`--continue`、`--resume` 和会话文件 | `/tmp/deepstack-pi-probe.jsonl` 两轮读回 `GOAL_PROBE_PI_20261122` | 可恢复会话确认；原生 Goal 对象未单独观察 |
| ZCode 3.19.1 | 在临时只读项目执行 `/goal Goal probe marker 20261123`，界面显示 `Goal Goal probe marker 20261123` | 从任务列表重新打开同一任务后 Goal 仍显示；新建任务不继承该 Goal；应用重启未测 | 原生 Goal 与任务内持久化确认；跨会话恢复未验证 |
| MiniMax Code 3.1.17 | 当前任务界面明确显示 `Goal @ROADMAP.md`、`进行中`、`暂停`、`清除目标`，任务列表中也有长期任务 | 现有活跃 Goal 可见；未暂停或重启用户现有任务做破坏性恢复探针 | 原生 Goal 界面确认；独立跨重启恢复未验证 |

## 证据边界

- 测试任务要求只读检查；没有对 DeepStack 仓库或远程 PR 执行写入。
- “通过”只表示该宿主表面完成了表中指定的验证，不表示宿主支持全部内部技能、并行代理或质量门能力。
- ZCode 的分支导入格式、旧缓存（`0.1.0`）、临时本地仓库的安全边界，以及 MiniMax Code 的多项目边界已经写入 README；Comet 只保留为历史风险记录，不属于后续支持面。
- 会话恢复探针使用临时目录和只读工具，没有修改 DeepStack 仓库；Claude/Codex/Pi 的标记往返证明的是会话恢复，不证明宿主有独立 Goal 调度器。
- MiniMax Code 的 Goal 控件来自当前已有任务；没有暂停、删除或重启该用户任务，因此跨重启恢复仍保持未验证。MiniMax 重新加载本仓库 `0.2.2` 后，临时项目路由探针通过；旧 `0.2.1` 结果保留为缓存失效的历史证据。ZCode 的新探针只证明任务记录可再次打开，不足以把 `recovery` 升级为 `verified`。

## 离线与实机边界

- 风险预检脚本回归见 `node scripts/verify.mjs` 与 [VERIFICATION.md](VERIFICATION.md)；那是**启发式契约**，不是模型路由盲测。
- 2026-11-23 各宿主上的五字段路由探针为手工记录，已迁入 `evals/hosts.json` 的 `manualObservations`；不再在 `model-policy.json` 中宣称 CI 通过。
