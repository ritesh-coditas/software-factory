/**
 * The dashboard's single page: dependency-free HTML + CSS + vanilla JS, served by server.ts with a per-response CSP nonce.
 * A monitor-and-control console laid out as cards (every card can be minimized, maximized and resized on its own):
 * KPI strip, "needs you", work orders (board by pipeline stage / module tree / table), detail with a stage tracker and
 * the module -> task breakdown, runner, pipeline funnel, model usage, repos, new work order, config, live activity log.
 *
 * XSS rule: every piece of server data reaches the DOM through `textContent` (helper `h`). The page never uses an HTML
 * sink (no inner/outer HTML, no insertAdjacentHTML, no document.write, no eval), so a hostile work-order title is inert text.
 *
 * Theme rule: light and dark palettes as CSS custom properties (Light / Dark switch in the header, remembered in localStorage, default
 * follows the OS). State is never conveyed by hue alone: every coloured chip, bar or step also carries text or a glyph.
 * No external resources (fonts are system stacks) and no inline styles: CSP allows only nonce'd style and script.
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
:root { color-scheme: light; --bg: #f4f5f9; --bg2: #ffffff; --bg3: #f0f2f7; --bd: #e2e5ee; --bd2: #cfd5e1; --fg: #111522; --mut: #5b6478;
  --acc: #6a4cf5; --acc2: #0891b2; --ok: #16a34a; --warn: #d97706; --bad: #dc2626; --info: #2563eb; --mod: #9333ea; --term: #0d1017; --termfg: #d6dae4;
  --shadow: 0 1px 2px rgba(16, 24, 40, .05), 0 8px 24px rgba(16, 24, 40, .06); --lift: 0 12px 28px rgba(16, 24, 40, .14); --r: 14px; --dock: 30vh;
  --sans: "Inter", "Segoe UI Variable Text", "Segoe UI", system-ui, -apple-system, "Helvetica Neue", Arial, sans-serif;
  --mono: "JetBrains Mono", "Cascadia Code", "Cascadia Mono", "SF Mono", ui-monospace, Consolas, monospace; --ease: cubic-bezier(.2, .8, .2, 1); }
:root.dark { color-scheme: dark; --bg: #090b11; --bg2: #10131c; --bg3: #161a25; --bd: #1f2432; --bd2: #2b3145; --fg: #e8eaf1; --mut: #8b93a8;
  --acc: #8b73ff; --acc2: #22d3ee; --ok: #34d399; --warn: #fbbf24; --bad: #f87171; --info: #60a5fa; --mod: #c084fc; --term: #07090e;
  --shadow: 0 1px 0 rgba(255, 255, 255, .03) inset, 0 10px 30px rgba(0, 0, 0, .35); --lift: 0 16px 36px rgba(0, 0, 0, .5); }
* { box-sizing: border-box; accent-color: var(--acc); }
[hidden] { display: none !important; }
::selection { background: var(--acc); color: #fff; }
html { scroll-behavior: smooth; }
body { font: 14px/1.5 var(--sans); margin: 0; color: var(--fg); padding-bottom: calc(var(--dock) + 1rem); -webkit-font-smoothing: antialiased; transition: padding-bottom .35s var(--ease);
  background: radial-gradient(1100px 520px at 8% -12%, color-mix(in srgb, var(--acc) 13%, transparent), transparent 62%), radial-gradient(900px 480px at 100% -8%, color-mix(in srgb, var(--acc2) 10%, transparent), transparent 60%), var(--bg); background-attachment: fixed; }
/* ---- left sidebar nav ---- */
body { --sb: 15rem; padding-left: var(--sb); transition: padding-left .3s var(--ease), padding-bottom .35s var(--ease); }
body.sbm { --sb: 4rem; }
#sidebar { position: fixed; top: 0; left: 0; bottom: 0; width: var(--sb); z-index: 50; display: flex; flex-direction: column; gap: .25rem; padding: .7rem .6rem; background: var(--bg2); border-right: 1px solid var(--bd); transition: width .3s var(--ease); overflow: hidden; }
#sidebar .sb-top { display: flex; align-items: center; gap: .6rem; margin-bottom: .6rem; min-height: 36px; }
#sidebar .sb-top .nm { font-weight: 700; white-space: nowrap; flex: 1; }
#sidebar .sb-tog { width: 32px; height: 32px; padding: 0; flex: none; display: grid; place-items: center; }
#sidebar nav { display: flex; flex-direction: column; gap: .2rem; }
#sidebar .nv { display: flex; align-items: center; gap: .7rem; width: 100%; text-align: left; padding: .55rem .6rem; border-radius: 10px; border: 1px solid transparent; background: transparent; color: var(--fg); cursor: pointer; font: 600 .86rem var(--sans); white-space: nowrap; }
#sidebar .nv:hover { background: var(--bg3); }
#sidebar .nv[aria-current="page"] { background: color-mix(in srgb, var(--acc) 14%, transparent); border-color: color-mix(in srgb, var(--acc) 35%, transparent); color: var(--acc); }
#sidebar .nv .ic { width: 22px; text-align: center; flex: none; font-size: 1.05rem; }
#sidebar .nv .bd { margin-left: auto; font: 700 .68rem var(--mono); padding: .05rem .4rem; border-radius: 99px; background: var(--warn); color: #000; }
#sidebar .nv .bd:empty { display: none; }
body.sbm #sidebar .nm, body.sbm #sidebar .nv .tx, body.sbm #sidebar .nv .bd { display: none; }
body.sbm #sidebar .sb-top { justify-content: center; } body.sbm #sidebar .logo { display: none; }
.pg-off { display: none !important; }
#dock { left: calc(var(--sb) + .75rem) !important; transition: height .38s var(--ease), left .3s var(--ease); }
@media (max-width: 760px) { body { --sb: 4rem; } body:not(.sbm) { --sb: 4rem; } #sidebar .nm, #sidebar .nv .tx { display: none; } }
/* Live log is its own screen: in-flow, fills the viewport, no fixed dock on other pages. */
body { padding-bottom: 1rem !important; }
body #dock { position: static; height: max(22rem, calc(100vh - 8rem)); margin: 1rem 1.25rem; left: auto !important; }
.dock-bar .seg { display: none; }
#notice { bottom: 1rem !important; }
body.d0 { --dock: 2.9rem; } body.d1 { --dock: 30vh; } body.d2 { --dock: 78vh; }
body.has-max { overflow: hidden; }
.mono, code, pre { font-family: var(--mono); font-size: .92em; }
.mut { color: var(--mut); } .sp { flex: 1; } .bad { color: var(--bad); font-weight: 600; }
h1 { font-size: 1.05rem; margin: 0; font-weight: 750; letter-spacing: -.01em; }
h3 { font-size: .74rem; margin: 1rem 0 .45rem; text-transform: uppercase; letter-spacing: .09em; color: var(--mut); font-weight: 700; }
a, button.link { color: var(--acc); }
:focus-visible { outline: 2px solid var(--acc); outline-offset: 2px; }
::-webkit-scrollbar { width: 10px; height: 10px; } ::-webkit-scrollbar-thumb { background: var(--bd2); border-radius: 99px; border: 2px solid transparent; background-clip: padding-box; } ::-webkit-scrollbar-track { background: transparent; }
button { font: 600 .8rem/1.2 var(--sans); color: var(--fg); background: var(--bg2); border: 1px solid var(--bd2); border-radius: 9px; padding: .42rem .8rem; cursor: pointer; transition: transform .16s var(--ease), box-shadow .16s, border-color .16s, background .16s, color .16s; }
button:hover:not(:disabled) { border-color: var(--acc); transform: translateY(-1px); box-shadow: 0 4px 12px color-mix(in srgb, var(--acc) 22%, transparent); }
button:active:not(:disabled) { transform: translateY(0) scale(.97); }
button:disabled { opacity: .45; cursor: not-allowed; }
button.pri, #nw-go, #ob-go, [data-act="approve"], [data-act="run"], [data-act="merged"] { background: linear-gradient(135deg, var(--acc), color-mix(in srgb, var(--acc) 55%, var(--acc2))); color: #fff; border-color: transparent; }
button.dng, #b-stopall, [data-act="cancel"], [data-act="reject"], [data-act="reject-merge"], [data-act="stop"] { color: var(--bad); border-color: color-mix(in srgb, var(--bad) 45%, transparent); background: color-mix(in srgb, var(--bad) 7%, var(--bg2)); }
button.armed { background: var(--bad) !important; color: #fff !important; border-color: var(--bad) !important; animation: ring 1s infinite; }
button.link { border: 0; background: none; padding: 0; font: 600 .82rem var(--mono); text-align: left; text-decoration: none; border-radius: 4px; }
button.link:hover:not(:disabled) { transform: none; box-shadow: none; text-decoration: underline; }
button[aria-pressed="true"] { background: var(--fg); color: var(--bg2); border-color: var(--fg); }
.ib { width: 30px; height: 30px; padding: 0; display: inline-grid; place-items: center; font-size: .95rem; border-radius: 8px; background: transparent; border-color: transparent; color: var(--mut); }
.ib:hover:not(:disabled) { background: var(--bg3); color: var(--fg); border-color: var(--bd2); box-shadow: none; }
.ib.chev { transition: transform .3s var(--ease); } .card.min .ib.chev { transform: rotate(-90deg); }
input, select, textarea { font: inherit; font-size: .85rem; color: var(--fg); background: var(--bg3); border: 1px solid var(--bd2); border-radius: 9px; padding: .4rem .6rem; max-width: 100%; transition: border-color .16s, box-shadow .16s; }
input:focus, select:focus, textarea:focus { outline: none; border-color: var(--acc); box-shadow: 0 0 0 3px color-mix(in srgb, var(--acc) 22%, transparent); }
textarea { width: 100%; font-family: var(--mono); resize: vertical; }
input[type="checkbox"] { vertical-align: middle; width: 15px; height: 15px; }
label { color: var(--mut); font-size: .82rem; }
/* ---- header ---- */
header.top { position: sticky; top: 0; z-index: 40; padding: .6rem 1.25rem; border-bottom: 1px solid var(--bd); background: color-mix(in srgb, var(--bg) 72%, transparent); backdrop-filter: blur(16px) saturate(1.5); }
.hrow { display: flex; gap: .65rem; align-items: center; flex-wrap: wrap; }
.hrow + .hrow { margin-top: .5rem; }
.logo { width: 32px; height: 32px; border-radius: 10px; display: grid; place-items: center; color: #fff; font: 800 .8rem var(--mono); background: linear-gradient(135deg, var(--acc), var(--acc2)); box-shadow: 0 6px 18px color-mix(in srgb, var(--acc) 40%, transparent); animation: float 6s ease-in-out infinite; }
.brand { display: flex; flex-direction: column; line-height: 1.15; } .brand small { color: var(--mut); font-size: .72rem; }
.chip { display: inline-flex; align-items: center; gap: .35rem; padding: .16rem .58rem; border-radius: 999px; font: 600 .72rem/1.4 var(--sans); border: 1px solid var(--bd2); background: var(--bg3); color: var(--mut); white-space: nowrap; transition: all .25s var(--ease); }
.chip.t, .badge, .kc { color: var(--c, var(--mut)); background: color-mix(in srgb, var(--c, var(--mut)) 13%, transparent); border-color: color-mix(in srgb, var(--c, var(--mut)) 34%, transparent); }
.c-ok { --c: var(--ok); } .c-warn { --c: var(--warn); } .c-bad { --c: var(--bad); } .c-acc { --c: var(--acc); } .c-info { --c: var(--info); } .c-mod { --c: var(--mod); } .c-mut { --c: var(--mut); }
.dot { width: 7px; height: 7px; border-radius: 50%; background: currentColor; flex: none; } .dot.pulse { animation: pulse 1.6s infinite; }
.toolbar { background: var(--bg2); border: 1px solid var(--bd); border-radius: 12px; padding: .35rem .5rem; box-shadow: var(--shadow); }
.stepper { display: inline-flex; align-items: center; gap: .3rem; } .stepper output { min-width: 1.6rem; text-align: center; font: 700 .85rem var(--mono); }
.stepper button { width: 28px; padding: .3rem 0; }
/* ---- KPI strip ---- */
.kpis { display: grid; grid-template-columns: repeat(auto-fit, minmax(9.5rem, 1fr)); gap: .85rem; padding: 1.1rem 1.25rem 0; }
.kpi { position: relative; overflow: hidden; background: var(--bg2); border: 1px solid var(--bd); border-radius: var(--r); padding: .8rem .95rem .75rem; box-shadow: var(--shadow); animation: rise .55s var(--ease) both; transition: transform .2s var(--ease), box-shadow .2s; }
.kpi:hover { transform: translateY(-2px); box-shadow: var(--lift); }
.kpi::before { content: ""; position: absolute; inset: 0 0 auto 0; height: 3px; background: linear-gradient(90deg, var(--c, var(--acc)), color-mix(in srgb, var(--c, var(--acc)) 30%, transparent)); }
.kpi::after { content: ""; position: absolute; right: -28px; top: -28px; width: 90px; height: 90px; border-radius: 50%; background: radial-gradient(circle, color-mix(in srgb, var(--c, var(--acc)) 18%, transparent), transparent 70%); }
.kpi .l { font-size: .7rem; text-transform: uppercase; letter-spacing: .09em; color: var(--mut); font-weight: 700; }
.kpi .v { font-size: 1.65rem; font-weight: 760; letter-spacing: -.03em; font-variant-numeric: tabular-nums; margin-top: .1rem; }
.kpi.bump .v { animation: bump .5s var(--ease); }
.kpi:nth-child(2) { animation-delay: .04s; } .kpi:nth-child(3) { animation-delay: .08s; } .kpi:nth-child(4) { animation-delay: .12s; } .kpi:nth-child(5) { animation-delay: .16s; } .kpi:nth-child(6) { animation-delay: .2s; } .kpi:nth-child(7) { animation-delay: .24s; }
/* ---- cards ---- */
#grid { display: grid; grid-template-columns: repeat(12, minmax(0, 1fr)); gap: 1rem; padding: 1rem 1.25rem; align-items: start; }
.s12 { grid-column: span 12; } .s7 { grid-column: span 7; } .s5 { grid-column: span 5; } .s6 { grid-column: span 6; } .s4 { grid-column: span 4; }
@media (max-width: 1180px) { .s7, .s5 { grid-column: span 12; } .s4 { grid-column: span 6; } }
@media (max-width: 760px) { .s4, .s6 { grid-column: span 12; } }
.card { background: var(--bg2); border: 1px solid var(--bd); border-radius: var(--r); box-shadow: var(--shadow); min-width: 0; display: flex; flex-direction: column; animation: rise .55s var(--ease) both; transition: border-color .2s, box-shadow .25s; }
.card:hover { border-color: var(--bd2); }
.card:nth-child(2) { animation-delay: .05s; } .card:nth-child(3) { animation-delay: .1s; } .card:nth-child(4) { animation-delay: .15s; } .card:nth-child(5) { animation-delay: .2s; } .card:nth-child(6) { animation-delay: .25s; } .card:nth-child(n+7) { animation-delay: .3s; }
.ch { display: flex; align-items: center; gap: .55rem; padding: .55rem .6rem .55rem 1rem; border-bottom: 1px solid var(--bd); min-height: 3rem; user-select: none; }
.ch h2 { font-size: .9rem; margin: 0; font-weight: 700; letter-spacing: -.005em; display: flex; align-items: center; gap: .55rem; min-width: 0; overflow-wrap: anywhere; }
.ch h2::before { content: ""; width: 9px; height: 9px; border-radius: 3px; flex: none; background: linear-gradient(135deg, var(--acc), var(--acc2)); }
.cnt { font: 700 .7rem var(--mono); color: var(--mut); background: var(--bg3); border: 1px solid var(--bd); border-radius: 99px; padding: .05rem .5rem; }
.cnt:empty { display: none; }
.cw { display: grid; grid-template-rows: 1fr; transition: grid-template-rows .38s var(--ease), opacity .3s; overflow: hidden; }
.card.min .cw { grid-template-rows: 0fr; opacity: 0; } .card.min .ch { border-bottom-color: transparent; }
.cb { min-height: 0; overflow: auto; padding: .85rem 1rem 1rem; max-height: 34rem; resize: vertical; overscroll-behavior: contain; }
.cb.short { max-height: 20rem; } .cb.tall { max-height: 78vh; }
.card.max { position: fixed; inset: 3vh 3vw; z-index: 60; box-shadow: 0 30px 80px rgba(0, 0, 0, .45); animation: pop .32s var(--ease); }
.card.max .cw { flex: 1; min-height: 0; } .card.max .cb { max-height: none !important; height: auto !important; resize: none; }
#scrim { position: fixed; inset: 0; z-index: 55; background: rgba(6, 8, 14, .55); backdrop-filter: blur(5px); opacity: 0; pointer-events: none; transition: opacity .3s; }
body.has-max #scrim { opacity: 1; pointer-events: auto; }
.row, .filters { display: flex; gap: .55rem; align-items: center; flex-wrap: wrap; margin: .35rem 0; }
.filters { position: sticky; top: -.85rem; z-index: 3; background: var(--bg2); padding: .25rem 0 .55rem; margin-top: -.2rem; border-bottom: 1px dashed var(--bd); }
.seg { display: inline-flex; background: var(--bg3); border: 1px solid var(--bd); border-radius: 10px; padding: 3px; gap: 2px; }
.seg button { border: 0; background: transparent; padding: .32rem .7rem; border-radius: 7px; color: var(--mut); }
.seg button:hover:not(:disabled) { box-shadow: none; transform: none; color: var(--fg); }
.seg button[aria-pressed="true"] { background: var(--bg2); color: var(--fg); box-shadow: 0 1px 3px rgba(0, 0, 0, .15); }
.fld { display: inline-flex; gap: .35rem; align-items: center; } .grow { flex: 1 1 18rem; min-width: 0; }
.empty-st { text-align: center; padding: 1.6rem .8rem; color: var(--mut); } .empty-st .ic { font-size: 1.7rem; display: block; margin-bottom: .3rem; opacity: .8; }
.skel { height: .9rem; border-radius: 6px; margin: .45rem 0; background: linear-gradient(90deg, var(--bg3) 25%, var(--bd) 50%, var(--bg3) 75%); background-size: 200% 100%; animation: shimmer 1.3s infinite linear; }
.skel.w2 { width: 70%; } .skel.w3 { width: 45%; }
/* ---- status, kind, stages ---- */
.badge { display: inline-flex; align-items: center; gap: .3rem; padding: .08rem .5rem; border: 1px solid; border-radius: 99px; font: 600 .7rem/1.45 var(--sans); white-space: nowrap; }
.b-run { --c: var(--info); } .b-hum { --c: var(--warn); } .b-esc { --c: var(--bad); } .b-ok { --c: var(--ok); } .b-mut { --c: var(--mut); }
.kc { display: inline-flex; align-items: center; gap: .25rem; padding: .05rem .45rem; border: 1px solid; border-radius: 6px; font: 750 .64rem/1.5 var(--sans); text-transform: uppercase; letter-spacing: .07em; }
.k-module { --c: var(--mod); } .k-feature { --c: var(--info); } .k-bug { --c: var(--bad); } .k-unknown { --c: var(--mut); } .k-task { --c: var(--acc2); }
.mk { display: inline-block; width: 1.2em; text-align: center; font-family: var(--mono); }
.stp { display: flex; gap: 3px; align-items: center; margin: .35rem 0; }
.stp i { flex: 1; height: 6px; border-radius: 99px; background: var(--bd); position: relative; overflow: hidden; transition: background .4s var(--ease); }
.stp i.d { background: color-mix(in srgb, var(--ok) 80%, transparent); }
.stp i.c { background: var(--info); } .stp i.c.hum { background: var(--warn); } .stp i.c.esc { background: var(--bad); } .stp i.c.can, .stp i.c.wait, .stp i.c.idle { background: var(--mut); }
.stp i.c.run::after { content: ""; position: absolute; inset: 0; background: linear-gradient(90deg, transparent, rgba(255, 255, 255, .75), transparent); animation: sweep 1.4s infinite; }
.pipe { display: flex; align-items: flex-start; overflow-x: auto; padding: .3rem 0 .6rem; margin: .2rem 0 .4rem; }
.pipe .st { flex: 1; min-width: 3.5rem; display: flex; flex-direction: column; align-items: center; gap: .35rem; position: relative; font-size: .7rem; color: var(--mut); text-align: center; }
.pipe .st::before { content: ""; position: absolute; top: 12px; left: -50%; right: 50%; height: 2px; background: var(--bd2); }
.pipe .st:first-child::before { display: none; }
.pipe .st.d::before, .pipe .st.c::before { background: linear-gradient(90deg, var(--ok), var(--ok)); }
.pipe .n { width: 26px; height: 26px; border-radius: 50%; display: grid; place-items: center; background: var(--bg3); border: 2px solid var(--bd2); font: 700 .72rem var(--mono); z-index: 1; transition: all .35s var(--ease); }
.pipe .st.d .n { background: var(--ok); border-color: var(--ok); color: #fff; }
.pipe .st.c { color: var(--fg); font-weight: 700; } .pipe .st.c .n { --c: var(--info); border-color: var(--c); color: var(--c); background: color-mix(in srgb, var(--c) 14%, var(--bg2)); box-shadow: 0 0 0 5px color-mix(in srgb, var(--c) 16%, transparent); }
.pipe .st.c.run .n { animation: ring 1.6s infinite; } .pipe .st.c.hum .n { --c: var(--warn); } .pipe .st.c.esc .n { --c: var(--bad); } .pipe .st.c.can .n, .pipe .st.c.wait .n, .pipe .st.c.idle .n { --c: var(--mut); }
.fam-bar { display: flex; gap: 3px; height: 9px; margin: .45rem 0 .2rem; }
.fam-bar i { flex: 1; border-radius: 3px; background: var(--bd2); transition: background .4s; }
.f-done { background: var(--ok) !important; } .f-run { background: var(--info) !important; } .f-hum { background: var(--warn) !important; } .f-esc { background: var(--bad) !important; } .f-can { background: var(--mut) !important; opacity: .5; }
.f-blk { background: repeating-linear-gradient(45deg, var(--bd2) 0 3px, transparent 3px 6px) !important; }
.legend { display: flex; flex-wrap: wrap; gap: .8rem; font-size: .72rem; color: var(--mut); margin-top: .6rem; } .legend i { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: .3rem; vertical-align: -1px; background: var(--bd2); }
/* ---- work-order cards, board, tree ---- */
.board { display: flex; gap: .75rem; overflow-x: auto; align-items: flex-start; padding: .2rem .1rem .5rem; }
.col { flex: 1 0 15.5rem; max-width: 22rem; background: var(--bg3); border: 1px solid var(--bd); border-radius: 12px; padding: .5rem; transition: flex-basis .3s var(--ease); }
.col.empty { flex: 0 0 8.5rem; opacity: .65; }
.col h4 { margin: .15rem .25rem .55rem; font-size: .68rem; text-transform: uppercase; letter-spacing: .09em; color: var(--mut); display: flex; align-items: center; justify-content: space-between; gap: .4rem; }
.col h4 b { font: 700 .68rem var(--mono); background: var(--bg2); border: 1px solid var(--bd); border-radius: 99px; padding: 0 .45rem; color: var(--fg); }
.col .none { font-size: .72rem; color: var(--mut); text-align: center; padding: .7rem 0; border: 1px dashed var(--bd2); border-radius: 9px; }
.wc { position: relative; background: var(--bg2); border: 1px solid var(--bd); border-radius: 11px; padding: .6rem .65rem .55rem; margin-bottom: .5rem; cursor: pointer; animation: rise .4s var(--ease) both; transition: transform .18s var(--ease), box-shadow .18s, border-color .18s; }
.wc:hover { transform: translateY(-2px); box-shadow: var(--lift); border-color: var(--bd2); }
.wc.sel { border-color: var(--acc); box-shadow: 0 0 0 3px color-mix(in srgb, var(--acc) 26%, transparent); }
.wc.run { border-color: color-mix(in srgb, var(--info) 55%, transparent); animation: rise .4s var(--ease) both, glow 2.2s ease-in-out infinite; }
.wc.kid { border-left: 3px solid var(--mod); } .wc.is-mod { border-left: 3px solid var(--mod); background: linear-gradient(180deg, color-mix(in srgb, var(--mod) 6%, var(--bg2)), var(--bg2)); }
.wc .top { display: flex; gap: .3rem; align-items: center; flex-wrap: wrap; } .wc .id { font: 500 .68rem var(--mono); color: var(--mut); }
.wc .tt { font-weight: 650; font-size: .86rem; margin: .35rem 0 .1rem; line-height: 1.3; overflow-wrap: anywhere; }
.wc .meta { display: flex; flex-wrap: wrap; gap: .3rem .55rem; align-items: center; font-size: .7rem; color: var(--mut); }
.wc .meta b { color: var(--fg); font-weight: 600; }
.wc .par { font-size: .7rem; color: var(--mod); margin-top: .1rem; overflow-wrap: anywhere; }
.tree .fam { border: 1px solid var(--bd); border-radius: 12px; margin-bottom: .65rem; background: var(--bg3); overflow: hidden; animation: rise .4s var(--ease) both; }
.tree .tr { display: grid; grid-template-columns: 1.6rem auto minmax(0, 1fr) minmax(7rem, 11rem) auto; gap: .6rem; align-items: center; padding: .5rem .7rem; cursor: pointer; transition: background .15s; background: var(--bg2); }
.tree .tr:hover { background: color-mix(in srgb, var(--acc) 7%, var(--bg2)); } .tree .tr.sel { background: color-mix(in srgb, var(--acc) 13%, var(--bg2)); }
.tree .tr .ti { min-width: 0; } .tree .tr .ti div { font-weight: 600; font-size: .85rem; overflow-wrap: anywhere; } .tree .tr .ti span { font: .68rem var(--mono); color: var(--mut); }
.tree .kids { position: relative; padding: .35rem .5rem .5rem 2.1rem; display: grid; gap: .35rem; }
.tree .kids::before { content: ""; position: absolute; left: 1.15rem; top: 0; bottom: 1.2rem; width: 2px; background: color-mix(in srgb, var(--mod) 45%, transparent); border-radius: 2px; }
.tree .kids .tr { border: 1px solid var(--bd); border-radius: 9px; position: relative; }
.tree .kids .tr::before { content: ""; position: absolute; left: -.95rem; top: 50%; width: .85rem; height: 2px; background: color-mix(in srgb, var(--mod) 45%, transparent); }
.tree .fh { padding: .45rem .75rem .55rem; font-size: .72rem; color: var(--mut); background: var(--bg2); border-top: 1px dashed var(--bd); }
.tog { width: 24px; height: 24px; padding: 0; border-radius: 6px; font-size: .7rem; transition: transform .25s var(--ease); } .tog.shut { transform: rotate(-90deg); }
.idx { font: 700 .66rem var(--mono); color: var(--mod); }
/* ---- needs you ---- */
.needs { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(18rem, 1fr)); gap: .65rem; }
.need { border: 1px solid var(--bd); border-left: 4px solid var(--warn); border-radius: 11px; padding: .6rem .75rem; background: var(--bg3); display: flex; flex-direction: column; gap: .35rem; animation: rise .4s var(--ease) both; transition: transform .18s var(--ease), box-shadow .18s; }
.need:hover { transform: translateY(-2px); box-shadow: var(--lift); } .need.n-esc { border-left-color: var(--bad); }
.need .nt { display: flex; gap: .4rem; align-items: center; flex-wrap: wrap; } .need .ttl { font-weight: 600; overflow-wrap: anywhere; } .need .na { display: flex; gap: .4rem; align-items: center; flex-wrap: wrap; }
.need.clear { border-left-color: var(--ok); grid-column: 1 / -1; flex-direction: row; align-items: center; color: var(--mut); }
/* ---- tables, kv, blocks ---- */
.tw { overflow: auto; border: 1px solid var(--bd); border-radius: 11px; }
table { border-collapse: separate; border-spacing: 0; width: 100%; font-size: .82rem; }
th, td { text-align: left; padding: .45rem .6rem; border-bottom: 1px solid var(--bd); vertical-align: top; }
tbody tr:last-child td { border-bottom: 0; }
thead th { position: sticky; top: 0; z-index: 1; background: var(--bg3); font-size: .68rem; text-transform: uppercase; letter-spacing: .08em; color: var(--mut); font-weight: 700; }
td.num, th.num { text-align: right; font-variant-numeric: tabular-nums; }
tbody tr { transition: background .15s; } tbody tr:hover { background: color-mix(in srgb, var(--acc) 5%, transparent); }
tbody tr[data-id] { cursor: pointer; } tbody tr.sel { background: color-mix(in srgb, var(--acc) 12%, transparent); } tbody tr.sel td:first-child { box-shadow: inset 3px 0 0 var(--acc); }
.sev-blocker { --c: var(--bad); } .sev-major { --c: var(--warn); } .sev-minor { --c: var(--mut); }
dl.kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: .35rem 1rem; margin: 0; font-size: .84rem; } dl.kv dt { color: var(--mut); font-size: .78rem; } dl.kv dd { margin: 0; overflow-wrap: anywhere; }
.blk { white-space: pre-wrap; border-left: 3px solid var(--acc); background: var(--bg3); border-radius: 0 9px 9px 0; padding: .5rem .7rem; margin: .2rem 0; overflow-wrap: anywhere; font-size: .84rem; }
pre { white-space: pre-wrap; word-break: break-word; border: 1px solid var(--bd); background: var(--bg3); border-radius: 10px; padding: .6rem .7rem; max-height: 26rem; overflow: auto; margin: .3rem 0; font-size: 12px; line-height: 1.5; }
ul.plain { list-style: none; margin: 0; padding: 0; } ul.plain li { padding: .3rem 0; border-bottom: 1px dashed var(--bd); }
details.sec { border: 1px solid var(--bd); border-radius: 12px; margin: .65rem 0; background: var(--bg2); overflow: hidden; }
details.sec > summary { list-style: none; cursor: pointer; padding: .55rem .8rem; font-weight: 700; font-size: .82rem; display: flex; align-items: center; gap: .5rem; background: var(--bg3); transition: background .15s; }
details.sec > summary::-webkit-details-marker { display: none; }
details.sec > summary::before { content: "\25B8"; color: var(--mut); transition: transform .25s var(--ease); display: inline-block; }
details.sec[open] > summary::before { transform: rotate(90deg); } details.sec > summary:hover { background: color-mix(in srgb, var(--acc) 7%, var(--bg3)); }
details.sec > .secb { padding: .6rem .8rem .75rem; animation: fadein .35s var(--ease); }
details.mg { border-color: color-mix(in srgb, var(--acc) 45%, var(--bd)); } .mg-st { padding: .5rem .7rem; border-radius: 10px; margin-bottom: .6rem; font-weight: 600; background: var(--bg3); } .mg-st.ok { color: var(--ok); } .mg-st.no { color: var(--warn); }
.mg-step { margin: .55rem 0; } .mg-step b { display: block; margin-bottom: .2rem; } .mg-cmd { display: flex; gap: .4rem; align-items: flex-start; } .mg-cmd pre { flex: 1; margin: 0; } .mg-files li { font-family: var(--mono); font-size: 12px; } .mg-add { color: var(--ok); } .mg-del { color: var(--bad); }
details.sub > summary { cursor: pointer; color: var(--mut); font-size: .8rem; margin: .4rem 0; }
.tasks { display: grid; grid-template-columns: repeat(auto-fill, minmax(14rem, 1fr)); gap: .55rem; }
.task { border: 1px solid var(--bd); border-radius: 10px; padding: .55rem .65rem; background: var(--bg3); font-size: .8rem; animation: rise .35s var(--ease) both; }
.task .th { display: flex; gap: .35rem; align-items: center; margin-bottom: .3rem; flex-wrap: wrap; } .task .g { font-weight: 600; overflow-wrap: anywhere; } .task .m { color: var(--mut); font-size: .72rem; margin-top: .3rem; }
ol.tl { list-style: none; padding: 0 0 0 1.1rem; margin: 0; position: relative; font-size: .78rem; }
ol.tl::before { content: ""; position: absolute; left: .3rem; top: .3rem; bottom: .3rem; width: 2px; background: var(--bd); }
ol.tl li { position: relative; padding: .2rem 0 .35rem .4rem; overflow-wrap: anywhere; }
ol.tl li::before { content: ""; position: absolute; left: -1.06rem; top: .55rem; width: 9px; height: 9px; border-radius: 50%; background: var(--bg2); border: 2px solid var(--acc); }
ol.tl .tm { font: .7rem var(--mono); color: var(--mut); margin-right: .4rem; } ol.tl .pl { display: block; font: .7rem var(--mono); color: var(--mut); }
.dhead { display: flex; gap: .4rem; align-items: center; flex-wrap: wrap; margin-bottom: .3rem; }
.dtitle { font-size: 1.12rem; font-weight: 740; letter-spacing: -.015em; margin: .1rem 0 .3rem; overflow-wrap: anywhere; }
.callout { border: 1px solid var(--bd); border-radius: 11px; padding: .6rem .75rem; margin: .5rem 0; background: var(--bg3); font-size: .82rem; }
.callout.mod { border-color: color-mix(in srgb, var(--mod) 40%, transparent); background: color-mix(in srgb, var(--mod) 6%, var(--bg2)); }
.callout.warn { border-color: color-mix(in srgb, var(--warn) 45%, transparent); background: color-mix(in srgb, var(--warn) 8%, var(--bg2)); }
.callout.err { border-color: color-mix(in srgb, var(--bad) 45%, transparent); background: color-mix(in srgb, var(--bad) 8%, var(--bg2)); }
.callout .ttl { font-weight: 700; display: flex; gap: .4rem; align-items: center; margin-bottom: .3rem; flex-wrap: wrap; }
.kids-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(15rem, 1fr)); gap: .5rem; margin-top: .5rem; }
#controls { border: 1px solid color-mix(in srgb, var(--acc) 35%, transparent); border-radius: 12px; padding: .6rem .75rem; margin: .65rem 0; background: color-mix(in srgb, var(--acc) 5%, var(--bg2)); }
#controls .row input[type="text"] { flex: 1 1 14rem; } #controls input[type="number"] { width: 6rem; }
#err { font-weight: 600; overflow-wrap: anywhere; color: var(--bad); } #err:not(:empty) { border: 1px solid var(--bad); background: color-mix(in srgb, var(--bad) 8%, transparent); border-radius: 10px; padding: .5rem .7rem; margin: .4rem 0; animation: shake .4s; }
#obform { border: 1px dashed var(--bd2); border-radius: 12px; padding: .6rem .8rem; margin: .7rem 0; background: var(--bg3); }
.fun { display: grid; grid-template-columns: 6.6rem minmax(0, 1fr) 2.2rem; gap: .45rem .65rem; align-items: center; font-size: .78rem; }
.fun .fl { color: var(--mut); } .fun .fv { text-align: right; font: 700 .78rem var(--mono); } .fun .z { opacity: .45; }
progress { -webkit-appearance: none; appearance: none; width: 100%; height: 8px; border: 0; border-radius: 99px; background: var(--bg3); overflow: hidden; }
progress::-webkit-progress-bar { background: var(--bg3); border-radius: 99px; }
progress::-webkit-progress-value { background: linear-gradient(90deg, var(--acc), var(--acc2)); border-radius: 99px; transition: width .7s var(--ease); }
progress::-moz-progress-bar { background: linear-gradient(90deg, var(--acc), var(--acc2)); border-radius: 99px; }
progress.p-ok::-webkit-progress-value { background: var(--ok); } progress.p-ok::-moz-progress-bar { background: var(--ok); }
progress.p-hum::-webkit-progress-value { background: var(--warn); } progress.p-hum::-moz-progress-bar { background: var(--warn); }
progress.p-esc::-webkit-progress-value { background: var(--bad); } progress.p-esc::-moz-progress-bar { background: var(--bad); }
progress.p-mut::-webkit-progress-value { background: var(--mut); } progress.p-mut::-moz-progress-bar { background: var(--mut); }
/* ---- toast ---- */
#notice { position: fixed; right: 1.25rem; bottom: calc(var(--dock) + 1rem); z-index: 70; max-width: min(30rem, 90vw); padding: .7rem .95rem; border-radius: 12px; background: var(--bg2); border: 1px solid var(--bd2); border-left: 4px solid var(--ok); box-shadow: var(--lift); font-size: .84rem; overflow-wrap: anywhere; opacity: 0; transform: translateY(14px) scale(.98); pointer-events: none; transition: opacity .3s var(--ease), transform .3s var(--ease), bottom .35s var(--ease); }
#notice.show { opacity: 1; transform: none; } #notice.bad { border-left-color: var(--bad); color: var(--fg); }
/* ---- live log dock ---- */
#dock { position: fixed; left: .75rem; right: .75rem; bottom: .5rem; height: calc(var(--dock) - .5rem); display: flex; flex-direction: column; z-index: 30; border-radius: 14px; overflow: hidden; background: var(--term); color: var(--termfg); border: 1px solid rgba(255, 255, 255, .08); box-shadow: 0 -8px 40px rgba(0, 0, 0, .28); transition: height .38s var(--ease); }
.dock-bar { display: flex; flex-wrap: wrap; gap: .45rem; align-items: center; padding: .4rem .7rem; border-bottom: 1px solid rgba(255, 255, 255, .08); background: rgba(255, 255, 255, .03); }
.dock-bar h2 { margin: 0 .3rem 0 0; font-size: .8rem; letter-spacing: .06em; text-transform: uppercase; display: flex; align-items: center; gap: .45rem; color: #fff; }
.dock-bar h2::before { content: ""; width: 8px; height: 8px; border-radius: 50%; background: #34d399; animation: pulse 1.8s infinite; }
.dock-bar label { color: #9aa3b5; } .dock-tools { display: contents; } .dock-bar .mut { color: #9aa3b5; }
.dock-bar button, .dock-bar input, .dock-bar select { background: rgba(255, 255, 255, .06); color: var(--termfg); border-color: rgba(255, 255, 255, .14); padding: .28rem .55rem; font-size: .75rem; }
.dock-bar button[aria-pressed="true"] { background: #e8eaf1; color: #0d1017; }
body.d0 .dock-tools, body.d0 #logbody { display: none; } body.d0 .dock-bar { border-bottom: 0; }
#logbody { flex: 1; overflow: auto; font: 12px/1.55 var(--mono); padding: .25rem 0; }
#logbody:empty::before { content: "no log entries match"; color: #7d8699; padding: .4rem .8rem; display: block; }
.ll { display: flex; gap: .8em; padding: .04rem .8rem; cursor: default; animation: fadein .3s var(--ease); } .ll[role="button"] { cursor: pointer; } .ll:hover { background: rgba(255, 255, 255, .05); }
.ll .t { flex: none; color: #6b7487; } .ll .lv { flex: none; width: 5.5ch; font-weight: 700; text-align: center; border-radius: 4px; font-size: 10.5px; } .ll .src { flex: none; width: 8ch; color: #8b93a8; }
.ll .wo { flex: none; width: 13ch; overflow: hidden; text-overflow: ellipsis; color: #b9a8ff; } .ll .wo.lk { cursor: pointer; text-decoration: underline; } .ll .m { flex: 1; min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.lv-debug { color: #7d8699; } .lv-info .lv { color: #60a5fa; } .lv-warn .lv { color: #1a1300; background: #fbbf24; } .lv-warn .m { color: #fde68a; }
.lv-error { background: rgba(248, 113, 113, .12); } .lv-error .lv { background: #f87171; color: #1b0505; } .lv-error .m { color: #fecaca; }
.ld { display: none; margin: .1rem .8rem .3rem 2rem; max-height: 16rem; background: rgba(255, 255, 255, .04); border-color: rgba(255, 255, 255, .1); color: var(--termfg); } .le.open .ld { display: block; } .le.open > .ll { box-shadow: inset 3px 0 0 #8b73ff; }
/* ---- motion ---- */
@keyframes rise { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: none; } }
@keyframes fadein { from { opacity: 0; } to { opacity: 1; } }
@keyframes pop { from { opacity: 0; transform: scale(.96); } to { opacity: 1; transform: none; } }
@keyframes pulse { 0% { box-shadow: 0 0 0 0 color-mix(in srgb, currentColor 60%, transparent); } 70% { box-shadow: 0 0 0 7px transparent; } 100% { box-shadow: 0 0 0 0 transparent; } }
@keyframes ring { 0% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--c, var(--bad)) 55%, transparent); } 70% { box-shadow: 0 0 0 9px transparent; } 100% { box-shadow: 0 0 0 0 transparent; } }
@keyframes glow { 0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--info) 0%, transparent); } 50% { box-shadow: 0 0 0 4px color-mix(in srgb, var(--info) 22%, transparent); } }
@keyframes sweep { from { transform: translateX(-100%); } to { transform: translateX(100%); } }
@keyframes shimmer { from { background-position: 200% 0; } to { background-position: -200% 0; } }
@keyframes bump { 0% { transform: none; } 40% { transform: translateY(-3px); color: var(--c); } 100% { transform: none; } }
@keyframes float { 0%, 100% { transform: translateY(0); } 50% { transform: translateY(-2px); } }
@keyframes shake { 0%, 100% { transform: none; } 25% { transform: translateX(-4px); } 75% { transform: translateX(4px); } }
@media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation-duration: .01ms !important; animation-iteration-count: 1 !important; transition-duration: .01ms !important; scroll-behavior: auto !important; } }
</style>
<script nonce="%%NONCE%%">(function () { try { var t = localStorage.getItem('sf.theme'); if (t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches) document.documentElement.classList.add('dark'); } catch (e) { /* storage blocked */ } })();</script>
</head>
<body class="d1">
<aside id="sidebar" aria-label="Main navigation">
  <div class="sb-top">
    <div class="logo" aria-hidden="true">SF</div><span class="nm">Software Factory</span>
    <button type="button" class="sb-tog" id="sb-tog" aria-label="Minimize sidebar" aria-expanded="true" title="Minimize sidebar">&#9776;</button>
  </div>
  <nav>
    <button type="button" class="nv" data-nav="overview" title="Overview"><span class="ic">&#9673;</span><span class="tx">Overview</span><span class="bd" id="nb-needs"></span></button>
    <button type="button" class="nv" data-nav="orders" title="Work orders"><span class="ic">&#9776;</span><span class="tx">Work orders</span></button>
    <button type="button" class="nv" data-nav="runner" title="Runner"><span class="ic">&#9654;</span><span class="tx">Runner</span></button>
    <button type="button" class="nv" data-nav="log" title="Live log"><span class="ic">&#9636;</span><span class="tx">Live log</span></button>
    <button type="button" class="nv" data-nav="new" title="New intent"><span class="ic">&#43;</span><span class="tx">New intent</span></button>
    <button type="button" class="nv" data-nav="repos" title="Repos"><span class="ic">&#9707;</span><span class="tx">Repos</span></button>
    <button type="button" class="nv" data-nav="config" title="Config"><span class="ic">&#9881;</span><span class="tx">Config</span></button>
  </nav>
