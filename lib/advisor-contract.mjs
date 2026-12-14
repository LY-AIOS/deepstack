/**
 * Bounded Advisor & Minimal Hive Role Contract (G1-C).
 * Pure protocol/validation module: zero network calls, zero external dependencies.
 * Enforces:
 *   - Advisor is strictly read-only (no write tools, no writer-lease, no formal review/integration).
 *   - Advisor and independent Reviewer are never merged into the same acceptance role.
 *   - Proactive advisor is opt-in (default false); bounded auto has maxCalls, timeoutMs, maxDepth=1.
 */

export const HIVE_ROLES = Object.freeze([
  'Coordinator',
  'Advisor',
  'Researcher',
  'Worker',
  'Tester',
  'Reviewer',
  'Integrator',
  'User',
]);

export const DEFAULT_ADVISOR_POLICY = Object.freeze({
  mode: 'manual', // 'off' | 'manual' | 'bounded-auto'
  proactive: false,
  maxCallsPerTask: 3,
  timeoutMs: 30_000,
  maxDepth: 1, // Advisor cannot recursively invoke sub-advisors
  maxContextBytes: 24 * 1024,
  triggers: ['architecture-decision', 'security-boundary', 'concurrency-hazard', 'consecutive-failures', 'user-request'],
});

const SENSITIVE_KEY_RE = /(token|secret|password|api[_-]?key|private[_-]?key|auth|credential)/i;

/**
 * Strip credential-like keys and bound string length before sending evidence to an Advisor.
 */
export function buildBoundedAdvisorInput(payload = {}, policy = DEFAULT_ADVISOR_POLICY) {
  const maxBytes = Number.isFinite(policy.maxContextBytes) ? policy.maxContextBytes : DEFAULT_ADVISOR_POLICY.maxContextBytes;
  const sanitized = sanitizeValue(payload);
  const raw = JSON.stringify(sanitized);
  if (Buffer.byteLength(raw, 'utf8') <= maxBytes) {
    return { truncated: false, bytes: Buffer.byteLength(raw, 'utf8'), payload: sanitized };
  }
  const clipped = raw.slice(0, Math.max(256, maxBytes - 64));
  return {
    truncated: true,
    bytes: Buffer.byteLength(clipped, 'utf8'),
    payload: {
      taskId: sanitized.taskId ?? null,
      trigger: sanitized.trigger ?? 'manual',
      question: typeof sanitized.question === 'string' ? sanitized.question.slice(0, 1024) : '',
      summary: clipped,
    },
  };
}

function sanitizeValue(value, depth = 0) {
  if (depth > 5) return '[max-depth]';
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return value.length > 4096 ? `${value.slice(0, 4096)}...[truncated]` : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.slice(0, 50).map((item) => sanitizeValue(item, depth + 1));
  if (typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (SENSITIVE_KEY_RE.test(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = sanitizeValue(v, depth + 1);
      }
    }
    return out;
  }
  return String(value);
}

/**
 * Validate whether an Advisor invocation is permitted under budget and recursion rules.
 */
export function evaluateAdvisorAdmission({ policy = DEFAULT_ADVISOR_POLICY, callsUsed = 0, depth = 0, trigger = 'manual', role = 'Advisor' } = {}) {
  if (role !== 'Advisor') {
    return { allowed: false, reason: 'role-must-be-advisor' };
  }
  if (policy.mode === 'off') {
    return { allowed: false, reason: 'advisor-disabled' };
  }
  if (trigger === 'proactive' && policy.proactive !== true) {
    return { allowed: false, reason: 'proactive-advisor-disabled' };
  }
  if (trigger !== 'manual' && policy.mode === 'manual') {
    return { allowed: false, reason: 'manual-mode-only' };
  }
  if (depth >= (policy.maxDepth ?? 1)) {
    return { allowed: false, reason: 'advisor-recursion-limit' };
  }
  if (callsUsed >= (policy.maxCallsPerTask ?? 3)) {
    return { allowed: false, reason: 'advisor-budget-exhausted' };
  }
  return {
    allowed: true,
    reason: 'admitted',
    authorityBoundary: {
      canWriteProductCode: false,
      canAcquireWriterLease: false,
      canRecordFormalReview: false,
      canAuthorizeIntegration: false,
    },
  };
}

/**
 * Validate an Advisor structured response (never mutates task/review state).
 */
export function validateAdvisorResponse(res) {
  if (!res || typeof res !== 'object') {
    return { ok: false, reason: 'invalid-advisor-response' };
  }
  const hasAdvice = typeof res.recommendation === 'string' && res.recommendation.trim().length > 0;
  const risks = Array.isArray(res.risks) ? res.risks : [];
  const verifications = Array.isArray(res.verifications) ? res.verifications : [];
  if (!hasAdvice) {
    return { ok: false, reason: 'missing-recommendation' };
  }
  return {
    ok: true,
    readOnly: true,
    recommendation: res.recommendation.trim(),
    risks,
    verifications,
    adopted: typeof res.adopted === 'boolean' ? res.adopted : null,
  };
}
