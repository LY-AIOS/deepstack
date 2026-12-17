# v0.3.15 R1 stage evidence

Baseline: v0.3.14 release `9322223b0b0ca0da4fc26002e008428156be72ae`; authorized main before R1:
`b99372566b8d0f54f3754fe295a57af39c45023c` (design commits `eb68752` and visual pin `7debb7f`/`74b385b`).

## Baseline gate and closure rebinding

Initial `node scripts/verify.mjs` on the clean baseline: `ok:false, ran:31, passed:30, failed:1`.
The only failure was `tests/d4-d5-kit.test.mjs:134` (committed K01-K04 evidence bound to
`bd6d2228`), caused by design commit `eb68752` adding `evals/v0315-acceptance.json`, which is
inside the runtime closure (`evals/*.json`). No test or assertion was weakened; the existing
`docs/evidence/v0.3.12-d4-d5/reproduce-k01-k04-counterexamples.mjs` regenerated the evidence
against the R1 candidate, and the evidence commit follows the closure commit.

## Contract consumers identified (R1)

- Shared projection: `lib/state-projection.mjs` is consumed by
  `extensions/deepstack-pi/lib/workbench-state.js` (`collectWorkbenchRuntimeSnapshotAsync`),
  surfaced by `extensions/deepstack-pi/index.js` (workbench props) and
  `extensions/deepstack-pi/web/workbench.js` (verification tab). The extension loads root core
  modules through `extensions/deepstack-pi/lib/core-loader.js` (async optional imports), not a
  static root import, so a standalone unpacked extension tarball still loads and fails closed to
  UNKNOWN when core modules are absent.
- Effective configuration: `lib/effective-config.mjs` is consumed by the workbench snapshot
  (`configStatus`, `qualityGateStatus`, `effectiveConfig`) and `scripts/deepstack.mjs config`.
- Installer/CLI: `lib/installer.mjs` + `scripts/deepstack.mjs` (`deepstack` bin) detect/plan/status/
  install/config; `install --apply` delegates to existing `extensions/deepstack-pi/install.mjs`;
  `status` mirrors native status including pinned build-manifest verification.
- Stricter legacy assertions: `tests/r1-p1-remediation.test.mjs` and
  `tests/v0313-r2-01c-workbench-binding.test.mjs` now expect effective UNKNOWN with raw status
  preserved for unbound/incomplete evidence and require task + attempt + candidate SHA + candidate
  tree for a bound review.
- Unchanged protocols: `lib/task-envelope.mjs`, `lib/writer-lease.mjs`, `lib/review-evidence.mjs`,
  `lib/ci-evidence.mjs` were not modified.

## R1 deliverable to test mapping

- `tests/state-projection.test.mjs`: bound PASS, wrong tree/SHA/attempt/task, unbound CI/review,
  malformed identities, real workbench consumer, missing-core fail-closed fallback.
- `tests/effective-config.test.mjs`: defaults/provenance, layered overrides, enforced policy
  cannot be widened or narrowed, invalid enum/shape/unknown key/bad JSON fail closed, workbench
  consumption.
- `tests/installer.test.mjs`: host detect (PATH binaries, env/default profiles, shared Pi profile,
  no side effects), plan (Pi family ready, shared-profile dedup, unmanaged/symlink/non-directory
  blockers, pinned immutable-source checks, version/entry blockers, minimax-code BLOCKED for R1),
  status (NOT_INSTALLED/UNMANAGED/INVALID/BLOCKED, drift), CLI usage contract, config CLI fail
  closed, dry-run no writes, `--apply` dev-link and pinned installs, pinned manifest drift,
  unmanaged/force behavior, isolated standalone profile without external credentials.
- `tests/v0315-r1-h04-mapping.test.mjs` + `docs/evidence/v0.3.15/r1-h04-lock-mapping.md`: H04
  historical lock cases mapped and rerun under `.tx.lock` (no timestamp steal, busy fail closed,
  named recovery, stop-first, dispatch-first linearization, invalid task id).
- Windows CI explicit list in `.github/workflows/validate.yml` updated with all new test files.

## Verification (run locally on macOS arm64, Node from workspace)

```bash
node scripts/verify.mjs
node --test tests/*.test.mjs
node scripts/release-artifact.mjs
```

Observed on the recorded R1 candidate: verify `ok:true, ran:31, passed:31, failed:0`; full
`node --test tests/*.test.mjs`: `tests 514, pass 514, fail 0`; release-artifact gate:
`ok:true` (npm-pack, check-plugin, skill-doc-references, piweb-extension-and-skills,
minimax-code-staging, cli-entries, artifact-contents, secret-scan, dependency-closure).

## Residuals

- AC-01 "no network" is evidenced by the static zero-network audit in
  `tests/security-audit.test.mjs` plus credential-stripped, fresh isolated HOME CLI runs; OS-level
  network namespace isolation was not executed.
- R1 native install path covers Pi family only; MiniMax Code native install, and unified CLI
  upgrade/uninstall/rollback across three hosts remain R2 per contract.
- Advisor V2, Controller SDK/Workbench V2 and real host/model experiments remain R2-R5.
- Acceptance matrix statuses are updated only after independent exact-candidate review.

## Independent review (exact candidate)

Reviewer: read-only verifier task `bg_815def98-34fd-4339-859b-d53afe14abbc`.
Reviewed candidate: `06540b6df4aef9c35251b7c203bba809adace7af` (tree
`c14ceff53b6f4c724e86144aaba8fec8d3eacca5`); runtime closure candidate
`b3b4adfc3c38ad85e9ab2ea715c4ed8d474688bb` (tree `5cfe4ee37689494730d09179c76cc8bc1e784a70`).
Verdict: **PASS_WITH_COMMENTS** (0 P0, 0 P1). Reviewer independently reproduced
`verify.mjs` 31/31, `node --test tests/*.test.mjs` 514/514, `release-artifact.mjs` 9/9,
CI test list 49/49, build manifest `2286c665...` (90 artifacts), and a temporary standalone
unpacked-extension load showing fail-closed UNKNOWN projection with raw status retained.

P2 observations accepted as R1 residuals (non-blocking):
- `lib/installer.mjs` pinned `status` skips manifest verification if a hand-edited marker omits
  `deepstackRoot` (the native installer always writes it).
- `lib/effective-config.mjs` rejects explicit `writerPolicy: null` while the default is `null`,
  and validates `issueIndex` only as an object.

This is a stage-gate review, not formal acceptance; publication and production qualification remain
separate decisions.
