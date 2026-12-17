# v0.3.15 R5 — 发布候选独立验证、兼容与回滚（R5-FINAL 整改）

- 最终审核候选：`6d43d889b807b158e73ec5584d07f0d48eb6b4a1`（tree `c26ef239cfc43d97246ef45ec61d225df9043a8e`）；R5-FINAL 代码候选：`6ec43e0c6936c20921d0ca73af1b6466031b4c90`（P1-01 Controller SDK 并发幂等、P1-02 审批授权真实性、P1-03 统一安装器可靠性）、`d423f4b24898526810b2d06239a664c94f9c7d66`（P2-01 preparing 阶段恢复修复）与 `6d43d88`（P2-02 受管目标 install 拒绝 + 启动恢复 repo readiness 顺序修复）。
- 此前候选 `d2154af1df7675def61036fac4105eb348c91dcc`（tree `ab3e119f3394fd6a68f52b3ec069e789b311c18f`）为 R5 初版，`7c2eccb` 为第一次 R5-FINAL 证据绑定，`a0f9fce` 修复 Windows 测试 ESM file URL 并通过 run 49951407331，`d423f4b`/`9251e7f` 为上一轮 P2-01 收口候选（run 49957650940 8/8），均已被 `6d43d88` 取代（SUPERSEDED）。
- 版本提交：`fea841d`（清单与 fallback 统一升至 `0.3.15`，`evals/hosts.json` boundary=0.3.15）；兼容测试与制品排除：`e05f41d`；K01-K04 证据重绑见后续证据提交。
- 证据文件：`docs/evidence/v0.3.15/r5-host-artifact-install.json`、`r5-release-artifact.json`、`docs/evidence/v0.3.12-d4-d5/k01-k04-closure-evidence.json`
- 状态：**RELEASE_CANDIDATE_READY（发布候选）**；npm 发布、GitHub Release、OPS 生产切换均未执行且需单独授权。
- 说明：本文件、`r5-host-artifact-install.json` 与 `evals/v0315-acceptance.json` 的复核回填均不进入 npm 制品（`docs/evidence/` 与验收矩阵不在 `package.json` files 范围），不改变制品哈希。

## 1. 实际制品

- 构建：`node docs/evidence/v0.3.15/run-r5-artifact-install.mjs` 从干净候选 `6d43d88` 执行真实 `npm pack`（`workingTreeClean=true`；保留副本写入长期目录 `/Users/pwl/code/deepstack-release/v0.3.15/ly-aios-deepstack-0.3.15.tgz`，并生成同目录 `SHA256SUMS`）。
- 制品：`ly-aios-deepstack-0.3.15.tgz`，**465764 bytes**，SHA-256 `c5f3e53ef7aab68b89da092aae8a13aae4a5533f10067de1e39e06efa996f06e`。
- 制品门禁：`node scripts/release-artifact.mjs` 默认模式 **9/9 checks**（含 `npm-pack`）；`node scripts/release-artifact.mjs --tgz /Users/pwl/code/deepstack-release/v0.3.15/ly-aios-deepstack-0.3.15.tgz` **8/8 checks**（跳过 `npm-pack`，其余一致）；两种模式 tarball 均为 465764 bytes / 同一 SHA-256，解包 140 个文件 / 1727584 bytes；完整逐文件哈希见 `docs/evidence/v0.3.15/r5-release-artifact.json`。
- `r5-release-artifact.json` 输出结构本身不含 `candidateSha/candidateTree` 字段；候选绑定由本文件、验收矩阵与独立复核在 `6d43d88` 重新构建同一制品哈希共同佐证。
- 制品内容不含验收矩阵 `evals/v0315-acceptance.json`（`package.json` files 排除），避免制品哈希与验收证据自引用；其余运行时 `evals/*.json` 随包。

## 2. 三宿主真实制品安装、升级、回滚与卸载（AC-14 / AC-15）

脚本：`node docs/evidence/v0.3.15/run-r5-artifact-install.mjs` → **PASS**（三宿主全部 ok=true，证据绑定 `6d43d88/c26ef23`）。
基线：真实 v0.3.14 制品由 git baseline `9322223b0b0ca0da4fc26002e008428156be72ae` 重建 `ly-aios-deepstack-0.3.14.tgz`；候选为上述 0.3.15 tarball。所有流程使用解包后的制品与制品自带 CLI（`scripts/deepstack.mjs`），在独立临时 HOME/agentDir 中执行，未触碰任何真实宿主生产 profile。MCode CLI 0.8.8 由官方公开安装脚本重装至隔离前缀 `/tmp/deepstack-r2-mcode/prefix`（`MCODE_BIN` 指定，非系统级安装；临时目录会被系统清理，重跑前需恢复）。

