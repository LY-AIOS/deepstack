# 离线验证契约

DeepStack 在本仓库内提供一套**可重复、免费、离线**的验证入口，覆盖确定性脚本契约；不宣称真实模型会遵守技能 Markdown，也不代替宿主实测。

## 统一入口

```bash
node scripts/verify.mjs
```

`verify` 会依次执行：

1. `quality-gate.mjs plan` — 本仓库 manifest 发现
2. `tests/*.test.mjs`（动态枚举）— 全部反例测试：并发/强杀/伪造证据/门禁
3. Windows CI 测试清单漂移检查
4. `scripts/check-plugin.mjs` — 清单、技能 frontmatter、五字段块与枚举、eval 结构、触发器等交叉约束
5. `evals/hosts.json` 负例扫描 — 手工记录不得写入 `ciAsserts`，已确认能力必须有观测覆盖，能力不得同时出现在 `confirmed` 与 `unknown`，`skillGates` 必须声明 arena/swarm 的完整隔离能力对
6. `evals/verification-suite.json` — 宿主 fixture 判定
7. `scripts/host-acceptance.mjs probe-live` — 未配置为 `BLOCKED_NOT_CONFIGURED`（非失败），配置损坏为失败
8. `evals/verification-suite.json` 质量门安全执行 fixture
9. `scripts/readonly-guard.mjs` — 一次性 git 仓库快照/复核（含 worktree git dir 与 common git dir 的 `config`、`info/exclude`、`hooks/*`）
10. `scripts/goal-state.mjs` — 回退检查点 init/validate/update 与具体拒绝原因（含非法 `--status` 的参数级归因）

输出为 JSON 摘要：`ran` / `passed` / `failed` / `limitations` / 每项 `results`。

任务信封与接管协议（DS-01/DS-02）、证据阶梯与有界执行（DS-03/DS-04）的协议定义见 [TASK-ENVELOPE.md](./TASK-ENVELOPE.md)；并行安全门用 `node scripts/host-acceptance.mjs skill-gate <hostId>` 判定（DECLINE 是正确结论：顺序降级）。

宿主判定细节见 [HOST-ACCEPTANCE.md](./HOST-ACCEPTANCE.md)。

GitHub Actions 工作流 `validate` 调用同一命令。

## 源码开发门禁与公开分发制品门禁

| 门禁 | 入口 | 验收范围 | 是否随 npm 包分发 |
|---|---|---|---|
| 源码开发门禁 | `node scripts/verify.mjs` | 当前 git 检出：全量 `tests/`、`fixtures/`、CI 工作流测试清单漂移、插件契约、宿主注册表、质量门、只读守卫与 Goal 状态 | 否（`tests/`、`fixtures/`、`.github/` 不打包；在安装包内运行会显式返回 `SOURCE_REPOSITORY_ONLY`，退出码 2） |
| 公开分发制品门禁 | `node scripts/release-artifact.mjs` | 实际 `npm pack` 制品：全新空目录解包根 `check-plugin`、Skill/文档引用闭包（含 README/CHANGELOG 相对链接）、Pi-Web 扩展与 14 项 Skills 模拟宿主注册（非真实宿主进程）、MiniMax Code 暂存（含 7 份 docs 闭包、被引用的 `evals/*.json` 与暂存根引用校验）与运行依赖、CLI 入口真实行为、制品文件清单/哈希/敏感信息扫描/零外部依赖导入闭包 | 是（脚本随 `scripts/` 分发；可 `--tgz <file>` 复核既有制品，`--out <file>` 写出完整清单与哈希记录） |

`git checkout` 上通过 `verify` 不能替代制品门禁：v0.3.13 源码树 `check-plugin` 为 OK，但正式 tarball 缺插件清单与 7 份 Skill 引用文档，解包根出现 12 ERROR（Issue #36）。CI 工作流 `validate` 在 POSIX 矩阵与 Windows 作业均执行 `node scripts/release-artifact.mjs`；`verify` 的测试套件也会运行 `tests/release-artifact.test.mjs`。发布前以 `--tgz <拟上传的同一 tarball>` 复验并记录哈希，禁止验收一个制品后重新打包发布另一个未检查的制品。

### 制品证据等级（v0.3.14）

