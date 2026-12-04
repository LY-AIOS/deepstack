import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { verifyWriter } from './writer-lease.mjs';
import { cleanGitEnv } from './git-env.mjs';
import { canonicalPath } from './path-utils.mjs';
import { pathUsesFilter, repoDeclaresFilters } from './git-filters.mjs';

const WORKFLOWS = new Set(['main-only', 'branch-pr']);
const DEFAULT_TTL_MS = 15 * 60_000;
const ZERO_OID = /^0{40,64}$/;
const HEX_OID = /^[0-9a-f]{40,64}$/i;
const sha = (value) => crypto.createHash('sha256').update(value).digest('hex');

function samePath(left, right) {
  try { return canonicalPath(left) === canonicalPath(right); }
  catch { return path.resolve(left) === path.resolve(right); }
}

function git(cwd, args) {
  const out = spawnSync('git', args, {
    // 30s: a local git call on a loaded machine can exceed 15s, and a spurious UNKNOWN made the
    // offline gate report a false failure (the operation itself is bounded by the caller).
    cwd, encoding: 'utf8', timeout: 30_000, shell: false,
    env: cleanGitEnv(),
  });
  return { ok: out.status === 0, value: (out.stdout || '').trim(),
    reason: (out.stderr || out.error?.message || '').trim() };
}

function policyFor(policy) {
  if (!policy || !WORKFLOWS.has(policy.workflow)) throw new Error('workflow must be main-only or branch-pr');
  const baseBranch = policy.baseBranch || 'main';
  const remote = policy.remote || 'origin';
  if (policy.workflow === 'main-only' && baseBranch !== 'main') throw new Error('main-only-must-target-main');
  for (const value of [baseBranch, remote]) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) || value.includes('..') || value.includes('//')) {
      throw new Error('invalid branch/remote identifier');
    }
  }
  const writerPolicy = policy.writerPolicy || (policy.workflow === 'main-only' ? 'local' : 'none');
  if (!['local', 'none'].includes(writerPolicy)) throw new Error('unsupported-writer-policy');
  return { workflow: policy.workflow, baseBranch, remote, writerPolicy };
}

function resolveGitRoot(repoInput) {
  const out = git(path.resolve(repoInput), ['rev-parse', '--show-toplevel']);
  return out.ok && out.value ? path.resolve(out.value) : null;
}

export function loadWorkflowConfig(repo) {
  const root = resolveGitRoot(repo) || path.resolve(repo);
  const file = path.join(root, 'deepstack.config.json');
  if (!fs.existsSync(file)) return null;
  const config = JSON.parse(fs.readFileSync(file, 'utf8'));
  return config.git || config.workflow ? (config.git || config) : null;
}

