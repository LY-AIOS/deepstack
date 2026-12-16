# v0.3.15 R4 — 隔离 OPS 互操作、真实宿主/模型资格与效率

- 代码/测试/A-B 候选提交：`26e574ba233aeb330b1d0afaf1160a9218c669d8`（tree `272428bf7ee1bfacc1b0bf37e7bd0c2904a70607`）
- 实验室绑定的干净候选：`e5b565522f3a5b75331903ee079c0d2eecf54223`（tree `6da8812aa798a5b4f4487093505ad3ab2d272a5e`；仅在上一个提交上重绑 K01-K04 闭包证据）
- 证据文件：`docs/evidence/v0.3.15/r4-lab.json`、`r4-ab-preregistration.json`、`r4-ab-results.json`、`r4-host-matrix.json`
- 权限边界：仅隔离实验适配器 `adapters/ops-lab` 与回环/隔离实验环境；未修改或切换生产 AIOS-OPS、未发布 npm/Release、未强推。

## AC-06 / AC-07 / AC-08（真实 Mac ↔ Linux 隔离实验室）

命令：`node docs/evidence/v0.3.15/run-r4-lab.mjs --out docs/evidence/v0.3.15/r4-lab.json`

结果：**PASS 35/35**，四场景均 COMPLETED（candidateSha `e5b5655...`、tree `6da8812...`、`workingTreeClean: true`、`productionChanged: false`）。

- 拓扑：Mac Controller SDK → ssh -L 回环隧道 → vm80 隔离 OPS 权威（127.0.0.1）→ Pi-Web 0.22.2（Linux ubuntu2604 / 7.0.0-31-generic / Node v24.21.0）→ ssh -R 回环隧道 → Mac 模型网关 `http://127.0.0.1:3425/v1`。
- 场景 A（配置的 Pi-Web provider/model 引用 `magpie/deepseek/deepseek-flash`，请求 ID `deepseek/deepseek-flash`）：propose 派发真实指令 → 活动会话 followUp 消息介入 → 控制器隧道断开期间任务继续完成（约 3.2s）→ 重连从旧游标读取 `worker_candidate_recorded` 事件、无重复事件、幂等 replay 不产生新事件；真实 commit/tests、证据绑定 candidate SHA/tree、租约释放；错误 token 401、Controller 不能自批。
- 场景 B（配置的 Pi-Web provider/model 引用 `magpie/auto/minimax-m4`，请求 ID `auto/minimax-m4`）：两个控制器并发 stop 竞争，恰一 effected、另一 rejected（attempt-not-active）；权威原始回执 `terminated=true`、`writerFenced=true`；停后 message 拒绝；租约 UNLOCKED、旧 writer token verify/completeTask 均拒绝；无活动 run（Pi-Web wrapper `running:true`，`isStreaming:false`、`isPromptRunning:false`）。
  - 注：`r4-lab.json` 中的 `modelIdentity` 是实验室脚本写入的配置 provider/model 引用，不是从模型响应读取的观测值；真实响应模型身份由 A/B 直接网关调用记录（`deepseek/deepseek-flash` → `deepseek/deepseek-flash`；`auto/minimax-m4` → `group/auto-minimax-m4`）。
