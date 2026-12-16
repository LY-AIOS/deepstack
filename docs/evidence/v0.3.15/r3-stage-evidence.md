# v0.3.15 R3 — Controller SDK, controller clients & Workbench V2

Status: **R3 second remediation candidate after two independent review FAILs; third review pending. AC-10 NOT_RUN until functional + visual review passes. R4 not started.**

## Exact candidate and environment

- Code/script candidate: `79486d70d814617d71c45f9c5c028370d05bfd2f` / tree `0910dae62f4b71ce9b7112779042108cb326fc62`.
- Evidence commits after code candidate: `8b6884c` (real Pi-Web host evidence with stable screenshot metrics), `b4826b9` (component browser report bound to SHA/tree), `0a2beba` (K01-K04 closure rebind). Gates below ran at clean `0a2beba`; runtime closure identical to `79486d7`.
- Host: macOS darwin arm64, Node v26.13.0. Pi-Web `0.22.2` (`/opt/homebrew/bin/pi-web`), Google Chrome via Playwright. Local model profile `magpie/group/gm` at `http://127.0.0.1:3425/v1` (isolated profile, placeholder key `local`, no external credential).
- Isolated HOME / `PI_CODING_AGENT_DIR` / temp git repo; no `~/.pi` or `~/.minimax` profile mutated.

## Offline gates (at clean `0a2beba`)

