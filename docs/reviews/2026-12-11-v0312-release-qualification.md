# v0.3.12 发布资格对账与裁决（2026-12-11，2026-12-12 复核更新）

> **后续状态索引（2026-12-12/13 已发布对账，Issue #33）**：本文件下文保留 2026-12-11/12 阻塞期原始裁决，不篡改历史事实。此后 D4/D5 12/12 `formalAcceptance`（local + strong-coding，Managed/Traditional，T1/T2/T3）、独立 Reviewer `APPROVE` 与 exact-SHA CI 8/8（`48922571228` / `48922577386`）补齐，**`v0.3.12` 已于基线 `c7034a1a2c1247e0f57a3a9f450b0e8d9f27b2a9`（PR #31）正式发布**。四级资格当前真值：① 软件发布（`v0.3.12`）：**已完成**；② OPS 固定版本实验消费：**合格**；③ OPS 固定版本生产消费：**NOT_QUALIFIED**；④ 正式 Managed 生产运行：**NOT_QUALIFIED**（默认关闭）。当前宿主 `0.3.12` 实测证据仅 `pi-web` 为 `PARTIAL_CURRENT`，其余宿主为 `HISTORICAL_ONLY`，不得宣称广泛宿主支持。

> 范围：只读核验 AIOS-OPS `main@311e5708` 的 R5/R4-FIX 证据，复核 DeepStack `main@2e20cf1` 的发布合同、宿主证据边界与 PR #29 文档差异。
> 结论：**四级资格分开裁决（2026-12-12 用户批准）：DeepStack 软件发布 `BLOCKED`；OPS 固定版本实验消费合格；OPS 固定版本生产消费不合格；正式 Managed 生产运行 `NOT_QUALIFIED`。**
> 边界：未打 Tag、未创建 Release、未合并研究分支、未修改运行时、未启用正式 Managed；`v0.3.11` 仍为 Latest。

## 1. 四级资格分开裁决（2026-12-12 用户批准）

| 资格 | 裁决 | 依据 |
|---|---|---|
| ① DeepStack 软件发布资格（GitHub Release） | **BLOCKED** | D4/D5 合同证据未齐：只有隔离实验验收，缺 local/轻量模型层、符合 `metrics-schema.json` 的 D4/D5 指标（含 `collector=aios-ops-control-plane` provenance）与 T3 `t3Recovery` 四个必填字段。生产信任根/账本/部署**不是**软件发布门禁，见 §6。 |
| ② OPS 固定版本实验消费资格（pin `2e20cf1`） | **合格** | 61 文件运行时 manifest `2e2d217f…3735` 与 CI `47992468266` 可复核；R5 在隔离 lab 信任根下六组 `ACCEPTED`，且该信任根独立于生产、不可被生产误信任。 |
| ③ OPS 固定版本生产消费资格（pin `2e20cf1`） | **不合格** | 生产 `.90` 仍为 0.3.8 与旧控制面，生产 trust root/密钥/正式账本不存在，部署切换与回滚未执行。 |
| ④ 正式 Managed 生产运行资格 | **NOT_QUALIFIED** | 生产 trust/revocation/签发、`.90` authority、`.93` 独立 Reviewer、正式账本、部署级回滚/重升级均未建立；`offline-strict` 未跑真实模型任务。默认关闭。 |

> 用户批准的调整（2026-12-12）：生产 trust root、生产账本与真实生产部署是 ③④ 的门禁，**不再作为 ① 通用软件发布的硬性前置**；D4/D5 的真实模型覆盖、指标、独立外部接收、T3 恢复、CI 与独立复审要求不降低。

> 口径修正（2026-12-12）：2026-12-11 版本把“生产信任根/生产接收”列入 D4/D5 正式验收缺口，属于把**生产运行资格**误并入**软件发布资格**。D4/D5 合同的 `formalAcceptance` 指外部控制侧在隔离信任根下的正式接收；R5 的 `gate.json` `formal=true` 是该口径下的有效策略输出，但 D4/D5 §4.9 还要求 metrics provenance `collector=aios-ops-control-plane` 与 `trustedControlPlane=true`，R5 未提交 metrics，`TRUSTED.json` 的 `collectedBy.role` 是 `lab-control-plane`。因此 formal acceptance 只到 gate 层，不能算 D4/D5 完整通过；生产信任根/账本/Reviewer 另属生产运行门禁，见 §6。D4/D5 仍不通过的真实原因是模型覆盖、指标 schema/T3 恢复字段与 metrics provenance。

