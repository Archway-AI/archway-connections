// Exact audience size without streaming profile ids: the same compile and read snapshot as live resolution, wrapped in COUNT(*).
import { assertAudienceIrBounds, AudienceCompileError, AudienceIRSchema, PostgresWarehouseDriver } from "@archwayai/connections-cdp";
import type { AudienceIR, CompileAudienceOptions } from "@archwayai/connections-cdp";
import type { Hono } from "hono";
import { z } from "zod";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { errorFacts } from "../safe-error.ts";
import { loadDataGraphSnapshot } from "./data-graph.ts";

type PgClientLike = {
  query: <T>(text: string, values?: readonly unknown[]) => Promise<{ rows: T[] }>;
  release: () => void;
};

type CountOutcome =
  | { readonly kind: "counted"; readonly count: number }
  | { readonly kind: "audience_not_found" }
  | { readonly kind: "invalid_audience_ir" };

/** Registers `POST /workspaces/:ws/cdp/audiences/count`; `audienceContext` is the same use enum the resolve route accepts. */
export function mountAudienceCountRoute(
  admin: Hono,
  deps: Deps,
  workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
  audienceContext: z.ZodType<NonNullable<CompileAudienceOptions["context"]>>,
): void {
  const CountRequestSchema = z
    .strictObject({
      ir: AudienceIRSchema.optional(),
      audience_id: z.string().uuid().optional(),
      context: audienceContext.default("internal_personalization"),
    })
    .refine((body) => (body.ir === undefined) !== (body.audience_id === undefined), { message: "Send exactly one of ir and audience_id." });

  admin.post("/workspaces/:ws/cdp/audiences/count", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawJson: unknown = await c.req.json().catch(() => null);
    if (rawJson && typeof rawJson === "object" && "ir" in rawJson) {
      try {
        assertAudienceIrBounds((rawJson as { ir?: unknown }).ir);
      } catch (err) {
        return c.json({ error: "count_refused", detail: err instanceof Error ? err.message : "invalid audience IR" }, 400);
      }
    }
    const body = CountRequestSchema.safeParse(rawJson);
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);

    const nowIso = nowOf(deps).toISOString();
    const pool = (deps.db as unknown as { $client: { connect: () => Promise<PgClientLike> } }).$client;
    const client = await pool.connect();
    let inReadTx = false;
    try {
      await client.query("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY");
      inReadTx = true;
      await client.query("SET LOCAL statement_timeout = '10000'");
      await client.query("SET LOCAL lock_timeout = '3000'");
      const outcome = await countIn(client, w.id, body.data.ir, body.data.audience_id, {
        context: body.data.context,
        nowIso,
      });
      await client.query("COMMIT");
      inReadTx = false;
      switch (outcome.kind) {
        case "audience_not_found": return c.json({ error: "audience_not_found" }, 404);
        case "invalid_audience_ir": return c.json({ error: "invalid_audience_ir" }, 400);
        case "counted": return c.json({ as_of: nowIso, count: outcome.count });
      }
    } catch (err) {
      if (inReadTx) await client.query("ROLLBACK").catch(() => {});
      if (err instanceof AudienceCompileError) return c.json({ error: "count_refused", detail: err.message }, 400);
      const facts = errorFacts(err);
      const pgCode = facts.code ?? facts.cause_code;
      deps.log?.({ level: "warn", msg: "audience count failed", ...facts });
      if (pgCode === "57014") return c.json({ error: "count_refused", detail: "query_timeout" }, 400);
      if (pgCode === "22P02" || pgCode === "22007") return c.json({ error: "count_refused", detail: "invalid_query_value" }, 400);
      return c.json({ error: "internal_error" }, 500);
    } finally {
      client.release();
    }
  });
}

async function countIn(
  client: PgClientLike,
  workspaceId: string,
  inline: AudienceIR | undefined,
  audienceId: string | undefined,
  options: { readonly context: NonNullable<CompileAudienceOptions["context"]>; readonly nowIso: string },
): Promise<CountOutcome> {
  const { graph, version } = await loadDataGraphSnapshot(client, workspaceId);
  let ir = inline;
  if (audienceId !== undefined) {
    const saved = await client.query<{ ir_json: unknown; graph_usable: boolean }>(
      "SELECT ir_json, graph_usable FROM cdp_audiences WHERE workspace_id = $1::uuid AND audience_id = $2::uuid",
      [workspaceId, audienceId],
    );
    const row = saved.rows[0];
    if (!row) return { kind: "audience_not_found" };
    try {
      assertAudienceIrBounds(row.ir_json);
    } catch {
      return { kind: "invalid_audience_ir" };
    }
    const parsed = AudienceIRSchema.safeParse(row.ir_json);
    if (!parsed.success || !row.graph_usable) return { kind: "invalid_audience_ir" };
    ir = parsed.data;
  }
  if (ir === undefined) throw new AudienceCompileError("Send exactly one of ir and audience_id.");
  const compiled = new PostgresWarehouseDriver().compileAudience({ ...ir, workspaceId }, graph, {
    context: options.context,
    audienceMemberships: version > 0 ? "published" : undefined,
    nowIso: options.nowIso,
    reconcileConsentWithdrawals: true,
    omitOrderBy: true,
  });
  const result = await client.query<{ count: string }>(`SELECT count(*)::bigint AS count FROM (${compiled.sql}) audience`, [...compiled.params]);
  return { kind: "counted", count: Number(result.rows[0]?.count ?? 0) };
}
