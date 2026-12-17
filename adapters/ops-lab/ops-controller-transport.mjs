/**
 * Controller SDK external transport for the isolated OPS authority endpoint (v0.3.15 R4).
 *
 * Loopback-only (use an SSH tunnel from the controller host to the Linux lab host's 127.0.0.1).
 * No automatic retries on execute: timeout/transport ambiguity stays UNKNOWN in the Controller SDK
 * and is reconciled by commandId. Credentials are sent only in headers and never logged.
 */
const DEFAULT_MAX_RESPONSE_BYTES = 512 * 1024;

export function assertLoopbackHttpUrl(baseUrl) {
  let url;
  try { url = new URL(String(baseUrl)); } catch { throw new Error('invalid-base-url'); }
  if (url.protocol !== 'http:') throw new Error('loopback-http-required');
  if (url.username || url.password) throw new Error('credentials-in-url-forbidden');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (host !== '127.0.0.1' && host !== '::1') throw new Error('loopback-host-required');
  if (url.pathname && url.pathname !== '/') throw new Error('base-url-path-not-allowed');
  if (url.search || url.hash) throw new Error('base-url-query-not-allowed');
  return url;
}

async function readBoundedText(res, maxBytes) {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      try { await reader.cancel(); } catch { /* ignore */ }
      const error = new Error('response-too-large');
      error.code = 'RESPONSE_TOO_LARGE';
      throw error;
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export function createOpsControllerTransport({
  baseUrl,
  token,
  clientId,
  hostId,
  timeoutMs = 15_000,
  maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
  fetchImpl = fetch,
} = {}) {
  assertLoopbackHttpUrl(baseUrl);
  if (typeof token !== 'string' || Buffer.byteLength(token, 'utf8') < 16) throw new Error('controller-token-too-short');
  if (typeof clientId !== 'string' || !clientId.trim()) throw new Error('clientId-required');
  if (typeof hostId !== 'string' || !hostId.trim()) throw new Error('hostId-required');
  if (typeof fetchImpl !== 'function') throw new Error('fetch-required');
  const root = String(baseUrl).replace(/\/$/, '');
  const boundedMs = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15_000;
  const boundedBytes = Number.isSafeInteger(maxResponseBytes) && maxResponseBytes > 0 ? maxResponseBytes : DEFAULT_MAX_RESPONSE_BYTES;

  async function call(method, pathname, body) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), boundedMs);
    timer.unref?.();
    let res;
    try {
      res = await fetchImpl(`${root}${pathname}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          'x-deepstack-client-id': clientId,
          'x-deepstack-client-host': hostId,
          ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        signal: ac.signal,
      });
    } catch (error) {
      if (error?.name === 'AbortError' || ac.signal.aborted) {
        const timeout = new Error('timeout');
        timeout.code = 'ETIMEDOUT';
        throw timeout;
      }
      const transportError = new Error('transport-error');
      transportError.code = 'TRANSPORT_ERROR';
      throw transportError;
    } finally {
      clearTimeout(timer);
    }
    let text;
    try { text = await readBoundedText(res, boundedBytes); }
    catch (error) {
      if (error?.code === 'RESPONSE_TOO_LARGE') throw error;
      if (error?.name === 'AbortError' || ac.signal.aborted) {
        const timeout = new Error('timeout');
        timeout.code = 'ETIMEDOUT';
        throw timeout;
      }
      const readError = new Error('response-read-error');
      readError.code = 'TRANSPORT_ERROR';
      throw readError;
    }
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* invalid */ }
    if (res.status === 401 || res.status === 403) {
      return { rejected: true, status: res.status, reason: (typeof json?.reason === 'string' && json.reason) || 'controller-unauthorized' };
    }
    if (!res.ok) {
      const httpError = new Error(`http-${res.status}`);
      httpError.code = res.status >= 500 ? 'HTTP_5XX' : 'HTTP_4XX';
      httpError.status = res.status;
      throw httpError;
    }
    if (!json || typeof json !== 'object' || Array.isArray(json)) {
      const invalid = new Error('invalid-json-response');
      invalid.code = 'INVALID_RESPONSE';
      throw invalid;
    }
    return { rejected: false, status: res.status, json };
  }

  function authError(reason) {
    const error = new Error(reason || 'controller-unauthorized');
    error.code = 'AUTH_REJECTED';
    return error;
  }

  return {
    // This transport targets the isolated OPS authority, which independently authenticates
    // approver credentials and enforces approval expiry/revocation/single-use.
    enforcesApprovalAuthority: true,
    async capabilities() {
      const r = await call('GET', '/v1/capabilities');
      if (r.rejected) throw authError(r.reason);
      return r.json;
    },
    async status() {
      const r = await call('GET', '/v1/status');
      if (r.rejected) return { status: 'DISCONNECTED', source: 'isolated-ops-lab', reason: r.reason, lastSyncAt: null };
      return r.json;
    },
    async inspectTarget(target) {
      const r = await call('POST', '/v1/inspect', { target });
      if (r.rejected) return { exists: false, attempt: null, reason: r.reason };
      return r.json;
    },
    async execute(command) {
      const r = await call('POST', '/v1/execute', { command });
      if (r.rejected) return { state: 'rejected', reason: r.reason };
      return r.json;
    },
    async reconcile(commandId, command) {
      const r = await call('POST', '/v1/reconcile', { commandId, command: command ?? null });
      if (r.rejected) return { state: 'rejected', reason: r.reason };
      return r.json;
    },
    async remoteData() {
      const r = await call('GET', '/v1/view?limit=50');
      return r.rejected ? null : r.json;
    },
    async taskView({ since = 0, limit = 20 } = {}) {
      const sinceNum = Number.isInteger(since) && since >= 0 ? since : 0;
      const limitNum = Math.max(1, Math.min(Number.isInteger(limit) ? limit : 20, 50));
      const r = await call('GET', `/v1/view?since=${sinceNum}&limit=${limitNum}`);
      if (r.rejected) throw authError(r.reason);
      return r.json;
    },
  };
}