</aside>
<header class="top">
  <div class="hrow">
    <div class="logo" aria-hidden="true">SF</div>
    <div class="brand"><h1>Software Factory</h1><small>intent &rarr; triage &rarr; spec &rarr; plan &rarr; build &rarr; review &rarr; deliver</small></div>
    <span id="mode" class="chip">connecting</span>
    <span id="conn" class="chip" role="status" aria-live="polite">log: connecting</span>
    <span class="sp"></span>
    <span id="upd" class="mut mono" role="status" aria-live="polite"></span>
    <span class="seg" id="theme" role="group" aria-label="Theme"><button type="button" data-theme="light" aria-pressed="false" title="Light theme">&#9728; Light</button><button type="button" data-theme="dark" aria-pressed="false" title="Dark theme">&#9790; Dark</button></span>
  </div>
  <div class="hrow" id="runbar" data-page="runner">
    <div class="hrow toolbar">
      <strong>Runner</strong>
      <span id="runstat" class="chip mono">n/a</span>
      <span id="runctl" class="row ctl" hidden>
        <button type="button" id="b-pause">Pause</button>
        <button type="button" id="b-ready" class="pri">&#9654; Run all ready</button>
        <button type="button" id="b-stopall">&#9632; Stop all</button>
        <span class="stepper" role="group" aria-label="Runner concurrency"><span class="mut">concurrency</span>
          <button type="button" id="c-dec" aria-label="Decrease concurrency">&minus;</button><output id="conc" aria-live="polite">1</output><button type="button" id="c-inc" aria-label="Increase concurrency">+</button></span>
      </span>
      <span id="romsg" class="mut" hidden>read-only: start with --actions to enable controls</span>
    </div>
  </div>
