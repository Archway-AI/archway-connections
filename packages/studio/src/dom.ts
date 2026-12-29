// Safe DOM builders. Every value from the API reaches the page as a text node or a checked attribute, never as markup.
// el() refuses event-handler attributes, inline styles and markup-bearing properties, so XSS is ruled out by construction.

export type Child = Node | string | number | null | undefined | false | readonly Child[];
export type AttrValue = string | number | boolean | null | undefined;
export interface Attrs {
  readonly [name: string]: AttrValue | Readonly<Record<string, EventListener>>;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const ATTR_NAME = /^[a-z][a-z0-9-]*(:[a-z][a-z0-9-]*)?$/i;
const REFUSED = /^(on|style$|srcdoc$|formaction$)/i;
const URL_ATTRS = new Set(["href", "src", "action", "xlink:href"]);

function setAttrs(node: Element, attrs: Attrs | undefined): void {
  if (!attrs) return;
  for (const [name, value] of Object.entries(attrs)) {
    if (name === "on") {
      for (const [type, listener] of Object.entries(value as Readonly<Record<string, EventListener>>)) node.addEventListener(type, listener);
      continue;
    }
    if (!ATTR_NAME.test(name) || REFUSED.test(name)) throw new TypeError(`Refused attribute ${name}`);
    if (value === undefined || value === null || value === false) continue;
    const text = value === true ? "" : String(value);
    if (URL_ATTRS.has(name.toLowerCase()) && !/^(#|\/(?!\/)|https:)/i.test(text)) throw new TypeError(`Refused URL in ${name}`);
    node.setAttribute(name, text);
  }
}

function append(node: Node, children: readonly Child[]): void {
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    if (Array.isArray(child)) append(node, child);
    else if (typeof child === "string" || typeof child === "number") node.appendChild(document.createTextNode(String(child)));
    else node.appendChild(child as Node);
  }
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs?: Attrs, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  setAttrs(node, attrs);
  append(node, children);
  return node;
}

export function svg(tag: string, attrs?: Attrs, ...children: Child[]): SVGElement {
  const node = document.createElementNS(SVG_NS, tag) as SVGElement;
  setAttrs(node, attrs);
  append(node, children);
  return node;
}

export function replace(node: Element, ...children: Child[]): void {
  while (node.firstChild) node.removeChild(node.firstChild);
  append(node, children);
}

export function badge(text: string, tone: "ok" | "warn" | "danger" | "accent" | "neutral" = "neutral"): HTMLSpanElement {
  return el("span", { class: tone === "neutral" ? "badge" : `badge ${tone}` }, text);
}

/** Keep the original date or offset timestamp editable without rounding the submitted value. */
export function dateField(label: string, control: HTMLInputElement): HTMLLabelElement {
  const caption = el("span", { "aria-hidden": true });
  const refresh = () => {
    const date = new Date(control.value);
    if (!control.value) return replace(caption, "Choose date");
    if (!Number.isFinite(date.getTime())) return replace(caption, control.value);
    const day = date.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
    replace(caption, control.value.includes("T") ? day + ", " + date.toISOString().slice(11, 16) + " UTC" : day);
  };
  control.setAttribute("aria-label", label);
  control.addEventListener("input", refresh);
  refresh();
  return field(label, el("span", { class: "date-display" }, control, caption));
}

export function field(label: string, control: HTMLElement, hint?: string): HTMLLabelElement {
  if (control.tagName === "SELECT" && !control.getAttribute("aria-label")) control.setAttribute("aria-label", label);
  return el("label", undefined, label, control, hint ? el("span", { class: "muted" }, hint) : null);
}

export function select<T extends string>(options: readonly T[] | readonly (readonly [T, string])[], value: T, onChange: (value: T) => void): HTMLSelectElement {
  const node = el("select", { on: { change: () => onChange(node.value as T) } });
  for (const opt of options) {
    const [v, label] = typeof opt === "string" ? [opt, opt] : opt;
    node.appendChild(el("option", { value: v, selected: v === value }, label));
  }
  return node;
}

export function input(attrs: Attrs, onInput?: (value: string) => void): HTMLInputElement {
  const node = el("input", attrs);
  if (onInput) node.addEventListener("input", () => onInput(node.value));
  return node;
}

export function button(label: string, onClick: () => void, attrs: Attrs = {}): HTMLButtonElement {
  return el("button", { type: "button", ...attrs, on: { click: onClick } }, label);
}

/** A ghost button for inside a clickable table row: its click does not also select the row. */
export function actionButton(label: string, onClick: () => void, ariaLabel?: string, attrs: Attrs = {}): HTMLButtonElement {
  return el("button", { type: "button", class: "ghost", ...(ariaLabel ? { "aria-label": ariaLabel } : {}), ...attrs, on: { click: (ev: Event) => { ev.stopPropagation(); onClick(); } } }, label);
}

/** Saves text as a file through a temporary object URL, revoked right after the click. */
export function downloadText(filename: string, text: string, mime = "text/csv"): void {
  const url = URL.createObjectURL(new Blob([text], { type: `${mime};charset=utf-8` }));
  const link = el("a", { download: filename });
  link.href = url;
  link.hidden = true;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 0);
}

/** A file name safe on every platform. */
export function safeFileName(name: string, fallback: string): string {
  return name.trim().replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || fallback;
}

/** A table whose cells are text or nodes. Rows may be clickable. */
export function table(headers: readonly string[], rows: readonly { readonly cells: readonly Child[]; readonly onSelect?: () => void; readonly selected?: boolean }[]): HTMLElement {
  return el("div", { class: "scroll" },
    el("table", undefined,
      el("thead", undefined, el("tr", undefined, headers.map((h) => el("th", { scope: "col" }, h)))),
      el("tbody", undefined, rows.map((r) => {
        const tr = el("tr", r.onSelect ? { class: "clickable", tabindex: 0, "aria-selected": r.selected ? "true" : "false" } : undefined, r.cells.map((c, i) => el("td", { "data-label": headers[i] ?? "" }, c)));
        if (r.onSelect) {
          const pick = r.onSelect;
          tr.addEventListener("click", pick);
          tr.addEventListener("keydown", (ev) => {
            if (ev.target !== tr) return;
            if ((ev as KeyboardEvent).key === "Enter" || (ev as KeyboardEvent).key === " ") {
              ev.preventDefault();
              pick();
            }
          });
        }
        return tr;
      })),
    ));
}

export function json(value: unknown): HTMLPreElement {
  return el("pre", { class: "mono" }, JSON.stringify(value, null, 2) ?? "");
}

export function kv(entries: readonly (readonly [string, Child])[]): HTMLDListElement {
  return el("dl", { class: "kv" }, entries.map(([k, v]) => [el("dt", undefined, k), el("dd", undefined, v)]));
}

export function metrics(entries: readonly (readonly [string, string | number])[]): HTMLDListElement {
  return el("dl", { class: "metrics" }, entries.map(([k, v]) => el("div", undefined, el("dt", undefined, k), el("dd", undefined, String(v)))));
}

export function empty(text: string): HTMLParagraphElement {
  return el("p", { class: "empty" }, text);
}

export function when(iso: string | null | undefined): string {
  if (!iso) return "Not known";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Not known";
  if (iso.length === 10) return d.toLocaleDateString("en-GB", { timeZone: "UTC", dateStyle: "medium" });
  const now = new Date();
  const time = `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (d.toDateString() === now.toDateString()) return time;
  const day = d.toLocaleDateString("en-GB", { day: "numeric", month: "short",
    ...(now.getFullYear() === d.getFullYear() ? {} : { year: "numeric" as const }) });
  return `${day}, ${time}`;
}

/**
 * A modal confirmation. Resolves true only when the operator presses the confirm button.
 * With `typeToConfirm`, the button stays disabled until the operator types that exact text.
 */
export function confirmDialog(title: string, body: Child, confirmLabel: string, opts: { readonly tone?: "danger" | "accent"; readonly typeToConfirm?: string; readonly confirmPrompt?: string; readonly contextLabel?: string; readonly details?: Child; readonly validate?: () => boolean } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = el("dialog", { class: "editor-dialog confirm-dialog", "aria-labelledby": "confirm-title" });
    const finish = (ok: boolean) => {
      dialog.close();
      dialog.remove();
      resolve(ok);
    };
    dialog.addEventListener("cancel", () => finish(false));
    const confirm = button(confirmLabel, () => { if (!opts.validate || opts.validate()) finish(true); }, { class: opts.tone === "danger" ? "danger" : "primary", disabled: opts.typeToConfirm !== undefined });
    const typed = opts.typeToConfirm === undefined ? null : input({ autocomplete: "off", spellcheck: "false" }, (v) => {
      confirm.disabled = v !== opts.typeToConfirm;
    });
    append(dialog, [
      opts.contextLabel ? el("p", { class: "confirm-context" }, opts.contextLabel) : null,
      el("h2", { id: "confirm-title" }, title),
      el("div", { class: "stack" }, body, typed ? field(opts.confirmPrompt ?? `Type ${opts.typeToConfirm} to confirm`, typed) : null, opts.details),
      el("div", { class: "row dialog-actions" }, button("Cancel", () => finish(false), { class: "ghost" }), confirm),
    ]);
    document.body.appendChild(dialog);
    dialog.showModal();
    (typed ?? confirm).focus();
  });
}


export function tableLoading(headers: readonly string[], rows = 4): HTMLElement {
  const placeholder = () => el("span", { class: "table-skeleton" });
  return el("div", { class: "inventory-frame", role: "status", "aria-label": `Loading ${headers[0]?.toLowerCase() ?? "rows"}` },
    Array.from({ length: rows }, () => el("div", { class: "loading-row", "aria-hidden": "true" },
      el("span", { class: "loading-mark" }),
      el("span", { class: "loading-caption" }, placeholder(), placeholder()),
      placeholder(), placeholder())));
}

export function providerLabel(type: string, name: string, showType = false): HTMLElement {
  const providers: Record<string, [string, string]> = {
    meta_capi: ["∞", "Conversions API"], google_analytics: ["▟", "Web and server"],
    tiktok_events: ["♪", "Events API"], klaviyo: ["K", "Event profiles"], webhook: ["↗", "Webhook"],
  };
  const [mark, description] = Object.hasOwn(providers, type) ? providers[type]! : [name.slice(0, 1), type.replaceAll("_", " ")];
  return el("div", { class: "row" }, el("span", { class: "provider", "data-kind": type, "aria-hidden": "true" }, mark),
    el("div", undefined, name, showType ? el("small", undefined, description) : null));
}
