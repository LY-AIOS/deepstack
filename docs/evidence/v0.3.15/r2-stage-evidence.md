# v0.3.15 R2 — Pi family / MCode CLI executor, Advisor V2 & native installation

Status: **R2 code candidate independently reviewed (PASS_WITH_COMMENTS); AC-02 PASS, AC-05 PASS; R2 stage gate PASS (residuals recorded below).** R3 has not been started yet.

## Exact candidate and environment

- R2 final code/script candidate: `de8c9fe0b5c1cc15b10435059d2b4532285e2bb9` / tree `014a866f7c9d133d204b5dc87fafb450d0d6dc73` (includes the backup-relocation fix from `29760a4`, K01–K04 closure rebinding `1d206c6`, and the expanded R2 host smoke script).
- Final evidence/head at review time: `aca1d7f5ff5139b1941801424c50e718fc9c8776` / tree `399e40a1171ae0f5c37379683c3a8caf6e21d083` (only `docs/evidence/v0.3.15/r2-host-smoke.json` differs from the code candidate).
- Host: macOS darwin arm64 (Apple Silicon), Node v26.13.0. Pi CLI `1.10.0`, Pi-Web `0.22.2`. Released MCode CLI `0.8.8` (`@minimax-ai/code`, installed from the official public installer `https://filecdn.minimax.chat/public/install.sh` into an isolated prefix `/tmp/deepstack-r2-mcode/prefix`, supplied to the smoke script via `MCODE_BIN`; not installed system-wide).
- Real model turns in host smoke: Pi configured local profile `magpie/group/gm`; MCode CLI `custom_provider:magpie/group/gm` through the local gateway `http://127.0.0.1:3425/v1` (a placeholder MiniMax API key only unlocks the CLI login gate; no MiniMax account call). Advisor answers in the host smoke are scripted registry answers written by the smoke script, not a separate advisor model call.
- Isolated agent dirs/HOME under the OS temporary directory were used throughout; `~/.pi`, `~/.minimax` and `~/.claude` were not modified.

## Offline gates (exact candidate)

- `node scripts/verify.mjs`: exit 0, ok true, 31/31 checks; Windows explicit test list 51 listed / 51 present.
- `node --test tests/*.test.mjs`: 548 tests / 548 pass / 0 fail.
- `node --test tests/advisor-v2.test.mjs tests/advisor-v2-extension.test.mjs tests/installer.test.mjs tests/effective-config.test.mjs`: 57 tests / 57 pass.
- `node --test tests/installer.test.mjs tests/d4-d5-kit.test.mjs`: 32 tests / 32 pass (also run independently by reviewer).
- `node scripts/release-artifact.mjs`: ok true, 9/9 checks (artifact version remains 0.3.14; no version bump).
- `git diff --check` clean; K01–K04 closure evidence rebound after the installer change and `tests/d4-d5-kit.test.mjs` passes.

## What R2 actually delivers

### 1. Unified installer lifecycle across targets

