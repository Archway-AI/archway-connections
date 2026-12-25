// The Studio page shell: connect form, session, tabs, theme, embed mode. Runs in the browser only.
// The credential lives in this closure. It never touches storage, cookies or URLs, and is dropped on disconnect and pagehide.

import { StudioApiClient, StudioApiError } from "./api-client.ts";
import { button, el, field, input, replace, svg } from "./dom.ts";
import { audiencesView } from "./views/audiences.ts";
import type { Tone, ViewContext } from "./views/context.ts";
import { errorText } from "./views/context.ts";
import { destinationsView } from "./views/destinations.ts";
import { governanceView } from "./views/governance.ts";
import { inspectorView } from "./views/inspector.ts";
import { journeysView } from "./views/journeys.ts";
import { metricsView } from "./views/metrics.ts";
import { objectsView } from "./views/objects.ts";
import { suppressionsView } from "./views/suppressions.ts";
import { isStudioTab, STUDIO_TAB_LABELS, STUDIO_TABS } from "./tabs.ts";
import type { StudioTab } from "./tabs.ts";

/** Message contract for `archway.console-frame.v1` hosts. The host posts a session; the Studio posts `ready` once listening. */
export const CONSOLE_FRAME_SCHEMA = "archway.console-frame.v1";

export interface StudioClientConfig {
  readonly apiBase: string;
  readonly embed: boolean;
  readonly initialTab: StudioTab;
  readonly defaultWorkspace: string;
  /** Console origins allowed to post a session into an embedded Studio. Empty outside embed mode. */
  readonly frameOrigins: readonly string[];
}

const VIEWS: Readonly<Record<StudioTab, (ctx: ViewContext) => HTMLElement>> = {
  inspector: inspectorView,
  destinations: destinationsView,
  governance: governanceView,
  audiences: audiencesView,
  journeys: journeysView,
  objects: objectsView,
  suppressions: suppressionsView,
  metrics: metricsView,
};

export function readConfig(doc: Document): StudioClientConfig {
  const raw = doc.getElementById("studio-config")?.textContent ?? "{}";
  const c = JSON.parse(raw) as Partial<StudioClientConfig>;
  return {
    apiBase: typeof c.apiBase === "string" ? c.apiBase : "/admin/v1",
    embed: c.embed === true,
    initialTab: isStudioTab(c.initialTab) ? c.initialTab : "inspector",
    defaultWorkspace: typeof c.defaultWorkspace === "string" ? c.defaultWorkspace : "",
    frameOrigins: Array.isArray(c.frameOrigins) ? c.frameOrigins.filter((o): o is string => typeof o === "string") : [],
  };
}

interface Session { readonly api: StudioApiClient; readonly controller: AbortController; readonly disposers: (() => void)[] }