## 2. A–E 跨仓缺口对账

OPS `main@311e5708` 已在代码级实现 A–E，并有隔离实验证据；这不等于生产接收。

| 项 | 代码/实验状态 | 证据 | 生产边界 |
|---|---|---|---|
| A Landlock `REFER` 与 ABI 自适配 | 已修正为 `0x2000`，按 ABI 裁剪高位 | `home/ubuntu/dev/work/ops05/aios-landlock-wrap.go`；`test-r3-landlock-probes.py`；早期 P0-A ALL GREEN | 部署二进制与生产内核探针未在 `.90` 当前代次重跑 |
| B fail-closed 撤销/清理 | 7 步撤销、`releasePending`、SIGTERM 不响应/UNKNOWN 不确认 | `test-r3-gate-revoke-probes.py` G1–G7；R4-FIX §12.3/§13.1；`.92` drill 37/37（最新 `afac649`；`cd03709`/`e6bf148` 为 36/36） | `.90` 仍运行旧控制面，未切换 |
| C `setfacl` 探测/无静默放行 | `require_acl` 缺依赖硬 `BLOCKED`；G7 反例 | `usr/local/sbin/aios-lease-gate.sh`；G5/G7 探针 | `.90` 现役脚本仍为旧版本 |
| D 两档网络隔离 | `offline-strict` 无 veth、拒绝 api-port；`managed-llm-egress` 仅放行批准出口 | `aios-managed-launch`、`test-p0d-netns.py`、`test-j2-isolation.py`；R5 真实模型任务走 `managed-llm-egress` | `offline-strict` **未跑真实模型任务**；生产出口策略未切换 |
| E Ed25519 签发/撤销/水位/接收消费 | `ds-bridge.mjs`/`ds_authority.py` 接入 `evaluateExternalAcceptancePolicy`；formal 必填与 fail-closed 反例 | R5 `gate.json` formal `true`、`policyEvidenceBinding=true`；`test-p0e-e2e-managed.py` | 生产 trust root、签发密钥、正式账本均不存在；lab 信任包明确 `notProductionAcceptance=true` |

**结论**：R5/R4-FIX 可以证明“Managed 代码路径在隔离实验环境可工作”，不能证明“生产信任根/生产部署已接收”。旧文档“A–E 0/5 OPEN”已过时；应读作“代码/实验已落地、生产未接收”。

## 3. J1/J2/J3 真实性与候选绑定

| 项 | 复核结果 |
|---|---|
| R5 证据包 | `joint-20261209-r5`：Ed25519 签名 + 171 文件哈希 **PASS**，candidate `63a99a5`，taskCiRuns 6 |
| R4-FIX 证据包 | `finalfix-20261210` 59 文件、`finalfix-closeout-signed-20261210` 66 文件、`finalfix-closeout-r2-signed-20261210` 14 文件，均 **PASS signature+files**；公钥 sha256 `43455f…947f` 与文档一致 |
| 候选 SHA | `63a99a5`、`cd03709`、`e6bf148`、`afac649`、`36418df`、`663e616`、`9b432b8`、`311e5708` 均在 OPS `main` 历史中可 `git cat-file` 验证 |
| OPS CI | `63a99a5` push/PR `48359285910`/`48359307599` success；`cd03709` `48441398627`/`48441409177` success；`e6bf148` `48461780029`/`48461787839` success；`afac649` `48486698577`/`48486706770` success；合并后 `663e616` `48492581199`、`9b432b8` `48493675312`、`311e5708` `48496057960` success |
| R5 任务候选 CI | 六组 `48351139882`/`48351218530`/`48352799525`/`48352807730`/`48354394647`/`48355878478` 全 success；六组 head/tree 与 R5 `TRUSTED.json` 清单一致 |
| 后续 T1 两路径 CI | `LY-AIOS/aios-j3-fixture` 的 `48428378269`（`2f074c7f`，managed）与 `48429220623`（`d1b953f7`，trad）均 success；这是 R4-FIX 后的 T1 复核运行，**不是 R5 六组**。managed tree `514660b…` 与 R5 T1 tree `ff7330a…` 不同，不能写成“与 R5 清单一致”。 |
| DeepStack CI | `2e20cf1` run `47992468266` success |
| J1 | `j1-formal-binding`、`test-j1-grant-layout.py` 全绿；grant 目录越界/旧布局/符号链接祖先均拒绝 |
| J2 | `test-j2-isolation.py` ALL GREEN；Managed host 有 Extension、7 个 `DEEPSTACK_*`、`packages=["/srv/ds-pin"]`，Traditional 无 Extension、`DEEPSTACK_*` 0、`packages=[]`；两路径同 uid、独立 netns |
| J3 | 六组 T1/T2/T3 × Managed/Traditional 验收门均 `ACCEPTED`；T3 attempt 1 在编辑中撤销、attempt 2 新 host/新 netns/新 grant；R5 记录 attempt 1 撤销后 grant 重放被拒 `task-attempt-revoked` |

