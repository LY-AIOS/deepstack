# DeepStack architecture — product foundation

Status: adopted design direction for v0.3.15, not a claim of implementation or production qualification. Baseline: v0.3.14, 9322223b0b0ca0da4fc26002e008428156be72ae. The version-specific scope and release gate are in [V0.3.15-CONTRACT.md](V0.3.15-CONTRACT.md). Existing task, authorization and evidence contracts remain authoritative for their implemented versions until an explicit compatible change is tested and adopted.

## Purpose and non-goals

DeepStack makes existing coding agents more reliable, observable, configurable and verifiable, for individual development, teams and optional external automation. It is not a coding-agent runtime, model gateway, IDE, package manager for other plugins, second scheduler, identity provider or production acceptance authority. One repository, one primary npm package, a modular monolith; optional adapters may be absent. No database, message broker or new background service is required for standalone use. No consumer-specific hosts, credentials, private contracts or local paths in the public repository.

## Architecture and ownership

```mermaid
flowchart TD
  UI[Controller: Pi-Web / MCode / CLI] --> APP[Application services and typed projections]
  APP --> LOCAL[Local standalone provider]
  APP --> EXT[Optional external control provider]
  EXT --> OPS[External authority / OPS]
  OPS --> W[Authorized worker sessions]
  LOCAL --> W
  W --> H[Pi family or MCode CLI runtime adapter]
  H --> C[Engineering core]
  H --> A[Advisor and collaboration]
  A --> C
  C --> E[Evidence and independent verification]
  UI --> APP
```

| Logical subsystem | Responsibilities |
|---|---|
| Engineering Core | Task/attempt, risk, authorization and lease rules, verification, evidence, recovery. Pure rules separated from filesystem/Git effects when justified. Preserve existing protocol semantics. |
| Advisor & Collaboration | Advisory policy, one owner per session, bounded requests, model-independent advice, independent Reviewer boundary. |
| Executor Runtime | Host lifecycle, actual capability checks, tool interception, model selection and usage, cancellation, checkpoint/recovery; Pi and Pi-Web share a family adapter. |
| Controller SDK | Explicit provider selection, bounded queries, command submission/receipt reconciliation, event cursors, human intervention, MCP adapter. Does not schedule or grant permission. |
| Workbench V2 | Local and remote views of shared projections, CLI/TUI alternatives, settings. No independent state interpretation. |
| Installer & Configuration | One npm release, host-native registrations, profile detection, plans, ownership, upgrade/rollback, effective config provenance. |
| Evaluation & Reliability | Real tasks, adversarial tests, host/model/artifact qualification, performance, distribution and reproducibility. |

Dependency direction: core must not import host, UI, network, OPS or connector implementations. Application services consume core and narrow capability interfaces; host, transport and UI adapters depend inward. Explicit external I/O remains in adapters, not hidden in lib/scripts; current static security gates remain enforced. Installer is not runtime. Add interfaces only for observed consumer differences; no mandatory dependency injection framework, registry service or speculative abstraction. Existing lib/paths and CLI remain compatible unless an independently tested migration is adopted.

## Authority and state

Task intent comes from the designated issue/task source; code from Git; attempts and lease evidence from DeepStack protocol; actual runtime state from the host; scheduling/authorization/official receipt from designated external authority when managed; tests from actual runners; formal review from an independent Reviewer bound to candidate SHA/tree and attempt. UI, MCP, client cache, model prose and Advisor never acquire authority by asserting it. A task may be Open in Issues, Running in OPS, attempt 2 in the envelope, and CI NOT_RUN simultaneously. Keep separate facts with source, freshness, identity and reason. Unknown, unavailable, stale and denied are not success or zero. No fictional percentages.

Public contract families: Task, Attempt, Capability, Authorization, Event, Command, Evidence, Configuration. Reuse existing schemas and version them explicitly only when necessary. Preserve canonical repo identity, task/attempt/session/run, baseline and candidate SHA/tree, authorization and event ordering. Commands carry stable request IDs, expected identity, scope and receipts; timeouts mean unknown outcome until reconciliation. Reject stale/foreign attempt, duplicate conflicting request, invalid evidence and revoked authorization. Capability claims are current-version evidence, not a static marketing flag. Separate host capability, model capability, and actual qualification for their configuration/artifact combination.

## Roles, deployment and trust

Standalone works without external accounts or services; local work uses existing host rights. Controller requests scoped actions, observes and assists. Worker executes authorized work. Advisor supplies advice only, Reviewer independently assesses a fixed candidate, neither grants formal acceptance. Role settings enable functionality, not permission. Pi-Web can expose local and remote views, but credentials/session roles remain isolated. Mac/office Controller may disconnect without cancelling authorized Linux work. In managed integration, OPS is sole automated scheduler and acceptance authority; Controller never bypasses it by directly prompting a worker. External control provider interfaces do not create a universal scheduler. The existing bridge stays loopback-only and isolated-experimental-lab; new remote transport is admitted only through consumer-controlled authenticated boundaries, never by relaxing existing checks.

Personal/Team/Automation are feature presets, not security levels. Default: local, external connectors and paid Advisor off. User/project/host/session preferences cannot widen higher-level enforced policy. Effective values include provenance, explicit invalid config, capability-based availability; credentials referenced from host or protected provider, not copied into repository, browser, or logs. No implicit network, account creation or auto-installation. Explicit data-destination permission required before forwarding private transcripts/code; redaction is defense in depth, not a guarantee.

## Evolution and references

Keep the core dependency-free and prefer host-native behavior. Preserve stable semantics, not fixed brands or folder layouts. Standards to study before extending: [Agent Skills](https://agentskills.io/), [ACP](https://agentclientprotocol.com/), [MCP](https://modelcontextprotocol.io/), [Codex](https://github.com/openai/codex), [Pi](https://github.com/earendil-works/pi), [Pi-Web](https://github.com/agegr/pi-web), [MiniMax Code](https://github.com/MiniMax-AI/minimax-code), [Vercel Skills](https://github.com/vercel-labs/skills), [Oh My Pi](https://github.com/can1357/oh-my-pi), [Argo CD](https://github.com/argoproj/argo-cd). Borrow protocol/lifecycle, installation, advisory watchdog and reconciliation concepts, not whole runtimes. Before introducing any dependency verify exact release/license, maintenance, transitive dependencies, vulnerabilities, package size and operational impact; no new third-party runtime dependency is approved by this document. Use reproducible real task evidence to replace or remove redundant capabilities as hosts improve. v0.4.x public API stabilization is contingent on actual consumers; v1.0 requires explicit compatibility policy and stable operational evidence, not an arbitrary date.