- 场景 C（`auto/minimax-m4`）：takeover 审批 → effected attempt 2 新 session；旧 writer token 前置 PASS、后置 FAIL；旧 attempt message 返回 stale-attempt；attempt 2 真实完成 commit、verifyTask PASS、租约释放。
- 场景 D（`group/gm` 本地模型）：propose 真实修复提交、verify PASS；真实 `fetchOpsTaskView` 返回 AVAILABLE 1 项；真实 GitHub 只读视图（limit 5）返回 AVAILABLE 5 项。
- 安全：证据 JSON 无控制器/审批/token 明文（仅哈希前缀）；loopback-only、仅 `isolated-experimental-lab`；无生产改动。
- 剩余限制：隔离 OPS 是实验适配器，不是生产 AIOS-OPS；权威把 worker 租约 token 存放在 0600 的 `.git/deepstack/ops-lab-state.json` 以支持重启恢复/围栏（生产须由宿主自身持有租约）；每场景 n=1。
- 实验室模型身份：`r4-lab.json` 的 `modelIdentity` 为配置引用（见上），非响应观测；响应模型身份以 `r4-ab-results.json` 的直接网关响应为准。
- 工作台任务视图接线缺口（residual）：工作台读取 `.git/deepstack/task-views.json` 并按 GitHub/OPS 连接器开关投影；本仓提供只读有界的 `adapters/ops-lab/readonly-task-views.mjs`（`fetchGitHubIssueView`/`fetchOpsTaskView`/`collectReadonlyTaskViews`，实验室场景 D 已真实调用），但**没有**内置常驻生产者自动写入该缓存文件——应由受授权的宿主/控制面或运维脚本采集后原子写入（格式：`collectReadonlyTaskViews` 返回的 `{schema:1, generatedAt, limit, sources, items}`；条目仅 `source/id/title/status|state/attempt/labels|updatedAt`，上限 50）；扩展自身零网络、不抓取。该缺口不阻断只读视图适配器与工作台投影，但真实用户需外部生产者才能看到 Issues/OPS 条目。

## #35 残余测试覆盖（关闭建议）

1. **Mini App 八页运行时渲染**：新增 R4 测试启动真实 MiniApp server + stub bridge，在 Node `vm` 假 DOM 中执行服务端返回的客户端脚本并逐页点击，验证 8 个 renderer 分别渲染 stub 投影（overview/tasks/verification/recovery/performance/advisor/remote/settings）。
2. **live advisor runner 跨平台解析**：抽出 `parseAdvisorRunnerOutput`；用 Node 子进程 fixture 在任意平台验证结构化 JSON、`result` 包装、任意 stdout、非法 risks 四种输出契约；既有 POSIX live runner 测试保留。
3. **`DEEPSTACK_BRIDGE_CONFIG` 独立测试**：无 `--config` 仅凭环境变量启动真实 `serve-gateway.mjs` 并验证 401/200 与不打印 token；无效 env 配置 exit 2 fail-closed。
4. **库层回环约束**：v0.3.14 已有 `createOpsPiWebGateway` 拒绝非隔离环境/非回环 host 测试（本轮保留回归）。
- 运行：`node --test tests/v0313-r3-final.test.mjs` 全部通过（含新增 4 例）。

## #17 当前版本宿主并行准入矩阵（证据与关闭建议）

命令：`node docs/evidence/v0.3.15/run-r4-host-matrix.mjs` → `docs/evidence/v0.3.15/r4-host-matrix.json`。

结果：**ALL_HOSTS_SEQUENTIAL_DECLINE**（claude-code、codex-cli、pi-agent、dsh、pi-web、zcode、minimax-code 全部 `decision=DECLINE`、`parallelAllowed=false`、`scenarioReason=parallel-capability-unconfirmed`；所有 boundary 仍 `HISTORICAL_ONLY`/`verifiedAtCurrentVersion=false`，`parallel-agents`/`isolated-workspace` 保持 unknown）。这满足「缺失当前版本逐能力证据即顺序降级」的验收口径：没有宿主被虚构为可并行；未执行真实宿主并行逐能力矩阵实验的部分继续作为 residual，不宣称任何宿主并行资格。

## #13 DS-PAR 义务映射

- DS-PAR-1（身份/授权边界）：R4 权威分离 Controller/Approver token、身份匹配与授权工具校验；负例覆盖未授权/过期/已撤销/自批/身份不匹配。
- DS-PAR-2（工作区与集成权分离）：隔离仓库 + 单一 Writer 租约；无正式集成/正式验收授予。
- DS-PAR-3（跨工作区/接力证据与旧凭据拒绝）：R4 takeover attempt 2、旧 attempt message stale、旧 writer token verify/completeTask 拒绝、candidate SHA/tree 证据绑定与幂等回放；`tests/v0315-r4-lab.test.mjs` 9/9、实验室场景 C PASS。
- DS-PAR-4（宿主并行能力矩阵）：见 #17 矩阵证据（顺序降级）。
- DS-PAR-5（发布）：不在 R4 范围，需单独授权。

