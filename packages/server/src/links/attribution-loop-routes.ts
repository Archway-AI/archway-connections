// GET /workspaces/:ws/links/attribution?days=30&currency=USD  The link attribution report (attribution-loop.ts). `days` is a whole number from 1 to 365 (default 30);
// `currency` an ISO 4217 code (default: the currency of the most attributed orders).
// Mount it before `mountAdminLinkRoutes`: that module's `/workspaces/:ws/links/:id` answers 404 for any id that is not a UUID, so a later route of this path would never be reached.
import type { Context, Hono } from "hono";
import type { workspaces } from "../db/schema.ts";
import type { Deps } from "../deps.ts";
import { DEFAULT_REPORT_DAYS, linkAttributionReport, MAX_REPORT_DAYS } from "./attribution-loop.ts";

type WorkspaceRow = typeof workspaces.$inferSelect;

/** The `days` and `currency` of a report request, or the answer that refuses them. The creator credit report (creators/routes.ts) takes the same query. */
export function reportQueryOf(c: Context): { days: number; currency?: string } | Response {
  const rawDays = c.req.query("days");
  const days = rawDays === undefined ? DEFAULT_REPORT_DAYS : /^[0-9]{1,3}$/.test(rawDays) ? Number(rawDays) : NaN;
  if (!Number.isInteger(days) || days < 1 || days > MAX_REPORT_DAYS) return c.json({ error: "invalid_days", min: 1, max: MAX_REPORT_DAYS }, 400);
  const currency = c.req.query("currency");
  if (currency !== undefined && !/^[A-Za-z]{3}$/.test(currency)) return c.json({ error: "invalid_currency" }, 400);
  return { days, ...(currency ? { currency } : {}) };
}

export function mountLinkAttributionRoutes(admin: Hono, deps: Deps, workspaceOf: (ref: string) => Promise<WorkspaceRow | undefined>): void {
  admin.get("/workspaces/:ws/links/attribution", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const q = reportQueryOf(c);
    if (q instanceof Response) return q;
    const report = await linkAttributionReport(deps, w.id, q);
    return c.json(report, 200, { "cache-control": "no-store" });
  });
}
