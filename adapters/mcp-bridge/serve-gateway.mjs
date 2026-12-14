#!/usr/bin/env node
/**
 * Standalone launcher for the DeepStack Agent Bridge gateway (G1-D).
 *
 * The gateway factory is otherwise only reachable from tests, so no host can connect
 * to the MCP server: mcp-stdio-server.mjs needs DEEPSTACK_BRIDGE_URL, and nothing
 * produced one. This binds the gateway to a stable loopback port and prints the value
 * the host's MCP entry must use.
 *
 * Loopback only, zero dependencies, never issues production Managed grants.
 *
 * Usage:
 *   node adapters/mcp-bridge/serve-gateway.mjs --repo <git-repo> [--port 8791]
 *
 * Environment:
 *   DEEPSTACK_BRIDGE_TOKEN  shared token the host must present (default: deepstack-local)
 */
import path from 'node:path';
import { createOpsPiWebGateway } from './ops-piweb-gateway.mjs';

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(`--${name}`);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
};

const repoRoot = path.resolve(opt('repo', process.cwd()));
const port = Number(opt('port', process.env.DEEPSTACK_BRIDGE_PORT || 8791));
const token = process.env.DEEPSTACK_BRIDGE_TOKEN || 'deepstack-local';

if (!Number.isInteger(port) || port < 1 || port > 65535) {
  process.stderr.write(`invalid port: ${opt('port', '')}\n`);
  process.exit(2);
}

const gateway = createOpsPiWebGateway({
  repoRoot,
  piWebBaseUrl: opt('piweb', process.env.DEEPSTACK_PIWEB_URL || 'http://127.0.0.1:8787'),
  clients: { [token]: { clientId: 'mcp-stdio-1', hostId: 'mcp-stdio-client' } },
});

const bound = gateway.start({ port, host: '127.0.0.1' });

bound.then((addr) => {
  process.stdout.write(`DeepStack bridge gateway listening: ${addr.baseUrl}\n`);
  process.stdout.write(`repoRoot: ${repoRoot}\n`);
  process.stdout.write(`Use in the host MCP entry: DEEPSTACK_BRIDGE_URL=${addr.baseUrl} DEEPSTACK_BRIDGE_TOKEN=<token>\n`);
}).catch((err) => {
  process.stderr.write(`gateway failed to start: ${err.message}\n`);
  process.exit(1);
});

const shutdown = async () => {
  try { await gateway.stop(); } catch { /* ignore */ }
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
