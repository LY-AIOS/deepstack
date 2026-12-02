/** Deterministic skill capability gates: which host-confirmed capabilities a parallel skill needs.
 * Pure adjudication over the evals/hosts.json registry — DECLINE is a correct, expected outcome
 * (sequential execution with an explicit degradation statement), never an error.
 *
 * Every uncertain input fails closed: a missing or malformed gate, a capability that is not
 * confirmed, a registry that lists a capability as confirmed AND unknown, or a host whose
 * admission is not trusted (unverified / fixture) all DECLINE. "Not configured" never means
 * "allowed". */
import { CURRENT_EVIDENCE_STATUSES } from './route-contract.mjs';

// Fail closed by DEFAULT: only explicitly trusted admission values may open the parallel door.
// A blacklist would treat a typo ('unverifed'), stray whitespace or an unknown future value as
// trustworthy — exactly the "new spelling silently opens the gate" hazard this gate must avoid.
const TRUSTED_ADMISSIONS = new Set(['experimental', 'verified']);

export function adjudicateSkillGates(registry, hostId) {
  const gates = registry?.skillGates || null;
  const host = (registry?.hosts || []).find((candidate) => candidate.id === hostId);
  if (!gates || !Object.keys(gates).length) {
    return { status: 'FAIL', reason: 'skill-gates-missing', hostId, decision: 'DECLINE', parallelAllowed: false };
  }
  if (!host) return { status: 'FAIL', reason: 'unknown-host', hostId, decision: 'DECLINE', parallelAllowed: false };
  const known = new Set(registry.capabilities || []);
  const confirmed = new Set(host.confirmed || []);
  const unknown = new Set(host.unknown || []);
  const boundary = host.evidenceBoundary;
  // Per-capability currency (DS-0310-B): a capability is live only when a scope=current PASS
  // observation names it AND targets the boundary plugin version. The host-wide boundary stamp
  // alone must not resurrect historical, failed, or version-drifted confirmations — "some
  // capability was re-verified now" says nothing about THIS capability.
  const evidenceAnchor = boundary?.currentPluginVersion;
  // A missing anchor is not a wildcard: without a declared boundary version no observation can
  // be current (undefined === undefined must not open the door on hand-edited registries).
  const anchorIsString = typeof evidenceAnchor === 'string';
  const liveCurrentEvidence = new Set(
    (host.manualObservations || [])
      .filter((o) => anchorIsString && o?.scope === 'current' && o?.outcome === 'PASS' && o?.pluginVersion === evidenceAnchor && Array.isArray(o?.capabilities))
      .flatMap((o) => o.capabilities),
  );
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
    return { skill, required, allowed: true, missing: [], stale: [], reason: 'capabilities-confirmed' };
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
  const parallelAllowed = admissionTrusted && evidenceCurrency && decisions.every((decision) => decision.allowed);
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
    scope: 'parallel-execution-only: DECLINE blocks parallel arena/swarm execution, not sequential independent review (a separate session may still review)',
    note: 'DECLINE means sequential execution with an explicit degradation statement (SKILL.md contract); DECLINE is the safe default, not an error',
  };
}
