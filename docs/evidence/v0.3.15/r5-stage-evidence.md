# v0.3.15 R5 — 发布候选独立验证、兼容与回滚

- 发布候选提交：`d5152b73e3cfe6177431cae85041f70b16c12dc6`（tree `c16fbc1aec83692a9e91b6c5127669d57b5de658`；代码/清单/测试在 `e05f41d`，本提交仅修正 R5 证据探测脚本）
- 版本提交：`fea841d`（清单与 fallback 统一升至 `0.3.15`，`evals/hosts.json` boundary=0.3.15）
- 证据文件：`docs/evidence/v0.3.15/r5-host-artifact-install.json`、`r5-release-artifact.json`
- 状态：**RELEASE_CANDIDATE_READY（发布候选）**；npm 发布、GitHub Release、OPS 生产切换均未执行且需单独授权。

## 1. 实际制品

- 构建：`node docs/evidence/v0.3.15/run-r5-artifact-install.mjs` 从干净 commit `d5152b7` 执行真实 `npm pack`（保留副本路径记录于 JSON `artifact.keptPath`，默认 `/var/folders/.../deepstack-r5-candidate/ly-aios-deepstack-0.3.15.tgz`）。
- 制品：`ly-aios-deepstack-0.3.15.tgz`，**457921 bytes**，SHA-256 `91b962f2ebf730e51092957dde0f7f0b6593676a0ba6e0ba3082a91f38c146c2`。
- 制品门禁：`node scripts/release-artifact.mjs --tgz <候选 tgz> --out docs/evidence/v0.3.15/r5-release-artifact.json` → **ok=true，8/8 checks**（check-plugin、skill-doc-references、piweb-extension-and-skills、minimax-code-staging、cli-entries、artifact-contents、secret-scan、dependency-closure），140 个解包文件 / 1686908 bytes；完整逐文件哈希见 JSON。
- 制品内容不含验收矩阵 `evals/v0315-acceptance.json`（`package.json` files 排除），避免制品哈希与验收证据自引用；其余运行时 `evals/*.json` 随包。`workingTreeClean=true`。

## 2. 三宿主真实制品安装、升级、回滚与卸载（AC-14 / AC-15）

脚本：`node docs/evidence/v0.3.15/run-r5-artifact-install.mjs` → **PASS**（三宿主全部 ok=true）。
基线：真实 v0.3.14 制品由 git baseline `9322223b0b0ca0da4fc26002e008428156be72ae` 重建 `ly-aios-deepstack-0.3.14.tgz`；候选为上述 0.3.15 tarball。所有流程使用解包后的制品与制品自带 CLI（`scripts/deepstack.mjs`），在独立临时 HOME/agentDir 中执行，未触碰任何真实宿主生产 profile。

| 目标宿主 | 基线 0.3.14 安装 | 升级 0.3.15（状态+文件清单） | 回滚 0.3.14 | 再次升级 0.3.15 + 真实宿主加载 | 卸载与保留 |
|---|---|---|---|---|---|
| Pi CLI 1.10.0（JSON `hosts.pi.hostVersion`） | v0.3.14 旧 opt-in `install.mjs` 安装成功 | 0.3.15 / manifest 0.3.15 / 备份在 `.deepstack-pi.previous`（不在 extensions 发现路径） | restoredVersion 0.3.14 / status 0.3.14 / manifest 0.3.14 | 真实 Pi CLI RPC `get_commands`：4 扩展命令（deepstack、deepstack-batch、deepstack-rollback-check、deepstack-status）、14 个 Skills、`skill:deepstack` 存在 | 卸载后 `NOT_INSTALLED`、target 删除、无关 sentinel 保留 |
| Pi-Web 0.22.2（JSON `hosts.piWeb.hostVersion`） | v0.3.14 旧 opt-in `install.mjs` 安装成功 | 同上（共享 Pi 扩展路径） | 同上 | 真实 Pi-Web server：`get_commands` 4 扩展命令 + `/api/skills` 14 项且 deepstack 来自 agentDir | 同上 |
| MiniMax Code CLI 0.8.8（JSON `hosts.mcode.hostVersion`） | 真实 0.3.14 baseline 制品经候选 CLI 安装（旧 0.3.14 无统一 CLI） | 0.3.15 / manifest 0.3.15 / 备份 `.deepstack.previous` | restoredVersion 0.3.14 / status 0.3.14 / manifest 0.3.14 | 真实 `mcode plugin list --json`：`deepstack-console@local` 0.3.15、enabled、14 skills、1 MCP | 卸载后 `NOT_INSTALLED`、target 删除、sentinel 保留 |

