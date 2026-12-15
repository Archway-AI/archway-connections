// Optional CDP & Unified JourneyEngine projection bridge.
// Runs inside the ingest transaction ONLY when `tx.cdpEnabled === true`.
// Projects consented events into `cdp_events` (and verified purchases into `commerce_orders`),
// atomically exits matching `journey_runs` (including runs freshly claimed by a racing timer worker),
// retracts open Bell Inbox cards in `in_app_messages`, and leaves unrelated shoppers untouched.
import { createHash, randomUUID } from "node:crypto";
import {
  applyProfilePatch,
  extractNormalizedIdentities,
  JourneyGraphSchema,
} from "@archwayai/connections-cdp";
import type { ProfilePatchOp } from "@archwayai/connections-cdp";
import { isPoisonIdentityId, reconcileEffectiveAt } from "@archwayai/connections-spec";
import type { ArchwayEvent, ConsentScope } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import { withdrawalFor } from "../consent-withdrawal.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { acquireErasureLocks, canonicalUuid, erasureGuardsForKeys, hasAnyErasureTombstone, isProfileTombstoned, profileLockKey } from "../lifecycle.ts";
import { hasActiveEngineSource, storedEvent } from "../router.ts";
import type { EventRow } from "../router.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PURCHASE_EVENTS = new Set(["purchase", "purchase_observed"]);
const SCOPE_RANK: Record<ConsentScope, number> = { denied: 0, unknown: 1, analytics: 2, marketing: 3 };
const minScope = (a: ConsentScope, b: ConsentScope): ConsentScope => (SCOPE_RANK[a] <= SCOPE_RANK[b] ? a : b);

export interface CdpProjectionResult {
  readonly projectedProfileIds: string[];
  readonly exitedRunIds: string[];
  readonly retractedMessageIds: string[];
  readonly enrolledRunIds: string[];
  readonly mergedFromProfileIds: string[];
}

const EMPTY_RESULT: CdpProjectionResult = {
  projectedProfileIds: [],
  exitedRunIds: [],
  retractedMessageIds: [],
  enrolledRunIds: [],
  mergedFromProfileIds: [],
};

const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
const FORBIDDEN_ATTR_KEYS = new Set(["__proto__", "constructor", "prototype", "email", "raw_email", "phone", "ssn_last4", "password", "secret"]);

function extractSafeAttributeOps(event: ArchwayEvent): ProfilePatchOp[] {
  const traits = event.traits;
  if (!traits || typeof traits !== "object") return [];
  const ops: ProfilePatchOp[] = [];
  const pushSafe = (key: string, val: unknown) => {
    if (!key || FORBIDDEN_ATTR_KEYS.has(key) || val === undefined || val === null) return;
    if (typeof val === "string" || typeof val === "number" || typeof val === "boolean") {
      ops.push({ op: "set", key, value: val });
    }
  };
  pushSafe("first_name", traits.first_name);
  pushSafe("last_name", traits.last_name);
  pushSafe("city", traits.city);
  pushSafe("region", traits.region);
  pushSafe("postal_code", traits.postal_code);
  pushSafe("country", traits.country);
  if (traits.extra && typeof traits.extra === "object" && !Array.isArray(traits.extra)) {
    for (const [k, v] of Object.entries(traits.extra as Record<string, unknown>)) {
      if (k.length <= 64 && /^[A-Za-z0-9_.-]+$/.test(k)) pushSafe(k, v);
    }
  }
  return ops;
}

/**
 * Reassigns all CDP state from an anonymous-only profile into a surviving known profile inside the caller's tx.
 * Only called when `fromProfileId` has ZERO known identities (`priority < 40`) so two known shoppers on a shared
 * browser are NEVER merged automatically.
 */