## AC-11 / 真实模型与 A/B 预注册评估

预注册：`docs/evidence/v0.3.15/r4-ab-preregistration.json`（运行前落盘）；结果：`docs/evidence/v0.3.15/r4-ab-results.json`；脚本：`docs/evidence/v0.3.15/run-r4-ab.mjs`。

- 模型身份（真实网关返回）：DeepSeek V4.1 Flash 1214 请求 `deepseek/deepseek-flash` → 响应 `deepseek/deepseek-flash`；MiniMax M4 请求 `auto/minimax-m4` → 响应 `group/auto-minimax-m4`。
- 设计：2 模型 × 2 任务 × 2 条件 × 3 fresh reps；每次独立无会话请求，temperature 0；确定性严格 JSON 评分器；A/B 上下文指标为实际 `usage.prompt_tokens` 聚合。
- **上下文压缩**：full-raw 12 次：11/12 通过（1 次非 JSON）、prompt_tokens 22941；compacted（真实 `extractFailureSummary`）12 次：12/12 通过、prompt_tokens 2907；**节省 87.33%**（阈值 ≥15%），质量非劣 → `ACCEPT_FOR_SCOPED_USE`（仅限本夹具范围；未修改默认行为）。
- **按需 Advisor**：off 12/12 通过、总 token 4383、21.4s；on-demand 12/12 通过、总 token 17367（advisor 9152 + main 8215）、76.3s；advisor 响应合法 10/12；质量无提升且成本显著增加 → `NO_DEMONSTRATED_BENEFIT_KEEP_OFF`（不默认启用，符合「无收益不默认」；失败/无收益优化不并入默认）。
- 局限：合成小夹具、n=3、单一主机/网关；不能外推一般性能，也不构成生产资格。

## 复核状态

- 独立 Reviewer（verifier task `bg_5afd98d3-a995-47ee-bbbd-e857fbdf71c0`）结论：**PASS_WITH_COMMENTS**（P0/P1 = 0）。独立实测：`tests/v0315-r4-lab.test.mjs` 9/9、`tests/v0313-r3-final.test.mjs` 30/30、`tests/security-audit.test.mjs` 6/6、`node scripts/verify.mjs` 31/31 exit 0；重算 A/B 聚合与 host 矩阵哈希一致；r4-lab 无明文 token。
- P2-1（实验室 modelIdentity 字面量/表述夸大）已按复核建议修正本节措辞；P2-2（task-views.json 无内置生产者）已登记为 residual 并记录格式/责任方。
- P3 未整改项（记录为 residual）：A/B 仅存解析结果不存模型原始输出、预注册先于运行仅由文件时间戳自证；审批对象 `approval-revoked/approval-expired` 路径已实现但无直接单测（控制器 token 撤销/过期与审批消耗竞争已有覆盖）；`run-r4-lab.mjs` 通过远端 env 命令串传递临时随机 token（未入库/未入证据）；实验室检查 20 使用 OR 条件（实际数据同时满足安全值）。
- 二次复评（verifier task `bg_8b29e979-c877-41dd-909d-2c5a7aace412`，HEAD `94856d3`）：**PASS_WITH_COMMENTS**（P0/P1=0；首轮 2 项 P2 已关闭；独立实测 verify 31/31、r4-lab 9/9、r3-final 30/30、security-audit 6/6、全量 572/572、K01 4/4）。发现新 P2：`run-r4-host-matrix.mjs` 误读 `result.scenario` 而非 `parallelScenario`，导致矩阵 JSON 的 `scenarioReason/matrix` 为空；已修正脚本并重生成 `r4-host-matrix.json`（字段与库函数输出一致：`parallel-capability-unconfirmed` 与两项 `UNCONFIRMED` 逐能力矩阵），不改变 `ALL_HOSTS_SEQUENTIAL_DECLINE` 结论。P3 记录一致；未重跑 vm80 实验室/真实网关（NOT_RUN，按复评指示）。
- 正式发布/生产切换仍需单独授权；生产 OPS 保持 NOT_QUALIFIED。