**保留限制**：T3 Managed attempt 2 执行器 usage 未保留（宿主 home 清理）；R5 的 `notProductionAcceptance=true`；`offline-strict` 未跑真实模型；`.93` 跨机 Reviewer 未实现。

## 4. D4/D5 正式验收条件清单

| 合同条件 | 状态 | 证据/缺口 |
|---|---|---|
| D3-R1 + K01–K04 收口 | 通过 | DeepStack `2e20cf1`；verify 31/31、tests 389/389；K01–K04 证据在库 |
| A–E 完成并通过联调 | 通过（隔离实验） | 代码/实验已落地；R5 六组在 lab 信任根下联调；生产接收另属生产运行门禁 |
| T1/T2/T3 两路径真实 LLM | 通过（实验） | R5 六组，均 `ACCEPTED`；任务候选 exact-SHA CI 6/6 |
| 代表性模型覆盖 local + strong-coding | **未通过** | R5 全部使用 `group/gm`；无 local/轻量模型层对照；`group/gm` 是路由组而非固定 `modelId`，actual member 未在运行记录中钉定 |
| 指标 schema（Token/耗时/工具/Git/人工介入） | **未通过** | 未提交符合 `metrics-schema.json` 的 D4/D5 指标文件；R5 产物是运行记录，不是 D4/D5 验收指标 |
| T3 `t3Recovery` 必填字段 | **未通过** | `t3-phase.json` 有撤销/`grantReplay`/attempt 2，但缺 `openWriteFdCountAfterStop`（`fdSweep: none` 不是计数）、`handoffRecordedBeforeLeaseRelease`、`writerLeaseReleasedBeforeRedispatch`、`freshLeaseAcquiredForRedispatch` 的合格记录 |
| 外部正式接收（隔离 lab authority） | **部分通过（gate 层）** | R5 `gate.json` formal `true`、`policyEvidenceBinding=true`；但合同 §4.9 还要求 metrics provenance `collector=aios-ops-control-plane`/`trustedControlPlane=true`，R5 未提交 metrics，`TRUSTED.json` 的 `collectedBy.role` 是 `lab-control-plane`。`notProductionAcceptance=true` 只说明不是生产接收，不否定 gate 层实验输出 |
| 生产 trust/账本/Reviewer/部署回滚 | **未建立** | 这是**生产运行资格**条件，不是 D4/D5 软件发布条件；见 §6 |
| 发布前 D4/D5 通过 | **未满足** | 因 local tier、metrics schema、T3 recovery 三项，`v0.3.12` 发布保持 `BLOCKED` |

## 5. 宿主证据边界

- `evals/hosts.json` 的 `currentPluginVersion` 仍为 `0.3.11`；`pi-agent`、`pi-web` 为 `PARTIAL_CURRENT@0.3.11`，其余宿主 `HISTORICAL_ONLY`。
- 目前没有 `0.3.12` 的当前版本宿主观察。若直接 bump 到 `0.3.12`，按 `check-plugin.mjs` 规则必须把 `verifiedAtCurrentVersion` 降为 `false`，或补做 0.3.12 实机观察；不能把 0.3.11 的 PARTIAL_CURRENT 继承给 0.3.12。
- 这不阻塞软件发布本身的价值判断，但发布说明必须如实写明宿主证据时效；不得宣称 0.3.12 已获得当前版本实机验证。

