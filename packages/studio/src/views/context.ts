// What every view receives from the shell, and the one place API errors become operator-facing text.

import type { StudioApiClient } from "../api-client.ts";
import { StudioApiError } from "../api-client.ts";
import { el } from "../dom.ts";
import type { Child } from "../dom.ts";

export type Tone = "info" | "ok" | "warn" | "error";

export interface ViewContext {
  readonly api: StudioApiClient;
  readonly status: (message: string, tone?: Tone) => void;
  /** Reports a failed call. Unauthorized ends the session. */
  readonly fail: (err: unknown, doing: string) => void;
  /** Registers cleanup (timers, listeners) that runs when the operator leaves the view or disconnects. */
  readonly onDispose: (fn: () => void) => void;
}

export function errorText(err: unknown, doing: string): string {
  if (!(err instanceof StudioApiError)) return `Could not ${doing}.`;
  switch (err.code) {
    case "unauthorized": return "Access denied. Check the key or sign in again, then reconnect.";
    case "forbidden": return `This role cannot ${doing}.`;
    case "not_found": return `Could not ${doing}: not found.`;
    case "cdp_disabled": return "The optional CDP is disabled on this server.";
    case "conflict": return `Could not ${doing}: ${err.serverError ?? "conflict"}. Reload and try again.`;
    case "invalid_request": return `Could not ${doing}: ${err.detail ?? err.serverError ?? "invalid request"}.`;
    case "rate_limited": return "Too many requests. Wait a moment and try again.";
    case "network": return `Could not ${doing}: the server did not answer.`;
    default: return `Could not ${doing}: server error.`;
  }
}

export function cdpDisabledState(): HTMLElement {
  return el("div", { class: "empty" },
    el("h3", undefined, "Optional CDP disabled"),
    el("p", undefined, "This server runs Connections without the composable CDP. Audiences, lists, journeys and cohort syncs appear here when an operator sets CONNECTIONS_CDP_ENABLED=1."));
}

export function section(title: string, ...children: Child[]): HTMLElement {
  return el("section", { class: "card stack" }, el("h2", undefined, title), children);
}
