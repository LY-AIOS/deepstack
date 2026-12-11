# v0.3.12 发布资格对账与裁决（2026-12-11）

> 范围：只读核验 AIOS-OPS `main@311e5708` 的 R5/R4-FIX 证据，复核 DeepStack `main@2e20cf1` 的发布合同与宿主证据边界。  
> 结论：**DeepStack 软件发布 `BLOCKED`；OPS 固定版本消费仅实验资格；正式 Managed 生产运行 `NOT_QUALIFIED`。**  
> 边界：未打 Tag、未创建 Release、未合并研究分支、未修改运行时、未启用正式 Managed。

## 1. 三种资格分开裁决

| 资格 | 裁决 | 依据 |
|---|---|---|
| DeepStack 软件发布资格（GitHub Release） | **BLOCKED** | 发布合同要求 D4/D5 正式验收通过；当前只有隔离实验验收，缺 local/轻量模型层、D4/D5 指标与 T3 `t3Recovery` 证据、生产信任根/生产接收 |
| OPS 固定版本消费资格（pin `2e20cf1`） | **仅实验/隔离环境合格** | 61 文件运行时 manifest `2e2d217f…3735` 与 CI `47992468266` 可复核；R5 在 lab 信任根下六组 `ACCEPTED`；生产 `.90` 仍为 0.3.8，生产 trust root 不存在 |
| 正式 Managed 生产运行资格 | **NOT_QUALIFIED** | 生产 trust/revocation/密钥、`.90` authority、`.93` Reviewer、正式账本、部署级回滚/重升级均未建立；`offline-strict` 未跑真实模型任务 |

## 2. A–E 跨仓缺口对账

OPS `main@311e5708` 已在代码级实现 A–E，并有隔离实验证据；这不等于生产接收。

| 项 | 代码/实验状态 | 证据 | 生产边界 |
|---|---|---|---|
| A Landlock `REFER` 与 ABI 自适配 | 已修正为 `0x2000`，按 ABI 裁剪高位 | `home/ubuntu/dev/work/ops05/aios-landlock-wrap.go`；`test-r3-landlock-probes.py`；早期 P0-A ALL GREEN | 部署二进制与生产内核探针未在 `.90` 当前代次重跑 |
| B fail-closed 撤销/清理 | 7 步撤销、`releasePending`、SIGTERM 不响应/UNKNOWN 不确认 | `test-r3-gate-revoke-probes.py` G1–G7；R4-FIX §12.3/§13.1；`.92` drill 37/37 | `.90` 仍运行旧控制面，未切换 |
| C `setfacl` 探测/无静默放行 | `require_acl` 缺依赖硬 `BLOCKED`；G7 反例 | `usr/local/sbin/aios-lease-gate.sh`；G5/G7 探针 | `.90` 现役脚本仍为旧版本 |
| D 两档网络隔离 | `offline-strict` 无 veth、拒绝 api-port；`managed-llm-egress` 仅放行批准出口 | `aios-managed-launch`、`test-p0d-netns.py`、`test-j2-isolation.py`；R5 真实模型任务走 `managed-llm-egress` | `offline-strict` **未跑真实模型任务**；生产出口策略未切换 |
| E Ed25519 签发/撤销/水位/接收消费 | `ds-bridge.mjs`/`ds_authority.py` 接入 `evaluateExternalAcceptancePolicy`；formal 必填与 fail-closed 反例 | R5 `gate.json` formal `true`、`policyEvidenceBinding=true`；`test-p0e-e2e-managed.py` | 生产 trust root、签发密钥、正式账本均不存在；lab 信任包明确 `notProductionAcceptance=true` |

**结论**：R5/R4-FIX 可以证明“Managed 代码路径在隔离实验环境可工作”，不能证明“生产信任根/生产部署已接收”。旧文档“A–E 0/5 OPEN”已过时；把它改写为“代码/实验已落地、生产未接收”。

## 3. J1/J2/J3 真实性与候选绑定

| 项 | 复核结果 |
|---|---|
| R5 证据包 | `joint-20261209-r5`：Ed25519 签名 + 171 文件哈希 **PASS**，candidate `63a99a5`，taskCiRuns 6 |
| R4-FIX 证据包 | `finalfix-20261210` 59 文件、`finalfix-closeout-signed-20261210` 66 文件、`finalfix-closeout-r2-signed-20261210` 14 文件，均 **PASS signature+files**；公钥 sha256 `43455f…947f` 与文档一致 |
| 候选 SHA | `63a99a5`、`cd03709`、`e6bf148`、`afac649`、`36418df`、`663e616`、`9b432b8`、`311e5708` 均在 OPS `main` 历史中可 `git cat-file` 验证 |
| OPS CI | `63a99a5` push/PR `48359285910`/`48359307599` success；`cd03709` `48441398627`/`48441409177` success；`e6bf148` `48461780029`/`48461787839` success；`afac649` `48486698577`/`48486706770` success；合并后 `663e616` `48492581199`、`9b432b8` `48493675312`、`311e570` `48496057960` success |
| 任务候选 CI | 六组 `48351139882`/`48351218530`/`48352799525`/`48352807730`/`48354394647`/`48355878478` 全 success；T1 两路径 `48428378269`/`48429220623` success；head/tree 与 R5 清单一致 |
| DeepStack CI | `2e20cf1` run `47992468266` success |
| J1 | `j1-formal-binding`、`test-j1-grant-layout.py` 全绿；grant 目录越界/旧布局/符号链接祖先均拒绝 |
| J2 | `test-j2-isolation.py` ALL GREEN；Managed host 有 Extension、7 个 `DEEPSTACK_*`、`packages=["/srv/ds-pin"]`，Traditional 无 Extension、`DEEPSTACK_*` 0、`packages=[]`；两路径同 uid、独立 netns |
| J3 | 六组 T1/T2/T3 × Managed/Traditional 验收门均 `ACCEPTED`；T3 attempt 1 在编辑中撤销、attempt 2 新 host/新 netns/新 grant；R5 记录 attempt 1 撤销后 grant 重放被拒 `task-attempt-revoked` |

