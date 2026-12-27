// Creators and the discount codes that credit them.
//   GET    /workspaces/:ws/creators                            every creator with its code history, by key
//   POST   /workspaces/:ws/creators                            { key, name }
//   PATCH  /workspaces/:ws/creators/:id                        { name }
//   DELETE /workspaces/:ws/creators/:id                        only a creator that never had a code
//   POST   /workspaces/:ws/creators/:id/codes                  { code, starts_at? }
//   POST   /workspaces/:ws/creators/:id/codes/:codeId/end      { ends_at? }
//   GET    /workspaces/:ws/creator-credit?days=30&currency=USD the creator credit report (credit-report.ts), with the query rules of the link attribution report
// An assignment of a code is history. Moving a code ends one row and starts another, and no route removes a row or changes anything of it but its end.
// No silent back-credit: a start is now unless the caller states an earlier one. It is never in the future, and never before the end of another assignment of the same code,
// so the assignments of one code never overlap. A voided assignment (ended at its start) covers no time, so it overlaps nothing and a mistake can be corrected.
// An end is now unless stated, never in the future and never before its start.
// A code is registered only when ingest can store it (`storableCode`), and two codes are compared by `codeKey`. An assignment is checked and written in one transaction under an
// advisory lock for the workspace and the code, so two requests at once give it one owner. The unique index on the open row is the backstop.
import { firstUnstorable } from "@archwayai/connections-spec";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import type { Db } from "../db/client.ts";
import { codeKey, creatorCodes, creators } from "../db/schema.ts";
import type { workspaces } from "../db/schema.ts";
import type { Deps } from "../deps.ts";
import { inTransaction, nowOf } from "../deps.ts";
import { reportQueryOf } from "../links/attribution-loop-routes.ts";
import { errorFacts } from "../safe-error.ts";
import { hasContactDetail, storableCode } from "../sources/discount-codes.ts";
import { creatorCreditReport } from "./credit-report.ts";

type WorkspaceRow = typeof workspaces.$inferSelect;
type CreatorRow = typeof creators.$inferSelect;
type CodeRow = typeof creatorCodes.$inferSelect;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** A time with an offset. No order is older than the year 2000, and JavaScript misreads how PostgreSQL writes a time of the first century or with an old zone offset. */
const Instant = z.iso.datetime({ offset: true }).transform((v) => new Date(v)).refine((d) => d.getUTCFullYear() >= 2000, "before the year 2000");
const Name = z.string().trim().min(1).max(120).refine((n) => !firstUnstorable(n), "cannot be stored");
const CreateCreator = z.strictObject({ key: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/), name: Name });
const RenameCreator = z.strictObject({ name: Name });
const AssignCode = z.strictObject({ code: z.string(), starts_at: Instant.optional() });
const EndCode = z.strictObject({ ends_at: Instant.optional() });

const codeView = (r: CodeRow) => ({ id: r.id, code: r.code, starts_at: r.startsAt.toISOString(), ends_at: r.endsAt?.toISOString() ?? null });
const creatorView = (r: CreatorRow, codes: readonly CodeRow[]) => ({
  id: r.id, key: r.key, name: r.name, created_at: r.createdAt.toISOString(), updated_at: r.updatedAt.toISOString(), codes: codes.map(codeView),
});
/** The PostgreSQL error code of a failed statement. Drizzle wraps the error of the driver. */
const sqlState = (err: unknown): string | undefined => errorFacts(err).cause_code ?? errorFacts(err).code;

async function creatorOf(db: Db, workspaceId: string, id: string): Promise<CreatorRow | undefined> {
  if (!UUID_RE.test(id)) return undefined;
  const [row] = await db.select().from(creators).where(and(eq(creators.workspaceId, workspaceId), eq(creators.id, id)));
  return row;
}

const codesOf = (db: Db, workspaceId: string, creatorId?: string) =>
  db.select().from(creatorCodes)
    .where(and(eq(creatorCodes.workspaceId, workspaceId), creatorId ? eq(creatorCodes.creatorId, creatorId) : undefined))
    .orderBy(asc(creatorCodes.startsAt), asc(creatorCodes.createdAt), asc(creatorCodes.id));

