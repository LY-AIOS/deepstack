# v0.3.15 R3 — Controller SDK, controller clients & Workbench V2

Status: **R3 final candidate after third independent review (PASS_WITH_COMMENTS) and P2 remediation; final sign-off review pending. AC-10 NOT_RUN until sign-off. R4 not started.**

## Exact candidate and environment

- Code/script candidate: `02cba9e7c1348b1a8caf06ce1366949e98598fa7` / tree `61a61b0d586a89b3e98b468819db84edc06da1a6`.
- Evidence commits after code candidate: `6382d98` (final real Pi-Web host evidence + orphan screenshot removal), `c9f37a9` (component browser report 76/76 bound to SHA/tree), `f5afe08` (K01-K04 closure rebind). Gates below ran at clean `f5afe08`; runtime closure identical to `02cba9e`.
- Host: macOS darwin arm64, Node v26.13.0. Pi-Web `0.22.2` (`/opt/homebrew/bin/pi-web`), Google Chrome via Playwright. Local model profile `magpie/group/gm` at `http://127.0.0.1:3425/v1` (isolated profile, placeholder key `local`, no external credential).
- Isolated HOME / `PI_CODING_AGENT_DIR` / temp git repo; no `~/.pi` or `~/.minimax` profile mutated.

## Offline gates (at clean `f5afe08`)

- `node scripts/verify.mjs`: exit 0, ok true, 31/31 checks; nested full suite PASS (52 files); Windows CI explicit list 52 listed / 52 present.
- `node --test tests/*.test.mjs`: exit 0, tests 559 / pass 559 / fail 0. (An earlier full-suite run hit one pre-existing timing race in `tests/v0313-r2-05-reliability-verification.test.mjs:256`; isolated rerun 5/5 and subsequent full runs 559/559.)
- `node scripts/release-artifact.mjs`: exit 0, ok true, 9/9 checks.
- `node --test tests/v0315-r3-controller.test.mjs`: 11/11 pass.
- `node docs/evidence/v0.3.15/r3-ui-verify.mjs`: ok true, 76/76 assertions, 23 screenshots, 0 console/page errors; report bound to `6382d98` / tree `e0180f0` clean.
- Real Pi-Web host: `node docs/evidence/v0.3.15/run-r3-piweb-host.mjs` → `ok true`, 32/32 checks, 13 screenshots, 0 console/page errors; JSON bound to `02cba9e` / tree `61a61b0` clean; per-screenshot panel/iframe metrics recorded (wide 605, narrow 461, min 305, interaction 473).

## What R3 delivers

### 1. Shared Controller SDK and projection

- `lib/controller-sdk.mjs`: Controller-only role gate (Worker with grants rejected `role-not-controller`, no inherited ability); structured commands `propose/message/pause/resume/stop/retry/takeover` with ID/target/payload validation, payload whitelist and size bounds; explicit receipt states/stages/history/reconcile attempts/sanitized detail; idempotency by command fingerprint (same ID + same command replays stored receipt; different content rejects `idempotency-conflict` without overwriting).
- Target currency: stale attempt rejected `stale-attempt`; `expected.revision` type-validated and compared against provider `inspectTarget().revision`, rejecting `stale-revision` (including missing provider revision) before execute; `propose` rejects `expected.revision` as not applicable.
- Local provider records proposals `PROPOSED_NOT_DISPATCHED` and messages `NOT_CONFIRMED` local-only (never claims dispatch/delivery); pause/resume/stop/retry/takeover decline `unsupported`. External provider is injected transport only; timeout/error after send → `unknown` without auto-retry; reconcile queries same commandId and only unknown receipts; stop/takeover require bound approval plus provider-verified `terminated` (takeover also `writerFenced`), else `unknown/effect-unverified`.
- `lib/workbench-view.mjs`: single normalized projection for web/terminal. Missing metrics stay `null` → `—`. Evidence fail-closed in local and connected remote paths: any CI/review check whose `binding !== 'bound'`, any per-record candidate-tree conflict, or an overall `evidence.tree` conflict (local) / `quality.evidenceTree` conflict (remote, including `binding:'bound'`) downgrades PASS checks to `UNKNOWN` while retaining raw PASS, sets mismatch/evidence-mismatch and `effectiveStatus: UNKNOWN`; bound PASS with matching tree remains PASS; formal acceptance stays `NOT_QUALIFIED` without authority. Stale/disconnected remote drops cached counts/tasks/writes; connectors hidden until enabled; fixed design version `74b385b6fd51e7bb5dce54941994bf515d2f2125` untouched.
- Caller-declared review identity follows existing R1 semantics (bound review PASS stays effective, formal acceptance NOT_QUALIFIED) and is surfaced explicitly in Workbench overview attention, Quality `caller-declared` badge and `review-identity-caller-declared` warning; recovery detail bounded to 20 codes.
- `scripts/deepstack.mjs`: `controller` command family with machine-readable output; existing install/status/config commands preserved.
- `adapters/controller-mcp/mcp-stdio-server.mjs`: local stdio MCP (newline/Content-Length JSON-RPC, no network/external deps). When repository state directory is unavailable, write tools return `repository-state-dir-unavailable` and `controller_status` reports `stateAvailable:false` without creating any stray directory/file.

### 2. Pi-Web Workbench V2 and controller client

