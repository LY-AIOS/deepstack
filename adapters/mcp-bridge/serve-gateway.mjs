#!/usr/bin/env node
/**
 * DeepStack 跨宿主连接（Agent Bridge）正式启动入口。
 *
 * 仅监听本机回环地址（127.0.0.1），零第三方依赖，不签发正式 Managed 授权。
 * 访问令牌不再有固定默认值：必须由显式配置文件声明（推荐 tokenEnv 引用环境变量），
 * 并同时声明客户端身份、角色与最小授权（grants）。
 *
 * 用法：
 *   node adapters/mcp-bridge/serve-gateway.mjs --config <bridge-config.json>
 *
 * 环境变量：
 *   DEEPSTACK_BRIDGE_CONFIG  等同于 --config
 *
 * 配置文件（schema 1）示例见 docs/AGENT-BRIDGE-CONFIG.md（或 --help 输出）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { BRIDGE_TOOLS } from '../../lib/agent-bridge.mjs';
import { createOpsPiWebGateway } from './ops-piweb-gateway.mjs';

export const BRIDGE_ROLES = Object.freeze(['Worker', 'Advisor', 'Reviewer']);

// Least-privilege tool ceiling per role: a grant can narrow this set but never widen it.
export const ROLE_ALLOWED_TOOLS = Object.freeze({
  Worker: Object.freeze(['project_query', 'claimable_tasks', 'task_submit', 'task_status', 'task_message', 'task_control', 'events_poll', 'evidence_query', 'advisor_consult']),
  Advisor: Object.freeze(['project_query', 'claimable_tasks', 'task_status', 'events_poll', 'evidence_query', 'advisor_consult']),
  Reviewer: Object.freeze(['project_query', 'claimable_tasks', 'task_status', 'events_poll', 'evidence_query', 'review_submit']),
});

const ADMITTED_ENVIRONMENT = 'isolated-experimental-lab';
const FORMER_DEFAULT_TOKEN = 'deepstack-local';
const MIN_TOKEN_BYTES = 16;

const USAGE = `用法：node adapters/mcp-bridge/serve-gateway.mjs --config <bridge-config.json>

配置文件为 JSON（schema 1）：
{
  "schema": 1,
  "repoRoot": "/abs/path/to/repo",
  "port": 8791,
  "piWebBaseUrl": "http://127.0.0.1:8787",
  "environment": "isolated-experimental-lab",
  "clients": [
    { "tokenEnv": "DEEPSTACK_WORKER_TOKEN", "clientId": "worker-1", "hostId": "pi-web", "role": "Worker" },
    { "token": "<显式令牌，至少 16 字节；推荐改用 tokenEnv>", "clientId": "advisor-1", "hostId": "advisor-host", "role": "Advisor" }
  ],
  "grants": [
    { "id": "gWorker", "clientId": "worker-1", "role": "Worker", "repo": "/abs/path/to/repo", "allowedTools": ["task_submit", "advisor_consult"] },
    { "id": "gAdvisor", "clientId": "advisor-1", "role": "Advisor", "allowedTools": ["advisor_consult"] }
  ]
}

说明：
- 无默认访问令牌；每个客户端必须显式提供 token 或 tokenEnv。
- 角色仅支持 Worker / Advisor / Reviewer；授权工具不得超出角色最小权限集合。
- 环境仅允许 isolated-experimental-lab（隔离实验环境），不表示生产或正式 Managed 资格。
- 仅监听 127.0.0.1；令牌不会写入日志或标准输出。
`;

function fail(message) {
  throw new Error(message);
}

export function buildGatewayConfig(config, env = process.env) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) fail('config-invalid-object');
  if (config.schema !== 1) fail('config-schema-must-be-1');

  if (typeof config.repoRoot !== 'string' || !config.repoRoot.trim()) fail('repoRoot-required');
  const repoRoot = path.resolve(config.repoRoot.trim());

  const port = config.port === undefined ? 8791 : Number(config.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('invalid-port');

  const piWebBaseUrl = typeof config.piWebBaseUrl === 'string' && config.piWebBaseUrl.trim()
    ? config.piWebBaseUrl.trim()
    : 'http://127.0.0.1:8787';

  const environment = typeof config.environment === 'string' ? config.environment.trim() : '';
  if (environment !== ADMITTED_ENVIRONMENT) {
    fail(`environment-not-admitted: only ${ADMITTED_ENVIRONMENT} is allowed`);
  }

  if (!Array.isArray(config.clients) || config.clients.length === 0) fail('clients-required');
  const clients = {};
  const clientById = new Map();
  for (const raw of config.clients) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('invalid-client-entry');
    const clientId = typeof raw.clientId === 'string' ? raw.clientId.trim() : '';
    const hostId = typeof raw.hostId === 'string' ? raw.hostId.trim() : '';
    const role = raw.role;
    if (!clientId) fail('client-clientId-required');
    if (!hostId) fail(`client-hostId-required:${clientId}`);
    if (!BRIDGE_ROLES.includes(role)) fail(`client-role-invalid:${clientId}`);
    if (clientById.has(clientId)) fail(`duplicate-clientId:${clientId}`);

    const hasRaw = typeof raw.token === 'string' && raw.token.length > 0;
    const hasEnv = typeof raw.tokenEnv === 'string' && raw.tokenEnv.trim();
    if (hasRaw && hasEnv) fail(`client-token-source-ambiguous:${clientId}`);
    let token = '';
    if (hasEnv) {
      token = String(env[raw.tokenEnv.trim()] ?? '');
      if (!token) fail(`client-token-env-missing:${clientId}:${raw.tokenEnv.trim()}`);
    } else if (hasRaw) {
      token = raw.token;
    } else {
      fail(`client-token-required:${clientId}`);
    }
    if (token === FORMER_DEFAULT_TOKEN) fail(`client-token-forbidden-default:${clientId}`);
    if (Buffer.byteLength(token, 'utf8') < MIN_TOKEN_BYTES) fail(`client-token-too-short:${clientId}`);
    if (Object.prototype.hasOwnProperty.call(clients, token)) fail('duplicate-client-token');

    clients[token] = { clientId, hostId, role };
    clientById.set(clientId, { clientId, hostId, role });
  }

  const grants = {};
  if (config.grants !== undefined && !Array.isArray(config.grants)) fail('grants-must-be-array');
  for (const raw of config.grants || []) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('invalid-grant-entry');
    const id = typeof raw.id === 'string' ? raw.id.trim() : '';
    if (!id) fail('grant-id-required');
    if (Object.prototype.hasOwnProperty.call(grants, id)) fail(`duplicate-grant-id:${id}`);
    const clientId = typeof raw.clientId === 'string' ? raw.clientId.trim() : '';
    if (!clientId) fail(`grant-clientId-required:${id}`);
    const owner = clientById.get(clientId);
    if (!owner) fail(`grant-unknown-client:${id}:${clientId}`);
    if (raw.role !== undefined && raw.role !== owner.role) fail(`grant-role-mismatch:${id}`);
    const role = raw.role ?? owner.role;
    if (!Array.isArray(raw.allowedTools) || raw.allowedTools.length === 0) fail(`grant-allowedTools-required:${id}`);
    const allowedTools = [];
    for (const tool of raw.allowedTools) {
      if (typeof tool !== 'string' || !BRIDGE_TOOLS.includes(tool)) fail(`grant-unknown-tool:${id}:${String(tool)}`);
      if (!ROLE_ALLOWED_TOOLS[role].includes(tool)) fail(`grant-tool-exceeds-role:${id}:${tool}`);
      if (!allowedTools.includes(tool)) allowedTools.push(tool);
    }
    const grant = { repo: repoRoot, clientId, role, allowedTools };
    if (raw.repo !== undefined) {
      if (typeof raw.repo !== 'string' || !raw.repo.trim()) fail(`grant-repo-invalid:${id}`);
      if (path.resolve(raw.repo.trim()) !== repoRoot) fail(`grant-repo-mismatch:${id}`);
    }
    if (raw.expiresAt !== undefined) {
      if (typeof raw.expiresAt !== 'string' || Number.isNaN(Date.parse(raw.expiresAt))) fail(`grant-expiresAt-invalid:${id}`);
      grant.expiresAt = raw.expiresAt;
    }
    if (raw.revoked === true) grant.revoked = true;
    grants[id] = grant;
  }

  return { repoRoot, port, piWebBaseUrl, environment, clients, grants, clientSummaries: config.clients.length, grantSummaries: Object.keys(grants).length };
}

export function parseArgs(argv = []) {
  const out = { configPath: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { out.help = true; continue; }
    if (arg === '--config') {
      const next = argv[i + 1];
      if (!next) return { error: '--config 需要一个配置文件路径' };
      out.configPath = next;
      i += 1;
      continue;
    }
    return { error: `未知参数: ${arg}` };
  }
  return out;
}

async function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error) {
    process.stderr.write(`${parsed.error}\n\n${USAGE}`);
    process.exit(2);
  }
  if (parsed.help) {
    process.stdout.write(USAGE);
    return;
  }
  const configPath = parsed.configPath || process.env.DEEPSTACK_BRIDGE_CONFIG || '';
  if (!configPath) {
    process.stderr.write(`缺少配置文件：请传入 --config <bridge-config.json> 或设置 DEEPSTACK_BRIDGE_CONFIG\n\n${USAGE}`);
    process.exit(2);
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(path.resolve(configPath), 'utf8'));
  } catch (err) {
    process.stderr.write(`无法读取或解析配置文件 ${configPath}: ${err.message}\n`);
    process.exit(2);
  }
  let built;
  try {
    built = buildGatewayConfig(raw, process.env);
  } catch (err) {
    process.stderr.write(`配置无效: ${err.message}\n`);
    process.exit(2);
  }
  if (!fs.existsSync(built.repoRoot) || !fs.statSync(built.repoRoot).isDirectory()) {
    process.stderr.write(`仓库目录不存在: ${built.repoRoot}\n`);
    process.exit(2);
  }

  const gateway = createOpsPiWebGateway({
    repoRoot: built.repoRoot,
    piWebBaseUrl: built.piWebBaseUrl,
    environment: built.environment,
    clients: built.clients,
    grants: built.grants,
  });

  try {
    const addr = await gateway.start({ port: built.port, host: '127.0.0.1' });
    process.stdout.write(`DeepStack 跨宿主连接网关已监听: ${addr.baseUrl}\n`);
    process.stdout.write(`仓库: ${built.repoRoot}\n`);
    process.stdout.write(`环境: ${built.environment}（仅隔离实验环境，不代表生产/正式 Managed 资格）\n`);
    process.stdout.write(`已授权客户端: ${built.clientSummaries} 个，授权: ${built.grantSummaries} 条（角色 Worker/Advisor/Reviewer）\n`);
    process.stdout.write('宿主 MCP 配置请设置 DEEPSTACK_BRIDGE_URL=<上面的地址> 与对应客户端的 DEEPSTACK_BRIDGE_TOKEN；令牌不会打印。\n');
  } catch (err) {
    process.stderr.write(`网关启动失败: ${err.message}\n`);
    process.exit(1);
  }

  const shutdown = async () => {
    try { await gateway.stop(); } catch { /* ignore */ }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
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
  main();
}