要点：
- Pi 家族基线使用真实 v0.3.14 旧 `extensions/deepstack-pi/install.mjs`（与统一安装器共用 `managedBy=deepstack-pi-installer` 标记），验证真实旧安装 → 0.3.15 升级 → 回滚 → 升级链路。
- MCode v0.3.14 发布物早于 R1 统一 CLI；真实基线制品由候选 CLI 安装以建立 0.3.14 managed target，再执行升级/回滚。未带统一 managed 标记的 MCode 历史手工安装需显式重装/`--force` 迁移，作为 residual 记录。
- 卸载保留 agentDir 中无关用户文件（sentinel）；所有角色 token/模型凭据未写入证据。

## 3. 兼容性（AC-13）

- 新测试：`tests/v0313-r3-final.test.mjs` 中 `R5 compatibility: v0.3.14 workbench/bridge/envelope state reads unchanged under 0.3.15`（1/1 PASS）：0.3.14 形状的 `bridge-session.json`、`workbench-prefs.json`（advisorMode/locale/viewMode/controlProvider/connectors）、envelopes（task.json + 1.dispatched + 1.terminal）、`review-evidence.json`、legacy `bridge-requests.json` 在 0.3.15 读取语义不变，无强制迁移。
- 既有兼容/迁移测试回归通过：`tests/installer.test.mjs`（含 0.3.14↔0.3.15 升级/回滚/跨版本资源、owned-only 卸载、活跃任务/本地修改保护）、`tests/effective-config.test.mjs`、`tests/host-acceptance.test.mjs`、`tests/state-projection.test.mjs`、`tests/host-capability-evidence.test.mjs`。
- 协议 schema/锁/账本/Writer Lease 语义未变；已批准消费者边界沿用 `docs/COMPATIBILITY.md`；未触碰生产 OPS/已批准消费者生产实例。
- 真实制品的旧 0.3.14 Pi opt-in 安装 → 0.3.15 升级/回滚见上节。

## 4. 回滚与安全反例（AC-14）

- 回滚：三宿主均从 0.3.15 回滚到 0.3.14（target 与 agentDir owned resources 恢复），再次升级 0.3.15 后卸载；备份位于 agentDir 根（`.deepstack-pi.previous` / `.deepstack.previous`），不在 `extensions/`/`plugins/` 发现路径。
- 安全/原子失败恢复：沿既有 `installer.test.mjs`（mid-stage 失败恢复、unmanaged/symlink/篡改 marker/路径穿越拒绝、本地修改需 force、活跃锁/任务保护）与 `security-audit.test.mjs`（零外部依赖、零隐藏网络、无动态执行/shell=true）。
- 真实宿主加载仅做确定性命令/技能/插件发现；真实模型任务与跨机控制见 R2/R4 证据，不重复消耗模型。Pi CLI 探测仅把非密钥 `models.json` 复制进临时隔离 profile（不复制 `auth.json`，临时目录结束即删）；Pi-Web 探测同时隔离 `HOME` 与 `PI_CODING_AGENT_DIR`。

## 5. 门禁与 CI

- 本地最终门禁（在 R5 证据/验收提交后的最终 HEAD 复跑）：`node scripts/verify.mjs` 31/31；`node --test tests/*.test.mjs` **573/573**；`node scripts/release-artifact.mjs` **9/9**；`node --test tests/d4-d5-kit.test.mjs` 4/4（K01 闭包已重绑）。
- GitHub Actions：待最终推送后在最终 HEAD 上运行 `validate`，实际 run URL/结论记录于 Issue #45 评论；在运行通过前不得宣称 CI 已完成（旧 c8af40e 运行中 macOS 作业为 GitHub runner 未启动即 cancelled，steps 为空，不视为代码失败或通过）。
- 独立 Reviewer：见 `evals/v0315-acceptance.json` 的 `independentReview` 与下方复核记录（待复核后回填）。

## 6. Residual

- 未发布 npm/GitHub Release、未切换生产 OPS；正式发布与生产切换需单独授权。
- MCode 旧式无统一标记的手工安装迁移、以及 v0.3.14 以全局 `npm install -g` 安装 Pi-Web（非 agentDir profile）路径未自动化验证，记录为兼容 residual。
- 运行 `npm pack` 依赖本机 npm；Artifact 为本地构建候选（记录哈希与逐文件清单），不是已发布 registry 产物。
- R1–R4 的真实实验室/模型证据绑定各自阶段候选（未在版本号升级后重复 vm80 实验室）；R5 通过全量离线回归、真实制品三宿主生命周期与真实宿主加载验证版本升级未破坏行为。