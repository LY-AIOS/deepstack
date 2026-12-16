# v0.3.15 R3 — Controller SDK, controller clients & Workbench V2

Status: **R3 code/evidence candidate ready for independent review; AC-10 NOT_RUN pending independent visual + functional review. R4 not started.**

## Exact candidate and environment

- Code/script candidate: `f6726223759912f5c62270e8249bcbb20c032a28` / tree `306f29c706914af751cf3c0e7681f7eb690aa2a1`.
- Evidence commits after code candidate: `dc662ca` (real Pi-Web host JSON + screenshots), `f9f38a9` (K01-K04 closure rebind). Gates below were run at clean `f9f38a9` (runtime-closure content identical to `f672622`).
- Host: macOS darwin arm64, Node v26.13.0. Pi-Web `0.22.2` (`/opt/homebrew/bin/pi-web`), Google Chrome via Playwright. Local model profile `magpie/group/gm` at `http://127.0.0.1:3425/v1` (isolated profile, placeholder key `local`, no external credential).
- Isolated HOME / `PI_CODING_AGENT_DIR` / temp git repo; no `~/.pi` or `~/.minimax` profile mutated.

## Offline gates (at clean `f9f38a9`)

- `node scripts/verify.mjs`: exit 0, ok true, 31/31 checks; nested full suite 558 tests PASS (52 test files); Windows CI explicit list 52 listed / 52 present.
- `node --test tests/*.test.mjs`: exit 0, tests 558 / pass 558 / fail 0.
- `node scripts/release-artifact.mjs`: exit 0, ok true, 9/9 checks.
- `node --test tests/v0315-r3-controller.test.mjs`: 10/10 pass (SDK role/validation, local provider, external timeout/unknown/reconcile/approval/fencing, CLI, MCP stdio, shared projection, Pi-Web injected provider, local provider opt-in, Workbench V2 source contract, Pi-Web managed install web staging).
- `node docs/evidence/v0.3.15/r3-ui-verify.mjs`: ok true, 71/71 assertions, 22 screenshots, 0 console errors, 0 page errors (real `workbench.js` + `lib/workbench-view.mjs` component harness, system Chrome).

## What R3 delivers

### 1. Shared Controller SDK and projection

- `lib/controller-sdk.mjs`: single Controller role gate (a Worker with grants is rejected and inherits nothing); structured commands `propose/message/pause/resume/stop/retry/takeover` with commandId/target/payload validation, payload whitelist and size bounds; explicit receipt states and stage timestamps (`proposed/accepted/delivered/effected/rejected/unknown/unsupported`), bounded replay, history/reconcile attempts and sanitized detail; command fingerprint idempotency (same ID + same command replays stored receipt; same ID + different content rejected as `idempotency-conflict` without overwriting the original).
- Local repository provider: records proposals as `PROPOSED_NOT_DISPATCHED` and messages as local-only with `NOT_CONFIRMED` delivery (never claims dispatch/delivery); pause/resume/stop/retry/takeover decline as unsupported with reasons. External provider adapter: injected transport only; timeout/exception after send becomes `unknown` (no automatic retry); reconcile queries the same commandId and only for unknown receipts; stop/takeover require a recorded approval bound to action/target/attempt and provider-verified termination (takeover also requires writer fencing), otherwise the receipt stays `unknown/effect-unverified`.
- `lib/workbench-view.mjs`: single normalized Workbench projection for web and terminal renderers. Missing metrics stay `null` (rendered `—`); evidence raw PASS with tree mismatch / unbound / unverified identity becomes an effective warning, never current PASS or formal acceptance; stale/disconnected remote state drops cached counts/tasks (no live cache masquerade); GitHub/OPS sources are hidden until explicitly enabled; fixed design version `74b385b6fd51e7bb5dce54941994bf515d2f2125` untouched.
- `scripts/deepstack.mjs`: `controller` command family (status/capabilities/tasks/events/receipts/approvals/propose/message/pause/resume/stop/retry/takeover/reconcile/approve) with machine-readable output; existing install/status/config commands preserved.
- `adapters/controller-mcp/mcp-stdio-server.mjs`: local stdio MCP tools over the same SDK (no network, no external deps), newline and Content-Length JSON-RPC.

### 2. Pi-Web Workbench V2 and controller client

