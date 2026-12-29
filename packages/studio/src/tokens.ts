// Archway New v3 design tokens (Warm Stone light + Obsidian dark) and the Studio stylesheet. One source: the CSS custom properties are generated from TOKENS.

export const TOKENS = {
  light: {
    canvas: "#FFFFFF",
    surface: "#F3F2EF",
    raised: "#FFFFFF",
    ink: "#1C1917",
    muted: "#57534E",
    dim: "#78716C",
    hairline: "#E7E5E0",
    accent: "#1C1917",
    accentInk: "#FFFFFF",
    accentSoft: "#F3F2EF",
    success: "#15803D",
    successSoft: "#E7F4EC",
    warn: "#B45309",
    warnSoft: "#FBF0E2",
    danger: "#B91C1C",
    dangerSoft: "#FBE9E9",
  },
  dark: {
    canvas: "#09090B",
    surface: "#111114",
    raised: "#16161A",
    ink: "#FAFAF9",
    muted: "#D4D4D8",
    dim: "#A1A1AA",
    hairline: "rgb(250 250 249 / 0.1)",
    accent: "#FAFAF9",
    accentInk: "#09090B",
    accentSoft: "#242428",
    success: "#4ADE80",
    successSoft: "#17301F",
    warn: "#F59E0B",
    warnSoft: "#3A2A12",
    danger: "#F87171",
    dangerSoft: "#3B1A1A",
  },
} as const;

export type ThemeName = keyof typeof TOKENS;
export type TokenName = keyof (typeof TOKENS)["light"];

