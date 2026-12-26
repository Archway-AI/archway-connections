// The admin profile upsert, shared by POST /cdp/profiles and POST /cdp/profiles/batch.
import { createHash, randomUUID } from "node:crypto";
import { extractNormalizedIdentities } from "@archwayai/connections-cdp";
import { canonicalPhoneDigits, legacyPhonePersonKeys } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Deps } from "../deps.ts";
import { inTransaction, nowOf } from "../deps.ts";
import { acquireErasureLocks, canonicalUuid, erasureGuardsForKeys, hasAnyErasureTombstone, isProfileTombstoned, profileLockKey } from "../lifecycle.ts";
import { withdrawalFor } from "../consent-withdrawal.ts";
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
  | { readonly status: 201; readonly profile_id: string; readonly skipped_consent?: ReadonlyArray<{ readonly channel: string; readonly reason: string }> }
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
  options: { readonly realtime?: boolean; readonly protectOptOut?: boolean } = {},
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
      if (ids.length > 0) {
        const dedupedIdsMap = new Map<string, (typeof ids)[number]>();
        for (const id of ids) {
          const key = `${id.idType}\0${id.idValueNorm}`;
          if (!dedupedIdsMap.has(key)) dedupedIdsMap.set(key, id);
        }
        const orderedIds = [...dedupedIdsMap.values()].sort(
          (a, b) => a.idType.localeCompare(b.idType) || a.idValueNorm.localeCompare(b.idValueNorm),
        );
        const idRes = await tx.db.execute<{ profile_id: string }>(
          sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority, first_seen_at, last_seen_at)
              SELECT ${workspaceId}::uuid, u.id_type, u.id_value_norm, ${profileId}::uuid, u.priority, ${nowIso}::timestamptz, ${nowIso}::timestamptz
              FROM unnest(
                ${sql.param(orderedIds.map((id) => id.idType))}::text[],
                ${sql.param(orderedIds.map((id) => id.idValueNorm))}::text[],
                ${sql.param(orderedIds.map((id) => id.priority))}::integer[]
              ) AS u(id_type, id_value_norm, priority)
              ON CONFLICT (workspace_id, id_type, id_value_norm) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at WHERE cdp_identities.profile_id = ${profileId}::uuid
              RETURNING profile_id`,
        );
        if (idRes.rows.length !== orderedIds.length) throw new OwnershipConflict("identity_owned_by_another_profile");
      }
      const endpoints: Array<{ id: string; channel: "email" | "sms"; address: string; hash: string }> = [];
      if (input.email) {
        const lower = input.email.trim().toLowerCase();
        endpoints.push({ id: randomUUID(), channel: "email", address: lower, hash: sha256Hex(lower) });
      }
      const digits = input.phone ? canonicalPhoneDigits(input.phone) : undefined;
      if (input.phone && digits) {
        endpoints.push({ id: randomUUID(), channel: "sms", address: input.phone.trim(), hash: sha256Hex(digits) });
      }
      if (endpoints.length > 0) {
        endpoints.sort((a, b) => a.channel.localeCompare(b.channel) || a.hash.localeCompare(b.hash));
        const epRes = await tx.db.execute<{ endpoint_id: string }>(
          sql`INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at, created_at)
              SELECT ${workspaceId}::uuid, u.endpoint_id, ${profileId}::uuid, u.channel, u.address_or_token, u.address_hash, 'active', ${nowIso}::timestamptz, ${nowIso}::timestamptz
              FROM unnest(
                ${sql.param(endpoints.map((ep) => ep.id))}::uuid[],
                ${sql.param(endpoints.map((ep) => ep.channel))}::text[],
                ${sql.param(endpoints.map((ep) => ep.address))}::text[],
                ${sql.param(endpoints.map((ep) => ep.hash))}::text[]
              ) AS u(endpoint_id, channel, address_or_token, address_hash)
              ON CONFLICT (workspace_id, channel, address_hash) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at WHERE cdp_channel_endpoints.profile_id = ${profileId}::uuid
              RETURNING endpoint_id`,
        );
        if (epRes.rows.length !== endpoints.length) throw new OwnershipConflict("endpoint_owned_by_another_profile");
      }
      const skippedConsent: Array<{ channel: string; reason: string }> = [];
      let consentToWrite = input.consent ?? [];
      if (options.protectOptOut && consentToWrite.length > 0) {
        const [profRow, epSuppressed, ledgerRows, allIdRows] = await Promise.all([
          tx.db.execute<{ suppressed_at: string | null }>(
            sql`SELECT suppressed_at FROM cdp_profiles WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${profileId}::uuid LIMIT 1`,
          ),
          tx.db.execute<{ channel: string }>(
            sql`SELECT DISTINCT channel FROM cdp_channel_endpoints
                WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${profileId}::uuid AND status = 'suppressed'`,
          ),
          tx.db.execute<{ channel: string; status: string }>(
            sql`SELECT DISTINCT ON (l.channel) l.channel, l.status FROM cdp_consent_ledger l
                WHERE l.workspace_id = ${workspaceId}::uuid AND l.profile_id = ${profileId}::uuid AND l.purpose = 'marketing'
                  AND l.effective_at <= ${nowIso}::timestamptz
                  AND NOT EXISTS (SELECT 1 FROM cdp_split_grants g WHERE g.consent_id = l.consent_id)
                ORDER BY l.channel, l.effective_at DESC, (l.endpoint_id IS NOT NULL) DESC,
                  CASE l.status WHEN 'suppressed' THEN 0 WHEN 'unsubscribed' THEN 1 WHEN 'not_subscribed' THEN 2 WHEN 'pending_double_opt_in' THEN 3 ELSE 4 END`,
          ),
          tx.db.execute<{ id_type: string; id_value_norm: string }>(
            sql`SELECT id_type, id_value_norm FROM cdp_identities WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${profileId}::uuid`,
          ),
        ]);
        const profileSuppressed = profRow.rows[0]?.suppressed_at != null;
        const suppressedChannels = new Set(epSuppressed.rows.map((r) => (r.channel.startsWith("push_") ? "push" : r.channel)));
        const currentByChannel = new Map(ledgerRows.rows.map((r) => [r.channel, r.status]));
        const withdrawalKeys = new Set<string>([...subjectKeys, `uid:${profileId}`]);
        for (const r of allIdRows.rows) {
          if (r.id_type === "email_hash") withdrawalKeys.add(`em:${r.id_value_norm}`);
          else if (r.id_type === "phone_hash") withdrawalKeys.add(`ph:${r.id_value_norm}`);
          else if (r.id_type === "instance_id") withdrawalKeys.add(`iid:${r.id_value_norm}`);
          else withdrawalKeys.add(`uid:${r.id_value_norm}`);
        }
        const withdrawn = await withdrawalFor(tx, workspaceId, [...withdrawalKeys], new Date(nowIso));
        const marketingWithdrawn = withdrawn != null && withdrawn !== "marketing";
        const filtered: typeof consentToWrite = [];
        for (const entry of consentToWrite) {
          if (entry.purpose === "marketing") {
            const cur = currentByChannel.get(entry.channel);
            const epBlocked = suppressedChannels.has(entry.channel);
            if (cur === "suppressed" || epBlocked || (entry.status === "subscribed" && profileSuppressed)) {
              skippedConsent.push({ channel: entry.channel, reason: "suppressed" });
              continue;
            }
            if ((cur === "unsubscribed" && entry.status !== "unsubscribed") || (entry.status === "subscribed" && marketingWithdrawn)) {
              skippedConsent.push({ channel: entry.channel, reason: "unsubscribed" });
              continue;
            }
          }
          filtered.push(entry);
        }
        consentToWrite = filtered;
      }
      if (consentToWrite.length > 0) {
        const consentIds = consentToWrite.map(() => randomUUID());
        const channels = consentToWrite.map((entry) => entry.channel);
        const purposes = consentToWrite.map((entry) => entry.purpose);
        const statuses = consentToWrite.map((entry) => entry.status);
        const sources = consentToWrite.map((entry) => entry.source);
        const evidences = consentToWrite.map((entry) => JSON.stringify(entry.tcpa_evidence ? { tcpa: entry.tcpa_evidence } : {}));
        const effectiveAts = consentToWrite.map((entry) => entry.effective_at ?? nowIso);
        await tx.db.execute(
          sql`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, evidence, effective_at)
              SELECT u.consent_id, ${workspaceId}::uuid, ${profileId}::uuid, u.channel, u.purpose, u.status, u.source, u.evidence, u.effective_at
              FROM unnest(
                ${sql.param(consentIds)}::uuid[],
                ${sql.param(channels)}::text[],
                ${sql.param(purposes)}::text[],
                ${sql.param(statuses)}::text[],
                ${sql.param(sources)}::text[],
                ${sql.param(evidences)}::jsonb[],
                ${sql.param(effectiveAts)}::timestamptz[]
              ) AS u(consent_id, channel, purpose, status, source, evidence, effective_at)`,
        );
      }
      if (consentToWrite.some(entry => entry.purpose === "marketing" && entry.status !== "subscribed"
        && Date.parse(entry.effective_at ?? nowIso) <= Date.parse(nowIso))) {
        await tx.db.execute(sql`SELECT cdp_recheck_member(${workspaceId},${profileId},${nowIso}::timestamptz)`);
      }
      return { status: 201, profile_id: profileId, ...(skippedConsent.length > 0 ? { skipped_consent: skippedConsent } : {}) };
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
