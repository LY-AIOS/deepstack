# v0.3.11 收口前性能基线（2026-12-04，冻结仓库实测）

基线 HEAD：`5b4e4cf199c5edbce653423043729afad0feda5d`（= 远端 main，工作区干净，无活动 Writer/任务）。
环境：macOS 27 arm64 单机、Node **v26.13.0**（注意：CI 为 Node 20/22 + hosted runner，本机数字与 CI 墙钟不可互换，CI 数字另行记录）。仓库在全部测量期间冻结；测量在独占前台串行执行（先跑 3×3 主指标，再跑 PATH-shim 计数，互不重叠）。
原始输出与 `.time` 文件：测量目录 `/tmp/ds-bench-20261204`（本机留存，非提交物）。

## 墙钟（每次独立进程，median / max）

| 命令 | 样本 | 中位 | 最大 |
|---|---|---:|---:|
| `node scripts/verify.mjs` | 4 | **107.8 s** | 108.3 s |
| `node --test tests/*.test.mjs` | 3 | **99.0 s** | 99.2 s |
| `node scripts/check-plugin.mjs` | 3 | **3.7 s** | 3.7 s |
| `node --test tests/check-plugin.test.mjs`（单文件） | 3 | **92.5 s** | 92.6 s |
| `node scripts/offline-bench.mjs --compact` | 3 | **9.5 s** | 9.8 s |

- 单文件 check-plugin.test ≈ 全套件墙钟的 **93%**（文件级并行下最慢文件决定套件时长）——切入点档案主张复核成立。
- 单 CLI（writer-lease acquire/status）≈ **90 ms**，Node 启动地板 ≈ 72 ms → 协议逻辑 ~18 ms。
- 进程内完整治理链（create→claim→complete→record-verified→record-review→verify(--verify-git-objects)→release，n=10 顺序）≈ **271 ms/链**（含 fsync 与 git 对象核验子进程）。

## git 子进程普查（一次完整 verify，PATH shim 计数）

总数 **6,433**。按命令前缀聚合：

| 命令 | 次数 |
|---|---:|
| `git rev-parse`（全部） | 4,097 |
| 其中 `rev-parse --path-format=absolute --git-common-dir` | **3,537（55.0%）** |
| `git -C …`（cat-file/…） | 551 |
| `git init` | 228 |
| `git add` | 228 |
| `git config` | 206 |
| `git remote` | 152 |
| `git commit` | 130 |
| `git ls-remote` | 115 |
| `git show` | 108 |
| `git diff` | 90 |
| 其余（status/symbolic-ref/merge-base/push/…） | ~280 |

结论：档案的 6,442 / 3,520（55%）被本轮独立测量证实（6,433 / 3,537）。关键路径集中在 **git-common-dir 解析**（A2）与**测试自身的 git 夹具**（`init/add/config/remote/ls-remote` ≈ 930 次，A5），而非协议判定本身。

## Node 子进程

`spawnSync` 的 Node 子进程大头：check-plugin 的 49 个 model-policy 用例 ×（套件内 ~20 次 check-plugin CLI + offline-bench 2 次 + verify 1 次）≈ **~1,100 次 Node 启动**，是测试墙钟第一大项（P3 目标）。

## 分发口径（三套，不互换）

| 口径 | 数值 |
|---|---:|
| 开发仓库 checkout（不含 .git） | ~1.7 MB |
| 安装分发包（scripts+lib+skills+evals+templates+三份 manifest，tar.gz） | **151,271 B / 108 文件** |
| 运行时外部依赖 | **0**（零 npm 依赖） |

## 分类口径声明

- 以上均为**热运行**（OS 缓存暖）；冷启动差异 <5%，不作为优化目标。
- verify 墙钟 = 内部 `node --test` 全量（≈99 s）+ check-plugin/quality-gate/hosts/host-acceptance/goal/readonly 子进程段（≈9 s）。
- LLM 工具往返（秒级/token 级）不在此表；本轮 H2 另测宿主侧往返与进程内调用对照。