| 等级 | 本轮内容 | 记录 |
|---|---|---|
| 模拟注册测试 | 制品门禁在解包根导入扩展并以 mock API 调用 `register()`；MiniMax 暂存检查导入 MiniApp/MCP 入口并校验导出与导入闭包 | `docs/evidence/v0.3.14/release-artifact.json` |
| 实际宿主加载 | 以同一实际 tarball 在隔离 `PI_CODING_AGENT_DIR` 执行 `npm install --offline` 并启动真实 Pi-Web 0.22.2：宿主列出 1 个扩展、14 项 Skills、4 个 DeepStack 扩展命令并读取 `deepstack/SKILL.md`；同一 tarball 暂存的 MiniMax MiniApp HTTP 运行与 MCP stdio 握手通过 | `docs/evidence/v0.3.14/host-artifact-smoke.json`（由 `docs/evidence/v0.3.14/run-host-artifact-smoke.mjs` 生成） |
| 真实模型任务 | 本轮未配置模型、未发送 prompt，不重跑 0.3.13 全量模型闭环 | `NOT_RUN`；`evals/hosts.json` 宿主能力保持 `HISTORICAL_ONLY` / `verifiedAtCurrentVersion=false` |

## 保证与不保证

| 离线 CI 保证 | 离线 CI 不保证 |
|---|---|
| `model-policy.mjs` 对 `executableCases` 的分级与触发器 | 任意宿主上的 `/deepstack` 自然语言路由 |
| 质量门对 **manifest 白名单** 内 `npm run <script>` 的执行结果 | 自动发现后未经 manifest 授权的执行 |
| `readonly-guard` 对 git 根目录文件/状态的 delta 检测 | 宿主沙箱；探针启动前已有写入 |
| `hosts.json` 能力矩阵内部一致性 | 把 `unknown` 当成支持；把手工笔记当成 CI 通过 |
| Goal 回退文件的 schema 与 blocked 约束 | 原生 Goal 跨重启恢复（见 `hosts.json` 手工记录） |

## 质量门执行

```bash
node scripts/quality-gate.mjs plan <repo>
node scripts/quality-gate.mjs run <repo> --manifest <file> --mode <readonly|write-authorized> --category test
```

- **plan**：只发现命令，不执行。
- **run**：schema 1 仅当 manifest 白名单与 `package.json` scripts 一致、命令形状为 `npm run <script>` 才执行；schema 2 要求 manifest 位于目标仓库并与 Git HEAD 中已提交的同一路径**字节完全一致**，再执行被授权的 `executable`/`args`/`cwd` 命令。
- **readonly** 模式跳过 `readonlySkipCategories`：schema 1 默认不跳过任何类别（manifest 必须显式声明），schema 2 默认跳过 `format`。readonly 不是沙箱；写类别一旦被授权执行仍会写文件。schema 1 的 `package.json` 与 `.npmrc` 也必须是 HEAD 已提交且未改动的字节，否则拒绝执行。
- 状态：`PASS` / `FAIL` / `NOT_CONFIGURED` / `SKIPPED` / `TIMEOUT` / `REJECTED`。

manifest 与 fixture 位于 `fixtures/quality-gate/`；行为期望在 `evals/verification-suite.json`。

> 信任边界：Git 的 clean/textconv filter 可以执行仓库配置的任意命令，`git status`/`hash-object`/`write-tree` 都会触发。DeepStack 的 PreToolUse 保护 `.git/` 与 `.gitattributes`、并在校验策略/清单路径前拒绝带 `filter` 属性的文件；但一个**本来就有恶意 filter 配置的仓库**不在 agent 威胁模型内——与"质量门执行项目已提交命令"同一信任前提。

## 风险预检

```bash
node scripts/model-policy.mjs "<任务原文>"
node scripts/model-policy.mjs --independent-review absent "<L2 任务>"
```

`executableCases` 在 `evals/model-policy.json`；由 `check-plugin` 实际调用脚本断言，而非只读字段。

## 裁决词表（各域独立，不跨域混用）