| 目标宿主 | 基线 0.3.14 安装 | 升级 0.3.15（状态+文件清单） | 回滚 0.3.14 | 再次升级 0.3.15 + 真实宿主加载 | 卸载与保留 |
|---|---|---|---|---|---|
| Pi CLI 1.10.0（JSON `hosts.pi.hostVersion`） | v0.3.14 旧 opt-in `install.mjs` 安装成功 | 0.3.15 / manifest 0.3.15 / 备份在 `.deepstack-pi.previous`（不在 extensions 发现路径） | restoredVersion 0.3.14 / status 0.3.14 / manifest 0.3.14 | 真实 Pi CLI RPC `get_commands`：4 扩展命令（deepstack、deepstack-batch、deepstack-rollback-check、deepstack-status）、14 个 Skills、`skill:deepstack` 存在 | 卸载后 `NOT_INSTALLED`、target 删除、无关 sentinel 保留 |
| Pi-Web 0.22.2（JSON `hosts.piWeb.hostVersion`） | v0.3.14 旧 opt-in `install.mjs` 安装成功 | 同上（共享 Pi 扩展路径） | 同上 | 真实 Pi-Web server：`get_commands` 4 扩展命令 + `/api/skills` 14 项且 deepstack 来自 agentDir | 同上 |
| MiniMax Code CLI 0.8.8（JSON `hosts.mcode.hostVersion`） | 真实 0.3.14 baseline 制品经候选 CLI 安装（旧 0.3.14 无统一 CLI） | 0.3.15 / manifest 0.3.15 / 备份 `.deepstack.previous` | restoredVersion 0.3.14 / status 0.3.14 / manifest 0.3.14 | 真实 `mcode plugin list --json`：`deepstack-console@local` 0.3.15、enabled、14 skills、1 MCP | 卸载后 `NOT_INSTALLED`、target 删除、sentinel 保留 |

要点：
- Pi 家族基线使用真实 v0.3.14 旧 `extensions/deepstack-pi/install.mjs`（与统一安装器共用 `managedBy=deepstack-pi-installer` 标记），验证真实旧安装 → 0.3.15 升级 → 回滚 → 升级链路。
- MCode v0.3.14 发布物早于 R1 统一 CLI；真实基线制品由候选 CLI 安装以建立 0.3.14 managed target，再执行升级/回滚。未带统一 managed 标记的 MCode 历史手工安装需显式重装/`--force` 迁移，作为 residual 记录。
- 探测隔离：Pi CLI 探测只复制 `models.json` 到临时隔离 profile（不复制 `auth.json`；实测本机 `models.json` 可能含 provider `apiKey` 字段，该文件仅存在于临时目录且 `finally` 整目录删除，从未写入证据/仓库/制品）；Pi CLI 与 Pi-Web 探测均设置隔离的 `HOME` 与 `PI_CODING_AGENT_DIR`；MCode 探测使用隔离 `HOME` 与 `mcode plugin list --json`。真实模型轮次见 R2/R4 证据，此处不重复消耗模型。
- 卸载保留 agentDir 中无关用户文件（sentinel）；所有角色 token/模型凭据未写入证据。
- 统一 CLI 卸载已改为事务式 owned-only 清理（不再调用宿主 native uninstall），但仍是 owned-only 语义；安全模式需显式 `--repo` 并通过 readiness 检查，`--force-remove` 保持显式覆盖语义且锁/证据零触碰（由 P1-03 测试验证）。

## 3. 兼容性（AC-13）

