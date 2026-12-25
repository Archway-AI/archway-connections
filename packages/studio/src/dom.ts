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

export function field(label: string, control: HTMLElement, hint?: string): HTMLLabelElement {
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
        const tr = el("tr", r.onSelect ? { class: "clickable", tabindex: 0, "aria-selected": r.selected ? "true" : "false" } : undefined, r.cells.map((c) => el("td", undefined, c)));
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
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? String(iso) : d.toLocaleString();
}

/**
 * A modal confirmation. Resolves true only when the operator presses the confirm button.
 * With `typeToConfirm`, the button stays disabled until the operator types that exact text.
 */
export function confirmDialog(title: string, body: Child, confirmLabel: string, opts: { readonly tone?: "danger" | "accent"; readonly typeToConfirm?: string } = {}): Promise<boolean> {
  return new Promise((resolve) => {
    const dialog = el("dialog", { "aria-labelledby": "confirm-title" });
    const finish = (ok: boolean) => {
      dialog.close();
      dialog.remove();
      resolve(ok);
    };
    dialog.addEventListener("cancel", () => finish(false));
    const confirm = button(confirmLabel, () => finish(true), { class: opts.tone === "danger" ? "danger" : undefined, disabled: opts.typeToConfirm !== undefined });
    const typed = opts.typeToConfirm === undefined ? null : input({ class: "mono", autocomplete: "off", spellcheck: "false" }, (v) => {
      confirm.disabled = v !== opts.typeToConfirm;
    });
    append(dialog, [
      el("h2", { id: "confirm-title" }, title),
      el("div", { class: "stack" }, body, typed ? field(`Type ${opts.typeToConfirm} to confirm`, typed) : null),
      el("div", { class: "row" }, button("Cancel", () => finish(false), { class: "ghost" }), confirm),
    ]);
    document.body.appendChild(dialog);
    dialog.showModal();
    (typed ?? confirm).focus();
  });
}
