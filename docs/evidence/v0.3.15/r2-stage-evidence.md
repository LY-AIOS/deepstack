# v0.3.15 R2 — Pi family / MCode CLI executor, Advisor V2 & native installation

Status: **R2 code candidate independently reviewed (PASS_WITH_COMMENTS); R2 stage gate BLOCKED on AC-02 because no MiniMax Code CLI artifact is available on this host.** R2 is not declared PASS and AC-02 is not marked PASS. No R3 work was started.

## Exact candidate and environment

- R2 code/closure candidate: `8182aad6270091f60b96becf021062dc06b7ee5b` / tree `175283e5f9220d6cc5d72c724c2dbc072eb4c5a2` (contains code, tests and K01–K04 closure rebinding).
- Final evidence/head at review time: `c846fd818cc153c60459cb51a1b980197e703309` / tree `1abae0891a7beab06bad08e69f54713c5d9cf198` (only `docs/evidence/v0.3.15/r2-host-smoke.json` differs from the code candidate).
- Host: macOS darwin arm64 (Apple Silicon), Node v26.13.0. Pi CLI `1.10.0`, Pi-Web `0.22.2`. No `minimax`, `minimax-code` or `mcode` CLI binary exists on this host (Desktop app only).
- Real model turn in host smoke: Pi configured local profile `magpie/group/gm` (real local gateway model, not a mock provider). Advisor answers in the host smoke are scripted registry answers written by the smoke script, not a separate advisor model call.
- Isolated agent dirs under the OS temporary directory were used throughout; `~/.pi`, `~/.minimax` and `~/.claude` were not modified.

## Offline gates (exact candidate)

- `node scripts/verify.mjs`: exit 0, ok true, 31/31 checks; Windows explicit test list 51 listed / 51 present.
- `node --test tests/*.test.mjs`: 548 tests / 548 pass / 0 fail.
- `node scripts/release-artifact.mjs`: ok true, 9/9 checks (artifact version remains 0.3.14; no version bump).
- `git diff --check` clean; K01–K04 closure evidence rebound and `tests/d4-d5-kit.test.mjs` passes.

## What R2 actually delivers

### 1. Unified installer lifecycle across targets

- `lib/installer.mjs`, `scripts/deepstack.mjs`, `extensions/deepstack-pi/install.mjs`, `adapters/minimax-code/stage-package.mjs`:
  - Pi CLI and Pi-Web share one managed target (`<agentDir>/extensions/deepstack-pi`); MiniMax Code targets `<agentDir>/plugins/deepstack`; `--allow-user-profile` explicit opt-in for `~/.minimax`; default never touches user profiles.
  - install / upgrade / rollback / uninstall, single-slot backup, owned-only cleanup, backup retained on uninstall, locks untouched.
  - Pi agent-dir resources: canonical 14 skills plus docs/evals closure staged to `<agentDir>/skills`, `<agentDir>/docs`, `<agentDir>/evals`, with per-skill ownership markers and content digests; unmanaged conflicts require `--force`; uninstall cleans only owned resources; path-traversal entries in a tampered marker are ignored.
  - Cross-version upgrade replaces previously managed docs/skills without `--force` when their current hash matches the previous marker; locally modified/unmanaged resources still require `--force`.
  - Rollback restores both the target and the previous agent-dir skills/docs; it refuses unmanaged skill replacement and locally modified files unless `--force`.
  - MiniMax source checks include `SKILL_DOC_CLOSURE`; a mid-stage MiniMax upgrade failure restores the previous managed install (`rolledBackOnFailure: true`) and leaves a healthy target.
  - MiniMax staging was exercised through unit/CLI tests and release-artifact staging checks only; real MCode CLI runtime was not exercised.

### 2. Advisor V2

- `lib/advisor-v2.mjs`: deterministic policy state machine, default off, single owner (native preferred; extension only when native unavailable), one completed assistant message = one step, multi-tool calls count once, new user message resets turn and invalidates pending advice, periodic/final review, pending no-duplicate, bounded calls per turn/task, correction rounds, no-progress loops, timeout/cancellation/unsupported/error/usage UNKNOWN, late/duplicate result rejection, advisory-only bounded payload with credential stripping and external sharing denied, atomic persisted state with corrupt-state fail-closed.
- `extensions/deepstack-pi/lib/advisor-hooks.js`, `extensions/deepstack-pi/index.js`:
  - Real host hooks: `before_agent_start`, `message_end` (every completed assistant message), `agent_end` fallback with stable-id dedupe (`responseId` / `timestamp`), `agent_before_settle` (pauses pending advice, requests final review, injects bounded concern continuation).
  - On-demand `advisor_consult` tool exposed only in manual/extension mode; proactive/off/corrupt states remove the extension tool; native owner preserves a host-owned `advisor_consult` tool (including corrupt-state path).
  - Corrupt state file: fail-closed, never overwritten with fresh budgets, extension tool removed unless native owner.
  - `workbench-prefs.json` missing/invalid `advisorMode` falls back to effective config default off rather than manual.

