import { randomUUID } from "node:crypto";
import { erasurePersonKeyForIdentity, IDENTITY_PRIORITY } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { inTransaction } from "../deps.ts";
import type { Deps } from "../deps.ts";
import { acquireErasureLocks, canonicalUuid, erasureGuardsForKeys, hasAnyErasureTombstone, isProfileTombstoned, profileLockKey } from "../lifecycle.ts";
import { revokeCohorts } from "./cohort-sync.ts";
import { loadPolicy, profileConsentKeys } from "./idr.ts";
import { governAdminMutation } from "../governance/routes.ts";

const uuidPattern = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const cap = z.number().int().min(1).max(10_000);
const value = z.string().trim().min(1).max(512).refine(v => !v.includes("\0"));
const policyPatch = z.strictObject({
  strict_auth: z.boolean(),
  max_instance_ids: cap,
  max_email_hashes: cap,
  max_phone_hashes: cap,
  denylist_values: z.array(value).max(1000),
  enable_account_graph: z.boolean(),
  enable_household_graph: z.boolean(),
}).partial();
const splitBody = z.strictObject({
  id_type: z.enum(["customer_id", "instance_id", "external_id", "email_hash", "phone_hash"]),
  id_value_norm: value,
  reason: value,
});
const pageSize = z.coerce.number().int().min(1).max(250).default(100);

