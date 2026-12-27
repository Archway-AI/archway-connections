// Global suppression: list, bulk add, remove and export.
//
// Where suppression lives, and how this file reads and writes it:
//   cdp_consent_ledger  a `suppressed` row per profile and channel (email, sms, push), purpose `marketing`, append-only.
//   cdp_profiles.suppressed_at  the profile is suppressed on every channel (`all`).
//   cdp_channel_endpoints.status = 'suppressed'  the address or token is blocked.
// A channel counts as suppressed when the newest marketing ledger row for it is `suppressed` (ranked as recipient
// lookup ranks it), or an endpoint on it is `suppressed`; `all` is suppressed_at.
//
//   GET    /workspaces/:ws/cdp/suppressions          keyset page of suppressed (profile, channel) pairs
//   POST   /workspaces/:ws/cdp/suppressions/bulk     JSON { entries, channel, reason, source? } or text/csv, up to 10,000
//   DELETE /workspaces/:ws/cdp/suppressions          { email|phone|profile_id, channel, reason }
//   GET    /workspaces/:ws/cdp/suppressions/export.csv
//
// Choices worth knowing:
//   * An identifier no profile owns yet gets a minimal profile, identity and endpoint through `upsertProfile`, then is
//     suppressed. Without it, the person could sign up later and be messaged. An identifier that joins a known person
//     in the same entry is attached to that person's profile.
//   * Unsuppress never resubscribes. It appends a `not_subscribed` row that records the action and the reason.
//   * Only `active` endpoints become `suppressed`, and only `suppressed` endpoints return to `active`, so a bounced or
//     revoked endpoint keeps the state it earned.
//   * A request is split into transactions of SUPPRESSION_TX_ENTRIES entries. Each takes advisory locks per person and
//     PostgreSQL's shared lock table cannot hold them for 10,000 people at once. A request up to that size is atomic.
//     A bigger one is retried safely: suppressing again counts as skipped.
import { erasurePersonKeyForIdentity, extractNormalizedIdentities } from "@archwayai/connections-cdp";
import { SUPPRESSION_TX_ENTRIES } from "../consent-withdrawal.ts";
import type { NormalizedIdentityKey } from "@archwayai/connections-cdp";
import { canonicalPhoneDigits, legacyPhonePersonKeys } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { ConfigAuditActor } from "../config-as-code.ts";
import { runWithWorkspaceScope } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { inTransaction, nowOf } from "../deps.ts";
import { acquireErasureLocks, canonicalUuid, erasureGuardsForKeys, erasureHashOf, profileLockKey } from "../lifecycle.ts";
import { revokeCohorts } from "./cohort-sync.ts";
import { CsvError, csvResponse, parseCsv } from "./csv-io.ts";
import { invalidateProfileDecisionCache } from "./decision-api.ts";
import { upsertProfile } from "./profile-upsert.ts";

export const MAX_BULK_SUPPRESSIONS = 10_000;
export { SUPPRESSION_TX_ENTRIES };
const MAX_CSV_BYTES = 8 * 1024 * 1024;
const PAGE_MAX = 500;

const Channel = z.enum(["email", "sms", "push", "all"]);
type SuppressionChannel = z.infer<typeof Channel>;
const LEDGER_CHANNELS = ["email", "sms", "push"] as const;
type LedgerChannel = (typeof LEDGER_CHANNELS)[number];
const ENDPOINT_CHANNELS: Readonly<Record<SuppressionChannel, readonly string[]>> = {
  email: ["email"],
  sms: ["sms"],
  push: ["push_apns", "push_fcm", "push_web"],
  all: ["email", "sms", "push_apns", "push_fcm", "push_web", "in_app_web", "in_app_mobile"],
};
const ledgerChannelsOf = (channel: SuppressionChannel): readonly LedgerChannel[] => (channel === "all" ? LEDGER_CHANNELS : [channel]);

const Reason = z.string().trim().min(1).max(200);
const Source = z.string().trim().regex(/^[A-Za-z0-9_.:-]{1,64}$/);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const EmailAddress = z.string().email().max(320);

const RANK_STATUS = sql`CASE l.status WHEN 'suppressed' THEN 0 WHEN 'unsubscribed' THEN 1 WHEN 'not_subscribed' THEN 2 WHEN 'pending_double_opt_in' THEN 3 ELSE 4 END`;
const NOT_SPLIT = sql`NOT EXISTS (SELECT 1 FROM cdp_split_grants g WHERE g.consent_id = l.consent_id)`;

const actorOf = (actor: ConfigAuditActor | undefined): string => (actor ? `${actor.actorKind}:${actor.actorId}`.slice(0, 128) : "admin_api");