### 3. Real host smoke (Pi CLI / Pi-Web / MCode CLI)

- Script: `docs/evidence/v0.3.15/run-r2-host-smoke.mjs`; recorded JSON: `docs/evidence/v0.3.15/r2-host-smoke.json` (candidate `8182aad...`, tree `175283e...`).
- Pi CLI 1.10.0: unified CLI `plan`/`install --apply` into isolated agent dir; real RPC session loaded 4 extension commands and 14 skills; real model turns in `bounded-auto` with bound bridge-session: two turns, `turnId 1 -> 2`, `stepsThisTurn` reset to 1, `totalSteps` 2, final review pending pause answered by scripted registry client, `finalGate` CLEARED on both turns, status INSTALLED_HEALTHY after turns, uninstall removed target and 14 owned agent skills, status NOT_INSTALLED.
- Pi-Web 0.22.2: unified CLI install into isolated agent dir; real Pi-Web server `/api/agent/new` listed 4 extension commands and 14 skills from `<agentDir>/skills`, deepstack SKILL.md content read back; shared-profile status for `pi` reported INSTALLED_HEALTHY (profile dedup); uninstall removed target and agent skill.
- MCode CLI: **BLOCKED** — no `minimax`/`minimax-code`/`mcode` binary on this host; no Desktop/Mini App substitution and no simulated MCode CLI evidence. Evidence JSON records `mcodeCli.result: "BLOCKED"`, `r2Gate: "BLOCKED"`, `blockedReasons: ["mcode-cli-unavailable"]`, `ok: false` even though `piFamilyOk: true`.

## Independent review history (all read-only verifier tasks)

1. `bg_dfd7f34d-b5b5-454d-a3b7-084c21f02b03` on `4de5616`: **FAIL** — 4 P1 (Pi step counting, Pi upgrade blocked on changed docs, rollback missing agentDir resources, MiniMax upgrade failure recovery) + matrix not yet updated.
2. `bg_069169c7-d665-44f1-98df-9820f1cbc7a0` on `59b2cdf`: **FAIL** — prior 4 P1 fixed; 2 new P1 (uninstall path traversal via tampered marker; rollback overwrote unmanaged/locally modified resources) + 1 P2 (native owner tool removed).
3. `bg_92794151-45b4-4634-a96f-54bbde3ea964` on `7753c99`: **PASS_WITH_COMMENTS** — prior fixes verified; 2 narrow P2 (owned-skill local edit rollback; native tool in corrupt state).
4. `bg_df20e695-4765-4b39-874b-6a8726c93ba3` on `c846fd8`: **PASS_WITH_COMMENTS** — both residual P2 fixed; no new P0/P1/P2; one latent P3 (current-only skill added by a future version could be removed on forced rollback; unreachable for 0.3.14↔0.3.15 because both have the same 14 skill names). Reviewer confirms `c846fd8` as current R2 final candidate; AC-02 BLOCKED, AC-05 PASS recommended.

## Acceptance matrix outcomes

- **AC-02 One artifact / three host installs**: **BLOCKED**. Pi CLI and Pi-Web verified on real hosts; MCode CLI native artifact/install/Headless/Skills/MCP/Goal/session recovery cannot be run because no MCode CLI binary exists here. R2 stage gate remains BLOCKED until a real MCode CLI artifact and isolated environment are provided. Do not mark PASS.
- **AC-05 Advisor modes**: **PASS** with residuals — deterministic policy, budgets, step/multi-tool semantics, new-turn reset, final review pause/clear, manual tool exposure, native ownership preference, corrupt fail-closed: covered by 57 targeted tests across unit/extension/installer/effective-config plus real Pi 1.10.0 bounded-auto host smoke (scripted registry answer) and independent mock/CLI probes. Residuals: real host smoke used one assistant message per turn and no tools; native owner observed only via mock/unit (no real host native advisor tool); advisor answer in live smoke was scripted registry input rather than a separate real advisor model; Pi host settlement is not hard-blocked by a formal delivery-gate API, blocked finalGate is surfaced in state/UI.

## Remaining blockers / residuals

1. **R2 stage gate BLOCKED by MCode CLI absence (AC-02)**: requires actual `minimax` / `minimax-code` / `mcode` CLI released artifact in an isolated environment to test native install, Skills, MCP, Headless, Goal and session recovery. No R3 work started under the stage gate.
2. Real advisor model call not exercised in R2 live host smoke (scripted registry answer); native advisor owner only unit/mock tested.
3. Windows CI runner not executed locally; explicit Windows test list 51/51 synced and checked by verify.
4. Latent P3 from final review: future versions with a changed skill set should add current-only skill conflict detection before rollback.