export function inspectWorkflow(repoInput, config) {
  const repo = path.resolve(repoInput);
  const result = { status: 'UNKNOWN', workflow: null, repo, branch: null, head: null,
    remoteSha: null, baseRemoteSha: null, dirty: null, reasons: [], warnings: [] };
  let policy;
  try { policy = policyFor(config); } catch (error) {
    result.status = 'FAIL'; result.reasons.push(error.message); return result;
  }
  result.workflow = policy.workflow;
  const root = git(repo, ['rev-parse', '--show-toplevel']);
  if (!root.ok) { result.reasons.push('not-a-git-worktree'); return result; }
  result.repo = path.resolve(root.value);
  const binding = configBindingError(repo, result.repo);
  if (binding) { result.status = 'FAIL'; result.reasons.push(binding); return result; }
  const head = git(repo, ['rev-parse', 'HEAD']);
  const branch = git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!head.ok) { result.reasons.push('missing-head'); return result; }
  result.head = head.value;
  if (!branch.ok) { result.status = 'FAIL'; result.reasons.push('detached-head'); return result; }
  result.branch = branch.value;
  if (policy.workflow === 'main-only' && result.branch !== policy.baseBranch) {
    result.status = 'FAIL'; result.reasons.push('main-only-branch-violation');
  }
  const status = git(repo, ['status', '--porcelain=v1', '--untracked-files=normal', '-z']);
  if (!status.ok) { result.reasons.push('git-status-unavailable'); return result; }
  if (repoDeclaresFilters(result.repo)) result.warnings = ['git-content-filters-configured'];
  result.dirty = status.value.length > 0;
  if (result.dirty) { result.status = 'FAIL'; result.reasons.push('dirty-worktree'); }
  // Compare to the actual remote, not only the possibly stale local origin/* ref.
  const live = remoteRefSha(repo, policy.remote, `refs/heads/${result.branch}`);
  if (!live.ok) { result.reasons.push('remote-unavailable');
    if (result.status !== 'FAIL') result.status = 'UNKNOWN'; return result; }
  if (live.ambiguous) { result.status = 'FAIL'; result.reasons.push('remote-ref-ambiguous'); return result; }
  result.remoteSha = live.sha;
  if (!result.remoteSha) {
    // A new branch has no remote baseline of its own: the base branch remote head is the baseline.
    if (policy.workflow === 'main-only') {
      result.reasons.push('remote-branch-unavailable');
      if (result.status !== 'FAIL') result.status = 'UNKNOWN';
      return result;
    }
    const base = remoteRefSha(repo, policy.remote, `refs/heads/${policy.baseBranch}`);
    if (!base.ok) { result.reasons.push('remote-unavailable');
      if (result.status !== 'FAIL') result.status = 'UNKNOWN'; return result; }
    if (base.ambiguous) { result.status = 'FAIL'; result.reasons.push('remote-ref-ambiguous'); return result; }
    if (!base.sha) { result.reasons.push('base-remote-branch-unavailable');
      if (result.status !== 'FAIL') result.status = 'UNKNOWN'; return result; }
    result.baseRemoteSha = base.sha;
    const contains = git(repo, ['merge-base', '--is-ancestor', base.sha, result.head]);
    if (!contains.ok) { result.status = 'FAIL'; result.reasons.push('base-not-ancestor-of-head'); }
  } else if (policy.workflow === 'main-only') {
    if (result.remoteSha !== result.head) {
      result.status = 'FAIL'; result.reasons.push('remote-head-diverged');
    }
  } else {
    // branch-pr: the local branch may be ahead of its remote, but must contain it.
    const contains = git(repo, ['merge-base', '--is-ancestor', result.remoteSha, result.head]);
    if (!contains.ok) { result.status = 'FAIL'; result.reasons.push('remote-head-diverged'); }
  }
  if (!result.reasons.length) result.status = 'PASS';
  return result;
}

function stampPath(repo) {
  const gitDir = git(repo, ['rev-parse', '--absolute-git-dir']);
  if (!gitDir.ok) return null;
  return path.join(gitDir.value, 'deepstack', 'preflight.json');
}