/** Held until the transaction ends. Its own statement, so the statements after it read what the previous holder committed. */
const lockCode = (tx: Deps, workspaceId: string, code: string) =>
  tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`connections:creator-code:${workspaceId}:`}::text || ${codeKey(code)}, 0))`);

export function mountCreatorRoutes(admin: Hono, deps: Deps, workspaceOf: (ref: string) => Promise<WorkspaceRow | undefined>): void {
  admin.get("/workspaces/:ws/creator-credit", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const q = reportQueryOf(c);
    if (q instanceof Response) return q;
    return c.json(await creatorCreditReport(deps, w.id, q), 200, { "cache-control": "no-store" });
  });

  admin.get("/workspaces/:ws/creators", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rows = await deps.db.select().from(creators).where(eq(creators.workspaceId, w.id)).orderBy(asc(creators.key));
    const codes = Map.groupBy(await codesOf(deps.db, w.id), (r) => r.creatorId);
    return c.json({ creators: rows.map((r) => creatorView(r, codes.get(r.id) ?? [])) });
  });

  admin.post("/workspaces/:ws/creators", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = CreateCreator.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    if (hasContactDetail(body.data.name)) return c.json({ error: "contact_detail" }, 400);
    const now = nowOf(deps);
    const [row] = await deps.db.insert(creators).values({ workspaceId: w.id, ...body.data, createdAt: now, updatedAt: now })
      .onConflictDoNothing({ target: [creators.workspaceId, creators.key] }).returning();
    return row ? c.json(creatorView(row, []), 201) : c.json({ error: "key_conflict" }, 409);
  });

  admin.patch("/workspaces/:ws/creators/:id", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const existing = w ? await creatorOf(deps.db, w.id, c.req.param("id")) : undefined;
    if (!w || !existing) return c.json({ error: "not_found" }, 404);
    const body = RenameCreator.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    if (hasContactDetail(body.data.name)) return c.json({ error: "contact_detail" }, 400);
    const [row] = await deps.db.update(creators).set({ name: body.data.name, updatedAt: nowOf(deps) }).where(eq(creators.id, existing.id)).returning();
    return row ? c.json(creatorView(row, await codesOf(deps.db, w.id, row.id))) : c.json({ error: "not_found" }, 404);
  });

  admin.delete("/workspaces/:ws/creators/:id", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const existing = w ? await creatorOf(deps.db, w.id, c.req.param("id")) : undefined;
    if (!w || !existing) return c.json({ error: "not_found" }, 404);
    try {
      await deps.db.delete(creators).where(eq(creators.id, existing.id));
    } catch (err) {
      // No route deletes a code, so the foreign key refuses exactly the creators that ever had one.
      if (sqlState(err) === "23503") return c.json({ error: "creator_has_codes" }, 409);
      throw err;
    }
    return c.json({ deleted: true, id: existing.id });
  });

  admin.post("/workspaces/:ws/creators/:id/codes", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const creator = w ? await creatorOf(deps.db, w.id, c.req.param("id")) : undefined;
    if (!w || !creator) return c.json({ error: "not_found" }, 404);
    const body = AssignCode.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    const code = body.data.code.trim();
    if (!storableCode(code)) return c.json({ error: "invalid_code" }, 400);
    try {
      return await inTransaction(deps, async (tx) => {
        await lockCode(tx, w.id, code);
        const now = nowOf(tx);
        const startsAt = body.data.starts_at ?? now;
        if (startsAt > now) return c.json({ error: "starts_in_future" }, 400);
        const sameCode = and(eq(creatorCodes.workspaceId, w.id), eq(codeKey(creatorCodes.code), codeKey(code)));
        const [open] = await tx.db.select({ id: creators.id, key: creators.key }).from(creatorCodes)
          .innerJoin(creators, eq(creators.id, creatorCodes.creatorId)).where(and(sameCode, isNull(creatorCodes.endsAt))).limit(1);
        if (open) return c.json({ error: "code_in_use", creator: open }, 409);
        const [later] = await tx.db.select({ id: creatorCodes.id }).from(creatorCodes).where(and(sameCode, gt(creatorCodes.endsAt, startsAt), gt(creatorCodes.endsAt, creatorCodes.startsAt))).limit(1);
        if (later) return c.json({ error: "overlaps_earlier_assignment" }, 409);
        const [row] = await tx.db.insert(creatorCodes).values({ workspaceId: w.id, creatorId: creator.id, code, startsAt, createdAt: now }).returning();
        return c.json(codeView(row!), 201);
      });
    } catch (err) {
      if (sqlState(err) === "23505") return c.json({ error: "code_in_use" }, 409);
      // The creator was deleted after it was read.
      if (sqlState(err) === "23503") return c.json({ error: "not_found" }, 404);
      throw err;
    }
  });

  admin.post("/workspaces/:ws/creators/:id/codes/:codeId/end", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const [id, codeId] = [c.req.param("id"), c.req.param("codeId")];
    if (!w || !UUID_RE.test(id) || !UUID_RE.test(codeId)) return c.json({ error: "not_found" }, 404);
    const [found] = await deps.db.select().from(creatorCodes)
      .where(and(eq(creatorCodes.workspaceId, w.id), eq(creatorCodes.creatorId, id), eq(creatorCodes.id, codeId)));
    if (!found) return c.json({ error: "not_found" }, 404);
    const body = EndCode.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    return inTransaction(deps, async (tx) => {
      await lockCode(tx, w.id, found.code);
      const now = nowOf(tx);
      const endsAt = body.data.ends_at ?? now;
      const [row] = await tx.db.select().from(creatorCodes).where(eq(creatorCodes.id, found.id));
      if (!row) return c.json({ error: "not_found" }, 404);
      if (row.endsAt) return c.json({ error: "already_ended" }, 409);
      if (endsAt > now) return c.json({ error: "ends_in_future" }, 400);
      if (endsAt < row.startsAt) return c.json({ error: "ends_before_start" }, 400);
      const [ended] = await tx.db.update(creatorCodes).set({ endsAt }).where(eq(creatorCodes.id, row.id)).returning();
      return c.json(codeView(ended!));
    });
  });
}
