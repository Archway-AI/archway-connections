// Admin profile routes for Campaigns: double opt-in confirmation.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import type { Deps } from "../deps.ts";
import { inTransaction, nowOf } from "../deps.ts";
import { acquireErasureLocks, canonicalUuid, isProfileTombstoned, profileLockKey } from "../lifecycle.ts";
import { TcpaEvidenceSchema } from "./tcpa.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type LedgerRow = { consent_id: string; status: string; source: string; endpoint_id: string | null; evidence: Record<string, unknown>; effective_at: string };

const ConfirmDoiSchema = z.object({
  channel: z.enum(["sms", "whatsapp", "email"]).default("sms"),
  purpose: z.string().min(1).max(64).default("marketing"),
});

export function mountProfileRoutesExt(
  admin: Hono,
  deps: Deps,
  workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
): void {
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
    return c.json({
      consent_id: out.consentId, profile_id: profileId, channel, purpose, status: "subscribed", confirms: out.confirms, effective_at: out.effectiveAt,
    }, out.status);
  });
}
