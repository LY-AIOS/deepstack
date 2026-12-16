# v0.3.15 R5 — 发布候选独立验证、兼容与回滚

- 最终审核候选：`d2154af1df7675def61036fac4105eb348c91dcc`（tree `ab3e119f3394fd6a68f52b3ec069e789b311c18f`；GitHub Actions 4/4 success，见第 5 节）
- 制品构建等价提交：`d5152b73e3cfe6177431cae85041f70b16c12dc6`（tree `c16fbc1aec83692a9e91b6c5127669d57b5de658`）；`d2154af` 相对 `d5152b7` 仅重生成 R5 证据文件，独立重跑 `npm pack` 制品哈希/字节/文件数完全一致。`r5-host-artifact-install.json` 已在 `d2154af` 干净树重跑并绑定 `d2154af/ab3e119`。
- 版本提交：`fea841d`（清单与 fallback 统一升至 `0.3.15`，`evals/hosts.json` boundary=0.3.15）；兼容测试与制品排除：`e05f41d`。
- 证据文件：`docs/evidence/v0.3.15/r5-host-artifact-install.json`、`r5-release-artifact.json`
- 状态：**RELEASE_CANDIDATE_READY（发布候选）**；npm 发布、GitHub Release、OPS 生产切换均未执行且需单独授权。
- 说明：本文件、`r5-host-artifact-install.json` 与 `evals/v0315-acceptance.json` 的复核回填均不进入 npm 制品（`docs/evidence/` 与验收矩阵不在 `package.json` files 范围），不改变制品哈希。

## 1. 实际制品

- 构建：`node docs/evidence/v0.3.15/run-r5-artifact-install.mjs` 从干净候选 `d2154af` 执行真实 `npm pack`（保留副本路径记录于 JSON `artifact.keptPath`，默认 `/var/folders/.../deepstack-r5-candidate/ly-aios-deepstack-0.3.15.tgz`）。
- 制品：`ly-aios-deepstack-0.3.15.tgz`，**457921 bytes**，SHA-256 `91b962f2ebf730e51092957dde0f7f0b6593676a0ba6e0ba3082a91f38c146c2`。
- 制品门禁：`node scripts/release-artifact.mjs --tgz <候选 tgz> --out docs/evidence/v0.3.15/r5-release-artifact.json` → **ok=true，8/8 checks**（check-plugin、skill-doc-references、piweb-extension-and-skills、minimax-code-staging、cli-entries、artifact-contents、secret-scan、dependency-closure），140 个解包文件 / 1686908 bytes；完整逐文件哈希见 JSON。默认模式（不带 `--tgz`，额外包含 `npm-pack` 检查）为 **9/9**；两种模式哈希/字节/文件数一致。
- `r5-release-artifact.json` 输出结构本身不含 `candidateSha/candidateTree` 字段；候选绑定由本文件、验收矩阵以及独立复核在 `d2154af` 重新构建同一制品哈希共同佐证。
- 制品内容不含验收矩阵 `evals/v0315-acceptance.json`（`package.json` files 排除），避免制品哈希与验收证据自引用；其余运行时 `evals/*.json` 随包。`workingTreeClean=true`。

## 2. 三宿主真实制品安装、升级、回滚与卸载（AC-14 / AC-15）

脚本：`node docs/evidence/v0.3.15/run-r5-artifact-install.mjs` → **PASS**（三宿主全部 ok=true，证据绑定 `d2154af/ab3e119`）。
基线：真实 v0.3.14 制品由 git baseline `9322223b0b0ca0da4fc26002e008428156be72ae` 重建 `ly-aios-deepstack-0.3.14.tgz`；候选为上述 0.3.15 tarball。所有流程使用解包后的制品与制品自带 CLI（`scripts/deepstack.mjs`），在独立临时 HOME/agentDir 中执行，未触碰任何真实宿主生产 profile。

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

## 3. 兼容性（AC-13）

- 新测试：`tests/v0313-r3-final.test.mjs` 中 `R5 compatibility: v0.3.14 workbench/bridge/envelope state reads unchanged under 0.3.15`（1/1 PASS）：0.3.14 形状的 `bridge-session.json`、`workbench-prefs.json`（advisorMode/locale/viewMode/controlProvider/connectors）、envelopes（task.json + 1.dispatched + 1.terminal）、`review-evidence.json`、legacy `bridge-requests.json` 在 0.3.15 读取语义不变，无强制迁移。
- 既有兼容/迁移测试回归通过：`tests/installer.test.mjs`（含 0.3.14↔0.3.15 升级/回滚/跨版本资源、owned-only 卸载、本地修改保护）、`tests/effective-config.test.mjs`、`tests/host-acceptance.test.mjs`、`tests/state-projection.test.mjs`、`tests/host-capability-evidence.test.mjs`。
- 协议 schema/锁/账本/Writer Lease 语义未变；已批准消费者边界沿用 `docs/COMPATIBILITY.md`；未触碰生产 OPS/已批准消费者生产实例。
- 真实制品的旧 0.3.14 Pi opt-in 安装 → 0.3.15 升级/回滚见上节。

