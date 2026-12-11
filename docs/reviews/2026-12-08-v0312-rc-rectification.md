# v0.3.12 RC 有界整改与独立复审记录

> 日期：2026-12-08  
> 基线：`bb1adaf`（origin/main）  
> 分支：`fix/v0312-rc-rectification`  
> 被测代码提交：`afe4b8e`（运行时闭包）  
> 证据提交：`f02fe53`（仅证据 JSON）  
> 状态：RC 冻结候选；**未打 Tag、未创建 Release**；发布准入仍 HOLD

## 1. 范围

只做用户指定的七项有界整改，不新增功能、不改冻结协议语义：

1. `user_bash` 异常 fail-closed。
2. `formal` 接收完整身份/任务/attempt/候选 SHA/tree/CI/验收绑定。
3. 跨重启撤销水位的外部持久化归属。
4. 信任根、祖先路径、属主与实际执行身份要求。
5. 安装器 Git 探查超时与 UNKNOWN/NOT_GIT 区分。
6. 反例证据保留原始基线并绑定实际复验候选 SHA/tree/构建摘要。
7. MEMORY.md 既有条目来源核验（不视为项目权威、不删改原条目）。

## 2. 实现要点

| 文件 | 变更 |
|---|---|
| `extensions/deepstack-pi/index.js` | `user_bash` 整体 try/catch，异常返回 `exitCode:126` 并标记 `user-bash-exception`；状态暴露 `managedRevocationEpoch` |
| `lib/managed-auth.mjs` | formal 必填 candidateTreeSha、envelope head/package、双方 authorityId/kind/packageId/hostSessionId/revocationEpoch、CI tree/project、验收门 tree/task/attempt/project；lab 保持宽松；real/euid 双检 |
| `lib/build-manifest.mjs` | `resolveExecutionIdentity`；real/euid 任一为 root 均拒绝；realUid 缺失拒绝；euid 用于属主/写权限/audience；按真实进程身份恢复内核 `W_OK` 探针 |
| `lib/git-probe.mjs` | 30s 超时；GIT/NOT_GIT/UNKNOWN 三态；`LC_ALL=C`；缺失 source root 单独 UNKNOWN |
| `extensions/deepstack-pi/install.mjs` | pinned 拒绝 UNKNOWN；dev-link 记录 UNKNOWN 但不误判 drift |
| `docs/PI-EXTENSION.md` | 新增 Managed 信任边界 §7：trust root/祖先/属主、执行身份、跨重启水位、formal 绑定；注明 `access(2)` 的 real-UID 语义限制 |
| `docs/evidence/v0.3.12-d4-d5/reproduce-k01-k04-counterexamples.mjs` | `reverifiedCandidate` 绑定最近一次运行时闭包提交 SHA/tree/manifest；拒绝 dirty；重复生成字节稳定；闭包路径复用 `lib/build-manifest.mjs` 常量 |
| `tests/*` | 异常注入、formal 缺字段/不一致、real/euid root、realUid null、受控 W_OK 探针、Git 三态、dev-link、已提交证据校验 |
| `.github/workflows/validate.yml` | `fetch-depth: 0`，确保 committed-evidence 测试能解析闭包候选提交 |

## 3. 真实宿主验证（P2-1）

Pi 1.8.0 RPC，注入 `user_bash` 处理器抛错：

```text
{"id":"probe-4","type":"response","command":"bash","success":true,"data":{
  "output":"[DeepStack] Fail-closed user_bash error: DS_PROBE_THROW",
  "exitCode":126,"cancelled":false,"truncated":false
}}
marker file created: NO
status: DS[OBS] ... | BLK:1 | DEGRADED(user-bash-exception)
```

- 裸抛异常的对照扩展在 Pi RPC 返回 `success:false`，同样不执行命令。
- Pi interactive 源码在 `emitUserBash` 外层 catch 后直接 `return`，不回退本地执行。
- 因此宿主本身不把异常当放行；扩展仍显式返回 126，避免依赖宿主差异。

## 4. 门禁

- `node scripts/verify.mjs` → exit 0
- `node --test tests/*.test.mjs` → **389/389 pass**
- `node scripts/check-plugin.mjs` → `OK plugin manifests=3 skills=14 route_cases=10`
- `node scripts/offline-bench.mjs --markdown` → exit 0
- K01–K04 → exit 0；证据绑定 `afe4b8e` / tree `7469326f…` / manifest `2e2d217f…` / 61 artifacts；证据提交 `f02fe53`
- committed-evidence 测试在 full-history clone 上通过；default depth-1 clone 会因缺历史失败，故 CI 使用 `fetch-depth: 0`
- `git diff --check` → exit 0

## 5. 独立复审

- 初次复审（零上下文共享）：**REQUEST-CHANGES**，1×P1（Managed 的 `fs.access(W_OK)` 被注入标志整体跳过）+ 2×P2（dev-link UNKNOWN 被过度拒绝、已提交证据无自动校验）。
- 修复后 delta 复审：**APPROVE-WITH-COMMENTS**，无 P0/P1；确认 P1/P2 已修复、证据双克隆字节一致、formal/lab 矩阵通过。
- 复审剩余 P2（P1 修复无仓库内单测）已在本提交补齐：`realUid=null`、受控 `W_OK` 探针、managed 风格身份传播。
- 复审 P3 已处理/记录：`access(2)` real-UID 语义写入文档；闭包路径改为复用常量；dirty 检查不覆盖 ignored 文件（当前仓库无 `.gitignore`）。
- 残余风险：ACL/root 真实文件场景未本地构造（用受控 fs 探针验证分支）；既有 `lstat→readFile` TOCTOU 非本轮引入；Windows exact-SHA CI 待验证。

## 6. 发布准入

- **HOLD**：AIOS-OPS D（两档网络隔离）与 E（externalAcceptance 生产接线）未完成；观察到 AIOS-OPS 已在 `feat/joint-rectification-20261208` 分支做未提交整改，不能视为完成。
- 真实 Linux D4/D5 T1/T2/T3 联合验收仍 BLOCKED。
- 版本 bump（6 份清单 + Marketplace + hosts.json 证据边界 + CHANGELOG）按 brief 延后到最终发布候选形成时；bump 后必须重算 manifest/证据并重跑 exact-SHA CI。
- 未打 Tag、未创建 Release；`v0.3.11` 仍为 Latest。

### 2026-12-11/12 对账补充

AIOS-OPS `main@311e5708` 已提供 R5 六组实验与签名证据，A–E 已从“未实现”推进为“代码/实验已落地、生产未接收”。发布准入仍为 **HOLD**，阻塞项为：缺 local/轻量模型层、缺 schema 合格的 D4/D5 指标与 T3 `t3Recovery` 字段。生产 trust root/`.90` authority/正式账本/`.93` Reviewer 属于生产运行资格，不是软件发布的 D4/D5 门禁；但生产资格通过前不得默认开启 Managed，也不得把 lab 接收写成生产接收。详见 [v0.3.12 发布资格对账](2026-12-11-v0312-release-qualification.md)。Windows `goal-state` 并发测试抖动已复核为测试时序假设过强，不是运行时缺陷；结论与复现见同一文档 §7。
