# 任务信封、接管合同与有界执行（DS-01 ~ DS-04，v0.3.8）

任务信封是"派发—领取—执行—回执—交接"的**纯数据协议**：只存 id、git SHA、引用、时间戳与简短声明性文本（停止原因/下一步），不存任务内容、不存秘密（Writer token 走环境变量），不成为项目任务事实源。任务权威始终是项目已有的 CURRENT / Issue / Goal；信封只引用它（kind + ref + revision），因此不产生第二权威，也不引入双调度。

## 布局

```
<git-common-dir>/deepstack/envelopes/<taskId>/
  task.json                 不可变身份：{schema, taskId, createdAt, authority{kind,ref}, reworkCap, createPayloadDigest}
  <N>.dispatched.json       第 N 次派发（attempt 围栏起点；redispatch 可携带 failureRootCause）
  <N>.claimed.json          第 N 次领取（引用 Writer 租约 id，绝不存 token）
  <N>.terminal.json         第 N 次的唯一终态事件：回执（terminal=executed）或交接（terminal=handoff）
  <N>.verified.json         确定性验证记录（引用绑定候选树；验证者≠写者，无需租约）
  <N>.reviewed.json         独立审查记录（会话/模型身份 + 独立性 + 裁决；每 attempt 一个评审槽位）
  <N>.suspended.json        等待挂起（ci|approval|human；不轮询，租约保持持有）
  <N>.resumed.json          恢复领取态
  <N>.escalated.json        有界执行安全停止（此后不得再派发）
```

与 `writer.lock` 同域（git common-dir），因此在 linked worktree 之间天然共享。

**原子发布**：每个文件先完整写入临时文件并 fsync，再用 `link()` 发布——`link` 原子且独占，名字出现的瞬间内容必然完整，N 个并发进程恰有一个胜出，其余得到 EEXIST。因此**独占名下的非法内容绝不可能是本代码写入的**（只会是外来污染）：协议一律 fail-closed 返回 UNKNOWN，由人工清理，绝不自动删除——与 writer-lease 的 CORRUPT 处理哲学一致。attempt 内回执与交接共用同一个 `<N>.terminal.json` 名字，从结构上杜绝"回执与交接各写一名、双双通过、信封永久 double-terminal 卡死"的竞态。

## 生命周期

```mermaid
stateDiagram-v2
  [*] --> dispatched_1: create（link 发布 task.json + 1.dispatched）
  dispatched_1 --> claimed_1: claim（校验 attempt/revision/授权未过期/持有租约）
  claimed_1 --> suspended: suspend（等待 ci/approval/human，不轮询）
  suspended --> claimed_1: resume（同一租约）
  claimed_1 --> executed_1: complete（回执：候选树+证据+结果；须持有当前租约）
  claimed_1 --> handed_off_1: handoff（停止原因+对账声明；须持有当前租约）
  executed_1 --> verified_1: record-verified（确定性验证证据，绑定候选树）
  verified_1 --> reviewed_1: record-review（独立审查：双会话 id 不同才构成独立）
  executed_1 --> dispatched_2: redispatch（attempt+1，可带 failureRootCause）
  handed_off_1 --> dispatched_2: redispatch（接管者继续）
  dispatched_1 --> escalated: escalate（安全停止；此后 redispatch 拒绝）
```

同一信封内 attempt 单调递增；旧 attempt 的一切写入都被 `stale-attempt` 拒绝。derived 视图折叠全部有效事件；结构性违规（孤儿事件、attempt 断档、未终态就再派发、升级后再派发、创建摘要不符）使 `verify` FAIL；仅含外来污染文件笔记时 UNKNOWN（退出码 3，只人工清理）。

## 证据阶梯（DS-03）

`EXECUTED → VERIFIED → REVIEWED` 由 terminal=executed 回执、verified 事件、reviewed 事件逐级构成；**ACCEPTED 是项目权威里的人工决定，DeepStack 永不存储**（与 goal `complete = EXECUTED only` 一致）。

- 验证（verifier 角色，不同于写者，无需租约）：引用必须绑定候选树，否则 `evidence-tree-mismatch`；无证据 `evidence-required`。
- 审查（每 attempt 一个评审槽位）：记录 reviewer/executor 的 `{sessionId, model, hostId}`——**仅在宿主提供可信信息时记录，否则留 null**。独立性判定：`separate-session` 要求**双方会话 id 在场且不同**；仅模型名不同不构成独立（`independence-unsupported`）。`same-session` 与 `unknown` 被诚实记录，但 **REVIEWED 永不可达**，视图停在 VERIFIED。
- **身份是"声明"而非"已验证凭据"**：本协议没有宿主会话证明通道，会话 id 由调用方提供。视图因此显式给出 `review.identityTrust: 'caller-declared'` 与 `identityNote`——下游**不得**把 `independence: separate-session` 读成已核验的独立性凭据；仅模型名不同更不构成独立。