| 域 | 词表 | 语义 |
|---|---|---|
| 治理链 / 信封操作裁决 | `PASS` / `FAIL` / `UNKNOWN`（退出码 0/1/3） | `UNKNOWN` 只允许出现在"无法断言"的场景（IO 未决、证据未决）；它不是失败，也绝不等于通过 |
| 质量门单项状态 | `PASS` / `FAIL` / `NOT_CONFIGURED` / `SKIPPED` / `TIMEOUT` / `REJECTED` | `NOT_CONFIGURED` 与 `SKIPPED` **不是通过**——"没跑"永远不能计为"跑过" |
| 质量门计划项 | `NOT_RUN` | 尚未执行的项保持 `NOT_RUN`，不得缺席、不得升格 |
| 宿主能力证据 | `VERIFIED_CURRENT` / `PARTIAL_CURRENT` / `HISTORICAL_ONLY` / `BLOCKED` / `UNVERIFIED` | 只有前两者代表"证据为当前插件版本说话"；旧版本观察只能降为 `HISTORICAL_ONLY` |
| 钩子门决策（PreToolUse） | `BLOCKED` / 放行（`allow` + 退出码） | 无法判定写操作的目标时 BLOCK（fail-closed），绝不静默放行；未配置保护路径是"明确没有要保护的"，不是无法判定 |
| 钩子门决策（pre-push，opt-in） | 未配置：提示后放行（exit 0） | 钩子是显式选择；一个没有治理配置的仓库不在治理之下，提示而非拦截 |
| 路由器状态 / 降级 | `已路由` / `UNVERIFIED`；`无` / `SAME_MODEL_REVIEW` / `ROUTER_UNVERIFIED` / `未确认` | 5 字段输出契约的枚举，由 `lib/route-contract.mjs` 单点约束 |

## 宿主证据单一来源

`evals/hosts.json` 是能力 **confirmed/unknown** 与 **manualObservations** 的唯一机器可读来源。`docs/HOST-VALIDATION.md` 为人类摘要；若与 `hosts.json` 冲突，以 `hosts.json` 为准，并应通过 PR 修正文档。

`arena` / `swarm` 的并行门槛（`parallel-agents` + `isolated-workspace`）以 `hosts.json` 的 `confirmed` 为准；未知能力不得在执行层伪装为已支持。当前没有任何宿主确认这两项，因此并行必须顺序降级。

## 与 RSI 的边界

本里程碑**不是** RSI（仓库未定义）。它不自动改写技能、记忆或规则，只提供失败时会变红的契约测试，为后续受控改进提供基线。
## 工程治理 Node.js 迁移测试

`node scripts/verify.mjs` 额外运行 `tests/scm-workflow.test.mjs`、`tests/quality-gate-mixed.test.mjs` 与 `tests/ci-evidence.test.mjs`、`tests/issue-governance.test.mjs`。其中 main-only 检查执行真实本地 Git 仓库与模拟远端，验证分支、脏树、推送前远端变化、Writer 租约及凭证失效；质量门 schema 2 测试运行 Python unittest 和 npm，含越界、缺工具和超时反例；CI 证据测试验证完整 SHA 与必需工作流的严格匹配。

真实仓库的 CI 查询入口：`node scripts/ci-evidence.mjs <repo> <full-sha> --required <workflow>`。完整配置与限制见 [工程治理内核](./ENGINEERING-GOVERNANCE.md)。原有 `quality-gate.mjs` schema 1 fixture 继续回归。

第二批 Issue 适配测试覆盖精确索引、状态优先级、owner 门禁、否定式约束与人工矩阵防覆盖；不把模拟 Issue 的单测当作真实 GitHub Issue 自动开发验收。

## 暂存区 / 评审一致性反例

`tests/staged-check.test.mjs` 检测 index 与工作区不一致、未跟踪文件、无暂存、测试运行中的源码修改，以及 index tree 在测试前后的变化。`tests/review-evidence.test.mjs` 将该 tree 与真实待审提交的 parent/tree 配对，并要求精确 SHA 的必需 CI 和项目明确声明的本地检查均满足，且永不把机器证据视为 owner 验收。实际复核入口见 [工程治理内核](./ENGINEERING-GOVERNANCE.md)。

## Project doctor / Agent hook 测试（第四批）

`node scripts/verify.mjs` 额外执行 `tests/project-doctor.test.mjs` 与 `tests/agent-preflight.test.mjs`，覆盖真实 Git bare origin、混合技术栈探测、CURRENT 多声明冲突、工作区差异、无配置行为、子目录定位、无 Git 仓库和畸形宿主输入。`project-doctor` 与 Hook 仅做只读事实扫描，单元测试通过不代表实际宿主已经自动注册 Hook；宿主验收仍按 `HOST-ACCEPTANCE.md` 单独执行。

## Manifest 授权来源完整性（第五批）

`tests/manifest-provenance.test.mjs` 覆盖 HEAD 已提交的清单可执行、工作区篡改/已暂存替换/`git add -N` 未提交清单必须拒绝。相比仅用 `git ls-files` 检查路径，此门禁验证实际命令来源的**字节级提交完整性**。它不是操作系统沙箱；项目本身所声明的命令脚本仍是可信可执行代码。