- 新测试：`tests/v0313-r3-final.test.mjs` 中 `R5 compatibility: v0.3.14 workbench/bridge/envelope state reads unchanged under 0.3.15`（PASS）：0.3.14 形状的 `bridge-session.json`、`workbench-prefs.json`（advisorMode/locale/viewMode/controlProvider/connectors）、envelopes（task.json + 1.dispatched + 1.terminal）、`review-evidence.json`、legacy `bridge-requests.json` 在 0.3.15 读取语义不变，无强制迁移。
- 既有兼容/迁移测试回归通过：`tests/installer.test.mjs`（28/28：0.3.14↔0.3.15 升级/回滚/跨版本资源、owned-only 卸载、本地修改保护、安全卸载需 `--repo`）、`tests/effective-config.test.mjs`、`tests/host-acceptance.test.mjs`、`tests/state-projection.test.mjs`、`tests/host-capability-evidence.test.mjs`。
- 协议 schema/锁/账本/Writer Lease 语义未变；已批准消费者边界沿用 `docs/COMPATIBILITY.md`；未触碰生产 OPS/已批准消费者生产实例。
- 真实制品的旧 0.3.14 Pi opt-in 安装 → 0.3.15 升级/回滚见上节。

## 4. 回滚与安全反例（AC-14 / AC-07 / AC-12）

- 回滚：三宿主均从 0.3.15 回滚到 0.3.14（target 与 agentDir owned resources 恢复），再次升级 0.3.15 后卸载；备份位于 agentDir 根（`.deepstack-pi.previous` / `.deepstack.previous`），不在 `extensions/`/`plugins/` 发现路径。
- R5-FINAL P1-01（Controller SDK 并发幂等）：每 commandId 跨进程文件锁（`root/locks/<commandId>/owner-*.json`，mkdir 原子创建 + 死亡 pid 回收 + live/远程 fail-closed busy），`submit/reconcile` 全程持锁并在锁内重读记录；冲突返回 `idempotency-conflict` 不覆盖；崩溃遗留 `proposed` 转 `unknown` 不重放写；`reconcile` 绝不调用 `provider.execute`。测试 `tests/v0315-r5-final.test.mjs` 5 个 P1-01 用例（同实例并发、跨实例共享 store、跨进程并发、不同 fingerprint 并发冲突、副作用后 SIGKILL 重放 unknown + reconcile）PASS。
- R5-FINAL P1-02（审批授权真实性）：`createExternalControllerProvider` 暴露 `approvalAuthority`；`submit` 对 stop/takeover 不再信本地 `status==='approved'`，严格校验 action/taskId/attempt/revoked/expires/consumed 并要求 `provider.approvalAuthority === true`，否则 `approval-authority-required` 且不 execute；`recordApproval` 仅记录 `requested`（`approvedBy:null`、`authoritative:false`）。OPS lab transport 声明 `enforcesApprovalAuthority: true`；MCP 只暴露请求语义；Pi 扩展 confirmed stop/takeover 改调 `recordApproval` 不带 `approvedBy`。测试：`tests/v0315-r4-lab.test.mjs` 10/10（新增本地请求被拒、远端 action/attempt 不匹配、过期、撤销、重复消费、approver token 调 execute 401）；`tests/v0315-r5-final.test.mjs` 9/9（含模型声明 approvedBy 仅记录请求、本地篡改非授权、Worker/Advisor 不可冒充、MCP 仅请求）。
- R5-FINAL P1-03（统一安装器可靠性）：`lib/installer.mjs` 新增只读 `inspectRepoReadiness`（writer lease/active ops/pending task 锁/未终结或损坏信封）与 `repo-not-checked` fail-closed；`upgrade/rollback/uninstall`（除 `--force-remove`）plan 与 apply 各检查一次 `--repo` readiness；新增事务日志 `.deepstack-installer.txn.json` 与启动前 `recoverPendingTransaction`；备份改原子 staging 交换并校验资源载荷（缺失 fail-closed）；回滚/卸载事务化并在失败时完整 revert（含只读 owned 目录 mode 恢复）；统一 CLI 卸载改走事务式 owned-only 清理。
- R5-FINAL P2-02（独立复核 residual 收口，代码候选 `6d43d88`）：`buildInstallPlan` 对 managed 目标添加 `managed-target-use-upgrade` blocker，`--force` 不绕过；`buildUpgradePlan` 过滤该 blocker 保持 upgrade 路径不变；统一 `install` 不再直接覆盖已有受管安装（提示使用 `upgrade`），首次安装与 unmanaged 迁移语义保持兼容；覆盖 Pi、Pi-Web、MiniMax Code。
- 启动恢复顺序（独立复核收口，代码候选 `6d43d88`）：`recoverBeforeMutation` 在 `--apply` 且存在 `.deepstack-installer.txn.json` 时先执行 `inspectRepoReadiness(--repo)`；存在活动 Writer、未完成任务/锁或未知状态时以 `recovery-blocked-repo-not-ready` 阻断，不调用 `recoverPendingTransaction`（journal 与宿主状态零变更）；`--force-remove` 保持既有显式覆盖语义。
- R5-FINAL P2-01（独立复核发现并闭环）：preparing 阶段 createBackup 保留旧回滚槽位 `.old-*` 直到 journal 成功写为 `backup-ready` 后才清理；`recoverPendingTransaction` 的 preparing 分支先恢复旧备份槽位（含 `backupAgentDir`）再清理，恢复失败 fail-closed 并保留 journal；无 `--apply` 的 dry-run 不调用恢复、零宿主状态变更（只返回 `recovery.skipped=true`），`install` 各输出分支也输出 `recovery`。新增第 18 个回归测试覆盖：preparing 备份交换后崩溃（含 agent resources）→ dry-run snapshotTree 不变且 journal 保留 → `rollback --apply` 先恢复旧 0.3.14 备份槽位再回滚成功。
- 测试 `tests/v0315-r5-final-installer.test.mjs` 20/20：lease/active op/pending task 阻断、安全卸载需 verified repo、force-remove 保留锁/活跃操作/待处理任务/信封/证据、owned-only 卸载保留未拥有资源/备份/仓库证据、pi/pi-web 回滚与升级/卸载真实 POSIX chmod 失败注入完整恢复、备份载荷缺失 fail-closed、中断 upgrade/rollback/uninstall journal 下次 CLI 启动自动恢复、恢复失败阻断变异、preparing 崩溃保留旧备份与 dry-run 零变更（Windows 上 POSIX chmod 用例 t.skip）；新增 P2-02 受管目标 install 拒绝（pi/pi-web/minimax-code，含/不含 --force，首次安装兼容，upgrade 正常）与恢复顺序门禁（三宿主活动 Writer、未完成任务/锁、未知 writer 状态阻断恢复且 journal/宿主零变更，解除后恢复成功）。
- 既有安全反例回归：`tests/installer.test.mjs` 28/28（mid-stage 失败恢复、unmanaged/symlink/篡改 marker/路径穿越拒绝、本地修改需 force、`locksUntouched`）；`tests/pi-extension.test.mjs`（R12-05/R12-07：writer-lease 阻断安全 rollback、force-remove 保留锁、activeOps/EMPTY/CORRUPT/UNKNOWN/pending task locks/active sessions）；`tests/security-audit.test.mjs` 6/6（零外部依赖、零隐藏网络、无动态执行/shell=true）。
- 真实宿主加载仅做确定性命令/技能/插件发现；真实模型任务与跨机控制见 R2/R4 证据，不重复消耗模型。

