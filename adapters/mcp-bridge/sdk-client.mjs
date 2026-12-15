/**
 * Programmatic Cross-Host Agent Bridge SDK Client (G1-D).
 * Supports timeout-safe reconciliation: on unknown/timeout submit receipt,
 * queries `task_status` / `project_query` before ever retrying `task_submit`.
 */

export function createBridgeClient({
  baseUrl,
  clientToken,
  callerIdentity = { hostId: 'sdk-client', clientId: 'sdk-1' },
  timeoutMs = 10_000,
} = {}) {
  if (!baseUrl) throw new Error('baseUrl is required');
  const root = baseUrl.replace(/\/$/, '');

  async function call(tool, params = {}, { authorization = null, requestId = null } = {}) {
    const rid = requestId || `req-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const res = await fetch(`${root}/bridge/call`, {
        method: 'POST',
        signal: ac.signal,
        headers: {
          'content-type': 'application/json',
          ...(clientToken ? { authorization: `Bearer ${clientToken}` } : {}),
        },
        body: JSON.stringify({
          tool,
          requestId: rid,
          callerIdentity,
          ...(authorization ? { authorization } : {}),
          ...params,
        }),
      });
      const json = await res.json();
      return { httpStatus: res.status, ...json };
    } finally {
      clearTimeout(timer);
    }
  }

  async function submitWithReconcile(params, options = {}) {
    const rid = options.requestId || `req-sub-${Date.now()}`;
    try {
      return await call('task_submit', params, { ...options, requestId: rid });
    } catch (err) {
      if (params?.taskId) {
        const reconciled = await call('task_status', { taskId: params.taskId }).catch(() => null);
        if (reconciled?.ok) {
          return { ...reconciled, reconciledAfterUnknownReceipt: true };
        }
      }
      throw err;
    }
  }

  return {
    call,
    submitWithReconcile,
  };
}
