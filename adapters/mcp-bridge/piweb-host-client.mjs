/**
 * Shared bounded Pi-Web host client (v0.3.15 R4).
 *
 * Extracted from ops-piweb-gateway so the isolated OPS adapter and the bridge use one
 * implementation. Every call is timeout-bounded; host unavailability is UNKNOWN, never "not running".
 * Zero external dependencies; shell:false.
 */

// IPv6 literal hosts need brackets in URLs: http://[::1]:8791, never http://::1:8791.
export function loopbackBaseUrl(host, port) {
  const authority = String(host).includes(":") ? `[${host}]` : host;
  return `http://${authority}:${port}`;
}

export function createPiWebHostClient({ baseUrl, timeoutMs = 15_000 } = {}) {
  if (typeof baseUrl !== 'string' || !baseUrl.trim()) throw new Error('pi-web-base-url-required');
  const root = baseUrl.replace(/\/$/, '');
  const boundedMs = Number.isSafeInteger(timeoutMs) && timeoutMs > 0 ? timeoutMs : 15_000;

  async function json(pathname, init = {}) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), boundedMs);
    timer.unref?.();
    try {
      const res = await fetch(`${root}${pathname}`, {
        ...init,
        headers: { 'content-type': 'application/json', ...(init.headers || {}) },
        signal: ac.signal,
      });
      const text = await res.text();
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* raw */ }
      return { ok: res.ok, status: res.status, json: parsed, text };
    } catch (err) {
      return { ok: false, status: 0, json: null, text: `host-unreachable:${String(err?.message || err)}` };
    } finally {
      clearTimeout(timer);
    }
  }

  // Only the host's own confirmation counts: success: true from pi-web, never our intent.
  async function sendCommand(sessionId, command) {
    const res = await json(`/api/agent/${encodeURIComponent(sessionId)}`, {
      method: 'POST',
      body: JSON.stringify(command),
    }).catch((err) => ({ ok: false, status: 0, json: null, text: String(err && err.message) }));
    const accepted = res.ok && res.json?.success === true;
    const refused = res.json?.accepted === false || res.json?.code === 'prompt_rejected';
    return { accepted, refused, status: res.status, json: res.json, text: res.text };
  }

  // The host's own view of whether a run is active. pi-web's running only says a session
  // wrapper is alive, so the run state comes from get_state; a missing answer is UNKNOWN.
  async function runActive(sessionId) {
    const res = await json(`/api/agent/${encodeURIComponent(sessionId)}?systemPrompt=0`)
      .catch(() => ({ ok: false, status: 0, json: null }));
    if (!res.ok || !res.json) return null;
    if (res.json.running === false) return false;
    const state = res.json.state;
    if (state && typeof state === 'object') {
      if (state.isStreaming === true || state.isPromptRunning === true) return true;
      if (typeof state.isStreaming === 'boolean' || typeof state.isPromptRunning === 'boolean') return false;
    }
    return null;
  }

  async function createSession(cwd) {
    const res = await json('/api/agent/new', {
      method: 'POST',
      body: JSON.stringify({ cwd, type: 'ensure_session' }),
    });
    if (!res.ok || !res.json?.sessionId) {
      return { ok: false, status: res.status, sessionId: null, model: null, text: res.text };
    }
    return { ok: true, status: res.status, sessionId: String(res.json.sessionId), model: res.json.model ?? null, text: res.text };
  }

  return { json, sendCommand, runActive, createSession };
}