## 5. 门禁与 CI

- 本地门禁（在 `6d43d88` 及最终证据提交复跑）：`node scripts/verify.mjs` **31/31**；`node --test tests/*.test.mjs` **603/603**（含 `tests/v0315-r5-final.test.mjs` 9/9、`tests/v0315-r5-final-installer.test.mjs` 20/20、`tests/installer.test.mjs` 28/28、`tests/v0315-r4-lab.test.mjs` 10/10）；`node --test tests/d4-d5-kit.test.mjs` 4/4（K01-K04 闭包已重绑到最终证据候选）。
- GitHub Actions：`a0f9fce` 的 run `49951407331` 4/4 jobs success、`d423f4b/9251e7f` 的 run `49957650940` 8/8 jobs success，均已被 `6d43d88` 取代；`6d43d88` 与最终证据 HEAD 的 exact-SHA CI 运行结果在推送后记录于 PR #46、Issue #45 与最终汇报。
- 独立 Reviewer：
  - 整改复核 verifier task `bg_fa47f649-5bd9-4870-a869-9be3301bb677`（对象 `a0f9fce`）：**PASS_WITH_COMMENTS**，P0/P1=0；发现 P2-01（preparing 崩溃丢旧备份 + dry-run 触发恢复，已修）、P2-02（存量 install 覆盖受管目标缺备份/readiness，属 P1-03 范围外，记录 residual）、P3 记录项。独立运行 verify 31/31、全量 600/600、专项 9/9+17/17+10/10+28/28、制品哈希 465097→（旧）；复核新制品 `a96ba020…` 465511 bytes/140 文件/1726628 bytes、8/8 checks 与条目数一致。
  - 增量复核 verifier task `bg_2ef74469-186d-4976-a45b-f934740f8640`（对象 `d423f4b` diff）：确认 P2-01 已闭环、无新 P0/P1/P2；独立真实 SIGKILL 复现两处崩溃点均恢复旧 0.3.14 备份槽位且 dry-run 不改状态；P2-02 记为 residual 可接受。复核时证据提交尚未完成（当时 verify 30/31、K01 待重绑），本轮证据提交后已复跑通過。
  - 最终增量复核 verifier task `bg_ec6eb07d-9293-48d8-842f-bae16dea4be7`（对象 `6d43d88` diff）：**PASS**，P0/P1/P2=0；独立对照旧提交 `9251e7f` 新增两测试 18/20 失败、修复后 20/20；全量 602/603（仅 K01 待重绑）、verify 30/31（仅 K01 待重绑）；确认 install/upgrade/rollback/uninstall 四处恢复顺序一致、force-remove 保留显式覆盖语义；P3 记录：pending journal 下 install --apply 现需 --repo（安全收紧）、install 遇 pending journal 会先恢复再因 managed-target 阻断。
  - 此前 R5 初版两轮（`bg_b1605b08…` FAIL、`bg_2f195c88…` PASS_WITH_COMMENTS）对象为已被取代的 `d2154af`；历史结论保留在验收矩阵 `independentReview`，当前整改结论见 `rectificationReview`。

