# 治理链执行器（governance-batch）

**一句话**：把一次交付的多个治理操作放进**一个进程**跑完，宿主只付**一次工具往返**。

## 为什么存在

一次最小交付链是 **8 步操作**：取写者租约 → 建信封 → 领取 → 完成回执 → 记录验证 → 记录审查 → 校验 → 释放租约。
CLI 驱动时写者操作前还要读信封的 revision（两次 `show`），所以基准对照是 **10 次调用 / 10 个进程**。
每次调用的本地代价是一个 Node 进程启动（≈70 ms）+ 一次宿主往返（秒级 + token 级）。
本执行器把同一串操作放进**一个进程**：**链步 8→1，调用数（含 revision 读取）10→1**，仓库解析 10→1。
（全文只用这一对口径：8 指链步，10 指含 `show` 的基准对照；不再混用。）

**它不改变协议**：每一步调用的都是 CLI 调用的同一个库函数，在同一个 per-task 锁与同一次 live-lease 复核下执行，每一步保留自己的裁决（PASS / FAIL / UNKNOWN）。
执行器只决定**何时停下**与**报告什么**。

## 用法

```bash
node scripts/governance-batch.mjs <repo> --plan <plan.json> [--durability strict|relaxed]
node scripts/governance-batch.mjs <repo> --plan-json '<json>'
```

计划文档：

```json
{
  "taskId": "t-1",
  "steps": [
    { "op": "lease-acquire", "flags": { "owner": "host" } },
    { "op": "envelope-create", "flags": { "authority-kind": "current", "...": "..." } },
    { "op": "envelope-claim",  "flags": { "attempt": 1, "expected-revision": "current", "owner": "host" } },
    { "op": "envelope-complete", "flags": { "attempt": 1, "expected-revision": "current", "...": "..." } },
    { "op": "envelope-record-verified", "flags": { "...": "..." } },
    { "op": "envelope-record-review", "flags": { "...": "..." } },
    { "op": "envelope-verify", "flags": { "verify-git-objects": true } },
    { "op": "lease-release" }
  ]
}
```

- **flag 名与 `task-envelope` CLI 完全一致**（同一张表，`lib/flag-schema.mjs`），不存在第二套词汇。
- `"expected-revision": "current"`：由执行器读取**当下**信封的 revision。操作本身仍在 task 锁内比较它，所以并发改动照样被拒（`envelope-redispatch` 除外：它的 expected-revision 语义是"新 attempt 的 revision"，本来就不与活 revision 比较）。
- 退出码沿用既有约定：0 PASS / 1 FAIL / 3 UNKNOWN；`stoppedAt` 指出在哪一步停下。

## 诚实边界（这个执行器拒绝做什么）

| 规则 | 原因 |
|---|---|
| 计划里写 `writerToken` / `leaseId`（任何大小写或连字符变体）→ `forbidden-flag` | 密钥与租约身份只从**活租约**取得，绝不从不可信输入取得 |
| 计划里出现不在该操作 schema 内的 flag → `unknown-flag` | 丢弃一个不认识的 flag，可能把"拒绝"变成"放行" |
| 写者操作先校验**活租约**，再读任何信封状态 | 授权门不泄漏它无权触碰的任务状态 |
| 第一步非 PASS 即停止，后续步骤不执行、不报告 | 报告里的每一步都真的发生过 |
| 每个步骤条目携带该裁决在 CLI 下的**证据投影**（`evidenceState` / `evidenceBinding` / `evidenceConsumption` / `identityTrust` / `acceptance` / `binding` / `integration` / `candidateTreeSha`） | 一个裸 PASS 会藏住判断裁决所需的全部限定——证据是否被消费、绑定是结构还是对象核验、身份是否 caller-declared、交付是否合格 |
| **一链一任务**对无顶层 `taskId` 的计划同样生效：任务由 create 或第一个任务步骤确定，后续步骤换任务 → `task-id-mismatch` | 报告声称的任务和证据实际落点的任务必须一致 |
| 收尾释放租约**结果未决**（成员删除失败）→ 整体裁决 `UNKNOWN` / `lease-release-failed` | 仓库可能仍被锁死；这绝不能读成完整成功。租约已不归本链所有（被 break 或 busy-已释放）的情形如实记在 `leaseRelease` 字段，不改步骤裁决 |
| `record-review` 的 reviewer/executor 身份是 **caller-declared**：执行器只如实记录并携带 `identityTrust`，不验证独立性、也不制造独立性 | 独立性的认证是协调面专项（Pi-Web 原生 Extension），不在批量执行器里伪造 |
| 链自己取得的租约，**无论成败都在收尾时释放** | 租约永不过期、无人自动回收；一条失败的链若把租约留下，整个仓库会对所有写者锁死，直到人工 break |
| 耐久模式在链结束后**还原** | relaxed 只属于这一次运行，不会渗到同一进程的下一次调用 |
| 写者令牌由 `lease-acquire` 产生时**只留在内存** | 不写进计划、不写进报告、不传给后续步骤的环境 |
| `--durability relaxed` 的结果里带 `durability: "relaxed"` | 消费者绝不能把放松耐久的链误当成崩溃可持久化的链 |