## 6. 三种资格的依赖关系与最小合同调整建议

### 6.1 当前依赖链

| 门禁 | 判定依据 | 是否依赖生产 trust root |
|---|---|---|
| DeepStack 软件发布 | D4/D5 合同证据（真实 LLM、双路径、local+strong-coding、metrics schema、T3 `t3Recovery`）+ exact-SHA CI + 独立复审 | **否**。合同只要求外部控制侧正式接收；R5 的隔离 lab authority 满足 authority 口径，但 D4/D5 完整 formal acceptance 仍需 metrics provenance。 |
| OPS 固定版本消费（实验） | 候选 pin、61 文件 manifest、exact-SHA CI、lab 联合验收 | 否。OPS 已 pin `2e20cf1`，不需要 GitHub Release。 |
| OPS 固定版本消费（生产） | 生产 trust root/keys/ledger、`.90` 部署、部署级回滚/重升级 | 是。 |
| 正式 Managed 生产运行 | 生产 trust/revocation/签发、`.90` authority、`.93` 独立 Reviewer、正式账本、`offline-strict` 实测（若采用） | 是；且默认关闭，未通过前不得开启。 |

### 6.2 是否存在循环依赖

不存在严格循环：OPS 的生产准入证据已经以 **commit pin `2e20cf1`** 消费 DeepStack，而不是等待 GitHub Release；生产 trust root 也可以用同一 pin 建立。当前合同文本没有要求“先发布 Release 才能建生产信任根”。

真正的过度绑定是 2026-12-11 复核把“生产 trust/接收”写进了 D4/D5 发布缺口。该绑定不在 D4/D5 合同原文中，应撤回，而不是修改发布门禁。

### 6.3 最小调整建议（不降低安全标准）

1. 在发布资格文档中固定四级资格门禁表（本 §1 与 §6.1），明确软件发布只对 D4/D5 合同证据负责，生产 trust/账本/Reviewer/部署只对 ③④ 负责。**2026-12-12 已获用户批准并落实。**
2. D4/D5 的 `formalAcceptance` 明确写成“外部控制侧在隔离或生产信任根下的正式接收”，并要求 metrics `provenance.collector=aios-ops-control-plane`/`trustedControlPlane=true`；`notProductionAcceptance=true` 只影响生产运行资格，不影响 gate 层实验输出，但也不能替代 D4/D5 的 metrics provenance。
3. 软件发布说明必须同时声明：Managed 仍为 opt-in/实验路径，生产运行资格 `NOT_QUALIFIED`，默认不开启 Managed。
4. 不修改 D4/D5 的模型覆盖、metrics schema、T3 recovery、exact-SHA CI 与独立复审要求；这些是本次 BLOCKED 的真实原因。
5. 该调整已于 2026-12-12 获用户批准并生效（见 §1）；“D4/D5 合同证据通过前不发布 v0.3.12”仍然有效。

## 7. Windows `goal-state` 并发测试抖动复核

**结论：不是运行时并发缺陷，是测试对“谁先提交”的时序假设过强；重跑成功不能单独作为证据。**

- 失败运行：PR #29 `pull_request` run `48807247767`，Windows job `150060834512`；失败测试 `writers that commit late detect the newer revision instead of overwriting it`（`tests/goal-state.test.mjs:271`）。
- 失败信息：`revision-conflict: expected 1 but the checkpoint head is revision 2`；实际 `1`，期望 `0`。测试总时长 `3166ms`，其中慢写者被 `DEEPSTACK_TEST_HOLD_MS=900` 暂停；同批 Windows 其它 goal-state 子测试耗时 4–9 秒，说明该 runner 的 Node 子进程启动/调度可超过 900ms。
- 协议行为：`commitCheckpoint` 在写临时文件并 `fsync` 后才 `linkSync(.goal-N.commit)` 领取 revision；两个写者只有一个能 `link` 成功，另一个得到 `revision-conflict`。本次失败中，慢写者在 900ms 后先领取了 revision 2，快写者随后看到 head=2 并正确冲突；**恰好一个提交成功、另一个被要求重读**，没有丢失更新。
- 本机复现：同一测试在 macOS 正常运行通过（`1277.9ms`）；把 hold 改为 `1ms` 的临时副本产生与 Windows **完全相同**的失败（快写者冲突，期望 0 实际 1）。这证明失败取决于“快写者启动是否落在 hold 窗口内”，不是协议分支差异。
- 建议：测试改为文件屏障（慢写者停在领取前，快写者完成后释放），或断言不变量“恰好一个成功、另一个 `revision-conflict`”，而不是固定断言快写者胜出。该修改是测试确定性修复，不改变运行时；本轮 RC 冻结未改动测试。

