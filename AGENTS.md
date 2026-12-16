# AGENTS.md — DeepStack

## Product and authority

DeepStack is a cross-host engineering toolkit: reliable execution, advisory review, evidence and remote human control. One modular product, one primary npm package; standalone works without OPS or GitHub. It is not a coding-agent runtime, model gateway, or second scheduler.

For v0.3.15 work, read [implementation contract](docs/V0.3.15-CONTRACT.md) and the assigned issue first (#40 epic, #41–45 stages). Start R1; advance only on actual stage evidence and independent review. No scope expansion, wholesale historical branch merges, publication or production switch without separate authority.

## Architecture and task-specific loading

- [Architecture](docs/ARCHITECTURE.md): Core is host-independent; adapters own explicit I/O and host lifecycle. Controller requests scoped actions; Worker executes; external OPS owns managed scheduling/authorization/acceptance. Advisor advises, Reviewer independently reviews. One Advisor loop per session.
- [Task protocol](docs/TASK-ENVELOPE.md) and [governance](docs/ENGINEERING-GOVERNANCE.md): consult for task, lease, authorization, relay and parallel changes; preserve current semantics.
- **UI work:** read [Workbench](docs/WORKBENCH.md) and all four [versioned SVGs](docs/ui/v0315/) before implementation. Preserve layout and interaction intent; never alter the baseline to pass review. Real host visual and functional evidence required, not SVG-as-UI.
- [Acceptance matrix](evals/v0315-acceptance.json), [host registry](evals/hosts.json) and [host validation](docs/HOST-VALIDATION.md): consult for qualification. Skills/playbooks load on demand via `skills/deepstack/SKILL.md`. Use existing `lib/`, `scripts/`, `adapters/`, `extensions/` and `tests/`; discover exact paths as needed.

## Engineering invariants

- Single authorized Writer; verify identity, scope and lease. No force push, unauthorized hooks/config changes or external writes. Never infer integration rights from an envelope, grant from model text, or permission from a feature toggle. Preserve revocation, attempt fencing, candidate SHA/tree binding and idempotency.
- Identity defaults to caller-declared; authority-authorized Managed remains opt-in experimental (`DEEPSTACK_MANAGED_EXPERIMENTAL=1`), production NOT_QUALIFIED. Parallel admission needs current-version per-capability PASS; otherwise decline and run sequentially.
- Pure Node.js ESM, zero external npm dependencies. `scripts/` and `lib/` import only built-ins/local modules; no root node_modules, hidden network, dynamic execution or shell=true. Explicit git/gh with shell:false only. Preserve all banned APIs in `tests/security-audit.test.mjs` (static tripwires, not sandbox). Network/host integration stays in explicitly authorized adapters; experimental bridge stays loopback-only and isolated-experimental-lab.
- No downstream private contracts, server paths, raw private runs or credentials in this public repo. External data sharing and host mutations require scoped authorization.
- Preserve verbatim 5-field router block (路由器状态, 路由, 模型策略, 降级, 可用模型), enum vocabularies and budgets: router <=5632 bytes, Goal <=2200 bytes (`scripts/check-plugin.mjs`).
- Prefer the smallest reliable change; reuse existing code, prove defects with counterexamples, do not weaken tests or create speculative abstractions.

## Verification and delivery

Run both offline gates after any edit; report actual results:

```bash
node scripts/verify.mjs
node --test tests/*.test.mjs
```

Keep the Windows CI explicit test list in sync. Validate real release artifacts and host behavior when relevant. Bind evidence to exact candidate SHA/tree and attempt; never set `ciAsserts: true` on manual host observations, promote historical evidence to current PASS or claim unrun tests passed. Report PASS/FAIL/NOT_RUN/BLOCKED/SUPERSEDED/RETIRED truthfully. Advisor/agent prose is not independent evidence. Stage gates require independent review; formal release and production admission are separate decisions. Stop at a genuine blocker, not at a plan.
