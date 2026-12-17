# 更新日志

所有重要变更记录在本文件。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本遵循 [SemVer](https://semver.org/lang/zh-CN/) 三段式。历史内容依据真实 Git 提交整理；未列入小版本（v0.2.5 之前）的迭代见 `git log`。

## [0.3.15] — 2026-12-16（发布候选，未发布）

### Added

- **R1 共享投影与统一安装 CLI**：任务/证据共享投影、有效配置与来源、统一安装入口 `scripts/deepstack.mjs`（detect/plan/status/install/upgrade/rollback/uninstall/config/controller）。
- **R2 宿主与 Advisor V2**：Pi CLI / Pi-Web / MiniMax Code CLI 隔离安装、升级、回滚与卸载；Advisor V2 默认关闭、按需/每 N 步审阅、预算与去重。
- **R3 Controller SDK 与 Workbench V2**：本地/远程双视图、共享规范化投影、真实 Pi-Web 工作台与 MCode CLI 控制；明暗主题、中英文与窄屏。
- **R4 隔离 OPS 互操作与真实模型验证**：Mac↔Linux 隔离实验室 35/35（任务提交、指令消费、断线重连、双控制端竞争、stop/takeover 围栏与重派发）；只读有界 GitHub/OPS 任务视图；真实 DeepSeek V4.1 Flash 1214、MiniMax M4 与本地模型任务；预注册 A/B 显示上下文精简节省 87.33% prompt token（scoped），按需 Advisor 无质量收益保持默认关闭。
- **R5 发布候选验证**：真实 0.3.14→0.3.15 制品在 Pi CLI、Pi-Web、MCode CLI 隔离环境完成安装/升级/回滚/卸载并验证宿主加载；完整离线门禁与 release-artifact 制品门禁。

### Changed

- **版本与清单升至 `0.3.15`**：`package.json`、`plugin.json`、`.claude-plugin/*`、`.zcode-plugin/*`、Pi 扩展清单、MiniMax Code 适配器清单、源码兜底版本与 `evals/hosts.json` 边界版本同步。

### 资格边界

- 本版本处于 **发布候选（RELEASE_CANDIDATE_READY）** 状态；npm 发布、GitHub Release 与 OPS 生产切换需单独授权，尚未执行。生产 Managed/OPS 仍为 `NOT_QUALIFIED` 且默认关闭；全部宿主并行能力保持顺序降级 `DECLINE`。

## [0.3.14] — 2026-12-16

### Added

- **公开分发制品门禁（Issue #36）**：新增 `scripts/release-artifact.mjs` 与 `tests/release-artifact.test.mjs`，并接入 `.github/workflows/validate.yml` 的 POSIX 矩阵与 Windows 作业。门禁实际执行 `npm pack` → 全新空目录解包 → 解包根 `check-plugin` → Skill/文档引用闭包（含 README/CHANGELOG 链接）→ Pi-Web 扩展与 14 项 Skills 模拟宿主注册（mock API，非真实宿主进程）→ MiniMax Code 暂存（含 7 份 docs 闭包、被引用的 `evals/hosts.json` / `evals/goal-adapters.json` 与暂存根引用校验）及运行依赖加载 → 包内 CLI 行为（`deepstack-hook` / `deepstack-install-hooks` / `deepstack-doctor`、`verify.mjs` 显式源码限定、`offline-bench`）→ 制品文件清单/哈希/敏感信息/零外部依赖导入闭包；`--out` 输出逐文件字节数与 SHA-256 记录。
- **MiniMax 暂存文档闭包修复**：`adapters/minimax-code/stage-package.mjs` 复用 `SKILL_DOC_CLOSURE` 复制 7 份 Skill 引用文档及 `evals/hosts.json` / `evals/goal-adapters.json`，`validateMiniMaxStagedArtifact` 在暂存根执行 Skill 引用校验并校验 docs 集合；`validateSkillReferences` 同时校验反引号相对文件引用（不跟随 JSON 内容）；新增完整暂存通过、删除必要文档失败、禁止从父目录借用缺失文档的判别测试。
- **实际宿主加载冒烟证据**：`docs/evidence/v0.3.14/run-host-artifact-smoke.mjs` 以最终实际 tarball 在隔离 `PI_CODING_AGENT_DIR` 执行 `npm install --offline` 并启动真实 Pi-Web 0.22.2（列出 1 个扩展、14 项 Skills、4 个 DeepStack 命令并读取 `deepstack/SKILL.md`），同时验证同一 tarball 暂存的 MiniMax MiniApp HTTP 运行与 MCP stdio 握手；记录见 `docs/evidence/v0.3.14/host-artifact-smoke.json`。
- **跨版本兼容性说明（Issue #37）**：新增 `docs/COMPATIBILITY.md`，复用 AIOS-OPS `test-ds-crossversion.py` 的实测合同，记录 0.3.8 不识别 `.tx.lock`、旧读者不可见 relay 记账、`rework-cap-reached` 与 `relay-cap-reached` 语义差异、MCP Gateway 仅跟踪自派发任务，以及 OPS #21 对既有任务远程控制与授权的权威归属。
- **中文安装说明**：新增 `docs/INSTALL-v0.3.14.md`（制品校验、解包根自检、Pi-Web 扩展安装、MiniMax Code 暂存、公开 CLI 与门禁复跑、升级/兼容边界）。
- **制品完整性记录**：`docs/evidence/v0.3.14/release-artifact.json`（tarball SHA-256、逐文件清单与哈希、全部门禁检查结果）与 `docs/evidence/v0.3.14/v0.3.13-tarball-repro.json`（修复前 v0.3.13 正式 tarball 失败反例）。
- **证据等级口径**：`docs/VERIFICATION.md` 区分模拟注册测试、实际宿主加载与真实模型任务；本轮真实模型任务为 `NOT_RUN`，`evals/hosts.json` 全部宿主保持 `HISTORICAL_ONLY` / `verifiedAtCurrentVersion=false`。

### Fixed

- **Issue #36 正式 tarball 不完整**：`package.json` 的 `files` 纳入 `.claude-plugin/`、`.zcode-plugin/` 及 Skill 引用闭包的 7 份文档（`HOST-CAPABILITIES`、`HOST-ACCEPTANCE`、`HOST-VALIDATION`、`MODEL-POLICY`、`ENGINEERING-GOVERNANCE`、`TASK-ENVELOPE`、`VERIFICATION`）与 `CHANGELOG.md`；不打包 `docs/evidence/`、`tests/`、`fixtures/`、`templates/` 等非运行时材料，保持单一权威 `skills/`。修复前 v0.3.13 正式 tarball（SHA256 `bee8c05c32c081cb4142c51ffecf8ec950b443ae7b08e12be9cb4f8cf057d762`，115 文件）在解包根 `check-plugin` 报 12 ERROR；修复后解包根为 `OK plugin manifests=3 skills=14 route_cases=10`。
- **不可运行的公开入口**：从 `bin` 移除依赖 `tests/`、`fixtures/` 与 CI 工作流的 `deepstack-verify`；`scripts/verify.mjs` 在非源码树中显式返回 `status:"SOURCE_REPOSITORY_ONLY"`（退出码 2）并指向制品门禁；`package.json` 的 `scripts` 仅保留在源码树与安装包内都可运行的 `check-plugin` / `release-artifact` / `bench`（开发期全量 `verify` 与测试直接运行 `node scripts/verify.mjs` / `node --test tests/*.test.mjs`）。
- **Issue #35 网关库层纵深约束**：`createOpsPiWebGateway` 库层直接拒绝非 `isolated-experimental-lab` 环境与非回环监听 host（仅允许 `127.0.0.1` / `::1`，不接受依赖系统 hosts 解析的 `localhost`），IPv6 回环的 `baseUrl` 正确格式化为 `http://[::1]:port`，并新增反例测试；正式入口 `serve-gateway` 配置层约束保持不变。
- **制品内文档链接与兼容计数**：`README.md`、`README.en.md`、`CHANGELOG.md` 中未随包分发的文档/测试/`AGENTS.md` 链接改为绝对 GitHub URL，`validateSkillReferences` 同步检查 README/CHANGELOG；`docs/COMPATIBILITY.md` 的 OPS 跨版本矩阵最终计数更新为 406 过 / 0 败 / 9 跳过。

### Changed

- **版本与清单升至 `0.3.14`**：`package.json`、`plugin.json`、`.claude-plugin/*`、`.zcode-plugin/*`、Pi 扩展清单、MiniMax Code 适配器清单与源码兜底版本同步。
- **诚实证据边界**：本版未进行新的真实宿主观测，`evals/hosts.json` 中 `pi-web` 与 `minimax-code` 的 0.3.13 观测转为 `historical`，全部宿主 `evidenceBoundary.currentPluginVersion=0.3.14`、`verifiedAtCurrentVersion=false`、`status=HISTORICAL_ONLY`；README 与宿主测试同步。
- **文档口径**：`docs/VERIFICATION.md` 明确区分源码开发门禁（`scripts/verify.mjs`）与公开分发制品门禁（`scripts/release-artifact.mjs`）；`docs/AGENT-BRIDGE-CONFIG.md`、`docs/PI-EXTENSION.md`、`README.md`、`README.en.md` 同步 0.3.14 与分发状态。

### 资格边界

- 四级资格边界不变：v0.3.14 已正式发布（GitHub Tag/Release `v0.3.14`）；OPS 生产消费与正式 Managed 生产运行仍为 `NOT_QUALIFIED` 且默认关闭；UI 不绕过 `deepstack.config.json`、Writer Lease 或 OPS 权威。

## [0.3.13] — 2026-12-16

### Added

- **G1-B Pi-Web 独立 NPM 插件与 `/deepstack` 右侧工作台**：完善根包 `pi-package` 清单与 `files` 闭包（`npm pack` 99 文件自包含），在 `extensions/deepstack-pi/` 新增 `/deepstack` 命令（通过 ADR 0008 `pi-web/v1/claim-ui` `placement: "panel"` 打开右侧独立工作台，兼容 Pi CLI TUI 回退）与只读 `deepstack_status` 工具（`pi-web/v1/tool-card`），提供 `web/workbench.js`（概览、任务/租约、质量/验收、恢复诊断、性能/搜索、顾问/Hive、远程连接、设置；中英双语与主题变量跟随）。在隔离 `@agegr/pi-web@0.22.2` 中完成干净安装与 Playwright 无头 Chromium 端到端交互验证。
- **G1-C / G1-D / G1-E 契约与适配**：新增 `lib/advisor-contract.mjs`（只读、凭据脱敏、预算与递归限制，默认关闭 `proactive`）、`lib/agent-bridge.mjs`（跨宿主 MCP 最小工具集与乱序/过期事件对账）及 `adapters/minimax-code/`（复用单一 `skills/` 与只读控制台模型）。
- **G2 三态恢复诊断与 G3/G3-B 性能及搜索优化**：新增 `lib/recovery-diagnostics.mjs`（`stateReadable` / `executionReconciled` / `storageSettled` 分离与基于证据的 `next` 恢复建议，不自动删锁）、`lib/perf-metrics.mjs`（p50/p95/p99 分位数与有界采集，接入 `scripts/bench-chain.mjs`）及默认关闭的保守搜索改写 `lib/search-rewrite.mjs`（`grep`/`find` → `rg`/`fd`）。
- **R2-05 可靠性补验与搜索八项核验**：新增 `tests/v0313-r2-05-reliability-verification.test.mjs`（5/5）——真实持租执行者中断、真实写入中断、真实 Bridge 进程崩溃重启重放（回执去重）、零删锁的合法释放/handoff/redispatch/重新领取链、真实 v0.3.12 制品跨版本读写与外来 schema 明确拒绝；新增 `tests/v0313-r2-05-search-verification.test.mjs`（8/8）——非递归、stdin、输出格式、隐藏文件、符号链接、find 根目录、退出码、工具可用性。搜索耗时/输出量一次性实测记录于 `docs/evidence/v0.3.13/r2-05-search-verification.r2.json`；自动转换保持默认关闭。
- **R3-FINAL 技术顾问真实闭环**：`advisor_consult` 请求现在真实登记到 `.git/deepstack/bridge-requests.json`（`PENDING_ADVISOR`，绑定 `taskId`/`attempt`/`sessionId`/请求者）并返回真实 `bridgeRequestId`、追加 `advisor_requested` 事件；Advisor 回答严格绑定同一请求并追加 `advisor_answered` 事件；`events_poll` 返回 `pendingRequests`、`advisorRequests`（含已回答结果）与 `advisorBudget`。请求与回答均纳入写权限边界（需授权 `advisor_consult`），请求方必须为 Worker、回答方必须为 Advisor。
- **R3-FINAL 跨宿主网关配置入口**：`serve-gateway.mjs` 改为显式 `--config` 多客户端配置（Worker/Advisor/Reviewer 角色、token/tokenEnv、按角色最小权限校验的 grants），仅允许 `isolated-experimental-lab` 环境并固定监听 `127.0.0.1`，启动日志不回显令牌；新增中文配置指南 `docs/AGENT-BRIDGE-CONFIG.md`。
- **R3-FINAL 八页真实投影与双语界面**：MiniMax Code Mini App 八个页签分别调用 `project_query` / `claimable_tasks` / `task_status` / `events_poll` / `evidence_query` 展示真实任务、租约、恢复、性能指标、技术顾问请求与回答、远程会话及设置；Pi-Web 工作台展示候选树、独立评审记录（评审者/会话/绑定/证据引用）与证据等级，且实验隔离证据永不显示为正式生产接收。默认简体中文，保留 English 切换与语言偏好持久化（Pi-Web 写入 `.git/deepstack/workbench-prefs.json`，Mini App 写入浏览器本地存储）。

### Fixed

- **R2-01D §2D 双派发缺陷**：`task_submit` 曾在信封重放（`envRes.replayed`）时无条件重派发 pi-web，可能让主机在未确认状态下重复执行；现按信封重放门控——重放且任务快照存在时返回既有状态（`deduplicated:true`），快照丢失时 fail-closed 409 `task-already-dispatched-unconfirmed` 并给出对账提示（`1ce3479`；反例 `3988855`/`df894c6`）。
- **R2-01B/C 证据与会话绑定**：reviewer 证据绑定候选 sha+tree（`ef61ae6`）；workbench 任务绑定真实 bridge 会话并强制 review 证据合同（`6c056e1`）。
- **R2-05 搜索改写保守修正**：`lib/search-rewrite.mjs` —— `grep -h` 映射 `rg --no-filename`（rg 的 `-h` 是 --help）；无路径参数（stdin）与无 `-r`（非递归）的 grep 一律 DECLINE；find 改写收窄至字面 `-name` + `-type f`（glob/`*` 形态按 shell 元字符拒绝）；rg 补 `-H` 保持 `grep -r` 文件名输出语义（两工具实测验证）。`extensions/deepstack-pi` 接入 rg/fd 可用性探测，无工具宿主 fail-closed。
- **R2-05 恢复诊断误报修复**：`lib/recovery-diagnostics.mjs` 的 `diagnoseRecoveryState` 曾以不存在的 `ok` 字段判读 `showEnvelope` 结果，健康信封被误报 `stateReadable=false` + `envelope-unreadable`；改为以 `status === 'PASS'` 判读可读性。
- **R3-FINAL 顾问结构化输出与 UTF-8 字节边界**：`lib/advisor-contract.mjs` 对输入按 UTF-8 字节精确截断（不切分多字节字符，硬保证序列化 ≤ `maxContextBytes`），并严格校验响应类型/长度（`recommendation` ≤4096 字节、列表项 ≤1000 字节且最多 20 项、整体 ≤16 KiB，拒绝非字符串项与未声明字段）；`advisor-runner.mjs` 不再把任意非空 stdout 当作顾问结果（`advisor-response-not-structured`），并拒绝不支持的运行器。
- **R3-FINAL 工作台 attempt≥10 事件排序**：`extensions/deepstack-pi/lib/workbench-state.js` 将事件文件按数值 attempt 与规范类别顺序折叠，修复字典序下 `10.*` 排在 `2.*` 之前导致的错误状态；同时投影候选树与评审记录。
- **R3-FINAL MINIAPP_BUSY 宿主取证与运行时资源释放**：MiniApp 代理请求增加可中止超时（默认 10s，超时 504 `bridge-timeout`），`dispose()` 统一中止在途上游请求并在 1.5s 内强制关闭连接，保证宿主 2s 释放预算；宿主日志显示 `MINIAPP_BUSY` 来自 `LocalRuntimeUtility` 的 `openForAgent` 返回 `code:'busy'`（发生在宿主重载插件连接期间），未对生产宿主服务做任何重启或配置修改。

### Changed

- **G0 发布后真值收口（Issue #33）**：对齐 `docs/reviews/2026-12-11-v0312-release-qualification.md`、`docs/V0.3.12-D4-D5-ACCEPTANCE-CONTRACT.md`、`AGENTS.md`（补全 `scripts/` 与 `caller-declared` / `authority-authorized` 语义）并归档 `docs/V0.3.13-CHARTER.md`；全部版本清单、`evals/hosts.json` 与 K01–K04 运行时闭包证据同步更新至 `0.3.13`。
- **R2-01E 构建清单闭包扩展**：将已发布产品面 `adapters/`（MCP bridge / advisor runner / SDK client / MiniApp console）并入构建 manifest 闭包（70→82 制品，manifest `6dc27c6…`），K01–K04 闭包证据重绑至候选 `a6419b1`（`a6419b1`/`b7af91d`）。manifest 仍为运行时闭包，非 NPM 整包。
- **R3-FINAL 全面中文化**：用户展示层默认简体中文并保留 English 切换——Pi-Web 工作台、MiniMax Code Mini App、插件配置/设置页、MCP 工具说明、主要 CLI 用法帮助、README 与 `docs/AGENT-BRIDGE-CONFIG.md` 均已中文化；API/MCP 工具名、JSON 字段、枚举值、路径、配置键与协议原文保持不变。
- **R3-FINAL NPM 与 GitHub 正式发布**：正式包 `@ly-aios/deepstack@0.3.13`（115 文件，`ly-aios-deepstack-0.3.13.tgz` SHA256 `bee8c05c32c081cb4142c51ffecf8ec950b443ae7b08e12be9cb4f8cf057d762`）已完成 GitHub Release `v0.3.13` 与 npm 公开组织 `ly-aios` 分发；R3-FINAL-HOTFIX 修复了 `lib/advisor-request-registry.mjs` 排他锁、持久化预算账本与 `requestId` 幂等边界。

### 资格边界

- 四级资格边界不变：OPS 生产消费与正式 Managed 生产运行仍为 `NOT_QUALIFIED` 且默认关闭；UI 不得绕过 `deepstack.config.json`、Writer Lease 或 OPS 权威。

## [0.3.12] — 2026-12-12

### Added

- **D4/D5 真实 Agent 联合验收矩阵（12 组）**：T1/T2/T3 × 原生 Managed / 传统完整治理 × 本地模型 / 强编码模型。执行模型分别为 `Qwen4-35B-A3B-abliterated-UD-Q8_K_XL`（Mac oMLX/Splash 本地端点，经受控 SSH 隧道接入隔离实验网络）与强编码模型；每组绑定候选 SHA/tree、exact-SHA 任务 CI、独立 Reviewer 会话与外部正式接收。12/12 组 `formalAcceptance=true`，指标记录由 AIOS-OPS 控制侧从真实 transcript 采集并经官方 `validateRunSet` 校验通过（含 token/tool/git 去重、T3 恢复字段与 provenance）。
- **T3 协议顺序实测证据**：撤销 epoch 推升 → 终止执行域 → 写 FD 清零（`openWriteFdCountAfterStop=0`，来自 lease gate 的 `fdSweepCount`）→ 持有租约 #1 记录 handoff → 合法释放租约 #1 → resume signing → redispatch attempt 2 → 全新租约 claim。Managed 路径验证旧 grant 重放被拒；两路径均验证旧执行者写权限回收、attempt 1 transcript 在宿主销毁前留存与 fresh lease 获取。
- **四级发布资格门禁**：软件发布 / OPS 固定版本实验消费 / OPS 固定版本生产消费 / 正式 Managed 生产运行分开裁决；生产 trust root、正式账本与真实生产部署不再作为通用软件发布的硬性前置，但 D4/D5 的模型覆盖、指标、外部接收、T3 恢复、CI 与独立复审门槛不降低。见 `docs/reviews/2026-12-11-v0312-release-qualification.md`。
- **隔离实验授权语义**：`authorityKind` 是策略类别而非生产环境证明；`lab-authority` 等实验类别仍禁止进入 formal，隔离实验使用独立 `authorityId`/密钥/trust root 并在接收包标记 `notProductionAcceptance`；生产信任根只登记生产身份，lab grant 因签名与 `authorityId` 绑定不可被生产误信任或重放。

### Fixed

- **Windows `goal-state` 并发测试抖动**：测试不再依赖 900ms/1500ms 定时 hold 与固定竞争胜者，改为文件屏障驱动；断言保持“恰好一个写者成功、其余 `revision-conflict`、revision 单调、无丢失更新”。运行时协议未改动，20 次重复与本机全量测试、四平台 CI 均通过。
- **D3/D4-D5 合同口径**：澄清 `formalAcceptance` 的隔离 lab 语义与生产接收边界，撤回把生产 trust/账本误并入软件发布门禁的过度绑定；R5 六组实验与后续 T1 复核运行分开记录，不混用候选树。

### Changed

- 六份版本清单、Claude/ZCode Marketplace、`evals/hosts.json` 与 CHANGELOG 同步到 `0.3.12`；`pi-web` 以 0.3.12 签名构建的 D4/D5 隔离实验观察维持 `PARTIAL_CURRENT`；`pi-agent` 的 0.3.12 五字段探针未稳定复现契约，保持 `HISTORICAL_ONLY`；其余宿主同样降级为 `HISTORICAL_ONLY`，不继承 `0.3.11` 的当前资格。
- 构建 manifest 重算；K01–K04 反例证据、`verify`、389 项测试、`check-plugin`、`offline-bench` 与四平台 exact-SHA CI 在最终候选上复跑。

### 升级与回滚限制

- 协议 schema 无变更，`.deepstack/` 状态无需迁移；但 `0.3.12` 的 Managed 证据链要求宿主、租约、grant 与 revocation 水位按本版本流程操作。升级/回滚前停止旧执行者，核对活动信封与租约，禁止新旧版本并发写同一仓库。
- 隔离实验授权与生产信任根不可互换；`notProductionAcceptance=true` 的接收包不得写入生产账本。正式 Managed 生产运行资格仍为 `NOT_QUALIFIED`，默认关闭。

## [0.3.11] — 2026-12-04

### Added

- **治理链批量执行器**（`scripts/governance-batch.mjs` + `lib/governance-batch.mjs`）：一次进程执行 8 步交付链（租约→建信封→领取→完成回执→记录验证→记录审查→校验→释放），宿主往返 **8→1**（基准对照含 2 次 `show` 为 10→1）。CLI 与计划共用 `lib/flag-schema.mjs` 同一张 flag 表，不存在第二套词汇；写者令牌只经环境或 `lease-acquire` 步骤产生并仅存内存，计划携带 `writerToken`/`leaseId` 一律拒绝；失败链在收尾释放自己取得的租约；strict/relaxed 耐久模式逐次还原且如实随结果报告。实测（2026-12-04 单台开发机：macOS arm64、本地 SSD、热缓存；样本为 `--n 5` 基准会话）：CLI 链 1003 ms / 10 进程 → 批量 strict 72.1 ms（13.9×）/ relaxed 48.6 ms（20.6×）；保留全部保证的单链下界 ≈50–75 ms（fsync + 对象核验 + 仓库解析）是**该测量环境下**的实测推导值，不是普适物理极限，文档同时给出"要到 100× 必须放弃哪些保证"的边界。执行器是已有治理操作的组合，不是事务型工作流引擎、不是自动审查器、更不是交付权威。见 [docs/CHAIN-RUNNER.md](https://github.com/LY-AIOS/deepstack/blob/main/docs/CHAIN-RUNNER.md) 与可复现基准 `scripts/bench-chain.mjs`。
- **批量执行器报告保真与一链一任务**：verify/record-review 步骤条目携带与 CLI 相同的证据投影（`evidenceState`/`evidenceBinding`/`evidenceConsumption`/`identityTrust`/`acceptance`/`binding`/`integration`/`candidateTreeSha`），裸 PASS 不再隐藏交付资格限定；无顶层 `taskId` 的计划由 create 或首个任务步骤确定链任务，后续步骤换任务一律 `task-id-mismatch` 拒绝（修复"报告声称 t-a、证据落点 t-b"的切换漏洞）；收尾释放租约结果未决（成员删除失败）时整体裁决改报 `UNKNOWN`/`lease-release-failed`——仓库可能仍被锁死，绝不读作完整成功。全部带反例测试。
- `docs/VERIFICATION.md` 新增**裁决词表**：治理链裁决（PASS/FAIL/UNKNOWN，退出码 0/1/3）、质量门状态（`NOT_CONFIGURED`/`SKIPPED` 不是通过）、`NOT_RUN` 计划项、宿主证据状态（仅 `VERIFIED_CURRENT`/`PARTIAL_CURRENT` 代表当前版本）、PreToolUse fail-closed BLOCK 与 pre-push opt-in 提示后放行、5 字段路由枚举——各域词表经源码核查无漂移后钉死。

### Fixed

- **Git 环境投毒面闭合**：`cleanGitEnv` 从 8 个 `GIT_*` 扩展到全部可执行注入向量（`GIT_CONFIG_COUNT`+`GIT_CONFIG_KEY_/VALUE_*`、`GIT_SSH/GIT_SSH_COMMAND`、`GIT_ASKPASS`/`SSH_ASKPASS`、`GIT_PROXY_COMMAND`、`GIT_EXTERNAL_DIFF`、各类 `GIT_*EDITOR`/`GIT_PAGER`、`GIT_TRACE*` 等）——此前 `GIT_CONFIG_COUNT`+`core.sshCommand` 可让 git 执行任意 shell（实测 PoC 成功，违反零隐蔽 shell 不变量）。`lib/staged-check.mjs` 不再把 `GIT_INDEX_FILE` 注回子进程：越出 git 目录的 index 一律拒绝（`index-outside-git-dir`），pre-commit 门禁校验的字节与提交的字节一致。
- **恢复命令存活谓词**：`break` / `recover-op-lock` / 租约成员恢复增加机器可判存活谓词——活持有者一律拒绝（`recover-owner-live` / `writer-op-live`），只清死持有者与死进程残留；租约成员改为 tmp+fsync+link 原子发布（不再有半写状态）；busy 判决如实携带 `leaseRevoked` 并清理残留目录。
- **剩余 fail-open 关闭**：`ci-evidence` 对乱序 run 列表补 requiredJobs 校验（缺排序元数据不再跳过）；`hosts.json` 出现 unknown 能力却被当前版本 PASS 观察覆盖的自相矛盾数据直接拒绝；SKILL 散文路由表与 `ALLOWED_ROUTES` 双向 CI 绑定；`isIsoDate` 真校验并拒绝日期翻滚；`review-evidence` 用 `core.quotePath=false` 读 diff；`skill-gate` 按 decision 决定退出码。
- **证据阶梯分层与 relay 全核验（R01/R02）**：verify 分离结构层、git 对象层与证据消费层；`verify-git-objects` 核验回执与**全部 relay** 在同一对象库中的存在与树一致（此前只核验视图头部对象）。
- **唯一共享 live-evidence 裁决器（R03）**：门禁与 CI 镜像共用同一 adjudicator，观察词表封闭（`host-manual`/`host-live`/`fixture-sim`/`host-acceptance-evidence`/`import-self-reported`），模拟观察与缺失 kind 永远打不开并行门。
- **身份治理的 `.tx.lock` 恢复（R04）**：transfer 锁恢复带身份约束，闭合双持有者竞态；identityless 恢复分支如实描述剩余竞态窗口而非声称不可能。

### Changed

- **运行时助手与 git 执行点单点化**：`lib/runtime.mjs` 收拢 `fsyncDir`/`isPidAlive`/`sleepSyncMs`/`statusExitCode`/`readJsonFrom`；`spawnGit` 成为唯一 git 启动点（`cleanGitEnv` + 固定 `shell:false` + 超时），迁移分散的 spawnSync 样板；退出码映射（0/1/3）与 JSON 访问器各留一份实现。
- **CLI 样板收敛（A 方案收尾）**：只收敛真实重复（退出码 ×8、`readJson` ×5、git spawn ×4，净 +46/−34）；行为、入口、参数、退出码与输出契约不变。刻意保留的差异不强行合并（错误累积型读取、Buffer 型 `git show`、各 CLI 专属 usage）。
- **性能（P1–P3）**：每次治理操作只做一次 `git-common-dir` 解析（verify 门禁 −74.5%）；model-policy 案例进程内评估；`docs/CHAIN-RUNNER.md` 与基准脚本给出统一实测口径（8=链步、10=含 revision 读取的基准对照，不再混排）。
- CI：Windows job 加 60 分钟超时并把最重测试套件拆分；POSIX 冗余测试步骤并入 verify；静态 tripwire 扩展覆盖 `cleanGitEnv` 与状态词表单源。

### 升级、混用与回滚限制

- **协议零 schema 变更 ≠ 完全互通**：写者租约（schema 3）与任务信封事件的磁盘格式在 0.3.10↔0.3.11 之间不变，`.deepstack/` 状态无需迁移；但 0.3.11 的执行强制较 v0.3.10 增强（见下），升级与回滚都必须按流程操作，不能只切换插件版本了事。
- **升级前**：停止所有旧版本执行者与宿主进程；核对活动任务信封与租约状态（`writer-lease`/`task-envelope` 的查询命令）；确认没有活动写者后，在同一仓库上统一切换到 0.3.11。禁止新旧版本并发写入同一仓库。
- **回滚前**：验证现存事件、执行包与锁状态与目标版本兼容，再统一切换回去；禁止交叉恢复另一版本写出的锁。
- **写者令牌：获取方式不变，执行要求较 v0.3.10 增强**：`DEEPSTACK_WRITER_TOKEN` 只经环境变量传入 `verify`/`release`，或由 `lease-acquire` 产生；批量执行器同样只接受这两种方式（计划内携带令牌被拒）。令牌在磁盘上只有 SHA-256 摘要。与正式 v0.3.10 相比，0.3.11 对持令牌操作的强制更严格：恢复/清理遇活持有者一律拒绝（`writer-op-live`，活性不可判定时按存活处理），租约成员原子发布，租约与执行包绑定后跨包/未声明/过期/角色不匹配 fail-closed。
- **锁恢复必须用当前安装版本的流程**：pre-0.3.8 二进制对 schema-3 租约读 `CORRUPT` 且其 break 是一步删除；0.3.11 要求存活谓词（活持有者拒绝）。不能笼统认为"所有 ≥0.3.8 的恢复命令都安全"——每个版本只应运行它自己版本的 `break`/`recover-op-lock`，且禁止交叉恢复另一版本写出的锁。
- **批量执行器是新增入口**：旧宿主继续使用单步 CLI，所有既有命令的行为与退出码不变；批量报告新增证据投影字段是纯增量，旧消费者按原字段读取不受影响。

## [0.3.10] — 2026-12-02

### Added

- 逐项当前证据门（DS-0310-B）：`skill-gate` 并行准入不再只看宿主整体 `evidenceBoundary` 印章——每个必需能力必须由 `scope=current`、`outcome=PASS`、`pluginVersion` 等于 `evidenceBoundary.currentPluginVersion` 且 `capabilities` 点名该能力的观察记录背书；历史/失败/版本漂移/未点名的确认一律 DECLINE（新增 reason `capabilities-not-current` 与逐 gate `stale` 字段）。`check-plugin` 镜像同一逐项规则为 CI 不变量，并封闭观察 `outcome` 词表为 `PASS|PARTIAL|BLOCKED`。v0.3.9 基线上以 B01/B02/B03/B05/B06/B07 反例复现，修复后 10 例全过；独立反方审查复现的"缺失锚点通配"退化（P2-1）同步修复并加反例。
- 真实宿主验收证据（DS-0310-E/F）：Pi Web `0.15.0`（pi 引擎 `1.5.0`）首次获得候选版本实机观察 `piweb-ds0310-accept-20261202`（技能加载、模型策略脚本预检、只读承诺、外部 CLI、独立会话读回，三独立会话接力至 REVIEWED），`evidenceBoundary` 升为 `PARTIAL_CURRENT`；`piagent-ds0310-relay-20261202` 记录纯 bash 外部协调者经 `pi -p --session-id` 自动拉起三个 headless 会话完成全链接力（F-RELAY-PASS）。单入口能力因 `~/.pi` 全局技能副本陈旧暂未声明。

### Changed

- 文档表述：`evidenceBoundary` 的"证据币种"改为"证据时效性"（README 中英与 docs），并同步逐项证据规则；README 测试命令复核为 `node --test tests/*.test.mjs`（无多余反斜杠，NOT_A_BUG）。

### Verified

- Task Envelope C01–C07 与 Writer v0.3.7↔v0.3.10 互操作经反例审计确认按契约成立（挂起不轮询且每 attempt 单槽、等待不消耗返工预算、授权过期只门控入场、terminal 竞态折叠容忍、旧客户端对 schema-3 读 CORRUPT 且 break 一步删除为文档化协作式危害），新增针对性边界测试，无产品状态机改动。
- T1 小样本成本对照（pi CLI、本地量化模型、n=3–6、含缓存 token 记录）：v0.3.8 p50 112s / v0.3.9 p50 44s / 候选 p50 38–66s（合规运行口径），原生 p50 14s；候选与 v0.3.9 的提示词字节面完全一致（本轮修复不触碰 SKILL 预算），残余治理成本的主导项是小模型的路由回合与探索而非确定性门禁；`路由器状态` 契约合规率在该本地模型上约 50–67%，30% 耗时目标仍未达成，如实记录。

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