async function splitIdentity(deps: Deps, workspaceId: string, source: string, body: z.infer<typeof splitBody>) {
  const { id_type: idType, id_value_norm: idValueNorm, reason } = body;
  const key = erasurePersonKeyForIdentity({ idType, idValueNorm, priority: IDENTITY_PRIORITY[idType] });
  const guards = erasureGuardsForKeys(workspaceId, [key]);
  const target = randomUUID();
  return inTransaction(deps, async tx => {
    await acquireErasureLocks(tx.db, [...guards.lockKeys, profileLockKey(workspaceId, source), profileLockKey(workspaceId, target)]);
    if (await isProfileTombstoned(tx.db, workspaceId, source) || await isProfileTombstoned(tx.db, workspaceId, target)
      || await hasAnyErasureTombstone(tx.db, workspaceId, guards.tombstoneHashes)) {
      return { status: 410, body: { error: "profile_erased" } } as const;
    }
    const owner = await tx.db.execute(sql`SELECT 1 FROM cdp_identities i JOIN cdp_profiles p USING (workspace_id,profile_id)
      WHERE i.workspace_id=${workspaceId}::uuid AND i.profile_id=${source}::uuid
        AND i.id_type=${idType} AND i.id_value_norm=${idValueNorm} FOR UPDATE`);
    if (!owner.rowCount) return { status: 404, body: { error: "identity_not_found" } } as const;
    // A direct profile UUID also resolves without an edge. It cannot safely name two people.
    if (key.startsWith("uid:")) {
      const uuid = uuidPattern.test(idValueNorm) ? canonicalUuid(idValueNorm) : null;
      const aliases = await tx.db.execute(sql`SELECT 1 FROM cdp_identities
        WHERE workspace_id=${workspaceId}::uuid AND id_type IN ('customer_id','external_id')
          AND (id_type,id_value_norm) <> (${idType},${idValueNorm})
          AND (id_value_norm=${idValueNorm} OR lower(id_value_norm)=${uuid}::text)
        UNION ALL SELECT 1 FROM cdp_profile_merges WHERE workspace_id=${workspaceId}::uuid
          AND ${uuid}::uuid IN (from_profile_id,to_profile_id)
        UNION ALL SELECT 1 FROM cdp_profiles WHERE workspace_id=${workspaceId}::uuid AND profile_id=${uuid}::uuid
        LIMIT 1`);
      if (aliases.rowCount) return { status: 409, body: { error: "shared_erasure_key" } } as const;
    }
    const revoked = await tx.db.execute<{ edge_id: string }>(sql`UPDATE cdp_identity_edges
      SET revoked_at=now(), revoked_reason='split'
      WHERE workspace_id=${workspaceId}::uuid AND graph_type='person' AND profile_id=${source}::uuid
        AND id_type=${idType} AND id_value_norm=${idValueNorm} AND revoked_at IS NULL RETURNING edge_id`);
    if (revoked.rows.length !== 1) return { status: 409, body: { error: "identity_ledger_mismatch" } } as const;
    // Consent cannot be attributed across a mistaken link. Keep the original ledger for audit,
    // invalidate derived caches and require explicit reauthorization before either profile can send.
    await tx.db.execute(sql`UPDATE cdp_profiles SET suppressed_at=COALESCE(suppressed_at,now()),
      traits_cache='{}', audiences_cache='{}', previous_audiences_cache=NULL, updated_at=now()
      WHERE workspace_id=${workspaceId}::uuid AND profile_id=${source}::uuid`);
    await revokeCohorts(tx, workspaceId, [source]);
    await tx.db.execute(sql`DELETE FROM cdp_profile_computed_traits WHERE workspace_id=${workspaceId} AND profile_id=${source}`);
    await tx.db.execute(sql`INSERT INTO cdp_profiles(workspace_id,profile_id,suppressed_at)
      VALUES (${workspaceId}::uuid,${target}::uuid,now())`);
    // Capture both sides' positive evidence before detaching the key. Raw events
    // can survive a later erasure of the profile that owned the ledger entry.
    const consentKeys = await profileConsentKeys(tx, workspaceId, source);
    await tx.db.execute(sql`INSERT INTO cdp_split_event_grants(event_row_id)
      SELECT id FROM events WHERE workspace_id=${workspaceId}::uuid AND consent_stated
        AND event_name='consent_updated' AND consent_scope IN ('marketing','analytics')
        AND person_keys && ${sql.param(consentKeys)}::text[] ON CONFLICT DO NOTHING`);
    await tx.db.execute(sql`UPDATE cdp_identities SET profile_id=${target}::uuid
      WHERE workspace_id=${workspaceId}::uuid AND profile_id=${source}::uuid AND id_type=${idType} AND id_value_norm=${idValueNorm}`);
    const channel = idType === "email_hash" ? "email" : idType === "phone_hash" ? "sms" : undefined;
    if (channel) {
      await tx.db.execute(sql`UPDATE cdp_channel_endpoints SET profile_id=${target}::uuid, status='suppressed'
        WHERE workspace_id=${workspaceId}::uuid AND profile_id=${source}::uuid AND channel=${channel} AND address_hash=${idValueNorm}`);
    }
    const ids = revoked.rows.map(edge => edge.edge_id);
    const audit = await tx.db.execute<{ audit_id: string }>(sql`INSERT INTO cdp_profile_splits
      (workspace_id,source_profile_id,split_profile_id,revoked_edge_ids,reason)
      VALUES (${workspaceId}::uuid,${source}::uuid,${target}::uuid,${sql.param(ids)}::uuid[],${reason}) RETURNING audit_id`);
    await tx.db.execute(sql`INSERT INTO cdp_split_grants(consent_id,audit_id)
      SELECT consent_id,${audit.rows[0]!.audit_id}::uuid FROM cdp_consent_ledger
      WHERE workspace_id=${workspaceId}::uuid AND profile_id=${source}::uuid AND status='subscribed'
      ON CONFLICT DO NOTHING`);
    return { status: 200, body: { source_profile_id: source, split_profile_id: target, revoked_edge_ids: ids, audit_id: audit.rows[0]!.audit_id } } as const;
  });
}

