#!/usr/bin/env node
/**
 * Minimal Standards-Compliant MCP JSON-RPC 2.0 Stdio Server for DeepStack Agent Bridge (G1-D).
 *
 * Exposes the 10 BRIDGE_TOOLS (`project_query`, `claimable_tasks`, `task_submit`, `task_status`,
 * `task_message`, `task_control`, `events_poll`, `evidence_query`, `advisor_consult`, `review_submit`)
 * over stdio (supports newline-delimited JSON-RPC and Content-Length framing).
 * Zero external dependencies.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRIDGE_TOOLS } from '../../lib/agent-bridge.mjs';
import { createBridgeClient } from './sdk-client.mjs';

const TOOL_DESCRIPTIONS = {
  project_query: 'Read-only repository, Writer Lease, and active bridge task summary.',
  claimable_tasks: 'List claimable/redispatched Task Envelopes in the repository.',
  task_submit: 'Submit an authorized task and bind an isolated/Pi-Web session (idempotent on requestId).',
  task_status: 'Query task envelope, Pi-Web session state, and lifecycle phase.',
  task_message: 'Send an authorized follow-up message to an existing task (the bridge builds the host command; clients never supply RPC).',
  task_control: 'Request a stop for an existing task. Pause and resume are declined unless the host actually supports them.',
  events_poll: 'Poll deduplicated incremental events and pending advisor/review requests.',
  evidence_query: 'Query Task Envelope verification, Writer Lease, review, and CI evidence.',
  advisor_consult: 'Request or answer a strictly read-only bounded Advisor consultation.',
  review_submit: 'Submit independent Reviewer evidence (never self-review, never grants formal acceptance).',
};

export function createMcpRouter({ bridgeUrl, clientToken, hostId = 'mcp-client', clientId = 'mcp-1', grantId = '' }) {
  const client = createBridgeClient({
    baseUrl: bridgeUrl,
    clientToken,
    callerIdentity: { hostId, clientId },
  });

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null;
    const { id, method, params } = msg;
    if (method === 'notifications/initialized') return null;

    if (method === 'initialize') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: '2024-11-05',
          capabilities: { tools: {} },
          serverInfo: { name: 'deepstack-agent-bridge', version: '0.3.13' },
        },
      };
    }

    if (method === 'ping') {
      return { jsonrpc: '2.0', id, result: {} };
    }

    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: BRIDGE_TOOLS.map((name) => ({
            name,
            description: TOOL_DESCRIPTIONS[name] || name,
            inputSchema: { type: 'object', additionalProperties: true },
          })),
        },
      };
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      const auth = args.authorization || (grantId ? { grantId } : undefined);
      const res = await client.call(toolName, args, {
        authorization: auth,
        requestId: args.requestId,
      });
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: !res.ok,
          content: [{ type: 'text', text: JSON.stringify(res) }],
        },
      };
    }

    if (id === undefined) return null;
    return {
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    };
  };
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMain()) {
  const bridgeUrl = process.env.DEEPSTACK_BRIDGE_URL;
  const clientToken = process.env.DEEPSTACK_BRIDGE_TOKEN || '';
  const hostId = process.env.DEEPSTACK_BRIDGE_HOST_ID || 'mcp-stdio-client';
  const clientId = process.env.DEEPSTACK_BRIDGE_CLIENT_ID || 'mcp-stdio-1';
  const grantId = process.env.DEEPSTACK_BRIDGE_GRANT_ID || '';

  if (!bridgeUrl) {
    process.stderr.write('DEEPSTACK_BRIDGE_URL is required\n');
    process.exit(2);
  }

  const route = createMcpRouter({ bridgeUrl, clientToken, hostId, clientId, grantId });
  let buffer = '';

  const sendLine = (payload) => {
    if (payload) process.stdout.write(`${JSON.stringify(payload)}\n`);
  };

  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async (chunk) => {
    buffer += chunk;
    while (true) {
      if (buffer.startsWith('Content-Length:')) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) break;
        const m = buffer.slice(0, headerEnd).match(/Content-Length:\s*(\d+)/i);
        const len = m ? Number(m[1]) : 0;
        const bodyStart = headerEnd + 4;
        if (Buffer.byteLength(buffer.slice(bodyStart), 'utf8') < len) break;
        const rawBody = buffer.slice(bodyStart, bodyStart + len);
        buffer = buffer.slice(bodyStart + len);
        try {
          const reply = await route(JSON.parse(rawBody));
          if (reply) {
            const json = JSON.stringify(reply);
            process.stdout.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
          }
        } catch {
          // ignore malformed frame
        }
        continue;
      }
      const nl = buffer.indexOf('\n');
      if (nl === -1) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      try {
        const reply = await route(JSON.parse(line));
        sendLine(reply);
      } catch {
        // ignore malformed line
      }
    }
  });
}