export function issuePreflight(repo, config, options = {}) {
  const result = inspectWorkflow(repo, config);
  const stamp = stampPath(repo);
  if (result.status !== 'PASS') {
    if (stamp && fs.existsSync(stamp)) fs.rmSync(stamp);
    return result;
  }
  const validPolicy = policyFor(config);
  if (validPolicy.writerPolicy === 'local') {
    const lease = verifyWriter(repo, options.writerToken || process.env.DEEPSTACK_WRITER_TOKEN);
    if (lease.status !== 'PASS') {
      if (stamp && fs.existsSync(stamp)) fs.rmSync(stamp);
      return { ...result, status: 'UNKNOWN', reasons: ['writer-lease-not-verified'] };
    }
  }
  const lifetime = Number(options.ttlMs ?? DEFAULT_TTL_MS);
  if (!Number.isSafeInteger(lifetime) || lifetime <= 0 || lifetime > 60 * 60_000) {
    return { ...result, status: 'FAIL', reasons: ['invalid-ttl'] };
  }
  const remoteUrl = pushRemoteUrl(repo, result.repo, validPolicy.remote);
  if (!remoteUrl) {
    if (stamp && fs.existsSync(stamp)) fs.rmSync(stamp);
    return { ...result, status: 'UNKNOWN', reasons: ['remote-unavailable'] };
  }
  const payload = {
    schema: 1, guardOk: true, issuedAt: Date.now(), expiresAt: Date.now() + lifetime,
    policyDigest: sha(JSON.stringify(validPolicy)),
    writerTokenDigest: validPolicy.writerPolicy === 'local' ? sha(options.writerToken || process.env.DEEPSTACK_WRITER_TOKEN) : null,
    repo: result.repo, branch: result.branch, head: result.head,
    remoteSha: result.remoteSha, baseRemoteSha: result.baseRemoteSha ?? null,
    remoteUrlDigest: sha(remoteUrl),
    dirty: false, checks: ['branch', 'clean', 'remote'],
  };
  fs.mkdirSync(path.dirname(stamp), { recursive: true, mode: 0o700 });
  fs.writeFileSync(stamp, JSON.stringify(payload), { mode: 0o600 });
  return { ...result, stamp, expiresAt: payload.expiresAt };
}

function validateStampEnvelope(payload, now = Date.now()) {
  const required = ['branch', 'clean', 'remote'];
  if (
    !payload ||
    payload.schema !== 1 ||
    payload.guardOk !== true ||
    payload.dirty !== false ||
    !Array.isArray(payload.checks) ||
    !required.every(v => payload.checks.includes(v)) ||
    !Number.isFinite(payload.issuedAt) ||
    !Number.isFinite(payload.expiresAt) ||
    payload.issuedAt > now ||
    payload.expiresAt - payload.issuedAt > 60 * 60_000
  ) {
    return 'preflight-conditions-invalid';
  }
  if (payload.expiresAt <= now) return 'preflight-expired';
  return null;
}

export function parsePrePushUpdates(stdinText) {
  const raw = String(stdinText ?? '');
  const lines = raw.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  const updates = [];
  for (const line of lines) {
    const parts = line.split(/\s+/);
    if (parts.length !== 4) {
      return { ok: false, error: 'invalid-pre-push-ref-line', updates: [] };
    }
    const [localRef, localOid, remoteRef, remoteOid] = parts;
    if (!HEX_OID.test(localOid) || !HEX_OID.test(remoteOid)) {
      return { ok: false, error: 'invalid-pre-push-ref-line', updates: [] };
    }
    updates.push({
      localRef,
      localOid: localOid.toLowerCase(),
      remoteRef,
      remoteOid: remoteOid.toLowerCase(),
    });
  }
  return { ok: true, updates };
}

function normalizeRemoteUrl(repo, rawUrl) {
  const trimmed = String(rawUrl ?? '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('file://')) {
    // `file:///C:/x` must be decoded as a URL: slicing the prefix leaves `/C:/x`, which resolves
    // to a UNC-rooted garbage path on Windows and silently changes what the remote digest means.
    let localPath = trimmed.slice('file://'.length);
    try { localPath = fileURLToPath(trimmed); } catch { /* not a well-formed file URL: keep the slice */ }
    try { return canonicalPath(localPath); } catch { return path.resolve(localPath); }
  }
  const hasScheme = /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(trimmed);
  const isScp = /^[^/\\@]+@[^/\\:]+:/.test(trimmed);
  if (!hasScheme && !isScp) {
    const resolved = path.resolve(repo, trimmed);
    if (fs.existsSync(resolved)) {
      try { return canonicalPath(resolved); } catch { return resolved; }
    }
  }
  return trimmed.replace(/\/+$/, '');
}

/**
 * Exact remote refname -> sha. `ls-remote` patterns also match longer refs that end with the pattern
 * (a decoy `refs/heads/a/refs/heads/main`), so the refname column is compared exactly.
 */
