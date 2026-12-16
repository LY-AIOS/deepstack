# v0.3.15 R3 — Controller SDK, controller clients & Workbench V2

Status: **R3 remediation candidate after independent review FAIL; re-review pending. AC-10 NOT_RUN until functional + visual re-review passes. R4 not started.**

## Exact candidate and environment

- Code/script candidate: `cee2f7bcb28b8ee1fd66e6063709c9ed119c3404` / tree `e2bd2245be3fadb390b35620642dd358039b20cc`.
- Evidence commits after code candidate: `39e77e3` (real Pi-Web host evidence), `0138156` (component harness report bound to SHA/tree), `bea39d6` (K01-K04 closure rebind). Gates below ran at clean `bea39d6`; runtime closure identical to `cee2f7b`.
- Host: macOS darwin arm64, Node v26.13.0. Pi-Web `0.22.2` (`/opt/homebrew/bin/pi-web`), Google Chrome via Playwright. Local model profile `magpie/group/gm` at `http://127.0.0.1:3425/v1` (isolated profile, placeholder key `local`, no external credential).
- Isolated HOME / `PI_CODING_AGENT_DIR` / temp git repo; no `~/.pi` or `~/.minimax` profile mutated.

## Offline gates (at clean `bea39d6`)

- `node scripts/verify.mjs`: exit 0, ok true, 31/31 checks; nested full suite PASS (52 files); Windows CI explicit list 52 listed / 52 present.
- `node --test tests/*.test.mjs`: exit 0, tests 559 / pass 559 / fail 0.
- `node scripts/release-artifact.mjs`: exit 0, ok true, 9/9 checks.
- `node --test tests/v0315-r3-controller.test.mjs`: 11/11 pass.
- `node docs/evidence/v0.3.15/r3-ui-verify.mjs`: ok true, 72/72 assertions, 22 screenshots, 0 console/page errors; report bound to `39e77e3` / tree `66015cf` clean.
- Real Pi-Web host: `node docs/evidence/v0.3.15/run-r3-piweb-host.mjs` → `ok true`, 32/32 checks, 13 screenshots, 0 console/page errors; JSON bound to `cee2f7b` / tree `e2bd224` clean.

## What R3 delivers

### 1. Shared Controller SDK and projection

- `lib/controller-sdk.mjs`: Controller-only role gate (Worker with grants rejected `role-not-controller`, no inherited ability); structured commands `propose/message/pause/resume/stop/retry/takeover` with ID/target/payload validation, payload whitelist and size bounds; explicit receipt states/stages/history/reconcile attempts/sanitized detail; idempotency by command fingerprint (same ID + same command replays stored receipt; different content rejects `idempotency-conflict` without overwriting).
- Target currency: stale attempt rejected `stale-attempt`; `expected.revision` is type-validated and compared against provider `inspectTarget().revision`, rejecting `stale-revision` (including missing provider revision) before any execute.
- Local provider records proposals `PROPOSED_NOT_DISPATCHED` and messages `NOT_CONFIRMED` local-only (never claims dispatch/delivery); pause/resume/stop/retry/takeover decline `unsupported`. External provider is injected transport only; timeout/error after send → `unknown` without auto-retry; reconcile queries same commandId and only unknown receipts; stop/takeover require bound approval plus provider-verified `terminated` (takeover also `writerFenced`), else `unknown/effect-unverified`.
- `lib/workbench-view.mjs`: single normalized projection for web/terminal. Missing metrics stay `null` → `—`. Evidence fail-closed in both local and connected remote paths: any CI/review check whose `binding !== 'bound'` or whose evidence tree conflicts is downgraded to `UNKNOWN` while retaining raw PASS separately, setting `evidence-mismatch` warnings/mismatch; bound PASS remains PASS; formal acceptance remains `NOT_QUALIFIED` without authority. Stale/disconnected remote drops cached counts/tasks/writes; connectors hidden until enabled; fixed design version `74b385b6fd51e7bb5dce54941994bf515d2f2125` untouched.
- Caller-declared review identity follows existing R1 semantics (bound review PASS stays effective, formal acceptance NOT_QUALIFIED) and is now surfaced explicitly in Workbench attention: “评审身份为调用方声明（caller-declared）；仅作实验性参考，不构成独立证明。” instead of generic recovery text.
- `scripts/deepstack.mjs`: `controller` command family with machine-readable output; existing install/status/config commands preserved.
- `adapters/controller-mcp/mcp-stdio-server.mjs`: local stdio MCP (newline/Content-Length JSON-RPC, no network/external deps). When repository state directory is unavailable, write tools return `repository-state-dir-unavailable` and `controller_status` reports `stateAvailable:false` without creating any stray directory/file.

### 2. Pi-Web Workbench V2 and controller client

