// The admin profile upsert, shared by POST /cdp/profiles and POST /cdp/profiles/batch.
import { createHash, randomUUID } from "node:crypto";
import { extractNormalizedIdentities } from "@archwayai/connections-cdp";
import { canonicalPhoneDigits, legacyPhonePersonKeys } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Deps } from "../deps.ts";
import { inTransaction, nowOf } from "../deps.ts";
import { acquireErasureLocks, canonicalUuid, erasureGuardsForKeys, hasAnyErasureTombstone, isProfileTombstoned, profileLockKey } from "../lifecycle.ts";
import { invalidateProfileDecisionCache } from "./decision-api.ts";
import { poisonIdentityFromRaw, refuseUnsafeLink } from "./idr.ts";
import { triggerRealtimeAudiences } from "./realtime-evaluator.ts";
import { requireTcpaEvidence, TcpaEvidenceSchema } from "./tcpa.ts";

const sha256Hex = (v: string): string => createHash("sha256").update(v, "utf8").digest("hex");
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export const CONSENT_CHANNELS = ["email", "sms", "whatsapp", "push", "in_app", "ads", "analytics"] as const;

export const ProfileUpsertSchema = z.object({
  profile_id: z.string().uuid().optional(),
  customer_id: z.string().min(1).max(128).optional(),
  email: z.string().email().max(320).optional(),
  phone: z.string().min(7).max(40).optional(),
  external_id: z.string().min(1).max(128).optional(),
  instance_id: z.string().min(1).max(128).optional(),
  attributes: z.record(z.string(), z.unknown()).default({}),
  consent: z
    .array(
      z.object({
        channel: z.enum(CONSENT_CHANNELS),
        purpose: z.string().min(1).max(64).default("marketing"),
        status: z.enum(["subscribed", "not_subscribed", "unsubscribed", "suppressed", "pending_double_opt_in"]),
        source: z.string().min(1).max(64).default("admin_api"),
        effective_at: z.iso.datetime({ offset: true }).optional(),
        tcpa_evidence: TcpaEvidenceSchema.optional(),
      }).superRefine(requireTcpaEvidence),
    )
    .max(20)
    .optional(),
});
export type ProfileUpsert = z.infer<typeof ProfileUpsertSchema>;

export type ProfileUpsertResult =
  | { readonly status: 201; readonly profile_id: string }
  | {
    readonly status: 409;
    readonly error: "identity_owned_by_another_profile" | "endpoint_owned_by_another_profile" | "identity_policy_conflict" | "profile_erased";
  };

class OwnershipConflict extends Error {
  readonly code: "identity_owned_by_another_profile" | "endpoint_owned_by_another_profile";
  constructor(code: OwnershipConflict["code"]) {
    super(code);
    this.code = code;
  }
}

/**
 * Creates or extends one profile with its identities, email and SMS endpoints, attributes and consent rows, in one
 * transaction. It refuses an erased profile or identifier, and an identity or endpoint another profile owns. After it
 * commits, the profile's real-time audiences are evaluated, unless `realtime` is false because the caller does that once
 * for a whole batch.
 */