- `node scripts/verify.mjs`: exit 0, ok true, 31/31 checks; nested full suite PASS (52 files); Windows CI explicit list 52 listed / 52 present.
- `node --test tests/*.test.mjs`: first run exit 1 with one pre-existing timing/race failure in `tests/v0313-r2-05-reliability-verification.test.mjs:256` (`Unexpected end of JSON input` while reading an interrupted-writer fixture); isolated rerun of that file 5/5 pass and full-suite rerun exit 0, tests 559 / pass 559 / fail 0. Not a regression from R3 changes (verify's nested run also passed 559/559 in the same attempt).
- `node scripts/release-artifact.mjs`: exit 0, ok true, 9/9 checks.
- `node --test tests/v0315-r3-controller.test.mjs`: 11/11 pass.
- `node docs/evidence/v0.3.15/r3-ui-verify.mjs`: ok true, 74/74 assertions, 23 screenshots, 0 console/page errors; report bound to `8b6884c` / tree `fcd8dd0` clean.
- Real Pi-Web host: `node docs/evidence/v0.3.15/run-r3-piweb-host.mjs` → `ok true`, 32/32 checks, 13 screenshots, 0 console/page errors; JSON bound to `79486d7` / tree `0910dae` clean.

## What R3 delivers

### 1. Shared Controller SDK and projection

- `lib/controller-sdk.mjs`: Controller-only role gate (Worker with grants rejected `role-not-controller`, no inherited ability); structured commands `propose/message/pause/resume/stop/retry/takeover` with ID/target/payload validation, payload whitelist and size bounds; explicit receipt states/stages/history/reconcile attempts/sanitized detail; idempotency by command fingerprint (same ID + same command replays stored receipt; different content rejects `idempotency-conflict` without overwriting).
- Target currency: stale attempt rejected `stale-attempt`; `expected.revision` is type-validated and compared against provider `inspectTarget().revision`, rejecting `stale-revision` (including missing provider revision) before any execute; `propose` rejects `expected.revision` as not applicable.
- Local provider records proposals `PROPOSED_NOT_DISPATCHED` and messages `NOT_CONFIRMED` local-only (never claims dispatch/delivery); pause/resume/stop/retry/takeover decline `unsupported`. External provider is injected transport only; timeout/error after send → `unknown` without auto-retry; reconcile queries same commandId and only unknown receipts; stop/takeover require bound approval plus provider-verified `terminated` (takeover also `writerFenced`), else `unknown/effect-unverified`.
- `lib/workbench-view.mjs`: single normalized projection for web/terminal. Missing metrics stay `null` → `—`. Evidence fail-closed in local and connected remote paths: any CI/review check whose `binding !== 'bound'` is downgraded to `UNKNOWN` while retaining raw PASS; any evidence tree conflicting with the candidate tree (local or remote, including `binding:'bound'`) also downgrades the conflicting PASS checks to `UNKNOWN` and sets `mismatch.detected`/`evidence-mismatch`/`effectiveStatus: UNKNOWN`; bound PASS with matching tree remains PASS; formal acceptance stays `NOT_QUALIFIED` without authority. Stale/disconnected remote drops cached counts/tasks/writes; connectors hidden until enabled; fixed design version `74b385b6fd51e7bb5dce54941994bf515d2f2125` untouched.
- Caller-declared review identity follows existing R1 semantics (bound review PASS stays effective, formal acceptance NOT_QUALIFIED) and is surfaced explicitly: Workbench attention text in overview plus `caller-declared` badge and `review-identity-caller-declared` warning in Quality; recovery detail bounded to 20 codes.
- `scripts/deepstack.mjs`: `controller` command family with machine-readable output; existing install/status/config commands preserved.
- `adapters/controller-mcp/mcp-stdio-server.mjs`: local stdio MCP (newline/Content-Length JSON-RPC, no network/external deps). When repository state directory is unavailable, write tools return `repository-state-dir-unavailable` and `controller_status` reports `stateAvailable:false` without creating any stray directory/file.

### 2. Pi-Web Workbench V2 and controller client

- `extensions/deepstack-pi/web/workbench.js`: self-contained single-file module (no imports/external deps). Persistent five-tab shell (总览/任务/协作/质量/洞察) + independent settings entry; local/remote view switch; focus/draft preservation across stream updates; 480/320 responsive layout with host palette and `prefers-color-scheme: dark`; zh/en; no fabricated progress/chart markup.
- Narrow/i18n layout: stage badges wrap (`.ds-stages` wrap, `.ds-stage` content-sized) and tabs use content-sized flex (no overlap at EN 480/320); geometry assertions check 5 stage badges and 5 tabs for pairwise overlap, clipping and offscreen overflow at EN 480 and EN 320.
- Real interactions: proposal modal, message preview, stop/pause confirmation, unknown receipt + reconcile, stale banner, advisor waiting + cancel, evidence mismatch warning, honest disconnected state. Remote subtitle derives provider from actual connection: `本机控制（local）` / `未配置（none）` / external `OPS · id · …`, never hardcoded OPS for local/none.
- `extensions/deepstack-pi/index.js`: injectable external `options.controllerProvider` or opt-in local provider via prefs `controlProvider:'local'`; validated UI messages for view mode, connectors, provider, connection test, controller commands (stop/takeover require `confirmed:true` and recorded approval), reconcile, advisor cancel; controller snapshot feeds shared projection.
- `extensions/deepstack-pi/lib/workbench-state.js`: persisted `viewMode`, `controlProvider`, connector prefs (legacy fields preserved). `lib/core-loader.js`: optional async loading of controller SDK/view; absent core remains fail-closed UNKNOWN.
- Installer fix for real Pi-Web: managed install stages extension `web/` assets into loader target and sets `webBase:'./web'`; regression test asserts staged file digest matches source and loader override. Previously dev-link loader resolved `claim-ui` in its own dir → 404/TUI fallback.

### 3. Evidence levels (kept separate)

- Component browser harness (`r3-ui-verify.mjs` → `r3-ui/r3-ui-report.json`, `r3-ui/screenshots/*.png`, 23 screenshots): real `workbench.js` + shared projection in system Chrome via Playwright; all five tabs local/remote, settings, zh/en including EN 480/320 geometry, 480/320 zh, dark/light, S01–S06, advisor waiting, evidence mismatch, keyboard nav, focus/draft retention during stream updates. Report derives candidate SHA/tree and clean worktree from git itself (no env override) and asserts binding (74/74). Not claimed as real host.
- Real Pi-Web host (`run-r3-piweb-host.mjs` → `r3-piweb-host.json`, `r3-ui/real-host/*.png`, 13 screenshots): 32/32 checks on candidate `79486d7` clean. Real unified CLI install into isolated agent dir; real Pi-Web 0.22.2; Chrome drives project picker + `/deepstack`; `/api/web-plugins` 200; installed iframe renders Workbench V2; five tabs zh/en, all five tab screenshots plus settings fit at measured panel/iframe widths (wide 605, near480 461, near320 305, interaction 473; each screenshot metric recorded in JSON); dark emulation changes palette (`rgb(255,255,255)` → `rgb(26,26,26)`); explicit caller-declared attention; zh→en→zh prefs round-trip; local↔remote persistence; none provider honest disconnected without OPS; local provider `本机控制（local）· 已连接 · Controller`; real proposal modal → accepted receipt `proposal-recorded-not-dispatched`, `PROPOSED_NOT_DISPATCHED` proposal file and persisted command receipt.
- Not covered in real host: external OPS transport injection (deterministic tests + harness; real isolated OPS integration is R4), S02 stop confirm / S03 unknown reconcile / S05 advisor waiting / S06 mismatch fixtures (require external provider or injected advisor/mismatch state; harness covers them as equivalent rendering evidence; real host covers S01 proposal, S04 disconnected/stale), MCode CLI controller real-host smoke (CLI/MCP covered by tests; real MCode host matrix planned R4/R5).

## Independent review history and remediation

1. First review (`bg_8d0e7296-711f-4485-bc1b-38d5e4f20c2c`) verdict **FAIL**: P1-1 unbound evidence raw PASS shown as current PASS; P2-1 `expected.revision` unchecked; P2-2 MCP stray state dir; P2-3 harness candidate null; P2-4 real-host visual coverage; P2-5 caller-declared semantics. Fixed in `cee2f7b` with regression tests.
2. Second review (`bg_4197ae04-20f3-4f3c-8152-fcf9e0adb3a3`) verdict **FAIL**: P1-R3-1 remote bound PASS with conflicting candidate tree still displayed PASS/effective PASS; P2-R3-1 English 480px stage badges overlapped. P3 notes: propose revision ignored, caller-declared not in Quality, recovery slice 5, screenshot naming/stability/widths, harness env overrides, modal focus trap, real-host coverage for stream/440–520/EN pages. P2-4/P2-5 口径 accepted as non-blocking.
3. Second remediation in `79486d7`:
   - P1-R3-1: remote tree conflict now downgrades bound ci/review PASS to UNKNOWN with mismatch/warning; regression test covers `binding:'bound'` + `evidenceTree` conflict and matching-tree control; local/remote loop also asserts terminal `CI: UNKNOWN` and `effectiveStatus: UNKNOWN`.
   - P2-R3-1: stages wrap with content-sized badges; tabs content-sized flex; harness adds EN 480 + EN 320 stage/tab overlap/clipping/offscreen assertions; English 320 screenshot added.
   - P3: propose+revision rejected; Quality row shows `caller-declared` badge and warning; recovery detail slice 20; harness candidate binding uses git only (no env override); real-host screenshots renamed without width claims, wait for panel settle, record panel/iframe metrics per screenshot, resize loop waits for actual width change; full-page wide screenshot verified complete with 5 tabs.
   - Accepted residuals: S02 screenshot hashes vary with dynamic commandId/time (assertions deterministic); modal initial focus trap not implemented (dialog has role/aria-modal/Escape); real-host stream focus, 440–520 exact interval and non-settings English pages covered by harness not real host; external OPS real transport and MCode CLI controller real-host smoke remain R4/R5; static security audit scans `scripts/`/`lib/` (manual scan confirms new adapter/workbench safe; installer CLI keeps existing sync fs); corrupted command JSON treated as absent by `readJsonOrNull`; read-only SDK list APIs not role-gated; external provider timeout relies on transport rejection.

## Residuals / notes

- Real-host keyboard panel resize lands at measured widths (605 → 461 → 305; interaction 473) rather than exact 480/320; exact 480/320 geometry is asserted in component harness; real host asserts fit at every measured width and records per-screenshot metrics.
- Real host model gateway probed reachable; `/deepstack` rendering does not depend on a model completion.
- Third independent review pending at authoring; AC-10 remains NOT_RUN until it passes.