## 4. 回滚与安全反例（AC-14）

- 回滚：三宿主均从 0.3.15 回滚到 0.3.14（target 与 agentDir owned resources 恢复），再次升级 0.3.15 后卸载；备份位于 agentDir 根（`.deepstack-pi.previous` / `.deepstack.previous`），不在 `extensions/`/`plugins/` 发现路径。
- 安全/原子失败恢复：沿既有 `installer.test.mjs`（mid-stage 失败恢复、unmanaged/symlink/篡改 marker/路径穿越拒绝、本地修改需 force）与 `security-audit.test.mjs`（零外部依赖、零隐藏网络、无动态执行/shell=true）。
- 覆盖边界（如实归因）：活跃任务/Writer Lease 保护主要由 `tests/pi-extension.test.mjs`（R12-05/R12-07）覆盖，`tests/installer.test.mjs` 含 `locksUntouched` 断言；mid-stage 失败恢复显式测试在 `tests/installer.test.mjs`（minimax 升级失败恢复 0.3.14）；Pi 家族升级失败后的 `rolledBackOnFailure` 分支（`scripts/deepstack.mjs`）无显式失败注入测试；安装/升级/回滚/卸载前后仓库 `.git/deepstack` 证据保留（evidence retained）无显式用例，由 installer 仅操作 agentDir 的设计与锁保留测试间接支撑——均记录为 residual。
- 真实宿主加载仅做确定性命令/技能/插件发现；真实模型任务与跨机控制见 R2/R4 证据，不重复消耗模型。

## 5. 门禁与 CI

- 本地最终门禁（在 `d2154af` 及回填提交后复跑）：`node scripts/verify.mjs` **31/31**；`node --test tests/*.test.mjs` **573/573**；`node scripts/release-artifact.mjs` **9/9**（默认含 `npm-pack`；`--tgz` 模式 **8/8**，差异仅 `npm-pack` 检查项）；`node --test tests/d4-d5-kit.test.mjs` 4/4（K01 闭包已重绑）。
- GitHub Actions：run **49820075220**（https://github.com/LY-AIOS/deepstack/actions/runs/49820075220），`headSha=d2154af1df7675def61036fac4105eb348c91dcc`，completed/**success**，4/4 jobs：`validate-windows`、`validate (macos-latest, 20)`、`validate (ubuntu-latest, 20)`、`validate (ubuntu-latest, 22)`。此前 `c8af40e` run 49811631306 的 macOS 作业为 GitHub runner 未启动即 cancelled（runner_name/steps 为空），不计为代码失败或通过。本验收/证据回填提交仅改 `docs/evidence/` 与 `evals/v0315-acceptance.json`（不改变制品哈希），推送后的最终 HEAD CI 运行 URL 记录于 Issue #45 评论及最终汇报。
- 独立 Reviewer：
  - 首轮 FAIL（verifier task `bg_b1605b08-b1ae-4c4e-8043-b813a068ba64`）：P1 候选未推送/CI 未在最终 HEAD 通过却提前声称记录；P2 hostVersion 未机器可读、Pi-Web 探测未隔离 HOME、seedModelProfile 复制 auth.json、验收矩阵未回填。已在 `d5152b7`/`d2154af` 修复并推送。
  - 复评 PASS_WITH_COMMENTS（verifier task `bg_2f195c88-bd74-4c00-b0e8-ccb4e9a07075`，对象 `d2154af`）：P0/P1=0；独立复现制品哈希/140 文件/9/9 checks、重跑三宿主生命周期、verify 31/31、全量 573/573、K01 4/4；P2 记录绑定问题（本节 CI 文本、候选 SHA 绑定、release-artifact JSON 无 SHA 字段）已在本回填提交处理；P3 记录见第 6 节。

## 6. Residual

- 未发布 npm/GitHub Release、未切换生产 OPS；正式发布与生产切换需单独授权。制品为本地构建候选（记录哈希与逐文件清单），不是已发布 registry 产物。
- MCode 旧式无统一标记的手工安装需显式重装/`--force` 迁移；v0.3.14 以全局 `npm install -g` 安装 Pi-Web（非 agentDir profile）路径未自动化验证。
- R1–R4 的真实实验室/模型证据绑定各自阶段候选（未在版本号升级后重复 vm80 实验室）；R5 通过全量离线回归、真实制品三宿主生命周期与真实宿主加载验证版本升级未破坏行为。
- `r5-release-artifact.json` 输出结构不含 `candidateSha/candidateTree`；绑定由阶段证据、验收矩阵与独立重构建佐证。
- Pi CLI 探测复制的 `models.json` 可能包含 provider `apiKey` 字段（仅位于已删除临时 profile，不进入证据/仓库）；未复制 `auth.json`。
- AC-14 覆盖边界：evidence retained 无显式测试；Pi 家族 `rolledBackOnFailure` 无失败注入测试；活跃任务/租约保护主要在 `tests/pi-extension.test.mjs`。
