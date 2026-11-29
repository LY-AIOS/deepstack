const ANSI_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const ERROR_LINE_RE =
  /\b(error|fail(?:ed|ure)?|exception|traceback|assertionerror|assert|typeerror|referenceerror|syntaxerror|not ok|timed? ?out)\b|✖|×|✗|:\d+:\d+|,\s*line \d+\b/i;

export function stripAnsi(text) {
  return String(text || '').replace(ANSI_RE, '');
}

export function extractFailureSummary(stdout, stderr, { maxLines = 12, maxChars = 800 } = {}) {
  const combined = [stripAnsi(stderr), stripAnsi(stdout)].filter(Boolean).join('\n');
  const lines = combined
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);

  if (lines.length === 0) return '';

  const matched = [];
  for (const line of lines) {
    if (ERROR_LINE_RE.test(line) && matched[matched.length - 1] !== line) {
      matched.push(line);
    }
  }

  const chosen = (matched.length > 0 ? matched : lines).slice(-maxLines);
  let summary = chosen.join('\n');
  if (summary.length > maxChars) {
    summary = `${summary.slice(0, Math.max(0, maxChars - 3))}...`;
  }
  return summary;
}

export function compactProjectDoctor(result) {
  return {
    status: result.status,
    repo: result.repo,
    git: {
      status: result.git?.status ?? null,
      branch: result.git?.branch ?? null,
    },
    workflow: result.policy?.workflow ?? null,
    authorityPaths: result.authorityPaths || [],
    taskStatus: result.task?.status ?? null,
    technologies: result.technologies || [],
    reasons: result.reasons || [],
  };
}

export function compactQualityGatePlan(result) {
  if (result.schema === 2) {
    const components = {};
    for (const [id, categories] of Object.entries(result.components || {})) {
      const configured = {};
      for (const [cat, item] of Object.entries(categories || {})) {
        if (item?.status && item.status !== 'NOT_CONFIGURED') {
          configured[cat] = item;
        }
      }
      components[id] = configured;
    }
    return {
      schema: 2,
      command: 'plan',
      status: result.status,
      components,
    };
  }

  const checks = {};
  for (const [cat, item] of Object.entries(result.checks || {})) {
    if (item?.status && item.status !== 'NOT_CONFIGURED') {
      checks[cat] = item;
    }
  }
  return {
    schema: 1,
    command: 'plan',
    status: result.status,
    configured: result.configured || [],
    checks,
  };
}

export function compactQualityGateRun(result, rawStdout = '', rawStderr = '') {
  const out = { schema: result.schema };
  if ('command' in result) out.command = result.command;
  if ('action' in result) out.action = result.action;
  out.status = result.status;
  if ('category' in result) out.category = result.category;
  if ('component' in result) out.component = result.component;
  if ('exitCode' in result) out.exitCode = result.exitCode;
  if ('elapsedMs' in result) out.elapsedMs = result.elapsedMs;
  if ('reason' in result) out.reason = result.reason;

  if (result.status === 'FAIL' || result.status === 'TIMEOUT') {
    out.failureSummary = extractFailureSummary(rawStdout, rawStderr);
  }
  return out;
}
