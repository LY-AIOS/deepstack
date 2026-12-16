# R1 H04 historical lock-case mapping (v0.3.15)

Source of the historical cases: `archive/host-verify-20261204` (head `f6dd992b7fcd4bbdc0a9506c84ac27855bd255a7`), file
`tests/h04-task-lock.test.mjs` and `evals/repro-h04-escalate-redispatch-race.mjs`. The branch is not merged,
rebased or cherry-picked. Its narrow per-task `.task-op.lock` was superseded by the current
`.tx.lock` transaction in `lib/task-envelope.mjs`.

| Historical case | Current disposition | Current runtime evidence |
| --- | --- | --- |
| Busy lock fails escalate/redispatch closed with no event; after release escalate passes | COVERED + RERUN under `.tx.lock`, `UNKNOWN envelope-tx-busy`; explicit named recovery replaces manual unlink | `tests/v0315-r1-h04-mapping.test.mjs` case 1; `tests/envelope-security-concurrency.test.mjs` SIGKILL/R04a |
| Dead holder swept after 300s, fresh lock never stolen | SUPERSEDED / RETIRED: current contract never steals by timestamp; stale and fresh both fail closed until named `recoverTaskLock` | `tests/v0315-r1-h04-mapping.test.mjs` case 1 (lock backdated 1h, still refused); `tests/envelope-security-concurrency.test.mjs` R04a / R04 review |
| Dispatch-first linearizes: stop lands on attempt 2, no `redispatch-after-escalation`, no lock residue | COVERED + RERUN (asserts attempt 2, empty problems/notes, no `.tx.lock` residue) | `tests/v0315-r1-h04-mapping.test.mjs` case 3; barrier race in `tests/envelope-security-concurrency.test.mjs` |
| Stop-first keeps redispatch refusal honest (`FAIL task-escalated`) | COVERED + RERUN | `tests/v0315-r1-h04-mapping.test.mjs` case 2; `tests/task-envelope.test.mjs` |
| Invalid task id rejected without touching filename-derived lock path | COVERED + RERUN (escalate, redispatch, recover, inspect) | `tests/v0315-r1-h04-mapping.test.mjs` case 4; `tests/task-envelope.test.mjs` |

Cross-process barrier race, linked worktrees, cross-layer release/break fencing, SIGKILL without
auto-steal and owned-member recovery remain in `tests/envelope-security-concurrency.test.mjs`.

Rerun command:

```bash
node --test tests/v0315-r1-h04-mapping.test.mjs tests/envelope-security-concurrency.test.mjs
```

No historical environment-specific runbook was copied and no old lock implementation was restored.