- `extensions/deepstack-pi/web/workbench.js`: rewritten self-contained single-file module (no imports/external deps). Persistent five-tab shell (总览/任务/协作/质量/洞察) + independent settings entry; local/remote view switch; focus and draft preservation across stream updates; responsive 480 / 320 layouts with host CSS variables and `prefers-color-scheme` dark theme; zh/en; no fabricated progress/chart markup.
- Real interactions: proposal modal, message preview, stop/pause confirmation, unknown receipt + reconcile, stale banner, advisor waiting + cancel, evidence mismatch warning, honest disconnected state. Remote subtitle now shows the actual provider (`本机控制（local）` / `未配置（none）` / external `OPS · id`) instead of hardcoding OPS.
- `extensions/deepstack-pi/index.js`: injectable external `options.controllerProvider` or opt-in local provider via prefs `controlProvider:'local'`; validated UI messages for view mode, connectors, provider, test-connection, controller command (stop/takeover require `confirmed:true` and record an approval), reconcile, advisor cancel; controller snapshot injected into the shared projection.
- `extensions/deepstack-pi/lib/workbench-state.js`: persistent `viewMode`, `controlProvider`, connector prefs (legacy fields preserved).
- `extensions/deepstack-pi/lib/core-loader.js`: optional async loading of `controller-sdk.mjs` and `workbench-view.mjs`; absent core stays fail-closed UNKNOWN.
- Installer fix from real Pi-Web probing: managed install stages the extension `web/` assets into the loader target and sets loader `webBase:'./web'` (`extensions/deepstack-pi/install.mjs`, `resolveExtMetaAsync` in `index.js`); regression test asserts staged `web/workbench.js` matches source and loader carries the override. Before this, the dev-link loader resolved `claim-ui` against its own directory and real Pi-Web returned 404 / fell back to TUI.

### 3. Evidence levels (kept separate)

- Component browser harness (`docs/evidence/v0.3.15/r3-ui-verify.mjs` → `r3-ui/r3-ui-report.json`, `r3-ui/screenshots/*.png`): real `workbench.js` + real shared projection in system Chrome via Playwright; covers all five tabs local/remote, settings, zh/en, 480/320, dark/light, S01–S06 states including unknown receipt + reconcile, stale/disconnected, advisor waiting, evidence mismatch, keyboard tab navigation, focus/draft retention during stream updates. Not claimed as real host.
- Real Pi-Web host (`docs/evidence/v0.3.15/run-r3-piweb-host.mjs` → `r3-piweb-host.json`, `r3-ui/real-host/*.png`): 30/30 checks PASS on candidate `f672622` / tree `306f29c`, clean worktree at run start, Pi-Web 0.22.2. Real unified CLI install into isolated agent dir; real Pi-Web server; actual Chrome drives the UI project picker + `/deepstack` command; `/api/web-plugins` 200; iframe renders installed `workbench.js`; five tabs, `Pi-Web · 本地 · Local developer`, seeded DS-R1 / Attempt 1 / `magpie/group/gm`; all five tabs + settings fit without horizontal/vertical crop at default panel (605px), narrow (341px), and host-minimum (300px) widths; zh→en→zh round-trip persists prefs and updates iframe; local↔remote view switch persists; none provider shows honest disconnected without OPS label; opt-in local provider shows `本机控制（local） · 已连接 · Controller`; a proposal submitted through the real modal produces an accepted receipt, `controller/proposals/<id>.json` with `PROPOSED_NOT_DISPATCHED`, and a persisted command receipt with reason `proposal-recorded-not-dispatched`.
- Not executed in real host: external OPS transport injection (covered by deterministic tests and harness; real isolated OPS integration is R4), MCode CLI controller client smoke (SDK/CLI/MCP covered by tests; real MCode CLI host evidence for R3 not yet run — planned in R4/R5 host matrix).

## Residuals / notes

- Real-host right-panel keyboard resize does not land on exact pixel targets; recorded actual host panel/iframe widths vary per run (this run 605 → 341 → 300, interaction ~604). Exact 480/320 geometry is asserted in the component harness; real host asserts fit at every measured width.
- Real fixture review evidence is caller-declared/isolated-lab, so overview shows the honest “恢复诊断存在问题。” attention; no formal current PASS is displayed.
- Model gateway reachability was probed true; `/deepstack` command rendering does not depend on a model completion.
- External provider timeout/unknown/reconcile/approval/fencing, stop/takeover confirmation, idempotent replay and stale-attempt rejection are deterministic test/harness evidence, not real OPS host evidence (R4 scope).
- Independent review: pending at authoring time; AC-10 remains NOT_RUN until functional + visual review completes.