## 8. 裁决与下一步

**裁决：① 软件发布 `BLOCKED`；② 实验消费合格；③ 生产消费不合格；④ 正式 Managed `NOT_QUALIFIED`（2026-12-12 用户批准的四级口径）。**

按 [D4/D5 验收合同](../V0.3.12-D4-D5-ACCEPTANCE-CONTRACT.md)，“严禁在 D4/D5 通过前发布 `v0.3.12`”仍然有效。当前 ① 的差距不是 DeepStack 运行时缺陷，而是 D4/D5 证据未齐：

1. 补 local/轻量模型层的 T1/T2/T3 × 两路径对照（同一 `(taskCategory, modelTier)` 使用同一 `modelId`）。当前 lab 的本地 GPU 端点 `10.30.51.12:8350/8352` 无监听、`.92` 访问超时；GPU-VM 主机在线但模型服务未启动。启动外部 GPU 模型服务不属于 DeepStack 权限，本轮未执行，也未用云模型冒充 local。
2. 由 OPS 控制侧生成符合 `metrics-schema.json` 的 D4/D5 记录，补齐 T3 `t3Recovery` 四个必填字段。R5 `t3-phase.json` 不含这些字段；`fdSweep: none` 不是 `openWriteFdCountAfterStop` 的整数计数。需要新的 T3 运行或控制侧插桩，不能事后构造 PASS。
3. 生产 trust root/撤销/签发密钥、`.90` authority、正式账本、`.93` Reviewer 与部署级回滚/重升级属于 ③④ 资格，不阻塞 ① 软件发布；但在 ③④ 通过前，不得把 lab `formalAcceptance` 写成生产接收，不得默认开启 Managed。
4. 若生产使用 `offline-strict`，补一次真实模型任务的该档实测。
5. 完成上述 D4/D5 条件后，再 bump 六份版本清单、Marketplace、`evals/hosts.json` 证据边界与 CHANGELOG，重算 build manifest/K01–K04 证据，跑 exact-SHA 四平台 CI 与独立复审。

**不采纳的捷径**：不把 R5 六组实验直接等同 D4/D5 正式验收；不把 lab 信任根 `formal=true` 写成生产接收；不为了发布把 `verifiedAtCurrentVersion` 继续标在 `0.3.11`；不恢复 C/D 研究组的默认策略；不用重跑成功掩盖测试时序问题。

## 9. 证据入口

- OPS `docs/JOINT-FINAL-20261209-R5.md`、`docs/JOINT-FINAL-20261210-R4FIX.md`
- OPS `srv/aios/governance/evidence/joint-20261209-r5/TRUSTED.json`（171 文件签名包）
- OPS `srv/aios/governance/evidence/finalfix-20261210/TRUSTED.json`（59 文件签名包）
- OPS `srv/aios/governance/evidence/production-admission-20261210/README.md`
- DeepStack `docs/V0.3.12-D4-D5-ACCEPTANCE-CONTRACT.md`、`docs/V0.3.12-D3-CROSS-REPO-CONTRACT.md`、`evals/hosts.json`
- DeepStack CI `47992468266`；本机 `node scripts/verify.mjs` 与 `node --test tests/*.test.mjs` 在 `2e20cf1` 上 31/31、389/389
- PR #29 `4fc394b`：run `48807111201`（push）/`48807247767`（pull_request，Windows 首轮抖动后重跑通过）
- PR #29 更新提交 `6b37a8d`：run `48901886026`（push）/`48901890208`（pull_request），四平台全 success
- Windows 失败日志：job `150060834512`（`gh api repos/LY-AIOS/deepstack/actions/jobs/150060834512/logs`）
