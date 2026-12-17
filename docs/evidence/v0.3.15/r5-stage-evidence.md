# v0.3.15 R5 — 发布候选独立验证、兼容与回滚（R5-FINAL 整改）

- 最终审核候选：`7c2eccb8725f56b17d3c71438ad3ed7fb129c604`（tree `7738764f89bfc32f9ae8ed091b3e23c579c81ddd`）；R5-FINAL 代码候选 `6ec43e0c6936c20921d0ca73af1b6466031b4c90`（P1-01 Controller SDK 并发幂等、P1-02 审批授权真实性、P1-03 统一安装器可靠性）。
- 此前候选 `d2154af1df7675def61036fac4105eb348c91dcc`（tree `ab3e119f3394fd6a68f52b3ec069e789b311c18f`）为 R5 初版，已被本次 R5-FINAL 整改取代（SUPERSEDED）；其 GitHub Actions run 49820075220 仅对应旧候选，不作为本候选证据。
- 版本提交：`fea841d`（清单与 fallback 统一升至 `0.3.15`，`evals/hosts.json` boundary=0.3.15）；兼容测试与制品排除：`e05f41d`；R5-FINAL 整改代码与测试：`6ec43e0`；K01-K04 证据重绑：`7c2eccb`。
- 证据文件：`docs/evidence/v0.3.15/r5-host-artifact-install.json`、`r5-release-artifact.json`、`docs/evidence/v0.3.12-d4-d5/k01-k04-closure-evidence.json`
- 状态：**RELEASE_CANDIDATE_READY（发布候选）**；npm 发布、GitHub Release、OPS 生产切换均未执行且需单独授权。
- 说明：本文件、`r5-host-artifact-install.json` 与 `evals/v0315-acceptance.json` 的复核回填均不进入 npm 制品（`docs/evidence/` 与验收矩阵不在 `package.json` files 范围），不改变制品哈希。

## 1. 实际制品

- 构建：`node docs/evidence/v0.3.15/run-r5-artifact-install.mjs` 从干净候选 `7c2eccb` 执行真实 `npm pack`（`workingTreeClean=true`；保留副本写入长期目录 `/Users/pwl/code/deepstack-release/v0.3.15/ly-aios-deepstack-0.3.15.tgz`，并生成同目录 `SHA256SUMS`）。
- 制品：`ly-aios-deepstack-0.3.15.tgz`，**465097 bytes**，SHA-256 `97c2946243f9d350ad87d858397119a4caba592aba32e977eb3ed5606f0312aa`。
- 制品门禁：`node scripts/release-artifact.mjs` 默认模式 **9/9 checks**（含 `npm-pack`）；`node scripts/release-artifact.mjs --tgz /Users/pwl/code/deepstack-release/v0.3.15/ly-aios-deepstack-0.3.15.tgz` **8/8 checks**（跳过 `npm-pack`，其余一致）；两种模式 tarball 均为 465097 bytes / 同一 SHA-256，解包 140 个文件 / 1724539 bytes；完整逐文件哈希见 `docs/evidence/v0.3.15/r5-release-artifact.json`。
- `r5-release-artifact.json` 输出结构本身不含 `candidateSha/candidateTree` 字段；候选绑定由本文件、验收矩阵与独立复核在 `7c2eccb` 重新构建同一制品哈希共同佐证。
- 制品内容不含验收矩阵 `evals/v0315-acceptance.json`（`package.json` files 排除），避免制品哈希与验收证据自引用；其余运行时 `evals/*.json` 随包。

## 2. 三宿主真实制品安装、升级、回滚与卸载（AC-14 / AC-15）