function remoteRefSha(repo, remote, ref) {
  const out = git(repo, ['ls-remote', '--heads', remote, ref]);
  if (!out.ok) return { ok: false };
  const matches = out.value.split('\n').map((line) => line.trim().split(/\s+/))
    .filter((parts) => parts.length === 2 && parts[1] === ref);
  if (matches.length > 1) return { ok: true, ambiguous: true, sha: null };
  return { ok: true, ambiguous: false, sha: matches.length ? matches[0][0].toLowerCase() : null };
}

function pushRemoteUrl(repo, root, remoteName) {
  let out = git(repo, ['remote', 'get-url', '--push', remoteName]);
  if (!out.ok) out = git(repo, ['remote', 'get-url', remoteName]);
  return out.ok && out.value ? normalizeRemoteUrl(root, out.value) : null;
}

/** The project policy must be the committed bytes: index flags must not swap in a weaker policy. */
function configBindingError(repo, root) {
  const rel = 'deepstack.config.json';
  const file = path.join(root, rel);
  if (!fs.existsSync(file)) return null;
  if (pathUsesFilter(repo, rel)) return 'config-path-uses-git-filter';
  const committed = git(repo, ['rev-parse', `HEAD:${rel}`]);
  if (!committed.ok || !HEX_OID.test(committed.value)) return 'config-not-committed';
  const worktree = git(repo, ['hash-object', `--path=${rel}`, '--', file]);
  if (!worktree.ok) return 'config-unreadable';
  return worktree.value === committed.value ? null : 'config-differs-from-head';
}