### 验收门（Reviewer 缺失即禁止 ACCEPTED）

`ACCEPTED` 是项目权威里的人工决定，DeepStack 永不存储；但协议必须让"必要 Reviewer 缺失"可被机器判定。派生字段 `acceptance` 即为此：

| 字段 | 含义 |
|---|---|
| `requiresIndependentReview` | 恒为 `true`：本协议的验收前提是独立审查 |
| `reviewRecorded` | `true` 仅当 `evidenceState === 'REVIEWED'`（有独立审查记录） |
| `identityTrust` | 恒为 `'caller-declared'`（有审查时）或 `null`——**信任级别与标志同行** |
| `evidenceState` | `EXECUTED` / `VERIFIED` / `REVIEWED` |
| `basis` | 人类可读依据（缺 Reviewer / 已记录但身份仅声明 / 尚无回执） |

**刻意没有裸布尔**：只读 `reviewRecorded` 的消费方会把"调用方声明的会话对"误读为"已核验的独立性"，因此信任级别必须与标志一起读。消费方在项目权威记录 ACCEPTED 前检查 `acceptance.reviewRecorded`：`VERIFIED`（有确定性验证但无独立审查）时为 `false`，即**必要 Reviewer 缺失，必须拒绝验收**；若消费方要求"已证明的独立性"，则还需 `identityTrust` 达到 attested（本协议尚无该来源，故永不可达）。`verify` 输出同样携带 `evidenceState`/`identityTrust`/`acceptance`。
- 裁决 `rework-required` 同样不推进状态；它是有界执行的信号之一。
- `verify` 对 verified/reviewed 引用做树绑定复核：同一 attempt 内证据树与候选树不符（伪造或错绑）判 `stale-verification` / `stale-review`。跨 attempt 时不存在"沿用旧证据"——新 attempt 必须提交自己的回执与证据，旧 attempt 的证据不会被折叠进新视图。

## 有界执行（DS-04）

- **返工上限**：create 时以 `--rework-cap`（1–10，默认 2）固化进 task.json 并纳入创建摘要；redispatch 重放不能悄悄放宽。
- **同根因熔断**：redispatch 携带 `--failure-root-cause`；根因按 canonical 键比较（大小写/空白/标点变体视为同一根因；键为 Unicode 感知，中文根因不会全部塌缩到同一个桶），不声明根因的重派本身也是一类根因（空键）。
- **无进展熔断**：进展只看候选树是否变化（明确不数 commit/模型调用/token）；相邻 executed 回执候选树相同的连击达到上限 → `no-progress-cap-reached`。**中途的接管（handoff）不是进展事件，也不会清零连击**——否则一次交接就能让死循环永远不被发现。
- **全局返工预算**：除了按根因分桶，还有一个与标签无关的总预算——交替使用两个根因名（或给根因编号）不能把预算翻倍。三道闸按信息量排序：**同根因 → 无进展 → 全局预算**。
- **安全停止**：`escalate` 可从任何活状态（含 suspended/reviewed/未领取）触发；升级后 redispatch 拒绝（`task-escalated`），结构上再派发会被 verify 判 `redispatch-after-escalation`。若工作必须继续，由人工以新 taskId 重建——不存在静默解锁。
- **返工路径**：独立审查给出 `rework-required` 裁决时，下一次 redispatch 被允许（否则该裁决是死路）；未要求返工的 `verified`/`reviewed` 信封仍然拒绝再派发。
- **挂起语义**：`suspend`（ci/approval/human + waitRef）后状态 suspended，不轮询；租约不自动续期；`resume` 恢复领取态。等待期 complete 被 `illegal-transition` 拒绝。每个 attempt 只有一个挂起槽（`<N>.suspended`）：不同载荷的再次挂起被 `suspend-conflict` 拒绝，同载荷是幂等重放（resume 后视图仍 claimed，不会“再挂起”）；多次业务等待若要继续，须以 handoff→redispatch 走新 attempt（计入全局返工预算）。resume 只恢复协议状态，等待条件本身（CI 真绿、审批完成）由调用方经 waitRef 在外部核实——协议不轮询。授权过期只门控入场（claim/redispatch 的 `authorization-expired`）；attempt 中途过期不搁置回执（执行凭据是活动租约），但过期授权会被 redispatch 继承并在下一次 claim 处强制重新授权。terminal 之后到达的 suspend 被拒；竞态丢失而多出的 suspended 事件被折叠容忍（terminal 恒胜出，verify 不 FAIL）。

## 租约绑定