// ---------------------------------------------------------------------------------------------------------------------
// Listing
// ---------------------------------------------------------------------------------------------------------------------

export type SuppressionRecord = {
  profile_id: string; channel: SuppressionChannel; reason: string | null; source: string; since: string; email: string | null; phone: string | null;
};
type SuppressionFilter = { channel?: SuppressionChannel; reason?: string; source?: string; since?: string; until?: string };
type Cursor = { profileId: string; channel: string };

const encodeKey = (record: { profile_id: string; channel: string }): string => Buffer.from(`${record.profile_id}|${record.channel}`, "utf8").toString("base64url");
function decodeKey(cursor: string): Cursor | undefined {
  const text = Buffer.from(cursor, "base64url").toString("utf8");
  const [profileId, channel, ...rest] = text.split("|");
  if (rest.length || !profileId || !channel || !UUID_RE.test(profileId) || !["email", "sms", "push", "all"].includes(channel)) return undefined;
  return Buffer.from(text, "utf8").toString("base64url") === cursor ? { profileId: profileId.toLowerCase(), channel } : undefined;
}

/** One page of suppressed (profile, channel) pairs after `after`, in (profile_id, channel) order. */
export async function listSuppressions(
  deps: Deps, workspaceId: string, filter: SuppressionFilter, after: Cursor | undefined, limit: number,
): Promise<{ records: SuppressionRecord[]; next: string | null }> {
  const nowIso = nowOf(deps).toISOString();
  const ws = sql`${workspaceId}::uuid`;
  const pidFrom = (column: string) => (after ? sql`AND ${sql.raw(column)} >= ${after.profileId}::uuid` : sql``);
  const branches: SQL[] = [];
  if (filter.channel !== "all") {
    const channels = filter.channel ? sql`= ${filter.channel}` : sql`IN ('email','sms','push')`;
    branches.push(sql`
      SELECT s.profile_id, s.channel, 1 AS prio, s.source, s.reason, s.since FROM (
        SELECT DISTINCT ON (l.profile_id, l.channel) l.profile_id, l.channel, l.status, l.source, l.evidence ->> 'reason' AS reason, l.effective_at AS since
        FROM cdp_consent_ledger l
        WHERE l.workspace_id = ${ws} AND l.purpose = 'marketing' AND l.channel ${channels} ${pidFrom("l.profile_id")}
          AND l.effective_at <= ${nowIso}::timestamptz AND ${NOT_SPLIT}
        ORDER BY l.profile_id, l.channel, l.effective_at DESC, (l.endpoint_id IS NOT NULL) DESC, ${RANK_STATUS}
      ) s WHERE s.status = 'suppressed'`);
    branches.push(sql`
      SELECT e.profile_id,
        CASE WHEN e.channel LIKE 'push\\_%' THEN 'push' ELSE e.channel END AS channel, 2 AS prio, 'endpoint'::text AS source, NULL::text AS reason, e.last_seen_at AS since
      FROM cdp_channel_endpoints e
      WHERE e.workspace_id = ${ws} AND e.status = 'suppressed' AND e.channel NOT LIKE 'in\\_app\\_%' ${pidFrom("e.profile_id")}
        ${filter.channel ? sql`AND CASE WHEN e.channel LIKE 'push\\_%' THEN 'push' ELSE e.channel END = ${filter.channel}` : sql``}`);
  }
  if (!filter.channel || filter.channel === "all") {
    branches.push(sql`
      SELECT p.profile_id, 'all'::text AS channel, 1 AS prio, COALESCE(lat.source, 'profile') AS source, lat.reason, p.suppressed_at AS since
      FROM cdp_profiles p
      LEFT JOIN LATERAL (
        SELECT l.source, l.evidence ->> 'reason' AS reason FROM cdp_consent_ledger l
        WHERE l.workspace_id = p.workspace_id AND l.profile_id = p.profile_id AND l.status = 'suppressed' AND l.purpose = 'marketing'
        ORDER BY l.effective_at DESC LIMIT 1
      ) lat ON true
      WHERE p.workspace_id = ${ws} AND p.suppressed_at IS NOT NULL ${pidFrom("p.profile_id")}`);
  }
  const union = sql.join(branches, sql` UNION ALL `);
  const { rows } = await deps.db.execute<{ profile_id: string; channel: SuppressionChannel; source: string; reason: string | null; since: string }>(sql`
    SELECT d.profile_id, d.channel, d.source, d.reason, d.since FROM (
      SELECT DISTINCT ON (u.profile_id, u.channel) u.profile_id, u.channel, u.source, u.reason, u.since
      FROM (${union}) u ORDER BY u.profile_id, u.channel, u.prio
    ) d
    WHERE true
      ${after ? sql`AND (d.profile_id, d.channel) > (${after.profileId}::uuid, ${after.channel}::text)` : sql``}
      ${filter.reason !== undefined ? sql`AND d.reason = ${filter.reason}` : sql``}
      ${filter.source !== undefined ? sql`AND d.source = ${filter.source}` : sql``}
      ${filter.since ? sql`AND d.since >= ${filter.since}::timestamptz` : sql``}
      ${filter.until ? sql`AND d.since <= ${filter.until}::timestamptz` : sql``}
    ORDER BY d.profile_id, d.channel LIMIT ${limit + 1}`);
  const page = rows.slice(0, limit);
  const addresses = new Map<string, string>();
  if (page.length) {
    const found = await deps.db.execute<{ profile_id: string; channel: string; address: string }>(sql`
      SELECT DISTINCT ON (e.profile_id, e.channel) e.profile_id, e.channel, e.address_or_token AS address
      FROM cdp_channel_endpoints e
      WHERE e.workspace_id = ${ws} AND e.profile_id = ANY(${sql.param([...new Set(page.map(r => r.profile_id))])}::uuid[]) AND e.channel IN ('email','sms')
      ORDER BY e.profile_id, e.channel, (e.status = 'active') DESC, e.created_at, e.endpoint_id`);
    for (const r of found.rows) addresses.set(`${r.profile_id}:${r.channel}`, r.address);
  }
  const records = page.map(r => ({
    profile_id: r.profile_id, channel: r.channel, reason: r.reason, source: r.source, since: new Date(r.since).toISOString(),
    email: addresses.get(`${r.profile_id}:email`) ?? null, phone: addresses.get(`${r.profile_id}:sms`) ?? null,
  }));
  return { records, next: rows.length > limit && page.length ? encodeKey(page.at(-1)!) : null };
}