**保留限制**：T3 Managed attempt 2 执行器 usage 未保留（宿主 home 清理）；R5 的 `notProductionAcceptance=true`；`offline-strict` 未跑真实模型；`.93` 跨机 Reviewer 未实现。

## 4. D4/D5 正式验收条件清单

| 合同条件 | 状态 | 证据/缺口 |
|---|---|---|
| D3-R1 + K01–K04 收口 | 通过 | DeepStack `2e20cf1`；verify 31/31、tests 389/389；K01–K04 证据在库 |
| A–E 完成并通过联调 | **部分通过** | 代码/实验已落地；生产信任根与生产接收未建立 |
| T1/T2/T3 两路径真实 LLM | 通过（实验） | R5 六组，均 `ACCEPTED`；任务候选 exact-SHA CI 6/6 |
| 代表性模型覆盖 local + strong-coding | **未通过** | R5 全部使用 `group/gm`；无 local/轻量模型层 |
| 指标 schema（Token/耗时/工具/Git/人工介入） | **未通过** | 未提交符合 `metrics-schema.json` 的 D4/D5 指标文件；R5 产物是运行记录，不是 D4/D5 验收指标 |
| T3 `t3Recovery` 必填字段 | **未通过** | 未见 `openWriteFdCountAfterStop`、`handoffRecordedBeforeLeaseRelease`、`writerLeaseReleasedBeforeRedispatch`、`freshLeaseAcquiredForRedispatch` 的合格记录 |
| 正式 `formalAcceptance` + 生产信任 | **未通过** | R5 在 lab 信任根下 formal `true`，但包声明 `notProductionAcceptance=true`；生产 trust root/keys 不存在 |
| 生产部署/接收 | **未通过** | `.90` 仍为 0.3.8 与旧控制面；`.93` Reviewer 未准备；正式账本未写 |
| 发布前 D4/D5 通过 | **未满足** | 因此 `v0.3.12` 发布保持 `BLOCKED` |

## 5. 宿主证据边界

- `evals/hosts.json` 的 `currentPluginVersion` 仍为 `0.3.11`；`pi-agent`、`pi-web` 为 `PARTIAL_CURRENT@0.3.11`，其余宿主 `HISTORICAL_ONLY`。
- 目前没有 `0.3.12` 的当前版本宿主观察。若直接 bump 到 `0.3.12`，按 `check-plugin.mjs` 规则必须把 `verifiedAtCurrentVersion` 降为 `false`，或补做 0.3.12 实机观察；不能把 0.3.11 的 PARTIAL_CURRENT 继承给 0.3.12。
- 这不阻塞软件发布本身的价值判断，但发布说明必须如实写明宿主证据时效；不得宣称 0.3.12 已获得当前版本实机验证。

## 6. 裁决与下一步

**裁决：`BLOCKED`。**

按现有 [D4/D5 验收合同](../V0.3.12-D4-D5-ACCEPTANCE-CONTRACT.md)，“严禁在 D4/D5 通过前发布 `v0.3.12`”仍然有效。当前差距不是 DeepStack 运行时缺陷，而是外部验收证据的生产化：

1. 补 local/轻量模型层的 T1/T2/T3 × 两路径对照（同一 `(taskCategory, modelTier)` 使用同一 `modelId`）。
2. 由 OPS 控制侧生成符合 `metrics-schema.json` 的 D4/D5 记录，补齐 T3 `t3Recovery` 四个必填字段。
3. 建立生产 trust root/撤销/签发密钥，完成 `.90` authority、正式账本、`.93` Reviewer 与部署级回滚/重升级演练；在此之前不得把 lab `formalAcceptance` 写成生产接收。
4. 若生产使用 `offline-strict`，补一次真实模型任务的该档实测。
5. 完成上述条件后，再 bump 六份版本清单、Marketplace、`evals/hosts.json` 证据边界与 CHANGELOG，重算 build manifest/K01–K04 证据，跑 exact-SHA 四平台 CI 与独立复审。

**不采纳的捷径**：不把 R5 六组实验直接等同 D4/D5 正式验收；不把 lab 信任根 `formal=true` 写成生产 `formalAcceptance`；不为了发布把 `verifiedAtCurrentVersion` 继续标在 `0.3.11`；不恢复 C/D 研究组的默认策略。

## 7. 证据入口

- OPS `docs/JOINT-FINAL-20261209-R5.md`、`docs/JOINT-FINAL-20261210-R4FIX.md`
- OPS `srv/aios/governance/evidence/joint-20261209-r5/TRUSTED.json`（171 文件签名包）
- OPS `srv/aios/governance/evidence/finalfix-20261210/TRUSTED.json`（59 文件签名包）
- OPS `srv/aios/governance/evidence/production-admission-20261210/README.md`
- DeepStack `docs/V0.3.12-D4-D5-ACCEPTANCE-CONTRACT.md`、`docs/V0.3.12-D3-CROSS-REPO-CONTRACT.md`、`evals/hosts.json`
- DeepStack CI `47992468266`；本机 `node scripts/verify.mjs` 与 `node --test tests/*.test.mjs` 在 `2e20cf1` 上 31/31、389/389