- `extensions/deepstack-pi/web/workbench.js`: self-contained single-file module (no imports/external deps). Persistent five-tab shell (总览/任务/协作/质量/洞察) + independent settings entry; local/remote view switch; focus/draft preservation across stream updates; 480/320 responsive layout with host palette and `prefers-color-scheme: dark`; zh/en; no fabricated progress/chart markup.
- Real interactions: proposal modal, message preview, stop/pause confirmation, unknown receipt + reconcile, stale banner, advisor waiting + cancel, evidence mismatch warning, honest disconnected state. Remote subtitle derives provider from actual connection: `本机控制（local）` / `未配置（none）` / external `OPS · id · …`, never hardcoded OPS for local/none.
- `extensions/deepstack-pi/index.js`: injectable external `options.controllerProvider` or opt-in local provider via prefs `controlProvider:'local'`; validated UI messages for view mode, connectors, provider, connection test, controller commands (stop/takeover require `confirmed:true` and recorded approval), reconcile, advisor cancel; controller snapshot feeds shared projection.
- `extensions/deepstack-pi/lib/workbench-state.js`: persisted `viewMode`, `controlProvider`, connector prefs (legacy fields preserved). `lib/core-loader.js`: optional async loading of controller SDK/view; absent core remains fail-closed UNKNOWN.
- Installer fix for real Pi-Web: managed install stages extension `web/` assets into loader target and sets `webBase:'./web'`; regression test asserts staged file digest matches source and loader override. Previously dev-link loader resolved `claim-ui` in its own dir → 404/TUI fallback.

### 3. Evidence levels (kept separate)

- Component browser harness (`r3-ui-verify.mjs` → `r3-ui/r3-ui-report.json`, `r3-ui/screenshots/*.png`): real `workbench.js` + shared projection in system Chrome via Playwright; all five tabs local/remote, settings, zh/en, 480/320, dark/light, S01–S06, advisor waiting, evidence mismatch, keyboard nav, focus/draft retention during stream updates. Report binds candidate SHA/tree + clean worktree (72/72). Not claimed as real host.
- Real Pi-Web host (`run-r3-piweb-host.mjs` → `r3-piweb-host.json`, `r3-ui/real-host/*.png`, 13 screenshots): 32/32 checks on candidate `cee2f7b` clean. Real unified CLI install into isolated agent dir; real Pi-Web 0.22.2; Chrome drives project picker + `/deepstack`; `/api/web-plugins` 200; installed iframe renders Workbench V2; five tabs zh/en, all five tabs + settings fit at measured widths (605/341/300) with no horizontal/vertical crop; dark emulation changes palette (`rgb(255,255,255)` → `rgb(26,26,26)`); explicit caller-declared attention; zh→en→zh prefs round-trip; local↔remote persistence; none provider honest disconnected without OPS; local provider `本机控制（local）· 已连接 · Controller`; real proposal modal → accepted receipt `proposal-recorded-not-dispatched`, `PROPOSED_NOT_DISPATCHED` proposal file and persisted command receipt.
- Not covered in real host: external OPS transport injection (deterministic tests + harness; real isolated OPS integration is R4), S02 stop confirm / S03 unknown reconcile / S05 advisor waiting / S06 mismatch fixtures (require external provider or injected advisor/mismatch state; harness covers them as equivalent rendering evidence, real host covers S01 proposal, S04 disconnected/stale), MCode CLI controller real-host smoke (CLI/MCP covered by tests; real MCode host matrix planned R4/R5).

## Independent review findings and remediation

First independent review (`bg_8d0e7296-711f-4485-bc1b-38d5e4f20c2c`) verdict **FAIL**: P1-1 remote/local unbound evidence PASS shown as current PASS; P2-1 `expected.revision` accepted but unchecked; P2-2 MCP wrote stray `.deepstack-controller-missing` in non-repo; P2-3 component report candidate null; P2-4 real-host visual coverage gaps; P2-5 caller-declared review semantics. All P1/P2 were fixed in `cee2f7b` with regression tests:
- P1-1: local + remote projection downgrade non-bound/conflicting PASS to UNKNOWN, set mismatch/warnings; new test covers unverified-tree/unbound-external/stale-tree and bound PASS control.
- P2-1: revision type validation + `stale-revision` rejection with detail; tests for bad shape, stale revision, missing provider revision.
- P2-2: MCP no longer fabricates storeDir; rejects without writing; test asserts directory stays empty.
- P2-3: harness binds HEAD SHA/tree + clean worktree by default and asserts it (72 assertions).
- P2-4: real host now covers all five tab screenshots, dark palette + fit, explicit caller-declared attention (13 screenshots); remaining states documented above as harness-equivalent.
- P2-5: existing R1 caller-declared PASS semantics retained (formal acceptance NOT_QUALIFIED) with explicit caller-declared provenance text in Workbench attention.

P3 notes accepted as residuals for this stage: static security audit scans `scripts/`/`lib/` (manual scan confirms new adapter/workbench use only `node:` builtins/local modules, extension runtime zero sync fs/network; installer CLI intentionally uses sync fs as existing host-install tool); corrupted command JSON currently treated as absent by `readJsonOrNull` (fail-closed improvement candidate); read-only SDK list APIs are not role-gated (UI/CLI contract exposes only Controller identity; writes/reconcile/approvals are gated); external provider timeout relies on transport rejection.

## Residuals / notes

- Real-host keyboard panel resize does not land on exact pixels; actual widths recorded per run (605 → 341 → 300, interaction ~604). Exact 480/320 geometry asserted in component harness; real host asserts fit at every measured width.
- Real host model gateway probed reachable; `/deepstack` rendering does not depend on a model completion.
- Independent re-review pending at authoring; AC-10 remains NOT_RUN until it passes.
