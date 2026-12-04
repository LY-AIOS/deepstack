# 任务信封、接管合同与有界执行（DS-01 ~ DS-04，v0.3.8）

任务信封是"派发—领取—执行—回执—交接"的**纯数据协议**：只存 id、git SHA、引用、时间戳与简短声明性文本（停止原因/下一步），不存任务内容、不存秘密（Writer token 走环境变量），不成为项目任务事实源。任务权威始终是项目已有的 CURRENT / Issue / Goal；信封只引用它（kind + ref + revision），因此不产生第二权威，也不引入双调度。

## 布局

```
<git-common-dir>/deepstack/envelopes/<taskId>/
  task.json                 不可变身份：{schema, taskId, createdAt, authority{kind,ref}, reworkCap, package?, createPayloadDigest}
  <N>.dispatched.json       第 N 次派发（attempt 围栏起点；redispatch 可携带 failureRootCause）
  <N>.claimed.json          第 N 次领取（引用 Writer 租约 id，绝不存 token；记录领取时的执行包绑定）
  <N>.terminal.json         第 N 次的唯一终态事件：回执（terminal=executed）或交接（terminal=handoff）
  <N>.transfer.json         跨工作区接力（DS-PAR-3）：候选树 + 绑定该树的证据 + 目标执行包/工作区
  <N>.verified.json         确定性验证记录（引用绑定候选树；验证者≠写者，无需租约）
  <N>.reviewed.json         独立审查记录（会话/模型身份 + 独立性 + 裁决；每 attempt 一个评审槽位）
  <N>.suspended.json        等待挂起（ci|approval|human；不轮询，租约保持持有）
  <N>.resumed.json          恢复领取态
  <N>.escalated.json        有界执行安全停止（此后不得再派发）
```

与 `writer.lock` 同域（git common-dir），因此在 linked worktree 之间天然共享。

**原子发布**：每个文件先完整写入临时文件并 fsync，再用 `link()` 发布——`link` 原子且独占，名字出现的瞬间内容必然完整，N 个并发进程恰有一个胜出，其余得到 EEXIST。因此**独占名下的非法内容绝不可能是本代码写入的**（只会是外来污染）：协议一律 fail-closed 返回 UNKNOWN，由人工清理，绝不自动删除——与 writer-lease 的 CORRUPT 处理哲学一致。attempt 内回执与交接共用同一个 `<N>.terminal.json` 名字，从结构上杜绝"回执与交接各写一名、双双通过、信封永久 double-terminal 卡死"的竞态。

## 模块职责图（lib/task-envelope.mjs 认知地图）

单文件按职责分七个区（不迁移为多文件：协议是一个内聚的判定单元，拆分会把「fail-closed 语义」切碎到 import 图里）：

1. **词汇与形状校验**：常量（schema、TASK_ID、FULL_SHA、EVIDENCE_REF）、payload/事件字段校验器——一切输入先过形状，非法即 FAIL。
2. **原子发布与读取**：temp+fsync+`link()` 发布、`listEvents`/`readTaskHeader`、digest 复核。
3. **foldView 派生状态**：事件→attempt 分桶→状态机/证据阶梯/返工与接力预算/acceptance 投影的唯一推导处（只读，不落盘、不判 ACCEPTED）。
4. **互斥与恢复**：`withTaskLock`（Level 1 身份成员锁）、`authorizeWriterOp`/`withExistingTaskLock`（两类入口）、`inspectTaskLock`/`recoverTaskLock`（人工点名恢复）。
5. **操作区**：dispatch/claim/complete/handoff/transfer/redispatch/suspend/resume/escalate/recordVerification/recordReview——每个操作 = 锁内「重读→守卫链→appendEvent」，守卫顺序即语义优先级。
6. **严格验证**：`verifyTask` 三层（结构 / Git 对象 / 证据消费边界）与 `verifyCommitAndTree`、`collectCandidateObjects`、`collectEvidenceRefs`。
7. **展示**：`showEnvelope`（只读视图，不判定）。

