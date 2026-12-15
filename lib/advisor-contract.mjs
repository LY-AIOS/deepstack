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

export const ADVISOR_RESPONSE_LIMITS = Object.freeze({
  maxRecommendationBytes: 4096,
  maxListItems: 20,
  maxListItemBytes: 1000,
  maxResponseBytes: 16 * 1024,
});

// UTF-8 byte-safe truncation: never split a multi-byte code point (or a surrogate pair, which
// Buffer encodes as one 4-byte sequence) when enforcing a byte budget.
export function truncateUtf8(value, maxBytes) {
  const text = String(value ?? '');
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  if (maxBytes <= 0) return '';
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString('utf8');
}

/**
 * Strip credential-like keys and bound the serialized payload by UTF-8 bytes before sending
 * evidence to an Advisor. The hard guarantee is Buffer.byteLength(JSON.stringify(payload)) <= maxContextBytes.
 */
export function buildBoundedAdvisorInput(payload = {}, policy = DEFAULT_ADVISOR_POLICY) {
  const maxBytes = Number.isFinite(policy.maxContextBytes) && policy.maxContextBytes > 0
    ? Math.floor(policy.maxContextBytes)
    : DEFAULT_ADVISOR_POLICY.maxContextBytes;
  const sanitized = sanitizeValue(payload);
  const raw = JSON.stringify(sanitized);
  const rawBytes = Buffer.byteLength(raw, 'utf8');
  if (rawBytes <= maxBytes) {
    return { truncated: false, bytes: rawBytes, payload: sanitized };
  }
  const base = {
    taskId: sanitized.taskId ?? null,
    trigger: sanitized.trigger ?? 'manual',
    question: '',
    summary: '',
  };
  if (Buffer.byteLength(JSON.stringify(base), 'utf8') > maxBytes) {
    const minimal = { taskId: truncateUtf8(String(sanitized.taskId ?? ''), Math.max(0, maxBytes - 32)), question: '' };
    const serialized = JSON.stringify(minimal);
    if (Buffer.byteLength(serialized, 'utf8') <= maxBytes) {
      return { truncated: true, bytes: Buffer.byteLength(serialized, 'utf8'), payload: minimal };
    }
    return { truncated: true, bytes: 2, payload: {} };
  }
  const questionText = typeof sanitized.question === 'string' ? sanitized.question : '';
  let lo = 0;
  let hi = Math.min(Buffer.byteLength(questionText, 'utf8'), maxBytes);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = { ...base, question: truncateUtf8(questionText, mid) };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  const withQuestion = { ...base, question: truncateUtf8(questionText, lo) };
  const remaining = maxBytes - Buffer.byteLength(JSON.stringify(withQuestion), 'utf8');
  let slo = 0;
  let shi = Math.min(rawBytes, Math.max(0, remaining));
  let summary = '';
  while (slo <= shi) {
    const mid = Math.floor((slo + shi) / 2);
    const candidate = { ...withQuestion, summary: truncateUtf8(raw, mid) };
    if (Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes) {
      summary = candidate.summary;
      slo = mid + 1;
    } else {
      shi = mid - 1;
    }
  }
  const finalPayload = { ...withQuestion, summary };
  return {
    truncated: true,
    bytes: Buffer.byteLength(JSON.stringify(finalPayload), 'utf8'),
    payload: finalPayload,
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
 * Validate an Advisor structured response strictly (never mutates task/review state).
 * Non-object input, wrong field types, non-string list items and UTF-8 byte overflows are
 * rejected instead of coerced; only the declared fields survive into the recorded answer.
 */
export function validateAdvisorResponse(res) {
  if (!res || typeof res !== 'object' || Array.isArray(res)) {
    return { ok: false, reason: 'invalid-advisor-response' };
  }
  if (typeof res.recommendation !== 'string' || res.recommendation.trim().length === 0) {
    return { ok: false, reason: 'missing-recommendation' };
  }
  const recommendation = res.recommendation.trim();
  if (Buffer.byteLength(recommendation, 'utf8') > ADVISOR_RESPONSE_LIMITS.maxRecommendationBytes) {
    return { ok: false, reason: 'recommendation-too-large' };
  }
  const checkList = (value, name) => {
    if (value === undefined || value === null) return { ok: true, items: [] };
    if (!Array.isArray(value)) return { ok: false, reason: `invalid-${name}` };
    if (value.length > ADVISOR_RESPONSE_LIMITS.maxListItems) return { ok: false, reason: `too-many-${name}` };
    const items = [];
    for (const item of value) {
      if (typeof item !== 'string') return { ok: false, reason: `invalid-${name}-item` };
      const trimmed = item.trim();
      if (!trimmed) return { ok: false, reason: `empty-${name}-item` };
      if (Buffer.byteLength(trimmed, 'utf8') > ADVISOR_RESPONSE_LIMITS.maxListItemBytes) {
        return { ok: false, reason: `${name}-item-too-large` };
      }
      items.push(trimmed);
    }
    return { ok: true, items };
  };
  const risks = checkList(res.risks, 'risks');
  if (!risks.ok) return risks;
  const verifications = checkList(res.verifications, 'verifications');
  if (!verifications.ok) return verifications;
  if (res.adopted !== undefined && res.adopted !== null && typeof res.adopted !== 'boolean') {
    return { ok: false, reason: 'invalid-adopted' };
  }
  const normalized = {
    readOnly: true,
    recommendation,
    risks: risks.items,
    verifications: verifications.items,
    adopted: typeof res.adopted === 'boolean' ? res.adopted : null,
  };
  const responseBytes = Buffer.byteLength(JSON.stringify(normalized), 'utf8');
  if (responseBytes > ADVISOR_RESPONSE_LIMITS.maxResponseBytes) {
    return { ok: false, reason: 'advisor-response-too-large' };
  }
  return { ok: true, ...normalized, responseBytes };
}