脚本：`node docs/evidence/v0.3.15/run-r5-artifact-install.mjs` → **PASS**（三宿主全部 ok=true，证据绑定 `7c2eccb/7738764`）。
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
- R5-FINAL P1-03（统一安装器可靠性）：`lib/installer.mjs` 新增只读 `inspectRepoReadiness`（writer lease/active ops/pending task 锁/未终结或损坏信封）与 `repo-not-checked` fail-closed；`upgrade/rollback/uninstall`（除 `--force-remove`）plan 与 apply 各检查一次 `--repo` readiness；新增事务日志 `.deepstack-installer.txn.json` 与启动前 `recoverPendingTransaction`；备份改原子 staging 交换并校验资源载荷（缺失 fail-closed）；回滚/卸载事务化并在失败时完整 revert（含只读 owned 目录 mode 恢复）；统一 CLI 卸载改走事务式 owned-only 清理。测试 `tests/v0315-r5-final-installer.test.mjs` 17/17：lease/active op/pending task 阻断、安全卸载需 verified repo、force-remove 保留锁/活跃操作/待处理任务/信封/证据、owned-only 卸载保留未拥有资源/备份/仓库证据、pi/pi-web 回滚与升级/卸载真实 POSIX chmod 失败注入完整恢复、备份载荷缺失 fail-closed、中断 upgrade/rollback/uninstall journal 下次 CLI 启动自动恢复、恢复失败阻断变异（Windows 上 POSIX chmod 用例 t.skip）。
- 既有安全反例回归：`tests/installer.test.mjs` 28/28（mid-stage 失败恢复、unmanaged/symlink/篡改 marker/路径穿越拒绝、本地修改需 force、`locksUntouched`）；`tests/pi-extension.test.mjs`（R12-05/R12-07：writer-lease 阻断安全 rollback、force-remove 保留锁、activeOps/EMPTY/CORRUPT/UNKNOWN/pending task locks/active sessions）；`tests/security-audit.test.mjs` 6/6（零外部依赖、零隐藏网络、无动态执行/shell=true）。
- 真实宿主加载仅做确定性命令/技能/插件发现；真实模型任务与跨机控制见 R2/R4 证据，不重复消耗模型。

## 5. 门禁与 CI

- 本地门禁（在 `7c2eccb` 及后续证据提交复跑）：`node scripts/verify.mjs` **31/31**；`node --test tests/*.test.mjs` **600/600**（含新增 `tests/v0315-r5-final.test.mjs` 9/9、`tests/v0315-r5-final-installer.test.mjs` 17/17、`tests/installer.test.mjs` 28/28、`tests/v0315-r4-lab.test.mjs` 10/10）；`node --test tests/d4-d5-kit.test.mjs` 4/4（K01-K04 闭包已重绑）。
- GitHub Actions exact-SHA CI：本整改候选推送后记录的运行编号、headSha、job 结果与 URL 在同一提交后的 `r5-stage-evidence.md` 更新中回填，并同步 Issue #45；推送前不声称任何新 CI 结果。
- 独立 Reviewer：此前 R5 初版两轮（首轮 FAIL `bg_b1605b08-b1ae-4c4e-8043-b813a068ba64`、复评 PASS_WITH_COMMENTS `bg_2f195c88-bd74-4c00-b0e8-ccb4e9a07075`）对象为已被取代的 `d2154af`；R5-FINAL 整改候选的独立复核结论在完成后回填。

## 6. Residual

- 未发布 npm/GitHub Release、未切换生产 OPS；正式发布与生产切换需单独授权。制品为本地构建候选（长期目录记录哈希与逐文件清单），不是已发布 registry 产物。
- 候选制品保留在 `/Users/pwl/code/deepstack-release/v0.3.15/`（`ly-aios-deepstack-0.3.15.tgz` + `SHA256SUMS`）；该目录在工作区外，属于本机交付产物。
- MCode 旧式无统一标记的手工安装需显式重装/`--force` 迁移；v0.3.14 以全局 `npm install -g` 安装 Pi-Web（非 agentDir profile）路径未自动化验证。
- R1–R4 的真实实验室/模型证据绑定各自阶段候选（未在版本号升级后重复 vm80 实验室）；R5 通过全量离线回归、真实制品三宿主生命周期与真实宿主加载验证版本升级未破坏行为；AC-07/AC-08/AC-12 在 `7c2eccb` 以确定性测试复验。
- `r5-release-artifact.json` 输出结构不含 `candidateSha/candidateTree`；绑定由阶段证据、验收矩阵与独立重构建佐证。
- Pi CLI 探测复制的 `models.json` 可能包含 provider `apiKey` 字段（仅位于已删除临时 profile，不进入证据/仓库）；未复制 `auth.json`。
- MCode CLI 隔离前缀位于 `/tmp`，系统清理后需用官方安装脚本重装（0.8.8）才能重跑三宿主生命周期。
- AC-14 覆盖边界（P1-03 已补）：活性任务/租约保护、evidence retained、Pi 家族 `rolledBackOnFailure` 失败注入、中断 journal 恢复均由 `tests/v0315-r5-final-installer.test.mjs`/既有测试显式覆盖；POSIX chmod 失败注入在 Windows 上跳过（`t.skip`），需 POSIX 宿主验证。
