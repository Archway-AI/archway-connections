// Admin routes for the reconciliation scorecard and Data Manager request diagnostics. app.ts mounts them on the authenticated admin app, which already
// checks the caller and the workspace. Every answer is free of personal data and secrets, and is never cached.
import { and, eq } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { REQUEST_ID_PATTERN, retrieveDataManagerRequestStatus } from "@archwayai/connections-destinations";
import { runWithWorkspaceScope } from "../db/client.ts";
import { destinations } from "../db/schema.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { RECONCILIATION_MAX_DAYS, reconciliationScorecard } from "./reconciliation.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ScorecardQuery = z.strictObject({
  days: z.string().regex(/^\d{1,2}$/).transform(Number).pipe(z.number().int().min(1).max(RECONCILIATION_MAX_DAYS)).default(30),
  currency: z.string().regex(/^[A-Z]{3}$/).optional(),
});
const DiagnosticsBody = z.strictObject({ request_id: z.string().regex(REQUEST_ID_PATTERN) });

export function mountReconciliationRoutes(
  admin: Hono,
  deps: Deps,
  workspaceOf: (ref: string) => Promise<{ id: string; slug: string } | undefined>,
): void {
  admin.get("/workspaces/:ws/reconciliation", async (c) => {
    c.header("cache-control", "private, no-store");
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const q = ScorecardQuery.safeParse(c.req.query());
    if (!q.success) return c.json({ error: "invalid_query", detail: `days must be an integer between 1 and ${RECONCILIATION_MAX_DAYS}; currency a three-letter code` }, 400);
    return c.json(await reconciliationScorecard(deps, w, q.data));
  });

  admin.post("/workspaces/:ws/destinations/:id/diagnostics/data-manager", async (c) => {
    c.header("cache-control", "private, no-store");
    const w = await workspaceOf(c.req.param("ws"));
    const id = c.req.param("id");
    if (!w || !UUID_RE.test(id)) return c.json({ error: "not_found" }, 404);
    const [d] = await runWithWorkspaceScope(w.id, () =>
      deps.db.select().from(destinations).where(and(eq(destinations.id, id), eq(destinations.workspaceId, w.id))),
    );
    if (!d) return c.json({ error: "not_found" }, 404);
    const adapter = Object.hasOwn(deps.adapters, d.type) ? deps.adapters[d.type] : undefined;
    if (d.type !== "google_ads_data_manager" || !adapter) return c.json({ error: "unsupported_destination" }, 400);
    const body = DiagnosticsBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body" }, 400);

    let credentials: Record<string, string>;
    try {
      credentials = await deps.credentials.get({ workspaceId: w.id, destinationId: d.id, type: d.type, ref: d.credentialRef, keys: adapter.credentialKeys });
    } catch {
      return c.json({ error: "missing_credentials" }, 424);
    }
    const result = await retrieveDataManagerRequestStatus({ requestId: body.data.request_id, credentials, fetch: deps.fetch, now: nowOf(deps) });
    if (!result.ok) {
      const { class: errorClass, code, status, retryAfterMs } = result.error;
      return c.json({ error: "data_manager_status_failed", class: errorClass, code, http_status: status ?? null, retry_after_ms: retryAfterMs ?? null }, 502);
    }
    return c.json({ destination_id: d.id, summary: result.summary });
  });
}
