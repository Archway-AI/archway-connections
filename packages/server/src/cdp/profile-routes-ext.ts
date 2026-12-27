// Admin profile routes for Campaigns: batch upsert, event timeline and double opt-in confirmation.
import { randomUUID } from "node:crypto";
import { filterRowByPrivacy } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import type { Deps } from "../deps.ts";
import { inTransaction, nowOf } from "../deps.ts";
import { acquireErasureLocks, canonicalUuid, erasureHashOf, isProfileTombstoned, profileLockKey } from "../lifecycle.ts";
import { invalidateProfileDecisionCache } from "./decision-api.ts";
import { loadDataGraph } from "./data-graph.ts";
import { ProfileUpsertSchema, upsertProfile } from "./profile-upsert.ts";
import { triggerRealtimeAudiences } from "./realtime-evaluator.ts";
import { TcpaEvidenceSchema } from "./tcpa.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type LedgerRow = { consent_id: string; status: string; source: string; endpoint_id: string | null; evidence: Record<string, unknown>; effective_at: string };

const ConfirmDoiSchema = z.object({
  channel: z.enum(["sms", "whatsapp", "email"]).default("sms"),
  purpose: z.string().min(1).max(64).default("marketing"),
});

export const MAX_PROFILE_BATCH = 500;
const ProfileBatchSchema = z.object({ profiles: z.array(z.unknown()).min(1).max(MAX_PROFILE_BATCH) });

const TimelineQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).default(50),
  cursor: z.string().max(512).optional(),
});
// A timeline position: the event's effective time as PostgreSQL text (microseconds, UTC) and its event_id.
const TimelineCursorSchema = z.object({ at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/), id: z.string().min(1).max(256) });
const encodeCursor = (at: string, id: string) => Buffer.from(JSON.stringify({ at, id })).toString("base64url");
function decodeCursor(cursor: string): z.infer<typeof TimelineCursorSchema> | null {
  try {
    const parsed = TimelineCursorSchema.safeParse(JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export function mountProfileRoutesExt(
  admin: Hono,
  deps: Deps,
  workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
): void {
  /**
   * Upserts up to 500 profiles through the single-profile path, one transaction each. The answer lists one result per
   * item, in order: 201 with its profile_id, 400 with the validation issues, or 409 with the conflict.
   */
  admin.post("/workspaces/:ws/cdp/profiles/batch", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = ProfileBatchSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_batch", issues: body.error.issues }, 400);
    const results: Array<Record<string, unknown>> = [];
    const upserted: string[] = [];
    for (const [index, item] of body.data.profiles.entries()) {
      const parsed = ProfileUpsertSchema.safeParse(item);
      if (!parsed.success) {
        results.push({ index, status: 400, error: "invalid_body", issues: parsed.error.issues });
        continue;
      }
      const result = await upsertProfile(deps, w.id, parsed.data, { realtime: false });
      if (result.status === 201) upserted.push(result.profile_id);
      results.push({ index, ...result });
    }
    // One evaluation for the batch. A batch larger than the real-time bound is a bulk load, left to the materializer.
    await triggerRealtimeAudiences(deps, w.id, upserted, "profile_upsert");
    return c.json({ results });
  });

  /**
   * The profile's projected events, newest first, by keyset on (effective_at, event_id). `next_cursor` continues after
   * the last event, or is null at the end. Event fields pass the Data Graph's personalization filter.
   */
  admin.get("/workspaces/:ws/cdp/profiles/:profileId/timeline", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawPid = c.req.param("profileId");
    if (!UUID_RE.test(rawPid)) return c.json({ error: "not_found" }, 404);
    const profileId = canonicalUuid(rawPid);
    const query = TimelineQuerySchema.safeParse({ limit: c.req.query("limit"), cursor: c.req.query("cursor") || undefined });
    if (!query.success) return c.json({ error: "invalid_query", issues: query.error.issues }, 400);
    const after = query.data.cursor === undefined ? undefined : decodeCursor(query.data.cursor);
    if (after === null) return c.json({ error: "invalid_cursor" }, 400);

    const tombstones = [erasureHashOf(`profile:${profileId}`), erasureHashOf(`uid:${profileId}`)];
    const subject = await deps.db.execute<{ tombstoned: boolean; found: boolean }>(sql`SELECT
      EXISTS (SELECT 1 FROM privacy_erasure_tombstones WHERE workspace_id = ${w.id}::uuid AND person_key_hash = ANY(${sql.param(tombstones)}::text[])) AS tombstoned,
      EXISTS (SELECT 1 FROM cdp_profiles WHERE workspace_id = ${w.id}::uuid AND profile_id = ${profileId}::uuid) AS found`);
    if (subject.rows[0]?.tombstoned) return c.json({ error: "profile_erased" }, 404);
    if (!subject.rows[0]?.found) return c.json({ error: "not_found" }, 404);

    const { limit } = query.data;
    const keyset = after ? sql`AND (effective_at, event_id) < (${after.at}::timestamptz, ${after.id})` : sql``;
    const [rows, { graph, isDefault }] = await Promise.all([
      deps.db.execute<{ event_id: string; event_name: string; effective_at: string; properties: Record<string, unknown>; position: string }>(sql`
        SELECT event_id, event_name, effective_at, properties,
          to_char(effective_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS position
        FROM cdp_events
        WHERE workspace_id = ${w.id}::uuid AND profile_id = ${profileId}::uuid ${keyset}
        ORDER BY effective_at DESC, event_id DESC
        LIMIT ${limit + 1}`),
      loadDataGraph(deps.db, w.id),
    ]);
    const page = rows.rows.slice(0, limit);
    const last = page.at(-1);
    const events = page.map(({ position: _position, ...row }) => {
      const event = { ...row, effective_at: new Date(row.effective_at).toISOString() };
      return isDefault ? event : filterRowByPrivacy(graph, "events", event, "personalization").row;
    });
    return c.json({ events, next_cursor: rows.rows.length > limit && last ? encodeCursor(last.position, last.event_id) : null });
  });

  /**
   * Confirms the profile's pending double opt-in on a channel: appends a subscribed row that names the pending row it
   * confirms, now. A repeated call returns that row. An SMS confirmation carries the pending row's TCPA proof.
   */
  admin.post("/workspaces/:ws/cdp/profiles/:profileId/consent/confirm-doi", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawPid = c.req.param("profileId");
    if (!UUID_RE.test(rawPid)) return c.json({ error: "not_found" }, 404);
    const profileId = canonicalUuid(rawPid);
    const body = ConfirmDoiSchema.safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    const { channel, purpose } = body.data;
    const nowIso = nowOf(deps).toISOString();

    const out = await inTransaction(deps, async (tx) => {
      await acquireErasureLocks(tx.db, [profileLockKey(w.id, profileId)]);
      if (await isProfileTombstoned(tx.db, w.id, profileId)) return { error: "profile_erased", status: 409 } as const;
      const exists = await tx.db.execute(sql`SELECT 1 FROM cdp_profiles WHERE workspace_id = ${w.id}::uuid AND profile_id = ${profileId}::uuid`);
      if (!exists.rowCount) return { error: "not_found", status: 404 } as const;
      // The row a send would read now, ranked as lookupRecipients ranks it.
      const latest = (await tx.db.execute<LedgerRow>(sql`
        SELECT l.consent_id, l.status, l.source, l.endpoint_id, l.evidence, l.effective_at
        FROM cdp_consent_ledger l
        WHERE l.workspace_id = ${w.id}::uuid AND l.profile_id = ${profileId}::uuid AND l.channel = ${channel} AND l.purpose = ${purpose}
          AND l.effective_at <= ${nowIso}::timestamptz
          AND NOT EXISTS (SELECT 1 FROM cdp_split_grants g WHERE g.consent_id = l.consent_id)
        ORDER BY l.effective_at DESC, (l.endpoint_id IS NOT NULL) DESC,
          CASE l.status WHEN 'suppressed' THEN 0 WHEN 'unsubscribed' THEN 1 WHEN 'not_subscribed' THEN 2
            WHEN 'pending_double_opt_in' THEN 3 ELSE 4 END
        LIMIT 1`)).rows[0];
      const confirmation = (row: LedgerRow, status: 200 | 201) =>
        ({ status, consentId: row.consent_id, confirms: String(row.evidence.confirms), effectiveAt: new Date(row.effective_at).toISOString() }) as const;
      if (latest?.status === "subscribed" && typeof latest.evidence.confirms === "string") return confirmation(latest, 200);
      if (latest?.status !== "pending_double_opt_in") return { error: "no_pending_double_opt_in", status: 409 } as const;
      const confirmed = (await tx.db.execute<LedgerRow>(sql`
        SELECT consent_id, status, source, endpoint_id, evidence, effective_at FROM cdp_consent_ledger
        WHERE workspace_id = ${w.id}::uuid AND profile_id = ${profileId}::uuid AND evidence->>'confirms' = ${latest.consent_id}
        LIMIT 1`)).rows[0];
      if (confirmed) return confirmation(confirmed, 200);
      const pendingTcpa = latest.evidence.tcpa;
      const tcpa = pendingTcpa && typeof pendingTcpa === "object" ? { ...pendingTcpa, doi_confirmed_at: nowIso } : undefined;
      if (channel === "sms" && !TcpaEvidenceSchema.safeParse(tcpa).success) return { error: "tcpa_evidence_required", status: 409 } as const;
      const evidence = { ...latest.evidence, ...(tcpa ? { tcpa } : {}), confirms: latest.consent_id };
      // A confirmation in the pending row's own microsecond would lose the tie to it, so it takes effect just after.
      const [inserted] = (await tx.db.execute<LedgerRow>(sql`INSERT INTO cdp_consent_ledger
          (consent_id, workspace_id, profile_id, endpoint_id, channel, purpose, status, source, evidence, effective_at)
        SELECT ${randomUUID()}::uuid, p.workspace_id, p.profile_id, p.endpoint_id, p.channel, p.purpose, 'subscribed',
          'double_opt_in', ${JSON.stringify(evidence)}::jsonb, greatest(${nowIso}::timestamptz, p.effective_at + interval '1 microsecond')
        FROM cdp_consent_ledger p WHERE p.consent_id = ${latest.consent_id}::uuid
        RETURNING consent_id, status, source, endpoint_id, evidence, effective_at`)).rows;
      return confirmation(inserted!, 201);
    });
    if ("error" in out) return c.json({ error: out.error }, out.status);
    if (out.status === 201) {
      invalidateProfileDecisionCache(w.id, { settle: false });
      await triggerRealtimeAudiences(deps, w.id, [profileId], "consent_confirm");
    }
    return c.json({
      consent_id: out.consentId, profile_id: profileId, channel, purpose, status: "subscribed", confirms: out.confirms, effective_at: out.effectiveAt,
    }, out.status);
  });
}