- `extensions/deepstack-pi/web/workbench.js`: self-contained single-file module (no imports/external deps). Persistent five-tab shell (总览/任务/协作/质量/洞察) + independent settings entry; local/remote view switch; focus/draft preservation across stream updates; 480/320 responsive layout with host palette and `prefers-color-scheme: dark`; zh/en; no fabricated progress/chart markup.
- Narrow/i18n layout: stage badges wrap with content-sized flex; tabs content-sized flex (no overlap EN 480/320). Geometry assertions check stage badges and tabs for pairwise overlap, clipping and offscreen overflow at EN 480 and EN 320.
- Remote settings provider identity: for injected external provider, Control Provider select shows disabled selected option `OPS · <providerId>` (never falls back to `未配置（none）`); Save sends only refresh (never `controller-set-provider` that would downgrade preference). Local/none options remain editable for local provider selection. Asserted in harness (76 assertions incl. selected/disabled value and sent-message check).
- Real interactions: proposal modal, message preview, stop/pause confirmation, unknown receipt + reconcile, stale banner, advisor waiting + cancel, evidence mismatch warning, honest disconnected state. Remote subtitle derives provider from actual connection: `本机控制（local）` / `未配置（none）` / external `OPS · id · …`.
- `extensions/deepstack-pi/index.js`: injectable external `options.controllerProvider` or opt-in local provider via prefs `controlProvider:'local'`; validated UI messages; controller commands (stop/takeover require `confirmed:true` and recorded approval); reconcile/advisor cancel; snapshot feeds shared projection.
- `extensions/deepstack-pi/lib/workbench-state.js`: persisted `viewMode`, `controlProvider`, connector prefs (legacy preserved). `lib/core-loader.js`: optional async loading of controller SDK/view; absent core fail-closed UNKNOWN.
- Installer fix for real Pi-Web: managed install stages extension `web/` assets into loader target and sets `webBase:'./web'`; regression test asserts staged digest matches source and loader override.

### 3. Evidence levels (kept separate)

- Component browser harness (`r3-ui-verify.mjs` → `r3-ui/r3-ui-report.json`, `r3-ui/screenshots/*.png`, 23 screenshots): real `workbench.js` + shared projection in system Chrome via Playwright; all five tabs local/remote, settings, zh/en (EN 480/320 geometry), 480/320 zh, dark/light, S01–S06, advisor waiting, mismatch, keyboard nav, focus/draft retention during stream updates, external provider select/save. Report derives candidate SHA/tree and clean worktree from git itself and asserts binding (76/76). Not claimed as real host.
- Real Pi-Web host (`run-r3-piweb-host.mjs` → `r3-piweb-host.json`, `r3-ui/real-host/*.png`, 13 screenshots): 32/32 checks on candidate `02cba9e` clean. Real unified CLI install, real Pi-Web 0.22.2, Chrome drives project picker + `/deepstack`, `/api/web-plugins` 200, installed iframe renders Workbench V2; five tabs zh/en, host window screenshot (1440×950 viewport; not fullPage) complete with no panel clipping, five tab screenshots at wide width, dark palette change, narrow/min/interaction widths 461/305/473 with per-screenshot metrics; explicit caller-declared attention; zh→en→zh prefs round-trip; local↔remote persistence; none honest disconnected; local provider connected subtitle; real proposal modal → accepted receipt, `PROPOSED_NOT_DISPATCHED` proposal file and persisted command receipt.
- Not covered in real host: external OPS transport injection (deterministic tests + harness; real isolated OPS integration is R4), S02 stop confirm / S03 unknown reconcile / S05 advisor waiting / S06 mismatch fixtures (harness covers as equivalent rendering evidence), MCode CLI controller real-host smoke (planned R4/R5).

## Independent review history and remediation

1. Review 1 (`bg_8d0e7296-711f-4485-bc1b-38d5e4f20c2c`): **FAIL** — unbound evidence PASS, revision unchecked, MCP stray dir, harness candidate null, real-host coverage, caller-declared semantics. Fixed in `cee2f7b`.
2. Review 2 (`bg_4197ae04-20f3-4f3c-8152-fcf9e0adb3a3`): **FAIL** — remote bound tree-conflict PASS still PASS; EN 480 stage overlap. Fixed in `79486d7`; P2-4/P2-5 口径 accepted as non-blocking.
3. Review 3 (`bg_316776bd-eb65-49bb-8c87-b57b93a49dd9`): **PASS_WITH_COMMENTS** — P1/P2 verified closed (independent counterexample: remote bound+tree conflict → UNKNOWN/effective UNKNOWN; EN 480/320 stage+tabs no overlap/clip; clean clone reruns 74/74 and 32/32). Unique new P2: remote external provider settings select fell back to `none` and Save could send `controller-set-provider:none`; P3: local `evidence.tree` conflict not downgrading checks, orphan screenshot, "full-page" wording, EN 480 wrapping deviation, prior residuals. Accepted candidate conditionally on fixing P2.
4. Final remediation in `02cba9e`:
   - P2: external provider rendered as disabled selected `OPS · <id>`; Save skips `controller-set-provider`; harness asserts selected/disabled and no provider message on save; screenshot updated.
   - P3: local `evidence.tree` conflict downgrades ci/review PASS with test; orphan `real-host-overview-default-full.png` removed; wording corrected to host window viewport; EN 480 wrapping kept (no overlap/clip, geometry asserted).
   - Accepted residuals (non-blocking, recorded): S02 screenshot bytes vary with dynamic commandId/time (assertions deterministic); modal has role=dialog/aria-modal/Escape but no initial focus trap; real-host stream focus, exact 440–520 interval, and non-settings English pages covered by harness/tests not real host; exact 480/320 geometry harness-asserted while real host measured 605/461/305/473; external OPS real transport, MCode CLI controller real-host smoke belong to R4/R5; security-audit static scan scope `scripts/`/`lib/` (manual scan of new files clean; installer CLI keeps existing sync fs); corrupted command JSON treated as absent; read-only SDK list APIs not role-gated; external provider timeout relies on transport rejection; EN 480 stage badges wrap (design deviation, no overlap/clip).
- Final sign-off review pending at authoring; AC-10 remains NOT_RUN until it passes.