- `lib/installer.mjs`, `scripts/deepstack.mjs`, `extensions/deepstack-pi/install.mjs`, `adapters/minimax-code/stage-package.mjs`:
  - Pi CLI and Pi-Web share one managed target (`<agentDir>/extensions/deepstack-pi`); MiniMax Code targets `<agentDir>/plugins/deepstack`; `--allow-user-profile` explicit opt-in for `~/.minimax`; default never touches user profiles.
  - install / upgrade / rollback / uninstall, single-slot backup, owned-only cleanup, backup retained on uninstall, locks untouched.
  - Backup directories stay outside host-scanned plugin/extension directories: `<agentDir>/.deepstack.previous` for MCode and `<agentDir>/.deepstack-pi.previous` (plus `.agent-resources`) for Pi. Root cause found with the real MCode CLI: MCode scans `<agentDir>/plugins/*` including hidden directories and treated `plugins/.deepstack.previous` as an installed old plugin. Regression tests assert the backup path is at `agentDir` root and the old path under `plugins/`/`extensions/` does not exist.
  - Pi agent-dir resources: canonical 14 skills plus docs/evals closure staged to `<agentDir>/skills`, `<agentDir>/docs`, `<agentDir>/evals`, with per-skill ownership markers and content digests; unmanaged conflicts require `--force`; uninstall cleans only owned resources; path-traversal entries in a tampered marker are ignored.
  - Cross-version upgrade replaces previously managed docs/skills without `--force` when their current hash matches the previous marker; locally modified/unmanaged resources still require `--force`.
  - Rollback restores both the target and the previous agent-dir skills/docs; it refuses unmanaged skill replacement and locally modified files unless `--force`.
  - MiniMax source checks include `SKILL_DOC_CLOSURE`; a mid-stage MiniMax upgrade failure restores the previous managed install (`rolledBackOnFailure: true`) and leaves a healthy target.
  - Real host lifecycle verification: Pi CLI upgrade 0.3.14→0.3.15→rollback 0.3.14 (status INSTALLED_HEALTHY, no stale extension loaded) and MCode CLI upgrade→plugin list 0.3.15→rollback→plugin list 0.3.14→uninstall→plugin list empty, status NOT_INSTALLED.

### 2. Advisor V2

- `lib/advisor-v2.mjs`: deterministic policy state machine, default off, single owner (native preferred; extension only when native unavailable), one completed assistant message = one step, multi-tool calls count once, new user message resets turn and invalidates pending advice, periodic/final review, pending no-duplicate, bounded calls per turn/task, correction rounds, no-progress loops, timeout/cancellation/unsupported/error/usage UNKNOWN, late/duplicate result rejection, advisory-only bounded payload with credential stripping and external sharing denied, atomic persisted state with corrupt-state fail-closed.
- `extensions/deepstack-pi/lib/advisor-hooks.js`, `extensions/deepstack-pi/index.js`:
  - Real host hooks: `before_agent_start`, `message_end` (every completed assistant message), `agent_end` fallback with stable-id dedupe (`responseId` / `timestamp`), `agent_before_settle` (pauses pending advice, requests final review, injects bounded concern continuation).
  - On-demand `advisor_consult` tool exposed only in manual/extension mode; proactive/off/corrupt states remove the extension tool; native owner preserves a host-owned `advisor_consult` tool (including corrupt-state path).
  - Corrupt state file: fail-closed, never overwritten with fresh budgets, extension tool removed unless native owner.
  - `workbench-prefs.json` missing/invalid `advisorMode` falls back to effective config default off rather than manual.

### 3. Real host smoke (Pi CLI / Pi-Web / MCode CLI)

