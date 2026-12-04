# DS-PAR / v0.3.11 独立反例复核（2026-12-04，第一批候选）

基线 `254dbaf1eb7403c52710f2ff07c91291ff89a20e`。canonical: LY-AIOS/deepstack（旧地址重定向为同一仓库）。报告输入：其他 Agent 在该 SHA 上的只读审计；其 275/275 不视为本轮证据。范围：已复现且完成局部回归的修复，不发布版本，不修改 AIOS 或宿主。仍有确认的发布阻断问题。

## 独立执行证据

隔离 Linux 临时目录，Node v24.21.0，GitHub 拉取因网络不可达失败；按 SHA 经 GitHub 内容 API 获取重点文件并比对 Git blob SHA，临时 Git 项目用于 fixture，未修改正式开发 checkout。结果：
- 首批未修复基线：5 个针对性测试均失败（包绑定与 Authority revision 共用一例）。
- Goal 竞争：用 preload 在真实独占创建与写入之间设置同步屏障，两个独立进程均 exit 0；修复后同一反例通过。屏障模拟 O_EXCL copy 的中间窗口，非声称随机自然发生的事故。
- 第二批新增 6 个反例全部失败（Git 环境错位、未知 flag、混合 hook 卸载、SCM/readonly、timeout）；修复后合计 12/12 定向反例 PASS。
- 第一轮相邻套件发现 claim 拒绝 reason 回归及缺失旧版 fixture，恢复原 already-claimed 判据、补齐真实 fixture 后 99/99 PASS。
- 最终九个测试文件：148/148 PASS，0 fail/skip，约 10.33s。本地执行不是全仓门禁，Linux Node24，不替代 Node20/22、macOS、Windows 的 exact-SHA CI。
- 命令：`node --test tests/ds-par.test.mjs tests/review-evidence-cli.test.mjs tests/goal-state.test.mjs tests/task-envelope.test.mjs tests/writer-lease.test.mjs tests/install-hooks.test.mjs tests/scm-workflow.test.mjs tests/readonly-guard.test.mjs tests/quality-gate-mixed.test.mjs`。

## 对账

| 报告事项 | 裁决 |
|---|---|
| 1 被审提交选择任意远端 | FIXED（本轮候选）：无可信远端名绑定前拒绝；默认 origin，自定义 remote 必须由可信调用者显式 --remote <name> 且与候选配置匹配、确在本地配置。ls-remote 使用 --。只用本地隔离远端复现，未访问恶意 URL/执行危险命令。GH repo 上下文仍需与所选远端一致，非 origin 真实 GitHub 宿主专项未验证。 |
| 2 跨工作区返工回退 | FIXED：继承最近一次有效 transfer 的目标绑定及来源；原始 task package 仍为初始事实；旧包拒绝、新包可认领。 |
| 3 Goal 占坑竞争 | FIXED（同修订号双成功）：完整 fsync 后 link 独占发布；goal.md 独立 inode；不抢占损坏 claim；保留旧 revision fence，避免延迟写者在旧 claim 被 GC 后再次占坑。更高修订号并发投影视图一致性需专项验证。 |
| 4 H04 跨事件竞争 | REPRODUCED / OPEN：redispatch 子进程在 2.dispatched.json link 前等待屏障；另一个进程 escalate 成功，然后释放屏障；redispatch exit 0，verify FAIL redispatch-after-escalation:1。不可作为正式发版。其他交错未覆盖；设计短临界区/事务选择与崩溃恢复，不用自动抢锁掩盖。 |
| 4 H01 重放 | PARTIAL FIXED：释放后 claim replay 拒绝；suspend/resume replay 同样补 live lease 检查，既有回归通过。公共 lib 仍仅校验 lease ID，秘密 token 迁移未实施；必须明确迁移及宿主调用方，不能将协作式锁当沙箱。 |
| 4 H05 Authority revision | FIXED：当前 revision 取有效派发，初始 kind/ref 不变；后续缺省继承 rev-8，非法 authority 身份变化不准入。 |
| 4 DS-PAR-2 深度截断 | FIXED：遍历嵌套对象，防止深度截断漏掉集成权声明，循环对象不无限递归。 |
| 5 部分 package CLI 参数 | FIXED：workspace/expiry 任一参数触发 package 校验；缺必要字段不降级为空包。 |
| 6 Git env 污染 | FIXED（报告列出的入口）：writer/envelope/SCM/review/readonly/schema2 执行复用 cleanGitEnv；保留 staged-check 对 GIT_INDEX_FILE 的刻意检测。 |
| 7 schema1 超时、writer CLI 未知参数、混合 hook 卸载 | FIXED：统一超时范围 1..3600000，CLI 拒绝未知/重复/缺值及额外位置参数；卸载仅移除当前 DeepStack 托管命令、保留 user hooks。 |
| 7 CI 清单重复漏检、共享临时文件名、check-plugin 并行 capability 硬编码、静态 tripwire 覆盖、host-acceptance shell:false | 源码现象确认，独立行为反例尚未运行；未修改。硬编码目前被逐能力 gate 补充校验，先证明实际误判再改；静态 tripwire 从来不是沙箱，不盲目引入 AST 依赖。 |

## 兼容与发布纪律

不移动 v0.3.10 Tag，五份版本清单不变。Goal 升级先停旧客户端；不得让 legacy copy 写者与 link 新写者混跑；损坏 claim 必须确认所有 writer 已停后人工处理，禁止自动删除。保留 claim 的磁盘/读取成本需观察，若确需压缩，仅在 quiescent 条件下设计。对 review-evidence 的非 origin remote，调用者以 --remote 显式选择可信配置；既有项目不改默认。当前仅合入已验证子集，H01/H04 仍为 v0.3.11 阻断，不把 148 PASS 表述为全仓 PASS 或版本验收通过。与 [v0.3.11 设计](../V0.3.11-DESIGN.md) 关联，不建立第二份任务权威。
