#!/usr/bin/env node
/**
 * DeepStack Controller MCP stdio server (v0.3.15 R3).
 *
 * Optional model-facing transport over the deterministic Controller SDK. Local stdio only,
 * zero network calls, zero external dependencies. Controller identity is explicit
 * (DEEPSTACK_CONTROLLER_ROLE, default Controller; set Worker to verify fail-closed denial).
 * Every tool maps to a structured command or read; receipts are persisted under
 * <repo>/.git/deepstack/controller and never contain credentials.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMMAND_KINDS,
  createControllerSdk,
  createLocalControllerProvider,
  listLocalTasksAsync,
  resolveDeepstackStateDirAsync,
} from '../../lib/controller-sdk.mjs';

const TOOL_DESCRIPTIONS = {
  controller_status: '只读返回 Controller 身份、provider、能力、回执与审批摘要（无凭据）。',
  controller_tasks: '列出本仓库本地任务信封的 taskId/attempt/状态（仅本地真实数据）。',
  controller_propose: '向 Controller provider 提交结构化任务提案（scope/acceptance；不代表已派发）。',
  controller_message: '向指定任务/尝试补充指令（按 commandId 幂等，记录回执，不伪造送达）。',
  controller_pause: '请求暂停（仅 provider 支持时执行；不支持时返回 unsupported）。',
  controller_resume: '请求恢复（仅 provider 支持时执行；不支持时返回 unsupported）。',
  controller_stop: '请求停止（需审批；仅 provider 确认终止后才是 effected，否则 UNKNOWN）。',
  controller_retry: '请求重试（仅 provider 支持时执行；stale attempt 拒绝）。',
  controller_takeover: '请求接管（需审批；要求终止与 Writer fencing 同时确认，否则 UNKNOWN）。',
  controller_reconcile: '按相同 commandId 对账未知回执；不重新执行写操作。',
  controller_receipts: '分页读取有界回执列表。',
  controller_events: '分页读取有界事件列表。',
  controller_approval: '记录高风险操作审批请求（action/target；不代表批准，approvedBy 仅作未验证声明；stop/takeover 最终由外部权威/OPS 批准）。',
};

export function createControllerMcpRouter({
  repoRoot,
  identity = { role: 'Controller', clientId: 'mcp-controller', hostId: 'mcp-controller' },
  now = undefined,
} = {}) {
  const root = path.resolve(repoRoot || process.cwd());
  const provider = createLocalControllerProvider({ repoRoot: root });
  let sdkPromise = null;
  async function getSdk() {
    if (!sdkPromise) {
      sdkPromise = (async () => {
        const dsDir = await resolveDeepstackStateDirAsync(root);
        if (!dsDir) return { dsDir: null, sdk: null };
        return {
          dsDir,
          sdk: createControllerSdk({ provider, identity, storeDir: path.join(dsDir, 'controller'), ...(now ? { now } : {}) }),
        };
      })();
    }
    return sdkPromise;
  }

  function commandFromArgs(kind, args) {
    const target = args && typeof args.target === 'object' && args.target !== null ? { ...args.target } : {
      taskId: args?.taskId,
      attempt: args?.attempt,
      projectId: args?.projectId,
      candidateSha: args?.candidateSha,
    };
    let payload = args && typeof args.payload === 'object' && args.payload !== null ? args.payload : {};
    if (!args?.payload) {
      if (kind === 'propose') payload = { goal: args?.goal, scope: args?.scope ?? '', acceptance: args?.acceptance ?? '' };
      else if (kind === 'message') payload = { instruction: args?.instruction };
      else if (typeof args?.reason === 'string') payload = { reason: args.reason };
    }
    return {
      commandId: args?.commandId,
      kind,
      target,
      payload,
      ...(args?.expected !== undefined ? { expected: args.expected } : {}),
      ...(args?.approvalId !== undefined ? { approvalId: args.approvalId } : {}),
    };
  }

  async function callTool(name, args = {}) {
    const { sdk, dsDir } = await getSdk();
    if (!sdk) {
      if (name === 'controller_status') {
        return {
          ok: true, stateAvailable: false, repoRoot: root,
          provider: { id: 'local', kind: 'local', status: 'DISCONNECTED', reason: 'repository-state-dir-unavailable', lastSyncAt: null },
          identity, capabilities: null, receipts: [], approvals: [],
        };
      }
      return { ok: false, reason: 'repository-state-dir-unavailable' };
    }
    if (name === 'controller_status') {
      const snap = await sdk.snapshot({ receiptLimit: args.limit ?? 20 });
      return { ok: true, ...snap, repoRoot: root, stateAvailable: Boolean(dsDir) };
    }
    if (name === 'controller_tasks') {
      const tasks = await listLocalTasksAsync({ dsDir, repoRoot: root, limit: args.limit ?? 50 });
      return { ok: true, tasks };
    }
    if (name === 'controller_receipts') {
      return { ok: true, ...(await sdk.listReceipts({ limit: args.limit ?? 50, cursor: args.cursor ?? null })) };
    }
    if (name === 'controller_events') {
      return { ok: true, ...(await sdk.listEvents({ limit: args.limit ?? 100, cursor: args.cursor ?? null })) };
    }
    if (name === 'controller_reconcile') {
      return sdk.reconcile(args.commandId);
    }
    if (name === 'controller_approval') {
      return sdk.recordApproval({
        approvalId: args.approvalId,
        action: args.action,
        target: args.target ?? { taskId: args.taskId, attempt: args.attempt },
        approvedBy: args.approvedBy,
        ...(args.scope !== undefined ? { scope: args.scope } : {}),
      });
    }
    const kind = name.startsWith('controller_') ? name.slice('controller_'.length) : '';
    if (COMMAND_KINDS.includes(kind)) {
      const result = await sdk.submit(commandFromArgs(kind, args));
      return { ...result, action: kind };
    }
    return { ok: false, reason: 'unknown-controller-tool' };
  }

  async function handleMessage(msg) {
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
          serverInfo: { name: 'deepstack-controller', version: '0.3.15' },
        },
      };
    }
    if (method === 'ping') return { jsonrpc: '2.0', id, result: {} };
    if (method === 'tools/list') {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          tools: Object.keys(TOOL_DESCRIPTIONS).map((name) => ({
            name,
            description: TOOL_DESCRIPTIONS[name],
            inputSchema: { type: 'object', additionalProperties: true },
          })),
        },
      };
    }
    if (method === 'tools/call') {
      const name = params?.name;
      const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      try {
        const result = await callTool(name, args);
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: !result || result.ok === false,
            content: [{ type: 'text', text: JSON.stringify(result) }],
          },
        };
      } catch {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: JSON.stringify({ ok: false, reason: 'controller-tool-error' }) }],
          },
        };
      }
    }
    if (id === undefined) return null;
    return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } };
  }
  return handleMessage;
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
  const router = createControllerMcpRouter({
    repoRoot: process.env.DEEPSTACK_CONTROLLER_REPO || process.cwd(),
    identity: {
      role: process.env.DEEPSTACK_CONTROLLER_ROLE || 'Controller',
      clientId: process.env.DEEPSTACK_CONTROLLER_CLIENT_ID || 'mcp-controller',
      hostId: process.env.DEEPSTACK_CONTROLLER_HOST_ID || 'mcp-controller',
    },
  });
  let buffer = '';
  const send = (payload) => {
    if (payload) process.stdout.write(`${JSON.stringify(payload)}\n`);
  };
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', async (chunk) => {
    buffer += chunk;
    while (true) {
      if (buffer.startsWith('Content-Length:')) {
        const headerEnd = buffer.indexOf('\r\n\r\n');
        if (headerEnd === -1) break;
        const match = buffer.slice(0, headerEnd).match(/Content-Length:\s*(\d+)/i);
        const len = match ? Number(match[1]) : 0;
        const bodyStart = headerEnd + 4;
        if (Buffer.byteLength(buffer.slice(bodyStart), 'utf8') < len) break;
        const rawBody = buffer.slice(bodyStart, bodyStart + len);
        buffer = buffer.slice(bodyStart + len);
        try {
          const reply = await router(JSON.parse(rawBody));
          if (reply) {
            const json = JSON.stringify(reply);
            process.stdout.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
          }
        } catch { /* ignore malformed frame */ }
        continue;
      }
      const nl = buffer.indexOf('\n');
      if (nl === -1) break;
      const line = buffer.slice(0, nl).trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      try {
        send(await router(JSON.parse(line)));
      } catch { /* ignore malformed line */ }
    }
  });
}
