/**
 * The dashboard's single page: dependency-free HTML + CSS + vanilla JS, served by server.ts with a per-response CSP nonce.
 * A monitor-and-control console: runner bar, "needs you" strip, work-order table, detail + control row, live activity log.
 *
 * XSS rule: every piece of server data reaches the DOM through `textContent` (helper `h`). The page never uses an HTML
 * sink (no inner/outer HTML, no insertAdjacentHTML, no document.write, no eval), so a hostile work-order title is inert text.
 *
 * Theme rule: strictly monochrome (black / white / greys), always the LIGHT scheme (no prefers-color-scheme switching). State is conveyed by
 * text, weight, border style (solid / dashed / double), inverted fills and glyphs - never by hue. test/dashboard.page.test.ts
 * scans the CSS for any non-grey colour.
 *
 * The template must not contain backticks or dollar-brace sequences (it lives inside a String.raw literal).
 */
export const PAGE_TEMPLATE = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Software factory</title>
<link rel="icon" href="data:,">
<style nonce="%%NONCE%%">
:root { color-scheme: light; --bg: #fff; --fg: #000; --mut: #595959; --bd: #8c8c8c; --bd2: #d9d9d9; --sel: #ebebeb; --pane: #f5f5f5; --dock: 32vh;
  --mono: ui-monospace, SFMono-Regular, Consolas, Menlo, monospace; }