- Script: `docs/evidence/v0.3.15/run-r2-host-smoke.mjs`; recorded JSON: `docs/evidence/v0.3.15/r2-host-smoke.json` (candidate `de8c9fe...`, tree `014a866...`; `r2Gate: "PASS"`, `ok: true`, `piFamilyOk: true`, `mcodeCli.result: "PASS"`, `blockedReasons: []`).
- Pi CLI 1.10.0: unified CLI `plan`/`install --apply` into isolated agent dir; real RPC session loaded 4 extension commands and 14 skills; real model turns in `bounded-auto` with bound bridge-session: two turns, `turnId 1 -> 2`, `stepsThisTurn` reset to 1, `totalSteps` 2, final review pending pause answered by scripted registry client, `finalGate` CLEARED on both turns, status INSTALLED_HEALTHY; upgrade to 0.3.15 (backup outside `extensions/`) and rollback to 0.3.14 both healthy; uninstall removed target and 14 owned agent skills, status NOT_INSTALLED.
- Pi-Web 0.22.2: unified CLI install into isolated agent dir; real Pi-Web server `/api/agent/new` listed 4 extension commands and 14 skills from `<agentDir>/skills`, deepstack SKILL.md content read back; shared-profile status for `pi` reported INSTALLED_HEALTHY (profile dedup); uninstall removed target and agent skill.
- MCode CLI 0.8.8 (real released artifact, not Desktop/Mini App substitution):
  - Native load: DeepStack CLI installed `<agentDir>/plugins/deepstack`; real `mcode plugin list --json` reported `deepstack-console@local` enabled, version 0.3.14, `skillCount 14`, `mcpServerCount 1`; 14 SKILL.md files on disk; docs closure staged.
  - Skills: real headless `mcode exec` invocation of `/deepstack` routing probe returned all five router fields (`路由器状态 / 路由 / 模型策略 / 降级 / 可用模型`).
  - Headless: `mcode exec --output-format json` returned status succeeded and output `OK` with real local model; structured sessionId and usage.
  - Session recovery: headless first turn stored token `ALPHA-7419`; `mcode exec --session <id>` recalled `ALPHA-7419`.
  - MCP: real DeepStack gateway (`adapters/mcp-bridge/serve-gateway.mjs`, isolated repo, loopback) + real MCode CLI called plugin MCP tool `mcp__deepstack-bridge__project_query`; gateway returned `ok:true`, HTTP 200, lease UNLOCKED, 10 supported tools.
  - Goal recovery: MCode ACP `mcode/session/goal/create` created active goal; process killed; new ACP process `session/load` + `mcode/session/goal/get` read back same `goalId`, status `active`, and objective (also `get_goal` tool observed in headless exec).
  - Lifecycle on real plugin list: install 0.3.14 → upgrade 0.3.15 (plugin list 0.3.15, confirms backup relocation fix) → rollback 0.3.14 (plugin list 0.3.14) → uninstall (plugin list empty, status NOT_INSTALLED).

## Independent review history (all read-only verifier tasks)

1. `bg_dfd7f34d-b5b5-454d-a3b7-084c21f02b03` on `4de5616`: **FAIL** — 4 P1 (Pi step counting, Pi upgrade blocked on changed docs, rollback missing agentDir resources, MiniMax upgrade failure recovery) + matrix not yet updated.
2. `bg_069169c7-d665-44f1-98df-9820f1cbc7a0` on `59b2cdf`: **FAIL** — prior 4 P1 fixed; 2 new P1 (uninstall path traversal via tampered marker; rollback overwrote unmanaged/locally modified resources) + 1 P2 (native owner tool removed).
3. `bg_92794151-45b4-4634-a96f-54bbde3ea964` on `7753c99`: **PASS_WITH_COMMENTS** — prior fixes verified; 2 narrow P2 (owned-skill local edit rollback; native tool in corrupt state).
4. `bg_df20e695-4765-4b39-874b-6a8726c93ba3` on `c846fd8`: **PASS_WITH_COMMENTS** — both residual P2 fixed; no new P0/P1/P2; one latent P3 (current-only skill added by a future version could be removed on forced rollback; unreachable for 0.3.14↔0.3.15 because both have the same 14 skill names). Reviewer confirmed `c846fd8` as R2 final candidate; AC-02 BLOCKED (no MCode CLI), AC-05 PASS recommended.
5. `bg_9b9a5932-8c5b-48cc-8032-6039140e7bed` on `aca1d7f` (code/script candidate `de8c9fe`): **PASS_WITH_COMMENTS** — backup relocation root cause fixed and independently reproduced with real MCode CLI 0.8.8 (hidden backup `plugins/.deepstack.previous` reported as 9.9.9-probe before fix; after fix backup at `agentDir/.deepstack.previous`, upgrade plugin list 0.3.15, rollback 0.3.14, uninstall empty; uninstall-with-backup also clean); MCode native install/Skills/MCP/headless/session/ACP Goal recovery/lifecycle verified; gates verify 31/31, full 548/548, targeted 32/32, release-artifact 9/9. One record-only P1 (stale matrix/stage evidence still described 8182aad/BLOCKED) resolved in this update. P2: smoke LLM probes can be non-deterministic (independent rerun hit skill-probe `limit_exceeded` and session first-turn non-succeeded; script truthfully returned `r2Gate:"FAIL"`/exit 1, directed retest passed; no false PASS); `r2Gate` label branch records BLOCKED instead of FAIL when MCode passes but Pi family fails (`ok` still false). P3: tautological backup path.dirname assertion, Pi-Web smoke not isolating HOME, `providerConfigured` not in `allOk`, `sessionRecovery` not recording first-turn status. Reviewer accepted `de8c9fe` as R2 final candidate; AC-02 PASS after record update, AC-05 PASS.

