/**
 * DeepStack Console MiniApp Node runtime for MiniMax Code (>= 3.1.21 / verified 3.1.26).
 *
 * Strictly adheres to MiniMax-Code-MiniApps docs/runtime.md:
 * - Exports `start(context)` returning `{ dispose }`
 * - Binds `node:http` server strictly to `context.listen.host` and `context.listen.port`
 * - NEVER writes to stdout/stdin (logs strictly via `context.logger`)
 * - Never declares routes under `/__mavis/`
 * - `dispose()` aborts in-flight upstream calls and closes the server within 2 seconds
 */
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

const DEFAULT_UPSTREAM_TIMEOUT_MS = 10_000;
const DISPOSE_TIMEOUT_MS = 1500;
const MAX_PROXY_BODY_BYTES = 256 * 1024;

export async function start(context) {
  const clientHtml = await readFile(join(context.pluginRoot, 'miniapp/client/index.html'), 'utf8');
  const upstreamTimeoutMs = Number.isFinite(context.bridgeTimeoutMs) && context.bridgeTimeoutMs > 0
    ? context.bridgeTimeoutMs
    : DEFAULT_UPSTREAM_TIMEOUT_MS;
  let bridgeConfig = {
    bridgeUrl: process.env.DEEPSTACK_BRIDGE_URL || '',
    clientToken: process.env.DEEPSTACK_BRIDGE_TOKEN || '',
    grantId: process.env.DEEPSTACK_BRIDGE_GRANT_ID || '',
    hostId: 'minimax-code-miniapp',
    clientId: 'minimax-console-1',
  };
  const pendingUpstream = new Set();

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://miniapp.local');
    if (req.method === 'GET' && url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(clientHtml);
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/config') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: true,
        pluginId: context.pluginId,
        bridgeConfigured: Boolean(bridgeConfig.bridgeUrl),
        bridgeUrl: bridgeConfig.bridgeUrl || null,
        grantConfigured: Boolean(bridgeConfig.grantId),
        tokenConfigured: Boolean(bridgeConfig.clientToken),
        authority: 'aios-ops-only',
        environment: 'isolated-experimental-lab',
        managedStatus: 'NOT_QUALIFIED',
        defaultLocale: 'zh-CN',
      }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/bridge') {
      const chunks = [];
      let size = 0;
      for await (const ch of req) {
        size += ch.length;
        if (size > MAX_PROXY_BODY_BYTES) {
          res.writeHead(413, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, reason: 'request-too-large' }));
          return;
        }
        chunks.push(ch);
      }
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, reason: 'invalid-json' }));
        return;
      }

      // Field-wise merge: the Console form sends only the fields the user edited,
      // so an absent key must never clobber (or be required for) the others.
      if (body.action === 'configure') {
        bridgeConfig = {
          ...bridgeConfig,
          ...(typeof body.bridgeUrl === 'string' ? { bridgeUrl: body.bridgeUrl.trim() } : {}),
          ...(typeof body.clientToken === 'string' ? { clientToken: body.clientToken } : {}),
          ...(typeof body.grantId === 'string' ? { grantId: body.grantId.trim() } : {}),
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, bridgeConfigured: Boolean(bridgeConfig.bridgeUrl), config: {
          bridgeUrl: bridgeConfig.bridgeUrl || null,
          grantConfigured: Boolean(bridgeConfig.grantId),
          tokenConfigured: Boolean(bridgeConfig.clientToken),
        } }));
        return;
      }

      if (!bridgeConfig.bridgeUrl) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, reason: 'bridge-url-not-configured' }));
        return;
      }

      // A hung bridge must not pin this request (and therefore dispose()) forever:
      // every upstream call is time-bounded and abortable on shutdown.
      const ac = new AbortController();
      pendingUpstream.add(ac);
      const timer = setTimeout(() => ac.abort(), upstreamTimeoutMs);
      timer.unref?.();
      try {
        const target = `${bridgeConfig.bridgeUrl.replace(/\/$/, '')}/bridge/call`;
        const upstream = await fetch(target, {
          method: 'POST',
          signal: ac.signal,
          headers: {
            'content-type': 'application/json',
            ...(bridgeConfig.clientToken ? { authorization: `Bearer ${bridgeConfig.clientToken}` } : {}),
          },
          body: JSON.stringify({
            tool: body.tool,
            requestId: body.requestId || `mapp-${Date.now()}`,
            callerIdentity: { hostId: bridgeConfig.hostId, clientId: bridgeConfig.clientId },
            ...(bridgeConfig.grantId && !body.authorization ? { authorization: { grantId: bridgeConfig.grantId } } : {}),
            ...body.params,
          }),
        });
        const text = await upstream.text();
        res.writeHead(upstream.status, { 'content-type': 'application/json' });
        res.end(text);
      } catch (err) {
        if (!res.destroyed) {
          const aborted = ac.signal.aborted && !server.listening;
          const status = aborted ? 503 : (ac.signal.aborted ? 504 : 502);
          const reason = aborted ? 'bridge-aborted' : (ac.signal.aborted ? 'bridge-timeout' : err.message);
          res.writeHead(status, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ ok: false, reason }));
        }
      } finally {
        clearTimeout(timer);
        pendingUpstream.delete(ac);
      }
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, reason: 'not_found' }));
  });

  await new Promise((resolve, reject) => {
    const onErr = (err) => reject(err);
    server.once('error', onErr);
    server.listen(context.listen.port, context.listen.host, () => {
      server.off('error', onErr);
      resolve();
    });
  });

  context.logger?.info?.('deepstack.miniapp.listening');

  let disposed = false;
  const dispose = async () => {
    if (disposed) return;
    disposed = true;
    context.signal?.removeEventListener?.('abort', onAbort);
    for (const ac of pendingUpstream) {
      try { ac.abort(); } catch { /* ignore */ }
    }
    pendingUpstream.clear();
    await new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, DISPOSE_TIMEOUT_MS);
      timer.unref?.();
      server.close(() => finish());
      // In-flight sockets may still be open after close(): drop them rather than waiting
      // past the host's dispose budget (and do not leave the runtime looking busy).
      server.closeAllConnections?.();
    });
    context.logger?.info?.('deepstack.miniapp.disposed');
  };
  const onAbort = () => { void dispose(); };
  context.signal?.addEventListener?.('abort', onAbort, { once: true });
  if (context.signal?.aborted) await dispose();

  return { dispose };
}
