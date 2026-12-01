# 任务信封与接管合同（DS-01 / DS-02，v0.3.8）

任务信封是"派发—领取—执行—回执—交接"的**纯数据协议**：只存 id、git SHA、引用与时间戳，不存任务内容、不存秘密（Writer token 走环境变量），不成为项目任务事实源。任务权威始终是项目已有的 CURRENT / Issue / Goal；信封只引用它（kind + ref + revision），因此不产生第二权威，也不引入双调度。

## 布局

```
<git-common-dir>/deepstack/envelopes/<taskId>/
  task.json                 不可变身份：{schema, taskId, createdAt, authority{kind,ref}, createPayloadDigest}
  <N>.dispatched.json       第 N 次派发（attempt 围栏的起点）
  <N>.claimed.json          第 N 次领取（引用 Writer 租约 id，绝不存 token）
  <N>.executed.json         第 N 次回执（候选树 + 证据引用 + 结果/下一步/停止原因）
  <N>.handoff.json          第 N 次交接（停止原因 + 工作区/外部副作用对账）
```

与 `writer.lock` 同域（git common-dir），因此在 linked worktree 之间天然共享。事件文件不可变、按 `(attempt, class)` 唯一命名；`openSync(wx)` 独占创建就是原子认领——两个进程不可能同时记录同一 `(attempt, class)`，败者得到 EEXIST。崩溃留下的残缺文件对视图不可见（绝不信任），但仍占用文件名，追加方按 goal-state 的 reclaim-if-invalid 语义回收一次。

## 生命周期

```mermaid
stateDiagram-v2
  [*] --> dispatched_1: create（O_EXCL 创建 task.json + 1.dispatched）
  dispatched_1 --> claimed_1: claim（校验 attempt/revision/授权未过期/持有租约）
  claimed_1 --> executed_1: complete（回执：候选树+证据+结果）
  claimed_1 --> handed_off_1: handoff（停止原因+对账声明）
  executed_1 --> dispatched_2: redispatch（attempt+1，新基线）
  handed_off_1 --> dispatched_2: redispatch（接管者继续）
```

同一信封内 attempt 单调递增；旧 attempt 的一切写入都被 `stale-attempt` 拒绝。derived 视图折叠全部有效事件；结构性违规（孤儿事件、attempt 断档、未终态就再派发、创建摘要不符）使 `verify` FAIL，仅含残缺文件笔记时 UNKNOWN（退出码 3，与 writer-lease 的 CORRUPT 处理哲学一致：只人工清理，绝不自动删除有效数据）。

## 命令与失败语义

```bash
node scripts/task-envelope.mjs create|claim|complete|handoff|redispatch|show|verify <repo> --task-id <id> [flags]
# claim 使用 DEEPSTACK_WRITER_TOKEN 环境变量证明租约持有（同 writer-lease；信封只记录租约 id）
# 退出码：0=PASS，1=FAIL，3=UNKNOWN，2=用法错误
```

| reason | 触发 | 简报验收项 |
|---|---|---|
| `duplicate-dispatch` | 同 taskId 不同载荷再次 create | 重复派发 |
| （replayed:true） | 同载荷重放 create/claim/complete | 幂等重放、重复领取不产生重复副作用 |
| `stale-attempt` | 旧 attempt 的 claim/complete | 旧回执被拒绝；旧 Writer 不破坏接管者 |
| `revision-conflict` | expectedRevision 与派发基线不符 | CAS 冲突 |
| `authorization-expired` | claim 时授权已过期 | 过期授权 |
| `illegal-transition` | 未 claim 就 complete、executed 后 handoff 等 | 非法状态 |
| `already-claimed` | 同 attempt 被其他 owner/lease 领取 | 重复领取不产生重复副作用 |
| `evidence-required` | complete 无 evidenceRefs | 无证据完成被拒绝 |
| `evidence-tree-mismatch` | 证据引用绑定的树 ≠ 候选树 | 候选变化后旧审查证据必须重新核验 |
| `reconciliation-incomplete` | handoff 声明工作区不洁但无外部副作用引用 | 接管前对账 |
| `previous-attempt-active` | 上一次 attempt 未终态就 redispatch | 停止/对账后接管者才能继续 |
| `lease-reused` | 跨 attempt 复用同一租约 id | 旧 Writer 租约隔离 |

写资格撤销不靠声明强制：handoff 的 `leaseReleased` 是对账声明（审计用），真正的互斥由租约层结构性保证——旧锁未释放时接管者的 `acquire` 必然 BLOCKED，且租约 id 单次使用（`lease-reused`），旧 Writer 的任何旧 attempt 写入都被 `stale-attempt` 拒绝。

证据引用格式：`<kind>:<identifier>@<40 位树 SHA>`（如 `review:reports/r1.json@abc…`），kind 即产生方式（review/ci/check/human）。complete 时引用绑定树必须等于候选树——候选树只在 redispatch 后通过新 attempt 的新回执变化，因此"候选变化 ⇒ 旧证据对新 attempt 不再有效"由协议结构强制，而非约定。

## 验证

- 单元与多进程反例：`tests/task-envelope.test.mjs`（并发领取恰一胜出、崩溃残缺回收、worktree 共享、token 不落盘）。
- `node scripts/verify.mjs` 与 `node --test tests/*.test.mjs` 为统一入口；Windows CI 显式清单含本测试文件。

## 非目标

不实现进程沙箱、跨主机分布式锁、Linux 用户派生（AIOS gate 的职责在宿主侧）；不轮询、不自动续期、不自动抢锁；不解析自由文本回执；不存储任务内容与秘密。DS-03 证据状态机（EXECUTED→VERIFIED→REVIEWED→ACCEPTED）与 DS-04 有界执行在后续批次挂接到本信封的 executed 事件之上。
