/**
 * The dashboard's single page: dependency-free HTML + CSS + vanilla JS, served by server.ts with a per-response CSP nonce.
 *
 * XSS rule: every piece of server data reaches the DOM through `textContent` (helper `h`). The page never uses an HTML
 * sink (no inner/outer HTML, no insertAdjacentHTML, no document.write, no eval), so a hostile work-order title is inert text.
 */
export const PAGE_TEMPLATE = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Software factory</title>
<style nonce="%%NONCE%%">
:root { color-scheme: light dark; --bd: #8884; --mut: #777; --hi: #c60; }
body { font: 14px/1.4 system-ui, sans-serif; margin: 0; padding: 0 1rem 2rem; }
header { display: flex; gap: 1rem; align-items: baseline; flex-wrap: wrap; border-bottom: 1px solid var(--bd); }
h1 { font-size: 1.1rem; } h2 { font-size: 1rem; margin: 1rem 0 .3rem; }
.mut { color: var(--mut); }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: .25rem .5rem; border-bottom: 1px solid var(--bd); vertical-align: top; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
tr.sel { background: #3a7bd522; } tr.human td { box-shadow: inset 3px 0 0 var(--hi); }
button { font: inherit; cursor: pointer; } button.link { border: 0; background: none; color: LinkText; padding: 0; text-decoration: underline; }
.badge { display: inline-block; padding: 0 .45rem; border-radius: .6rem; border: 1px solid var(--bd); font-size: .85em; }
.s-awaiting_spec_approval, .s-awaiting_decomposition_approval, .s-awaiting_merge { background: #fc03; border-color: var(--hi); }
.s-escalated { background: #e334; border-color: #e33; } .s-done { background: #2a23; } .s-cancelled { color: var(--mut); }
pre { white-space: pre-wrap; word-break: break-word; border: 1px solid var(--bd); padding: .5rem; max-height: 24rem; overflow: auto; }
ol.tl { padding-left: 1.2rem; margin: 0; } ol.tl li { margin: .15rem 0; }
#actions { display: flex; gap: .4rem; flex-wrap: wrap; align-items: center; margin: .5rem 0; }
#actions input { flex: 1 1 14rem; font: inherit; }
#err { color: #e33; min-height: 1.2em; }
</style>
</head>
<body>
<header>
  <h1>Software factory</h1>
  <span id="mode" class="mut"></span>
  <span id="totals" class="mut"></span>
  <span id="status" class="mut" role="status" aria-live="polite"></span>
</header>
<main>
  <h2 id="h-list">Work orders</h2>
  <div id="needs" class="mut"></div>
  <table aria-labelledby="h-list">
    <thead><tr><th scope="col">Id</th><th scope="col">Title</th><th scope="col">Repo</th><th scope="col">State</th><th scope="col">Kind/size</th><th scope="col" class="num">Cost</th><th scope="col">Updated</th></tr></thead>
    <tbody id="rows"></tbody>
  </table>
  <section id="detail" aria-labelledby="h-detail" hidden>
    <h2 id="h-detail">Detail</h2>
    <div id="info"></div>
    <div id="actions" hidden>
      <label for="note">Feedback / note</label>
      <input id="note" type="text" maxlength="2000" autocomplete="off">
      <button type="button" data-act="approve">Approve</button>
      <button type="button" data-act="reject">Reject</button>
      <button type="button" data-act="merged">Mark merged</button>
      <button type="button" data-act="reject-merge">Reject merge</button>
      <button type="button" data-act="resume">Resume</button>
      <button type="button" data-act="run">Run</button>
      <button type="button" data-act="cancel">Cancel</button>
    </div>
    <div id="err" role="alert"></div>
    <h2>Timeline</h2><ol id="timeline" class="tl"></ol>
    <h2>Tasks and attempts</h2><div id="attempts"></div>
    <h2>Gates (last integration)</h2><div id="gates"></div>
    <h2>Transcripts</h2><div id="transcripts" class="mut"></div>
    <h2>Receipt</h2><pre id="receipt" tabindex="0"></pre>
  </section>
</main>
<script nonce="%%NONCE%%">
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const h = (tag, cls, text, kids) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = String(text);
    if (kids) for (const k of kids) e.append(k);
    return e;
  };
  const clear = (e) => { while (e.firstChild) e.removeChild(e.firstChild); return e; };
  const usd = (n) => (n > 0 ? '$' + n.toFixed(4) : '-');
  const when = (s) => (s ? String(s).slice(0, 19).replace('T', ' ') : '');
  const safeCls = (s) => String(s).replace(/[^a-z_]/g, '');
  const badge = (s) => h('span', 'badge s-' + safeCls(s), s);
  const ID_RE = /^wo_[a-z0-9]+$/;
  let actions = false, selected = null, busy = false;

  async function api(path, init) {
    const r = await fetch(path, init);
    let b = null;
    try { b = await r.json(); } catch (e) { b = null; }
    if (!r.ok) { const err = new Error((b && b.error) || 'HTTP ' + r.status); err.status = r.status; throw err; }
    return b;
  }
  const status = (msg) => { $('status').textContent = msg; };

  function table(headers, rows, numCols) {
    const t = h('table');
    const tr = h('tr');
    headers.forEach((x, i) => { const th = h('th', numCols && numCols.includes(i) ? 'num' : '', x); th.scope = 'col'; tr.append(th); });
    t.append(h('thead', '', null, [tr]));
    const tb = h('tbody');
    for (const r of rows) tb.append(h('tr', '', null, r.map((c, i) => { const td = h('td', numCols && numCols.includes(i) ? 'num' : ''); td.append(c instanceof Node ? c : document.createTextNode(String(c))); return td; })));
    t.append(tb);
    return t;
  }

  function renderList(list) {
    const rows = $('rows');
    clear(rows);
    for (const w of list) {
      const tr = h('tr', (w.id === selected ? 'sel ' : '') + (w.needs === 'human' || w.needs === 'escalated' ? 'human' : ''));
      const b = h('button', 'link', w.id);
      b.type = 'button';
      b.addEventListener('click', () => select(w.id));
      const cells = [b, w.title, w.repo, badge(w.state), w.kind + '/' + (w.size || '?'), usd(w.usage.usd), when(w.updatedAt)];
      cells.forEach((c, i) => {
        const td = h('td', i === 5 ? 'num' : '');
        td.append(c instanceof Node ? c : document.createTextNode(String(c)));
        if (i === 3 && (w.needs === 'human' || w.needs === 'escalated')) td.append(document.createTextNode(' needs ' + w.needs));
        if (i === 3 && w.lease) td.append(document.createTextNode(' (running: ' + w.lease + ')'));
        tr.append(td);
      });
      rows.append(tr);
    }
    if (!list.length) { const td = h('td', 'mut', 'No work orders yet.'); td.colSpan = 7; rows.append(h('tr', '', null, [td])); }
  }

  function renderSummary(s) {
    actions = !!s.actions;
    $('mode').textContent = actions ? 'actions enabled' : 'read-only';
    $('totals').textContent = s.total + ' work orders, ' + s.usage.tokensIn + ' in / ' + s.usage.tokensOut + ' out tokens, ' + usd(s.usage.usd);
    const nh = s.awaitingHuman.length;
    $('needs').textContent = nh ? nh + ' waiting for a human: ' + s.awaitingHuman.map((x) => x.id + ' (' + x.state + ')').join(', ') : 'Nothing is waiting for a human.';
  }

  const LEGAL = {
    approve: ['spec_approved', 'decomposition_approved'], reject: ['spec_rejected', 'decomposition_rejected'],
    merged: ['merged'], 'reject-merge': ['merge_rejected'], resume: ['resume'], cancel: ['cancel'],
  };
  function renderActions(d) {
    $('actions').hidden = !actions;
    if (!actions) return;
    for (const b of $('actions').querySelectorAll('button')) {
      const act = b.dataset.act;
      b.disabled = busy || (act === 'run' ? d.needs !== 'running' : !LEGAL[act].some((e) => d.allowedEvents.includes(e)));
    }
  }

  function renderDetail(d) {
    const w = d.workOrder;
    $('detail').hidden = false;
    $('h-detail').textContent = w.id + ': ' + w.title;
    const info = clear($('info'));
    const line = (k, v) => info.append(h('div', '', null, [h('strong', '', k + ': '), document.createTextNode(String(v))]));
    info.append(h('div', '', null, [h('strong', '', 'State: '), badge(w.state), document.createTextNode(' needs: ' + d.needs + (d.lease ? ' (lease: ' + d.lease + ')' : ''))]));
    line('Repo', w.repoId); line('Kind/size', w.kind + '/' + (w.size || '?'));
    line('Cost', usd(d.usage.usd) + ', ' + d.usage.tokensIn + ' in / ' + d.usage.tokensOut + ' out'); line('Models', d.models.join(', ') || '-');
    if (w.escalationReason) line('Escalation', w.escalationReason);
    line('Intent', w.intent);
    if (d.spec) line('Spec v' + d.spec.version, d.spec.problem + ' [' + d.spec.acceptance.map((a) => a.id).join(', ') + ']');
    if (d.plan) line('Plan', d.plan.tasks.map((t) => t.id + ': ' + t.goal).join(' | '));
    if (d.review) line('Review', d.review.verdict + (d.review.findings.length ? ' (' + d.review.findings.length + ' findings)' : ''));
    renderActions(d);

    const tl = clear($('timeline'));
    for (const e of d.events) tl.append(h('li', '', '#' + e.seq + ' ' + when(e.at) + ' ' + e.type + ' ' + (e.fromState || '-') + ' -> ' + (e.toState || '-') + ' by ' + e.actor + (Object.keys(e.payload).length ? ' ' + JSON.stringify(e.payload).slice(0, 300) : '')));

    const rows = [];
    for (const t of d.tasks) for (const a of t.attempts) rows.push([t.taskId, a.candidateId, a.model, a.status, a.tokensIn, a.tokensOut, usd(a.usd)]);
    clear($('attempts')).append(rows.length ? table(['Task', 'Cand', 'Model', 'Status', 'Tokens in', 'Tokens out', 'USD'], rows, [4, 5, 6]) : h('span', 'mut', 'No attempts yet.'));
    const g = d.integration ? d.integration.gates : [];
    clear($('gates')).append(g.length ? table(['Gate', 'Status', 'Required', 'ms', 'Note'], g.map((x) => [x.name, x.status, x.required ? 'yes' : 'no', Math.round(x.durationMs), x.baselineBroken ? 'baseline broken' : '']), [3]) : h('span', 'mut', 'No integration run yet.'));
  }

  async function loadExtras(id) {
    try {
      const t = await api('/api/work-orders/' + id + '/transcripts');
      $('transcripts').textContent = t.length ? t.map((f) => f.name + ' (' + f.size + ' B)').join(', ') : 'none';
    } catch (e) { $('transcripts').textContent = 'unavailable'; }
    try { $('receipt').textContent = (await api('/api/work-orders/' + id + '/receipt')).text; }
    catch (e) { $('receipt').textContent = e.status === 404 ? 'No receipt yet.' : 'Receipt unavailable.'; }
  }

  async function select(id) {
    if (!ID_RE.test(id)) return;
    selected = id;
    history.replaceState(null, '', '#' + id);
    await refresh(true);
  }

  async function refresh(full) {
    try {
      const [s, list] = await Promise.all([api('/api/summary'), api('/api/work-orders')]);
      renderSummary(s); renderList(list);
      if (selected) {
        const [d, events] = await Promise.all([api('/api/work-orders/' + selected), api('/api/work-orders/' + selected + '/events')]);
        d.events = events; renderDetail(d);
        if (full || d.workOrder.state !== refresh.lastState) loadExtras(selected);
        refresh.lastState = d.workOrder.state;
      }
      status('Updated ' + new Date().toLocaleTimeString());
    } catch (e) { status('Refresh failed: ' + e.message); }
  }

  async function act(name) {
    if (!selected || busy) return;
    if (name === 'cancel' && !window.confirm('Cancel ' + selected + '?')) return;
    const note = $('note').value.trim();
    const body = {};
    if (name === 'reject' || name === 'reject-merge') body.feedback = note;
    else if (name === 'resume' && note) body.note = note;
    else if (name === 'cancel' && note) body.reason = note;
    busy = true; $('err').textContent = '';
    try {
      const r = await api('/api/work-orders/' + selected + '/' + name, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Factory-Action': '1' }, body: JSON.stringify(body) });
      status(name + ': ' + (r.to ? r.from + ' -> ' + r.to : 'started')); $('note').value = '';
    } catch (e) { $('err').textContent = name + ' failed: ' + e.message; }
    busy = false;
    await refresh(true);
  }

  for (const b of document.querySelectorAll('#actions button')) b.addEventListener('click', () => act(b.dataset.act));
  const fromHash = location.hash.slice(1);
  if (ID_RE.test(fromHash)) selected = fromHash;
  refresh(true);
  setInterval(() => { if (!document.hidden) refresh(false); }, 5000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(false); });
})();
</script>
</body>
</html>
`;

/** The page with this response's CSP nonce filled in. The nonce must be base64url-ish (no quotes). */
export function renderPage(nonce: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(nonce)) throw new Error("invalid nonce");
  return PAGE_TEMPLATE.split("%%NONCE%%").join(nonce);
}
