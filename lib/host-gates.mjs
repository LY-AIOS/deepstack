/** Deterministic skill capability gates: which host-confirmed capabilities a parallel skill needs.
 * Pure adjudication over the evals/hosts.json registry — DECLINE is a correct, expected outcome
 * (sequential execution with an explicit degradation statement), never an error.
 *
 * Every uncertain input fails closed: a missing or malformed gate, a capability that is not
 * confirmed, a registry that lists a capability as confirmed AND unknown, or a host whose
 * admission is not trusted (unverified / fixture) all DECLINE. "Not configured" never means
 * "allowed".
 *
 * DS-PAR-4: the registry also declares `parallelCapabilities` — the capability set that makes up
 * the parallel execution SCENARIO. It is judged independently of the per-skill gates, so a skill
 * gate that stops naming a capability cannot silently drop the requirement, and the verdict comes
 * with a per-capability matrix that shows exactly which capability is missing its current-version
 * PASS evidence.
 */
import { CURRENT_EVIDENCE_STATUSES } from './route-contract.mjs';

// Fail closed by DEFAULT: only explicitly trusted admission values may open the parallel door.
// A blacklist would treat a typo ('unverifed'), stray whitespace or an unknown future value as
// trustworthy — exactly the "new spelling silently opens the gate" hazard this gate must avoid.
// The admission vocabulary is defined ONCE here; check-plugin validates against the same list.
export const KNOWN_ADMISSION_VALUES = Object.freeze(['experimental', 'verified', 'unverified', 'fixture']);
const TRUSTED_ADMISSIONS = new Set(['experimental', 'verified']);

// R03: closed observation-kind vocabulary. The gate and the registry validator share this list so
// a new spelling can never silently read as live evidence in one place and unknown in the other.
export const KNOWN_OBSERVATION_KINDS = Object.freeze([
  'host-manual', 'host-live', 'fixture-sim', 'host-acceptance-evidence', 'import-self-reported',
]);
// Only kinds produced by a real host against itself count as live evidence. A fixture simulation,
// a host-acceptance self-import or any unknown spelling confirms nothing, however fresh and
// however PASS (R03a/R03b: 'fixture-sim' and a missing kind must not open the parallel door).
const TRUSTED_LIVE_KINDS = new Set(['host-manual', 'host-live']);

/** The contradiction rule orders by recordedAt (review P1-3): a malformed timestamp can neither
 * supersede a real one nor hide a revocation — every dated observation must carry an ISO date,
 * and an UNDATED trusted observation never counts as live evidence at all. */
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Shared per-capability currency index (single implementation for runtime gate and CI mirror).
 * A capability is live for a hostVersion only when the LATEST trusted current observation for
 * that (hostVersion, capability) pair is PASS:
 * - scope=current, pluginVersion === boundary.currentPluginVersion, non-empty hostVersion;
 * - kind in TRUSTED_LIVE_KINDS;
 * - recordedAt matches an ISO date (undated or malformed records are never adjudicable);
 * - when boundary declares currentPluginBuild, the observation must carry the same pluginBuild
 *   (version strings alone cannot bind evidence to a code build; legacy boundaries without a
 *   build anchor tolerate observations without one);
 * - contradictions resolve by recordedAt (later record wins); same-timestamp differing outcomes
 *   fail closed. A later PASS supersedes an earlier BLOCKED — re-verification can recover.
 * Returns { live: Set<capability>, byHostVersion: Map<hostVersion, Set<capability>> }. */