`claim`、`complete`、`handoff`、`suspend`、`resume` 五个执行者命令都必须以 `DEEPSTACK_WRITER_TOKEN` 证明**当前仍持有**活动租约（CLI 先 `verifyWriter`，lib 再绑定 `leaseId === claimed 事件记录的租约 id`）。被撤销的 Writer 无法为其丢失的 attempt 补交回执或交接单；租约 id 单次使用（`lease-reused`），接管者必须以新获取的租约领取。旧锁未释放时接管者的 `acquire` 必然 BLOCKED——互斥由租约层结构性保证。`record-verified`/`record-review` 是验证者/审查者角色命令，刻意不要求写租约。

**token 不落盘**：token 只在 `acquire` 结果里交付一次，锁文件只存其 SHA-256 摘要（schema 3）。worktree 共享 git-common-dir，任何同 UID 会话都能读盘，但摘要不可还原，读盘拿不到可用凭据；丢失 token 即失去租约，唯一恢复路径是人工 `break --force --reason --expect-id`。v0.3.7 的明文租约成员（schema 2）按外来污染 fail-closed：不作为凭据、不可验证，经 `break --expect-id unknown` 人工恢复后重新领取。目录中污染物与有效租约共存时，`break --expect-id unknown` 只清除污染物（返回 FAIL 并带出有效租约 id），须再以 `break --expect-id <id>` 完成两步恢复。**不要让 pre-0.3.8 二进制对本目录执行 break**：旧版把健康 schema 3 租约误读为 CORRUPT 且其 break 一步即删（`status` 的 CORRUPT `hint` 字段会提示此风险）。

**持有者崩溃后的恢复链**（无自动接管，全部有人工门）：持有者死亡（token 丢失）后旁观者仍 BLOCKED；人工**先确认原执行者确已停止**（不能只凭 PID 消失判断，存活检测仅描述创建锁的短命 CLI）→ `break --expect-id <id>` → 新 Writer acquire → 但 attempt 仍属于崩溃的执行者：claim 被拒（`already-claimed`）、complete 被拒（`writer-lease-not-current`）、redispatch 被拒（`previous-attempt-active`）→ 唯一出口是人工 `escalate`（此后 `task-escalated`），工作必须继续时以新 taskId 重建。

## 命令与失败语义

```bash
node scripts/task-envelope.mjs <command> <repo> --task-id <id> [flags]
# claim/complete/handoff/suspend/resume 使用 DEEPSTACK_WRITER_TOKEN 环境变量证明租约持有（同 writer-lease）
# 退出码：0=PASS，1=FAIL，3=UNKNOWN，2=用法错误
```

| reason | 触发 | 简报验收项 |
|---|---|---|
| `duplicate-dispatch` | 同 taskId 不同载荷再次 create | 重复派发 |
| （replayed:true） | 同载荷重放各命令。**顺序要求**：回执/交接的重放必须在**释放租约之前**——租约释放后重放会被拒（`writer-lease-not-held`），这是撤销语义而非缺陷 | 幂等重放、重复领取不产生重复副作用 |
| `stale-attempt` | 旧 attempt 的 claim/complete/handoff | 旧回执被拒绝；旧 Writer 不破坏接管者 |
| `revision-conflict` | expectedRevision 与派发基线不符 | CAS 冲突 |
| `authorization-expired` | claim 时授权已过期 | 过期授权 |
| `illegal-transition` | 未 claim 就 complete、suspended 期 complete 等 | 非法状态 |
| `already-claimed` | 同 attempt 被其他 owner/lease 领取 | 重复领取不产生重复副作用 |
| `writer-lease-not-current` / `writer-lease-not-held` | 出示的租约 id ≠ 领取记录 / CLI 层无活动租约 | 被撤销 Writer 不能补交 |
| `evidence-required` / `evidence-tree-mismatch` | 无证据 / 引用树 ≠ 候选树 | 无证据完成被拒绝；候选变化后旧证据必须重新核验 |
| `terminal-conflict` | 回执与交接竞争同一终态名，败者按载荷判定为冲突或同载荷重放 | 终态互斥（结构性保证） |
| `receipt-required` / `verification-required` | 未回执就验证 / 未验证就评审 | 证据阶梯顺序 |
| `independence-unsupported` | separate-session 缺少双方不同会话 id | 同会话自审不冒充独立；身份不可验证→UNKNOWN |
| `reconciliation-incomplete` | handoff 声明工作区不洁但无外部副作用引用 | 接管前对账 |
| `previous-attempt-active` / `task-escalated` | 上一次 attempt 未终态 / 任务已升级停止 | 停止/对账后接管者才能继续；上限后安全停止 |
| `lease-reused` | 跨 attempt 复用同一租约 id | 旧 Writer 租约隔离 |
| `rework-cap-reached` / `no-progress-cap-reached` | 同根因或总返工数达上限 / 候选树连击达上限 | 相同根因持续返工不得无限循环 |
| `writer-lease-not-held` / `writer-lease-not-current` | lib 层校验租约**当前仍被持有**（伪造、已释放或非当前持有的租约 id 一律拒绝；存活判定走租约层同一读取器，伪造锁文件无效） | 真实活动租约 |
| `event-corrupt` / `task-header-invalid` | 独占名下出现外来污染内容 | fail-closed，人工清理 |