## 6. Residual

- 未发布 npm/GitHub Release、未切换生产 OPS；正式发布与生产切换需单独授权。制品为本地构建候选（长期目录记录哈希与逐文件清单），不是已发布 registry 产物。
- 候选制品保留在 `/Users/pwl/code/deepstack-release/v0.3.15/`（`ly-aios-deepstack-0.3.15.tgz` + `SHA256SUMS`）；该目录在工作区外，属于本机交付产物。
- **P2-02（已于 `6d43d88` 关闭）**：统一 `install` 拒绝已有受管目标（`managed-target-use-upgrade`，`--force` 不绕过）并提示使用 `upgrade`；启动恢复路径先通过 repo readiness 安全门，活动 Writer/未完成任务/未知状态不能借恢复变更宿主状态；详见第 4 节测试与验收矩阵 AC-13/14/15。
- 其余 P3（复核记录）：command lock 空目录在 SIGKILL 边界 fail-closed（需手工清理）；busy 分支 replay 既有 proposed 返回 `ok:true` 但 state 为 proposed 且不重复执行；`sweepBackupScratch` 多残留旧目录时按字典序取第一个恢复（单槽正常路径无影响）。
- MCode 旧式无统一标记的手工安装需显式重装/`--force` 迁移；v0.3.14 以全局 `npm install -g` 安装 Pi-Web（非 agentDir profile）路径未自动化验证。
- R1–R4 的真实实验室/模型证据绑定各自阶段候选（未在版本号升级后重复 vm80 实验室）；R5 通过全量离线回归、真实制品三宿主生命周期与真实宿主加载验证版本升级未破坏行为；AC-07/AC-08/AC-12 在 `d423f4b` 以确定性测试复验，P2-02 与恢复顺序在 `6d43d88` 以确定性测试复验。
- `r5-release-artifact.json` 输出结构不含 `candidateSha/candidateTree`；绑定由阶段证据、验收矩阵与独立重构建佐证。
- Pi CLI 探测复制的 `models.json` 可能包含 provider `apiKey` 字段（仅位于已删除临时 profile，不进入证据/仓库）；未复制 `auth.json`。
- MCode CLI 隔离前缀位于 `/tmp`，系统清理后需用官方安装脚本重装（0.8.8）才能重跑三宿主生命周期。
- AC-14 覆盖边界（P1-03 已补）：活性任务/租约保护、evidence retained、Pi 家族 `rolledBackOnFailure` 失败注入、中断 journal 恢复、preparing 崩溃恢复与 dry-run 零变更均由 `tests/v0315-r5-final-installer.test.mjs`/既有测试显式覆盖；POSIX chmod 失败注入在 Windows 上跳过（`t.skip`），需 POSIX 宿主验证。
