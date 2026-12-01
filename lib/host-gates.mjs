/** Deterministic skill capability gates: which host-confirmed capabilities a parallel skill needs.
 * Pure adjudication over the evals/hosts.json registry — DECLINE is a correct, expected outcome
 * (sequential execution with an explicit degradation statement), never an error. */

export function adjudicateSkillGates(registry, hostId) {
  const gates = registry?.skillGates || null;
  const host = (registry?.hosts || []).find((candidate) => candidate.id === hostId);
  if (!gates || !Object.keys(gates).length) {
    return { status: 'FAIL', reason: 'skill-gates-missing', hostId };
  }
  if (!host) return { status: 'FAIL', reason: 'unknown-host', hostId };
  const known = new Set(registry.capabilities || []);
  const decisions = Object.entries(gates).map(([skill, required]) => {
    const missing = (required || []).filter((capability) => !known.has(capability));
    if (missing.length) return { skill, required: required || [], allowed: false, unknownCapabilities: missing };
    const unconfirmed = (required || []).filter((capability) => !(host.confirmed || []).includes(capability));
    return { skill, required: required || [], allowed: unconfirmed.length === 0, missing: unconfirmed };
  });
  return {
    status: 'PASS',
    hostId,
    admission: host.acceptance?.admission ?? 'unknown',
    confirmed: host.confirmed || [],
    gates: decisions,
    parallelAllowed: decisions.every((decision) => decision.allowed),
    note: 'DECLINE means sequential execution with an explicit degradation statement (SKILL.md contract); DECLINE is the safe default, not an error',
  };
}