## 生命周期

```mermaid
stateDiagram-v2
  [*] --> dispatched_1: create（link 发布 task.json + 1.dispatched）
  dispatched_1 --> claimed_1: claim（校验 attempt/revision/授权未过期/持有租约/执行包绑定）
  claimed_1 --> suspended: suspend（等待 ci/approval/human，不轮询）
  suspended --> claimed_1: resume（同一租约）
  claimed_1 --> executed_1: complete（回执：候选树+证据+结果；须持有当前租约）
  claimed_1 --> handed_off_1: handoff（停止原因+对账声明；须持有当前租约）
  handed_off_1 --> handed_off_1: transfer（DS-PAR-3 跨工作区接力：候选树+证据+目标执行包）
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
| `reviewRecorded` | `true` 仅当 `evidenceState === 'REVIEWED'`（已完成回执且有独立审查记录） |
| `deliveryEligible` | `true` 仅当 `resultStatus === 'completed' && evidenceState === 'REVIEWED'`；`stopped` 回执仅保留事后复盘审查记录，永不可变成可交付状态 |
| `identityTrust` | 恒为 `'caller-declared'`（有审查时）或 `null`——**信任级别与标志同行** |
| `evidenceState` | `EXECUTED` / `VERIFIED` / `REVIEWED`（`stopped` 回执最高停在 `VERIFIED`） |
| `basis` | 人类可读依据（缺 Reviewer / stopped 回执非可交付完成候选 / 已记录但身份仅声明 / 尚无回执） |

**刻意没有裸布尔**：只读 `reviewRecorded` 的消费方会把"调用方声明的会话对"误读为"已核验的独立性"，因此信任级别必须与标志一起读。消费方在项目权威记录 ACCEPTED 前检查 `acceptance.reviewRecorded`：`VERIFIED`（有确定性验证但无独立审查）时为 `false`，即**必要 Reviewer 缺失，必须拒绝验收**；若消费方要求"已证明的独立性"，则还需 `identityTrust` 达到 attested（本协议尚无该来源，故永不可达）。`verify` 输出同样携带 `evidenceState`/`identityTrust`/`acceptance`。

### 三层资格与证据消费边界（R01，v0.3.11）

`verifyTask` 的输出把三件事分开陈述，消费方不得合并解读：

| 层 | 判据 | 输出信号 |
|---|---|---|
| ① 结构有效 | 事件形状/摘要/迁移/树绑定引用全部成立 | `problems` 为空 |
| ② Git 对象真实且绑定正确 | `verifyGitObjects:true` 时候选/基线 commit+tree 在本地对象库存在且互相吻合 | `evidenceBinding: 'git-objects-verified'` |
| ③ 工程证据真实且结果正确 | **信封从不取数**：引用（report/ci/check/human/review）是被声明的字符串 | `evidenceConsumption` |

- 未提供 `resolveEvidence(ref, ctx)` 时，结果显式携带 `evidenceConsumption.performed: false`，且 `acceptance.basis` 追加"evidence refs were not resolved by a consumer"——**结构+Git 双 PASS ≠ 验收**；伪造的报告/CI/评审引用在①②层可以完全成立。
- 提供解析回调（同步返回 `'ok' | 'missing' | 'unknown'`，回调内部自行复用 `review-evidence`/`ci-evidence`/项目 Authority 的查询）即形成最小消费边界：`missing` → `FAIL evidence-ref-missing`；`unknown` → `UNKNOWN evidence-ref-unresolved`；全部 `ok` 且前两成立 → `evidenceConsumption.performed:true`。回调抛异常按 `unknown` 处理（fail-closed）。
- `deliveryEligible` 的语义是"结构资格"：消费方只有同时看到 `acceptance.evidenceConsumed === true` 与 `identityTrust` 的可接受等级，才可把它当作交付准入。信封不建第二权威、不实现证据查询服务。
- 裁决 `rework-required` 同样不推进状态；它是有界执行的信号之一。
- `verify` 对 verified/reviewed 引用做树绑定复核：同一 attempt 内证据树与候选树不符（伪造或错绑）判 `stale-verification` / `stale-review`。跨 attempt 时不存在"沿用旧证据"——新 attempt 必须提交自己的回执与证据，旧 attempt 的证据不会被折叠进新视图。

## 有界执行（DS-04）

- **返工与接力分账**：`reworkCount` 只累计**失败后重派**（前一 attempt 终态为 `executed` 且再派发），受 `--rework-cap`（1–10，默认 2）与根因分桶、无进展连击上限约束；正常接力交接后的再派发（前一 attempt 终态为 `handoff`）计入 `relayCount`（受 `DEFAULT_RELAY_CAP = 4`、`relay-cap-reached` 与总上限 `1 + reworkCap + relayCap` 约束），不消耗失败返工预算，但 `handoff` 仍不清零 `noProgressStreak`。
- **双层互斥与租约边界（H04 + H01）**：
  - 六个 Writer 受保护操作（`claimTask`、`completeTask`、`handoffTask`、`recordTransfer`、`suspendTask`、`resumeTask`）在公共 lib 与 CLI 入口均强制校验活跃 `writerToken`（缺失→`writer-token-required`，无效/已撤销→`writer-lease-not-held`），不再仅凭公开 `leaseId` 放行。
  - 每个任务以 `<taskDir>/.tx.lock`（Level 1 短临界区）串行化「重读权威状态 → 校验 → 发布事件」，不同任务互不阻塞；持有者进入时**必须**在锁目录内写入自己的身份成员 `<uuid>.owner.json`（写入失败即放弃临界区，返回 `lock-owner-write-failed`，不再是可忽略的诊断信息）；释放只删除自己的成员，然后仅在目录为空时删除锁目录。Writer 受保护操作在 `.tx.lock` 内持有 `<git-common-dir>/deepstack/writer.active/*.op`（Level 2 活跃操作标记），`releaseWriter`/`breakWriter` 先摘除租约成员再等待 `writer.active` 排空后才删除锁目录。进程被强杀后绝不按时间戳自动抢锁（fail-closed 返回 `envelope-tx-busy` / `writer-op-busy` / `writer-op-in-progress`），须由人工显式恢复：`writer-lease recover-op-lock --force --reason <text>`；Level 1 则**先 `task-envelope inspect-lock` 查看残留身份成员，再 `recover-lock --force --reason <text> --expect-owner <member>` 点名清除**（R04：未点名→`recover-expect-owner-required`，点名不存在→`recover-owner-not-found`，一次只删被点名成员，目录仍非空表示仍有持有者、不做任何删除；旧版遗留的单个 `owner.json` 以 `--expect-owner owner.json` 恢复）。两个特殊终态（v0.3.11 独立审查后补齐）：**成员已被清但目录内有外来残留文件**→`recover-blocked-by-residue`（UNKNOWN，列出 residue，锁继续生效，须人工删除残留）；**目录存在但零身份成员**（持有者死于 mkdir 与成员写入之间，或 Windows 释放路径 EPERM 残留空目录）→`--expect-owner none` 直接移除该空目录（`identityless: true`——`rmdirSync` 只删空目录，不可能误伤并发新持有者）。混合版本窗口注意：升级到本版本前旧进程仍会盲擦锁目录，恢复类命令的调用方应最先升级。
- **实体对象核验（H02 + R02）**：`verifyTask` 默认做结构性 40 位 hex 与 `@<treeSha>` 绑定校验并显式标注 `evidenceBinding: 'structural-only'`；传入 `--verify-git-objects`（或 `{ verifyGitObjects: true }`）时额外通过 `git cat-file` / `git rev-parse` 核验基线提交与**全部候选对象链**——当前回执**以及每一次接力（transfer）**声明的提交/树存在于本地 Git 对象库且树匹配（缺失→`candidate-commit-missing`/`transfer-commit-missing`，树不符→`candidate-tree-mismatch`/`transfer-tree-mismatch`；对象事后被 GC 同样 fail-closed），全部通过才标注 `evidenceBinding: 'git-objects-verified'`。
- **同根因熔断**：redispatch 携带 `--failure-root-cause`；根因按 canonical 键比较（大小写/空白/标点变体视为同一根因；键为 Unicode 感知，中文根因不会全部塌缩到同一个桶），不声明根因的重派本身也是一类根因（空键）。
- **无进展熔断**：进展只看候选树是否变化（明确不数 commit/模型调用/token）；相邻 executed 回执候选树相同的连击达到上限 → `no-progress-cap-reached`。**中途的接管（handoff）不是进展事件，也不会清零连击**——否则一次交接就能让死循环永远不被发现。
- **全局返工预算**：除了按根因分桶，还有一个与标签无关的总预算——交替使用两个根因名（或给根因编号）不能把预算翻倍。三道闸按信息量排序：**同根因 → 无进展 → 全局预算**。
- **安全停止**：`escalate` 可从任何活状态（含 suspended/reviewed/未领取）触发；升级后 redispatch 拒绝（`task-escalated`），结构上再派发会被 verify 判 `redispatch-after-escalation`。若工作必须继续，由人工以新 taskId 重建——不存在静默解锁。
- **返工路径**：独立审查给出 `rework-required` 裁决时，下一次 redispatch 被允许（否则该裁决是死路）；未要求返工的 `verified`/`reviewed` 信封仍然拒绝再派发。
- **挂起语义**：`suspend`（ci/approval/human + waitRef）后状态 suspended，不轮询；租约不自动续期；`resume` 恢复领取态。等待期 complete 被 `illegal-transition` 拒绝。每个 attempt 只有一个挂起槽（`<N>.suspended`）：不同载荷的再次挂起被 `suspend-conflict` 拒绝，同载荷是幂等重放（resume 后视图仍 claimed，不会“再挂起”）；多次业务等待若要继续，须以 handoff→redispatch 走新 attempt（计入全局返工预算）。resume 只恢复协议状态，等待条件本身（CI 真绿、审批完成）由调用方经 waitRef 在外部核实——协议不轮询。授权过期只门控入场（claim/redispatch 的 `authorization-expired`）；attempt 中途过期不搁置回执（执行凭据是活动租约），但过期授权会被 redispatch 继承并在下一次 claim 处强制重新授权。terminal 之后到达的 suspend 被拒；竞态丢失而多出的 suspended 事件被折叠容忍（terminal 恒胜出，verify 不 FAIL）。

## 租约绑定

`claim`、`complete`、`handoff`、`transfer`、`suspend`、`resume` 六个执行者命令/公共库入口都必须以 secret `writerToken`（CLI 通过 `DEEPSTACK_WRITER_TOKEN` 环境变量传递，绝不写入信封或命令行参数）证明**当前仍持有**活动租约，并校验 `leaseId === claimed 事件记录的租约 id`。公开 `leaseId` 不得作为凭据单独放行。被撤销的 Writer 无法为其丢失的 attempt 补交回执或交接单；租约 id 单次使用（`lease-reused`），接管者必须以新获取的租约领取。旧锁未释放时接管者的 `acquire` 必然 BLOCKED——互斥由租约层结构性保证。`record-verified`/`record-review`/`create`/`redispatch`/`escalate` 刻意不要求写租约（协调/验证/审查/停止职责分离）。

**token 不落盘**：token 只在 `acquire` 结果里交付一次，锁文件只存其 SHA-256 摘要（schema 3）。worktree 共享 git-common-dir，任何同 UID 会话都能读盘，但摘要不可还原，读盘拿不到可用凭据；丢失 token 即失去租约，唯一恢复路径是人工 `break --force --reason --expect-id`。v0.3.7 的明文租约成员（schema 2）按外来污染 fail-closed：不作为凭据、不可验证，经 `break --expect-id unknown` 人工恢复后重新领取。目录中污染物与有效租约共存时，`break --expect-id unknown` 只清除污染物（返回 FAIL 并带出有效租约 id），须再以 `break --expect-id <id>` 完成两步恢复。**不要让 pre-0.3.8 二进制对本目录执行 break**：旧版把健康 schema 3 租约误读为 CORRUPT 且其 break 一步即删（`status` 的 CORRUPT `hint` 字段会提示此风险）。

**持有者崩溃后的恢复链**（无自动接管，全部有人工门）：持有者死亡（token 丢失）后旁观者仍 BLOCKED；人工**先确认原执行者确已停止**（不能只凭 PID 消失判断，存活检测仅描述创建锁的短命 CLI）→ `break --expect-id <id>` → 新 Writer acquire → 但 attempt 仍属于崩溃的执行者：claim 被拒（`already-claimed`）、complete 被拒（`writer-lease-not-current`）、redispatch 被拒（`previous-attempt-active`）→ 唯一出口是人工 `escalate`（此后 `task-escalated`），工作必须继续时以新 taskId 重建。

## 命令与失败语义

```bash
node scripts/task-envelope.mjs <command> <repo> --task-id <id> [flags]
# claim/complete/handoff/transfer/suspend/resume 使用 DEEPSTACK_WRITER_TOKEN 环境变量证明租约持有（同 writer-lease）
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
| `package-undeclared` / `package-unbound` / `package-mismatch` | 执行包未声明 / 任务未声明包而租约声明了 / 跨包冒用 | 多执行单元身份边界（DS-PAR-1） |
| `package-role-undeclared` / `package-role-unauthorized` | 租约未声明角色 / 角色不在授权集合内 | 角色级授权边界 |
| `workspace-undeclared` / `workspace-mismatch` | 租约未声明工作区 / 工作区不匹配 | 工作区绑定 |
| `package-expired` | 执行包授权窗口过期 | 过期包不得入场或开新 attempt |
| `invalid-package-*` | 创建时包块字段非法 | 包块形状校验 |
| `integration-right-claimed` | 载荷/事件/任务身份声称 push/合并等正式集成权 | 信封永不授予集成权（DS-PAR-2） |
| `transfer-source-mismatch` | 接力声明的来源包/工作区与当前绑定不符 | 伪造接力被拒绝（DS-PAR-3） |
| `transfer-conflict` / `transfer-not-a-relay` / `transfer-workspace-required` | 同 attempt 第二个不同接力 / 接力未移动工作 / 未声明目标工作区 | 接力槽位与语义 |
| `stale-transfer-evidence` / `transfer-source-mismatch:<n>` | 接力文件的证据树 ≠ 被交接候选树 / 来源被手改 | 结构校验 fail-closed |
| `evidence-ref-missing` / `evidence-ref-unresolved` / `invalid-evidence-resolver` | 消费方解析回调判定引用缺失 / 无法判定 / 回调本身非法 | 证据消费边界（R01），未消费不构成验收 |
| `transfer-commit-missing` / `transfer-tree-mismatch` | 接力声明的候选 commit/tree 不在本地对象库 / tree 与 commit 不吻合 | 接力对象实体核验（R02），未同步≠已核验 |
| `parallel-scenario-missing` | 宿主注册表未声明并行场景能力集合 | 注册表不变量（DS-PAR-4） |

证据引用格式：`<kind>:<identifier>@<40 位树 SHA>`（如 `review:reports/r1.json@abc…`），kind 即产生方式（review/ci/check/human）。complete/record-verified/record-review 的引用绑定树必须等于候选树——候选树只在 redispatch 后通过新 attempt 的新回执变化，因此"候选变化 ⇒ 旧证据对新 attempt 不再有效"由协议结构强制，而非约定。`completed` 回执不接受 `stopReason`（仅 `stopped` 接受），两条重放路径（视图比较与 EEXIST 冲突比较）因此逐字节一致。

## 双模式基线（DS-03 验收，tests/evidence-baselines.test.mjs）

针对 **main-only**（直接提交，基线=远端默认分支上的父提交）与 **branch-pr**（特性分支，基线=与远端默认分支的 merge-base）分别验证：可信起始基线、候选树绑定、策略弱化检测（`verification-policy-weakened` + `acceptance-criteria-modified` → BLOCKED）。合成项目用本地 bare remote 即可离线运行：`review-evidence` 在无 GitHub slug 但 remote 可达时进入**受限本地模式**（`restrictedLocalMode: true`，CI 诚实 UNKNOWN，源标注 `reachable-remote(ci-unknown)`），基线/候选树/策略判定照常完成；完全无 remote 时维持 `github-repo-unavailable` 拒绝。

## 验证

- 信封与有界执行反例：`tests/task-envelope.test.mjs`（37 例：并发恰一胜出、终态竞争、崩溃污染 fail-closed、worktree 共享、token 不落盘、自审不冒充、身份 UNKNOWN、双熔断、挂起恢复）。
- 多执行单元并行反例：`tests/ds-par.test.mjs`（18 例：执行包绑定与跨包冒用、过期包、集成权声明一律拒绝、跨工作区接力与伪造接力、旧 attempt 补交被拒、宿主并行场景矩阵的历史/失败/版本漂移/未点名反例、CLI 端到端）。
- 宿主并行准入逐能力证据反例：`tests/host-capability-evidence.test.mjs`（DS-0310-B 历史/失败/漂移/未点名）+ `tests/host-acceptance.test.mjs`。
- 双模式基线 fixture：`tests/evidence-baselines.test.mjs`（2 例）。
- `node scripts/verify.mjs` 与 `node --test tests/*.test.mjs` 为统一入口；Windows CI 显式清单含这些测试文件（清单漂移由 verify 判定）。

## 非目标

不实现进程沙箱、跨主机分布式锁、Linux 用户派生（AIOS gate 的职责在宿主侧）；不轮询、不自动续期、不自动抢锁；不解析自由文本回执；不存储任务内容与秘密；不存储 ACCEPTED。

## 并行执行协议（DS-PAR-1~4，**已实现**）

本节描述**已经实现并有反例测试**的能力（`tests/ds-par.test.mjs`）。协议仍然只是协议：多执行单元由外部协调者派发，DeepStack 不做自动调度、不产生第二事实源，正式集成权始终在项目权威侧。

### DS-PAR-1 多执行单元身份与授权边界（执行包绑定）

信封任务身份可携带**可选的执行包块**（`task.json`）：

```json
{
  "package": {
    "packageId": "pkg-a",
    "roles": ["implementer", "reviewer"],
    "issuer": "coordinator",
    "workspace": "workspace-a",
    "expiresAt": "2037-01-01T00:00:00.000Z"
  }
}
```

Writer 租约在获取时**可选地**绑定同一组标识（`scripts/writer-lease.mjs acquire <repo> <owner> --package-id <id> --role <role> --workspace <ws>`）。绑定随租约成员落盘（只有 token 摘要，token 仍只在环境变量），因此**领取动作比对的是"当前租约实际绑定的包"，而不是调用方自述的包**。

领取（claim）是授权边界，判定顺序与稳定 reason 码：

| reason | 触发 |
|---|---|
| `package-undeclared` | 任务声明了执行包，但当前租约未声明包 |
| `package-unbound` | 租约声明了包，但任务未声明任何包 |
| `package-mismatch` | 租约的包 ≠ 当前 attempt 的绑定包（跨包冒用） |
| `package-role-undeclared` | 租约未声明角色 |
| `package-role-unauthorized` | 租约角色不在任务授权角色集合内 |
| `workspace-undeclared` | 任务绑定了工作区，但租约未声明工作区 |
| `workspace-mismatch` | 租约工作区 ≠ 任务绑定工作区 |
| `package-expired` | 任务包授权窗口已过期（claim 与 redispatch 处拦截） |
| `invalid-package-id` / `invalid-package-roles` / `invalid-package-issuer` / `invalid-package-workspace` / `invalid-package-expiry` | 创建时包块字段非法 |

- **身份仍是"声明"而非已验证凭据**：视图显式给出 `package.identityTrust: 'caller-declared'` 与 `binding.identityTrust`，与 `review.identityTrust` 同一语义；本协议没有宿主会话证明通道，不虚构。
- `package` 块进入创建摘要（`createPayloadDigest`），因此换一个包重放同一个 taskId 是 `duplicate-dispatch` 而不是"换人执行"。未声明包的任务沿用旧摘要形状，旧信封不受影响。
- 领取事件（`<N>.claimed.json`）记录领取时的 `packageId`/`role`/`workspace`，因此绑定关系**可复核**；派生视图 `view.claim`、`view.binding`、`view.package` 给出当前 attempt 的生效绑定及其来源（`task` 或 `transfer`）。
- 结构校验（`foldView`）对被手工改写的绑定同样 fail-closed：`claim-package-mismatch:<n>`、`claim-workspace-mismatch:<n>`、`claim-role-unauthorized:<n>`。

### DS-PAR-2 工作区与正式集成权分离

**信封只记录候选与证据，从不授予 push/合并等正式集成权**。这是可机检的判定，不是文档承诺：

- 任何载荷中出现集成授权字段（`integration`、`integrationRight(s)`、`integrationGrant`、`mergeRight(s)`、`mayMerge`、`canMerge`、`pushRight(s)`、`mayPush`、`canPush`、`integrator` 等）时，**所有写操作一律拒绝**：`integration-right-claimed`。
- 已落盘的事件或任务身份若携带此类字段：事件不再是合法事件（`validateEvent` 拒绝），任务身份不再合法（`task-header-invalid`），`verify` 判 `FAIL`（`integration-right-claimed[:<n>]`），写操作 fail-closed 拒绝。
- 派生视图给出显式声明：`view.integration = { rights: 'none', granted: false, authority: 'project-authority-side-integrator', note: ... }`。**集成权由项目权威侧的唯一集成者行使；协议层既不表达也不授予。**

### DS-PAR-3 跨工作区交接与证据验证（transfer 事件）

接力语义固定为 **handoff → transfer → redispatch**。`transfer` 是独立事件类 `<N>.transfer.json`，与其它事件一样走"临时文件 → fsync → `link()`"的原子独占发布：

```
{ fromPackageId, fromWorkspace, toPackageId, toWorkspace,
  candidateHeadSha, candidateTreeSha, evidenceRefs, transferRef, transferredBy }
```

- **同载荷重放幂等**：相同载荷再次 `transfer` 返回 `replayed: true`，不产生第二个事件文件；不同载荷 → `transfer-conflict`（每个 attempt 只有一个接力槽位）。
- **旧 attempt 写入仍被拒绝**：接力并 redispatch 之后，旧 attempt 的补交回执或补发接力都是 `stale-attempt`。
- **候选树绑定不被弱化**：接力携带的证据必须绑定被交接的候选树，否则 `evidence-tree-mismatch`；证据与候选树不符的接力文件在 `verify` 阶段判 `stale-transfer-evidence:<n>`。
- **来源不可伪造**：`fromPackageId`/`fromWorkspace` 由协议从当前绑定推导，调用方声明与之不符 → `transfer-source-mismatch`；手改文件同样被 `foldView` 判 `transfer-source-mismatch:<n>`。
- **目标包/工作区强制生效**：接力之后的新 attempt 只能由目标执行包/工作区的租约领取，否则 `package-mismatch` / `workspace-mismatch`；这正是"跨工作区"的可核验边界。
- 接力必须发生在交接之后（`handoff` 终态已记录），否则 `illegal-transition`；无实际移动（目标包与工作区与来源相同）→ `transfer-not-a-relay`；任务绑定工作区时必须声明目标工作区，否则 `transfer-workspace-required`。

### DS-PAR-4 当前版本宿主并行能力矩阵

宿主能力注册表（`evals/hosts.json`）仍是**单一事实源**，新增 `parallelCapabilities` 声明"并行场景能力集合"，与逐技能 `skillGates` **独立**判定：

- 每个场景能力都必须同时满足：宿主 `confirmed`（且不同时是 `unknown`）**且**拥有自己的 `scope=current` + `outcome=PASS` + `pluginVersion` 等于 `evidenceBoundary.currentPluginVersion` 的观察记录（DS-0310-B 逐能力时效规则）。
- **缺一即顺序降级**：场景判定不通过 → `parallelAllowed: false` → `DECLINE`（顺序执行并声明降级），并给出逐能力矩阵 `parallelScenario.matrix`（`CURRENT` / `STALE` / `UNCONFIRMED` / `UNREGISTERED`）与稳定 reason（`parallel-capability-not-current` / `parallel-capability-unconfirmed` / `parallel-capability-unregistered`）。
- 注册表未声明场景集合 → `FAIL: parallel-scenario-missing`（无法回答"本宿主能否并行"就不得放行）；`check-plugin` 与 `verify.mjs` 同时把该字段作为注册表不变量校验。
- 因为场景判定独立于技能门，某天某个技能门不再列出某项能力时，**并行门不会因此变宽**。

### 仍未实现（DS-PAR 剩余目标）

以下**仍是目标**，不得在任何输出中表述为已实现：自动调度器、跨主机分布式锁、每台宿主并行能力的实测矩阵补齐（当前注册表里多数宿主仍为 `HISTORICAL_ONLY`，因此顺序降级）、多执行包权威识别与冲突裁决（仍依赖项目权威侧的任务合同）、工作区的实际创建与隔离（由宿主能力 `isolated-workspace` 提供证据，本协议只校验声明与证据）。

## 并行执行目标协议（DS-PAR，2026-12-03 编译；2026-12-03 第一阶段已实现）

以下目标能力来自真实多执行包并行研发需求。**DS-PAR-1~4 的协议侧最小实现已经落地**（见上文「并行执行协议（DS-PAR-1~4，已实现）」），其状态逐条如下：

| 目标能力 | 状态 |
|---|---|
| 多执行单元身份与授权边界 | **已实现**：执行包块 + 租约包绑定 + fail-closed 判定（`package-*` / `workspace-*` reason 码）。身份仍是"声明"而非已验证凭据（见证据阶梯）；更强保证需要独立验证证据或宿主会话证明通道另行评审，不由本协议虚构 |
| 独立工作区与正式集成权分离 | **已实现（协议侧）**：信封永不表达也不授予集成权，声称集成授权的字段/事件一律拒绝（`integration-right-claimed`）；工作区的**实际创建与隔离**仍是宿主能力（`isolated-workspace` 证据），本协议只校验声明与绑定 |
| 候选 SHA/tree 与 attempt/run 绑定 | **已实现**：证据树绑定、stale-attempt/stale-verification 结构保证；跨工作区接力未弱化树绑定校验 |
| 跨工作区任务交接及证据验证 | **已实现**：`transfer` 事件（handoff→transfer→redispatch），原子发布、幂等重放、旧 attempt 仍被拒、证据仍绑定候选树、目标包/工作区强制生效 |
| 损坏租约、过期回执及重复事件处理 | **沿用既有语义**（CORRUPT/EMPTY fail-closed、authorization-expired、重放幂等、terminal 恒胜出）；新增 `package-expired` 与接力槽位去重 |
| 多执行包权威识别 | **仍是目标**：同一候选树上多个执行包并存时的权威识别与冲突拒绝依赖项目权威侧的任务合同；协议层只提供事件与绑定，不产生第二权威 |
| 当前版本宿主并行能力验证 | **部分实现**：判定规则（逐能力当前版本 PASS 证据、缺一即顺序降级、逐能力矩阵）已实现并有反例；**逐宿主的实测矩阵补齐仍是目标**——注册表里多数宿主仍是历史证据，因此顺序降级 |

未落地的目标在实现前不得在任何输出中表述为已实现能力。
