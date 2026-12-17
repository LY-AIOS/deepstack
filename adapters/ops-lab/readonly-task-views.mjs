/**
 * Read-only bounded GitHub / isolated-OPS task views (v0.3.15 R4).
 *
 * Server-side fetchers with hard bounds (limit, timeout, response bytes). No write methods,
 * no issue bodies/transcripts, no credentials in results or errors. Failures are explicit
 * UNAVAILABLE/status reasons, never fabricated entries or zero-as-success.
 */
import { assertLoopbackHttpUrl } from './ops-controller-transport.mjs';

const MAX_ITEMS = 50;
const MAX_RESPONSE_BYTES = 512 * 1024;

function clampLimit(value, fallback = 10) {
  const n = Number.isInteger(value) ? value : fallback;
  return Math.max(1, Math.min(n, MAX_ITEMS));
}

async function readBounded(res, maxBytes) {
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
      throw new Error('response-too-large');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function boundedFetch(fetchImpl, url, init, timeoutMs, maxBytes) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  try {
    const res = await fetchImpl(url, { ...init, signal: ac.signal });
    const text = await readBounded(res, maxBytes);
    return { res, text };
  } finally {
    clearTimeout(timer);
  }
}

function failure(source, reason, extra = {}) {
  return { source, ok: false, status: 'UNAVAILABLE', reason, items: [], ...extra };
}

export async function fetchGitHubIssueView({
  repo,
  token = null,
  limit = 10,
  state = 'open',
  timeoutMs = 8_000,
  fetchImpl = fetch,
} = {}) {
  if (typeof repo !== 'string' || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) return failure('github', 'invalid-repository');
  if (!['open', 'closed', 'all'].includes(state)) return failure('github', 'invalid-state');
  if (typeof fetchImpl !== 'function') return failure('github', 'fetch-unavailable');
  const boundedLimit = clampLimit(limit);
  const url = `https://api.github.com/repos/${repo}/issues?state=${state}&per_page=${boundedLimit}&sort=updated&direction=desc`;
  const headers = {
    accept: 'application/vnd.github+json',
    'user-agent': 'deepstack-readonly-task-view',
    'x-github-api-version': '2022-11-28',
  };
  if (typeof token === 'string' && token.trim()) headers.authorization = `Bearer ${token.trim()}`;
  let result;
  try {
    result = await boundedFetch(fetchImpl, url, { method: 'GET', headers }, Math.max(1000, Math.min(timeoutMs, 30_000)), MAX_RESPONSE_BYTES);
  } catch (error) {
    if (error?.name === 'AbortError') return failure('github', 'timeout');
    if (String(error?.message) === 'response-too-large') return failure('github', 'response-too-large');
    return failure('github', 'network');
  }
  const { res, text } = result;
  if (res.status === 401) return failure('github', 'auth-required');
  if (res.status === 403) return failure('github', res.headers?.get?.('x-ratelimit-remaining') === '0' ? 'rate-limited' : 'forbidden');
  if (res.status === 404) return failure('github', 'not-found');
  if (!res.ok) return failure('github', `http-${res.status}`);
  let data;
  try { data = JSON.parse(text); } catch { return failure('github', 'invalid-response'); }
  if (!Array.isArray(data)) return failure('github', 'invalid-response');
  const items = [];
  for (const issue of data) {
    if (!issue || typeof issue !== 'object' || issue.pull_request) continue;
    if (!Number.isInteger(issue.number)) continue;
    const labels = Array.isArray(issue.labels) ? issue.labels
      .map((l) => (typeof l === 'string' ? l : l?.name))
      .filter((name) => typeof name === 'string' && name.trim())
      .slice(0, 5)
      .map((name) => name.trim().slice(0, 40)) : [];
    items.push({
      source: 'github',
      id: String(issue.number),
      number: issue.number,
      title: typeof issue.title === 'string' ? issue.title.slice(0, 160) : '',
      state: typeof issue.state === 'string' ? issue.state.slice(0, 20) : 'unknown',
      labels,
      updatedAt: typeof issue.updated_at === 'string' ? issue.updated_at : null,
      url: typeof issue.html_url === 'string' ? issue.html_url : null,
    });
    if (items.length >= boundedLimit) break;
  }
  return { source: 'github', ok: true, status: 'AVAILABLE', items, limit: boundedLimit, truncated: items.length >= boundedLimit };
}