export function boot(): void {
  const config = readConfig(document);
  const mount = document.getElementById("studio-root");
  if (!mount) return;
  let session: Session | null = null;
  const fromHash = location.hash.slice(1);
  let tab: StudioTab = isStudioTab(fromHash) ? fromHash : config.initialTab;

  const statusLine = el("p", { class: "status", role: "status", tabindex: -1 });
  const status = (message: string, tone: Tone = "info") => {
    statusLine.className = tone === "info" ? "status" : `status ${tone}`;
    statusLine.textContent = message;
    if (tone === "error") statusLine.focus();
  };
  const workspaceLabel = el("bdi", { class: "mono" });
  const sessionBar = el("div", { class: "session", hidden: true }, workspaceLabel);
  const nav = el("nav", { class: "tabs", role: "tablist", "aria-label": "Studio sections", hidden: true });
  const viewBox = el("div", { class: "stack", role: "tabpanel" });

  const themes = ["system", "light", "dark"] as const;
  let theme: (typeof themes)[number] = "system";
  const themeButton = button("Theme: system", () => {
    theme = themes[(themes.indexOf(theme) + 1) % themes.length]!;
    if (theme === "system") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = theme;
    themeButton.textContent = `Theme: ${theme}`;
  }, { class: "ghost" });

  let connectSeq = 0;
  let pendingController: AbortController | null = null;
  let pendingApi: StudioApiClient | null = null;

  const disposeView = () => {
    for (const fn of session?.disposers.splice(0) ?? []) fn();
  };
  const abortPending = () => {
    connectSeq += 1;
    pendingController?.abort();
    pendingController = null;
    pendingApi?.forget();
    pendingApi = null;
  };
  const disconnect = (message?: string, tone: Tone = "info") => {
    abortPending();
    disposeView();
    session?.controller.abort();
    session?.api.forget();
    session = null;
    sessionBar.hidden = true;
    nav.hidden = true;
    workspaceLabel.textContent = "";
    replace(viewBox, connectForm());
    if (message) status(message, tone);
  };

  const fail = (err: unknown, doing: string) => {
    if (session?.controller.signal.aborted) return;
    if (err instanceof StudioApiError && err.code === "unauthorized") return disconnect(errorText(err, doing), "error");
    status(errorText(err, doing), "error");
  };

  const show = (next: StudioTab) => {
    if (!session) return;
    tab = next;
    disposeView();
    history.replaceState(null, "", `#${next}`);
    for (const b of Array.from(nav.children)) b.setAttribute("aria-selected", String(b.getAttribute("data-tab") === next));
    status("");
    const current = session;
    const ctx: ViewContext = { api: current.api, status, fail, onDispose: (fn) => current.disposers.push(fn), open: (target) => show(target) };
    replace(viewBox, VIEWS[next](ctx));
  };
  for (const name of STUDIO_TABS) {
    nav.appendChild(el("button", { type: "button", role: "tab", "data-tab": name, "aria-selected": "false", on: { click: () => show(name) } }, STUDIO_TAB_LABELS[name]));
  }

  const connect = async (workspace: string, token: string) => {
    abortPending();
    const seq = connectSeq;
    disposeView();
    session?.controller.abort();
    session?.api.forget();
    session = null;
    const controller = new AbortController();
    let api: StudioApiClient;
    try {
      api = new StudioApiClient({ workspace, token, apiBase: config.apiBase, signal: controller.signal, init: { mode: "same-origin" } });
    } catch {
      return status("Enter a workspace slug or UUID and a key or token.", "error");
    }
    pendingController = controller;
    pendingApi = api;
    status("Connecting…");
    try {
      await api.listDestinations();
    } catch (err) {
      api.forget();
      if (pendingController === controller) { pendingController = null; pendingApi = null; }
      if (seq !== connectSeq || controller.signal.aborted) return;
      return status(err instanceof StudioApiError && (err.code === "forbidden" || err.code === "not_found") ? "That workspace is not available to this credential." : errorText(err, "connect"), "error");
    }
    if (pendingController === controller) { pendingController = null; pendingApi = null; }
    if (seq !== connectSeq || controller.signal.aborted) {
      api.forget();
      return;
    }
    session = { api, controller, disposers: [] };
    workspaceLabel.textContent = workspace;
    sessionBar.hidden = false;
    nav.hidden = false;
    show(tab);
  };

  function connectForm(): HTMLElement {
    const workspace = input({ value: config.defaultWorkspace, placeholder: "Slug or UUID", autocapitalize: "none", spellcheck: "false", autocomplete: "off", required: true });
    const token = input({ type: "password", autocomplete: "off", spellcheck: "false", required: true });
    const secure = window.isSecureContext;
    const form = el("form", { class: "card stack", autocomplete: "off" },
      el("h2", undefined, "Connect a workspace"),
      el("fieldset", { class: "stack", disabled: !secure },
        field("Workspace", workspace),
        field("Admin key or Console session token", token, "Held in this tab's memory only. Leaving the page or disconnecting forgets it."),
        el("button", { type: "submit" }, "Connect")));
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const t = token.value.trim();
      token.value = "";
      void connect(workspace.value.trim(), t);
    });
    if (!secure) status("Open the Studio over HTTPS or on a loopback address to connect.", "error");
    return el("div", { class: "split" }, form,
      el("aside", { class: "card soft stack" },
        el("h2", undefined, "Connections Studio"),
        el("p", undefined, "Inspect live events and orders, run destination dry runs and replays, set purchase and refund amounts, govern tracking plans and consent, build and export audiences, import profiles from CSV, run cohort syncs, manage custom objects and suppressions, explore event metrics, and simulate journeys."),
        el("p", { class: "muted" }, "An admin key gives full access to this workspace. A Console session maps owner and admin to operator, and member and viewer to read-only. Read-only roles can look but the server refuses their changes.")));
  }

  const signOut = button("Disconnect", () => disconnect("Disconnected. The credential was cleared."), { class: "ghost" });
  sessionBar.appendChild(signOut);
  addEventListener("pagehide", () => disconnect());

  if (config.embed) document.body.classList.add("embed");
  if (config.embed && config.frameOrigins.length && window.parent !== window) {
    addEventListener("message", (ev: MessageEvent) => {
      if (ev.source !== window.parent || !config.frameOrigins.includes(ev.origin)) return;
      const d = ev.data as { schema?: unknown; type?: unknown; workspace?: unknown; token?: unknown } | null;
      if (!d || d.schema !== CONSOLE_FRAME_SCHEMA) return;
      if (d.type === "session" && typeof d.workspace === "string" && typeof d.token === "string") void connect(d.workspace, d.token);
      if (d.type === "end_session") disconnect("The Console ended this session.");
    });
    for (const origin of config.frameOrigins) window.parent.postMessage({ schema: CONSOLE_FRAME_SCHEMA, type: "ready" }, origin);
  }

  replace(mount,
    el("header", { class: "chrome" },
      el("div", { class: "wrap bar" },
        el("div", { class: "brand" }, logo(), "Connections Studio"),
        el("div", { class: "session" }, sessionBar, themeButton))),
    el("main", { class: "wrap stack" }, statusLine, nav, viewBox));
  replace(viewBox, connectForm());
}

function logo(): SVGElement {
  return svg("svg", { width: 28, height: 28, viewBox: "0 0 30 30", "aria-hidden": "true" },
    svg("path", { fill: "currentColor", "fill-rule": "evenodd", d: "M2 27V15a13 13 0 0 1 26 0v12h-5V15a8 8 0 0 0-16 0v12z" }),
    svg("path", { fill: "#0F766E", d: "M11 27V15a4 4 0 0 1 8 0v12z" }));
}
