// What every view receives from the shell, and the one place API errors become operator-facing text.

import type { StudioApiClient } from "../api-client.ts";
import { StudioApiError } from "../api-client.ts";
import { requestFailure } from "../model/request-failure.ts";
import { downloadText, el } from "../dom.ts";
import type { Child } from "../dom.ts";
import type { StudioTab } from "../tabs.ts";

export type Tone = "info" | "ok" | "warn" | "error";

export interface ViewContext {
  readonly api: StudioApiClient;
  readonly hosted?: boolean;
  readonly status: (message: string, tone?: Tone) => void;
  /** Reports a failed call. Unauthorized ends the session. */
  readonly fail: (err: unknown, doing: string) => void;
  /** Registers cleanup (timers, listeners) that runs when the operator leaves the view or disconnects. */
  readonly onDispose: (fn: () => void) => void;
  /** Switches to another tab. The current view is disposed. */
  readonly eventId?: string;
  readonly openEvent: (id: string) => void;
  readonly open: (tab: StudioTab) => void;
}

export function errorText(err: unknown, doing: string): string {
  if (!(err instanceof StudioApiError)) return `Could not ${doing}.`;
  if (err.serverError && err.serverError !== "unauthorized" && err.serverError !== "forbidden") {
    return requestFailure(err.serverError, err.detail ?? undefined, err.status);
  }
  switch (err.code) {
    case "unauthorized": return "Access denied. Check the key or sign in again, then reconnect.";
    case "forbidden": return `This role cannot ${doing}.`;
    case "not_found": return `Could not ${doing}: not found.`;
    case "cdp_disabled": return "The optional CDP is disabled on this server.";
    case "conflict": return requestFailure("conflict");
    case "invalid_request": return `Could not ${doing}: ${err.detail ?? err.serverError ?? "invalid request"}.`;
    case "rate_limited": return "Too many requests. Wait a moment and try again.";
    case "network": return `Could not ${doing}: the server did not answer.`;
    default: return `Could not ${doing}: server error.`;
  }
}

export function cdpDisabledState(): HTMLElement {
  return el("div", { class: "empty" },
    el("h3", undefined, "Optional CDP disabled"),
    el("p", undefined, "This server runs Connections without the composable CDP. Audiences, lists, custom objects, suppressions, journeys and cohort syncs appear here when an operator sets CONNECTIONS_CDP_ENABLED=1."));
}

/** Fetches CSV text and offers it as a download. The text is never shown, so a large export costs nothing on the page. */
export async function runCsvExport(ctx: ViewContext, doing: string, filename: string, fetchCsv: () => Promise<string>): Promise<void> {
  try {
    downloadText(filename, await fetchCsv());
    ctx.status(`Downloaded ${filename}.`, "ok");
  } catch (err) {
    ctx.fail(err, doing);
  }
}

export function section(title: string, ...children: Child[]): HTMLElement {
  return el("section", { class: "card stack" }, el("h2", undefined, title), children);
}