## Acceptance matrix outcomes

- **AC-02 One artifact / three host installs**: **PASS** with residuals. Pi CLI 1.10.0 and Pi-Web 0.22.2 verified via unified CLI install/status/upgrade/rollback/uninstall in isolated profiles (14 skills, shared-profile dedup, owned cleanup, real model turns); MCode CLI 0.8.8 released artifact verified for native plugin load, skills closure (14), headless `exec`, `/deepstack` routing probe, session recovery, real-gateway MCP `project_query`, ACP Goal create/load recovery across process restart, and real `mcode plugin list` upgrade 0.3.15 / rollback 0.3.14 / uninstall clean. Residuals: MCode CLI installed in isolated prefix (`MCODE_BIN`, not system-wide); model turns via local gateway with placeholder MiniMax key (real MiniMax account/managed model not exercised); Goal verified via ACP create/load read-back, not execution/progression; Skills verified by count + routing probe, not all 14 full workflows; host smoke installs from repo source and a 0.3.15 clone, not a published npm tarball (release-artifact validates packaged artifact separately 9/9); LLM host probes can be non-deterministic and report FAIL truthfully (P2).
- **AC-05 Advisor modes**: **PASS** with residuals — deterministic policy, budgets, step/multi-tool semantics, new-turn reset, final review pause/clear, manual tool exposure, native ownership preference, corrupt fail-closed: covered by 57 targeted tests across unit/extension/installer/effective-config plus real Pi 1.10.0 bounded-auto host smoke (scripted registry answer) and independent mock/CLI probes. Residuals: real host smoke used one assistant message per turn and no tools; native owner observed only via mock/unit (no real host native advisor tool); advisor answer in live smoke was scripted registry input rather than a separate real advisor model; Pi host settlement is not hard-blocked by a formal delivery-gate API, blocked finalGate is surfaced in state/UI; MCode runtime advisor path / native `--advisor` was not exercised (DeepStack MCode plugin adds skills/MCP/MiniApp only and no second advisor loop).

## Remaining residuals (non-blocking)

1. Reviewer P2: smoke LLM probes can be non-deterministic (skill probe step budget, session first turn); script reports FAIL/exit 1 truthfully, no false PASS. Raise budgets/retries or distinguish infrastructure vs model variance in a later cleanup.
2. Reviewer P2: `r2Gate` label branch when MCode PASS but Pi family fails should report FAIL with a reason instead of BLOCKED/empty reasons (`ok` remains false).
3. Reviewer P3: tautological backup `path.dirname` assertion (meaningful coverage remains via plan path + old-path absence assertions); Pi-Web smoke does not isolate `HOME`; `providerConfigured` not in `allOk`; `sessionRecovery` lacks first-turn status diagnostics.
4. Real advisor model call not exercised in R2 live host smoke (scripted registry answer); native advisor owner only unit/mock tested; MCode runtime advisor path untested.
5. Windows CI runner not executed locally; explicit Windows test list 51/51 synced and checked by verify.
6. Latent P3 from earlier review: future versions with a changed skill set should add current-only skill conflict detection before rollback.