</header>
<section class="kpis" data-page="overview" aria-label="Key figures">
  <div class="kpi"><div class="l">Work orders</div><div class="v" id="k-total">0</div></div>
  <div class="kpi c-warn"><div class="l">Needs you</div><div class="v" id="k-needs">0</div></div>
  <div class="kpi c-info"><div class="l">Running</div><div class="v" id="k-run">0</div></div>
  <div class="kpi c-bad"><div class="l">Escalated</div><div class="v" id="k-esc">0</div></div>
  <div class="kpi c-ok"><div class="l">Done</div><div class="v" id="k-done">0</div></div>
  <div class="kpi c-mod"><div class="l">Tokens in / out</div><div class="v" id="k-tok">0</div></div>
  <div class="kpi c-acc"><div class="l">Spend</div><div class="v" id="k-usd">$0</div></div>
</section>
<main id="grid">
  <section class="card s12" data-page="overview" data-card="needs" id="c-needs" aria-labelledby="h-needs">
    <header class="ch"><h2 id="h-needs">Needs you</h2><span id="needcount" class="cnt"></span><span class="sp"></span></header>
    <div class="cw"><div class="cb short"><ul id="needs" class="needs"></ul></div></div>
  </section>
  <section class="card s12" data-page="orders" data-card="list" id="c-list" aria-labelledby="h-list">
    <header class="ch"><h2 id="h-list">Work orders</h2><span id="listcount" class="cnt"></span><span class="sp"></span>
      <span class="seg" role="group" aria-label="View"><button type="button" data-view="board" aria-pressed="true">Board</button><button type="button" data-view="tree" aria-pressed="false">Modules</button><button type="button" data-view="table" aria-pressed="false">Table</button></span>
    </header>
    <div class="cw"><div class="cb tall">
      <div class="filters">
        <label for="f-group">Show</label>
        <select id="f-group"><option value="all">all</option><option value="human">needs human</option><option value="running">running</option><option value="escalated">escalated</option><option value="done">done / cancelled</option></select>
        <input id="f-q" class="grow" type="search" placeholder="Filter by id, title, repo, state (press /)" autocomplete="off" aria-label="Filter work orders">
      </div>
      <div id="board" class="board" aria-label="Work orders by pipeline stage"></div>
      <div id="tree" class="tree" hidden aria-label="Modules and their tasks"></div>
      <div id="tablev" hidden><div class="tw"><table aria-labelledby="h-list">
        <thead><tr><th scope="col"><span class="mk" title="marker legend: run, idle, needs you, escalated, done, cancelled">#</span></th><th scope="col">Id</th><th scope="col">Title</th><th scope="col">Kind</th><th scope="col">Stage</th><th scope="col">State</th><th scope="col">Repo</th><th scope="col" class="num">Cost</th><th scope="col" id="th-upd" aria-sort="descending"><button type="button" class="link" id="b-sort">Updated &darr;</button></th></tr></thead>
        <tbody id="rows"></tbody>
      </table></div></div>
      <div class="legend" aria-label="Legend"><span><i class="f-done"></i>done</span><span><i class="f-run"></i>in progress</span><span><i class="f-hum"></i>needs you</span><span><i class="f-esc"></i>escalated</span><span><i class="f-blk"></i>blocked by a dependency</span><span><i></i>not reached</span></div>
    </div></div>
  </section>
  <section class="card s12" data-page="detail" data-card="detail" id="detail" aria-labelledby="h-detail">
    <header class="ch"><button type="button" id="b-back" title="Back to work orders">&larr; Work orders</button><h2 id="h-detail">Detail</h2><span class="sp"></span></header>
    <div class="cw"><div class="cb tall">
      <div id="nodetail" class="empty-st"><span class="ic">&#9673;</span><span id="nodetail-msg">Select a work order from the board, the module tree or the needs strip.</span></div>
      <div id="dbody" hidden>
        <div id="dhead"></div>
        <div id="controls" class="ctl" hidden>
          <div class="row"><label for="note">Feedback / note</label><input id="note" type="text" maxlength="2000" autocomplete="off" placeholder="required for reject"></div>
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
        <details class="sec mg" id="sec-mg" open hidden><summary>Merge guide <span class="sp"></span><button type="button" id="mg-re" class="link" title="Check your repository again">Check again</button></summary><div class="secb" id="mg"></div></details>
        <div id="family"></div>
        <div id="info"></div>
        <div id="dyn"></div>
        <details class="sec" id="sec-tr"><summary>Transcripts</summary><div class="secb"><div id="transcripts" class="mut"></div>
          <div id="tview" hidden><div class="mut" id="tname"></div><pre id="tpre" tabindex="0"></pre></div></div></details>
        <details class="sec" id="sec-rc"><summary>Receipt</summary><div class="secb"><pre id="receipt" tabindex="0"></pre></div></details>
      </div>
    </div></div>
  </section>
  <section class="card s12" data-page="runner" data-card="runner" aria-labelledby="h-runner">
    <header class="ch"><h2 id="h-runner">Runner</h2><span class="sp"></span></header>
    <div class="cw"><div class="cb"><div id="runner" class="mut"><div class="skel"></div><div class="skel w2"></div></div></div></div>
  </section>
  <section class="card s4" data-page="overview" data-card="funnel" aria-labelledby="h-funnel">
    <header class="ch"><h2 id="h-funnel">Pipeline</h2><span class="sp"></span></header>
    <div class="cw"><div class="cb"><div id="states"><div class="skel"></div><div class="skel w2"></div><div class="skel w3"></div></div></div></div>
  </section>
  <section class="card s4" data-page="overview" data-card="models" aria-labelledby="h-models">
    <header class="ch"><h2 id="h-models">Model usage</h2><span class="sp"></span></header>
    <div class="cw"><div class="cb"><div id="models"><div class="skel"></div><div class="skel w2"></div></div></div></div>
  </section>
  <section class="card s12" data-page="repos" data-card="repos" id="repos" aria-labelledby="h-repos">
    <header class="ch"><h2 id="h-repos">Repos</h2><span id="repocount" class="cnt"></span><span class="sp"></span></header>
    <div class="cw"><div class="cb">
      <div id="replist" class="mut"><div class="skel"></div><div class="skel w2"></div></div>
      <form id="obform" class="ctl" autocomplete="off" hidden>
        <h3>Onboard a repo</h3>
        <div class="row"><label for="ob-path">Path</label><input id="ob-path" class="mono grow" type="text" maxlength="1000" placeholder="absolute path of a local git repo, e.g. C:/work/my-app" required></div>
        <div class="row"><label for="ob-id">Repo id</label><input id="ob-id" type="text" maxlength="128" placeholder="optional"><label for="ob-ref">Ref</label><input id="ob-ref" type="text" maxlength="200" placeholder="optional, default: default branch tip"></div>
        <div class="row"><label><input id="ob-link" type="checkbox" checked> link node_modules from the checkout (the factory never installs packages; without this build, typecheck and tests cannot run in a worktree)</label></div>
        <div class="row"><label for="ob-paths">Also link</label><input id="ob-paths" class="mono grow" type="text" maxlength="600" placeholder="optional, comma separated folders without tracked files, e.g. src/main/db/generated"></div>
        <details id="ob-adv" class="sub"><summary>Override commands</summary>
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
    </div></div>
  </section>
  <section class="card s12" data-page="new" data-card="newwo" id="newwo" aria-labelledby="h-newwo">
    <header class="ch"><h2 id="h-newwo">New intent</h2><span class="sp"></span></header>
    <div class="cw"><div class="cb">
      <form id="nwform" autocomplete="off">
        <p id="nw-ro" class="bad" hidden>Read-only: restart the dashboard with --actions to submit intents here, or run the intent CLI.</p>
        <div class="row"><label for="nw-repo">Repo</label><select id="nw-repo"></select><span id="nw-help" class="mut"></span></div>
        <div class="row"><label for="nw-title">Title</label><input id="nw-title" class="grow" type="text" maxlength="200" required><label for="nw-ref">Ref</label><input id="nw-ref" type="text" maxlength="200" placeholder="optional branch/ref"></div>
        <div class="row"><label for="nw-rel">Relates to</label><input id="nw-rel" class="grow" type="text" maxlength="120" placeholder="auto (factory decides) | new | amend:wo_... | continue:wo_..."></div>
        <label for="nw-intent">Intent</label>
        <textarea id="nw-intent" rows="6" maxlength="20000" required placeholder="Describe the bug, feature or module. Big intents are split into tasks after triage."></textarea>
        <div class="row"><label><input id="nw-run" type="checkbox"> run immediately</label><span class="sp"></span><span id="nw-count" class="mut mono"></span><button type="submit" id="nw-go">Create</button></div>
        <div id="nw-msg" role="status" aria-live="polite" class="bad"></div>
      </form>
    </div></div>
  </section>
  <section class="card s12" data-page="config" data-card="config" id="p-config" aria-labelledby="h-config">
    <header class="ch"><h2 id="h-config">Models and roles</h2><span class="sp"></span></header>
    <div class="cw"><div class="cb"><div id="roles" class="mut"><div class="skel"></div><div class="skel w2"></div></div></div></div>
  </section>