/** Before push, remote must still equal the preflight baseline; local HEAD may advance. */
export function checkPush(repo, config, options = {}) {
  const result = { status: 'FAIL', reasons: [] };
  const addReason = (reason) => {
    if (reason && !result.reasons.includes(reason)) result.reasons.push(reason);
  };
  const stamp = stampPath(repo);
  if (!stamp || !fs.existsSync(stamp)) return { ...result, reasons: ['preflight-missing'] };
  let payload, policy;
  try { payload = JSON.parse(fs.readFileSync(stamp, 'utf8')); policy = policyFor(config); }
  catch { return { ...result, reasons: ['preflight-invalid'] }; }
  const envelopeError = validateStampEnvelope(payload, Date.now());
  if (envelopeError) return { ...result, reasons: [envelopeError] };
  if (payload.policyDigest !== sha(JSON.stringify(policy))) {
    return { ...result, reasons: ['preflight-conditions-invalid'] };
  }
  if (policy.writerPolicy === 'local') {
    const token = options.writerToken || process.env.DEEPSTACK_WRITER_TOKEN;
    if (verifyWriter(repo, token).status !== 'PASS' ||
        payload.writerTokenDigest !== (token ? sha(token) : null)) {
      return { ...result, reasons: ['writer-lease-not-verified'] };
    }
  }
  const repoRoot = resolveGitRoot(repo);
  if (!repoRoot) return { status: 'UNKNOWN', reasons: ['not-a-git-worktree'] };
  const binding = configBindingError(repo, repoRoot);
  if (binding) return { ...result, reasons: [binding] };
  const remoteUrl = pushRemoteUrl(repo, repoRoot, policy.remote);
  if (!remoteUrl) return { status: 'UNKNOWN', reasons: ['remote-unavailable'] };
  // A different push URL is a different remote, even if it happens to expose the same SHA.
  if (payload.remoteUrlDigest !== sha(remoteUrl)) return { ...result, reasons: ['remote-url-changed-since-preflight'] };
  const branch = git(repo, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const head = git(repo, ['rev-parse', 'HEAD']);
  const status = git(repo, ['status', '--porcelain=v1', '--untracked-files=normal', '-z']);
  if (!branch.ok || !head.ok || !status.ok) return { status: 'UNKNOWN', reasons: ['git-status-unavailable'] };
  if ((policy.workflow === 'main-only' && branch.value !== policy.baseBranch) ||
      payload.branch !== branch.value) addReason('branch-mismatch');
  if (policy.workflow === 'branch-pr' && branch.value === policy.baseBranch) {
    addReason('branch-pr-base-branch-push-blocked');
  }
  if (status.value.length) addReason('dirty-worktree');
  if (!samePath(repoRoot, payload.repo)) addReason('repository-mismatch');
  const live = remoteRefSha(repo, policy.remote, `refs/heads/${branch.value}`);
  if (!live.ok) return { status: 'UNKNOWN', reasons: ['remote-unavailable'] };
  if (live.ambiguous) return { ...result, reasons: ['remote-ref-ambiguous'] };
  const liveSha = live.sha;
  if (payload.remoteSha) {
    if (!liveSha || liveSha !== payload.remoteSha) addReason('remote-advanced-since-preflight');
  } else {
    // New-branch baseline: the branch ref must still be absent and the base branch unchanged.
    if (liveSha) addReason('remote-advanced-since-preflight');
    const base = remoteRefSha(repo, policy.remote, `refs/heads/${policy.baseBranch}`);
    if (!base.ok) return { status: 'UNKNOWN', reasons: ['remote-unavailable'] };
    if (base.ambiguous) return { ...result, reasons: ['remote-ref-ambiguous'] };
    if (!base.sha || base.sha !== payload.baseRemoteSha) addReason('base-remote-advanced-since-preflight');
  }
  const ancestor = git(repo, ['merge-base', '--is-ancestor', payload.head, head.value]);
  if (!ancestor.ok) addReason('head-not-descendant-of-preflight');

  const hasPrePushContext =
    options.prePush === true ||
    options.pushRemoteName !== undefined ||
    options.pushRemoteUrl !== undefined ||
    options.pushUpdates !== undefined ||
    options.prePushStdin !== undefined;

  let updates = null;
  if (hasPrePushContext) {
    if (options.pushRemoteName !== undefined && options.pushRemoteName !== policy.remote) {
      addReason('remote-mismatch');
    }
    if (options.pushRemoteUrl !== undefined) {
      let configured = git(repo, ['remote', 'get-url', '--push', policy.remote]);
      if (!configured.ok) configured = git(repo, ['remote', 'get-url', policy.remote]);
      if (!configured.ok) {
        return { status: 'UNKNOWN', reasons: ['remote-unavailable'] };
      }
      if (normalizeRemoteUrl(repoRoot, options.pushRemoteUrl) !== normalizeRemoteUrl(repoRoot, configured.value)) {
        addReason('remote-mismatch');
      }
    }

    if (Array.isArray(options.pushUpdates)) {
      updates = options.pushUpdates;
    } else if (options.prePushStdin !== undefined) {
      const parsed = parsePrePushUpdates(options.prePushStdin);
      if (!parsed.ok) {
        addReason('invalid-pre-push-input');
      } else {
        updates = parsed.updates;
      }
    }

    if (Array.isArray(updates)) {
      if (updates.length > 1) {
        addReason('multi-ref-push-blocked');
      }
      for (const update of updates) {
        if (ZERO_OID.test(update.localOid) || update.localRef === '(delete)') {
          addReason('ref-deletion-blocked');
          continue;
        }
        if (update.localRef.startsWith('refs/tags/') || update.remoteRef.startsWith('refs/tags/')) {
          addReason('tag-push-blocked');
          continue;
        }
        if (!update.remoteRef.startsWith('refs/heads/')) {
          addReason('non-branch-ref-blocked');
          continue;
        }

        if (update.localRef !== `refs/heads/${branch.value}`) {
          addReason('non-current-branch-push');
        }
        if (update.localOid !== head.value.toLowerCase()) {
          addReason('pushed-oid-mismatch-head');
        }

        if (policy.workflow === 'main-only') {
          if (update.remoteRef !== `refs/heads/${policy.baseBranch}`) {
            addReason('target-ref-mismatch');
          }
        } else if (policy.workflow === 'branch-pr') {
          if (update.remoteRef === `refs/heads/${policy.baseBranch}`) {
            addReason('branch-pr-base-branch-push-blocked');
          } else if (update.remoteRef !== `refs/heads/${payload.branch}`) {
            addReason('target-ref-mismatch');
          }
        }

        const refLive = remoteRefSha(repo, policy.remote, update.remoteRef);
        if (!refLive.ok) return { status: 'UNKNOWN', reasons: ['remote-unavailable'] };
        if (refLive.ambiguous) { addReason('remote-ref-ambiguous'); continue; }
        const refLiveSha = refLive.sha || null;
        if (payload.remoteSha) {
          if (!refLiveSha || refLiveSha !== payload.remoteSha) addReason('remote-advanced-since-preflight');
        } else if (refLiveSha) {
          // The preflight baseline was "branch does not exist yet".
          addReason('remote-advanced-since-preflight');
        }
        if (!ZERO_OID.test(update.remoteOid) && (update.remoteOid !== payload.remoteSha || update.remoteOid !== refLiveSha)) {
          addReason('remote-advanced-since-preflight');
        }

        const updateAncestor = git(repo, ['merge-base', '--is-ancestor', payload.head, update.localOid]);
        if (!updateAncestor.ok) {
          addReason('head-not-descendant-of-preflight');
        }
        if (refLiveSha) {
          const ff = git(repo, ['merge-base', '--is-ancestor', refLiveSha, update.localOid]);
          if (!ff.ok) addReason('non-fast-forward-push-blocked');
        }
      }
    }
  }

  if (!result.reasons.length) {
    const pass = { status: 'PASS', head: head.value, expectedRemoteSha: liveSha, branch: branch.value };
    if (Array.isArray(updates)) pass.pushedUpdates = updates;
    return pass;
  }
  return result;
}

export function verifyPreflight(repo, config, options = {}) {
  const stamp = stampPath(repo);
  if (!stamp || !fs.existsSync(stamp)) return { status: 'FAIL', reasons: ['preflight-missing'] };
  let payload;
  try { payload = JSON.parse(fs.readFileSync(stamp, 'utf8')); } catch {
    return { status: 'FAIL', reasons: ['preflight-invalid'] };
  }
  const envelopeError = validateStampEnvelope(payload, Date.now());
  if (envelopeError) {
    return { status: 'FAIL', reasons: [envelopeError] };
  }
  let digest;
  try { digest = sha(JSON.stringify(policyFor(config))); } catch {
    return { status: 'FAIL', reasons: ['preflight-policy-invalid'] };
  }
  const validPolicy = policyFor(config);
  if (validPolicy.writerPolicy === 'local') {
    const token = options.writerToken || process.env.DEEPSTACK_WRITER_TOKEN;
    if (verifyWriter(repo, token).status !== 'PASS' ||
        payload.writerTokenDigest !== (token ? sha(token) : null)) {
      return { status: 'FAIL', reasons: ['preflight-writer-mismatch'] };
    }
  }
  const current = inspectWorkflow(repo, config);
  if (current.status !== 'PASS') return { status: 'FAIL', reasons: current.reasons };
  const currentRemoteUrl = pushRemoteUrl(repo, current.repo, validPolicy.remote);
  if (!currentRemoteUrl || payload.remoteUrlDigest !== sha(currentRemoteUrl)) {
    return { status: 'FAIL', reasons: ['preflight-snapshot-mismatch'] };
  }
  if (payload.policyDigest !== digest || payload.repo !== current.repo ||
      payload.head !== current.head || payload.branch !== current.branch ||
      payload.remoteSha !== current.remoteSha ||
      (payload.baseRemoteSha ?? null) !== (current.baseRemoteSha ?? null)) {
    return { status: 'FAIL', reasons: ['preflight-snapshot-mismatch'] };
  }
  return { status: 'PASS', head: current.head, branch: current.branch, expiresAt: payload.expiresAt };
}
