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
import { metricsView } from "./views/metrics.ts";
import { objectsView } from "./views/objects.ts";
import { suppressionsView } from "./views/suppressions.ts";
import { isStudioTab, STUDIO_TAB_LABELS } from "./tabs.ts";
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
  journeys: (ctx) => audiencesView(ctx, true),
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

  const statusLine = el("div", { class: "status", role: "status", tabindex: -1 });
  const status = (message: string, tone: Tone = "info") => {
    statusLine.className = tone === "info" ? "status" : `status ${tone}`;
    statusLine.textContent = message;
    if (tone === "error") statusLine.focus();
  };
  const workspaceLabel = el("bdi");
  const sessionBar = el("div", { class: "session", hidden: true }, workspaceLabel);
  const nav = el("nav", { class: "studio-menu", role: "tablist", "aria-label": "Connections sections", hidden: true });
  const viewBox = el("div", { class: "stack", role: "tabpanel" });
  const hosted = config.embed && config.frameOrigins.length > 0 && window.parent !== window;

  const themes = [{ value: "system", label: "System" }, { value: "light", label: "Light" }, { value: "dark", label: "Dark" }] as const;
  const account = el("details", { class: "studio-account" }, el("summary", undefined, "Account"));
  const themeChoices = el("div", { class: "stack", "aria-label": "Theme" });
  for (const { value, label } of themes) {
    themeChoices.appendChild(button(label, () => {
      if (value === "system") delete document.documentElement.dataset.theme;
      else document.documentElement.dataset.theme = value;
      for (const choice of Array.from(themeChoices.children)) {
        choice.setAttribute("aria-pressed", String(choice.textContent === label));
      }
    }, { class: "ghost", "aria-pressed": String(value === "system") }));
  }
  account.appendChild(themeChoices);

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
    signOut.hidden = true;
    if (hosted) {
      replace(viewBox, el("section", { class: "studio-sign-in studio-session-ended stack", role: "status" },
        logo(),
        el("h1", undefined, message ?? "Your Console session ended"),
        el("p", undefined, "Return to Console and sign in again to open Connections.")));
      status("");
    } else {
      replace(viewBox, connectForm());
      if (message) status(message, tone);
    }
  };

  const fail = (err: unknown, doing: string) => {
    if (session?.controller.signal.aborted) return;
    if (err instanceof StudioApiError && err.code === "unauthorized") return disconnect(errorText(err, doing), "error");
    status(errorText(err, doing), "error");
    if (err instanceof StudioApiError && err.serverError) {
      statusLine.append(el("details", undefined, el("summary", undefined, "For developers"), el("code", undefined, err.serverError)));
    }
  };

  const show = (next: StudioTab, eventId?: string) => {
    if (!session) return;
    tab = next;
    disposeView();
    history.replaceState(null, "", `#${next}`);
    for (const b of Array.from(nav.children)) if (b.getAttribute("data-tab")) b.setAttribute("aria-selected", String(b.getAttribute("data-tab") === (next === "journeys" ? "audiences" : next)));
    status("");
    const current = session;
    const ctx: ViewContext = { hosted, api: current.api, status, fail, onDispose: (fn) => current.disposers.push(fn), open: (target) => show(target), openEvent: (id) => show("inspector", id), ...(eventId ? { eventId } : {}) };
    replace(viewBox, VIEWS[next](ctx));
  };
  const sections = [
    ["destinations", "", "M5 19 18 6 M6 6h12v12"],
    ["audiences", "People", "M4 19v-2a5 5 0 0 1 10 0v2 M6 7a3 3 0 1 0 6 0a3 3 0 1 0-6 0 M16 5q6 3 0 6 M17 13q4 1 4 6"],
    ["metrics", "", "M12 3l2.5 5.5 6.5 1-4.5 4.5 1 6.5-5.5-3-5.5 3 1-6.5L3 9.5l6.5-1z"],
    ["suppressions", "", "M6 10h12v10H6z M8 10V7a4 4 0 0 1 8 0v3"],
    ["objects", "Data", "M4 4h6v6H4z M14 4h6v6h-6z M4 14h6v6H4z M14 14h6v6h-6z"],
    ["inspector", "Check", "M4 18V9 M10 18V4 M16 18v-6 M3 21h18"],
    ["governance", "", "M4 12l5 5L20 6"],
  ] as const;
  for (const [name, heading, path] of sections) {
    if (heading) nav.appendChild(el("span", { class: "menu-group", role: "presentation" }, heading));
    nav.appendChild(el("button", { type: "button", role: "tab", "data-tab": name, "aria-selected": "false", on: { click: () => show(name) } },
      svg("svg", { width: 15, height: 15, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 1.65, "aria-hidden": true }, svg("path", { d: path })),
      STUDIO_TAB_LABELS[name]));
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
    signOut.hidden = false;
    show(tab);
  };

  function connectForm(): HTMLElement {
    const workspace = input({ value: config.defaultWorkspace, placeholder: "Workspace ID or short name", autocapitalize: "none", spellcheck: "false", autocomplete: "off", required: true });
    const token = input({ type: "password", placeholder: "Enter key", autocomplete: "off", spellcheck: "false", required: true });
    const secure = window.isSecureContext;
    const form = el("form", { class: "studio-sign-in stack", autocomplete: "off" },
      logo(), el("h1", undefined, "Sign in to Connections"),
      el("p", undefined, "The key stays in this tab."),
      el("fieldset", { class: "stack", disabled: !secure },
        field("Workspace", workspace),
        field("Admin key or Console token", token),
        el("button", { type: "submit" }, "Connect")));
    form.addEventListener("submit", (ev) => {
      ev.preventDefault();
      const t = token.value.trim();
      token.value = "";
      void connect(workspace.value.trim(), t);
    });
    if (!secure) status("Open the Studio over HTTPS or on a loopback address to connect.", "error");
    return form;
  }

  const signOut = button("Sign out", () => {
    account.open = false;
    disconnect("Signed out. The key was cleared.");
  }, { class: "ghost", hidden: true });
  themeChoices.appendChild(signOut);
  addEventListener("pagehide", () => disconnect());

  if (config.embed) document.body.classList.add("embed");
  if (hosted) {
    addEventListener("message", (ev: MessageEvent) => {
      if (ev.source !== window.parent || !config.frameOrigins.includes(ev.origin)) return;
      const d = ev.data as { schema?: unknown; type?: unknown; workspace?: unknown; token?: unknown } | null;
      if (!d || d.schema !== CONSOLE_FRAME_SCHEMA) return;
      if (d.type === "session" && typeof d.workspace === "string" && typeof d.token === "string") void connect(d.workspace, d.token);
      if (d.type === "end_session") disconnect();
    });
    for (const origin of config.frameOrigins) window.parent.postMessage({ schema: CONSOLE_FRAME_SCHEMA, type: "ready" }, origin);
  }

  replace(mount,
    el("header", { class: "chrome" },
      el("div", { class: "bar" },
        el("div", { class: "brand" }, logo(), "Connections", sessionBar),
        account)),
    el("main", { class: "studio-layout" }, nav, el("section", { class: "studio-content stack" }, statusLine, viewBox)));
  replace(viewBox, hosted
    ? el("div", { class: "studio-sign-in", role: "status" }, "Waiting for Console…")
    : connectForm());
}

function logo(): SVGElement {
  return svg("svg", { width: 28, height: 28, viewBox: "0 0 30 30", "aria-hidden": "true" },
    svg("rect", { width: 30, height: 30, rx: 7, fill: "#171717" }),
    svg("path", { fill: "none", stroke: "#fff", "stroke-width": 3, d: "M7 22L15 7L23 22" }));
}