</main>
<div id="scrim" aria-hidden="true"></div>
<div id="notice" role="status" aria-live="polite"></div>
<section id="dock" data-page="log" aria-label="Live activity log">
  <div class="dock-bar">
    <h2>Live log</h2>
    <span class="seg" role="group" aria-label="Log size">
      <button type="button" data-dock="0" aria-pressed="false" title="Collapse">&#9663; Min</button><button type="button" data-dock="1" aria-pressed="true" title="Normal">Normal</button><button type="button" data-dock="2" aria-pressed="false" title="Maximize">&#9653; Max</button>
    </span>
    <span class="dock-tools">
      <label for="l-level">Level</label><select id="l-level"><option value="debug">debug+</option><option value="info">info+</option><option value="warn">warn+</option><option value="error">error</option></select>
      <label for="l-src">Source</label><select id="l-src"><option value="">all</option></select>
      <input id="l-q" type="search" size="14" autocomplete="off" placeholder="search" aria-label="Search log text">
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
  const compact = (n) => (n >= 1e6 ? (n / 1e6).toFixed(1) + 'M' : n >= 1e4 ? Math.round(n / 1e3) + 'k' : num(Math.round(n)));
  const when = (s) => (s ? String(s).slice(0, 19).replace('T', ' ') : '');
  const safe = (s) => String(s).replace(/[^a-z_]/g, '');
  const store = { get(k, d) { try { const v = localStorage.getItem('sf.' + k); return v === null ? d : JSON.parse(v); } catch (e) { return d; } }, set(k, v) { try { localStorage.setItem('sf.' + k, JSON.stringify(v)); } catch (e) { /* ignore */ } } };
  const ID_RE = /^wo_[a-z0-9]+$/;
  const STATES = ['created', 'triage', 'awaiting_decomposition_approval', 'split', 'spec_drafting', 'awaiting_spec_approval', 'test_authoring', 'exploring', 'planning', 'implementing', 'integrating', 'reviewing', 'delivering', 'awaiting_merge', 'done', 'escalated', 'cancelled', 'absorbed'];
  const HUMAN = ['awaiting_decomposition_approval', 'awaiting_spec_approval', 'awaiting_merge'];
  const tone = (s) => (s === 'escalated' ? 'esc' : s === 'cancelled' || s === 'split' || s === 'absorbed' ? 'mut' : s === 'done' ? 'ok' : HUMAN.includes(s) ? 'hum' : 'run');
  const badge = (s) => h('span', { class: 'badge b-' + tone(s), title: s }, String(s).replace(/_/g, ' '));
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

  /* ---- pipeline stages: where a work order is, for the trackers, the board and the funnel ---- */
  const STAGES = [
    { k: 'intake', l: 'Intake', s: ['created'] }, { k: 'triage', l: 'Triage', s: ['triage'] },
    { k: 'spec', l: 'Spec', s: ['spec_drafting', 'awaiting_spec_approval'] }, { k: 'tests', l: 'Tests', s: ['test_authoring'] },
    { k: 'explore', l: 'Explore', s: ['exploring'] }, { k: 'plan', l: 'Plan', s: ['planning'] }, { k: 'impl', l: 'Implement', s: ['implementing'] }, { k: 'integ', l: 'Integrate', s: ['integrating'] },
    { k: 'review', l: 'Review', s: ['reviewing'] }, { k: 'deliver', l: 'Deliver', s: ['delivering', 'awaiting_merge'] }, { k: 'done', l: 'Merged', s: ['done'] },
  ];
  const MOD_STAGES = [STAGES[0], STAGES[1], { k: 'decomp', l: 'Decompose', s: ['awaiting_decomposition_approval'] }, { k: 'split', l: 'Tasks', s: ['split'] }];
  const isMod = (w) => w.kind === 'module' || w.state === 'split' || w.state === 'awaiting_decomposition_approval' || w.resumeState === 'awaiting_decomposition_approval';
  function track(w) {
    const list = isMod(w) ? MOD_STAGES : STAGES;
    const eff = w.state === 'escalated' || w.state === 'cancelled' ? w.resumeState : w.state;
    let idx = eff ? list.findIndex((x) => x.s.includes(eff)) : -1;
    let t = 'run';
    if (w.state === 'escalated') t = 'esc'; else if (w.state === 'cancelled') t = 'can';
    else if (w.state === 'done' || w.state === 'split') { t = 'ok'; idx = list.length; }
    else if (HUMAN.includes(w.state)) t = 'hum';
    else if ((w.blockedBy || []).length) t = 'wait';
    else if (!w.lease) t = 'idle';
    if (idx < 0) idx = 0;
    const cur = list[Math.min(idx, list.length - 1)];
    const word = { run: 'running', esc: 'escalated', can: 'cancelled', ok: 'complete', hum: 'needs you', wait: 'blocked', idle: 'ready' }[t];
    return { list, idx, t, label: t === 'ok' ? list[list.length - 1].l : cur.l, word };
  }
  function stepper(w) {
    const tr = track(w);
    return h('div', { class: 'stp', role: 'img', 'aria-label': 'Stage ' + tr.label + ' (' + tr.word + ')', title: tr.list.map((x, i) => (i < tr.idx ? '✓ ' : i === tr.idx ? '▶ ' : '· ') + x.l).join('  ') },
      ...tr.list.map((x, i) => h('i', { class: i < tr.idx ? 'd' : i === tr.idx ? 'c ' + tr.t : '' })));
  }
  function pipeline(w) {
    const tr = track(w);
    const glyph = { run: '▶', esc: '!', can: '×', hum: '?', wait: '⏸', idle: '○' }[tr.t];
    return h('div', { class: 'pipe', role: 'list', 'aria-label': 'Pipeline progress' }, ...tr.list.map((x, i) => h('div', { class: 'st ' + (i < tr.idx ? 'd' : i === tr.idx ? 'c ' + tr.t : ''), role: 'listitem', 'aria-current': i === tr.idx ? 'step' : null },
      h('span', { class: 'n' }, i < tr.idx ? '✓' : i === tr.idx ? glyph : String(i + 1)), h('span', null, x.l), i === tr.idx ? h('span', { class: 'mut' }, tr.word) : null)));
  }
  const KIND_CLS = { module: 'k-module', feature: 'k-feature', bug: 'k-bug' };
  const kindChip = (w) => h('span', { class: 'kc ' + (KIND_CLS[w.kind] || 'k-unknown'), title: 'kind: ' + w.kind }, w.kind === 'unknown' ? (w.parentId ? 'task' : '?') : w.kind);
  function needChip(w) {
    if (w.needs === 'human') return h('span', { class: 'chip t c-warn' }, '■ needs you');
    if (w.needs === 'escalated') return h('span', { class: 'chip t c-bad' }, '▲ escalated');
    if (w.needs === 'running' && w.lease) return h('span', { class: 'chip t c-info' }, h('span', { class: 'dot pulse' }), 'running');
    if ((w.blockedBy || []).length) return h('span', { class: 'chip t c-mut', title: 'waits on ' + w.blockedBy.join(', ') }, '⏸ blocked');
    if (w.needs === 'done') return h('span', { class: 'chip t c-ok' }, '✓ ' + (w.state === 'split' ? 'split' : 'done'));
    if (w.needs === 'cancelled') return h('span', { class: 'chip t c-mut' }, '× cancelled');
    return h('span', { class: 'chip' }, '○ ready');
  }
  function bucket(k) {
    if (k.state === 'done' || k.state === 'split') return 'done';
    if (k.state === 'cancelled') return 'can';
    if (k.state === 'escalated') return 'esc';
    if (HUMAN.includes(k.state)) return 'hum';
    if ((k.blockedBy || []).length) return 'blk';
    return k.lease ? 'run' : 'idle';
  }
  function famBar(kids) {
    return h('div', { class: 'fam-bar', role: 'img', 'aria-label': famText(kids) }, ...kids.map((k) => h('i', { class: 'f-' + bucket(k), title: (k.depIndex !== null && k.depIndex !== undefined ? '#' + (k.depIndex + 1) + ' ' : '') + k.id + ': ' + k.title + ' (' + k.state + ')' })));
  }
  function famText(kids) {
    const c = { done: 0, run: 0, hum: 0, esc: 0, blk: 0, can: 0, idle: 0 };
    for (const k of kids) c[bucket(k)]++;
    const parts = [c.done + '/' + kids.length + ' tasks done'];
    if (c.run) parts.push(c.run + ' running'); if (c.hum) parts.push(c.hum + ' need you'); if (c.esc) parts.push(c.esc + ' escalated');
    if (c.blk) parts.push(c.blk + ' blocked'); if (c.idle) parts.push(c.idle + ' ready'); if (c.can) parts.push(c.can + ' cancelled');
    return parts.join(' · ');
  }

  async function api(path, init) {
    const r = await fetch(path, init);
    let b = null;
    try { b = await r.json(); } catch (e) { b = null; }
    if (!r.ok) { const err = new Error((b && b.error) || 'HTTP ' + r.status); err.status = r.status; throw err; }
    return b;
  }
  const post = (path, body) => api(path, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Factory-Action': '1' }, body: JSON.stringify(body || {}) });

  const S = { actions: false, selected: null, list: [], byId: new Map(), kids: new Map(), runner: null, sort: 'desc', group: 'all', q: '', view: store.get('view', 'board'), fold: new Set(), shut: new Set(store.get('shut', ['timeline'])),
    busy: false, rbusy: false, sigSummary: '', sigList: '', sigDetail: '', lastState: null, extrasFor: null, seq: 0 };
  let noticeTimer = null;
  const notice = (msg, bad) => {
    const n = $('notice'); n.textContent = (bad ? 'Error: ' : '') + msg; n.className = 'show' + (bad ? ' bad' : '');
    clearTimeout(noticeTimer); noticeTimer = setTimeout(() => n.classList.remove('show'), bad ? 10000 : 5000);
  };

  /* ---- cards: minimize / maximize / resize, each on its own ---- */
  const minSaved = store.get('min', {});
  let maxCard = null;
  function setMin(card, shut, quiet) {
    if (shut && card === maxCard) setMax(null);
    card.classList.toggle('min', shut);
    const b = card.querySelector('.ib.chev'); if (b) { b.setAttribute('aria-expanded', String(!shut)); b.title = shut ? 'Expand' : 'Minimize'; }
    if (!quiet) { minSaved[card.dataset.card] = shut; store.set('min', minSaved); }
  }
  function setMax(card) {
    if (maxCard) { maxCard.classList.remove('max'); const b = maxCard.querySelector('.ib.mx'); b.textContent = '⤢'; b.title = 'Maximize'; }
    maxCard = card;
    if (card) { setMin(card, false); card.classList.add('max'); const b = card.querySelector('.ib.mx'); b.textContent = '✕'; b.title = 'Restore (Esc)'; b.focus(); }
    document.body.classList.toggle('has-max', !!card);
  }
  for (const card of document.querySelectorAll('.card[data-card]')) {
    const head = card.querySelector('.ch'), name = head.querySelector('h2').textContent;
    const bMin = h('button', { type: 'button', class: 'ib chev', title: 'Minimize', 'aria-label': 'Minimize or expand ' + name, 'aria-expanded': 'true' }, '▾');
    const bMax = h('button', { type: 'button', class: 'ib mx', title: 'Maximize', 'aria-label': 'Maximize or restore ' + name }, '⤢');
    head.append(bMin, bMax);
    bMin.addEventListener('click', () => setMin(card, !card.classList.contains('min')));
    bMax.addEventListener('click', () => setMax(maxCard === card ? null : card));
    head.addEventListener('dblclick', (ev) => { if (!ev.target.closest('button, input, select, label')) setMax(maxCard === card ? null : card); });
    const saved = minSaved[card.dataset.card];
    if (saved === true || (saved === undefined && card.dataset.minDefault === '1')) setMin(card, true, true);
  }
  $('scrim').addEventListener('click', () => setMax(null));

  /* ---- tables ---- */
  function table(headers, rows, numCols) {
    const tr = h('tr');
    headers.forEach((x, i) => tr.append(h('th', { class: numCols && numCols.includes(i) ? 'num' : '', scope: 'col' }, x)));
    const tb = h('tbody');
    for (const r of rows) tb.append(h('tr', null, ...r.map((c, i) => h('td', { class: numCols && numCols.includes(i) ? 'num' : '' }, c))));
    return h('div', { class: 'tw' }, h('table', null, h('thead', null, tr), tb));
  }
  const link = (id) => h('button', { type: 'button', class: 'link', on: { click: (ev) => { ev.stopPropagation(); go(id); } } }, id);
  const emptySt = (icon, text) => h('div', { class: 'empty-st' }, h('span', { class: 'ic' }, icon), text);

  /* ---- KPIs (animated count-up) ---- */
  const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  function tween(el, to, fmt) {
    const from = Number(el.dataset.v || 0); el.dataset.v = String(to);
    if (from === to) { el.textContent = fmt(to); return; }
    const box = el.parentElement; box.classList.remove('bump'); void box.offsetWidth; box.classList.add('bump');
    if (still()) { el.textContent = fmt(to); return; }
    const t0 = performance.now(), dur = 750;
    const step = (t) => { const p = Math.min(1, (t - t0) / dur), e = 1 - Math.pow(1 - p, 3); el.textContent = fmt(from + (to - from) * e); if (p < 1 && el.dataset.v === String(to)) requestAnimationFrame(step); };
    requestAnimationFrame(step);
  }
  function renderKpis(s) {
    const human = (s.awaitingHuman || []).filter((x) => x.needs !== 'escalated').length;
    const int = (n) => num(Math.round(n));
    tween($('k-total'), s.total, int); tween($('k-needs'), human, int); tween($('k-run'), s.runner ? s.runner.running.length : 0, int);
    tween($('k-esc'), s.byState.escalated || 0, int); tween($('k-done'), s.byState.done || 0, int);
    $('k-tok').textContent = compact(s.usage.tokensIn) + ' / ' + compact(s.usage.tokensOut);
    tween($('k-usd'), s.usage.usd, (n) => '$' + n.toFixed(s.usage.usd >= 1 ? 2 : 4));
  }

  /* ---- summary, runner, needs strip ---- */
  function applyMode() {
    for (const el of document.querySelectorAll('.ctl')) el.hidden = !S.actions;
    if (S.rActions !== S.actions) { S.rActions = S.actions; renderRepos(); }
    $('romsg').hidden = S.actions;
    $('nw-ro').hidden = S.actions; $('nw-go').disabled = !S.actions;
    const m = $('mode'); clear(m).append(h('span', { class: 'dot' }), S.actions ? 'controls enabled' : 'read-only'); m.className = 'chip t ' + (S.actions ? 'c-acc' : 'c-mut');
  }
  function renderNeeds(items) {
    const ul = clear($('needs'));
    $('needcount').textContent = items.length ? String(items.length) : '';
    $('nb-needs').textContent = items.length ? String(items.length) : '';
    if (!items.length) { ul.append(h('li', { class: 'need clear' }, h('span', { class: 'chip t c-ok' }, '✓ all clear'), 'Nothing is waiting for a human.')); return; }
    for (const x of items) {
      const w = S.byId.get(x.id) || x;
      const acts = h('div', { class: 'na' }, h('span', { class: 'mut', title: String(x.since) }, 'waiting ' + age(x.since)), h('span', { class: 'sp' }));
      if (S.actions && (x.state === 'awaiting_spec_approval' || x.state === 'awaiting_decomposition_approval')) acts.append(h('button', { type: 'button', class: 'pri', on: { click: () => quick(x.id, 'approve', { run: true }) } }, x.state === 'awaiting_decomposition_approval' ? 'Approve split' : 'Approve spec'));
      if (S.actions && x.state === 'awaiting_merge') acts.append(h('button', { type: 'button', class: 'pri', on: { click: () => quick(x.id, 'merged', {}) } }, 'Mark merged'));
      acts.append(h('button', { type: 'button', on: { click: () => go(x.id) } }, 'Open'));
      ul.append(h('li', { class: 'need n-' + (x.needs === 'escalated' ? 'esc' : 'hum') },
        h('div', { class: 'nt' }, marker(x.needs || 'human'), w.kind ? kindChip(w) : null, link(x.id), badge(x.state)),
        h('div', { class: 'ttl' }, x.title), w.kind ? stepper(w) : null, acts));
    }
  }
  function renderRunner(r) {
    S.runner = r || null;
    const st = $('runstat');
    if (!r) { st.textContent = 'unavailable'; st.className = 'chip mono'; clear($('runner')).append('Runner status unavailable.'); return; }
    clear(st).append(h('span', { class: 'dot' + (r.running.length && !r.paused ? ' pulse' : '') }), (r.paused ? 'PAUSED · ' : '') + 'running ' + r.running.length + '/' + r.concurrency + ' · queued ' + r.queued.length);
    st.className = 'chip t mono ' + (r.paused ? 'c-warn' : r.running.length ? 'c-info' : 'c-mut');
    $('b-pause').textContent = r.paused ? '▶ Resume' : '❚❚ Pause';
    $('conc').textContent = String(r.concurrency);
    $('c-dec').disabled = r.concurrency <= 1; $('c-inc').disabled = r.concurrency >= 8;
    const box = clear($('runner'));
    box.append(h('div', { class: 'row' }, h('span', { class: 'chip t ' + (r.paused ? 'c-warn' : 'c-ok') }, r.paused ? 'paused: no new runs start' : 'active'), h('span', { class: 'chip' }, 'concurrency ' + r.concurrency)));
    box.append(h('h3', null, 'Running (' + r.running.length + ')'));
    box.append(r.running.length ? table(['Work order', 'State', 'Steps', 'Age'], r.running.map((x) => [link(x.woId), badge(x.state), String(x.steps), age(x.startedAt)]), [2]) : h('div', { class: 'mut' }, 'nothing running'));
    box.append(h('h3', null, 'Queued (' + r.queued.length + ')'));
    const q = h('div', { class: 'row' }); for (const id of r.queued) q.append(link(id)); if (!r.queued.length) q.append(h('span', { class: 'mut' }, 'queue empty'));
    box.append(q);
    box.append(h('h3', null, 'Recent'));
    box.append(r.recent.length ? table(['Work order', 'Stopped because', 'State', 'Age'], r.recent.slice().reverse().map((x) => [link(x.woId), h('span', { title: x.message || '' }, x.stoppedBecause), badge(x.state), age(x.finishedAt)])) : h('div', { class: 'mut' }, 'no runs yet'));
  }
  const FUNNEL = [['Intake', ['created', 'triage'], ''], ['Decompose', ['awaiting_decomposition_approval'], 'p-hum'], ['Split modules', ['split'], 'p-mut'], ['Spec', ['spec_drafting', 'awaiting_spec_approval'], ''], ['Tests', ['test_authoring'], ''], ['Explore', ['exploring'], ''], ['Plan', ['planning'], ''], ['Implement', ['implementing'], ''], ['Integrate', ['integrating'], ''], ['Review', ['reviewing'], ''], ['Deliver', ['delivering', 'awaiting_merge'], ''], ['Done', ['done'], 'p-ok'], ['Escalated', ['escalated'], 'p-esc'], ['Cancelled', ['cancelled'], 'p-mut'], ['Absorbed', ['absorbed'], 'p-mut']];
  function renderFunnel(s) {
    const box = clear($('states'));
    if (!s.total) { box.append(emptySt('◌', 'No work orders yet.')); return; }
    const g = h('div', { class: 'fun' });
    let max = 1; const counts = FUNNEL.map((f) => f[1].reduce((a, k) => a + (s.byState[k] || 0), 0)); for (const c of counts) max = Math.max(max, c);
    FUNNEL.forEach((f, i) => {
      const c = counts[i], z = c ? '' : ' z';
      g.append(h('span', { class: 'fl' + z, title: f[1].join(', ') }, f[0]), h('progress', { class: f[2] + z, max: String(max), value: String(c), 'aria-label': f[0] + ': ' + c }), h('span', { class: 'fv' + z }, String(c)));
    });
    box.append(g);
  }
  function renderModels(s) {
    const box = clear($('models'));
    if (!s.models.length) { box.append(emptySt('◌', 'No model calls yet.')); return; }
    const top = Math.max(...s.models.map((m) => m.calls), 1);
    box.append(table(['Model', 'Calls', 'Tokens in / out', 'USD'], s.models.map((m) => [h('div', null, h('div', { class: 'mono' }, m.model), h('progress', { max: String(top), value: String(m.calls), 'aria-label': 'share of calls' })), num(m.calls), compact(m.tokensIn) + ' / ' + compact(m.tokensOut), usd(m.usd)]), [1, 2, 3]));
  }
  function renderSummary(s) {
    S.actions = !!s.actions; applyMode();
    renderKpis(s);
    const sig = JSON.stringify(s); if (sig === S.sigSummary) return; S.sigSummary = sig;
    S.needs = s.awaitingHuman || [];
    renderNeeds(S.needs);
    renderRunner(s.runner);
    renderFunnel(s);
    renderModels(s);
  }

  let armedBtn = null, armTimer = null;
  function disarm() { if (armedBtn) { armedBtn.textContent = armedBtn.dataset.label; armedBtn.classList.remove('armed'); armedBtn = null; clearTimeout(armTimer); } }
  function twoStep(btn, fn) {
    if (armedBtn === btn) { disarm(); fn(); return; }
    disarm(); armedBtn = btn; btn.dataset.label = btn.textContent; btn.textContent = 'Confirm ' + btn.dataset.label.replace(/^[^A-Za-z]+/, '').toLowerCase() + '?'; btn.classList.add('armed');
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

  /* ---- work orders: board / module tree / table ---- */
  const GROUPS = { all: () => true, human: (w) => w.needs === 'human', running: (w) => w.needs === 'running', escalated: (w) => w.needs === 'escalated', done: (w) => w.needs === 'done' || w.needs === 'cancelled' };
  const COLS = [['triage', 'Intake & triage'], ['mod', 'Modules'], ['spec', 'Spec'], ['tests', 'Tests'], ['plan', 'Plan'], ['build', 'Build'], ['review', 'Review'], ['deliver', 'Deliver'], ['done', 'Done'], ['stuck', 'Escalated / cancelled']];
  const COL_OF = { created: 'triage', triage: 'triage', awaiting_decomposition_approval: 'mod', split: 'mod', spec_drafting: 'spec', awaiting_spec_approval: 'spec', test_authoring: 'tests', exploring: 'plan', planning: 'plan', implementing: 'build', integrating: 'build', reviewing: 'review', delivering: 'deliver', awaiting_merge: 'deliver', done: 'done', escalated: 'stuck', cancelled: 'stuck' };
  function indexList(list) {
    S.byId = new Map(list.map((w) => [w.id, w]));
    S.kids = new Map();
    for (const w of list) if (w.parentId) { if (!S.kids.has(w.parentId)) S.kids.set(w.parentId, []); S.kids.get(w.parentId).push(w); }
    const ix = (w) => (w.depIndex === null || w.depIndex === undefined ? 1e9 : w.depIndex);
    for (const k of S.kids.values()) k.sort((a, b) => ix(a) - ix(b) || String(a.id).localeCompare(String(b.id)));
  }
  const depLabel = (id) => { const d = S.byId.get(id); return d && d.depIndex !== null && d.depIndex !== undefined ? '#' + (d.depIndex + 1) : id; };
  function wcard(w) {
    const kids = S.kids.get(w.id) || [], par = w.parentId ? S.byId.get(w.parentId) : null, tr = track(w);
    const cls = 'wc' + (w.id === S.selected ? ' sel' : '') + (w.needs === 'running' && w.lease ? ' run' : '') + (w.parentId ? ' kid' : '') + (isMod(w) ? ' is-mod' : '');
    const c = h('div', { class: cls, tabindex: '0', role: 'button', 'data-wc': w.id, 'aria-label': w.id + ' ' + w.title + ', stage ' + tr.label + ', ' + tr.word,
      on: { click: () => go(w.id), keydown: (ev) => { if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); go(w.id); } } } },
      h('div', { class: 'top' }, kindChip(w), w.size ? h('span', { class: 'kc k-unknown' }, w.size) : null, w.depIndex !== null && w.depIndex !== undefined ? h('span', { class: 'idx' }, '#' + (w.depIndex + 1)) : null, h('span', { class: 'id' }, w.id), h('span', { class: 'sp' }), needChip(w)),
      h('div', { class: 'tt' }, w.title),
      par ? h('div', { class: 'par' }, '↳ task of ' + par.title) : w.parentId ? h('div', { class: 'par' }, '↳ task of ' + w.parentId) : null,
      stepper(w),
      h('div', { class: 'meta' }, h('span', null, h('b', null, tr.label), ' · ' + tr.word), (w.blockedBy || []).length ? h('span', { title: w.blockedBy.join(', ') }, '⏸ waits on ' + w.blockedBy.map(depLabel).join(', ')) : null,
        kids.length ? h('span', null, '▣ ' + kids.length + ' tasks') : null, h('span', { class: 'sp' }), w.usage && w.usage.usd > 0 ? h('span', { class: 'mono' }, usd(w.usage.usd)) : null, h('span', { title: String(w.updatedAt) }, age(w.updatedAt))));
    if (kids.length) c.append(famBar(kids), h('div', { class: 'meta' }, famText(kids)));
    return c;
  }
  function visible() {
    const q = S.q.toLowerCase();
    const vis = S.list.filter(GROUPS[S.group] || GROUPS.all).filter((w) => !q || (w.id + ' ' + w.title + ' ' + w.repo + ' ' + w.state + ' ' + w.kind).toLowerCase().includes(q));
    vis.sort((a, b) => (S.sort === 'desc' ? 1 : -1) * String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return vis;
  }
  function renderBoard(vis) {
    const b = clear($('board')), cols = new Map(COLS.map((c) => [c[0], []]));
    for (const w of vis) cols.get(COL_OF[w.state] || 'triage').push(w);
    for (const [k, l] of COLS) {
      const items = cols.get(k);
      if (k === 'mod' && !items.length) continue;
      const col = h('div', { class: 'col' + (items.length ? '' : ' empty'), 'aria-label': l }, h('h4', null, l, h('b', null, String(items.length))));
      if (!items.length) col.append(h('div', { class: 'none' }, 'empty'));
      for (const w of items) col.append(wcard(w));
      b.append(col);
    }
  }
  function treeRow(w) {
    const kids = S.kids.get(w.id) || [];
    const tog = kids.length ? h('button', { type: 'button', class: 'tog ib' + (S.fold.has(w.id) ? ' shut' : ''), 'aria-label': 'Show or hide tasks', 'aria-expanded': String(!S.fold.has(w.id)),
      on: { click: (ev) => { ev.stopPropagation(); if (S.fold.has(w.id)) S.fold.delete(w.id); else S.fold.add(w.id); renderList(); } } }, '▾') : h('span');
    const deps = (w.dependsOn || []).length ? h('span', { class: 'mut' }, ' · after ' + w.dependsOn.map(depLabel).join(', ')) : null;
    return h('div', { class: 'tr' + (w.id === S.selected ? ' sel' : ''), 'data-wc': w.id, tabindex: '0', role: 'button',
      on: { click: () => go(w.id), keydown: (ev) => { if (ev.key === 'Enter') go(w.id); } } },
      tog, h('span', null, kindChip(w)),
      h('div', { class: 'ti' }, h('div', null, w.depIndex !== null && w.depIndex !== undefined ? h('span', { class: 'idx' }, '#' + (w.depIndex + 1) + ' ') : null, w.title), h('span', null, w.id + ' · ' + track(w).label + ' · ' + track(w).word), deps),
      stepper(w), needChip(w));
  }
  function renderTree(vis) {
    const t = clear($('tree')), shown = new Set(vis.map((w) => w.id));
    const roots = vis.filter((w) => !w.parentId || !shown.has(w.parentId));
    if (!roots.length) return;
    const mods = roots.filter((w) => (S.kids.get(w.id) || []).length || isMod(w)), singles = roots.filter((w) => !mods.includes(w));
    if (mods.length) t.append(h('h3', null, 'Modules (' + mods.length + ')'));
    for (const w of mods) {
      const kids = (S.kids.get(w.id) || []).filter((k) => shown.has(k.id));
      const fam = h('div', { class: 'fam' }, treeRow(w));
      const all = S.kids.get(w.id) || [];
      fam.append(h('div', { class: 'fh' }, all.length ? famBar(all) : null, all.length ? famText(all) : w.state === 'awaiting_decomposition_approval' ? 'Proposed split is waiting for your approval.' : 'Not decomposed yet.'));
      if (kids.length && !S.fold.has(w.id)) fam.append(h('div', { class: 'kids' }, ...kids.map(treeRow)));
      t.append(fam);
    }
    if (singles.length) t.append(h('h3', null, 'Single work orders (' + singles.length + ')'));
    for (const w of singles) t.append(h('div', { class: 'fam' }, treeRow(w)));
  }
  function renderTable(vis) {
    const ae = document.activeElement, keep = ae && ae.dataset ? ae.dataset.rowid : null;
    const rows = clear($('rows'));
    for (const w of vis) {
      const b = h('button', { type: 'button', class: 'link', 'data-rowid': w.id, on: { click: (ev) => { ev.stopPropagation(); go(w.id); } } }, w.id);
      const st = h('td', null, badge(w.state));
      if (w.lease) st.append(h('div', { class: 'mut mono' }, 'run:' + w.lease));
      const tr = h('tr', { 'data-id': w.id, class: w.id === S.selected ? 'sel' : '', 'aria-current': w.id === S.selected ? 'true' : null, on: { click: () => go(w.id) } },
        h('td', null, marker(w.needs, w.lease)), h('td', null, b), h('td', null, w.title, w.parentId ? h('div', { class: 'mut' }, '↳ task of ' + w.parentId) : null), h('td', null, kindChip(w), w.size ? ' ' + w.size : ''),
        h('td', null, stepper(w), h('div', { class: 'mut' }, track(w).label)), st, h('td', { class: 'mono' }, w.repo), h('td', { class: 'num' }, usd(w.usage.usd)), h('td', { class: 'mono', title: String(w.updatedAt) }, when(w.updatedAt)));
      rows.append(tr);
    }
    if (keep) { const again = rows.querySelector('[data-rowid="' + keep + '"]'); if (again) again.focus(); }
    $('th-upd').setAttribute('aria-sort', S.sort === 'desc' ? 'descending' : 'ascending');
    $('b-sort').textContent = S.sort === 'desc' ? 'Updated ↓' : 'Updated ↑';
  }
  function renderList() {
    const vis = visible();
    $('listcount').textContent = vis.length + ' / ' + S.list.length;
    for (const b of document.querySelectorAll('[data-view]')) b.setAttribute('aria-pressed', String(b.dataset.view === S.view));
    $('board').hidden = S.view !== 'board'; $('tree').hidden = S.view !== 'tree'; $('tablev').hidden = S.view !== 'table';
    const host = { board: $('board'), tree: $('tree'), table: $('tablev') }[S.view];
    const ae = document.activeElement, keepWc = ae && ae.dataset ? ae.dataset.wc : null;
    if (S.view === 'board') renderBoard(vis); else if (S.view === 'tree') renderTree(vis); else renderTable(vis);
    const old = host.querySelector(':scope > .empty-st'); if (old) old.remove();
    if (!vis.length && S.view !== 'table') host.append(emptySt('◌', S.list.length ? 'No work orders match the filter.' : 'No work orders yet. Create one in the New work order card.'));
    if (!vis.length && S.view === 'table') $('rows').append(h('tr', null, h('td', { class: 'mut', colspan: '9' }, S.list.length ? 'No work orders match the filter.' : 'No work orders yet.')));
    if (keepWc) { const again = host.querySelector('[data-wc="' + keepWc + '"]'); if (again) again.focus(); }
  }

  /* ---- detail ---- */
  function kv(dl, k, v) { dl.append(h('dt', null, k), h('dd', null, v)); }
  function list(items, cls) { return h('ul', { class: 'plain' + (cls ? ' ' + cls : '') }, ...items.map((x) => h('li', null, x))); }
  const failish = (s) => /fail|error|timeout|broken|rejected/i.test(String(s));
  const goodish = (s) => /^(ok|pass|passed|success|succeeded|green|accepted|approve|approved|done|selected|winner)$/i.test(String(s));
  const statChip = (s) => h('span', { class: 'chip t ' + (failish(s) ? 'c-bad' : goodish(s) ? 'c-ok' : 'c-info') }, String(s));
  function sect(key, title, count, ...kids) {
    const d = h('details', { class: 'sec', open: !S.shut.has(key) }, h('summary', null, title, count !== null && count !== undefined ? h('span', { class: 'cnt' }, String(count)) : null), h('div', { class: 'secb' }, ...kids));
    d.addEventListener('toggle', () => { if (d.open) S.shut.delete(key); else S.shut.add(key); store.set('shut', [...S.shut]); });
    return d;
  }

  function renderHead(d) {
    const w = Object.assign({}, d.workOrder, { needs: d.needs, lease: d.lease, blockedBy: d.deps ? d.deps.blockedBy : [] });
    const box = clear($('dhead'));
    box.append(h('div', { class: 'dhead' }, kindChip(w), w.size ? h('span', { class: 'kc k-unknown' }, 'size ' + w.size) : null, badge(w.state), needChip(w), h('span', { class: 'sp' }), h('span', { class: 'mono mut' }, w.id)));
    box.append(h('div', { class: 'dtitle' }, w.title));
    box.append(pipeline(w));
    if (w.escalationReason) box.append(h('div', { class: 'callout err' }, h('div', { class: 'ttl' }, '▲ Escalated', w.resumeState ? h('span', { class: 'chip' }, 'at ' + w.resumeState) : null), w.escalationReason));
  }
  function renderFamily(d) {
    const box = clear($('family')), w = d.workOrder, kids = d.children || [];
    if (kids.length || isMod(w)) {
      const c = h('div', { class: 'callout mod' }, h('div', { class: 'ttl' }, h('span', { class: 'kc k-module' }, 'module'), kids.length ? 'Split into ' + kids.length + ' tasks' : 'Module'));
      if (kids.length) {
        c.append(famBar(kids), h('div', { class: 'mut' }, famText(kids)));
        c.append(h('div', { class: 'kids-grid' }, ...kids.map(wcard)));
      } else c.append(h('div', { class: 'mut' }, w.state === 'awaiting_decomposition_approval' ? 'A split into tasks has been proposed: approve it to create the tasks.' : 'Tasks appear here once the decomposition is approved.'));
      box.append(c);
    }
    if (w.parentId) {
      const par = S.byId.get(w.parentId), dp = d.deps || { dependsOn: [], blockedBy: [], index: null };
      const c = h('div', { class: 'callout ' + (dp.blockedBy.length ? 'warn' : 'mod') },
        h('div', { class: 'ttl' }, '↳ Task' + (dp.index !== null && dp.index !== undefined ? ' #' + (dp.index + 1) : '') + ' of module', link(w.parentId)),
        par ? h('div', null, par.title) : null);
      const sibs = S.kids.get(w.parentId) || [];
      if (sibs.length) c.append(famBar(sibs), h('div', { class: 'mut' }, famText(sibs)));
      if (dp.dependsOn.length) c.append(h('h3', null, 'Depends on'), list(dp.dependsOn.map((id) => { const x = S.byId.get(id); return h('span', null, link(id), ' ', x ? badge(x.state) : '', x ? ' ' + x.title : ''); })));
      if (dp.blockedBy.length) c.append(h('div', { class: 'bad' }, '⏸ Blocked until ' + dp.blockedBy.map(depLabel).join(', ') + ' is merged (done).'));
      box.append(c);
    }
  }
  function renderInfo(d) {
    const w = d.workOrder, dl = h('dl', { class: 'kv' });
    kv(dl, 'State', h('span', null, marker(d.needs, d.lease), ' ', badge(w.state), ' needs: ' + d.needs + (d.lease ? ' | leased by ' + d.lease : '')));
    if (w.resumeState) kv(dl, 'Resume state', w.resumeState);
    kv(dl, 'Repo', h('span', { class: 'mono' }, w.repoId)); kv(dl, 'Kind/size', w.kind + '/' + (w.size || '?'));
    kv(dl, 'Created', when(w.createdAt)); kv(dl, 'Updated', when(w.updatedAt) + ' (rev ' + w.version + ')');
    kv(dl, 'Cost', usd(d.usage.usd) + ', ' + num(d.usage.tokensIn) + ' in / ' + num(d.usage.tokensOut) + ' out');
    kv(dl, 'Models', (d.models || []).join(', ') || '-');
    kv(dl, 'Counters', Object.keys(w.counters || {}).map((k) => k + ' ' + w.counters[k]).join(', ') || '-');
    kv(dl, 'Artifacts', (d.artifacts || []).map((a) => a.kind + ' v' + a.version).join(', ') || '-');
    if (d.receipt) kv(dl, 'Receipt', (d.receipt.branch || '?') + ' @ ' + (d.receipt.headSha ? String(d.receipt.headSha).slice(0, 12) : '?'));
    clear($('info')).append(sect('intent', 'Intent', null, h('div', { class: 'blk' }, w.intent)), sect('overview', 'Overview', null, dl));
  }
  function renderDyn(d) {
    const box = clear($('dyn'));
    if (d.spec) {
      const kids = [h('div', { class: 'blk' }, d.spec.problem), table(['AC', 'Given', 'When', 'Then'], d.spec.acceptance.map((a) => [h('b', null, a.id), a.given, a.when, a.then]))];
      if (d.spec.outOfScope && d.spec.outOfScope.length) kids.push(h('h3', null, 'Out of scope'), list(d.spec.outOfScope));
      if (d.spec.openQuestions && d.spec.openQuestions.length) kids.push(h('h3', null, 'Open questions'), list(d.spec.openQuestions, 'bad'));
      box.append(sect('spec', 'Spec v' + d.spec.version, d.spec.acceptance.length + ' AC', ...kids));
    } else box.append(sect('spec', 'Spec', null, h('span', { class: 'mut' }, 'No spec yet.')));
    const last = new Map(); for (const t of d.tasks) if (t.attempts.length) last.set(t.taskId, t.attempts[t.attempts.length - 1]);
    if (d.plan) {
      box.append(sect('plan', 'Plan v' + d.plan.version, d.plan.tasks.length + ' tasks', h('div', { class: 'tasks' }, ...d.plan.tasks.map((t) => {
        const a = last.get(t.id);
        return h('div', { class: 'task' }, h('div', { class: 'th' }, h('span', { class: 'kc k-task' }, t.id), h('span', { class: 'sp' }), a ? statChip(a.status) : h('span', { class: 'chip' }, 'pending')),
          h('div', { class: 'g' }, t.goal), h('div', { class: 'm' }, 'after: ' + ((t.deps || []).join(', ') || '-') + ' · covers: ' + ((t.covers || []).join(', ') || '-')));
      }))));
    } else box.append(sect('plan', 'Plan', null, h('span', { class: 'mut' }, 'No plan yet.')));
    if (d.integration) {
      const g = d.integration;
      box.append(sect('gates', 'Gates / integration', g.passed ? 'passed' : 'not passed',
        h('div', { class: 'row' }, h('span', { class: 'chip t ' + (g.passed ? 'c-ok' : 'c-bad') }, g.passed ? '✓ PASSED' : '✕ NOT PASSED'), h('span', { class: 'mono mut' }, g.branch + '  ' + String(g.baseSha).slice(0, 10) + '..' + String(g.headSha).slice(0, 10)), h('span', { class: 'mut' }, 'coders: ' + ((g.coderModels || []).join(', ') || '-'))),
        g.gates.length ? table(['Gate', 'Status', 'Required', 'ms', 'Note'], g.gates.map((x) => [x.name, statChip(x.status), x.required ? 'yes' : 'no', String(Math.round(x.durationMs)), x.baselineBroken ? 'baseline broken' : '']), [3]) : h('span', { class: 'mut' }, 'no gates recorded')));
    } else box.append(sect('gates', 'Gates / integration', null, h('span', { class: 'mut' }, 'No integration run yet.')));
    if (d.review) {
      box.append(sect('review', 'Review v' + d.review.version, d.review.findings.length + ' findings', h('div', { class: 'row' }, 'Verdict', statChip(String(d.review.verdict).toUpperCase())),
        d.review.findings.length ? list(d.review.findings.map((f) => h('span', null, h('span', { class: 'chip t sev-' + safe(f.severity) }, f.severity), ' ', f.file ? h('span', { class: 'mono' }, f.file + ': ') : '', f.message))) : h('span', { class: 'mut' }, 'no findings')));
    } else box.append(sect('review', 'Review', null, h('span', { class: 'mut' }, 'No review yet.')));
    const rows = [];
    for (const t of d.tasks) for (const a of t.attempts) rows.push([t.taskId + (t.goal ? ' ' + t.goal : ''), a.candidateId, h('span', { class: 'mono' }, a.model), statChip(a.status), num(a.tokensIn), num(a.tokensOut), usd(a.usd)]);
    box.append(sect('attempts', 'Tasks and attempts', rows.length, rows.length ? table(['Task', 'Cand', 'Model', 'Status', 'In', 'Out', 'USD'], rows, [4, 5, 6]) : h('span', { class: 'mut' }, 'No attempts yet.')));
    const tl = h('ol', { class: 'tl' });
    for (const e of d.events.slice().reverse()) tl.append(h('li', null, h('span', { class: 'tm' }, '#' + e.seq + ' ' + when(e.at)), h('b', null, e.type), ' ' + (e.fromState || '-') + ' → ' + (e.toState || '-') + ' by ' + e.actor,
      e.payload && Object.keys(e.payload).length ? h('span', { class: 'pl' }, JSON.stringify(e.payload).slice(0, 300)) : null));
    box.append(sect('timeline', 'Timeline (newest first)', d.events.length, tl));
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
    $('controls').hidden = !Object.values(show).some(Boolean);
  }
  function renderDetail(d) {
    $('nodetail').hidden = true; $('dbody').hidden = false;
    $('h-detail').textContent = d.workOrder.id + ' · ' + (d.workOrder.kind === 'module' ? 'module' : d.workOrder.parentId ? 'task' : d.workOrder.kind);
    const sig = JSON.stringify(d) + S.sigList.length;
    if (sig !== S.sigDetail) { S.sigDetail = sig; renderHead(d); renderFamily(d); renderInfo(d); renderDyn(d); }
    renderControls(d);
  }
  function noDetail(msg) {
    $('dbody').hidden = true; $('nodetail').hidden = false; $('nodetail-msg').textContent = msg; $('h-detail').textContent = 'Detail'; S.sigDetail = '';
  }

  /* ---- merge guide: where the delivered work is, what changed, and the exact steps (the factory never merges) ---- */
  function copyBtn(text) {
    return h('button', { type: 'button', title: 'Copy to clipboard', on: { click: async (ev) => { const b = ev.currentTarget; try { await navigator.clipboard.writeText(text); b.textContent = 'Copied'; } catch (e) { b.textContent = 'Select and copy'; } setTimeout(() => { b.textContent = 'Copy'; }, 1500); } } }, 'Copy');
  }
  async function loadMergeGuide(id, state) {
    const sec = $('sec-mg'), box = $('mg');
    if (state !== 'awaiting_merge' && state !== 'done' && state !== 'delivering') { sec.hidden = true; return; }
    sec.hidden = false; clear(box).append(h('div', { class: 'mut' }, 'Checking the delivery and your repository...'));
    let g; try { g = await api('/api/work-orders/' + id + '/delivery'); } catch (e) { if (id === S.selected) clear(box).append('Merge guide unavailable: ' + e.message); return; }
    if (id !== S.selected) return; clear(box);
    if (!g.ready) { box.append(h('div', { class: 'mut' }, 'The delivery branch is not ready yet: it appears here when the task reaches "awaiting merge".')); return; }
    const def = g.defaultBranch || 'main';
    if (state === 'done') box.append(h('div', { class: 'mg-st ok' }, 'Merged and recorded: this task is done.'));
    else if (g.merge && g.merge.merged === true) box.append(h('div', { class: 'mg-st ok' }, 'Found in your local ' + def + ' (' + (g.merge.how === 'ancestor' ? 'merged' : 'same content: squash or rebase') + '). Click Mark merged to finish this task.'));
    else if (g.merge && g.merge.merged === false) box.append(h('div', { class: 'mg-st no' }, 'Waiting for you: ' + g.branch + ' is not in your local ' + def + ' yet. Follow the steps below, then click Mark merged.'));
    else box.append(h('div', { class: 'mg-st' }, 'Could not check your repository' + (g.merge && g.merge.reason ? ': ' + g.merge.reason : '') + '.'));

    const dl = h('dl', { class: 'kv' });
    kv(dl, 'Your repository', h('span', { class: 'mono' }, g.sourcePath));
    kv(dl, 'Delivery branch', h('span', { class: 'mono' }, g.branch + '  @ ' + String(g.headSha || '').slice(0, 10)));
    kv(dl, 'Branch lives in', h('span', null, h('span', { class: 'mono' }, g.cache), h('span', { class: 'mut' }, '  (the factory\'s own copy of your repo: it never writes to yours)')));
    kv(dl, 'Task worktree', g.worktree ? h('span', null, h('span', { class: 'mono' }, g.worktree), h('span', { class: 'mut' }, g.worktreeExists ? '  (where the code was written and tested)' : '  (cleaned up after delivery: the branch above has everything)')) : h('span', { class: 'mut' }, 'none recorded'));
    kv(dl, 'All factory worktrees', h('span', { class: 'mono' }, g.workRoot));
    box.append(dl);
    const add = g.files.reduce((a, f) => a + f.added, 0), del = g.files.reduce((a, f) => a + f.removed, 0);
    box.append(h('b', null, 'What changed: ' + g.files.length + ' file(s), +' + add + ' / -' + del), h('ul', { class: 'plain mg-files' }, ...g.files.map((f) => h('li', null, h('span', { class: 'mg-add' }, '+' + f.added), ' ', h('span', { class: 'mg-del' }, '-' + f.removed), '  ' + f.path))));
    if (state !== 'done') for (const s of g.steps) box.append(h('div', { class: 'mg-step' }, h('b', null, s.title), s.cmd ? h('div', { class: 'mg-cmd' }, h('pre', null, s.cmd), copyBtn(s.cmd)) : null, s.note ? h('div', { class: 'mut' }, s.note) : null));
    box.append(h('details', { class: 'sec' }, h('summary', null, 'Full diff' + (g.diffTruncated ? ' (truncated)' : '')), h('div', { class: 'secb' }, h('pre', null, g.diff || '(empty)'))));
  }

  async function loadExtras(id, hasReceipt) {
    S.extrasFor = id;
    const wo = S.list.find((x) => x.id === id);
    loadMergeGuide(id, wo ? wo.state : '');
    let t = null, rc = 'No receipt yet.';
    try { t = await api('/api/work-orders/' + id + '/transcripts'); } catch (e) { t = e.message; }
    if (hasReceipt) { try { rc = (await api('/api/work-orders/' + id + '/receipt')).text; } catch (e) { rc = e.status === 404 ? 'No receipt yet.' : 'Receipt unavailable.'; } }
    if (id !== S.selected) return;
    const box = clear($('transcripts'));
    if (typeof t === 'string') box.append('unavailable: ' + t);
    else if (!t.length) box.append('none');
    else box.append(h('div', { class: 'row' }, ...t.map((f) => h('button', { type: 'button', on: { click: () => openTranscript(id, f.name) } }, f.name, h('span', { class: 'mut' }, ' ' + num(f.size) + ' B')))));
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
      const [s, wl] = await Promise.all([api('/api/summary'), api('/api/work-orders')]);
      if (my !== S.seq) return;
      const sig = JSON.stringify(wl);
      const changed = sig !== S.sigList || full;
      if (changed) { S.sigList = sig; S.list = wl; indexList(wl); S.sigSummary = ''; }
      renderSummary(s);
      if (changed) renderList();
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

  /* ---- sidebar navigation ---- */
  const PAGES = ['overview', 'orders', 'detail', 'runner', 'log', 'new', 'repos', 'config'];
  function showPage(pg, quiet) {
    if (!PAGES.includes(pg)) pg = 'overview';
    S.page = pg;
    for (const el of document.querySelectorAll('[data-page]')) el.classList.toggle('pg-off', el.dataset.page !== pg);
    for (const b of document.querySelectorAll('[data-nav]')) { if (b.dataset.nav === (pg === 'detail' ? 'orders' : pg)) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current'); }
    if (maxCard && maxCard.dataset.page !== pg) setMax(null);
    if (!quiet) { store.set('page', pg); window.scrollTo(0, 0); }
  }
  function navTo(pg) {
    showPage(pg);
    if (location.hash) { history.replaceState(null, '', location.pathname + location.search); S.selected = null; renderList(); }
    if (pg === 'new') setTimeout(() => $('nw-title').focus(), 50);
  }
  function setSb(min) {
    document.body.classList.toggle('sbm', min);
    const b = $('sb-tog'); b.setAttribute('aria-expanded', String(!min)); b.title = b.ariaLabel = min ? 'Expand sidebar' : 'Minimize sidebar';
    store.set('sbmin', min);
  }
  for (const b of document.querySelectorAll('[data-nav]')) b.addEventListener('click', () => navTo(b.dataset.nav));
  $('b-back').addEventListener('click', () => { location.hash = ''; });
  $('sb-tog').addEventListener('click', () => setSb(!document.body.classList.contains('sbm')));

  /* ---- selection (URL hash deep link) ---- */
  function go(id) {
    if (!ID_RE.test(id)) return;
    showPage('detail', true);
    if (location.hash.slice(1) === id) { onHash(); } else location.hash = '#' + id;
    const det = $('detail');
    if (maxCard && maxCard !== det) setMax(null);
    setMin(det, false, true);
    det.scrollIntoView({ block: 'nearest', behavior: still() ? 'auto' : 'smooth' });
  }
  function onHash() {
    const id = location.hash.slice(1);
    S.selected = ID_RE.test(id) ? id : null;
    if (S.selected) showPage('detail', true); else if (S.page === 'detail') showPage('orders', true);
    S.sigDetail = ''; S.extrasFor = null; $('err').textContent = ''; $('tview').hidden = true; disarm();
    if (!S.selected) noDetail('Select a work order from the board, the module tree or the needs strip.');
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
    catch (e) { // "merged" is refused when the branch is not on the default branch: explicit override after showing why
      let m = name + ' failed: ' + e.message;
      if (name === 'merged' && e.status === 409 && / is not merged into /.test(e.message) && !body.force && window.confirm(e.message + '\n\nRecord it as merged anyway? Only do this if you really merged it (for example with your own changes).')) {
        try { const r = await post('/api/work-orders/' + id + '/' + name, { ...body, force: true }); notice(okText(name, id, r)); ok = true; m = ''; } catch (e2) { m = name + ' failed: ' + e2.message; } }
      if (m) { if (errEl) errEl.textContent = m; notice(m, true); } }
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

  /* ---- repos and new work order ---- */
  let REPOS = [];
  function showRepo(r, title) {
    const box = clear($('ob-res')), dl = h('dl', { class: 'kv' });
    kv(dl, 'Repo', h('span', { class: 'mono' }, r.repoId));
    kv(dl, 'Source', h('span', { class: 'mono' }, r.sourcePath));
    kv(dl, 'Pinned', (r.defaultBranch || '?') + ' @ ' + String(r.headSha).slice(0, 12));
    kv(dl, 'Stack', (r.stack || '?') + ', ' + num(r.fileCount) + ' files');
    if (r.uiKit) kv(dl, 'UI kit', r.uiKit.package + (r.uiKit.version ? '@' + r.uiKit.version : '') + ' · ' + r.uiKit.enforce + ' (UI built only from this package; ui_kit gate)');
    kv(dl, 'Environment', r.envMode === 'install' ? 'installed once per base commit (verified environment): ' + (r.setupCmd || '?') : ((r.linkDeps ? ['node_modules'] : []).concat(r.linkPaths || [])).join(', ') || 'none (build/typecheck/test cannot run in worktrees)');
    const cmds = Object.keys(r.commands || {});
    kv(dl, 'Commands', cmds.length ? list(cmds.map((k) => k + ': ' + r.commands[k].cmd + ' (baseline ' + r.commands[k].baseline + ')')) : 'none detected');
    box.append(h('h3', null, title || 'Repo ' + r.repoId), dl);
    if ((r.warnings || []).length) box.append(h('h3', null, 'Warnings (' + r.warnings.length + ')'), list(r.warnings.map((x) => 'warning: ' + x)));
  }
  function renderRepos() {
    const box = clear($('replist'));
    $('repocount').textContent = String(REPOS.length);
    if (!REPOS.length) { box.append(emptySt('◌', S.actions ? 'No repos yet. Onboard one below.' : 'No repos yet. Start the dashboard with --actions to onboard here, or run: intent onboard <path>')); return; }
    box.append(table(['Repo', 'Stack', 'Pinned', 'Test command', 'Warn', 'Source'], REPOS.map((r) => [
      h('button', { type: 'button', class: 'link', on: { click: () => showRepo(r) } }, r.repoId),
      h('span', { class: 'chip' }, r.stack || '?'), h('span', { class: 'mono' }, (r.defaultBranch || '?') + ' @ ' + String(r.headSha).slice(0, 8)),
      h('span', { class: 'mono' }, r.commands && r.commands.test ? r.commands.test.cmd : '-'),
      (r.warnings || []).length ? h('span', { class: 'chip t c-warn' }, String(r.warnings.length)) : '0', h('span', { class: 'mono mut' }, r.sourcePath)])));
  }
  async function loadRepos() {
    const sel = $('nw-repo'), prev = sel.value, help = $('nw-help');
    clear(sel);
    try {
      REPOS = await api('/api/repos');
      renderRepos();
      if (!REPOS.length) { sel.append(h('option', { value: '' }, '(none registered)')); clear(help).append('Onboard one first in the Repos card.'); return; }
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
    if (!repo) { msg.textContent = 'Choose a repo (onboard one in the Repos card).'; return; }
    if (!title || !intent) { msg.textContent = 'Title and intent are required.'; return; }
    const body = { repo, title, intent, run: $('nw-run').checked }; if (ref) body.ref = ref;
    const rel = $('nw-rel') ? $('nw-rel').value.trim() : ''; if (rel) body.relation = rel;
    $('nw-go').disabled = true; msg.textContent = '';
    try {
      const r = await post('/api/work-orders', body);
      $('nw-title').value = ''; $('nw-intent').value = ''; $('nw-ref').value = ''; updCount();
      notice('created ' + r.id + ' (' + r.state + ')' + (body.run ? ', queued to run' : ''));
      go(r.id);
    } catch (e) { msg.textContent = 'create failed: ' + e.message; }
    $('nw-go').disabled = false;
  }
  const updCount = () => { $('nw-count').textContent = $('nw-intent').value.length + ' / 20000'; };

  /* ---- models and roles: pick a preset, override the model per role, set the provider fallback ---- */
  const ROLE_HELP = { triage: 'classifies the intent', spec: 'writes the spec', testAuthor: 'writes acceptance tests', planner: 'plans the tasks', scout: 'reads the repo for the planner', explorer: 'maps criteria to files', coder: 'edits the code (agent)', reviewer: 'reviews the diff (must be another family than the coder)' };
  let MODELS = null;
  function modelSelect(id, value, allowNone, disabled) {
    const sel = h('select', { id: id, class: 'mono', disabled: disabled });
    if (allowNone) sel.append(h('option', { value: '' }, '(none)'));
    const byProv = new Map();
    for (const c of MODELS.candidates) { if (!byProv.has(c.provider)) byProv.set(c.provider, []); byProv.get(c.provider).push(c); }
    for (const [prov, cs] of byProv) {
      const g = h('optgroup', { label: prov });
      for (const c of cs) g.append(h('option', { value: c.key, title: c.problem || '' }, c.id + (c.usable === false ? '  (unusable: ' + c.problem + ')' : '') + (c.verified ? '' : '  · unverified')));
      sel.append(g);
    }
    if (value && !MODELS.candidates.some((c) => c.key === value)) sel.append(h('option', { value: value }, value + ' (not in models.json)'));
    sel.value = value || '';
    return sel;
  }
  async function saveModels(body, okMsg) {
    const msg = $('m-msg');
    msg.textContent = 'Saving...';
    try { MODELS = await post('/api/models', body); msg.textContent = ''; notice(okMsg); renderModels(); }
    catch (e) { msg.textContent = 'Save failed: ' + e.message; notice('model settings: ' + e.message, true); }
  }
  function renderModels() {
    const box = clear($('roles')), r = MODELS, ro = !r.editable;
    box.append(h('p', null, 'In effect: ', h('span', { class: 'chip t c-info' }, r.source)));
    if (ro) box.append(h('p', { class: 'mut' }, S.actions ? 'This dashboard was started with an injected config: models cannot be changed here.' : 'Read-only: restart the dashboard with --actions (npm run dev) to change models here.'));
    const pre = h('select', { id: 'm-preset', disabled: ro });
    for (const p of r.presets) pre.append(h('option', { value: p.file }, p.name + '  (' + p.file + ')'));
    pre.value = r.preset || '';
    const cur = r.presets.find((p) => p.file === pre.value);
    const note = h('p', { class: 'mut' }, cur && cur.note ? cur.note : '');
    pre.addEventListener('change', () => {
      const p = r.presets.find((x) => x.file === pre.value); note.textContent = p && p.note ? p.note : '';
      saveModels({ preset: pre.value }, 'preset ' + pre.value + ' applied (per-role overrides cleared)');
    });
    box.append(h('div', { class: 'row' }, h('label', { for: 'm-preset' }, 'Preset'), pre, h('span', { class: 'mut' }, 'switching a preset changes every role, the fallback and the timeouts')), note);

    const rows = [];
    for (const role of Object.keys(r.roles)) {
      const chain = r.roles[role] || [];
      const sel = modelSelect('m-r-' + role, chain[0] || '', false, ro);
      sel.dataset.role = role;
      const rest = chain.slice(1);
      rows.push([h('span', { class: 'chip', title: ROLE_HELP[role] || '' }, role), sel,
        h('span', { class: 'mono mut' }, rest.length ? 'then ' + rest.join('  →  ') : ''),
        r.overrides.includes(role) ? h('span', { class: 'chip t c-warn' }, 'override') : h('span', { class: 'mut' }, 'preset')]);
    }
    box.append(table(['Role', 'Model', 'Also tried', 'From'], rows));

    const fb = h('div', { class: 'row' }, h('label', null, 'Fallback'));
    for (let i = 0; i < 3; i++) fb.append(modelSelect('m-fb-' + i, r.fallback[i] || '', true, ro), i < 2 ? h('span', { class: 'mut' }, '→') : '');
    box.append(fb, h('p', { class: 'mut' }, 'When a model fails at the provider (bad key, unknown model, outage after its retries), the same call is retried on these models, in order. Models whose key is not set are skipped. Not used for the reviewer.'));

    const apply = h('button', { type: 'button', disabled: ro }, 'Apply');
    apply.addEventListener('click', () => {
      const roles = {};
      for (const role of Object.keys(r.roles)) {
        const v = $('m-r-' + role).value, chain = r.roles[role] || [];
        if (v !== chain[0] || r.overrides.includes(role)) roles[role] = [v].concat(chain.filter((x) => x !== v));
      }
      const fallback = [0, 1, 2].map((i) => $('m-fb-' + i).value).filter((v, i, a) => v && a.indexOf(v) === i);
      const body = { preset: pre.value, roles: roles };
      if (fallback.join() !== r.fallback.join() || r.overrides.includes('fallback')) body.fallback = fallback;
      saveModels(body, 'models applied (from the next stage of every run)');
    });
    const reset = h('button', { type: 'button', disabled: ro, title: 'Drop the saved setting: back to FACTORY_PIPELINE or config/pipeline.json' }, 'Reset all');
    reset.addEventListener('click', () => twoStep(reset, () => saveModels({ reset: true }, 'model settings cleared')));
    box.append(h('div', { class: 'row' }, apply, reset, h('span', { class: 'mut' }, 'Saved in the data dir (model-settings.json); applies from the next stage of running work orders and to CLI runs too.')));
    box.append(h('div', { id: 'm-msg', role: 'status', 'aria-live': 'polite', class: 'bad' }));
    const bad = r.candidates.filter((c) => c.usable === false && (Object.values(r.roles).flat().includes(c.key) || r.fallback.includes(c.key)));
    const warns = r.warnings.concat(bad.map((c) => c.key + ' is in use but unusable: ' + c.problem));
    if (warns.length) box.append(h('h3', null, 'Warnings'), list(warns.map((x) => 'warning: ' + x)));
  }
  async function loadRoles() {
    const box = $('roles');
    try { MODELS = await api('/api/models'); renderModels(); }
    catch (e) { clear(box).append('unavailable: ' + e.message); }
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
    clear(c).append(h('span', { class: 'dot' + (mode === 'live' ? ' pulse' : '') }), { live: 'log: live', poll: 'log: polling', off: 'log: offline', connecting: 'log: connecting' }[mode]);
    c.className = 'chip t ' + ({ live: 'c-ok', poll: 'c-warn', off: 'c-bad' }[mode] || 'c-mut');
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
    const bd = document.body; bd.classList.remove('d0', 'd1', 'd2'); bd.classList.add('d' + n); store.set('dock', n);
    for (const b of document.querySelectorAll('[data-dock]')) b.setAttribute('aria-pressed', String(b.dataset.dock === String(n)));
    if (L.follow) { const body = $('logbody'); body.scrollTop = body.scrollHeight; }
  }
  function setFollow(on) { L.follow = on; const b = $('l-follow'); b.setAttribute('aria-pressed', String(on)); b.textContent = on ? 'Autoscroll on' : 'Autoscroll off'; if (on) { const body = $('logbody'); body.scrollTop = body.scrollHeight; } }
  function downloadLog() {
    const text = L.buf.filter(pass).map((e) => JSON.stringify(e)).join('\n') + '\n';
    const href = URL.createObjectURL(new Blob([text], { type: 'application/x-ndjson' }));
    const a = h('a', { href, download: 'factory-log.jsonl' });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(href), 5000);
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
  for (const b of document.querySelectorAll('[data-view]')) b.addEventListener('click', () => { S.view = b.dataset.view; store.set('view', S.view); renderList(); });
  const themeBtns = () => { const dark = document.documentElement.classList.contains('dark'); for (const b of document.querySelectorAll('[data-theme]')) b.setAttribute('aria-pressed', String((b.dataset.theme === 'dark') === dark)); };
  for (const b of document.querySelectorAll('[data-theme]')) b.addEventListener('click', () => { document.documentElement.classList.toggle('dark', b.dataset.theme === 'dark'); try { localStorage.setItem('sf.theme', b.dataset.theme); } catch (e) { /* ignore */ } themeBtns(); });
  themeBtns();
  $('nwform').addEventListener('submit', createWo);
  $('mg-re').addEventListener('click', (ev) => { ev.preventDefault(); const wo = S.list.find((x) => x.id === S.selected); if (wo) loadMergeGuide(wo.id, wo.state); });
  $('obform').addEventListener('submit', onOnboard);
  $('ob-base').addEventListener('change', syncBaseline);
  $('nw-intent').addEventListener('input', updCount); updCount();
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
    if (ev.key === 'Escape' && maxCard) { setMax(null); return; }
    if (ev.key === '/' && t !== 'INPUT' && t !== 'TEXTAREA' && t !== 'SELECT' && !ev.ctrlKey && !ev.metaKey) { ev.preventDefault(); showPage('orders'); setMin($('c-list'), false); $('f-q').focus(); }
  });
  window.addEventListener('hashchange', onHash);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(false); });
  setInterval(() => { if (!document.hidden) refresh(false); }, 3000);

  setDock(1);
  const first = location.hash.slice(1);
  if (ID_RE.test(first)) S.selected = first;
  setSb(!!store.get('sbmin', false));
  showPage(ID_RE.test(first) ? 'detail' : store.get('page', 'overview') === 'detail' ? 'orders' : store.get('page', 'overview'), true);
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