export function collectLiveCurrentEvidence(host) {
  const live = new Set();
  const byHostVersion = new Map();
  const anchor = host?.evidenceBoundary?.currentPluginVersion;
  if (typeof anchor !== 'string' || !anchor.trim()) return { live, byHostVersion };
  const buildAnchor = host?.evidenceBoundary?.currentPluginBuild;
  const needsBuild = typeof buildAnchor === 'string' && buildAnchor.trim() !== '';
  const latest = new Map(); // hostVersion -> Map(capability -> { at, outcomes:Set })
  for (const o of host?.manualObservations || []) {
    if (o?.scope !== 'current' || o?.pluginVersion !== anchor) continue;
    if (typeof o?.hostVersion !== 'string' || !o.hostVersion.trim() || !Array.isArray(o?.capabilities)) continue;
    if (!TRUSTED_LIVE_KINDS.has(String(o?.kind ?? '').trim())) continue;
    // P1-3: ordering by recordedAt is only meaningful across well-formed dates. An undated or
    // malformed trusted observation is not adjudicable — it never seeds the contradiction map.
    const at = String(o.recordedAt ?? '');
    if (!ISO_DATE.test(at) || Number.isNaN(Date.parse(at))) continue;
    if (needsBuild && (typeof o.pluginBuild !== 'string' || o.pluginBuild !== buildAnchor.trim())) continue;
    const hv = o.hostVersion.trim();
    let caps = latest.get(hv);
    if (!caps) { caps = new Map(); latest.set(hv, caps); }
    for (const cap of o.capabilities) {
      const prev = caps.get(cap);
      if (!prev || at > prev.at) caps.set(cap, { at, outcomes: new Set([o.outcome]) });
      else if (at === prev.at) prev.outcomes.add(o.outcome);
    }
  }
  for (const [hv, caps] of latest) {
    const hvSet = new Set();
    for (const [cap, { outcomes }] of caps) {
      // Same-timestamp PASS+non-PASS is a contradiction the registry cannot resolve: fail closed.
      if (outcomes.size === 1 && outcomes.has('PASS')) hvSet.add(cap);
    }
    byHostVersion.set(hv, hvSet);
    for (const cap of hvSet) live.add(cap);
  }
  return { live, byHostVersion };
}

