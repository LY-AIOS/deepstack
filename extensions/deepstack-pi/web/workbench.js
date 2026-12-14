/**
 * DeepStack Right-Panel Engineering Workbench (Pi-Web ADR 0008 Command Card).
 * Self-contained single-file ES module; zero external imports, zero network calls.
 * Supports light/dark themes (CSS variables + prefers-color-scheme), zh-CN/en,
 * responsive layout, and strictly read-only/authorized state projection.
 */

const I18N = {
  zh: {
    title: 'DeepStack 工程工作台',
    close: '关闭',
    refresh: '刷新状态',
    tabs: {
      overview: '概览',
      tasks: '任务/租约',
      verification: '质量/验收',
      recovery: '恢复诊断',
      performance: '性能/搜索',
      advisor: '顾问/Hive',
      remote: '远程连接',
      settings: '设置',
    },
    unknown: 'UNKNOWN',
    notConfigured: 'NOT_CONFIGURED',
    disconnected: 'DISCONNECTED',
    labels: {
      version: '插件版本',
      mode: '运行模式',
      host: '宿主/引擎',
      project: '当前仓库',
      session: '会话 ID',
      lease: 'Writer 租约',
      envelope: 'Task Envelope',
      stateReadable: '状态可读 (stateReadable)',
      executionReconciled: '执行收敛 (executionReconciled)',
      storageSettled: '存储收尾 (storageSettled)',
      nextActions: '合法恢复建议 (Next)',
      advisorMode: '顾问模式',
      advisorBudget: '调用预算',
      advisorAsk: '手动咨询顾问 (只读)',
      advisorSend: '发送咨询',
      searchRewrite: '保守搜索改写 (grep/find → rg/fd)',
      managedStatus: '正式 Managed 状态',
      managedNote: '生产 Managed 默认关闭 (NOT_QUALIFIED)，不可由 UI 开关自行授权。',
    },
  },
  en: {
    title: 'DeepStack Workbench',
    close: 'Close',
    refresh: 'Refresh',
    tabs: {
      overview: 'Overview',
      tasks: 'Tasks',
      verification: 'Verification',
      recovery: 'Recovery',
      performance: 'Performance',
      advisor: 'Advisor/Hive',
      remote: 'Remote',
      settings: 'Settings',
    },
    unknown: 'UNKNOWN',
    notConfigured: 'NOT_CONFIGURED',
    disconnected: 'DISCONNECTED',
    labels: {
      version: 'Plugin Version',
      mode: 'Mode',
      host: 'Host / Engine',
      project: 'Repository',
      session: 'Session ID',
      lease: 'Writer Lease',
      envelope: 'Task Envelope',
      stateReadable: 'stateReadable',
      executionReconciled: 'executionReconciled',
      storageSettled: 'storageSettled',
      nextActions: 'Legal Recovery Actions',
      advisorMode: 'Advisor Mode',
      advisorBudget: 'Call Budget',
      advisorAsk: 'Manual Read-Only Consult',
      advisorSend: 'Consult',
      searchRewrite: 'Conservative Search Rewrite (rg/fd)',
      managedStatus: 'Formal Managed Status',
      managedNote: 'Production Managed is NOT_QUALIFIED and disabled by default; cannot be authorized via UI.',
    },
  },
};

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function badge(text, tone = 'neutral') {
  return `<span class="ds-badge ds-badge-${tone}">${esc(text)}</span>`;
}

const VALID_TABS = new Set(Object.keys(I18N.en.tabs));

