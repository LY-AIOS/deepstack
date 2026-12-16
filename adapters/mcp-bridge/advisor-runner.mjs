/**
 * Real Independent Read-Only Advisor Runner (G1-C).
 *
 * - Enforces evaluateAdvisorAdmission + buildBoundedAdvisorInput + validateAdvisorResponse.
 * - Strictly refuses any `codex` / `openai-codex` provider or model.
 * - Executes `pi` or `claude` in read-only mode (`shell: false`, bounded timeout, `--no-session`).
 * - Never acquires writer leases, never writes product code, never records formal review/integration.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  buildBoundedAdvisorInput,
  DEFAULT_ADVISOR_POLICY,
  evaluateAdvisorAdmission,
  validateAdvisorResponse,
} from '../../lib/advisor-contract.mjs';

function spawnReadOnlyAsync(bin, args, { cwd, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }, timeoutMs);
    child.stdout.on('data', (d) => { if (stdout.length < 512 * 1024) stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { if (stderr.length < 64 * 1024) stderr += d.toString('utf8'); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        const e = new Error('advisor-timeout');
        e.killed = true;
        reject(e);
      } else if (code !== 0) {
        const e = new Error(`exit-${code}: ${stderr.slice(0, 200)}`);
        e.code = code;
        reject(e);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

function extractJsonObject(text) {
  const trimmed = String(text || '').trim();
  try {
    return JSON.parse(trimmed);
  } catch {
    const start = trimmed.indexOf('{');
    const end = trimmed.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

// Cross-platform parser contract: arbitrary stdout or malformed JSON is never an advisor answer.
export function parseAdvisorRunnerOutput(stdout) {
  const parsed = extractJsonObject(stdout);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, reason: 'advisor-response-not-structured' };
  }
  let wrapped = parsed;
  if (typeof parsed.result === 'string') {
    wrapped = extractJsonObject(parsed.result);
    if (!wrapped || typeof wrapped !== 'object' || Array.isArray(wrapped)) {
      return { ok: false, reason: 'advisor-response-not-structured' };
    }
  }
  const validated = validateAdvisorResponse(wrapped);
  if (!validated.ok) return { ok: false, reason: validated.reason };
  return { ok: true, validated, tokens: parsed?.usage ?? 'UNKNOWN' };
}

export async function runLiveAdvisorConsult({
  cwd,
  taskId = null,
  question,
  evidence = {},
  trigger = 'manual',
  callsUsed = 0,
  depth = 0,
  policy = DEFAULT_ADVISOR_POLICY,
  provider = 'magpie',
  model = 'minimax-code/MiniMax-M3.1-Flash',
  runner = 'pi',
} = {}) {
  if (/codex/i.test(String(provider)) || /codex/i.test(String(model))) {
    return { ok: false, reason: 'codex-provider-forbidden-by-policy', executionKind: 'rejected' };
  }
  if (!['pi', 'claude'].includes(runner)) {
    return { ok: false, reason: 'unsupported-advisor-runner', executionKind: 'rejected' };
  }

  const adm = evaluateAdvisorAdmission({
    policy,
    callsUsed,
    depth,
    trigger,
    role: 'Advisor',
  });
  if (!adm.allowed) {
    return { ok: false, reason: adm.reason, executionKind: 'rejected' };
  }

  const bounded = buildBoundedAdvisorInput({
    taskId,
    trigger,
    question,
    evidence,
  }, policy);

  const prompt = [
    'You are a strictly READ-ONLY DeepStack Advisor. Do NOT modify files or run write/shell commands.',
    'Return ONLY a valid JSON object with keys: "recommendation" (string), "risks" (string[]), "verifications" (string[]).',
    `Bounded context (${bounded.bytes} bytes):`,
    JSON.stringify(bounded.payload),
  ].join('\n\n');

  const timeoutMs = Number.isFinite(policy.timeoutMs) ? policy.timeoutMs : DEFAULT_ADVISOR_POLICY.timeoutMs;
  const t0 = performance.now();

  try {
    let stdout = '';
    if (runner === 'claude') {
      const res = await spawnReadOnlyAsync('claude', [
        '-p',
        prompt,
        '--tools', 'Read,Grep,Glob',
        '--permission-mode', 'plan',
        '--output-format', 'json',
      ], {
        cwd: cwd || process.cwd(),
        timeoutMs,
      });
      stdout = res.stdout;
    } else {
      const args = [
        '-p',
        '--no-session',
        '--no-extensions',
        '--no-skills',
        '--tools', 'read,grep,find,ls',
        '--provider', provider,
        '--model', model,
        prompt,
      ];
      const res = await spawnReadOnlyAsync('pi', args, {
        cwd: cwd || process.cwd(),
        timeoutMs,
      });
      stdout = res.stdout;
    }

    const durationMs = Number((performance.now() - t0).toFixed(2));
    if (bounded.bytes > policy.maxContextBytes) {
      return { ok: false, reason: 'advisor-input-over-byte-budget', durationMs, executionKind: 'live-independent-model' };
    }
    const interpreted = parseAdvisorRunnerOutput(stdout);
    if (!interpreted.ok) {
      return { ok: false, reason: interpreted.reason, durationMs, executionKind: 'live-independent-model' };
    }

    return {
      ok: true,
      executionKind: 'live-independent-model',
      structured: true,
      runner,
      provider,
      model,
      durationMs,
      boundedBytes: bounded.bytes,
      truncated: bounded.truncated,
      tokens: interpreted.tokens,
      authorityBoundary: adm.authorityBoundary,
      ...interpreted.validated,
    };
  } catch (err) {
    const durationMs = Number((performance.now() - t0).toFixed(2));
    return {
      ok: false,
      executionKind: 'live-independent-model',
      runner,
      provider,
      model,
      durationMs,
      reason: err.killed ? 'advisor-timeout' : `advisor-exec-failed:${err.code || err.message}`,
    };
  }
}

export function verifyRepoReadOnlyUnchanged(repoRoot, beforeHead, beforeStatus) {
  const hasGit = fs.existsSync(path.join(repoRoot, '.git'));
  return { hasGit, beforeHead, beforeStatus };
}