export function adjudicateSkillGates(registry, hostId) {
  const gates = registry?.skillGates || null;
  // DS-PAR-4: the scenario capability set is part of the registry contract. A registry without it
  // cannot answer "may this host run in parallel?" — so it fails closed instead of guessing.
  const scenarioRequired = registry?.parallelCapabilities || null;
  const host = (registry?.hosts || []).find((candidate) => candidate.id === hostId);
  if (!gates || !Object.keys(gates).length) {
    return { status: 'FAIL', reason: 'skill-gates-missing', hostId, decision: 'DECLINE', parallelAllowed: false };
  }
  if (!Array.isArray(scenarioRequired) || scenarioRequired.length === 0) {
    return { status: 'FAIL', reason: 'parallel-scenario-missing', hostId, decision: 'DECLINE', parallelAllowed: false };
  }
  if (!host) return { status: 'FAIL', reason: 'unknown-host', hostId, decision: 'DECLINE', parallelAllowed: false };
  const known = new Set(registry.capabilities || []);
  const confirmed = new Set(host.confirmed || []);
  const unknown = new Set(host.unknown || []);
  const boundary = host.evidenceBoundary;
  // Per-capability currency (DS-0310-B + H06 + R03): a capability is live only when a trusted-kind
  // scope=current observation targets the boundary plugin version, declares a non-empty hostVersion
  // (and the boundary build anchor when one is declared), and its LATEST record says PASS.
  // Furthermore, all capabilities of a gate/scenario must be justified within ONE coherent
  // hostVersion (no cross-version stitching).
  const { live: liveCurrentEvidence, byHostVersion } = collectLiveCurrentEvidence(host);
  const hasCoherentCoverage = (caps) => [...byHostVersion.values()].some((hvSet) => caps.every((c) => hvSet.has(c)));
  // Normalization matches check-plugin exactly (trim only, case-sensitive): the gate and the
  // registry validator must agree on which admissions are trusted, or one of them drifts.
  const admission = String(host.acceptance?.admission ?? 'unknown').trim();
  const admissionTrusted = TRUSTED_ADMISSIONS.has(admission);
  const decisions = Object.entries(gates).map(([skill, required]) => {
    // A gate that is not a non-empty array of capability names is malformed: it gates nothing,
    // which must never read as "nothing is required".
    if (!Array.isArray(required) || required.length === 0) {
      return { skill, required: [], allowed: false, missing: [], reason: 'malformed-gate' };
    }
    const unregistered = required.filter((capability) => !known.has(capability));
    if (unregistered.length) {
      return { skill, required, allowed: false, missing: unregistered, unknownCapabilities: unregistered, reason: 'unregistered-capability' };
    }
    // Availability requires the capability to be confirmed AND not simultaneously unknown.
    const unconfirmed = required.filter((capability) => !confirmed.has(capability) || unknown.has(capability));
    if (unconfirmed.length) {
      return { skill, required, allowed: false, missing: unconfirmed, stale: [], reason: 'capabilities-unconfirmed' };
    }
    // Confirmed is necessary but not sufficient for the parallel door: each required capability
    // additionally needs live current-version PASS evidence (see liveCurrentEvidence above).
    const stale = required.filter((capability) => !liveCurrentEvidence.has(capability));
    if (stale.length) {
      return { skill, required, allowed: false, missing: [], stale, reason: 'capabilities-not-current' };
    }
    if (!hasCoherentCoverage(required)) {
      return { skill, required, allowed: false, missing: [], stale: [], reason: 'capabilities-version-split' };
    }
    return { skill, required, allowed: true, missing: [], stale: [], reason: 'capabilities-confirmed' };
  });
  // DS-PAR-4: the parallel scenario itself. Every capability of the scenario needs confirmation,
  // current-version PASS evidence, AND coherent single-hostVersion coverage.
  const scenarioUnregistered = scenarioRequired.filter((capability) => !known.has(capability));
  const scenarioUnconfirmed = scenarioRequired.filter((capability) => !confirmed.has(capability) || unknown.has(capability));
  const scenarioStale = scenarioRequired.filter((capability) => !liveCurrentEvidence.has(capability));
  const scenarioCoherentVersion = (scenarioUnregistered.length === 0 && scenarioUnconfirmed.length === 0 && scenarioStale.length === 0)
    ? ([...byHostVersion.entries()].find(([, hvSet]) => scenarioRequired.every((c) => hvSet.has(c)))?.[0] ?? null)
    : null;
  const scenarioAllowed = scenarioUnregistered.length === 0 && scenarioUnconfirmed.length === 0
    && scenarioStale.length === 0 && scenarioCoherentVersion !== null;
  const scenarioReason = scenarioUnregistered.length ? 'parallel-capability-unregistered'
    : scenarioUnconfirmed.length ? 'parallel-capability-unconfirmed'
      : scenarioStale.length ? 'parallel-capability-not-current'
        : scenarioCoherentVersion === null ? 'parallel-capability-version-split' : 'parallel-capabilities-confirmed';
  const parallelMatrix = scenarioRequired.map((capability) => {
    const isConfirmed = confirmed.has(capability) && !unknown.has(capability);
    const hasCurrent = liveCurrentEvidence.has(capability);
    return {
      capability,
      confirmed: isConfirmed,
      currentEvidence: hasCurrent,
      verdict: !known.has(capability) ? 'UNREGISTERED'
        : !isConfirmed ? 'UNCONFIRMED'
          : hasCurrent ? 'CURRENT' : 'STALE',
    };
  });
  // Currency gate: capability confirmations only open the parallel door while the registry states
  // the evidence was verified at the CURRENT plugin version. Confirmations gathered on an older
  // version (HISTORICAL_ONLY / BLOCKED / UNVERIFIED), a boundary that contradicts itself, or a
  // missing boundary all fail closed — a v0.3.7-era confirmation must not silently authorize a
  // current-version host, whatever its capability list says.
  const evidenceCurrency = boundary?.verifiedAtCurrentVersion === true
    && CURRENT_EVIDENCE_STATUSES.has(boundary.status);
  // Admission is the registry's second gate: an unverified or fixture host never runs parallel
  // skills, whatever its capability list says.
  const parallelAllowed = admissionTrusted && evidenceCurrency && scenarioAllowed
    && decisions.every((decision) => decision.allowed);
  return {
    status: 'PASS',
    hostId,
    decision: parallelAllowed ? 'ALLOW' : 'DECLINE',
    parallelAllowed,
    admission,
    admissionTrusted,
    evidenceCurrency,
    confirmed: host.confirmed || [],
    gates: decisions,
    parallelScenario: {
      required: scenarioRequired,
      allowed: scenarioAllowed,
      coherentHostVersion: scenarioCoherentVersion,
      missing: scenarioUnconfirmed,
      stale: scenarioStale,
      unregistered: scenarioUnregistered,
      reason: scenarioReason,
      matrix: parallelMatrix,
    },
    scope: 'parallel-execution-only: DECLINE blocks parallel arena/swarm execution, not sequential independent review (a separate session may still review)',
    note: 'DECLINE means sequential execution with an explicit degradation statement (SKILL.md contract); DECLINE is the safe default, not an error',
  };
}
