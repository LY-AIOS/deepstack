# Workbench V2 — local and remote experience

Status: frozen design target; not implementation evidence. Scope [v0.3.15 contract](V0.3.15-CONTRACT.md). One design language, one normalized projection, separate rendering adapters. Pi-Web primary graphical surface, MCode CLI and Pi TUI primary terminal surfaces; retain Desktop Mini App compatible where available. Do not introduce a mandatory web framework or standalone desktop application.

## Layout

In Pi-Web preserve native right-side workbench and host integration; width target 440–520px, minimum supported 320px without horizontal overflow. Expand only via supported host surface; no forced new window. Follow light/dark host theme, Chinese/English, accessible labels and keyboard navigation, ~14px body, 12px supporting labels, 18–20px headings. No fabricated progress bars or decorative charts. Keep tab, selected task, scroll and input stable during stream updates; no full rerender that loses focus. Settings at top right, five tabs: Overview / Tasks / Collaboration / Quality / Insights. Local development vs Remote control view switch does not grant role or mutate identity. Hide unavailable connectors after opt-out; never show cached data as live.

| Page | Local | Remote |
|---|---|---|
| Overview | Current task/attempt, runtime stage, next action, lease, blocker | Projects, running/queued/blocked/review counts, connection freshness, attention required |
| Tasks | Bound session, local issues/task files, repo Issues | Optional cross-project OPS tasks; select immutable task identity and current attempt |
| Collaboration | Advisor mode/model/interval, actual requests, replies, budget and outcome; reviewer identity | Worker, Advisor, Reviewer, human intervention, instruction/approval history and receipts |
| Quality | Candidate SHA/tree, checks, CI and review binding, local vs formal qualification | Evidence details, status and authoritative acceptance, open source links |
| Insights | Actual runtime, token/cache/cost/latency, recovery/diagnostics | Node availability, measured usage and event lag, bounded history |
| Settings | Host model reference, advisor, language, scope, config provenance | Provider connection, capabilities, rights, installation/profile and diagnostics |

## Interactions and state

Controller creates task proposal with scope/acceptance, submits through authorized provider, reads command receipt; supplement/correct within scope; request pause/stop/retry/takeover only where provider admits. Distinguish accepted/delivered/effected/unknown; duplicate command uses same ID; stale attempt disallows action. Confirmation displays target, current attempt, operation scope, risks; buttons remain disabled while state is unknown or not authorized. No shell or remote arbitrary write. GUI actions use deterministic SDK, not a model prompt. CLI has equivalent machine-readable status and commands, no Desktop dependency.

Use shared projections for candidate/attempt/task and evidence; compare candidate tree, SHA, attempt and applicable source. Show raw PASS separately from effective current evidence; unbound or stale is UNKNOWN/STALE, never current PASS. Local fallback recent envelope clearly unbound. Render actual permissions and capability reason, NOT_RUN vs missing vs failure; last seen and source. On disconnect mark stale immediately, reconnect with cursor or bounded snapshot; gaps explicit. External task source independent from DS state. No credentials, full transcripts or uncontrolled logs in browser. Bounded pagination/filtering; OPS state aggregation server-side, not repeated full evidence/hash/git scans.

Acceptance: real host renders all five tabs, settings, both enabled views, stream/resize/theme/i18n, keyboard/focus, fault-injected missing/stale/conflicting evidence; same fixture gives same normalized result in terminal/web; real command receipts and failure states shown. Static HTML inspection alone is insufficient. UI snapshot/test artifacts are illustrative, not host qualification. Advisor mode controls reflect effective native/extension state and capability, never double-enable.

## Versioned visual baseline (v0.3.15)

The SVG references below are the visual implementation target, not screenshots of a working product. All values and controls are examples. Load these directly from the checked-out repository before UI implementation; do not regenerate the design from a textual description alone.

- [01 — local workbench: all five pages and settings](ui/v0315/01-local-workbench.svg)
- [02 — controller workbench: all five pages and settings](ui/v0315/02-controller-workbench.svg)
- [03 — proposals, intervention, receipts, disconnected/stale, Advisor waiting and wrong candidate](ui/v0315/03-interaction-states.svg)
- [04 — 320px layout, dark theme and CLI/TUI semantic reference](ui/v0315/04-responsive-terminal.svg)

![Local workbench](ui/v0315/01-local-workbench.svg)

![Controller workbench](ui/v0315/02-controller-workbench.svg)

### Visual and UX fidelity gate

Standard right panel 480px reference, supported 440–520px and 320px minimum. Spacing 4/8/12/16/24px; body 14px, secondary 12px, section headings 17–20px. Neutral surfaces, thin borders, restrained status colors; host palette overrides exact sample colors. Preserve 5 main tabs + settings, mode switch, meaningful page hierarchy, visible source/identity and command receipts. SVG is not runtime code: implement accessible semantic controls and real data, not an SVG screenshot used as the UI. Native CLI/TUI uses equivalent semantics, not the exact graphical layout.

R1 shared projection must support the state examples; R3 before coding, read this section and all four SVGs from the exact authorized revision. Deliver real host screenshots matching equivalent example states (mask dynamic values only), at 480px and 320px, light/dark, Chinese/English; inspect all tabs, settings, control confirmation, stale/unknown, advisor waiting, and evidence mismatch; check focus, keyboard, resize, long labels and stream updates. Use automated geometry/screenshot assertions where stable, plus independent visual and interaction review. A screenshot match alone cannot pass AC-10: validate real state and actions, scope/receipt/denied behavior, no fabricated values, and accessibility. Record artifact hashes and explain intentional differences; material layout/interaction changes require design authority approval. Do not edit the reference SVG to make an incorrect implementation pass. Existing host constraints may require a documented equivalent, not unsupported promises.

`docs/ui/v0315/` is the design source, not runtime packaging. No extra framework, no new feature scope. Visual review and host behavior remain NOT_RUN until actual implementation is tested.