async function* suppressionRows(deps: Deps, workspaceId: string, filter: SuppressionFilter): AsyncGenerator<unknown[]> {
  let after: Cursor | undefined;
  for (;;) {
    const page = await runWithWorkspaceScope(workspaceId, () => listSuppressions(deps, workspaceId, filter, after, PAGE_MAX));
    for (const r of page.records) yield [r.profile_id, r.channel, r.reason, r.source, r.since, r.email, r.phone];
    if (!page.next) return;
    after = decodeKey(page.next);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------------------------------------------------

type Entry = { row: number; channel: SuppressionChannel; reason: string; email?: string; phone?: string };
type Resolved = Entry & { ids: NormalizedIdentityKey[] };
type ChunkResult = { suppressed: number; skipped: number; erased: number; created: number; errors: Array<{ row: number; message: string }> };

/**
 * Appends ledger rows taking effect immediately at `nowIso` (never pushed into the future by same-ms or future-dated
 * rows). For `suppressed`, also appends a trailing row after any future-dated marketing row so a scheduled opt-in
 * cannot re-enable the profile later.
 */
async function appendLedger(
  tx: Deps, workspaceId: string, status: "suppressed" | "not_subscribed", source: string, nowIso: string,
  rows: ReadonlyArray<{ profileId: string; channel: LedgerChannel; evidence: Record<string, unknown> }>,
): Promise<void> {
  if (!rows.length) return;
  const pids = rows.map(r => r.profileId);
  const channels = rows.map(r => r.channel);
  const evidences = rows.map(r => JSON.stringify(r.evidence));
  if (status === "suppressed") {
    // Immediate suppression at nowIso (suppressed ranks 0 in RANK_STATUS, beating all other statuses at equal effective_at).
    await tx.db.execute(sql`
      INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, endpoint_id, channel, purpose, status, source, evidence, effective_at)
      SELECT gen_random_uuid(), ${workspaceId}::uuid, t.profile_id, NULL, t.channel, 'marketing', 'suppressed', ${source}, t.evidence::jsonb, ${nowIso}::timestamptz
      FROM unnest(${sql.param(pids)}::uuid[], ${sql.param(channels)}::text[], ${sql.param(evidences)}::text[])
        AS t(profile_id, channel, evidence)`);
    // If an endpoint-scoped row sits at the exact same timestamp, or any future-dated row exists, shadow it too so a
    // future opt-in cannot resurface later.
    await tx.db.execute(sql`
      INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, endpoint_id, channel, purpose, status, source, evidence, effective_at)
      SELECT gen_random_uuid(), ${workspaceId}::uuid, t.profile_id, NULL, t.channel, 'marketing', 'suppressed', ${source}, t.evidence::jsonb, f.max_eff + interval '1 microsecond'
      FROM unnest(${sql.param(pids)}::uuid[], ${sql.param(channels)}::text[], ${sql.param(evidences)}::text[])
        AS t(profile_id, channel, evidence)
      JOIN LATERAL (
        SELECT max(l.effective_at) AS max_eff FROM cdp_consent_ledger l
        WHERE l.workspace_id = ${workspaceId}::uuid AND l.profile_id = t.profile_id AND l.channel = t.channel AND l.purpose = 'marketing'
          AND l.effective_at > ${nowIso}::timestamptz AND l.status <> 'suppressed'
      ) f ON f.max_eff IS NOT NULL`);
    return;
  }
  await tx.db.execute(sql`
    INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, endpoint_id, channel, purpose, status, source, evidence, effective_at)
    SELECT gen_random_uuid(), ${workspaceId}::uuid, t.profile_id, NULL, t.channel, 'marketing', ${status}, ${source}, t.evidence::jsonb,
      greatest(${nowIso}::timestamptz, coalesce((SELECT max(l.effective_at) FROM cdp_consent_ledger l
        WHERE l.workspace_id = ${workspaceId}::uuid AND l.profile_id = t.profile_id AND l.channel = t.channel AND l.purpose = 'marketing'
          AND l.effective_at <= ${nowIso}::timestamptz) + interval '1 microsecond', ${nowIso}::timestamptz))
    FROM unnest(${sql.param(pids)}::uuid[], ${sql.param(channels)}::text[], ${sql.param(evidences)}::text[])
      AS t(profile_id, channel, evidence)`);
}

/** Newest marketing status per (profile, channel), ranked as recipient lookup ranks it. */
async function ledgerStates(tx: Deps, workspaceId: string, profileIds: readonly string[], nowIso: string): Promise<Map<string, string>> {
  if (!profileIds.length) return new Map();
  const { rows } = await tx.db.execute<{ profile_id: string; channel: string; status: string }>(sql`
    SELECT DISTINCT ON (l.profile_id, l.channel) l.profile_id, l.channel, l.status FROM cdp_consent_ledger l
    WHERE l.workspace_id = ${workspaceId}::uuid AND l.profile_id = ANY(${sql.param(profileIds)}::uuid[]) AND l.purpose = 'marketing'
      AND l.channel IN ('email','sms','push') AND l.effective_at <= ${nowIso}::timestamptz AND ${NOT_SPLIT}
    ORDER BY l.profile_id, l.channel, l.effective_at DESC, (l.endpoint_id IS NOT NULL) DESC, ${RANK_STATUS}`);
  return new Map(rows.map(r => [`${r.profile_id}:${r.channel}`, r.status]));
}

async function ownersOf(tx: Deps, workspaceId: string, ids: readonly NormalizedIdentityKey[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const { rows } = await tx.db.execute<{ id_type: string; id_value_norm: string; profile_id: string }>(sql`
    SELECT id_type, id_value_norm, profile_id FROM cdp_identities
    WHERE workspace_id = ${workspaceId}::uuid
      AND (id_type, id_value_norm) IN (SELECT t.a, t.b FROM unnest(${sql.param(ids.map(i => i.idType))}::text[], ${sql.param(ids.map(i => i.idValueNorm))}::text[]) AS t(a, b))`);
  return new Map(rows.map(r => [`${r.id_type}:${r.id_value_norm}`, r.profile_id]));
}

const identityKey = (id: NormalizedIdentityKey): string => `${id.idType}:${id.idValueNorm}`;

async function suppressChunk(deps: Deps, workspaceId: string, entries: readonly Resolved[], source: string, actor: string, via: string): Promise<ChunkResult> {
  const nowIso = nowOf(deps).toISOString();
  const result: ChunkResult = { suppressed: 0, skipped: 0, erased: 0, created: 0, errors: [] };
  const allProfiles = new Set<string>();
  await inTransaction(deps, async tx => {
    const guards = entries.map(e => erasureGuardsForKeys(workspaceId, [...e.ids.map(erasurePersonKeyForIdentity), ...legacyPhonePersonKeys(e.phone)]));
    const allIds = entries.flatMap(e => e.ids);
    // Lock the identifier keys and the profiles that own them in one ordered call, then read the owners again.
    const speculative = await ownersOf(tx, workspaceId, allIds);
    await acquireErasureLocks(tx.db, [...guards.flatMap(g => g.lockKeys), ...new Set([...speculative.values()].map(p => profileLockKey(workspaceId, p)))]);
    const owners = await ownersOf(tx, workspaceId, allIds);
    const late = [...new Set(owners.values())].filter(p => ![...speculative.values()].includes(p));
    if (late.length) await acquireErasureLocks(tx.db, late.map(p => profileLockKey(workspaceId, p)));

    const hashes = new Set<string>([...guards.flatMap(g => g.tombstoneHashes), ...[...new Set(owners.values())].flatMap(p => [erasureHashOf(`profile:${p}`), erasureHashOf(`uid:${p}`)])]);
    const tombstoned = new Set((await tx.db.execute<{ person_key_hash: string }>(sql`
      SELECT person_key_hash FROM privacy_erasure_tombstones
      WHERE workspace_id = ${workspaceId}::uuid AND person_key_hash = ANY(${sql.param([...hashes])}::text[])`)).rows.map(r => r.person_key_hash));

    const targets: Array<{ entry: Resolved; profiles: string[] }> = [];
    for (const [index, entry] of entries.entries()) {
      const mine = [...new Set(entry.ids.map(i => owners.get(identityKey(i))).filter((p): p is string => p !== undefined))];
      if (guards[index]!.tombstoneHashes.some(h => tombstoned.has(h)) || mine.some(p => tombstoned.has(erasureHashOf(`profile:${p}`)) || tombstoned.has(erasureHashOf(`uid:${p}`)))) {
        result.erased++;
        result.skipped++;
        continue;
      }
      const unknown = entry.ids.filter(i => !owners.has(identityKey(i)));
      const profiles = [...mine];
      if (unknown.length) {
        // The identifier has no profile yet. Create one so the suppression holds when the person appears later.
        const made = await upsertProfile(tx, workspaceId, {
          ...(mine.length === 1 ? { profile_id: mine[0]! } : {}),
          ...(unknown.some(i => i.idType === "email_hash") && entry.email ? { email: entry.email } : {}),
          ...(unknown.some(i => i.idType === "phone_hash") && entry.phone ? { phone: entry.phone } : {}),
          attributes: {},
        }, { realtime: false });
        if (made.status === 409) {
          if (made.error === "profile_erased") {
            result.erased++;
            result.skipped++;
          } else {
            result.errors.push({ row: entry.row, message: "The identifier could not be added: it conflicts with another profile or the identity policy." });
          }
          continue;
        }
        if (mine.length !== 1) {
          profiles.push(made.profile_id);
          result.created++;
        }
        for (const id of unknown) owners.set(identityKey(id), made.profile_id);
      }
      targets.push({ entry, profiles });
    }

    const profileIds = [...new Set(targets.flatMap(t => t.profiles))];
    for (const p of profileIds) allProfiles.add(p);
    const states = await ledgerStates(tx, workspaceId, profileIds, nowIso);
    const globallySuppressed = new Set((profileIds.length ? (await tx.db.execute<{ profile_id: string }>(sql`
      SELECT profile_id FROM cdp_profiles WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${sql.param(profileIds)}::uuid[]) AND suppressed_at IS NOT NULL`)).rows : []).map(r => r.profile_id));

    const inserts: Array<{ profileId: string; channel: LedgerChannel; evidence: Record<string, unknown> }> = [];
    const planned = new Set<string>();
    const plannedAll = new Set<string>();
    const endpointPairs = new Set<string>();
    for (const { entry, profiles } of targets) {
      let changed = false;
      for (const profileId of profiles) {
        for (const channel of ledgerChannelsOf(entry.channel)) {
          const key = `${profileId}:${channel}`;
          if (states.get(key) === "suppressed" || planned.has(key)) continue;
          planned.add(key);
          inserts.push({ profileId, channel, evidence: { action: "suppress", reason: entry.reason, source, actor, channel_scope: entry.channel, via } });
          changed = true;
        }
        if (entry.channel === "all" && !globallySuppressed.has(profileId) && !plannedAll.has(profileId)) {
          plannedAll.add(profileId);
          changed = true;
        }
        for (const ch of ENDPOINT_CHANNELS[entry.channel]) endpointPairs.add(`${profileId}|${ch}`);
      }
      if (changed) result.suppressed++;
      else result.skipped++;
    }

    await appendLedger(tx, workspaceId, "suppressed", source, nowIso, inserts);
    if (plannedAll.size) {
      await tx.db.execute(sql`UPDATE cdp_profiles SET suppressed_at = ${nowIso}::timestamptz, updated_at = ${nowIso}::timestamptz
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${sql.param([...plannedAll])}::uuid[]) AND suppressed_at IS NULL`);
      await revokeCohorts(tx, workspaceId, [...plannedAll]);
    }
    if (endpointPairs.size) {
      const pairs = [...endpointPairs].map(p => p.split("|") as [string, string]);
      await tx.db.execute(sql`UPDATE cdp_channel_endpoints e SET status = 'suppressed'
        FROM unnest(${sql.param(pairs.map(p => p[0]))}::uuid[], ${sql.param(pairs.map(p => p[1]))}::text[]) AS t(profile_id, channel)
        WHERE e.workspace_id = ${workspaceId}::uuid AND e.profile_id = t.profile_id AND e.channel = t.channel AND e.status = 'active'`);
    }
    // A channel-level change leaves other cohorts alone but must drop members whose sealed consent snapshot no longer holds.
    for (const profileId of new Set(inserts.map(i => i.profileId))) {
      if (!plannedAll.has(profileId)) await tx.db.execute(sql`SELECT cdp_recheck_member(${workspaceId}::uuid, ${profileId}::uuid, ${nowIso}::timestamptz)`);
    }
  });
  // upsertProfile invalidated before this transaction committed. Do it again so no decision cached in between survives.
  if (allProfiles.size) invalidateProfileDecisionCache(workspaceId, { settle: false });
  return result;
}

const EntryObject = z.strictObject({ email: z.string().max(320).optional(), phone: z.string().max(40).optional() });

/** Normalizes one entry. Returns the entry with its identity keys, or a message that does not echo the identifier. */
function resolveEntry(row: number, raw: { email?: string | undefined; phone?: string | undefined }, channel: SuppressionChannel, reason: string): Resolved | string {
  const email = raw.email?.trim().toLowerCase() || undefined;
  const phone = raw.phone?.trim() || undefined;
  if (!email && !phone) return "The entry needs an email or a phone.";
  if (email && !EmailAddress.safeParse(email).success) return "email is not a valid address.";
  if (phone && canonicalPhoneDigits(phone) === undefined) return "phone is not a valid number.";
  const ids = extractNormalizedIdentities({ email: email ?? null, phone: phone ?? null });
  return { row, channel, reason, ...(email ? { email } : {}), ...(phone ? { phone } : {}), ids };
}

const BulkJson = z.strictObject({
  entries: z.array(z.unknown()).min(1),
  channel: Channel,
  reason: Reason,
  source: Source.optional(),
});
const UnsuppressBody = z.strictObject({
  email: z.string().max(320).optional(),
  phone: z.string().max(40).optional(),
  profile_id: z.string().regex(UUID_RE).optional(),
  channel: Channel,
  reason: Reason,
}).refine(b => [b.email, b.phone, b.profile_id].filter(v => v !== undefined).length === 1, { message: "give exactly one of email, phone or profile_id" });
const ListQuery = z.object({
  channel: Channel.optional(),
  reason: z.string().min(1).max(200).optional(),
  source: z.string().min(1).max(64).optional(),
  since: z.iso.datetime({ offset: true }).optional(),
  until: z.iso.datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(PAGE_MAX).default(100),
  cursor: z.string().max(512).optional(),
}).refine(q => !q.since || !q.until || Date.parse(q.since) <= Date.parse(q.until), { message: "since is after until" });

const CSV_COLUMNS = new Set(["email", "phone", "channel", "reason"]);

export function mountSuppressionRoutes(
  admin: Hono,
  deps: Deps,
  workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
  getAuditActor?: (c: Context) => ConfigAuditActor | undefined,
): void {
  admin.get("/workspaces/:ws/cdp/suppressions", async c => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const q = ListQuery.safeParse(Object.fromEntries(Object.entries(c.req.query()).filter(([, v]) => v !== "")));
    if (!q.success) return c.json({ error: "invalid_query", issues: q.error.issues.map(i => ({ path: i.path, message: i.message })) }, 400);
    const after = q.data.cursor === undefined ? undefined : decodeKey(q.data.cursor);
    if (q.data.cursor !== undefined && !after) return c.json({ error: "invalid_cursor" }, 400);
    const { limit, cursor: _cursor, ...filter } = q.data;
    const page = await listSuppressions(deps, w.id, filter as SuppressionFilter, after, limit);
    return c.json({ suppressions: page.records, next_cursor: page.next });
  });

  admin.get("/workspaces/:ws/cdp/suppressions/export.csv", async c => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const q = ListQuery.safeParse(Object.fromEntries(Object.entries(c.req.query()).filter(([, v]) => v !== "")));
    if (!q.success) return c.json({ error: "invalid_query", issues: q.error.issues.map(i => ({ path: i.path, message: i.message })) }, 400);
    const { limit: _limit, cursor: _cursor, ...filter } = q.data;
    return csvResponse({
      filename: "suppressions.csv",
      header: ["profile_id", "channel", "reason", "source", "since", "email", "phone"],
      rows: suppressionRows(deps, w.id, filter as SuppressionFilter),
    });
  });

  admin.post("/workspaces/:ws/cdp/suppressions/bulk", async c => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const type = (c.req.header("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    const resolved: Resolved[] = [];
    const errors: Array<{ row: number; message: string }> = [];
    let source = "admin_api";
    if (type === "application/json") {
      const body = BulkJson.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues.map(i => ({ path: i.path, message: i.message })) }, 400);
      if (body.data.entries.length > MAX_BULK_SUPPRESSIONS) return c.json({ error: "too_many_entries", max_entries: MAX_BULK_SUPPRESSIONS }, 413);
      source = body.data.source ?? source;
      for (const [index, raw] of body.data.entries.entries()) {
        const parsed = EntryObject.safeParse(raw);
        const out = parsed.success ? resolveEntry(index + 1, parsed.data, body.data.channel, body.data.reason) : "The entry must be an object with an email or a phone.";
        if (typeof out === "string") errors.push({ row: index + 1, message: out });
        else resolved.push(out);
      }
    } else if (type === "text/csv" || type === "application/csv") {
      const defaults = z.object({ channel: Channel.optional(), reason: Reason.optional(), source: Source.optional() })
        .safeParse({ channel: c.req.query("channel") || undefined, reason: c.req.query("reason") || undefined, source: c.req.query("source") || undefined });
      if (!defaults.success) return c.json({ error: "invalid_query", issues: defaults.error.issues.map(i => ({ path: i.path, message: i.message })) }, 400);
      source = defaults.data.source ?? source;
      try {
        const records = parseCsv(c.req.raw.body ?? "", { maxRows: MAX_BULK_SUPPRESSIONS + 1, maxBytes: MAX_CSV_BYTES });
        const head = await records.next();
        if (head.done) return c.json({ error: "empty_csv" }, 400);
        const header = head.value.map(h => h.trim().toLowerCase());
        const bad = header.find(h => !CSV_COLUMNS.has(h));
        if (bad !== undefined || new Set(header).size !== header.length || (!header.includes("email") && !header.includes("phone"))) {
          return c.json({ error: "invalid_header", message: "The header may hold email, phone, channel and reason once each, with at least email or phone." }, 400);
        }
        let row = 0;
        for await (const cells of records) {
          row++;
          if (cells.length !== header.length) {
            errors.push({ row, message: `Expected ${header.length} fields but found ${cells.length}.` });
            continue;
          }
          const get = (name: string) => cells[header.indexOf(name)]?.trim() || undefined;
          const channel = Channel.safeParse(get("channel") ?? defaults.data.channel);
          const reason = Reason.safeParse(get("reason") ?? defaults.data.reason);
          if (!channel.success) {
            errors.push({ row, message: "channel must be email, sms, push or all." });
            continue;
          }
          if (!reason.success) {
            errors.push({ row, message: "A reason is required, in the row or in the reason query parameter." });
            continue;
          }
          const out = resolveEntry(row, { email: get("email"), phone: get("phone") }, channel.data, reason.data);
          if (typeof out === "string") errors.push({ row, message: out });
          else resolved.push(out);
        }
      } catch (err) {
        if (err instanceof CsvError) {
          const tooMany = err.code === "row_limit" || err.code === "byte_limit";
          return c.json({ error: tooMany ? "too_many_entries" : "invalid_csv", code: err.code, message: err.message, row: err.row, ...(tooMany ? { max_entries: MAX_BULK_SUPPRESSIONS } : {}) }, tooMany ? 413 : 400);
        }
        throw err;
      }
    } else {
      return c.json({ error: "unsupported_media_type", accepted: ["application/json", "text/csv"] }, 415);
    }

    const actor = actorOf(getAuditActor?.(c));
    const total = { suppressed: 0, skipped: 0, erased: 0, created_profiles: 0 };
    for (let start = 0; start < resolved.length; start += SUPPRESSION_TX_ENTRIES) {
      const part = await suppressChunk(deps, w.id, resolved.slice(start, start + SUPPRESSION_TX_ENTRIES), source, actor, "bulk");
      total.suppressed += part.suppressed;
      total.skipped += part.skipped;
      total.erased += part.erased;
      total.created_profiles += part.created;
      errors.push(...part.errors);
    }
    errors.sort((a, b) => a.row - b.row);
    return c.json({ suppressed: total.suppressed, skipped: total.skipped, errors, erased: total.erased, created_profiles: total.created_profiles });
  });

  admin.delete("/workspaces/:ws/cdp/suppressions", async c => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = UnsuppressBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues.map(i => ({ path: i.path, message: i.message })) }, 400);
    const { channel, reason } = body.data;
    let ids: NormalizedIdentityKey[] = [];
    if (body.data.email !== undefined || body.data.phone !== undefined) {
      const entry = resolveEntry(1, { email: body.data.email, phone: body.data.phone }, channel, reason);
      if (typeof entry === "string") return c.json({ error: "invalid_body", message: entry }, 400);
      ids = entry.ids;
    }
    const actor = actorOf(getAuditActor?.(c));
    const nowIso = nowOf(deps).toISOString();
    const out = await inTransaction(deps, async tx => {
      const guards = erasureGuardsForKeys(w.id, [...ids.map(erasurePersonKeyForIdentity), ...legacyPhonePersonKeys(body.data.phone)]);
      const lookup = async (): Promise<string | undefined> => {
        if (body.data.profile_id) {
          const p = canonicalUuid(body.data.profile_id);
          const found = await tx.db.execute(sql`SELECT 1 FROM cdp_profiles WHERE workspace_id = ${w.id}::uuid AND profile_id = ${p}::uuid`);
          return found.rowCount ? p : undefined;
        }
        return (await ownersOf(tx, w.id, ids)).get(identityKey(ids[0]!));
      };
      const first = await lookup();
      await acquireErasureLocks(tx.db, [...guards.lockKeys, ...(first ? [profileLockKey(w.id, first)] : [])]);
      const profileId = await lookup();
      if (!profileId) return { status: 404, body: { error: "not_found" } } as const;
      if (profileId !== first) await acquireErasureLocks(tx.db, [profileLockKey(w.id, profileId)]);
      const hashes = [...guards.tombstoneHashes, erasureHashOf(`profile:${profileId}`), erasureHashOf(`uid:${profileId}`)];
      const erased = await tx.db.execute(sql`SELECT 1 FROM privacy_erasure_tombstones WHERE workspace_id = ${w.id}::uuid AND person_key_hash = ANY(${sql.param(hashes)}::text[]) LIMIT 1`);
      if (erased.rowCount) return { status: 404, body: { error: "profile_erased" } } as const;

      const scope = ledgerChannelsOf(channel);
      const states = await ledgerStates(tx, w.id, [profileId], nowIso);
      const endpoints = (await tx.db.execute<{ channel: string }>(sql`
        SELECT DISTINCT channel FROM cdp_channel_endpoints
        WHERE workspace_id = ${w.id}::uuid AND profile_id = ${profileId}::uuid AND status = 'suppressed' AND channel = ANY(${sql.param([...ENDPOINT_CHANNELS[channel]])}::text[])`)).rows
        .map(r => (r.channel.startsWith("push_") ? "push" : r.channel));
      const profile = (await tx.db.execute<{ suppressed_at: string | null }>(sql`
        SELECT suppressed_at FROM cdp_profiles WHERE workspace_id = ${w.id}::uuid AND profile_id = ${profileId}::uuid`)).rows[0];
      const liftAll = channel === "all" && profile?.suppressed_at != null;
      // Never downgrade an explicit `unsubscribed` opt-out to `not_subscribed`: only lift actual suppressions or non-opted-out channels under global hold.
      const lifted = scope.filter(ch => {
        const cur = states.get(`${profileId}:${ch}`);
        if (cur === "unsubscribed") return false;
        return cur === "suppressed" || endpoints.includes(ch) || liftAll;
      });
      // The audit rows are `not_subscribed`: lifting a suppression does not grant consent to message the person.
      await appendLedger(tx, w.id, "not_subscribed", "admin_api", nowIso,
        lifted.map(ch => ({ profileId, channel: ch, evidence: { action: "unsuppress", reason, actor, channel_scope: channel, prior_status: "suppressed" } })));
      await tx.db.execute(sql`UPDATE cdp_channel_endpoints SET status = 'active'
        WHERE workspace_id = ${w.id}::uuid AND profile_id = ${profileId}::uuid AND status = 'suppressed' AND channel = ANY(${sql.param([...ENDPOINT_CHANNELS[channel]])}::text[])`);
      if (liftAll) {
        await tx.db.execute(sql`UPDATE cdp_profiles SET suppressed_at = NULL, updated_at = ${nowIso}::timestamptz
          WHERE workspace_id = ${w.id}::uuid AND profile_id = ${profileId}::uuid`);
      }
      return { status: 200, body: { profile_id: profileId, channel, unsuppressed: lifted.length > 0 || liftAll, channels: lifted, profile_suppressed: !liftAll && profile?.suppressed_at != null } } as const;
    });
    if (out.status === 200 && out.body.unsuppressed) invalidateProfileDecisionCache(w.id, { settle: false });
    return c.json(out.body, out.status);
  });
}