async function mergeAnonProfileIntoKnown(
  tx: Deps,
  workspaceId: string,
  fromProfileId: string,
  toProfileId: string,
  nowIso: string,
): Promise<boolean> {
  if (fromProfileId === toProfileId) return false;
  const knownCheck = await tx.db.execute<{ hit: number }>(
    sql`SELECT 1 AS hit FROM cdp_identities
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid AND priority < 40
        LIMIT 1`,
  );
  if (knownCheck.rows.length > 0) return false;

  const [fromProfRes, toProfRes] = await Promise.all([
    tx.db.execute<{ attributes: Record<string, unknown> | null; suppressed_at: Date | string | null }>(
      sql`SELECT attributes, suppressed_at FROM cdp_profiles WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid LIMIT 1`,
    ),
    tx.db.execute<{ attributes: Record<string, unknown> | null; suppressed_at: Date | string | null }>(
      sql`SELECT attributes, suppressed_at FROM cdp_profiles WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${toProfileId}::uuid LIMIT 1`,
    ),
  ]);
  if (!fromProfRes.rows[0] || !toProfRes.rows[0]) return false;

  const fromAttrs = fromProfRes.rows[0].attributes ?? {};
  const toAttrs = toProfRes.rows[0].attributes ?? {};
  const setOnceOps: ProfilePatchOp[] = Object.entries(fromAttrs)
    .filter(([k, v]) => !FORBIDDEN_ATTR_KEYS.has(k) && v !== undefined && v !== null)
    .map(([key, value]) => ({ op: "setOnce" as const, key, value }));
  const toSup = toProfRes.rows[0].suppressed_at ? new Date(toProfRes.rows[0].suppressed_at).toISOString() : null;
  const fromSup = fromProfRes.rows[0].suppressed_at ? new Date(fromProfRes.rows[0].suppressed_at).toISOString() : null;
  const mergedSup = toSup && fromSup ? (toSup <= fromSup ? toSup : fromSup) : (toSup ?? fromSup);
  const mergedAttrs = setOnceOps.length > 0 ? applyProfilePatch(toAttrs, setOnceOps) : toAttrs;
  if (setOnceOps.length > 0 || mergedSup !== toSup) {
    await tx.db.execute(
      sql`UPDATE cdp_profiles
          SET attributes = ${JSON.stringify(mergedAttrs)}::jsonb,
              suppressed_at = ${mergedSup}::timestamptz,
              updated_at = ${nowIso}::timestamptz
          WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${toProfileId}::uuid`,
    );
  }

  await tx.db.execute(
    sql`INSERT INTO cdp_profile_merges (merge_id, workspace_id, from_profile_id, to_profile_id, reason, merged_at)
        VALUES (${randomUUID()}::uuid, ${workspaceId}::uuid, ${fromProfileId}::uuid, ${toProfileId}::uuid, 'anon_to_known', ${nowIso}::timestamptz)`,
  );
  await tx.db.execute(
    sql`UPDATE cdp_identities SET profile_id = ${toProfileId}::uuid, last_seen_at = ${nowIso}::timestamptz
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  await tx.db.execute(
    sql`UPDATE cdp_events SET profile_id = ${toProfileId}::uuid
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  await tx.db.execute(
    sql`UPDATE commerce_orders SET profile_id = ${toProfileId}::uuid
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  await tx.db.execute(
    sql`UPDATE cdp_consent_ledger SET profile_id = ${toProfileId}::uuid
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  await tx.db.execute(
    sql`UPDATE cdp_channel_endpoints SET profile_id = ${toProfileId}::uuid, last_seen_at = ${nowIso}::timestamptz
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  await tx.db.execute(
    sql`UPDATE in_app_messages SET profile_id = ${toProfileId}::uuid
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  await tx.db.execute(
    sql`INSERT INTO cdp_holdout_logs (workspace_id, audience_id, profile_id, arm, bucket, assigned_at)
        SELECT workspace_id, audience_id, ${toProfileId}::uuid, arm, bucket, assigned_at
        FROM cdp_holdout_logs
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid
        ON CONFLICT (workspace_id, audience_id, profile_id) DO NOTHING`,
  );
  await tx.db.execute(
    sql`DELETE FROM cdp_holdout_logs WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  await tx.db.execute(
    sql`UPDATE journey_runs f
        SET profile_id = ${toProfileId}::uuid, updated_at = ${nowIso}::timestamptz
        WHERE f.workspace_id = ${workspaceId}::uuid AND f.profile_id = ${fromProfileId}::uuid
          AND NOT EXISTS (
            SELECT 1 FROM journey_runs t
            WHERE t.workspace_id = f.workspace_id
              AND t.journey_id = f.journey_id
              AND t.profile_id = ${toProfileId}::uuid
              AND t.correlation_key = f.correlation_key
              AND t.entry_seq = f.entry_seq
          )`,
  );
  await tx.db.execute(
    sql`DELETE FROM journey_exit_subscriptions
        WHERE workspace_id = ${workspaceId}::uuid
          AND run_id IN (SELECT run_id FROM journey_runs WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid)`,
  );
  await tx.db.execute(
    sql`DELETE FROM journey_run_steps
        WHERE workspace_id = ${workspaceId}::uuid
          AND run_id IN (SELECT run_id FROM journey_runs WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid)`,
  );
  await tx.db.execute(
    sql`DELETE FROM journey_runs WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  await tx.db.execute(
    sql`UPDATE journey_exit_subscriptions SET profile_id = ${toProfileId}::uuid
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  await tx.db.execute(
    sql`DELETE FROM cdp_profiles WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${fromProfileId}::uuid`,
  );
  return true;
}

/** Extracts lookup & lock person keys for Segment-compatible `alias` events carrying `properties.previous_id`. */
export function aliasPreviousPersonKeys(event: ArchwayEvent): string[] {
  if (event.type !== "alias") return [];
  const rawPrev = typeof event.properties?.previous_id === "string" ? event.properties.previous_id.trim() : "";
  if (!rawPrev || isPoisonIdentityId(rawPrev)) return [];
  const keys = new Set<string>([`iid:${rawPrev}`, `uid:${rawPrev}`]);
  if (UUID_RE.test(rawPrev)) keys.add(`uid:${canonicalUuid(rawPrev)}`);
  return [...keys];
}

function identityPairsFromPersonKeys(keys: readonly string[]): { idTypes: string[]; idValues: string[]; directProfileIds: string[] } {
  const idTypes: string[] = [];
  const idValues: string[] = [];
  const directProfileIds: string[] = [];
  for (const key of keys) {
    if (key.startsWith("em:")) {
      idTypes.push("email_hash");
      idValues.push(key.slice(3));
    } else if (key.startsWith("ph:")) {
      idTypes.push("phone_hash");
      idValues.push(key.slice(3));
    } else if (key.startsWith("uid:")) {
      const val = key.slice(4);
      idTypes.push("customer_id", "external_id");
      idValues.push(val, val);
      if (UUID_RE.test(val)) {
        const lower = canonicalUuid(val);
        if (lower !== val) {
          idTypes.push("customer_id", "external_id");
          idValues.push(lower, lower);
        }
        if (!directProfileIds.includes(lower)) directProfileIds.push(lower);
      }
    } else if (key.startsWith("iid:")) {
      idTypes.push("instance_id");
      idValues.push(key.slice(4));
    }
  }
  return { idTypes, idValues, directProfileIds };
}

function candidateCorrelationKeys(props: Record<string, unknown> | undefined): string[] {
  const out = new Set<string>();
  for (const key of ["checkout_id", "cart_id", "order_id"]) {
    const v = props?.[key];
    if (typeof v === "string" && v.trim()) out.add(v.trim());
  }
  return [...out];
}

/**
 * Resolves all candidate CDP profile IDs matching any incoming person keys for an entire batch so
 * `prelockEventsBatch` can acquire the union of `:key:` and `:profile:` locks in one global sorted order.
 */
export async function resolveBatchCdpProfileIds(tx: Deps, workspaceId: string, allKeys: readonly string[]): Promise<string[]> {
  if (!tx.cdpEnabled || allKeys.length === 0) return [];
  const lookup = identityPairsFromPersonKeys(allKeys);
  if (lookup.idTypes.length === 0 && lookup.directProfileIds.length === 0) return [];
  const pgTextArray = (items: readonly string[]) => sql`ARRAY[${sql.join(items.map((v) => sql`${v}`), sql`, `)}]::text[]`;
  const pgUuidArray = (items: readonly string[]) => sql`ARRAY[${sql.join(items.map((v) => sql`${v}::uuid`), sql`, `)}]::uuid[]`;
  const found = new Set<string>();
  if (lookup.idTypes.length > 0) {
    const res = await tx.db.execute<{ profile_id: string }>(
      sql`SELECT DISTINCT i.profile_id
          FROM cdp_identities i
          JOIN unnest(${pgTextArray(lookup.idTypes)}, ${pgTextArray(lookup.idValues)}) AS q(id_type, id_value_norm)
            ON i.id_type = q.id_type
           AND (
             i.id_value_norm = q.id_value_norm
             OR (
               i.id_type IN ('customer_id', 'external_id')
               AND i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
               AND lower(i.id_value_norm) = lower(q.id_value_norm)
             )
           )
          WHERE i.workspace_id = ${workspaceId}::uuid`,
    );
    for (const r of res.rows) found.add(canonicalUuid(String(r.profile_id)));
  }
  if (lookup.directProfileIds.length > 0) {
    const res = await tx.db.execute<{ profile_id: string }>(
      sql`SELECT profile_id FROM cdp_profiles
          WHERE workspace_id = ${workspaceId}::uuid
            AND profile_id = ANY(${pgUuidArray(lookup.directProfileIds)})`,
    );
    for (const r of res.rows) found.add(canonicalUuid(String(r.profile_id)));
  }
  return [...found].sort();
}

/**
 * Projects a stored consented router event into optional CDP (`cdp_events`, `commerce_orders`) and
 * atomically fires matching journey exit rules + Bell Inbox card retractions inside the caller's transaction.
 * Preserves global advisory lock ordering (`:key:` acquired in ingest BEFORE sorted `:profile:` locks here).
 */
export async function projectEventToCdpAndJourneys(
  tx: Deps,
  row: EventRow,
  options?: { readonly revocationKeys?: readonly string[] },
): Promise<CdpProjectionResult> {
  if (!tx.cdpEnabled) return EMPTY_RESULT;

  // Handle explicit `/v1/consent` revocations (`denied` / `unknown`) BEFORE the consent-scope early return:
  // record `unsubscribed` in `cdp_consent_ledger` on EXISTING non-tombstoned profiles without creating profiles,
  // storing PII, or writing `cdp_events`.
  if (
    row.eventName === "consent_updated" &&
    row.consentStated &&
    (row.consentScope === "denied" || row.consentScope === "unknown")
  ) {
    const revKeys = [...new Set([...row.personKeys, ...(options?.revocationKeys ?? [])])];
    if (revKeys.length === 0) return EMPTY_RESULT;
    const guards = erasureGuardsForKeys(row.workspaceId, revKeys);
    if (await hasAnyErasureTombstone(tx.db, row.workspaceId, guards.tombstoneHashes)) return EMPTY_RESULT;
    const revProfiles = await resolveBatchCdpProfileIds(tx, row.workspaceId, revKeys);
    if (revProfiles.length === 0) return EMPTY_RESULT;
    await acquireErasureLocks(tx.db, revProfiles.map((pid) => profileLockKey(row.workspaceId, pid)));
    const event = storedEvent(row.payload);
    const effectiveAtIso = reconcileEffectiveAt({
      occurredAt: row.occurredAt.toISOString(),
      sentAt: event.sent_at ?? null,
      receivedAt: row.receivedAt.toISOString(),
    }).effectiveAt;
    const evidenceJson = JSON.stringify({ event_id: row.eventId, scope: row.consentScope });
    const revokedPairs: ReadonlyArray<readonly [string, string]> = [
      ["email", "marketing"],
      ["sms", "marketing"],
      ["push", "marketing"],
      ["in_app", "marketing"],
      ["ads", "marketing"],
      ["analytics", "analytics"],
    ];
    for (const pid of revProfiles) {
      if (await isProfileTombstoned(tx.db, row.workspaceId, pid)) continue;
      for (const [channel, purpose] of revokedPairs) {
        await tx.db.execute(
          sql`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, evidence, effective_at)
              VALUES (${randomUUID()}::uuid, ${row.workspaceId}::uuid, ${pid}::uuid, ${channel}, ${purpose}, 'unsubscribed', 'v1_consent', ${evidenceJson}::jsonb, ${effectiveAtIso}::timestamptz)`,
        );
      }
    }
    return EMPTY_RESULT;
  }

  if (row.consentScope !== "analytics" && row.consentScope !== "marketing") return EMPTY_RESULT;
  if (row.personKeys.length === 0) return EMPTY_RESULT;
  const withdrawn = await withdrawalFor(tx, row.workspaceId, row.personKeys, row.occurredAt);
  const effectiveConsent = withdrawn ? minScope(row.consentScope, withdrawn) : row.consentScope;
  if (effectiveConsent !== "analytics" && effectiveConsent !== "marketing") return EMPTY_RESULT;

  // On a paired shop (active signed engine source), never allow unverified browser purchase observations
  // to project as revenue or trigger `purchase` journey exits.
  if (row.trust < 2 && PURCHASE_EVENTS.has(row.eventName)) {
    if (await hasActiveEngineSource(tx, row.workspaceId)) return EMPTY_RESULT;
  }

  const event = storedEvent(row.payload);
  const aliasPrevKeys = row.type === "alias" ? aliasPreviousPersonKeys(event) : [];
  const currentLookup = identityPairsFromPersonKeys(row.personKeys);
  const prevLookup = aliasPrevKeys.length > 0 ? identityPairsFromPersonKeys(aliasPrevKeys) : { idTypes: [], idValues: [], directProfileIds: [] };
  if (
    currentLookup.idTypes.length === 0 &&
    currentLookup.directProfileIds.length === 0 &&
    prevLookup.idTypes.length === 0 &&
    prevLookup.directProfileIds.length === 0
  ) {
    return EMPTY_RESULT;
  }

  const pgTextArray = (items: readonly string[]) => sql`ARRAY[${sql.join(items.map((v) => sql`${v}`), sql`, `)}]::text[]`;
  const pgUuidArray = (items: readonly string[]) => sql`ARRAY[${sql.join(items.map((v) => sql`${v}::uuid`), sql`, `)}]::uuid[]`;

  // Rank direct user-ID UUID profile matches alongside authoritative customer_id identities (priority 10),
  // strictly ahead of weaker shared-browser instance_id / alias previous_id matches (priority 40+).
  const candidates: Array<{ profileId: string; priority: number; firstSeenMs: number; fromCurrentKnown: boolean }> = [];

  const queryIdentityCandidates = async (
    lk: { idTypes: string[]; idValues: string[]; directProfileIds: string[] },
    isCurrentEventKey: boolean,
  ) => {
    if (lk.idTypes.length > 0) {
      const res = await tx.db.execute<{ profile_id: string; priority: number; first_seen_at: Date | string }>(
        sql`SELECT i.profile_id, i.priority, i.first_seen_at
            FROM cdp_identities i
            JOIN unnest(${pgTextArray(lk.idTypes)}, ${pgTextArray(lk.idValues)}) AS q(id_type, id_value_norm)
              ON i.id_type = q.id_type
             AND (
               i.id_value_norm = q.id_value_norm
               OR (
                 i.id_type IN ('customer_id', 'external_id')
                 AND i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                 AND lower(i.id_value_norm) = lower(q.id_value_norm)
               )
             )
            WHERE i.workspace_id = ${row.workspaceId}::uuid
            ORDER BY i.priority ASC, i.first_seen_at ASC`,
      );
      for (const r of res.rows) {
        const ts = r.first_seen_at instanceof Date ? r.first_seen_at.getTime() : Date.parse(String(r.first_seen_at));
        const prio = Number(r.priority ?? 100);
        candidates.push({
          profileId: canonicalUuid(String(r.profile_id)),
          // Previous-id alias matches must never outrank the event's current authoritative identity.
          priority: isCurrentEventKey ? prio : Math.max(prio, 40),
          firstSeenMs: Number.isFinite(ts) ? ts : 0,
          fromCurrentKnown: isCurrentEventKey && prio < 40,
        });
      }
    }
    if (lk.directProfileIds.length > 0) {
      const res = await tx.db.execute<{ profile_id: string; created_at: Date | string }>(
        sql`SELECT profile_id, created_at FROM cdp_profiles
            WHERE workspace_id = ${row.workspaceId}::uuid
              AND profile_id = ANY(${pgUuidArray(lk.directProfileIds)})`,
      );
      for (const r of res.rows) {
        const ts = r.created_at instanceof Date ? r.created_at.getTime() : Date.parse(String(r.created_at));
        candidates.push({
          profileId: canonicalUuid(String(r.profile_id)),
          priority: isCurrentEventKey ? 10 : 40,
          firstSeenMs: Number.isFinite(ts) ? ts : 0,
          fromCurrentKnown: isCurrentEventKey,
        });
      }
    }
  };

  await queryIdentityCandidates(currentLookup, true);
  if (aliasPrevKeys.length > 0) {
    await queryIdentityCandidates(prevLookup, false);
  }

  candidates.sort(
    (a, b) =>
      Number(b.fromCurrentKnown) - Number(a.fromCurrentKnown) ||
      a.priority - b.priority ||
      a.firstSeenMs - b.firstSeenMs ||
      a.profileId.localeCompare(b.profileId),
  );
  const matchedProfiles: string[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    if (!seen.has(c.profileId)) {
      seen.add(c.profileId);
      matchedProfiles.push(c.profileId);
    }
  }

  const nowIso = nowOf(tx).toISOString();
  const effectiveAtIso = reconcileEffectiveAt({
    occurredAt: row.occurredAt.toISOString(),
    sentAt: event.sent_at ?? null,
    receivedAt: row.receivedAt.toISOString(),
  }).effectiveAt;

  const normalizedIds = extractNormalizedIdentities({
    customerId: event.identity?.user_id ?? null,
    email: event.traits?.email ?? null,
    phone: event.traits?.phone ?? null,
    instanceId: event.identity?.instance_id ?? null,
  });

  const incomingHasKnownId = normalizedIds.some((id) => id.priority < 40);
  const activeProfiles: string[] = [];
  const materializeFreshProfile = async (): Promise<string | null> => {
    const rawUid = event.identity?.user_id?.trim() ?? "";
    const newProfileId = UUID_RE.test(rawUid) ? canonicalUuid(rawUid) : randomUUID();
    await acquireErasureLocks(tx.db, [profileLockKey(row.workspaceId, newProfileId)]);
    if (await isProfileTombstoned(tx.db, row.workspaceId, newProfileId)) return null;
    await tx.db.execute(
      sql`INSERT INTO cdp_profiles (workspace_id, profile_id, created_at, updated_at)
          VALUES (${row.workspaceId}::uuid, ${newProfileId}::uuid, ${nowIso}::timestamptz, ${nowIso}::timestamptz)
          ON CONFLICT (workspace_id, profile_id) DO NOTHING`,
    );
    return newProfileId;
  };

  if (matchedProfiles.length === 0) {
    // Live Auto-IDR: materialize a brand-new CDP profile & identity links for consented incoming events!
    if (normalizedIds.length === 0) return EMPTY_RESULT;
    const created = await materializeFreshProfile();
    if (!created) return EMPTY_RESULT;
    activeProfiles.push(created);
  } else {
    // Acquire sorted `:profile:` advisory locks strictly after ingest's `:key:` locks (global deadlock-free order).
    await acquireErasureLocks(tx.db, matchedProfiles.map((pid) => profileLockKey(row.workspaceId, pid)));
    for (const pid of matchedProfiles) {
      if (!(await isProfileTombstoned(tx.db, row.workspaceId, pid))) {
        activeProfiles.push(pid);
      }
    }
    if (activeProfiles.length === 0) return EMPTY_RESULT;
  }

  let primaryProfile = activeProfiles[0]!;
  let remainingProfiles = activeProfiles.slice(1);
  const primaryMatchedByCurrentKnown = candidates.some((c) => c.profileId === primaryProfile && c.fromCurrentKnown);

  // Shared-browser known-shopper isolation: if the event carries a NEW known identity (`user_id`/`email`/`phone`)
  // that did NOT match any existing known profile, and the browser/previous_id matched a profile that ALREADY owns
  // a known identity (shopper A), NEVER attach shopper B's identities onto shopper A — materialize a separate profile!
  if (incomingHasKnownId && !primaryMatchedByCurrentKnown) {
    const existingKnown = await tx.db.execute<{ hit: number }>(
      sql`SELECT 1 AS hit FROM cdp_identities
          WHERE workspace_id = ${row.workspaceId}::uuid
            AND profile_id = ${primaryProfile}::uuid
            AND priority < 40
          LIMIT 1`,
    );
    if (existingKnown.rows.length > 0) {
      const created = await materializeFreshProfile();
      if (!created) return EMPTY_RESULT;
      remainingProfiles = activeProfiles;
      primaryProfile = created;
    }
  }

  const mergedFromProfileIds: string[] = [];

  // Governed anon->known auto-merge: ONLY on explicit `identify` / `alias` events (never on passive `track` /
  // `orders/paid` webhooks, protecting shared-browser shoppers!), absorb strictly anonymous-only secondary profiles.
  const isIdentityBindingEvent = row.type === "identify" || row.type === "alias";
  const primaryHasKnownId =
    incomingHasKnownId ||
    candidates.some((c) => c.profileId === primaryProfile && c.priority < 40);
  if (isIdentityBindingEvent && primaryHasKnownId && remainingProfiles.length > 0) {
    for (const otherPid of remainingProfiles) {
      const merged = await mergeAnonProfileIntoKnown(tx, row.workspaceId, otherPid, primaryProfile, nowIso);
      if (merged) mergedFromProfileIds.push(otherPid);
    }
  }

  // Upsert normalized identities onto primaryProfile (never stealing an identity owned by another profile).
  for (const id of normalizedIds) {
    await tx.db.execute(
      sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority, first_seen_at, last_seen_at)
          VALUES (${row.workspaceId}::uuid, ${id.idType}, ${id.idValueNorm}, ${primaryProfile}::uuid, ${id.priority}, ${nowIso}::timestamptz, ${nowIso}::timestamptz)
          ON CONFLICT (workspace_id, id_type, id_value_norm) DO UPDATE
          SET last_seen_at = EXCLUDED.last_seen_at
          WHERE cdp_identities.profile_id = ${primaryProfile}::uuid`,
    );
  }

  // Auto-patch safe profile attributes from consented traits.
  const attrOps = extractSafeAttributeOps(event);
  if (attrOps.length > 0) {
    const curProf = await tx.db.execute<{ attributes: Record<string, unknown> | null }>(
      sql`SELECT attributes FROM cdp_profiles WHERE workspace_id = ${row.workspaceId}::uuid AND profile_id = ${primaryProfile}::uuid LIMIT 1`,
    );
    const mergedAttrs = applyProfilePatch(curProf.rows[0]?.attributes ?? {}, attrOps);
    await tx.db.execute(
      sql`UPDATE cdp_profiles SET attributes = ${JSON.stringify(mergedAttrs)}::jsonb, updated_at = ${nowIso}::timestamptz
          WHERE workspace_id = ${row.workspaceId}::uuid AND profile_id = ${primaryProfile}::uuid`,
    );
  }

  // Monotonically upsert email & SMS channel endpoints (preserving suppressed/bounced/revoked status if set).
  const rawEmail = event.traits?.email?.trim().toLowerCase();
  if (rawEmail && rawEmail.includes("@")) {
    const emailHash = sha256Hex(rawEmail);
    await tx.db.execute(
      sql`INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at, created_at)
          VALUES (${row.workspaceId}::uuid, ${randomUUID()}::uuid, ${primaryProfile}::uuid, 'email', ${rawEmail}, ${emailHash}, 'active', ${nowIso}::timestamptz, ${nowIso}::timestamptz)
          ON CONFLICT (workspace_id, channel, address_hash) DO UPDATE
          SET last_seen_at = EXCLUDED.last_seen_at
          WHERE cdp_channel_endpoints.profile_id = ${primaryProfile}::uuid`,
    );
  }
  const rawPhone = event.traits?.phone?.trim();
  const phoneDigits = rawPhone?.replace(/\D/g, "") ?? "";
  if (rawPhone && phoneDigits.length >= 7) {
    const phoneHash = sha256Hex(phoneDigits);
    await tx.db.execute(
      sql`INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at, created_at)
          VALUES (${row.workspaceId}::uuid, ${randomUUID()}::uuid, ${primaryProfile}::uuid, 'sms', ${rawPhone}, ${phoneHash}, 'active', ${nowIso}::timestamptz, ${nowIso}::timestamptz)
          ON CONFLICT (workspace_id, channel, address_hash) DO UPDATE
          SET last_seen_at = EXCLUDED.last_seen_at
          WHERE cdp_channel_endpoints.profile_id = ${primaryProfile}::uuid`,
    );
  }

  // Explicit `/v1/consent` (`consent_updated` with stated consent) appends time-bounded ledger rows.
  if (row.eventName === "consent_updated" && row.consentStated) {
    const mktStatus = effectiveConsent === "marketing" ? "subscribed" : "unsubscribed";
    const evJson = JSON.stringify({ event_id: row.eventId, scope: effectiveConsent });
    for (const ch of ["email", "sms", "push", "in_app", "ads"] as const) {
      if (ch === "email" || mktStatus === "unsubscribed") {
        await tx.db.execute(
          sql`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, evidence, effective_at)
              VALUES (${randomUUID()}::uuid, ${row.workspaceId}::uuid, ${primaryProfile}::uuid, ${ch}, 'marketing', ${mktStatus}, 'v1_consent', ${evJson}::jsonb, ${effectiveAtIso}::timestamptz)`,
        );
      }
    }
    await tx.db.execute(
      sql`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, evidence, effective_at)
          VALUES (${randomUUID()}::uuid, ${row.workspaceId}::uuid, ${primaryProfile}::uuid, 'analytics', 'analytics', 'subscribed', 'v1_consent', ${evJson}::jsonb, ${effectiveAtIso}::timestamptz)`,
    );
  }

  const propsJson = JSON.stringify(event.properties ?? {});

  await tx.db.execute(
    sql`INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties, created_at)
        VALUES (${row.workspaceId}::uuid, ${row.eventId}, ${primaryProfile}::uuid, ${row.eventName}, ${effectiveAtIso}::timestamptz, ${propsJson}::jsonb, ${nowIso}::timestamptz)
        ON CONFLICT (workspace_id, event_id) DO NOTHING`,
  );

  if (row.eventName === "purchase" && row.trust >= 2) {
    const orderId = typeof event.properties?.order_id === "string" ? event.properties.order_id.trim() : "";
    const valueMinor = typeof event.properties?.value_minor === "number" && Number.isFinite(event.properties.value_minor) ? Math.trunc(event.properties.value_minor) : 0;
    const currency = typeof event.properties?.currency === "string" && event.properties.currency.trim() ? event.properties.currency.trim().toUpperCase() : "USD";
    if (orderId) {
      await tx.db.execute(
        sql`INSERT INTO commerce_orders (workspace_id, order_id, profile_id, total_minor, currency, status, created_at)
            VALUES (${row.workspaceId}::uuid, ${orderId}, ${primaryProfile}::uuid, ${valueMinor}, ${currency}, 'paid', ${effectiveAtIso}::timestamptz)
            ON CONFLICT (workspace_id, order_id) DO NOTHING`,
      );
    }
  }

  const corrKeys = candidateCorrelationKeys(event.properties);
  const corrFilter = corrKeys.length > 0
    ? sql`(s.correlation_key = '' OR s.correlation_key = ANY(${pgTextArray(corrKeys)}))`
    : sql`s.correlation_key = ''`;
  const reason = `exit_event:${row.eventName}`;
  const exitedRunIds: string[] = [];
  const retractedMessageIds: string[] = [];

  // Restrict journey exits to the resolved primary profile plus any profiles explicitly merged into it,
  // so shared-browser co-occurring instance_ids belonging to another unmerged shopper are never retracted.
  let exitProfiles: string[] = [primaryProfile];
  if (remainingProfiles.length > 0) {
    const others = remainingProfiles;
    const mergedRes = await tx.db.execute<{ from_profile_id: string }>(
      sql`WITH RECURSIVE lineage AS (
            SELECT from_profile_id, to_profile_id
            FROM cdp_profile_merges
            WHERE workspace_id = ${row.workspaceId}::uuid
              AND to_profile_id = ${primaryProfile}::uuid
            UNION
            SELECT m.from_profile_id, m.to_profile_id
            FROM cdp_profile_merges m
            JOIN lineage l ON m.to_profile_id = l.from_profile_id
            WHERE m.workspace_id = ${row.workspaceId}::uuid
          )
          SELECT from_profile_id FROM lineage WHERE from_profile_id = ANY(${pgUuidArray(others)})`,
    );
    const mergedSet = new Set(mergedRes.rows.map((r) => canonicalUuid(String(r.from_profile_id))));
    exitProfiles = [primaryProfile, ...others.filter((pid) => mergedSet.has(pid))];
  }

  for (const profileId of exitProfiles) {
    const exitRes = await tx.db.execute<{ exited_run_ids: string[] | null; retracted_message_ids: string[] | null }>(
      sql`WITH matched AS (
            SELECT s.run_id
            FROM journey_exit_subscriptions s
            WHERE s.workspace_id = ${row.workspaceId}::uuid
              AND s.profile_id = ${profileId}::uuid
              AND s.event_name = ${row.eventName}
              AND ${corrFilter}
          ),
          exited AS (
            UPDATE journey_runs r
            SET status = 'exited', next_wake_at = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ${nowIso}::timestamptz
            FROM matched m
            WHERE r.workspace_id = ${row.workspaceId}::uuid
              AND r.run_id = m.run_id
              AND r.status IN ('running', 'waiting_time', 'waiting_event', 'waiting_delivery', 'awaiting_review')
            RETURNING r.run_id
          ),
          retracted AS (
            UPDATE in_app_messages m
            SET delivery_status = 'retracted', retracted_at = ${nowIso}::timestamptz, retract_reason = ${reason}
            WHERE m.workspace_id = ${row.workspaceId}::uuid
              AND m.journey_run_id IN (SELECT run_id FROM exited)
              AND m.retracted_at IS NULL
            RETURNING m.message_id, m.journey_run_id
          ),
          logged AS (
            INSERT INTO journey_run_steps (workspace_id, run_id, node_id, outcome, detail, executed_at)
            SELECT ${row.workspaceId}::uuid, r.journey_run_id, '__exit__', 'retracted',
                   jsonb_build_object('message_id', r.message_id, 'reason', ${reason}::text, 'event_id', ${row.eventId}::text),
                   ${nowIso}::timestamptz
            FROM retracted r
            RETURNING detail ->> 'message_id' AS message_id
          ),
          held_retractions AS (
            INSERT INTO journey_run_steps (workspace_id, run_id, node_id, outcome, detail, executed_at)
            SELECT DISTINCT ${row.workspaceId}::uuid, s.run_id, '__exit__', 'retraction_pending',
                   jsonb_build_object('message_id', s.detail ->> 'send_id', 'reason', ${reason}::text, 'event_id', ${row.eventId}::text),
                   ${nowIso}::timestamptz
            FROM journey_run_steps s
            WHERE s.workspace_id = ${row.workspaceId}::uuid
              AND s.run_id IN (SELECT run_id FROM exited)
              AND s.outcome = 'held_for_review'
              AND (s.detail ->> 'send_id') IS NOT NULL
            RETURNING run_id
          ),
          cleared AS (
            DELETE FROM journey_exit_subscriptions
            WHERE workspace_id = ${row.workspaceId}::uuid
              AND run_id IN (SELECT run_id FROM exited)
            RETURNING run_id
          )
          SELECT
            COALESCE((SELECT array_agg(run_id) FROM exited), ARRAY[]::uuid[]) AS exited_run_ids,
            COALESCE((SELECT array_agg(message_id) FROM logged), ARRAY[]::text[]) AS retracted_message_ids`,
    );
    const out = exitRes.rows[0];
    for (const id of out?.exited_run_ids ?? []) exitedRunIds.push(String(id));
    for (const id of out?.retracted_message_ids ?? []) retractedMessageIds.push(String(id));

    // Wake any `waiting_event` (`hold_until`) journey runs listening for `row.eventName`.
    await tx.db.execute(
      sql`UPDATE journey_runs
          SET status = 'waiting_time',
              next_wake_at = ${nowIso}::timestamptz,
              timeout_at = NULL,
              context_vars = coalesce(context_vars, '{}'::jsonb) || jsonb_build_object('__hold_matched:' || current_node_id, ${row.eventName}::text),
              updated_at = ${nowIso}::timestamptz
          WHERE workspace_id = ${row.workspaceId}::uuid
            AND profile_id = ${profileId}::uuid
            AND status = 'waiting_event'
            AND (context_vars -> '__hold_branches') ? ${row.eventName}::text`,
    );
  }

  // Auto-enroll primaryProfile into any LIVE journeys whose entry node triggers on `row.eventName`.
  // Runs directly inside the caller's already-locked transaction (zero nested BEGIN/COMMIT; atomic with ingest!).
  const enrolledRunIds: string[] = [];
  const liveJourneysRes = await tx.db.execute<{ journey_id: string; version_id: string; graph_json: unknown }>(
    sql`SELECT j.journey_id, jv.version_id, jv.graph_json
        FROM journeys j
        JOIN LATERAL (
          SELECT version_id, graph_json
          FROM journey_versions
          WHERE workspace_id = j.workspace_id
            AND journey_id = j.journey_id
            AND (j.active_version_id IS NULL OR version_id = j.active_version_id)
          ORDER BY version_num DESC
          LIMIT 1
        ) jv ON true
        WHERE j.workspace_id = ${row.workspaceId}::uuid
          AND j.status = 'active'`,
  );
  if (liveJourneysRes.rows.length > 0) {
    const entryCorrKey = corrKeys[0] ?? "";
    for (const jr of liveJourneysRes.rows) {
      const parsedGraph = JourneyGraphSchema.safeParse(jr.graph_json);
      if (!parsedGraph.success) continue;
      const graph = parsedGraph.data;
      const entryNode = graph.nodes.find((n) => n.id === graph.entryNodeId);
      if (!entryNode || entryNode.type !== "entry" || entryNode.triggerKind !== "event" || entryNode.eventName !== row.eventName) {
        continue;
      }
      const corrField = entryNode.correlationField;
      const resolvedCorr =
        corrField && typeof event.properties?.[corrField] === "string" && event.properties[corrField].trim()
          ? event.properties[corrField].trim()
          : entryCorrKey;
      const requiresCorr = graph.exitRules.some((r) => r.matchCorrelationKey);
      if (requiresCorr && !resolvedCorr) continue;

      // Collapse exit rules identically to `PostgresJourneyRunner.enroll()` (uncorrelated "" wins over correlated).
      const collapsedSubs = new Map<string, string>();
      for (const rule of graph.exitRules) {
        const ruleCorr = rule.matchCorrelationKey ? resolvedCorr : "";
        const prev = collapsedSubs.get(rule.eventName);
        if (prev === undefined || ruleCorr === "") collapsedSubs.set(rule.eventName, ruleCorr);
      }
      const subEvents = [...collapsedSubs.keys()];
      const subCorrKeys = [...collapsedSubs.values()];
      const runId = randomUUID();
      const triggerPayloadJson = JSON.stringify({
        ...(event.properties ?? {}),
        trigger_event_id: row.eventId,
        trigger_event_name: row.eventName,
      });

      const insRes = await tx.db.execute<{ run_id: string }>(
        sql`INSERT INTO journey_runs (
              workspace_id, run_id, journey_id, journey_version_id, profile_id,
              correlation_key, entry_seq, trigger_event_id, trigger_payload,
              current_node_id, status, next_wake_at, created_at, updated_at
            ) VALUES (
              ${row.workspaceId}::uuid, ${runId}::uuid, ${graph.journeyId}::uuid, ${graph.versionId}::uuid, ${primaryProfile}::uuid,
              ${resolvedCorr}, 1, ${row.eventId}, ${triggerPayloadJson}::jsonb,
              ${graph.entryNodeId}, 'waiting_time', ${nowIso}::timestamptz, ${nowIso}::timestamptz, ${nowIso}::timestamptz
            )
            ON CONFLICT (workspace_id, journey_id, profile_id, correlation_key, entry_seq) DO NOTHING
            RETURNING run_id`,
      );
      if (insRes.rows[0]?.run_id) {
        if (subEvents.length > 0) {
          await tx.db.execute(
            sql`INSERT INTO journey_exit_subscriptions (workspace_id, run_id, profile_id, event_name, correlation_key, created_at)
                SELECT ${row.workspaceId}::uuid, ${runId}::uuid, ${primaryProfile}::uuid, sub.event_name, sub.correlation_key, ${nowIso}::timestamptz
                FROM unnest(${pgTextArray(subEvents)}, ${pgTextArray(subCorrKeys)}) AS sub(event_name, correlation_key)
                ON CONFLICT DO NOTHING`,
          );
        }
        enrolledRunIds.push(String(insRes.rows[0].run_id));
      }
    }
  }

  return {
    projectedProfileIds: exitProfiles,
    exitedRunIds,
    retractedMessageIds,
    enrolledRunIds,
    mergedFromProfileIds,
  };
}