export async function upsertProfile(
  deps: Deps,
  workspaceId: string,
  input: ProfileUpsert,
  options: { readonly realtime?: boolean } = {},
): Promise<ProfileUpsertResult> {
  const profileId = canonicalUuid(input.profile_id ?? randomUUID());
  const nowIso = nowOf(deps).toISOString();
  const safeAttrs: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(input.attributes)) {
    if (!FORBIDDEN_KEYS.has(k)) safeAttrs[k] = v;
  }
  const ids = extractNormalizedIdentities({
    customerId: input.customer_id ?? null,
    email: input.email ?? null,
    phone: input.phone ?? null,
    externalId: input.external_id ?? null,
    instanceId: input.instance_id ?? null,
  });
  const subjectKeys: string[] = [];
  for (const id of ids) {
    if (id.idType === "email_hash") subjectKeys.push(`em:${id.idValueNorm}`);
    else if (id.idType === "phone_hash") subjectKeys.push(`ph:${id.idValueNorm}`);
    else if (id.idType === "instance_id") subjectKeys.push(`iid:${id.idValueNorm}`);
    else subjectKeys.push(`uid:${id.idValueNorm}`);
  }
  // The legacy bare 10-digit phone hash is guarded too, so an erasure recorded under it still refuses this write. It is never written.
  const guards = erasureGuardsForKeys(workspaceId, [...subjectKeys, ...legacyPhonePersonKeys(input.phone)]);
  const lockKeys = [...new Set([...guards.lockKeys, profileLockKey(workspaceId, profileId)])];

  try {
    const res = await inTransaction(deps, async (tx): Promise<ProfileUpsertResult> => {
      await acquireErasureLocks(tx.db, lockKeys);
      if (
        (await isProfileTombstoned(tx.db, workspaceId, profileId)) ||
        (await hasAnyErasureTombstone(tx.db, workspaceId, guards.tombstoneHashes))
      ) {
        return { status: 409, error: "profile_erased" };
      }
      if (await refuseUnsafeLink(tx, workspaceId, [profileId], ids, { poison: poisonIdentityFromRaw(input) })) {
        return { status: 409, error: "identity_policy_conflict" };
      }
      await tx.db.execute(
        sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, created_at, updated_at)
            VALUES (${workspaceId}::uuid, ${profileId}::uuid, ${JSON.stringify(safeAttrs)}::jsonb, ${nowIso}::timestamptz, ${nowIso}::timestamptz)
            ON CONFLICT (workspace_id, profile_id) DO UPDATE
            SET attributes = cdp_profiles.attributes || EXCLUDED.attributes, updated_at = EXCLUDED.updated_at`,
      );
      for (const id of ids) {
        const idRes = await tx.db.execute<{ profile_id: string }>(
          sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority, first_seen_at, last_seen_at)
              VALUES (${workspaceId}::uuid, ${id.idType}, ${id.idValueNorm}, ${profileId}::uuid, ${id.priority}, ${nowIso}::timestamptz, ${nowIso}::timestamptz)
              ON CONFLICT (workspace_id, id_type, id_value_norm) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at WHERE cdp_identities.profile_id = ${profileId}::uuid
              RETURNING profile_id`,
        );
        if (!idRes.rows[0]) throw new OwnershipConflict("identity_owned_by_another_profile");
      }
      if (input.email) {
        const lower = input.email.trim().toLowerCase();
        const epRes = await tx.db.execute<{ endpoint_id: string }>(
          sql`INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at, created_at)
              VALUES (${workspaceId}::uuid, ${randomUUID()}::uuid, ${profileId}::uuid, 'email', ${lower}, ${sha256Hex(lower)}, 'active', ${nowIso}::timestamptz, ${nowIso}::timestamptz)
              ON CONFLICT (workspace_id, channel, address_hash) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at WHERE cdp_channel_endpoints.profile_id = ${profileId}::uuid
              RETURNING endpoint_id`,
        );
        if (!epRes.rows[0]) throw new OwnershipConflict("endpoint_owned_by_another_profile");
      }
      const digits = input.phone ? canonicalPhoneDigits(input.phone) : undefined;
      if (input.phone && digits) {
        const epRes = await tx.db.execute<{ endpoint_id: string }>(
          sql`INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at, created_at)
              VALUES (${workspaceId}::uuid, ${randomUUID()}::uuid, ${profileId}::uuid, 'sms', ${input.phone.trim()}, ${sha256Hex(digits)}, 'active', ${nowIso}::timestamptz, ${nowIso}::timestamptz)
              ON CONFLICT (workspace_id, channel, address_hash) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at WHERE cdp_channel_endpoints.profile_id = ${profileId}::uuid
              RETURNING endpoint_id`,
        );
        if (!epRes.rows[0]) throw new OwnershipConflict("endpoint_owned_by_another_profile");
      }
      for (const entry of input.consent ?? []) {
        await tx.db.execute(
          sql`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, evidence, effective_at)
              VALUES (${randomUUID()}::uuid, ${workspaceId}::uuid, ${profileId}::uuid, ${entry.channel}, ${entry.purpose}, ${entry.status}, ${entry.source}, ${JSON.stringify(entry.tcpa_evidence ? { tcpa: entry.tcpa_evidence } : {})}::jsonb, ${entry.effective_at ?? nowIso}::timestamptz)`,
        );
      }
      if (input.consent?.some(entry => entry.purpose === "marketing" && entry.status !== "subscribed"
        && Date.parse(entry.effective_at ?? nowIso) <= Date.parse(nowIso))) {
        await tx.db.execute(sql`SELECT cdp_recheck_member(${workspaceId},${profileId},${nowIso}::timestamptz)`);
      }
      return { status: 201, profile_id: profileId };
    });
    if (res.status === 201) {
      invalidateProfileDecisionCache(workspaceId, { settle: false });
      if (options.realtime !== false) await triggerRealtimeAudiences(deps, workspaceId, [profileId], "profile_upsert");
    }
    return res;
  } catch (err) {
    if (err instanceof OwnershipConflict) return { status: 409, error: err.code };
    throw err;
  }
}