export const FONT_SANS = `"Instrument Sans", ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif`;
export const FONT_MONO = `ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;

const kebab = (name: string) => name.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
const vars = (theme: ThemeName) =>
  Object.entries(TOKENS[theme]).map(([name, value]) => `--${kebab(name)}: ${value};`).join(" ");

/** The whole Studio stylesheet. Layout primitives keep every page free of horizontal overflow from 320px up. */
export const STUDIO_CSS = `
:root { ${vars("light")} --sans: ${FONT_SANS}; --mono: ${FONT_MONO}; --radius: 10px; --gap: 16px; color-scheme: light dark }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { ${vars("dark")} } }
:root[data-theme="dark"] { ${vars("dark")} }
*, *::before, *::after { box-sizing: border-box }
[hidden] { display: none !important }
html, body { margin: 0; max-width: 100%; overflow-x: hidden }
body { background: var(--canvas); color: var(--ink); font: 14px/1.5 var(--sans); overflow-wrap: anywhere; -webkit-font-smoothing: antialiased }
h1, h2, h3, h4, p, dl, dd, ul, ol { margin: 0 }
h1 { font-size: clamp(1.5rem, 4vw, 2rem); letter-spacing: -.03em; line-height: 1.2; font-weight: 650 }
h2 { font-size: 1.15rem; letter-spacing: -.015em; font-weight: 640 }
h3 { font-size: 1rem; font-weight: 620 }
p, .muted { color: var(--muted) }
code, pre, textarea.mono { font-family: var(--mono); font-size: .86em }
pre { margin: 0; white-space: pre-wrap; word-break: break-word; background: var(--surface); border: 1px solid var(--hairline); border-radius: 8px; padding: 12px; max-height: 420px; overflow: auto }
:focus-visible { outline: 1px solid var(--accent); outline-offset: 2px }
.wrap { width: min(1280px, 100% - 32px); margin-inline: auto }
.bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; min-height: 55px; padding: 7px 0 }
.brand { display: flex; align-items: center; gap: 10px; font-weight: 700; letter-spacing: -.02em }
.brand svg { color: var(--ink) }
header.chrome { background: var(--raised); border-bottom: 1px solid var(--hairline); padding: 0 20px }
.session { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0 }
.brand .session { border-inline-start: 1px solid var(--hairline); padding-inline-start: 12px; font-weight: 500 }
.studio-account { position: relative }
.studio-account summary { cursor: pointer; padding: 8px; min-height: 40px }
.studio-account > div { position: absolute; z-index: 1; top: 100%; right: 0; min-width: 8rem; border: 1px solid var(--hairline); border-radius: 8px; padding: 6px; background: var(--raised); gap: 4px }
.studio-account button[aria-pressed="true"] { background: var(--surface) }
.studio-layout { padding: 0; min-height: calc(100dvh - 56px); background: var(--raised) }
.studio-content { align-content: start; padding: 12px clamp(16px, 3vw, 28px) 28px; min-width: 0 }
.studio-sign-in { width: min(100%, 440px); margin: max(16px, 50dvh - 226px) auto 16px }
form.studio-sign-in { border: 1px solid var(--hairline); border-radius: 12px; padding: 24px 16px; gap: 12px }
.studio-sign-in h1 { font-size: 18px; line-height:24px; font-weight: 600; text-align: center }
.studio-sign-in > p { text-align: center; margin-bottom: 4px }
.studio-sign-in label { font-size: 13px; font-weight: 500 }
.studio-sign-in input { font-weight: 400; border-color: light-dark(#918981,#a8a29e); font-size: 14px; min-height: 36px; padding: 6px 10px; border-radius: 6px }
.studio-sign-in > svg { justify-self: center; width: 40px; height: 40px }
.studio-session-ended { min-height: calc(100dvh - 32px); margin: 0 auto; align-content: center; justify-items: center; text-align: center }
.studio-sign-in button[type="submit"] { justify-self: start; min-height: 32px; border-radius: 6px; padding: 5px 12px; font-size: 13px; font-weight: 500; background: var(--ink); color: var(--canvas); border-color: var(--ink) }
body:has(form.studio-sign-in) header.chrome { display: none }
.studio-sign-in fieldset { min-width: 0; border: 0; padding: 0; margin: 0 }
.studio-menu { display: flex; flex-wrap: wrap; align-content: start; gap: 4px; padding: 10px; background: var(--surface) }
.studio-menu button { font-size:14px; color:var(--muted); display:flex; align-items:center; gap:9px; background: transparent; border-color: transparent; text-align: left; font-weight: 400 }
.studio-menu button[aria-selected="true"] { color:var(--ink); font-weight:500; background: var(--hairline); border-color: transparent }
@media (min-width: 900px) {
  .studio-layout:has(.studio-menu:not([hidden])) { display: grid; grid-template-columns: 232px minmax(0, 1fr) }
  .studio-menu { flex-direction: column; flex-wrap: nowrap; align-items: stretch; border-inline-end: 1px solid var(--hairline) }
}
.menu-group { margin: 16px 12px 2px; font-size:12px; color:var(--muted) }
@media(max-width:899px) { .menu-group { display:none } .studio-menu { flex-wrap:nowrap; overflow:auto } .studio-menu button { flex:none } }
.studio-content > .status:empty, .stack:empty { display:none }
button.ghost.text-action { border:0; padding:2px 5px }
.provider { display:inline-grid; place-items:center; width:30px; height:30px; margin-right:9px; border:1px solid var(--hairline); border-radius:7px; font-weight:600 }
.provider[data-kind="meta_capi"] { color:#3683ed; font-size:22px }
.provider[data-kind="google_analytics"] { color:#e88a06 }
.read-notice { background:color-mix(in srgb,var(--surface) 50%,var(--canvas)); border:1px solid var(--hairline); border-radius:8px; padding:12px 16px; color:var(--muted); font-size:13px }

.read-notice strong { font-size:14px; font-weight:500; color:var(--ink); margin-right:10px }
.reader-list .badge + .badge { margin-left:8px }
.reader-list details summary::before { display:none!important }
.reader-list td:last-child { text-align:right }
.reader-list .row { align-items:center }
.reader-list .row small { display:block; color:var(--muted) }
.reader-list .row:has(.provider) { flex-wrap:nowrap; gap:0 }
.reader-list .row:has(.provider) > div { min-width:100px }
.reader-list .locked::before { content:""; display:inline-block; width:8px; height:7px; border:1px solid; border-radius:2px; margin:0 7px 0 0; box-shadow:0 -4px 0 -2px var(--raised),0 -4px 0 -1px currentColor }
main { padding: clamp(18px, 4vh, 40px) 0 64px }
nav.tabs { display: flex; gap: 16px; overflow-x: auto; border-bottom: 1px solid var(--hairline); margin-bottom: 24px; scrollbar-width: thin }
nav.tabs button { flex: 0 0 auto; background: none; border: 0; border-bottom: 2px solid transparent; border-radius: 0; color: var(--muted); padding: 10px 5px; min-height: 44px; font: inherit; font-weight: 400; cursor: pointer }
nav.tabs button[aria-selected="true"] { color: var(--ink); border-bottom-color: var(--accent) }
.date-display { position: relative; display: block }
.date-display > span { position: absolute; inset: 1px; border-radius: 7px; background: var(--raised); color: var(--ink); padding: 8px 10px; pointer-events: none; overflow: hidden; white-space: nowrap }
.date-display:has(:focus-visible) > span { display: none }
.stack { display: grid; gap: var(--gap); min-width: 0 }
.row { display: flex; flex-wrap: wrap; gap: 10px; align-items: end; min-width: 0 }
.row > * { min-width: 0 }
.grid { display: grid; gap: var(--gap); grid-template-columns: repeat(auto-fill, minmax(min(100%, 280px), 1fr)) }
.split { display: grid; gap: 24px; grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr); align-items: start }
@media (max-width: 860px) { .split { grid-template-columns: minmax(0, 1fr) } }
.card { background: var(--raised); border: 1px solid var(--hairline); border-radius: var(--radius); padding: clamp(14px, 3vw, 22px); min-width: 0 }
.card.soft { background: var(--surface) }
.card h2, .card h3 { margin-bottom: 10px }
label { display: grid; gap: 4px; font-size: .86rem; font-weight: 400; min-width: 0 }
input, select, textarea, button { font: inherit; border-radius: 8px; min-height: 40px; max-width: 100% }
input, select, textarea { border: 1px solid var(--hairline); background: var(--raised); color: var(--ink); padding: 8px 10px; width: 100% }
input:is([type="checkbox"], [type="radio"]) { width: 1rem; height: 1rem; min-height: 0; padding: 0; accent-color: var(--ink) }
select {
  appearance: none; padding-inline-end: 28px;
  background-image: linear-gradient(45deg, transparent 50%, var(--muted) 50%), linear-gradient(135deg, var(--muted) 50%, transparent 50%);
  background-size: 4px 4px; background-position: right 14px center, right 10px center; background-repeat: no-repeat;
}
summary { list-style: none; cursor: pointer }
summary::-webkit-details-marker { display: none }
details:not(.inventory-filter, .studio-account) > summary::before { content: ""; display: inline-block; width: 6px; height: 6px; margin: 0 9px 2px 2px; border: solid currentColor; border-width: 0 1px 1px 0; transform: rotate(-45deg) }
details[open]:not(.inventory-filter, .studio-account) > summary::before { transform: rotate(45deg) }
@media (forced-colors: none) {
  input[type="checkbox"] { appearance: none; border-radius: 4px; cursor: pointer }
  input[type="checkbox"]:checked { background: var(--ink) }
  input[type="checkbox"]:checked::after { content: ""; display: block; margin: 1px 4px; width: 5px; height: 9px; border: solid var(--canvas); border-width: 0 2px 2px 0; transform: rotate(45deg) }
}
@media (forced-colors: active) { select { appearance: auto } }
input:is([type="date"], [type="datetime-local"]) { color-scheme: light dark }
.replay-dates[hidden] { display: none }
.replay-modes { display: grid; gap: 6px; padding: 0; margin: 0; border: 0 }
.replay-modes label { display: flex; align-items: center; gap: 8px }

textarea { min-height: 220px; resize: vertical }
button { border: 1px solid var(--accent); background: var(--accent); color: var(--accent-ink); padding: 6px 12px; font-weight: 500; min-height: 32px; font-size: 13px; cursor: pointer }
button.ghost { background: transparent; color: var(--ink); border-color: var(--hairline) }
button.primary { background: var(--ink); color: var(--canvas); border-color: var(--ink) }
button.danger { background: var(--danger); border-color: var(--danger); color: #fff }
button:disabled { opacity: .55; cursor: default }
.status { padding: 8px 0 }
.status.error:not(:empty)::before, .status.warn:not(:empty)::before { content: "⚠ "; color: var(--danger) }
.status.ok::before { content: "● "; color: var(--success) }
.open-journey.ghost { border: 0; padding: 0; text-align: left }
[aria-label="Steps"] button + button::before { content: "→ "; color: var(--muted) }
.empty { padding: 28px; text-align: center; color: var(--muted); border: 1px dashed var(--hairline); border-radius: var(--radius) }
.badge { display:inline-flex; align-items:center; gap:6px; font-size: 13px; white-space: nowrap }
.badge::before { content:""; width:6px; height:6px; border-radius:50%; background:var(--dot,var(--muted)) }
.badge.ok { --dot:var(--success) }
.badge.warn { --dot:var(--warn) }
.badge.danger { --dot:var(--danger) }
.scroll { overflow-x: auto; max-width: 100% }
.table-skeleton { display: block; width: 65%; min-width: 1em; height: .85em; margin-block: .45em; border-radius: 4px; background: var(--hairline) }
.loading-row { display: grid; grid-template-columns: 30px minmax(0, 1fr) 75px 48px; align-items: center; gap: 14px; padding: 10px 14px; border-bottom: 1px solid var(--hairline) }
.loading-row:last-child { border-bottom: 0 }
.loading-mark { width: 28px; height: 28px; border-radius: 5px; background: var(--hairline) }
.loading-caption .table-skeleton { max-width: 190px }
.loading-caption .table-skeleton + .table-skeleton { max-width: 105px; height: .6em }
.activity-split { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; align-items: start }
@media(min-width:1101px) {
  .activity-view:has(.activity-detail:not([hidden])) > :is(nav, .activity-stream) { margin-right: 460px }
  .activity-detail .inventory-frame .badge.ok { font-size:14px; color:var(--ink) }
}
.activity-tools { width: min(1080px, 100% - 32px); max-width: none; max-height: 90dvh; overflow: auto }
.activity-tools .split { grid-template-columns: minmax(0, 2fr) minmax(0, 1fr) }
.activity-tools textarea { min-height: 5rem }
.activity-tools .split { gap:16px; margin-top:16px }
.activity-tools .card { padding:16px; gap:10px }
.activity-tools .card > h2 { font-size:14px; border-bottom:1px solid var(--hairline); margin:-6px -16px 0; padding:0 16px 10px }
.activity-tools .card > button { justify-self:start }
.activity-tools .tools-footer { justify-content:end; background:var(--surface); padding:12px 22px; margin:22px -22px -22px; border-top:1px solid var(--hairline) }
.activity-tools input, .activity-tools select, .activity-tools textarea { font-family:var(--sans) }
.confirm-dialog .muted.small { font-size:13px }
.activity-detail { position:fixed; inset:0 0 0 auto; width:min(460px,100%); overflow:auto; background:var(--raised); z-index:1; padding:20px; border-left:1px solid var(--hairline); gap:12px }
.activity-detail { align-content:start; grid-template-rows:auto auto auto auto auto auto 1fr; min-height:calc(100dvh - 225px) }
.activity-detail .activity-footer { align-self:end; border-top:1px solid var(--hairline); padding-top:12px }
.activity-detail .kv dd, .activity-tools .kv dd { text-align:right }
.activity-detail .inventory-footer .row { gap:0 }
.activity-detail h3 { font-size:14px }
.activity-detail .inventory-footer + .inventory-footer { border-top:1px solid var(--hairline) }
.activity-detail .row { align-items:center }
.activity-split .inventory-filter form { width:min(320px,100vw - 32px) }
.activity-split td strong { font-weight:600 }
.activity-split .inventory-search { max-width:360px }
.consent-history .inventory-footer { border-bottom:1px solid var(--hairline) }
.consent-history .inventory-footer label { font-size:0; gap:0 }
.consent-history select { font-size:13px; min-height:32px; padding-block:4px }
.consent-history > p, .consent-history > details { margin:10px 12px; font-size:13px }
.consent-history > button { width:calc(100% - 24px); margin:12px }
.tabs button span { color:var(--muted) }
@media (max-width: 760px) {
  .activity-tools .split { grid-template-columns: minmax(0, 1fr) }
}
.inventory-frame { min-width: 0; overflow: hidden; border: 1px solid var(--hairline); border-radius: var(--radius); background: var(--raised) }
.inventory-footer { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 8px 12px }
.open-journey { white-space: nowrap }
.journey-workspace { gap:12px; --gap:12px }
.journey-workspace .inventory-frame:empty,.journey-workspace .status:empty { display:none }
.journey-workspace .scroll { border:1px solid var(--hairline); border-radius:9px }
.journey-workspace .inventory-frame > .scroll { border:0 }
.journey-workspace .journey-preview { padding:0 14px 12px }
.journey-preview h2,.journey-tool > summary { margin:0 -14px; border-bottom:1px solid var(--hairline); font:500 14px/1.4 var(--sans); padding:9px 14px; align-items:center }
.journey-workspace button { min-height:30px }
.journey-workspace .inventory-frame td > .row { align-items:center }
.journey-tool { max-width:760px; border:1px solid var(--hairline); border-radius:10px; padding:0 14px }
.journey-tool > summary { display:flex; flex-direction:row-reverse; justify-content:space-between; border:0 }
.journey-tool:not([open]) > summary h2 { font:500 13px/18px var(--sans); color:var(--muted) }
.journey-tool[open] > summary h2 { font:500 14px/20px var(--sans) }
.journey-workspace td > .muted { font-size:13px }
.journey-tool:not([open]) { border:0 }
.journey-tool:not([open]) > summary { flex-direction:row; justify-content:flex-start; padding:0 }
.journey-tool[open] > summary { border-bottom:1px solid var(--hairline); margin-bottom:12px }
.journey-tool[open] { padding-bottom:14px }
.journey-tool .paired-fields { display:grid; gap:10px; grid-template-columns:repeat(2,minmax(0,1fr)); align-items:start }
.journey-tool input:not([type=checkbox]),.journey-tool select,.journey-tool textarea,.journey-tool .earlier { min-height:36px; font:400 14px/1.4 var(--sans); padding-block:6px; text-align:left }
.journey-tool textarea { min-height:68px }
.journey-tool .muted { font-size:13px }
.journey-tool .limit-actions button:nth-child(2) { margin-left:auto }
.journey-tool .comparison > summary { padding:10px 0; border-bottom:1px solid var(--hairline); margin-bottom:10px }
.journey-tool .comparison > label { margin-bottom:12px }
.journey-tool .transactional, .activity-tools .card label.row { align-items:center; font:400 14px/20px var(--sans) }
.journey-tool .row > p, .confirm-dialog details > summary, .membership-check p.muted { font-size:13px; color:var(--muted) }
.journey-tool label .muted, .group-card label .muted { color:var(--dim) }
@media(forced-colors:none) {
  .transactional input[type=checkbox] { width:30px; height:18px; border-radius:12px; position:relative; background:var(--muted) }
  .transactional input[type=checkbox]::after { content:""; position:absolute; inset:1px; width:14px; height:14px; border:0; border-radius:50%; background:var(--raised); margin:0; transform:none }
  .transactional input[type=checkbox]:checked::after { left:13px }
  .transactional input[type=checkbox]:checked { background:var(--ink) }
}
@media(max-width:600px){.journey-tool .paired-fields{grid-template-columns:1fr}}
.inventory-actions { margin-inline-start: auto }
.inventory-search { margin-inline-start: auto; display: flex; flex: 1 1 250px; max-width: 390px; gap: 8px }
.inventory-search input { min-width: 0; flex: 1 }
.inventory-filter { position: relative }
.inventory-filter button:not(.ghost) { background: var(--ink); color: var(--canvas); border-color: var(--ink) }
.inventory-filter summary { list-style: none; cursor: pointer }
.inventory-filter summary::-webkit-details-marker { display: none }
.inventory-filter form { position: absolute; z-index: 2; inset-block-start: calc(100% + 6px); inset-inline-end: 0; width: min(420px, 100vw - 32px); box-shadow: 0 12px 24px #0002 }
.inventory-filter form .split { gap: 8px; grid-template-columns: repeat(2, minmax(0, 1fr)) }
.inventory-chips { display: flex; flex-wrap: wrap; gap: 4px }
.inventory-chips button, .inventory-filter summary { min-height: 32px; border: 1px solid transparent; border-radius: 6px; color: var(--ink); padding: 4px 10px; background: transparent; font-weight: 400 }
.inventory-filter summary { border-color: var(--hairline) }
.inventory-chips button[aria-pressed="true"] { background: var(--surface) }
.inventory-filter summary:focus-visible, .table-name:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px }
.table-name { display: block; max-width: 18rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis }
.table-name:focus-visible { width: max-content; max-width: min(75vw, 28rem); white-space: normal; overflow-wrap: anywhere }
.rule-fields { display: grid; gap: 8px }
.rule-fields textarea { min-height: 9rem }
.rule-fields:empty { display: none }
@media (max-width: 580px) { .inventory-filter form .split { grid-template-columns: 1fr } }
table { width: 100%; border-collapse: collapse; font-size: 14px }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--hairline); vertical-align: middle }
th { font-weight: 400; color: light-dark(#78716c,#a8a29e); font-size: 12px; white-space: nowrap }
@media (max-width: 580px) {
  .scroll td { overflow-wrap: break-word; padding-inline: 6px }
  .scroll th { padding-inline: 6px }
  .scroll td button, .scroll td summary { white-space: nowrap; min-width: max-content }
}
tr.clickable { cursor: pointer }
tr.clickable:hover, tr[aria-selected="true"] { background: var(--surface) }
dl.kv { display: grid; grid-template-columns: minmax(0, max-content) minmax(0, 1fr); gap: 6px 14px; font-size: .9rem }
dl.kv dt { color: var(--muted) }
.metrics { display: grid; gap: 1px; grid-template-columns: repeat(auto-fit, minmax(110px, 1fr)); background: var(--hairline); border: 1px solid var(--hairline); border-radius: 8px; overflow: hidden }
.metrics > div { background: var(--raised); padding: 10px 12px; min-width: 0 }
.metrics dt { font-size: .76rem; color: var(--muted) }
.metrics dd { font-size: 1.3rem; font-weight: 650; font-variant-numeric: tabular-nums }
.timeline { list-style: none; padding: 0; display: grid; gap: 10px }
.timeline li { border-left: 3px solid var(--hairline); padding: 4px 0 4px 12px }
.timeline li.verified { border-color: var(--success) }
.timeline li.browser { border-color: var(--accent) }
.timeline li.refund { border-color: var(--warn) }
.timeline li.rejection, .timeline li.exit { border-color: var(--danger) }
.builder-group { display: grid; gap: 12px }
.builder-group .builder-group { background: var(--raised) }
.builder-cond { display: flex; flex-wrap: wrap; gap: 8px; align-items: end; padding: 8px; border: 1px solid var(--hairline); border-radius: 8px; background: var(--raised) }
.card.stack > .row > label { flex: 1 1 12rem }
.builder-group { max-width: 100%; min-width: 0 }
.builder-group .row > label, .builder-cond > label { flex: 1 1 15rem }
.builder-cond > strong, .builder-cond > .row { flex-basis: 100% }
.builder-cond > *, .builder-cond input, .builder-cond select { min-width: 0; max-width: 100% }
.builder-cond.invalid, .builder-group.invalid { border-color: var(--danger) }
.canvas { overflow: auto; border: 1px solid var(--hairline); border-radius: var(--radius); background: var(--surface); max-height: 70vh }
.canvas svg { display: block; max-width: none }
.canvas .tile rect { fill: var(--raised); stroke: var(--hairline); stroke-width: 1.5 }
.canvas .tile.risk rect { stroke: var(--warn) }
.canvas .tile.selected rect { stroke: var(--accent); stroke-width: 2.5 }
.canvas .tile text { fill: var(--ink); font: 12px var(--sans) }
.canvas .tile text.sub { fill: var(--muted); font: 11px var(--mono) }
.canvas .edge { fill: none; stroke: var(--muted); stroke-width: 1.4 }
.canvas .edge.back { stroke: var(--warn); stroke-dasharray: 5 4 }
.canvas .edge-label { fill: var(--muted); font: 10px var(--mono) }
.canvas .arrow { fill: var(--muted) }
dialog { border: 1px solid var(--hairline); border-radius: var(--radius); background: var(--raised); color: var(--ink); max-width: min(520px, 100% - 32px); padding: 22px }
dialog::backdrop { background: rgba(28, 25, 23, .31) }
.editor-dialog { width: min(520px, 100% - 32px); max-height: 90dvh; overflow: auto }
.editor-dialog > * + * { margin-block-start: 12px }
.editor-dialog textarea { min-height: 5rem }
.activity-menu { position: absolute; z-index: 3; right: 0; width: min(220px, 75vw) }
textarea.compact-input { min-height: 4rem }
.activity-detail { min-height: 70dvh; align-content: start }
.activity-detail > .row:last-of-type { align-self: end }
.dialog-actions { justify-content: flex-end }
.confirm-dialog { width: 560px; max-width: calc(100% - 32px); padding: 24px; border: 0; border-radius: 12px; box-shadow: 0 12px 36px #0002; --gap: 10px }
.confirm-dialog[open]:has(> .confirm-context) { width: 568px; min-height: min(328px, 85dvh); display: flex; flex-direction: column }
.confirm-dialog > .confirm-context { margin: -24px -24px 24px; padding: 10px 24px; border-bottom: 1px solid var(--hairline); background: var(--surface); font-size: 13px; color: var(--muted) }
.confirm-dialog[open]:has(> .confirm-context):has(> .stack > dl.kv) { min-height: min(640px, 85dvh) }
.confirm-dialog:has(> .confirm-context) > .stack { flex: 1 0 auto; align-content: start }
.confirm-dialog h2 { font-size: 18px; font-weight: 600; line-height: 24px; letter-spacing: -.03em }
.confirm-dialog label { font-size: 13px; font-weight: 500; gap:6px }
.confirm-dialog label + .muted { font-size:13px; color:light-dark(#78716c,#a8a29e) }
.confirm-dialog input { min-height: 36px; font: 14px/1.5 var(--sans); border-radius: 6px; border-color: GrayText; padding: 6px 10px }
.confirm-dialog:has(.allow-again) { width:480px }
.confirm-dialog input:focus-visible { outline-offset: 0 }
.confirm-dialog .status:empty { display: none }
.confirm-dialog > .stack > dl.kv { padding: 10px 16px; gap: 10px 16px; font-size: 14px }
.confirm-dialog > .stack > dl.kv dt { font-size:13px }
.confirm-dialog > .stack > dl.kv dd { font-size: 13px; text-align: right; overflow-wrap: anywhere }
.confirm-dialog > .dialog-actions { gap: 8px; background: color-mix(in srgb, var(--surface) 50%, var(--raised)); border-top: 1px solid var(--hairline); margin: 24px -24px -24px; padding: 12px 24px }
.confirm-dialog .dialog-actions button { min-height: 32px; font-size: 13px; font-weight: 500; border-radius: 6px; padding: 5px 12px }
.confirm-dialog button.ghost { background: var(--raised) }

@media(max-width:1100px) {
  .activity-detail { z-index:3 }
}
@media(min-width:1101px) {
  body:not(.embed):has(.activity-detail:not([hidden])) header.chrome { position:sticky; top:0; z-index:4 }
  body:not(.embed) .activity-detail { top:112px; min-height:0 }
  body.embed .activity-detail { top:56px; min-height:0 }
}
.activity-detail > h3 { color:var(--muted); font-size:13px; font-weight:400 }
.activity-detail .inventory-footer { align-items:center }
.activity-tools .card > h2, .consent-history h3, .activity-split form h3 { font-size:14px; font-weight:400 }
.activity-split form.card { padding:16px; gap:12px }
.activity-split form.card h3 { font-weight:500 }
.activity-split form.card label { font-size:13px; gap:6px; font-weight:500 }
.activity-split form.card :is(input,select) { font-size:14px; font-weight:400; min-height:36px; height:36px }
.activity-split .inventory-chips button { min-height:28px; color:var(--muted) }
.activity-split .inventory-chips button[aria-pressed=true] { font-weight:500; color:var(--ink) }
.activity-split .inventory-filter summary { font-weight:500 }
.activity-split .inventory-search input { height:36px; min-height:36px }
.activity-split .badge { color:var(--muted) }
.activity-split .badge.danger { color:var(--danger) }
.activity-split tbody tr { height:48px }
.activity-detail > p.muted { font-size:13px; margin-top:-10px; padding-bottom:12px; border-bottom:1px solid var(--hairline) }
.row:has(select[aria-label="Activity source"]) :is(select, .badge, summary) { font-size:13px; font-weight:500 }
select[aria-label="Activity source"] { min-height:36px; height:36px; max-width:132px }
.activity-split form button.ghost { justify-self:start }
:is(.activity-tools,.activity-split,.journey-tool,.consent-history,.reader-list) :is(input:not([type=checkbox]),select,textarea,.earlier) { border-color:GrayText; border-radius:6px; resize:none }
:is(.activity-tools,.activity-split,.journey-tool,.consent-history,.reader-list) select {
  appearance:none; padding-right:30px;
  background-image:linear-gradient(45deg,transparent 43%,currentColor 46% 56%,transparent 59%),linear-gradient(-45deg,transparent 43%,currentColor 46% 56%,transparent 59%);
  background-position:right 15px center,right 10px center; background-size:5px 5px; background-repeat:no-repeat
}
.reader-list td:first-child, .rule-misses td:first-child { font-weight:500 }
.reader-list td small { font-weight:400 }
.inventory-search input[type=search] { padding-left:32px; background-image:radial-gradient(circle, transparent 4px, currentColor 4px 5px, transparent 5px), linear-gradient(45deg,transparent 40%,currentColor 42% 58%,transparent 60%); background-size:12px 12px,5px 5px; background-position:10px center,19px calc(50% + 5px); background-repeat:no-repeat }
.inventory-search .inventory-filter summary, .read-notice strong { display:inline-flex; align-items:center; gap:8px }
.inventory-search .inventory-filter summary::before {
  display:inline-block!important; content:""; width:14px; height:10px;
  background:linear-gradient(currentColor 0 0) center top/100% 1px no-repeat,
    linear-gradient(currentColor 0 0) center/70% 1px no-repeat,
    linear-gradient(currentColor 0 0) center bottom/35% 1px no-repeat;
}
.read-notice svg { color:var(--warn) }
.reader-list .inventory-actions > summary::before, .inventory-filter:has(.activity-menu) > summary::before { display:inline-block!important; content:""; width:12px; height:4px; margin:0 6px 2px 0; background:radial-gradient(circle,currentColor 1px,transparent 1.2px) left center/4px 4px repeat-x }
.reader-list nav.tabs { margin:0; gap:20px }
.reader-list nav.tabs button { padding-inline:0; min-height:40px }
.reader-list nav.tabs [aria-selected=true], .reader-list .inventory-filter summary { font-weight:500 }
.reader-list .inventory-filter summary { font-size:13px }
.reader-list .inventory-chips button { min-height:28px; color:var(--muted); font-size:13px }
.reader-list .inventory-chips button[aria-pressed=true] { font-weight:500; color:var(--ink) }
.reader-list .inventory-search { max-width:325px }
.reader-list .inventory-search input[type=search] { min-height:36px; font-size:13px; border-color:var(--hairline) }
.reader-list th { font-weight:500; color:var(--muted) }
.reader-list td small, .reader-list .badge, .reader-list .text-action { color:var(--muted); font-size:13px }
.reader-list .text-action { font-weight:500 }
.reader-list .badge.danger, .reader-list .badge.warn { --dot:var(--warn) }
.reader-list td { height:60px }
.reader-list :is(td,th):nth-child(n+3):nth-child(-n+5) { text-align:right }
.reader-list :is(td,th):first-child { padding-left:16px }
.reader-list .inventory-frame > .scroll { border:0 }
.rule-misses :is(th,td):nth-child(5), .consent-history :is(th,td):last-child,
.journey-workspace > .inventory-frame :is(th,td):nth-child(n+3),
.selected-step :is(th,td):nth-child(n+2), .journey-tool table:has(th:nth-child(2):last-child) :is(td,th):last-child { text-align:right }
.journey-workspace :is(td,th) { height:48px }
.journey-workspace > .inventory-frame :is(th,td):first-child { width:64% }
.journey-workspace > .inventory-frame :is(th,td):nth-child(n+3) { width:12% }
.selected-step :is(td,th):nth-child(n+2) { width:16% }
.journey-tool label { font-weight:500 }
.journey-tool .comparison > summary { display:flex; flex-direction:row-reverse; justify-content:space-between; align-items:center; font-size:14px; color:var(--ink) }
.journey-tool .paired-fields label:has(.earlier) { grid-column:1/-1 }
.journey-tool .earlier { width:100% }
.journey-tool > .stack { gap:12px }
nav.tabs button span.muted { margin-left:6px; color:light-dark(#78716c,#a8a29e); font-size:13px; font-weight:400 }
nav.tabs button[aria-selected=true] { font-weight:500 }
.activity-tools .card > h2, .consent-history h3 { font-weight:500 }
.activity-tools .card label, .journey-tool label { font-size:13px; font-weight:500 }
.activity-tools .card :is(input:not([type=checkbox]),select), .journey-tool :is(input:not([type=checkbox]),select) { height:36px; min-height:36px; padding-block:6px; font-size:14px; font-weight:400 }
.activity-tools .card select, .journey-tool select, .consent-history select { background-size:4px 4px; background-position:right 16px center,right 12px center }
.activity-tools .kv { padding:12px 16px }
.activity-tools .kv :is(dd,dt), .activity-detail .kv dt { font-size:13px }
.activity-split th { font-weight:500; color:var(--muted) }
.activity-split td:is(:nth-child(2),:nth-child(3)), .activity-detail summary { color:var(--muted) }
.activity-split .inventory-search input, .activity-split select, .activity-split .inventory-filter summary { font-size:13px }
.activity-detail h3 { color:var(--ink); font-size:14px; font-weight:600 }
.consent-history .inventory-footer select, .consent-history select { min-height:32px; border-color:var(--hairline); font-weight:500 }
.rule-misses :is(td,th):first-child { width:23% }
.rule-misses :is(td,th):nth-child(2) { width:27% }
.rule-misses :is(td,th):nth-child(3) { width:12% }
.rule-misses :is(td,th):last-child { width:12%; text-align:right }
.rule-misses .inventory-footer, .rule-misses code, .rule-misses .text-action { font-size:13px }
.rule-misses .text-action { color:var(--muted) }
.rule-misses td strong { font-weight:500 }
.consent-history :is(th,td):last-child { width:18%; text-align:left }
:is(.consent-history,.rule-misses,.journey-workspace) summary { font-size:13px; color:var(--muted); font-weight:400 }
:is(.rule-misses,.journey-workspace) .badge:not(.danger) { color:var(--muted) }
.journey-workspace { gap:20px; --gap:20px }
.journey-workspace .metrics > div { padding:16px 20px }
.journey-workspace .metrics dt { font-size:13px }
.journey-workspace .metrics dd { font-size:24px; font-weight:600 }
.journey-workspace [aria-label="Steps"] span { font-size:13px }
.journey-workspace th { height:36px; color:light-dark(#78716c,#a8a29e); font:400 12px/16px var(--sans); padding:6px 16px }
.journey-workspace td { padding:8px 16px }
.journey-workspace .open-journey { font-size:14px; font-weight:400; padding-inline:0 }
.journey-workspace .journey-tool > summary, .journey-workspace .comparison > summary { font-size:14px; font-weight:500; color:var(--ink) }
.journey-workspace .journey-tool .scroll td:first-child { white-space:nowrap }
.journey-workspace:has(> .journey-tool[open]) > .journey-tool:not([open]) { order:1 }
.journey-tool .comparison-warning:empty { display:none }
.journey-tool .comparison table { min-width:44rem }
.journey-tool .comparison td { overflow-wrap:normal }
.journey-tool .paired-fields .muted { font-weight:400 }

.studio-content > :empty, .stack:empty { display:none }
.stack > .scroll { border:1px solid var(--hairline); border-radius:var(--radius) }
.scroll tr:last-child td { border-bottom:0 }
.record-filter { padding-left:32px; background-image:radial-gradient(circle at 15px 47%, transparent 4px, var(--muted) 4px 5px, transparent 5px), linear-gradient(45deg,transparent 40%,var(--muted) 42% 58%,transparent 60%); background-position:0 0,19px 65%; background-size:100% 100%,5px 5px; background-repeat:no-repeat }
.saved-groups td { padding:10px 16px }
.saved-groups td .muted { font-size:13px }
.saved-groups :is(th,td):nth-child(4), .saved-lists :is(th,td):nth-last-child(-n+2) { text-align:right }
.record-filter { max-width:24rem }
.record-heading { display:flex; align-items:center; gap:8px; flex-wrap:wrap }
.record-heading button:first-child { border:none; padding:0; color:var(--muted) }
.record-heading button:last-child { margin-left:auto }
.record-batch { font:14px/1.5 var(--sans) }
details.record-details > summary { font-size:14px; color:var(--ink); padding:12px 16px; border-bottom:1px solid var(--hairline); font-weight:500 }
details.record-details > summary::before { float:right; margin-top:6px }
details.record-details[open] > summary::before { transform:rotate(225deg) }
td:has(button[aria-label^="Export "][aria-label$=" as CSV"]) { text-align:right }
.record-details > p { margin:8px 16px }
.confirm-dialog label:has(.record-batch) + .muted { color:var(--muted) }
.editor-dialog .warning { background:var(--surface); padding:12px; border:1px solid var(--hairline); border-radius:6px }
.editor-dialog input:focus, .editor-dialog textarea:focus { outline:1px solid var(--muted); outline-offset:0 }
.membership-check details { min-width:0 }
:is(.membership-check,.group-card,.inventory-filter) :is(input,select,textarea) { font-weight:400 }
.inventory-filter > summary { font:500 13px/18px var(--sans) }
.inventory-chips button[aria-pressed=false], [role=tabpanel]:has(.group-card) .badge.ok { color:var(--muted) }
.group-card .condition-hint { color:var(--ink) }
.group-card .condition-hint span { color:var(--muted) }
.group-card.card, .membership-check.card { padding:16px; gap:12px }
.card .card-heading { margin:-16px -16px 0; padding:11px 16px; border-bottom:1px solid var(--hairline); font-size:14px; font-weight:500; letter-spacing:normal }
.group-actions { position:relative; align-self:center }
.group-actions summary { font:500 13px/18px var(--sans); cursor:pointer; list-style:none; border:1px solid var(--hairline); border-radius:6px; padding:5px 12px }
.group-actions > div { position:absolute; top:calc(100% + 4px); right:0; min-width:150px; z-index:2; background:var(--raised); padding:8px; box-shadow:0 4px 20px #0002; border-radius:8px }
.group-card .condition-actions select.add-condition { width:140px; font-size:13px; font-weight:500; border-color:var(--hairline); min-height:32px; padding-block:4px }
.membership-check small, .group-card summary { font-size:13px; color:var(--muted) }
.saved-lists tr[aria-selected="true"]:not(:hover) { background:transparent }
.inventory-filter .date-display > span { font:400 14px/1.4 var(--sans) }
.inventory-filter .split input { padding-block:6px; border-radius:6px }
.condition-actions .primary { margin-left:auto }
.condition-hint { justify-content:space-between; padding:12px 16px 0; font-size:13px }
.group-card .threshold { display:grid; gap:4px; flex:1 1 43%; font-size:13px }
.group-card .builder-cond .threshold select { font-size:13px; padding:0; min-height:20px; height:20px; border:none; background:transparent; appearance:none; cursor:pointer; font-weight:500 }
:is(.membership-check,.group-card,.inventory-filter) :is(input,select,textarea), .confirm-dialog textarea { border-color:GrayText; font-size:14px; line-height:18px; min-height:36px }
:is(.membership-check,.group-card,.inventory-filter) select { appearance:none; padding-right:30px; background-image:linear-gradient(45deg,transparent 43%,var(--muted) 44% 64%,transparent 65%),linear-gradient(135deg,transparent 43%,var(--muted) 44% 64%,transparent 65%); background-size:5px 5px; background-position:right 15px center,right 11px center; background-repeat:no-repeat }
:is(.membership-check,.group-card,.inventory-filter) label { font-size:13px; font-weight:500 }
.group-card textarea.compact-input { resize:none; min-height:72px }
.confirm-dialog textarea.record-batch { resize:vertical; min-height:86px }
.confirm-dialog[aria-labelledby="record-editor-title"] { width:700px }
.confirm-dialog .inventory-chips button { min-height:28px }
.confirm-dialog .inventory-chips [aria-pressed="true"] { font-weight:500 }
.confirm-dialog .inventory-chips [aria-pressed="false"] { color:var(--muted) }
.inventory-filter form { padding:16px; gap:12px }
.inventory-filter form h3 { font-size:14px; font-weight:500; margin:0 }
.group-actions:not(:has(button)) { display:none }
.replay-review .row:not(.dialog-actions) button { border:none; color:var(--muted); padding:4px 8px }
.replay-review .replay-modes input { min-height:0; padding:0 }
.replay-review .replay-time label { position:relative; display:inline-block; margin-bottom:4px }
.replay-time input[type=date] { position:absolute; inset:0; opacity:0; cursor:pointer }
.replay-time input[type=date]:focus-visible { position:static; opacity:1 }
.replay-review input[type=text]:focus-visible { outline:1px solid var(--muted) }
.replay-review .replay-modes p { font-size:13px }
.replay-review .replay-modes legend { margin-bottom:6px }
.inventory-frame .inventory-footer { border-top:1px solid var(--hairline); padding:12px 16px }
.members-warning, .confirm-dialog button.danger:disabled { display:flex; align-items:center; gap:6px; color:var(--ink) }
.members-warning svg { color:var(--warn); flex-shrink:0 }
.confirm-dialog button.danger:disabled { color:white }
body:has(dialog:modal) { overflow:hidden }
.group-card label .muted { font-weight:400 }
.membership-check .dialog-actions > div { margin-right:auto }
.membership-check summary { font-weight:500; padding:12px 0; border-bottom:1px solid var(--hairline) }
.rule-check { margin:12px 0 }
.rule-check label { flex:1 1 43% }
.rule-check button { flex-basis:100% }
.group-card { width:min(100%,760px); gap:12px }
.group-card .builder-cond { padding:0; border:none; align-items:start }
.group-card input { font:14px/1.5 var(--sans) }
.group-card input[type=number] { appearance:textfield }
.group-card input::-webkit-inner-spin-button { appearance:none }
.group-card .builder-cond > label { flex:1 1 43% }
.group-card .builder-cond .row { flex-basis:100% }
.group-card .builder-cond .row label { flex:1 1 43% }
.group-card .builder-cond.invalid { border:1px solid var(--danger) }
.group-card .row:has(> label) { align-items:start }
.group-card .row > label { flex:1 1 40% }
@media (max-width:520px) { .group-card .builder-cond > label, .group-card .row > label, .group-card .threshold { flex-basis:100% } }
.embed header.chrome { display: none }
.embed main { padding-top: 12px }
@media (max-width: 520px) {
  .journey-workspace .metrics { grid-template-columns:repeat(2,minmax(0,1fr)) }
  :is(.reader-list,.rule-misses) .inventory-frame > .scroll {
    table, tbody { display:block; width:100%; min-width:0 }
    thead { position:absolute; clip-path:inset(50%) }
    tr { display:grid; padding:10px 0; border-bottom:1px solid var(--hairline) }
    td { display:flex; gap:12px; justify-content:space-between; width:auto; height:auto; min-width:0; padding:5px 12px; border:0; overflow-wrap:anywhere; text-align:right }
    td:not([data-label=""])::before { content:attr(data-label); color:var(--muted); font-weight:400; flex:none }
    td[data-label=""] { justify-content:flex-end }
  }
}
@media (max-width: 520px) { body { font-size: 14px } .wrap { width: calc(100% - 20px) } .card { padding: 12px } }
@media (prefers-reduced-motion: no-preference) { button, nav.tabs button { transition: background .12s, border-color .12s } }
`;