## 耐久模式

| 模式 | 行为 | 代价 |
|---|---|---|
| `strict`（默认） | 每个发布文件先 fsync 再 link，掉电后事件不丢 | 每条链多 ≈24 ms（本机实测 file fsync ≈3.9 ms × 6 次发布） |
| `relaxed` | 跳过 fsync；发布仍是 tmp+link，**但**掉电可能既丢掉最近发布的事件，也可能留下一个**内容未落盘**的事件文件 | 该文件会被信封判为**外来损坏**，需要人工清理（不是"自动回退到更早状态"） |

`relaxed` 是显式选择，不是默认值：掉电丢事件这件事必须由调用方知情。

## 实测（本机，macOS arm64，Node 26）

`node scripts/bench-chain.mjs --n 5`：

| 路径 | 进程数 | 仓库解析 | 墙钟（中位） |
|---|---:|---:|---:|
| CLI 链（10 次调用，含 2 次 show） | 10 | 10 | **1003 ms** |
| 批量链 strict | 1 | 1 | **72.1 ms**（13.9×） |
| 批量链 relaxed | 1 | 1 | **48.6 ms**（20.6×） |

宿主侧往返：链步 8→1；基准对照（含 2 次 `show`）10→1。

### 100× 的实测边界（不要靠口号达成）

链内剩余开销的构成（2026-12-04 单台开发机实测单价：macOS arm64、本地 SSD、热缓存；基准为上表同一 `--n 5` 会话——单价随磁盘、缓存与负载变化，不是普适常数）：

| 项 | 单价 | 链内次数 | 小计 |
|---|---:|---:|---:|
| file fsync | 3.86 ms | 6（strict） | 23 ms |
| `git cat-file --batch-check`（对象核验） | 11.9 ms | 1 | 12 ms |
| `git rev-parse --git-common-dir`（仓库解析） | 10.8 ms | 1 | 11 ms |
| 进程内 JS + 文件 IO | — | — | ≈12 ms |
| 目录 fsync | 0.02 ms | 6 | ≈0 |

因此**在保留全部保证的前提下**，单链在该测量环境下推出的下界是 ≈50 ms（relaxed）/ ≈75 ms（strict），即 ≈14–21×；
要到 100×（≈10 ms）必须同时放弃三样东西：**掉电耐久**、**git 对象核验**、**进程外调用**——那已经不是一个可信的治理协议了。
真正让宿主感知的是**往返 8→1** 与**本地 1003 ms → 72.1 ms**——两者都是上表同一基准（`--n 5`，含 2 次 `show` 的 CLI 对照）的实测；≈75 ms 是 strict 由上表单价在**该环境下**推出的实测下界，不是另一次测量，更不是普适物理极限。

## 相关文件

- `lib/governance-batch.mjs` — 执行器
- `lib/flag-schema.mjs` — 操作表与 flag 词表（CLI 与批量共用）
- `lib/git-env.mjs` — 仓库解析与解析计数（性能契约的可断言形式）
- `lib/task-envelope.mjs` — 信封协议本体（`ctx` 贯穿全链，`verify` 的对象核验合批）
- `scripts/bench-chain.mjs` — 可复现基准
- `tests/governance-batch.test.mjs` — 反例测试