export function mountIdrRoutes(admin: Hono, deps: Deps, workspaceOf: (ref: string) => Promise<{ id: string } | undefined>) {
  admin.get("/workspaces/:ws/cdp/idr-policy", async c => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    return c.json(await loadPolicy(deps, w.id));
  });
  admin.put("/workspaces/:ws/cdp/idr-policy", async c => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const patch = policyPatch.safeParse(await c.req.json().catch(() => null));
    if (!patch.success) return c.json({ error: "invalid_policy" }, 400);
    const saved = await inTransaction(deps, async tx => {
      await tx.db.execute(sql`SELECT id FROM workspaces WHERE id=${w.id}::uuid FOR NO KEY UPDATE`);
      const p = { ...await loadPolicy(tx, w.id), ...patch.data };
      await tx.db.execute(sql`INSERT INTO cdp_idr_policies
        (workspace_id,strict_auth,max_instance_ids,max_email_hashes,max_phone_hashes,denylist_values,enable_account_graph,enable_household_graph)
        VALUES (${w.id}::uuid,${p.strict_auth},${p.max_instance_ids},${p.max_email_hashes},${p.max_phone_hashes},
          ${JSON.stringify(p.denylist_values)}::jsonb,${p.enable_account_graph},${p.enable_household_graph})
        ON CONFLICT (workspace_id) DO UPDATE SET strict_auth=EXCLUDED.strict_auth, max_instance_ids=EXCLUDED.max_instance_ids,
          max_email_hashes=EXCLUDED.max_email_hashes, max_phone_hashes=EXCLUDED.max_phone_hashes, denylist_values=EXCLUDED.denylist_values,
          enable_account_graph=EXCLUDED.enable_account_graph, enable_household_graph=EXCLUDED.enable_household_graph, updated_at=now()`);
      return p;
    });
    return c.json(saved);
  });
  admin.get("/workspaces/:ws/cdp/idr-conflicts", async c => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const limit = pageSize.safeParse(c.req.query("limit"));
    if (!limit.success) return c.json({ error: "invalid_limit" }, 400);
    const conflicts = await deps.db.execute(sql`SELECT conflict_id,graph_type,reason,id_type,id_value_hash,existing_profile_id,incoming_event_id,created_at
      FROM cdp_idr_conflicts WHERE workspace_id=${w.id}::uuid ORDER BY created_at DESC, conflict_id DESC LIMIT ${limit.data}`);
    return c.json({ conflicts: conflicts.rows });
  });
  admin.post("/workspaces/:ws/cdp/profiles/:profileId/split", async c => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const profile = z.string().regex(uuidPattern).safeParse(c.req.param("profileId"));
    const data = splitBody.safeParse(await c.req.json().catch(() => null));
    if (!profile.success || !data.success) return c.json({ error: "invalid_split" }, 400);
    const profileId = canonicalUuid(profile.data);
    return governAdminMutation(
      c,
      deps,
      {
        workspaceId: w.id,
        actionType: "connections.profile.split",
        riskTier: "high",
        summary: `Split identity from profile ${profileId}`,
        impactPreview: { profile_id: profileId, id_type: data.data.id_type },
      },
      async () => {
        const result = await splitIdentity(deps, w.id, profileId, data.data);
        return c.json(result.body, result.status);
      },
    );
  });
  admin.get("/workspaces/:ws/cdp/accounts", async c => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const limit = pageSize.safeParse(c.req.query("limit"));
    if (!limit.success) return c.json({ error: "invalid_limit" }, 400);
    const accounts = await deps.db.execute(sql`SELECT account_id,external_id,count(*)::int AS member_count
      FROM cdp_related.account WHERE workspace_id=${w.id}::uuid GROUP BY account_id,external_id ORDER BY account_id LIMIT ${limit.data}`);
    return c.json({ accounts: accounts.rows });
  });
  admin.get("/workspaces/:ws/cdp/accounts/:accountId", async c => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const account = z.uuid().safeParse(c.req.param("accountId"));
    if (!account.success) return c.json({ error: "invalid_account" }, 400);
    const { rows } = await deps.db.execute(sql`SELECT account_id,external_id,
      jsonb_agg(jsonb_build_object('profile_id',profile_id) ORDER BY profile_id) AS members
      FROM cdp_related.account WHERE workspace_id=${w.id}::uuid AND account_id=${account.data}::uuid GROUP BY account_id,external_id`);
    return rows[0] ? c.json(rows[0]) : c.json({ error: "not_found" }, 404);
  });
}
