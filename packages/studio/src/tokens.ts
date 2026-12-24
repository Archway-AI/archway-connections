// Archway New v3 design tokens (Warm Stone light + Obsidian dark) and the Studio stylesheet. One source: the CSS custom properties are generated from TOKENS.

export const TOKENS = {
  light: {
    canvas: "#F8F7F5",
    surface: "#F3F2EF",
    raised: "#FFFFFF",
    ink: "#1C1917",
    muted: "#57534E",
    hairline: "#E7E5E0",
    accent: "#0F766E",
    accentInk: "#FFFFFF",
    accentSoft: "#CCFBF1",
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
    hairline: "rgb(250 250 249 / 0.1)",
    accent: "#5EEAD4",
    accentInk: "#09090B",
    accentSoft: "rgb(94 234 212 / 0.16)",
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
export const FONT_MONO = `"Geist Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace`;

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
body { background: var(--canvas); color: var(--ink); font: 15px/1.55 var(--sans); overflow-wrap: anywhere; -webkit-font-smoothing: antialiased }
h1, h2, h3, h4, p, dl, dd, ul, ol { margin: 0 }
h1 { font-size: clamp(1.5rem, 4vw, 2rem); letter-spacing: -.03em; line-height: 1.2; font-weight: 650 }
h2 { font-size: 1.15rem; letter-spacing: -.015em; font-weight: 640 }
h3 { font-size: 1rem; font-weight: 620 }
p, .muted { color: var(--muted) }
code, pre, .mono, textarea.mono, input.mono { font-family: var(--mono); font-size: .86em }
pre { margin: 0; white-space: pre-wrap; word-break: break-word; background: var(--surface); border: 1px solid var(--hairline); border-radius: 8px; padding: 12px; max-height: 420px; overflow: auto }
:focus-visible { outline: 3px solid var(--accent); outline-offset: 2px }
.wrap { width: min(1280px, 100% - 32px); margin-inline: auto }
.bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px; min-height: 64px; padding: 10px 0 }
.brand { display: flex; align-items: center; gap: 10px; font-weight: 700; letter-spacing: -.02em }
.brand svg { color: var(--ink) }
header.chrome { background: var(--raised); border-bottom: 1px solid var(--hairline) }
.session { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; min-width: 0 }
main { padding: clamp(18px, 4vh, 40px) 0 64px }
nav.tabs { display: flex; gap: 4px; overflow-x: auto; border-bottom: 1px solid var(--hairline); margin-bottom: 24px; scrollbar-width: thin }
nav.tabs button { flex: 0 0 auto; background: none; border: 0; border-bottom: 2px solid transparent; border-radius: 0; color: var(--muted); padding: 10px 14px; min-height: 44px; font: inherit; font-weight: 560; cursor: pointer }
nav.tabs button[aria-selected="true"] { color: var(--ink); border-bottom-color: var(--accent) }
.stack { display: grid; gap: var(--gap); min-width: 0 }
.row { display: flex; flex-wrap: wrap; gap: 10px; align-items: end; min-width: 0 }
.row > * { min-width: 0 }
.grid { display: grid; gap: var(--gap); grid-template-columns: repeat(auto-fill, minmax(min(100%, 280px), 1fr)) }
.split { display: grid; gap: 24px; grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr); align-items: start }
@media (max-width: 860px) { .split { grid-template-columns: minmax(0, 1fr) } }
.card { background: var(--raised); border: 1px solid var(--hairline); border-radius: var(--radius); padding: clamp(14px, 3vw, 22px); min-width: 0 }
.card.soft { background: var(--surface) }
.card h2, .card h3 { margin-bottom: 10px }
label { display: grid; gap: 4px; font-size: .86rem; font-weight: 580; min-width: 0 }
input, select, textarea, button { font: inherit; border-radius: 8px; min-height: 40px; max-width: 100% }
input, select, textarea { border: 1px solid var(--hairline); background: var(--canvas); color: var(--ink); padding: 8px 10px; width: 100% }
textarea { min-height: 220px; resize: vertical }
button { border: 1px solid var(--accent); background: var(--accent); color: var(--accent-ink); padding: 8px 14px; font-weight: 600; cursor: pointer }
button.ghost { background: transparent; color: var(--accent); border-color: var(--hairline) }
button.danger { background: var(--danger); border-color: var(--danger); color: #fff }
button:disabled { opacity: .55; cursor: default }
.status { border-left: 3px solid var(--accent); background: var(--accent-soft); padding: 10px 14px; border-radius: 6px }
.status:empty { display: none }
.status.error { border-color: var(--danger); background: var(--danger-soft) }
.status.warn { border-color: var(--warn); background: var(--warn-soft) }
.status.ok { border-color: var(--success); background: var(--success-soft) }
.empty { padding: 28px; text-align: center; color: var(--muted); border: 1px dashed var(--hairline); border-radius: var(--radius) }
.badge { display: inline-flex; align-items: center; gap: 4px; padding: 1px 8px; border-radius: 999px; font-size: .76rem; font-weight: 600; border: 1px solid var(--hairline); background: var(--surface); color: var(--muted); white-space: nowrap }
.badge.ok { color: var(--success); background: var(--success-soft); border-color: transparent }
.badge.warn { color: var(--warn); background: var(--warn-soft); border-color: transparent }
.badge.danger { color: var(--danger); background: var(--danger-soft); border-color: transparent }
.badge.accent { color: var(--accent); background: var(--accent-soft); border-color: transparent }
.scroll { overflow-x: auto; max-width: 100% }
table { width: 100%; border-collapse: collapse; font-size: .88rem }
th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid var(--hairline); vertical-align: top }
th { font-weight: 600; color: var(--muted); font-size: .8rem; text-transform: uppercase; letter-spacing: .04em; white-space: nowrap }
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
.builder-group { border: 1px solid var(--hairline); border-radius: 8px; padding: 10px; display: grid; gap: 8px; background: var(--surface) }
.builder-group .builder-group { background: var(--raised) }
.builder-cond { display: flex; flex-wrap: wrap; gap: 8px; align-items: end; padding: 8px; border: 1px solid var(--hairline); border-radius: 8px; background: var(--raised) }
.builder-cond > label { flex: 1 1 140px }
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
dialog::backdrop { background: rgba(28, 25, 23, .45) }
.embed header.chrome { display: none }
.embed main { padding-top: 12px }
@media (max-width: 520px) { body { font-size: 14px } .wrap { width: calc(100% - 20px) } .card { padding: 12px } }
@media (prefers-reduced-motion: no-preference) { button, nav.tabs button { transition: background .12s, border-color .12s } }
`;