* { box-sizing: border-box; accent-color: var(--fg); }
[hidden] { display: none !important; }
::selection { background: var(--fg); color: var(--bg); }
body { font: 13px/1.4 system-ui, sans-serif; margin: 0; background: var(--bg); color: var(--fg); padding-bottom: calc(var(--dock) + .5rem); }
body.d0 { --dock: 2.4rem; } body.d1 { --dock: 32vh; } body.d2 { --dock: 78vh; }
.mono, code, pre { font-family: var(--mono); }
.mut { color: var(--mut); }
h1 { font-size: 1rem; margin: 0; letter-spacing: .05em; text-transform: uppercase; }
h2 { font-size: .85rem; margin: 0 0 .35rem; letter-spacing: .08em; text-transform: uppercase; }
#h-detail { text-transform: none; font-size: .95rem; overflow-wrap: anywhere; }
h3 { font-size: .85rem; margin: .8rem 0 .25rem; border-bottom: 1px solid var(--bd2); }
summary { cursor: pointer; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; font-size: .85rem; }
a, button.link { color: var(--fg); }
:focus-visible { outline: 2px solid var(--fg); outline-offset: 2px; }
button { font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--fg); border-radius: 0; padding: .1rem .55rem; cursor: pointer; }
button:hover:not(:disabled) { background: var(--fg); color: var(--bg); }
button:disabled { color: var(--mut); border-style: dashed; border-color: var(--bd); cursor: not-allowed; }
button.armed { background: var(--fg); color: var(--bg); outline: 3px double var(--fg); outline-offset: 2px; font-weight: 700; }
button.link { border: 0; background: none; padding: 0; text-decoration: underline; font-family: var(--mono); text-align: left; }
button.link:hover:not(:disabled) { background: var(--fg); color: var(--bg); }
button[aria-pressed="true"] { background: var(--fg); color: var(--bg); }
input, select, textarea { font: inherit; color: var(--fg); background: var(--bg); border: 1px solid var(--bd); border-radius: 0; padding: .12rem .3rem; max-width: 100%; }
textarea { width: 100%; font-family: var(--mono); resize: vertical; }
input[type="checkbox"] { vertical-align: middle; }
label { color: var(--mut); }
header.top { position: sticky; top: 0; z-index: 20; background: var(--bg); border-bottom: 2px solid var(--fg); padding: .35rem .75rem; }
.hrow { display: flex; gap: .6rem; align-items: center; flex-wrap: wrap; margin: .15rem 0; }
.tag { border: 1px solid var(--bd); padding: 0 .4rem; white-space: nowrap; }
.tag.inv { background: var(--fg); color: var(--bg); border-color: var(--fg); font-weight: 700; }
.c-live { border-color: var(--fg); font-weight: 700; } .c-poll { border-style: dashed; border-color: var(--fg); } .c-off { border: 3px double var(--fg); font-weight: 700; }
.notice { flex: 1 1 14rem; min-width: 0; overflow-wrap: anywhere; } .notice.bad { font-weight: 700; text-decoration: underline; }
.stepper { display: inline-flex; align-items: center; gap: .25rem; } .stepper output { min-width: 1.5rem; text-align: center; font-family: var(--mono); font-weight: 700; }
#app { display: grid; grid-template-columns: minmax(0, 1.15fr) minmax(0, 1fr); gap: .75rem; padding: .6rem .75rem 0; align-items: start; }
#side { display: grid; grid-template-columns: repeat(auto-fit, minmax(20rem, 1fr)); gap: .75rem; padding: .6rem .75rem 0; align-items: start; }
@media (max-width: 900px) { #app { grid-template-columns: minmax(0, 1fr); } }
.panel { border: 1px solid var(--bd); padding: .4rem .6rem; margin-bottom: .6rem; background: var(--bg); min-width: 0; }
.panel > summary { margin: -.1rem 0 .3rem; }
ul.plain { list-style: none; margin: 0; padding: 0; } ul.plain li { padding: .15rem 0; border-bottom: 1px dotted var(--bd); }
.need { display: flex; gap: .5rem; align-items: center; flex-wrap: wrap; }
.filters, .row { display: flex; gap: .5rem; align-items: center; flex-wrap: wrap; margin: .25rem 0; }
.fld { display: inline-flex; gap: .3rem; align-items: center; }
.grow { flex: 1 1 18rem; min-width: 0; }
#obform { border: 1px dashed var(--fg); padding: .4rem .5rem; margin: .5rem 0; background: var(--pane); }
#ob-res { margin-top: .4rem; }
#replist td { overflow-wrap: anywhere; }
.tw { max-height: 46vh; overflow: auto; border: 1px solid var(--bd2); }
.scroll { max-height: 18rem; overflow: auto; }
table { border-collapse: collapse; width: 100%; }
th, td { text-align: left; padding: .2rem .45rem; border-bottom: 1px solid var(--bd2); vertical-align: top; }
thead th { position: sticky; top: 0; background: var(--pane); border-bottom: 1px solid var(--fg); font-size: .8rem; text-transform: uppercase; letter-spacing: .04em; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
tbody tr[data-id] { cursor: pointer; }
tbody tr.sel { background: var(--sel); } tbody tr.sel td:first-child { box-shadow: inset 4px 0 0 var(--fg); }
tbody tr[data-id]:hover { background: var(--sel); }
.mk { display: inline-block; width: 1.2em; text-align: center; font-family: var(--mono); }
.badge { display: inline-block; padding: 0 .4rem; border: 1px solid var(--bd); font-size: .9em; white-space: nowrap; font-family: var(--mono); }
.s-awaiting_spec_approval, .s-awaiting_decomposition_approval, .s-awaiting_merge { background: var(--fg); color: var(--bg); border-color: var(--fg); font-weight: 700; }
.s-escalated { border: 3px double var(--fg); font-weight: 700; text-transform: uppercase; }
.s-done { border-color: var(--fg); } .s-cancelled, .s-split { border-style: dashed; color: var(--mut); text-decoration: line-through; }
.sev-blocker { background: var(--fg); color: var(--bg); font-weight: 700; padding: 0 .3rem; } .sev-major { font-weight: 700; border: 1px solid var(--fg); padding: 0 .3rem; } .sev-minor { color: var(--mut); }
.bad { font-weight: 700; }
dl.kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: .1rem .9rem; margin: 0; } dl.kv dt { color: var(--mut); } dl.kv dd { margin: 0; overflow-wrap: anywhere; }
.blk { white-space: pre-wrap; border-left: 3px solid var(--bd); padding-left: .5rem; margin: .1rem 0; overflow-wrap: anywhere; }
pre { white-space: pre-wrap; word-break: break-word; border: 1px solid var(--bd); background: var(--pane); padding: .4rem; max-height: 24rem; overflow: auto; margin: .25rem 0; font-size: 12px; }
ol.tl { padding-left: 1.4rem; margin: 0; font-family: var(--mono); font-size: 12px; } ol.tl li { margin: .1rem 0; overflow-wrap: anywhere; }
#controls { border: 1px dashed var(--fg); padding: .4rem .5rem; margin: .6rem 0; background: var(--pane); }
#controls .row input[type="text"] { flex: 1 1 14rem; } #controls input[type="number"] { width: 5rem; }
#err { min-height: 1.3em; font-weight: 700; overflow-wrap: anywhere; } #err:not(:empty) { border: 3px double var(--fg); padding: .25rem .4rem; }
#dock { position: fixed; left: 0; right: 0; bottom: 0; height: var(--dock); display: flex; flex-direction: column; background: var(--bg); border-top: 3px double var(--fg); z-index: 30; }
.dock-bar { display: flex; flex-wrap: wrap; gap: .4rem; align-items: center; padding: .2rem .6rem; border-bottom: 1px solid var(--bd); background: var(--pane); }
.dock-bar h2 { margin: 0; } .dock-tools { display: contents; }
body.d0 .dock-tools, body.d0 #logbody { display: none; } body.d0 .dock-bar { border-bottom: 0; }
#logbody { flex: 1; overflow: auto; font: 12px/1.35 var(--mono); }
#logbody:empty::before { content: "no log entries match"; color: var(--mut); padding: .3rem .6rem; display: block; }
.ll { display: flex; gap: .7em; padding: 0 .6rem; cursor: default; } .ll[role="button"] { cursor: pointer; } .ll:hover { background: var(--sel); }
.ll .t { flex: none; color: var(--mut); } .ll .lv { flex: none; width: 5ch; font-weight: 700; } .ll .src { flex: none; width: 8ch; color: var(--mut); }
.ll .wo { flex: none; width: 13ch; overflow: hidden; text-overflow: ellipsis; } .ll .wo.lk { cursor: pointer; text-decoration: underline; } .ll .m { flex: 1; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.lv-debug { color: var(--mut); } .lv-warn .lv { border: 1px solid var(--fg); text-align: center; } .lv-error { background: var(--fg); color: var(--bg); font-weight: 700; } .lv-error .t, .lv-error .src { color: var(--bg); }
.ld { display: none; margin: 0 0 .2rem 1.5rem; max-height: 16rem; } .le.open .ld { display: block; } .le.open > .ll { box-shadow: inset 3px 0 0 var(--fg); }
</style>
</head>
<body class="d1">
<header class="top">
  <div class="hrow">
    <h1>Software factory</h1>
    <span id="mode" class="tag">connecting</span>
    <span id="conn" class="tag" role="status" aria-live="polite">log: connecting</span>
    <span id="totals" class="mut"></span>
    <span id="upd" class="mut" role="status" aria-live="polite"></span>
  </div>
  <div class="hrow" id="runbar">
    <strong>Runner</strong>
    <span id="runstat" class="tag mono">n/a</span>
    <span id="runctl" class="row ctl" hidden>
      <button type="button" id="b-pause">Pause</button>
      <button type="button" id="b-ready">Run all ready</button>
      <button type="button" id="b-stopall">Stop all</button>
      <span class="stepper" role="group" aria-label="Runner concurrency"><span class="mut">concurrency</span>
        <button type="button" id="c-dec" aria-label="Decrease concurrency">-</button><output id="conc" aria-live="polite">1</output><button type="button" id="c-inc" aria-label="Increase concurrency">+</button></span>
    </span>
    <span id="romsg" class="mut" hidden>read-only: start with --actions to enable controls</span>
    <span id="notice" class="notice" role="status" aria-live="polite"></span>
  </div>
</header>
<main>
<div id="app">
  <div id="left">
    <section class="panel" aria-labelledby="h-needs"><h2 id="h-needs">Needs you</h2><ul id="needs" class="plain"></ul></section>
    <details id="repos" class="panel" open>
      <summary>Repos <span id="repocount" class="mut"></span></summary>
      <div id="replist" class="mut">loading</div>
      <form id="obform" class="ctl" autocomplete="off" hidden>
        <h3>Onboard a repo</h3>
        <div class="row"><label for="ob-path">Path</label><input id="ob-path" class="mono grow" type="text" maxlength="1000" placeholder="absolute path of a local git repo, e.g. C:/work/my-app" required></div>
        <div class="row"><label for="ob-id">Repo id</label><input id="ob-id" type="text" maxlength="128" placeholder="optional"><label for="ob-ref">Ref</label><input id="ob-ref" type="text" maxlength="200" placeholder="optional, default: default branch tip"></div>
        <div class="row"><label><input id="ob-link" type="checkbox" checked> link node_modules from the checkout (the factory never installs packages; without this build, typecheck and tests cannot run in a worktree)</label></div>
        <div class="row"><label for="ob-paths">Also link</label><input id="ob-paths" class="mono grow" type="text" maxlength="600" placeholder="optional, comma separated folders without tracked files, e.g. src/main/db/generated"></div>
        <details id="ob-adv"><summary>Override commands</summary>
          <p class="mut">Blank keeps the detected command. Type - to disable that gate. Commands run headless inside a worktree: avoid ones that open a GUI or a browser (e2e).</p>
          <div class="row"><label for="ob-c-build">build</label><input id="ob-c-build" class="mono grow" type="text" maxlength="500"></div>
          <div class="row"><label for="ob-c-typecheck">typecheck</label><input id="ob-c-typecheck" class="mono grow" type="text" maxlength="500"></div>
          <div class="row"><label for="ob-c-lint">lint</label><input id="ob-c-lint" class="mono grow" type="text" maxlength="500"></div>
          <div class="row"><label for="ob-c-test">test</label><input id="ob-c-test" class="mono grow" type="text" maxlength="500"></div>
        </details>
        <div class="row"><label><input id="ob-base" type="checkbox"> run baseline</label></div>
        <p id="ob-warn" class="bad" hidden>Baseline runs this repo's own setup, build and test commands on THIS machine. Only use it on a repo you trust. Clicking Onboard twice confirms.</p>
        <div class="row"><button type="submit" id="ob-go">Onboard</button><span class="mut">Detection only by default: nothing of the repo is executed.</span></div>
        <div id="ob-msg" role="status" aria-live="polite" class="bad"></div>
      </form>
      <div id="ob-res"></div>
    </details>
    <details id="newwo" class="panel ctl" hidden>
      <summary>New work order</summary>
      <form id="nwform" autocomplete="off">
        <div class="row"><label for="nw-repo">Repo</label><select id="nw-repo"></select><span id="nw-help" class="mut"></span></div>
        <div class="row"><label for="nw-title">Title</label><input id="nw-title" type="text" maxlength="200" required><label for="nw-ref">Ref</label><input id="nw-ref" type="text" maxlength="200" placeholder="optional branch/ref"></div>
        <label for="nw-intent">Intent</label>
        <textarea id="nw-intent" rows="5" maxlength="20000" required></textarea>
        <div class="row"><label><input id="nw-run" type="checkbox"> run immediately</label><button type="submit" id="nw-go">Create</button><span id="nw-count" class="mut"></span></div>
        <div id="nw-msg" role="status" aria-live="polite" class="bad"></div>
      </form>
    </details>
    <section class="panel" aria-labelledby="h-list">
      <h2 id="h-list">Work orders <span id="listcount" class="mut"></span></h2>
      <div class="filters">
        <label for="f-group">Show</label>
        <select id="f-group"><option value="all">all</option><option value="human">needs human</option><option value="running">running</option><option value="escalated">escalated</option><option value="done">done / cancelled</option></select>
        <label for="f-q">Filter</label><input id="f-q" type="search" placeholder="text (press /)" autocomplete="off">
      </div>
      <div class="tw"><table aria-labelledby="h-list">
        <thead><tr><th scope="col"><span class="mk" title="marker legend: run, idle, needs you, escalated, done, cancelled">#</span></th><th scope="col">Id</th><th scope="col">Title</th><th scope="col">Repo</th><th scope="col">State</th><th scope="col">Kind/size</th><th scope="col" class="num">Cost</th><th scope="col" id="th-upd" aria-sort="descending"><button type="button" class="link" id="b-sort">Updated v</button></th></tr></thead>
        <tbody id="rows"></tbody>
      </table></div>
      <p class="mut">Markers: run = leased and running, idle = ready but not running, filled square = needs you, triangle = escalated, check = done, cross = cancelled.</p>
    </section>
  </div>
  <div id="right">
    <section id="detail" class="panel" aria-labelledby="h-detail">
      <h2 id="h-detail">Detail</h2>
      <p id="nodetail" class="mut">Select a work order from the table or the needs strip.</p>
      <div id="dbody" hidden>
        <div id="info"></div>
        <div id="controls" class="ctl" hidden>
          <div class="row"><label for="note">Feedback / note</label><input id="note" type="text" maxlength="2000" autocomplete="off"></div>
          <div class="row">
            <span class="fld" id="f-sha"><label for="sha">Merge sha</label><input id="sha" class="mono" type="text" maxlength="64" placeholder="optional" autocomplete="off"></span>
            <span class="fld" id="f-to"><label for="to">Resume to</label><input id="to" class="mono" type="text" list="statelist" placeholder="default" autocomplete="off"></span>
            <span class="fld" id="f-max"><label for="maxsteps">Max steps</label><input id="maxsteps" type="number" min="1" max="1000" placeholder="default"></span>
            <label id="f-then"><input id="thenrun" type="checkbox" checked> then run</label>
          </div>
          <datalist id="statelist"></datalist>
          <div class="row" id="acts">
            <button type="button" data-act="approve">Approve</button>
            <button type="button" data-act="reject">Reject</button>
            <button type="button" data-act="merged">Mark merged</button>
            <button type="button" data-act="reject-merge">Reject merge</button>
            <button type="button" data-act="resume">Resume</button>
            <button type="button" data-act="run">Run</button>
            <button type="button" data-act="stop">Stop</button>
            <button type="button" data-act="cancel">Cancel</button>
          </div>
        </div>
        <div id="err" role="alert" aria-live="assertive"></div>
        <div id="dyn"></div>
        <h3>Transcripts</h3><div id="transcripts" class="mut"></div>
        <div id="tview" hidden><div class="mut" id="tname"></div><pre id="tpre" tabindex="0"></pre></div>
        <h3>Receipt</h3><pre id="receipt" tabindex="0"></pre>
      </div>
    </section>
  </div>
</div>
<div id="side">
  <details class="panel" open><summary>Runner</summary><div id="runner" class="mut">n/a</div></details>
  <details class="panel" open><summary>State counts</summary><div id="states"></div></details>
  <details class="panel" open><summary>Model usage</summary><div id="models"></div></details>
  <details class="panel" id="p-config"><summary>Config (roles, read-only)</summary><div id="roles" class="mut">loading</div></details>
</div>
</main>
<section id="dock" aria-label="Live activity log">
  <div class="dock-bar">
    <h2>Live log</h2>
    <span class="row" role="group" aria-label="Log size">
      <button type="button" data-dock="0" aria-pressed="false">Collapse</button><button type="button" data-dock="1" aria-pressed="true">Normal</button><button type="button" data-dock="2" aria-pressed="false">Maximize</button>
    </span>
    <span class="dock-tools">
      <label for="l-level">Level</label><select id="l-level"><option value="debug">debug+</option><option value="info">info+</option><option value="warn">warn+</option><option value="error">error</option></select>
      <label for="l-src">Source</label><select id="l-src"><option value="">all</option></select>
      <label for="l-q">Text</label><input id="l-q" type="search" size="14" autocomplete="off">
      <label><input id="l-wo" type="checkbox"> this work order only</label>
      <button type="button" id="l-follow" aria-pressed="true">Autoscroll on</button>
      <button type="button" id="l-clear">Clear view</button>
      <button type="button" id="l-dl">Download .jsonl</button>
      <span id="l-count" class="mut" role="status" aria-live="off"></span>
    </span>
  </div>
  <div id="logbody" role="log" aria-live="off" aria-label="Activity entries, newest at the bottom" tabindex="0"></div>
</section>
<script nonce="%%NONCE%%">
(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  // All server data enters the DOM through textContent / text nodes only, via this helper.
  function h(tag, attrs, ...kids) {
    const e = document.createElement(tag);
    if (attrs) for (const k of Object.keys(attrs)) {
      const v = attrs[k];
      if (v === undefined || v === null || v === false) continue;
      if (k === 'class') e.className = v;
      else if (k === 'text') e.textContent = String(v);
      else if (k === 'on') { for (const ev of Object.keys(v)) e.addEventListener(ev, v[ev]); }
      else e.setAttribute(k, v === true ? '' : String(v));
    }
    for (const c of kids) { if (c === undefined || c === null || c === false) continue; e.append(c instanceof Node ? c : document.createTextNode(String(c))); }
    return e;
  }
  const clear = (e) => { while (e.firstChild) e.removeChild(e.firstChild); return e; };
  const p2 = (n) => String(n).padStart(2, '0');
  const usd = (n) => (n > 0 ? '$' + n.toFixed(4) : '-');
  const num = (n) => Number(n || 0).toLocaleString('en-US');
  const when = (s) => (s ? String(s).slice(0, 19).replace('T', ' ') : '');
  const safe = (s) => String(s).replace(/[^a-z_]/g, '');
  const ID_RE = /^wo_[a-z0-9]+$/;
  const STATES = ['created', 'triage', 'awaiting_decomposition_approval', 'split', 'spec_drafting', 'awaiting_spec_approval', 'test_authoring', 'planning', 'implementing', 'integrating', 'reviewing', 'delivering', 'awaiting_merge', 'done', 'escalated', 'cancelled'];
  const badge = (s) => h('span', { class: 'badge s-' + safe(s) }, s);
  function age(iso) {
    const t = Date.parse(iso); if (isNaN(t)) return '';
    const s = Math.max(0, Math.round((Date.now() - t) / 1000));
    return s < 90 ? s + 's' : s < 5400 ? Math.round(s / 60) + 'm' : s < 129600 ? Math.round(s / 3600) + 'h' : Math.round(s / 86400) + 'd';
  }
  function hms(iso) {
    const d = new Date(iso); if (isNaN(d.getTime())) return String(iso).slice(11, 23);
    return p2(d.getHours()) + ':' + p2(d.getMinutes()) + ':' + p2(d.getSeconds()) + '.' + String(d.getMilliseconds()).padStart(3, '0');
  }
  function marker(needs, lease) {
    let g = '○', t = 'idle';
    if (needs === 'running' && lease) { g = '▶'; t = 'running'; }
    else if (needs === 'human') { g = '■'; t = 'needs you'; }
    else if (needs === 'escalated') { g = '▲'; t = 'escalated'; }
    else if (needs === 'done') { g = '✓'; t = 'done'; }
    else if (needs === 'cancelled') { g = '×'; t = 'cancelled'; }
    return h('span', { class: 'mk', role: 'img', 'aria-label': t, title: t }, g);
  }

  async function api(path, init) {
    const r = await fetch(path, init);
    let b = null;
    try { b = await r.json(); } catch (e) { b = null; }
    if (!r.ok) { const err = new Error((b && b.error) || 'HTTP ' + r.status); err.status = r.status; throw err; }
    return b;
  }
  const post = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Factory-Action': '1' }, body: JSON.stringify(body || {}) });

  const S = { actions: false, selected: null, list: [], runner: null, sort: 'desc', group: 'all', q: '', busy: false, rbusy: false, sigSummary: '', sigList: '', sigDetail: '', lastState: null, extrasFor: null, seq: 0 };
  const notice = (msg, bad) => { const n = $('notice'); n.textContent = (bad ? 'ERROR: ' : '') + msg; n.className = 'notice' + (bad ? ' bad' : ''); };

  /* ---- tables ---- */
  function table(headers, rows, numCols) {
    const tr = h('tr');
    headers.forEach((x, i) => tr.append(h('th', { class: numCols && numCols.includes(i) ? 'num' : '', scope: 'col' }, x)));
    const tb = h('tbody');
    for (const r of rows) tb.append(h('tr', null, ...r.map((c, i) => h('td', { class: numCols && numCols.includes(i) ? 'num' : '' }, c))));
    return h('table', null, h('thead', null, tr), tb);
  }
  const link = (id) => h('button', { type: 'button', class: 'link', on: { click: () => go(id) } }, id);

  /* ---- summary, runner, needs strip ---- */
  function applyMode() {
    for (const el of document.querySelectorAll('.ctl')) el.hidden = !S.actions;
    if (S.rActions !== S.actions) { S.rActions = S.actions; renderRepos(); }
    $('romsg').hidden = S.actions;
    const m = $('mode'); m.textContent = S.actions ? 'controls enabled' : 'read-only'; m.className = 'tag' + (S.actions ? ' inv' : '');
  }
  function renderNeeds(items) {
    const ul = clear($('needs'));
    if (!items.length) { ul.append(h('li', { class: 'mut' }, 'Nothing is waiting for a human.')); return; }
    for (const x of items) {
      const li = h('li', { class: 'need' }, marker(x.needs || 'human'), link(x.id), h('span', null, x.title), badge(x.state), h('span', { class: 'mut', title: String(x.since) }, 'waiting ' + age(x.since)));
      if (S.actions && (x.state === 'awaiting_spec_approval' || x.state === 'awaiting_decomposition_approval')) li.append(h('button', { type: 'button', on: { click: () => quick(x.id, 'approve', { run: true }) } }, 'Approve'));
      if (S.actions && x.state === 'awaiting_merge') li.append(h('button', { type: 'button', on: { click: () => quick(x.id, 'merged', {}) } }, 'Mark merged'));
      ul.append(li);
    }
  }
  function renderRunner(r) {
    S.runner = r || null;
    const st = $('runstat');
    if (!r) { st.textContent = 'unavailable'; st.className = 'tag mono'; clear($('runner')).append('Runner status unavailable.'); return; }
    st.textContent = (r.paused ? 'PAUSED ' : '') + 'running ' + r.running.length + '/' + r.concurrency + ' | queued ' + r.queued.length;
    st.className = 'tag mono' + (r.paused ? ' inv' : '');
    $('b-pause').textContent = r.paused ? 'Resume' : 'Pause';
    $('conc').textContent = String(r.concurrency);
    $('c-dec').disabled = r.concurrency <= 1; $('c-inc').disabled = r.concurrency >= 8;
    const box = clear($('runner'));
    box.append(h('div', null, r.paused ? 'Paused: no new runs start.' : 'Active.', ' Concurrency ' + r.concurrency + '.'));
    box.append(h('h3', null, 'Running (' + r.running.length + ')'));
    box.append(r.running.length ? table(['Work order', 'Owner', 'State', 'Steps', 'Age'], r.running.map((x) => [link(x.woId), x.owner, x.state, String(x.steps), age(x.startedAt)]), [3]) : h('span', { class: 'mut' }, 'nothing running'));
    box.append(h('h3', null, 'Queued (' + r.queued.length + ')'));
    const q = h('div', { class: 'row' }); for (const id of r.queued) q.append(link(id)); if (!r.queued.length) q.append(h('span', { class: 'mut' }, 'queue empty'));
    box.append(q);
    box.append(h('h3', null, 'Recent'));
    box.append(r.recent.length ? table(['Work order', 'Stopped because', 'State', 'Message', 'Age'], r.recent.slice().reverse().map((x) => [link(x.woId), x.stoppedBecause, x.state, x.message || '', age(x.finishedAt)])) : h('span', { class: 'mut' }, 'no runs yet'));
  }
  function renderSummary(s) {
    S.actions = !!s.actions; applyMode();
    $('totals').textContent = s.total + ' work orders | ' + num(s.usage.tokensIn) + ' in / ' + num(s.usage.tokensOut) + ' out tokens | ' + usd(s.usage.usd);
    const sig = JSON.stringify(s); if (sig === S.sigSummary) return; S.sigSummary = sig;
    renderNeeds(s.awaitingHuman || []);
    renderRunner(s.runner);
    const st = clear($('states'));
    const names = Object.keys(s.byState).filter((k) => s.byState[k] > 0);
    st.append(names.length ? h('div', { class: 'row' }, ...names.map((k) => h('span', null, badge(k), ' ' + s.byState[k]))) : h('span', { class: 'mut' }, 'no work orders'));
    clear($('models')).append(s.models.length ? table(['Model', 'Calls', 'In', 'Out', 'USD'], s.models.map((m) => [m.model, num(m.calls), num(m.tokensIn), num(m.tokensOut), usd(m.usd)]), [1, 2, 3, 4]) : h('span', { class: 'mut' }, 'no model calls yet'));
  }

  let armedBtn = null, armTimer = null;
  function disarm() { if (armedBtn) { armedBtn.textContent = armedBtn.dataset.label; armedBtn.classList.remove('armed'); armedBtn = null; clearTimeout(armTimer); } }
  function twoStep(btn, fn) {
    if (armedBtn === btn) { disarm(); fn(); return; }
    disarm(); armedBtn = btn; btn.dataset.label = btn.textContent; btn.textContent = 'Confirm ' + btn.dataset.label.toLowerCase() + '?'; btn.classList.add('armed');
    armTimer = setTimeout(disarm, 5000);
  }
  async function runnerCmd(path, body, label) {
    if (S.rbusy) return;
    S.rbusy = true;
    try {
      const r = await post(path, body);
      if (r && Array.isArray(r.queued) && !('running' in r)) notice(label + ': queued ' + r.queued.length + ' work order(s)'); else notice(label + ': ok');
      if (r && 'running' in r) renderRunner(r);
    } catch (e) { notice(label + ' failed: ' + e.message, true); }
    S.rbusy = false;
    await refresh(false);
  }

  /* ---- work-order table ---- */
  const GROUPS = { all: () => true, human: (w) => w.needs === 'human', running: (w) => w.needs === 'running', escalated: (w) => w.needs === 'escalated', done: (w) => w.needs === 'done' || w.needs === 'cancelled' };
  function renderList() {
    const q = S.q.toLowerCase();
    const vis = S.list.filter(GROUPS[S.group] || GROUPS.all).filter((w) => !q || (w.id + ' ' + w.title + ' ' + w.repo + ' ' + w.state).toLowerCase().includes(q));
    vis.sort((a, b) => (S.sort === 'desc' ? 1 : -1) * String(b.updatedAt).localeCompare(String(a.updatedAt)));
    $('listcount').textContent = '(' + vis.length + ' of ' + S.list.length + ')';
    const ae = document.activeElement, keep = ae && ae.dataset ? ae.dataset.rowid : null;
    const rows = clear($('rows'));
    for (const w of vis) {
      const b = h('button', { type: 'button', class: 'link', 'data-rowid': w.id, on: { click: (ev) => { ev.stopPropagation(); go(w.id); } } }, w.id);
      const st = h('td', null, badge(w.state));
      if (w.needs === 'human') st.append(' needs you'); else if (w.needs === 'escalated') st.append(' escalated');
      if (w.lease) st.append(h('span', { class: 'mut mono' }, ' run:' + w.lease));
      const tr = h('tr', { 'data-id': w.id, class: w.id === S.selected ? 'sel' : '', 'aria-current': w.id === S.selected ? 'true' : null, on: { click: () => go(w.id) } },
        h('td', null, marker(w.needs, w.lease)), h('td', null, b), h('td', null, w.title), h('td', { class: 'mono' }, w.repo), st,
        h('td', null, w.kind + '/' + (w.size || '?')), h('td', { class: 'num' }, usd(w.usage.usd)), h('td', { class: 'mono', title: String(w.updatedAt) }, when(w.updatedAt)));
      rows.append(tr);
    }
    if (!vis.length) { const td = h('td', { class: 'mut', colspan: '8' }, S.list.length ? 'No work orders match the filter.' : 'No work orders yet.'); rows.append(h('tr', null, td)); }
    if (keep) { const again = rows.querySelector('[data-rowid="' + keep + '"]'); if (again) again.focus(); }
    $('th-upd').setAttribute('aria-sort', S.sort === 'desc' ? 'descending' : 'ascending');
    $('b-sort').textContent = S.sort === 'desc' ? 'Updated v' : 'Updated ^';
  }

  /* ---- detail ---- */
  function kv(dl, k, v) { dl.append(h('dt', null, k), h('dd', null, v)); }
  function list(items, cls) { return h('ul', { class: 'plain' + (cls ? ' ' + cls : '') }, ...items.map((x) => h('li', null, x))); }
  const failish = (s) => /fail|error|timeout|broken|rejected/i.test(String(s));

  function renderInfo(d) {
    const w = d.workOrder, dl = h('dl', { class: 'kv' });
    kv(dl, 'State', h('span', null, marker(d.needs, d.lease), ' ', badge(w.state), ' needs: ' + d.needs + (d.lease ? ' | leased by ' + d.lease : '')));
    if (w.resumeState) kv(dl, 'Resume state', w.resumeState);
    if (w.escalationReason) kv(dl, 'Escalation', h('span', { class: 'bad' }, w.escalationReason));
    if (w.parentId) kv(dl, 'Parent', link(w.parentId));
    kv(dl, 'Repo', h('span', { class: 'mono' }, w.repoId)); kv(dl, 'Kind/size', w.kind + '/' + (w.size || '?'));
    kv(dl, 'Created', when(w.createdAt)); kv(dl, 'Updated', when(w.updatedAt) + ' (rev ' + w.version + ')');
    kv(dl, 'Cost', usd(d.usage.usd) + ', ' + num(d.usage.tokensIn) + ' in / ' + num(d.usage.tokensOut) + ' out');
    kv(dl, 'Models', (d.models || []).join(', ') || '-');
    kv(dl, 'Counters', Object.keys(w.counters || {}).map((k) => k + ' ' + w.counters[k]).join(', ') || '-');
    kv(dl, 'Artifacts', (d.artifacts || []).map((a) => a.kind + ' v' + a.version).join(', ') || '-');
    if (d.receipt) kv(dl, 'Receipt', (d.receipt.branch || '?') + ' @ ' + (d.receipt.headSha ? String(d.receipt.headSha).slice(0, 12) : '?'));
    dl.append(h('dt', null, 'Intent'), h('dd', null, h('div', { class: 'blk' }, w.intent)));
    clear($('info')).append(dl);
  }
  function renderDyn(d) {
    const box = clear($('dyn'));
    box.append(h('h3', null, d.spec ? 'Spec v' + d.spec.version : 'Spec'));
    if (d.spec) {
      box.append(h('div', { class: 'blk' }, d.spec.problem));
      box.append(table(['AC', 'Given', 'When', 'Then'], d.spec.acceptance.map((a) => [a.id, a.given, a.when, a.then])));
      if (d.spec.outOfScope && d.spec.outOfScope.length) box.append(h('div', null, h('strong', null, 'Out of scope'), list(d.spec.outOfScope)));
      if (d.spec.openQuestions && d.spec.openQuestions.length) box.append(h('div', null, h('strong', { class: 'bad' }, 'Open questions'), list(d.spec.openQuestions)));
    } else box.append(h('span', { class: 'mut' }, 'No spec yet.'));
    box.append(h('h3', null, d.plan ? 'Plan v' + d.plan.version : 'Plan'));
    box.append(d.plan ? table(['Task', 'Goal', 'Deps', 'Covers'], d.plan.tasks.map((t) => [t.id, t.goal, (t.deps || []).join(', ') || '-', (t.covers || []).join(', ') || '-'])) : h('span', { class: 'mut' }, 'No plan yet.'));
    box.append(h('h3', null, 'Gates / integration'));
    if (d.integration) {
      const g = d.integration;
      box.append(h('div', null, h('strong', { class: g.passed ? '' : 'bad' }, g.passed ? 'PASSED' : 'NOT PASSED'), h('span', { class: 'mono' }, ' ' + g.branch + '  ' + String(g.baseSha).slice(0, 10) + '..' + String(g.headSha).slice(0, 10)), ' coders: ' + ((g.coderModels || []).join(', ') || '-')));
      box.append(g.gates.length ? table(['Gate', 'Status', 'Required', 'ms', 'Note'], g.gates.map((x) => [x.name, failish(x.status) ? h('strong', null, String(x.status).toUpperCase()) : x.status, x.required ? 'yes' : 'no', String(Math.round(x.durationMs)), x.baselineBroken ? 'baseline broken' : ''], [3])) : h('span', { class: 'mut' }, 'no gates recorded'));
    } else box.append(h('span', { class: 'mut' }, 'No integration run yet.'));
    box.append(h('h3', null, d.review ? 'Review v' + d.review.version : 'Review'));
    if (d.review) {
      box.append(h('div', null, 'Verdict: ', h('strong', null, String(d.review.verdict).toUpperCase())));
      box.append(d.review.findings.length ? list(d.review.findings.map((f) => h('span', null, h('span', { class: 'sev-' + safe(f.severity) }, f.severity), ' ', f.file ? h('span', { class: 'mono' }, f.file + ': ') : '', f.message))) : h('span', { class: 'mut' }, 'no findings'));
    } else box.append(h('span', { class: 'mut' }, 'No review yet.'));
    box.append(h('h3', null, 'Tasks and attempts'));
    const rows = [];
    for (const t of d.tasks) for (const a of t.attempts) rows.push([t.taskId + (t.goal ? ' ' + t.goal : ''), a.candidateId, h('span', { class: 'mono' }, a.model), failish(a.status) ? h('strong', null, a.status) : a.status, num(a.tokensIn), num(a.tokensOut), usd(a.usd)]);
    box.append(rows.length ? table(['Task', 'Cand', 'Model', 'Status', 'Tokens in', 'Tokens out', 'USD'], rows, [4, 5, 6]) : h('span', { class: 'mut' }, 'No attempts yet.'));
    box.append(h('h3', null, 'Timeline (' + d.events.length + ')'));
    const tl = h('ol', { class: 'tl' });
    for (const e of d.events) tl.append(h('li', null, '#' + e.seq + ' ' + when(e.at) + ' ' + e.type + ' ' + (e.fromState || '-') + ' -> ' + (e.toState || '-') + ' by ' + e.actor + (e.payload && Object.keys(e.payload).length ? ' ' + JSON.stringify(e.payload).slice(0, 300) : '')));
    box.append(h('div', { class: 'scroll' }, tl));
  }

  const LEGAL = { approve: ['spec_approved', 'decomposition_approved'], reject: ['spec_rejected', 'decomposition_rejected'], merged: ['merged'], 'reject-merge': ['merge_rejected'], resume: ['resume'], cancel: ['cancel'] };
  const THEN_RUN = ['approve', 'reject', 'resume', 'reject-merge'];
  function renderControls(d) {
    $('controls').hidden = !S.actions;
    if (!S.actions) return;
    const id = d.workOrder.id, r = S.runner;
    const queued = !!r && (r.queued.includes(id) || r.running.some((x) => x.woId === id));
    const active = !!d.lease || queued;
    const show = {};
    for (const b of $('acts').querySelectorAll('button')) {
      const act = b.dataset.act;
      let ok;
      if (act === 'run') ok = d.needs === 'running' && !active;
      else if (act === 'stop') ok = active;
      else ok = LEGAL[act].some((e) => d.allowedEvents.includes(e));
      show[act] = ok; b.hidden = !ok; b.disabled = S.busy;
    }
    $('f-sha').hidden = !show.merged; $('f-to').hidden = !show.resume; $('f-max').hidden = !show.run;
    $('f-then').hidden = !THEN_RUN.some((a) => show[a]);
  }
  function renderDetail(d) {
    $('nodetail').hidden = true; $('dbody').hidden = false;
    $('h-detail').textContent = d.workOrder.id + ': ' + d.workOrder.title;
    const sig = JSON.stringify(d);
    if (sig !== S.sigDetail) { S.sigDetail = sig; renderInfo(d); renderDyn(d); }
    renderControls(d);
  }
  function noDetail(msg) {
    $('dbody').hidden = true; $('nodetail').hidden = false; $('nodetail').textContent = msg; $('h-detail').textContent = 'Detail'; S.sigDetail = '';
  }

  async function loadExtras(id, hasReceipt) {
    S.extrasFor = id;
    let t = null, rc = 'No receipt yet.';
    try { t = await api('/api/work-orders/' + id + '/transcripts'); } catch (e) { t = e.message; }
    if (hasReceipt) { try { rc = (await api('/api/work-orders/' + id + '/receipt')).text; } catch (e) { rc = e.status === 404 ? 'No receipt yet.' : 'Receipt unavailable.'; } }
    if (id !== S.selected) return;
    const box = clear($('transcripts'));
    if (typeof t === 'string') box.append('unavailable: ' + t);
    else if (!t.length) box.append('none');
    else for (const f of t) box.append(h('button', { type: 'button', class: 'link', on: { click: () => openTranscript(id, f.name) } }, f.name), h('span', { class: 'mut' }, ' (' + num(f.size) + ' B)  '));
    $('receipt').textContent = rc;
  }
  async function openTranscript(id, name) {
    $('tview').hidden = false; $('tname').textContent = name + ' (loading)'; $('tpre').textContent = '';
    try {
      const r = await api('/api/work-orders/' + id + '/transcript?name=' + encodeURIComponent(name));
      if (id !== S.selected) return;
      $('tname').textContent = r.name + (r.truncated ? ' (tail only: truncated)' : '') + ' - redacted'; $('tpre').textContent = r.text;
    } catch (e) { $('tname').textContent = name + ': failed: ' + e.message; }
  }

  /* ---- refresh loop ---- */
  async function refresh(full) {
    const my = ++S.seq, id = S.selected;
    try {
      const [s, list] = await Promise.all([api('/api/summary'), api('/api/work-orders')]);
      if (my !== S.seq) return;
      renderSummary(s);
      const sig = JSON.stringify(list);
      if (sig !== S.sigList || full) { S.sigList = sig; S.list = list; renderList(); }
      $('upd').textContent = 'updated ' + new Date().toLocaleTimeString();
      if (!id) return;
      let d, events;
      try { [d, events] = await Promise.all([api('/api/work-orders/' + id), api('/api/work-orders/' + id + '/events')]); }
      catch (e) { if (my === S.seq && id === S.selected) noDetail(e.status === 404 ? 'Work order not found: ' + id : 'Detail failed: ' + e.message); return; }
      if (my !== S.seq || id !== S.selected) return;
      d.events = events; renderDetail(d);
      if (full || S.extrasFor !== id || d.workOrder.state !== S.lastState) loadExtras(id, !!d.receipt);
      S.lastState = d.workOrder.state;
    } catch (e) { if (my === S.seq) $('upd').textContent = 'refresh failed: ' + e.message; }
  }

  /* ---- selection (URL hash deep link) ---- */
  function go(id) {
    if (!ID_RE.test(id)) return;
    if (location.hash.slice(1) === id) { onHash(); } else location.hash = '#' + id;
    $('detail').scrollIntoView({ block: 'nearest' });
  }
  function onHash() {
    const id = location.hash.slice(1);
    S.selected = ID_RE.test(id) ? id : null;
    S.sigDetail = ''; S.extrasFor = null; $('err').textContent = ''; $('tview').hidden = true; disarm();
    if (!S.selected) noDetail('Select a work order from the table or the needs strip.');
    renderList(); refresh(true);
    L.full = true; scheduleLog(); loadWoLog();
  }

  /* ---- actions ---- */
  function okText(name, id, r) {
    if (r && r.to) return name + ' ' + id + ': ' + (r.from || '?') + ' -> ' + r.to;
    if (name === 'run') return 'run ' + id + ': ' + (r && r.started === false ? 'already queued or running' : 'queued');
    return name + ' ' + id + ': ok';
  }
  async function doAct(id, name, body, errEl) {
    if (S.busy) return false;
    S.busy = true; if (errEl) errEl.textContent = '';
    let ok = false;
    try { const r = await post('/api/work-orders/' + id + '/' + name, body); notice(okText(name, id, r)); ok = true; }
    catch (e) { const m = name + ' failed: ' + e.message; if (errEl) errEl.textContent = m; notice(m, true); }
    S.busy = false;
    await refresh(true);
    return ok;
  }
  const quick = (id, name, body) => doAct(id, name, body, null);
  async function fromControls(name) {
    const id = S.selected; if (!id) return;
    const err = $('err'), note = $('note').value.trim(), body = {};
    err.textContent = '';
    if (name === 'reject' || name === 'reject-merge') {
      if (!note) { err.textContent = name + ' needs feedback: type it in the note field.'; $('note').focus(); return; }
      body.feedback = note;
    } else if (name === 'resume') { if (note) body.note = note; const to = $('to').value.trim(); if (to) body.to = to; }
    else if (name === 'merged') { const sha = $('sha').value.trim(); if (sha) body.sha = sha; }
    else if (name === 'cancel') { if (note) body.reason = note; }
    else if (name === 'run') {
      const m = $('maxsteps').value.trim();
      if (m) { if (!/^[0-9]+$/.test(m) || Number(m) < 1) { err.textContent = 'Max steps must be a positive whole number.'; return; } body.maxSteps = Number(m); }
    }
    if (THEN_RUN.includes(name)) body.run = $('thenrun').checked;
    if (await doAct(id, name, body, err)) { $('note').value = ''; $('sha').value = ''; $('to').value = ''; }
  }

  /* ---- new work order ---- */
  let REPOS = [];
  function showRepo(r, title) {
    const box = clear($('ob-res')), dl = h('dl', { class: 'kv' });
    kv(dl, 'Repo', h('span', { class: 'mono' }, r.repoId));
    kv(dl, 'Source', h('span', { class: 'mono' }, r.sourcePath));
    kv(dl, 'Pinned', (r.defaultBranch || '?') + ' @ ' + String(r.headSha).slice(0, 12));
    kv(dl, 'Stack', (r.stack || '?') + ', ' + num(r.fileCount) + ' files');
    kv(dl, 'Linked deps', ((r.linkDeps ? ['node_modules'] : []).concat(r.linkPaths || [])).join(', ') || 'none (build/typecheck/test cannot run in worktrees)');
    const cmds = Object.keys(r.commands || {});
    kv(dl, 'Commands', cmds.length ? list(cmds.map((k) => k + ': ' + r.commands[k].cmd + ' (baseline ' + r.commands[k].baseline + ')')) : 'none detected');
    box.append(h('h3', null, title || 'Repo ' + r.repoId), dl);
    if ((r.warnings || []).length) box.append(h('h3', null, 'Warnings (' + r.warnings.length + ')'), list(r.warnings.map((x) => 'warning: ' + x)));
  }
  function renderRepos() {
    const box = clear($('replist'));
    $('repocount').textContent = '(' + REPOS.length + ')';
    if (!REPOS.length) { box.append(S.actions ? 'No repos yet. Onboard one below.' : 'No repos yet. Start the dashboard with --actions to onboard here, or run: intent onboard <path>'); return; }
    box.append(h('div', { class: 'scroll' }, table(['Repo', 'Stack', 'Pinned', 'Test command', 'Warn', 'Source'], REPOS.map((r) => [
      h('button', { type: 'button', class: 'link', on: { click: () => showRepo(r) } }, r.repoId),
      r.stack || '?', (r.defaultBranch || '?') + ' @ ' + String(r.headSha).slice(0, 8),
      h('span', { class: 'mono' }, r.commands && r.commands.test ? r.commands.test.cmd : '-'),
      String((r.warnings || []).length), h('span', { class: 'mono' }, r.sourcePath)]))));
  }
  async function loadRepos() {
    const sel = $('nw-repo'), prev = sel.value, help = $('nw-help');
    clear(sel);
    try {
      REPOS = await api('/api/repos');
      renderRepos();
      if (!REPOS.length) { sel.append(h('option', { value: '' }, '(none registered)')); clear(help).append('Onboard one first in the Repos panel.'); return; }
      clear(help);
      for (const r of REPOS) sel.append(h('option', { value: r.repoId }, r.repoId + ' (' + (r.stack || '?') + ', ' + (r.defaultBranch || '?') + ')'));
      if (prev && REPOS.some((r) => r.repoId === prev)) sel.value = prev;
    } catch (e) {
      REPOS = []; sel.append(h('option', { value: '' }, '(unavailable)')); help.textContent = 'repos unavailable: ' + e.message;
      clear($('replist')).append('repos unavailable: ' + e.message);
    }
  }
  async function runOnboard(body) {
    const msg = $('ob-msg'), btn = $('ob-go');
    btn.disabled = true; msg.textContent = body.baseline ? 'Onboarding and running the baseline (this can take several minutes)...' : 'Onboarding...';
    try {
      const r = await post('/api/repos', body);
      msg.textContent = '';
      notice('onboarded ' + r.repo.repoId);
      showRepo(r.repo, 'Onboarded ' + r.repo.repoId);
      $('ob-path').value = ''; $('ob-id').value = ''; $('ob-ref').value = ''; $('ob-base').checked = false; $('ob-paths').value = '';
      for (const n of ['build', 'typecheck', 'lint', 'test']) $('ob-c-' + n).value = '';
      syncBaseline();
      await loadRepos();
      $('nw-repo').value = r.repo.repoId;
    } catch (e) { msg.textContent = 'onboard failed: ' + e.message; notice('onboard failed: ' + e.message, true); }
    btn.disabled = false;
  }
  function onOnboard(ev) {
    ev.preventDefault();
    const msg = $('ob-msg'), p = $('ob-path').value.trim(), id = $('ob-id').value.trim(), ref = $('ob-ref').value.trim(), base = $('ob-base').checked;
    if (!p) { msg.textContent = 'Enter the absolute path of a local git repository.'; return; }
    const body = { path: p, baseline: base, linkDeps: $('ob-link').checked, confirmRunClientCode: base };
    if (id) body.repoId = id;
    if (ref) body.ref = ref;
    const extra = $('ob-paths').value.split(',').map((x) => x.trim()).filter(Boolean);
    if (extra.length) body.linkPaths = extra;
    const cmds = {};
    for (const n of ['build', 'typecheck', 'lint', 'test']) { const v = $('ob-c-' + n).value.trim(); if (v) cmds[n] = v; }
    if (Object.keys(cmds).length) body.commands = cmds;
    if (base) twoStep($('ob-go'), () => runOnboard(body)); else runOnboard(body);
  }
  function syncBaseline() { $('ob-warn').hidden = !$('ob-base').checked; }
  async function createWo(ev) {
    ev.preventDefault();
    const msg = $('nw-msg'), repo = $('nw-repo').value, title = $('nw-title').value.trim(), intent = $('nw-intent').value.trim(), ref = $('nw-ref').value.trim();
    if (!repo) { msg.textContent = 'Choose a repo (onboard one in the Repos panel).'; return; }
    if (!title || !intent) { msg.textContent = 'Title and intent are required.'; return; }
    const body = { repo, title, intent, run: $('nw-run').checked }; if (ref) body.ref = ref;
    $('nw-go').disabled = true; msg.textContent = '';
    try {
      const r = await post('/api/work-orders', body);
      $('nw-title').value = ''; $('nw-intent').value = ''; $('nw-ref').value = ''; updCount();
      notice('created ' + r.id + ' (' + r.state + ')' + (body.run ? ', queued to run' : ''));
      msg.textContent = 'Created ' + r.id + '.';
      go(r.id);
    } catch (e) { msg.textContent = 'create failed: ' + e.message; }
    $('nw-go').disabled = false;
  }
  const updCount = () => { $('nw-count').textContent = $('nw-intent').value.length + ' / 20000'; };

  async function loadRoles() {
    const box = clear($('roles'));
    try {
      const r = await api('/api/roles');
      const names = Object.keys(r.roles || {});
      box.append(names.length ? table(['Role', 'Models (in order)'], names.map((k) => [k, h('span', { class: 'mono' }, (r.roles[k] || []).join('  >  '))])) : 'no roles configured');
      if (r.warnings && r.warnings.length) box.append(h('h3', null, 'Warnings'), list(r.warnings.map((x) => 'warning: ' + x)));
    } catch (e) { box.append('unavailable: ' + e.message); }
  }

  /* ---- live log ---- */
  const LV = { debug: 0, info: 1, warn: 2, error: 3 };
  const SOURCES = ['event', 'attempt', 'artifact', 'log', 'run', 'action', 'runner', 'worker'];
  const CAP = 3000;
  const L = { buf: [], seqs: new Set(), last: 0, follow: true, full: true, rendered: 0, timer: null, es: null, errs: 0, poll: null, retry: null, mode: '' };
  function pass(e) {
    if ((LV[e.level] || 0) < LV[$('l-level').value]) return false;
    const src = $('l-src').value; if (src && e.source !== src) return false;
    if ($('l-wo').checked && e.woId !== S.selected) return false;
    const q = $('l-q').value.trim().toLowerCase();
    return !q || (String(e.msg) + ' ' + (e.woId || '') + ' ' + e.source).toLowerCase().includes(q);
  }
  function logRow(e) {
    const has = !!e.data && typeof e.data === 'object' && Object.keys(e.data).length > 0;
    const wo = h('span', { class: 'wo' + (e.woId && ID_RE.test(e.woId) ? ' lk' : ''), title: e.woId || '' }, e.woId || '');
    if (e.woId && ID_RE.test(e.woId)) wo.addEventListener('click', (ev) => { ev.stopPropagation(); go(e.woId); });
    const line = h('div', { class: 'll lv-' + safe(e.level), tabindex: has ? '0' : null, role: has ? 'button' : null, 'aria-expanded': has ? 'false' : null },
      h('span', { class: 't' }, hms(e.ts)), h('span', { class: 'lv' }, String(e.level).toUpperCase()), h('span', { class: 'src' }, e.source), wo, h('span', { class: 'm' }, (has ? '+ ' : '') + e.msg));
    const wrap = h('div', { class: 'le' }, line);
    if (has) {
      const toggle = () => {
        const open = wrap.classList.toggle('open'); line.setAttribute('aria-expanded', String(open));
        if (open && !wrap.querySelector('pre')) wrap.append(h('pre', { class: 'ld' }, JSON.stringify(e.data, null, 2)));
      };
      line.addEventListener('click', toggle);
      line.addEventListener('keydown', (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); toggle(); } });
    }
    return wrap;
  }
  function scheduleLog() { if (!L.timer) L.timer = setTimeout(flushLog, 120); }
  function flushLog() {
    L.timer = null;
    const body = $('logbody');
    if (L.full) { clear(body); L.rendered = 0; L.full = false; }
    for (const e of L.buf) {
      if (e.seq <= L.rendered) continue;
      if (pass(e)) body.append(logRow(e));
      L.rendered = e.seq;
    }
    while (body.children.length > CAP) body.removeChild(body.firstChild);
    $('l-count').textContent = body.children.length + ' shown / ' + L.buf.length + ' buffered';
    if (L.follow) body.scrollTop = body.scrollHeight;
  }
  function addEntries(entries, advance) {
    let ordered = true;
    for (const e of entries || []) {
      if (!e || typeof e.seq !== 'number' || L.seqs.has(e.seq)) continue;
      L.seqs.add(e.seq);
      if (L.buf.length && e.seq < L.buf[L.buf.length - 1].seq) ordered = false;
      L.buf.push(e);
      if (advance && e.seq > L.last) L.last = e.seq;
    }
    if (!ordered) { L.buf.sort((a, b) => a.seq - b.seq); L.full = true; }
    while (L.buf.length > CAP) L.seqs.delete(L.buf.shift().seq);
    scheduleLog();
  }
  async function loadWoLog() {
    if (!$('l-wo').checked || !S.selected) return;
    const id = S.selected;
    try { const r = await api('/api/log?wo=' + encodeURIComponent(id) + '&limit=500'); addEntries(r.entries, false); } catch (e) { /* the stream still works */ }
    L.full = true; scheduleLog();
  }
  function setConn(mode) {
    if (L.mode === mode) return; L.mode = mode;
    const c = $('conn');
    c.textContent = { live: '● log: live', poll: '◐ log: polling', off: '○ log: offline', connecting: 'log: connecting' }[mode];
    c.className = 'tag ' + ({ live: 'c-live', poll: 'c-poll', off: 'c-off' }[mode] || '');
  }
  function stopPoll() { if (L.poll) { clearInterval(L.poll); L.poll = null; } if (L.retry) { clearTimeout(L.retry); L.retry = null; } }
  function startPoll() {
    if (L.poll) return;
    const tick = async () => {
      try { const r = await api('/api/log?after=' + L.last + '&limit=500'); addEntries(r.entries, true); if (r.last > L.last) L.last = r.last; setConn('poll'); }
      catch (e) { setConn('off'); }
    };
    setConn('poll'); tick(); L.poll = setInterval(tick, 2000);
    L.retry = setTimeout(connectStream, 60000);
  }
  function connectStream() {
    stopPoll();
    if (typeof EventSource !== 'function') { startPoll(); return; }
    let es;
    try { es = new EventSource('/api/stream?after=' + L.last); } catch (e) { startPoll(); return; }
    L.es = es; L.errs = 0; setConn('connecting');
    es.addEventListener('open', () => { L.errs = 0; setConn('live'); });
    es.addEventListener('message', (m) => { L.errs = 0; setConn('live'); try { addEntries([JSON.parse(m.data)], true); } catch (e) { /* ignore a malformed frame */ } });
    es.addEventListener('error', () => {
      L.errs++;
      if (es.readyState === 2 || L.errs >= 4) { es.close(); L.es = null; startPoll(); } else setConn('off');
    });
  }
  async function initLog() {
    try { const r = await api('/api/log?limit=500'); addEntries(r.entries, true); if (r.last > L.last) L.last = r.last; } catch (e) { /* stream/polling will retry */ }
    connectStream();
  }
  function setDock(n) {
    document.body.className = 'd' + n;
    for (const b of document.querySelectorAll('[data-dock]')) b.setAttribute('aria-pressed', String(b.dataset.dock === String(n)));
    if (L.follow) { const body = $('logbody'); body.scrollTop = body.scrollHeight; }
  }
  function setFollow(on) { L.follow = on; const b = $('l-follow'); b.setAttribute('aria-pressed', String(on)); b.textContent = on ? 'Autoscroll on' : 'Autoscroll off'; if (on) { const body = $('logbody'); body.scrollTop = body.scrollHeight; } }
  function downloadLog() {
    const text = L.buf.filter(pass).map((e) => JSON.stringify(e)).join('\n') + '\n';
    const url = URL.createObjectURL(new Blob([text], { type: 'application/x-ndjson' }));
    const a = h('a', { href: url, download: 'factory-log.jsonl' });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  }
  function refilter() { L.full = true; scheduleLog(); }

  /* ---- wiring ---- */
  const st = $('statelist'); for (const s of STATES) st.append(h('option', { value: s }));
  const ls = $('l-src'); for (const s of SOURCES) ls.append(h('option', { value: s }, s));
  for (const b of $('acts').querySelectorAll('button')) b.addEventListener('click', () => { if (b.dataset.act === 'cancel') twoStep(b, () => fromControls('cancel')); else fromControls(b.dataset.act); });
  $('b-pause').addEventListener('click', () => runnerCmd(S.runner && S.runner.paused ? '/api/runner/resume' : '/api/runner/pause', {}, S.runner && S.runner.paused ? 'resume runner' : 'pause runner'));
  $('b-ready').addEventListener('click', () => runnerCmd('/api/runner/run-ready', {}, 'run all ready'));
  $('b-stopall').addEventListener('click', () => twoStep($('b-stopall'), () => runnerCmd('/api/runner/stop-all', {}, 'stop all')));
  $('c-dec').addEventListener('click', () => S.runner && runnerCmd('/api/runner/concurrency', { n: Math.max(1, S.runner.concurrency - 1) }, 'concurrency'));
  $('c-inc').addEventListener('click', () => S.runner && runnerCmd('/api/runner/concurrency', { n: Math.min(8, S.runner.concurrency + 1) }, 'concurrency'));
  $('f-group').addEventListener('change', () => { S.group = $('f-group').value; renderList(); });
  $('f-q').addEventListener('input', () => { S.q = $('f-q').value.trim(); renderList(); });
  $('f-q').addEventListener('keydown', (ev) => { if (ev.key === 'Escape') { $('f-q').value = ''; S.q = ''; renderList(); } });
  $('b-sort').addEventListener('click', () => { S.sort = S.sort === 'desc' ? 'asc' : 'desc'; renderList(); });
  $('nwform').addEventListener('submit', createWo);
  $('obform').addEventListener('submit', onOnboard);
  $('ob-base').addEventListener('change', syncBaseline);
  $('nw-intent').addEventListener('input', updCount); updCount();
  $('newwo').addEventListener('toggle', () => { if ($('newwo').open) loadRepos(); });
  $('p-config').addEventListener('toggle', () => { if ($('p-config').open) loadRoles(); });
  for (const b of document.querySelectorAll('[data-dock]')) b.addEventListener('click', () => setDock(Number(b.dataset.dock)));
  $('l-level').addEventListener('change', refilter); $('l-src').addEventListener('change', refilter);
  let qTimer = null; $('l-q').addEventListener('input', () => { clearTimeout(qTimer); qTimer = setTimeout(refilter, 150); });
  $('l-wo').addEventListener('change', () => { refilter(); loadWoLog(); });
  $('l-follow').addEventListener('click', () => setFollow(!L.follow));
  $('l-clear').addEventListener('click', () => { L.buf = []; L.seqs = new Set(); L.full = true; scheduleLog(); });
  $('l-dl').addEventListener('click', downloadLog);
  $('logbody').addEventListener('scroll', () => { const b = $('logbody'); const atEnd = b.scrollHeight - b.scrollTop - b.clientHeight < 40; if (atEnd !== L.follow) setFollow(atEnd); });
  document.addEventListener('keydown', (ev) => {
    const t = ev.target && ev.target.tagName;
    if (ev.key === '/' && t !== 'INPUT' && t !== 'TEXTAREA' && t !== 'SELECT' && !ev.ctrlKey && !ev.metaKey) { ev.preventDefault(); $('f-q').focus(); }
  });
  window.addEventListener('hashchange', onHash);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(false); });
  setInterval(() => { if (!document.hidden) refresh(false); }, 3000);

  const first = location.hash.slice(1);
  if (ID_RE.test(first)) S.selected = first;
  applyMode(); loadRepos(); loadRoles(); initLog(); refresh(true);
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
