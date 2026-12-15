/**
 * DeepStack In-Chat Web Card (Pi-Web ADR 0008 tool-card).
 * Self-contained single-file ES module; zero external imports.
 */
function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export default function deepstackToolCard(card) {
  let current = card;
  const el = document.createElement('div');
  el.style.cssText = 'font-family:system-ui,-apple-system,sans-serif;font-size:12px;line-height:1.4;padding:8px;';

  function render() {
    const tool = current?.tool || {};
    const status = tool.status || 'running';
    const resultText = typeof tool.result === 'string'
      ? tool.result
      : JSON.stringify(tool.result ?? tool.args ?? {}, null, 2);
    el.innerHTML = `
      <div style="font-weight:600;margin-bottom:4px;">DeepStack · ${esc(tool.name || 'tool')} (${esc(status)})</div>
      <pre style="margin:0;white-space:pre-wrap;font-family:ui-monospace,monospace;font-size:11px;opacity:0.9;">${esc(resultText.slice(0, 1200))}</pre>
    `;
  }

  if (card?.el) card.el.appendChild(el);
  render();

  return {
    update(next) {
      current = next;
      render();
    },
    dispose() {
      el.remove();
    },
  };
}