证据引用格式：`<kind>:<identifier>@<40 位树 SHA>`（如 `review:reports/r1.json@abc…`），kind 即产生方式（review/ci/check/human）。complete/record-verified/record-review 的引用绑定树必须等于候选树——候选树只在 redispatch 后通过新 attempt 的新回执变化，因此"候选变化 ⇒ 旧证据对新 attempt 不再有效"由协议结构强制，而非约定。`completed` 回执不接受 `stopReason`（仅 `stopped` 接受），两条重放路径（视图比较与 EEXIST 冲突比较）因此逐字节一致。

## 双模式基线（DS-03 验收，tests/evidence-baselines.test.mjs）

针对 **main-only**（直接提交，基线=远端默认分支上的父提交）与 **branch-pr**（特性分支，基线=与远端默认分支的 merge-base）分别验证：可信起始基线、候选树绑定、策略弱化检测（`verification-policy-weakened` + `acceptance-criteria-modified` → BLOCKED）。合成项目用本地 bare remote 即可离线运行：`review-evidence` 在无 GitHub slug 但 remote 可达时进入**受限本地模式**（`restrictedLocalMode: true`，CI 诚实 UNKNOWN，源标注 `reachable-remote(ci-unknown)`），基线/候选树/策略判定照常完成；完全无 remote 时维持 `github-repo-unavailable` 拒绝。

## 验证

- 信封与有界执行反例：`tests/task-envelope.test.mjs`（23 例：并发恰一胜出、终态竞争、崩溃污染 fail-closed、worktree 共享、token 不落盘、自审不冒充、身份 UNKNOWN、双熔断、挂起恢复）。
- 双模式基线 fixture：`tests/evidence-baselines.test.mjs`（2 例）。
- `node scripts/verify.mjs` 与 `node --test tests/*.test.mjs` 为统一入口；Windows CI 显式清单含两个测试文件。

## 非目标

不实现进程沙箱、跨主机分布式锁、Linux 用户派生（AIOS gate 的职责在宿主侧）；不轮询、不自动续期、不自动抢锁；不解析自由文本回执；不存储任务内容与秘密；不存储 ACCEPTED。

## 并行执行目标协议（DS-PAR，2026-12-03 编译）

以下目标能力来自真实多执行包并行研发需求，编译为独立任务跟踪（本仓库 Issues 的 DS-PAR 系列）。现有 Writer 租约与 Task Envelope 语义优先复用，无依据不重写协议；目标落地前不得在任何输出中把它们表述为已实现能力。

- **多执行单元身份与授权边界**：执行包（attempt/run）与持有租约的会话身份绑定可核验。身份仍是"声明"而非已验证凭据（见证据阶梯）；需要更强保证时以独立验证证据或宿主会话证明通道另行评审，不由本协议虚构。
- **独立工作区与正式集成权分离**：每个执行包持久化独立工作区；集成（push/合并正式主线）权始终与开发权分离，由项目权威侧唯一集成者行使。Envelope 只引用任务权威并记录候选树，不存储也不授予集成权。
- **候选 SHA/tree 与 attempt/run 绑定**：已由证据树绑定、stale-attempt/stale-verification 结构保证；跨工作区接力不得弱化树绑定校验。
- **跨工作区任务交接及证据验证**：跨 git common-dir 的接力经外部协调者完成；目标是以可核验事件序列表达接力（handoff→transfer→redispatch 或等价语义），保证旧 attempt 写入仍被拒绝、重复事件幂等、证据仍绑定候选树。
- **损坏租约、过期回执及重复事件处理**：现有语义（CORRUPT/EMPTY fail-closed、authorization-expired、重放幂等、terminal 恒胜出）继续适用；relay 场景补充对账与去重约定。
- **多执行包权威识别**：同一候选树上多个执行包并存时的权威识别与冲突拒绝，依赖项目权威侧的任务合同；协议层只提供事件与绑定，不产生第二权威。
- **当前版本宿主并行能力验证**：并行准入逐项依赖当前版本 PASS 证据（DS-0310-B）；宿主并行实测矩阵按 DS-PAR 任务逐宿主补齐，历史证据不自动等同当前版本。
