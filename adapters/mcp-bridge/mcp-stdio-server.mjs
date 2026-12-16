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
  project_query: '只读查询仓库、写入租约、活动任务及网关状态投影（仅返回当前真实状态）。',
  claimable_tasks: '列出仓库中可认领或已重新派发的任务信封。',
  task_submit: '提交已授权任务并绑定隔离/Pi-Web 会话（按 requestId 幂等，不重复派发）。',
  task_status: '查询任务信封、Pi-Web 会话状态、生命周期阶段与候选信息。',
  task_message: '向现有任务发送已授权的后续消息（宿主命令由桥接自行构造，客户端不得传入 RPC）。',
  task_control: '请求停止现有任务；宿主不支持暂停/恢复时明确拒绝，不伪造状态。',
  events_poll: '轮询去重后的增量事件以及待处理/已处理的技术顾问与评审请求。',
  evidence_query: '查询任务信封校验、写入租约、独立评审记录与 CI 证据。',
  advisor_consult: '登记或回答严格只读、有界输入的技术顾问咨询（请求与回答均绑定任务、尝试次数、会话与授权）。',
  review_submit: '提交独立评审者证据（禁止自审，不授予正式生产接收）。',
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
          serverInfo: { name: 'deepstack-agent-bridge', version: '0.3.14' },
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
