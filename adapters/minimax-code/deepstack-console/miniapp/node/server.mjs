/**
 * DeepStack Console MiniApp Node runtime for MiniMax Code (>= 3.1.21 / verified 3.1.26).
 *
 * Strictly adheres to MiniMax-Code-MiniApps docs/runtime.md:
 * - Exports `start(context)` returning `{ dispose }`
 * - Binds `node:http` server strictly to `context.listen.host` and `context.listen.port`
 * - NEVER writes to stdout/stdin (logs strictly via `context.logger`)
 * - Never declares routes under `/__mavis/`
 * - `dispose()` closes server cleanly within 2 seconds
 */
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { join } from 'node:path';

export async function start(context) {
  const clientHtml = await readFile(join(context.pluginRoot, 'miniapp/client/index.html'), 'utf8');
  let bridgeConfig = {
    bridgeUrl: process.env.DEEPSTACK_BRIDGE_URL || '',
    clientToken: process.env.DEEPSTACK_BRIDGE_TOKEN || '',
    grantId: process.env.DEEPSTACK_BRIDGE_GRANT_ID || '',
    hostId: 'minimax-code-miniapp',
    clientId: 'minimax-console-1',
  };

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
        authority: 'aios-ops-only',
        managedStatus: 'NOT_QUALIFIED',
      }));
      return;
    }

    if (req.method === 'POST' && url.pathname === '/api/bridge') {
      const chunks = [];
      for await (const ch of req) chunks.push(ch);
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
          ...(typeof body.grantId === 'string' ? { grantId: body.grantId } : {}),
        };
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, bridgeConfigured: Boolean(bridgeConfig.bridgeUrl) }));
        return;
      }

      if (!bridgeConfig.bridgeUrl) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, reason: 'bridge-url-not-configured' }));
        return;
      }

      try {
        const target = `${bridgeConfig.bridgeUrl.replace(/\/$/, '')}/bridge/call`;
        const upstream = await fetch(target, {
          method: 'POST',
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
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: false, reason: err.message }));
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
    await new Promise((resolve) => server.close(() => resolve()));
  };
  const onAbort = () => { void dispose(); };
  context.signal?.addEventListener?.('abort', onAbort, { once: true });
  if (context.signal?.aborted) await dispose();

  return { dispose };
}
