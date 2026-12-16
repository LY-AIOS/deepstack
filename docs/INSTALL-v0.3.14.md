# DeepStack v0.3.14 安装说明与制品校验（发布候选）

## 1. 制品信息

- **包名**：`@ly-aios/deepstack`
- **版本**：`0.3.14`
- **Tarball**：`ly-aios-deepstack-0.3.14.tgz`（由 `npm pack` 构建，共 127 文件；以实际门禁记录为准）
- **完整性记录**：`docs/evidence/v0.3.14/release-artifact.json`（tarball SHA-256、逐文件字节数与 SHA-256、全部检查项）
- **宿主加载冒烟记录**：`docs/evidence/v0.3.14/host-artifact-smoke.json`（实际 tarball 的隔离 Pi-Web 0.22.2 安装/扩展加载/Skill 读取与 MiniMax 暂存冒烟；真实模型任务为 `NOT_RUN`，宿主能力保持 `HISTORICAL_ONLY`）
- **发布状态**：候选版本达到 READY_FOR_RELEASE 需以该候选提交上的本地门禁（`verify`、`offline-bench`、`release-artifact`）与四环境 exact-SHA CI 全部通过为准（验收记录见 DeepStack Issue #36 评论）；正式 Tag、GitHub Release 与 `npm publish` 需显式授权后执行，本候选不覆盖 v0.3.13 的历史 Tag 与 Release 附件。

## 2. 校验制品完整性

下载 `ly-aios-deepstack-0.3.14.tgz`、`SHA256SUMS` 与本文档至同一目录后执行：

```bash
shasum -a 256 -c SHA256SUMS
# Linux 也可用：sha256sum -c SHA256SUMS
```

## 3. 解包根自检（必须通过）

```bash
mkdir -p /opt/deepstack-0.3.14
tar -xzf ly-aios-deepstack-0.3.14.tgz -C /opt/deepstack-0.3.14 --strip-components=1
cd /opt/deepstack-0.3.14
node scripts/check-plugin.mjs
# 期望输出：OK plugin manifests=3 skills=14 route_cases=10
```

v0.3.13 正式 tarball 缺少插件清单与 Skill 引用文档，在此步骤会报 12 ERROR（Issue #36）。v0.3.14 的 `files` 已纳入 `.claude-plugin/`、`.zcode-plugin/` 与 Skill 引用闭包的 7 份 `docs/*.md`（`HOST-CAPABILITIES`、`HOST-ACCEPTANCE`、`HOST-VALIDATION`、`MODEL-POLICY`、`ENGINEERING-GOVERNANCE`、`TASK-ENVELOPE`、`VERIFICATION`）；`docs/evidence/`、`tests/`、`fixtures/`、`templates/` 等非运行时材料不随包分发。

## 4. Pi-Web 扩展安装

```bash
# 方式 A：从本地 tarball 安装（授权发布后也可 npm install -g @ly-aios/deepstack@0.3.14）
npm install -g ./ly-aios-deepstack-0.3.14.tgz

# 方式 B：使用解包目录
# 扩展入口：/opt/deepstack-0.3.14/extensions/deepstack-pi/index.js
# 技能目录：/opt/deepstack-0.3.14/skills
```

## 5. MiniMax Code 插件暂存

在解包目录中运行暂存脚本（脚本会拒绝写入仓库内部与 `~/.minimax`；暂存制品包含完整 14 项 Skills、Skill 引用闭包的 7 份 `docs/*.md` 与被引用的 `evals/hosts.json` / `evals/goal-adapters.json`）：

```bash
node /opt/deepstack-0.3.14/adapters/minimax-code/stage-package.mjs /tmp/deepstack-minimax-0.3.14
```

## 6. 公开 CLI 与验证入口

随包提供的 bin：`deepstack-hook`、`deepstack-install-hooks`、`deepstack-doctor`；包脚本 `npm run check-plugin` 与 `npm run bench` 在解包目录可用。

`deepstack-verify` 不再作为公开 CLI 提供：`scripts/verify.mjs` 是源码仓库开发门禁，依赖不随包分发的 `tests/`、`fixtures/` 与 `.github/workflows/`；在安装包内运行会显式返回 `status:"SOURCE_REPOSITORY_ONLY"`（退出码 2）。源码仓库内的制品验收统一使用：

```bash
node scripts/release-artifact.mjs            # 实际 npm pack -> 全新空目录解包并验收
node scripts/release-artifact.mjs --tgz ./ly-aios-deepstack-0.3.14.tgz --out /tmp/release-artifact.json
```

## 7. 从 0.3.13 升级与兼容边界

- 本版修复 tarball 分发闭包与制品门禁，未变更租约 / 任务信封 / relay 协议 schema。
- 0.3.8 ↔ 0.3.13 的跨版本边界（`.tx.lock`、relay 记账、`rework-cap-reached` / `relay-cap-reached`、MCP Gateway 跟踪范围）见 [docs/COMPATIBILITY.md](./COMPATIBILITY.md)。
- OPS 既有任务的远程控制与授权仍归 AIOS-OPS #21；升级/降级前请停止旧执行者，禁止新旧版本并发写同一仓库。

## 8. 资格边界

- **软件发布**：v0.3.14 为发布候选（READY_FOR_RELEASE），正式发布需显式授权。
- **OPS 实验消费**：仅限隔离实验环境，依据真实证据逐案接收。
- **OPS 生产消费** / **正式 Managed**：仍为 `NOT_QUALIFIED` / `OFF`。