export default function workbenchCard(card) {
  let current = card;
  let activeTab = VALID_TABS.has(card?.props?.initialTab) ? card.props.initialTab : 'overview';
  let lang = (card?.locale || '').toLowerCase().startsWith('zh') ? 'zh' : 'en';
  let advisorQuestion = '';

  const style = document.createElement('style');
  style.textContent = `
    :root {
      --ds-bg: var(--bg, #ffffff);
      --ds-fg: var(--text, var(--fg, #18181b));
      --ds-muted: var(--text-muted, var(--muted, #71717a));
      --ds-border: var(--border, #e4e4e7);
      --ds-surface: var(--bg-panel, var(--surface, #f4f4f5));
      --ds-accent: var(--accent, #2563eb);
    }
    @media (prefers-color-scheme: dark) {
      :root {
        --ds-bg: var(--bg, #09090b);
        --ds-fg: var(--text, var(--fg, #fafafa));
        --ds-muted: var(--text-muted, var(--muted, #a1a1aa));
        --ds-border: var(--border, #27272a);
        --ds-surface: var(--bg-panel, var(--surface, #18181b));
        --ds-accent: var(--accent, #60a5fa);
      }
    }
    .ds-wb { font-family: system-ui, -apple-system, sans-serif; color: var(--ds-fg); background: var(--ds-bg); padding: 12px; font-size: 13px; line-height: 1.45; }
    .ds-hdr { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; border-bottom: 1px solid var(--ds-border); padding-bottom: 8px; margin-bottom: 10px; }
    .ds-title { font-weight: 600; font-size: 14px; }
    .ds-actions { display: flex; gap: 6px; align-items: center; }
    .ds-btn { border: 1px solid var(--ds-border); background: var(--ds-surface); color: var(--ds-fg); padding: 4px 8px; border-radius: 6px; cursor: pointer; font-size: 12px; }
    .ds-btn:hover { border-color: var(--ds-accent); }
    .ds-tabs { display: flex; flex-wrap: wrap; gap: 4px; margin-bottom: 10px; }
    .ds-tab { border: 1px solid transparent; background: transparent; color: var(--ds-muted); padding: 4px 8px; border-radius: 6px; cursor: pointer; font-size: 12px; }
    .ds-tab.active { background: var(--ds-surface); color: var(--ds-fg); border-color: var(--ds-border); font-weight: 600; }
    .ds-card { border: 1px solid var(--ds-border); border-radius: 8px; padding: 10px; margin-bottom: 8px; background: var(--ds-surface); }
    .ds-kv { display: grid; grid-template-columns: minmax(120px, 40%) 1fr; gap: 6px 10px; align-items: baseline; }
    .ds-k { color: var(--ds-muted); font-size: 12px; }
    .ds-v { word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; }
    .ds-badge { display: inline-block; padding: 1px 6px; border-radius: 4px; font-size: 11px; font-weight: 600; border: 1px solid var(--ds-border); }
    .ds-badge-ok { color: #16a34a; border-color: #16a34a44; }
    .ds-badge-warn { color: #d97706; border-color: #d9770644; }
    .ds-badge-err { color: #dc2626; border-color: #dc262644; }
    .ds-badge-neutral { color: var(--ds-muted); }
    .ds-input { width: 100%; box-sizing: border-box; padding: 6px 8px; border-radius: 6px; border: 1px solid var(--ds-border); background: var(--ds-bg); color: var(--ds-fg); font-size: 12px; margin-top: 6px; }
    .ds-pre { white-space: pre-wrap; font-family: ui-monospace, monospace; font-size: 11px; background: var(--ds-bg); padding: 6px; border-radius: 6px; border: 1px solid var(--ds-border); margin: 4px 0 0; }
  `;

  const root = document.createElement('div');
  root.className = 'ds-wb';

  function send(msg) {
    if (typeof current?.send === 'function') {
      current.send(msg);
    }
  }

  function render() {
    const t = I18N[lang] || I18N.en;
    const p = current?.props || {};
    const tabsHtml = Object.entries(t.tabs)
      .map(([id, label]) => `<button type="button" class="ds-tab ${activeTab === id ? 'active' : ''}" data-tab="${id}">${esc(label)}</button>`)
      .join('');

    let bodyHtml = '';
    if (activeTab === 'overview') {
      bodyHtml = `
        <div class="ds-card"><div class="ds-kv">
          <div class="ds-k">${esc(t.labels.version)}</div><div class="ds-v">${esc(p.version || t.unknown)}</div>
          <div class="ds-k">${esc(t.labels.mode)}</div><div class="ds-v">${badge(p.mode || 'observe', p.mode === 'managed-experimental' ? 'warn' : 'ok')}</div>
          <div class="ds-k">${esc(t.labels.host)}</div><div class="ds-v">${esc(p.host || 'pi')} (${badge(p.hostEvidenceStatus || t.unknown, p.hostEvidenceStatus === 'CURRENT_PASS' ? 'ok' : 'warn')} · ${esc(p.parallelAdmission || 'SEQUENTIAL_FALLBACK')})</div>
          <div class="ds-k">${esc(t.labels.project)}</div><div class="ds-v">${esc(p.repoRoot || t.unknown)}</div>
          <div class="ds-k">${esc(t.labels.session)}</div><div class="ds-v">${esc(p.sessionId || t.unknown)}</div>
          <div class="ds-k">Risk / Policy</div><div class="ds-v">${esc(p.riskLevel || t.unknown)}</div>
        </div></div>`;
    } else if (activeTab === 'tasks') {
      const lease = p.lease || {};
      const env = p.envelope || {};
      bodyHtml = `
        <div class="ds-card"><div class="ds-kv">
          <div class="ds-k">${esc(t.labels.lease)}</div><div class="ds-v">${badge(lease.status || t.unknown, lease.held ? 'warn' : 'ok')} ${lease.owner ? esc(`owner=${lease.owner}`) : ''}</div>
          <div class="ds-k">${esc(t.labels.envelope)}</div><div class="ds-v">${esc(env.taskId || t.notConfigured)}</div>
          <div class="ds-k">Attempt</div><div class="ds-v">${esc(env.attempt ?? t.unknown)}</div>
          <div class="ds-k">Candidate</div><div class="ds-v">${esc(env.candidateHead || t.unknown)}</div>
        </div></div>`;
    } else if (activeTab === 'verification') {
      const v = p.verification || {};
      bodyHtml = `
        <div class="ds-card"><div class="ds-kv">
          <div class="ds-k">Quality Gate</div><div class="ds-v">${badge(v.qualityGate || t.notConfigured)}</div>
          <div class="ds-k">CI</div><div class="ds-v">${badge(v.ci || t.unknown)}</div>
          <div class="ds-k">Independent Review</div><div class="ds-v">${badge(v.review || t.unknown)}</div>
          <div class="ds-k">Host Evidence</div><div class="ds-v">${badge(v.hostEvidence || p.hostEvidenceStatus || t.unknown, 'warn')}</div>
          <div class="ds-k">Formal Acceptance</div><div class="ds-v">${badge(v.formalAcceptance || 'NOT_QUALIFIED', 'neutral')}</div>
        </div></div>`;
    } else if (activeTab === 'recovery') {
      const r = p.recovery || {};
      const nextList = Array.isArray(r.next) ? r.next : [];
      bodyHtml = `
        <div class="ds-card"><div class="ds-kv">
          <div class="ds-k">${esc(t.labels.stateReadable)}</div><div class="ds-v">${badge(String(r.stateReadable ?? t.unknown), r.stateReadable ? 'ok' : 'err')}</div>
          <div class="ds-k">${esc(t.labels.executionReconciled)}</div><div class="ds-v">${badge(r.executionReconciled || t.unknown, r.executionReconciled === 'RECONCILED' ? 'ok' : 'warn')}</div>
          <div class="ds-k">${esc(t.labels.storageSettled)}</div><div class="ds-v">${badge(String(r.storageSettled ?? t.unknown), r.storageSettled ? 'ok' : 'warn')}</div>
          <div class="ds-k">Problem Codes</div><div class="ds-v">${Array.isArray(r.problemCodes) && r.problemCodes.length ? esc(r.problemCodes.join(', ')) : 'none'}</div>
        </div></div>
        <div class="ds-card">
          <div class="ds-k">${esc(t.labels.nextActions)}</div>
          ${nextList.length ? nextList.map((n) => `<pre class="ds-pre">${esc(n.command || n.action)}\n# ${esc(n.reason || '')}</pre>`).join('') : `<div class="ds-v">${esc(t.unknown)} / none</div>`}
        </div>`;
    } else if (activeTab === 'performance') {
      const perf = p.performance || {};
      const search = p.searchRewrite || {};
      bodyHtml = `
        <div class="ds-card"><div class="ds-kv">
          <div class="ds-k">Tool Calls</div><div class="ds-v">${esc(perf.toolCalls ?? 0)}</div>
          <div class="ds-k">Blocked Writes</div><div class="ds-v">${esc(perf.blockedWrites ?? 0)}</div>
          <div class="ds-k">Batch p50 / p95</div><div class="ds-v">${esc(perf.batchP50Ms ?? t.unknown)} ms / ${esc(perf.batchP95Ms ?? t.unknown)} ms</div>
          <div class="ds-k">${esc(t.labels.searchRewrite)}</div><div class="ds-v">${badge(search.enabled ? 'OPT-IN ON' : 'OFF (DEFAULT)', search.enabled ? 'warn' : 'neutral')} (rewrites=${esc(search.rewrites ?? 0)})</div>
        </div></div>`;
    } else if (activeTab === 'advisor') {
      const adv = p.advisor || {};
      const history = Array.isArray(adv.history) ? adv.history : [];
      bodyHtml = `
        <div class="ds-card"><div class="ds-kv">
          <div class="ds-k">${esc(t.labels.advisorMode)}</div><div class="ds-v">${badge(adv.mode || 'manual')} (read-only)</div>
          <div class="ds-k">${esc(t.labels.advisorBudget)}</div><div class="ds-v">${esc(adv.callsUsed ?? 0)} / ${esc(adv.maxCallsPerTask ?? 3)}</div>
          <div class="ds-k">Hive Roles</div><div class="ds-v">Coordinator · Advisor · Researcher · Worker · Tester · Reviewer · Integrator · User</div>
        </div></div>
        <div class="ds-card">
          <div class="ds-k">${esc(t.labels.advisorAsk)}</div>
          <input class="ds-input" id="ds-adv-q" type="text" value="${esc(advisorQuestion)}" placeholder="Ask read-only advisor..." />
          <div style="margin-top:6px"><button type="button" class="ds-btn" id="ds-adv-send">${esc(t.labels.advisorSend)}</button></div>
        </div>
        ${history.slice(-3).map((h) => `<div class="ds-card"><div class="ds-k">${badge(h.executionKind || 'ui-queued-request')} ${badge(h.status || 'PENDING')}</div><div class="ds-v">${esc(h.recommendation || h.summary || '')}</div></div>`).join('')}`;
    } else if (activeTab === 'remote') {
      const rem = p.remote || {};
      bodyHtml = `
        <div class="ds-card"><div class="ds-kv">
          <div class="ds-k">Bridge Status</div><div class="ds-v">${badge(rem.status || t.disconnected, rem.status === 'CONNECTED' ? 'ok' : 'neutral')} ${rem.environment ? esc(rem.environment) : ''}</div>
          <div class="ds-k">Remote Session</div><div class="ds-v">${esc(rem.sessionRef || t.notConfigured)}</div>
          <div class="ds-k">Task ID</div><div class="ds-v">${esc(rem.taskId || t.notConfigured)}</div>
          <div class="ds-k">Event Cursor</div><div class="ds-v">${esc(rem.cursor ?? 0)} (pending=${esc(rem.pendingRequests ?? 0)})</div>
        </div></div>`;
    } else if (activeTab === 'settings') {
      const search = p.searchRewrite || {};
      const adv = p.advisor || {};
      bodyHtml = `
        <div class="ds-card"><div class="ds-kv">
          <div class="ds-k">${esc(t.labels.managedStatus)}</div><div class="ds-v">${badge('NOT_QUALIFIED / OFF', 'neutral')}<div class="ds-k" style="margin-top:4px">${esc(t.labels.managedNote)}</div></div>
          <div class="ds-k">${esc(t.labels.advisorMode)}</div>
          <div class="ds-v">
            <button type="button" class="ds-btn" data-adv-mode="off">off</button>
            <button type="button" class="ds-btn" data-adv-mode="manual">manual</button>
            <button type="button" class="ds-btn" data-adv-mode="bounded-auto">bounded-auto</button>
          </div>
          <div class="ds-k">${esc(t.labels.searchRewrite)}</div>
          <div class="ds-v"><button type="button" class="ds-btn" id="ds-toggle-search">${search.enabled ? 'Disable' : 'Enable (Opt-in)'}</button></div>
          <div class="ds-k">UI Authz Guard</div><div class="ds-v">rejected=${esc(p.rejectedUiMessages ?? 0)}</div>
        </div></div>`;
    }

    root.innerHTML = `
      <div class="ds-hdr">
        <div class="ds-title">${esc(t.title)}</div>
        <div class="ds-actions">
          <button type="button" class="ds-btn" id="ds-lang">${lang === 'zh' ? 'EN' : '中文'}</button>
          <button type="button" class="ds-btn" id="ds-refresh">${esc(t.refresh)}</button>
          <button type="button" class="ds-btn" id="ds-close">${esc(t.close)}</button>
        </div>
      </div>
      <div class="ds-tabs">${tabsHtml}</div>
      <div>${bodyHtml}</div>
    `;

    root.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => {
        activeTab = btn.getAttribute('data-tab');
        render();
      });
    });
    root.querySelector('#ds-lang')?.addEventListener('click', () => {
      lang = lang === 'zh' ? 'en' : 'zh';
      render();
    });
    root.querySelector('#ds-refresh')?.addEventListener('click', () => {
      send({ type: 'refresh' });
    });
    root.querySelector('#ds-close')?.addEventListener('click', () => {
      if (typeof current?.cancel === 'function') current.cancel();
    });
    const advInput = root.querySelector('#ds-adv-q');
    advInput?.addEventListener('input', (e) => {
      advisorQuestion = e.target.value;
    });
    root.querySelector('#ds-adv-send')?.addEventListener('click', () => {
      if (advisorQuestion.trim()) {
        send({ type: 'advisor-consult', question: advisorQuestion.trim() });
        advisorQuestion = '';
      }
    });
    root.querySelectorAll('[data-adv-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        send({ type: 'set-advisor-mode', mode: btn.getAttribute('data-adv-mode') });
      });
    });
    root.querySelector('#ds-toggle-search')?.addEventListener('click', () => {
      send({ type: 'toggle-search-rewrite' });
    });
  }

  if (card?.el) {
    card.el.appendChild(style);
    card.el.appendChild(root);
  }
  render();

  return {
    update(next) {
      current = next;
      render();
    },
    dispose() {
      root.remove();
      style.remove();
    },
  };
}