export async function fetchOpsTaskView({
  baseUrl,
  token,
  clientId,
  limit = 10,
  timeoutMs = 8_000,
  fetchImpl = fetch,
} = {}) {
  try { assertLoopbackHttpUrl(baseUrl); } catch { return failure('ops', 'loopback-base-url-required'); }
  if (typeof token !== 'string' || !token.trim()) return failure('ops', 'auth-required');
  if (typeof clientId !== 'string' || !clientId.trim()) return failure('ops', 'clientId-required');
  if (typeof fetchImpl !== 'function') return failure('ops', 'fetch-unavailable');
  const boundedLimit = clampLimit(limit);
  const root = String(baseUrl).replace(/\/$/, '');
  let result;
  try {
    result = await boundedFetch(fetchImpl, `${root}/v1/view?limit=${boundedLimit}`, {
      method: 'GET',
      headers: {
        authorization: `Bearer ${token.trim()}`,
        'x-deepstack-client-id': clientId.trim(),
        accept: 'application/json',
      },
    }, Math.max(1000, Math.min(timeoutMs, 30_000)), MAX_RESPONSE_BYTES);
  } catch (error) {
    if (error?.name === 'AbortError') return failure('ops', 'timeout');
    if (String(error?.message) === 'response-too-large') return failure('ops', 'response-too-large');
    return failure('ops', 'network');
  }
  const { res, text } = result;
  if (res.status === 401 || res.status === 403) return failure('ops', 'auth-required');
  if (!res.ok) return failure('ops', `http-${res.status}`);
  let data;
  try { data = JSON.parse(text); } catch { return failure('ops', 'invalid-response'); }
  if (!data || typeof data !== 'object' || !Array.isArray(data.tasks)) return failure('ops', 'invalid-response');
  const items = data.tasks.slice(0, boundedLimit).map((task) => ({
    source: 'ops',
    id: String(task.taskId ?? task.id ?? ''),
    taskId: String(task.taskId ?? task.id ?? ''),
    title: typeof task.title === 'string' ? task.title.slice(0, 160) : '',
    status: typeof task.status === 'string' ? task.status.slice(0, 40) : 'UNKNOWN',
    attempt: Number.isInteger(task.attempt) ? task.attempt : null,
    updatedAt: typeof task.updatedAt === 'string' ? task.updatedAt : null,
  })).filter((task) => task.id);
  return {
    source: 'ops', ok: true, status: 'AVAILABLE', items, limit: boundedLimit,
    nextCursor: Number.isInteger(data.nextCursor) ? data.nextCursor : null,
    truncated: items.length >= boundedLimit,
  };
}

export async function collectReadonlyTaskViews({ github, ops, limit = 10 } = {}) {
  const boundedLimit = clampLimit(limit);
  const [githubView, opsView] = await Promise.all([
    github ? fetchGitHubIssueView({ ...github, limit: boundedLimit }) : Promise.resolve(null),
    ops ? fetchOpsTaskView({ ...ops, limit: boundedLimit }) : Promise.resolve(null),
  ]);
  const sources = {};
  if (githubView) sources.github = { ok: githubView.ok, status: githubView.status, reason: githubView.reason ?? null, count: githubView.items.length };
  if (opsView) sources.ops = { ok: opsView.ok, status: opsView.status, reason: opsView.reason ?? null, count: opsView.items.length };
  return {
    schema: 1,
    generatedAt: new Date().toISOString(),
    limit: boundedLimit,
    sources,
    items: [...(githubView?.items ?? []), ...(opsView?.items ?? [])],
  };
}
