import {
  erasurePersonKeyForIdentity,
  evaluateTraitAccess,
  extractNormalizedIdentities,
  filterRowByPrivacy,
  filterTraitsByPrivacy,
  resolveConsentState,
  SCORE_KEYS,
} from "@archwayai/connections-cdp";
import type { ConsentLedgerEntry, IdentityType, SchemaGraph } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { z } from "zod";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { canonicalUuid, erasureGuardsForKeys, erasureHashOf } from "../lifecycle.ts";
import { loadDataGraph } from "./data-graph.ts";

const SCORE_KEY_LIST = [...SCORE_KEYS];
const SCORE_KEY_SET: ReadonlySet<string> = new Set(SCORE_KEYS);

const noNullByte = (value: string): boolean => !value.includes("\0");

const nonEmptyId = (maxLen: number) => z.string().trim().min(1).max(maxLen).refine(noNullByte);

export const ResolveProfileRequestSchema = z
  .object({
    profile_id: z.string().trim().uuid().optional(),
    customer_id: nonEmptyId(128).optional(),
    email: z.string().trim().email().max(320).refine(noNullByte).optional(),
    phone: z.string().trim().min(7).max(40).refine(noNullByte).optional(),
    external_id: nonEmptyId(128).optional(),
    instance_id: nonEmptyId(128).optional(),
    include_events: z.boolean().default(false),
    events_limit: z.number().int().min(1).max(25).default(10),
  })
  .refine(
    (body) =>
      body.profile_id !== undefined ||
      body.customer_id !== undefined ||
      body.email !== undefined ||
      body.phone !== undefined ||
      body.external_id !== undefined ||
      body.instance_id !== undefined,
    { message: "at least one identifier is required" },
  );

export type ResolveProfileRequest = z.infer<typeof ResolveProfileRequestSchema>;

export type ResolvedMatchedBy = {
  id_type: "profile_id" | IdentityType;
  id_value_norm: string;
};

export type ResolvedIdentity = {
  id_type: IdentityType;
  id_value_norm: string;
  priority: number;
  first_seen_at: string;
  last_seen_at: string;
};

export type ResolvedSegment = {
  audience_id: string;
  name: string | null;
};

export type ResolvedAccount = {
  account_id: string;
  external_id: string;
  linked_at: string;
};

export type ResolvedProfilePayload = {
  profile_id: string;
  matched_by: ResolvedMatchedBy;
  identities: ResolvedIdentity[];
  attributes: Record<string, unknown>;
  scores: Record<string, unknown>;
  segments: ResolvedSegment[];
  consent: Record<string, ConsentLedgerEntry["status"]>;
  account: ResolvedAccount | null;
  recent_events: Record<string, unknown>[];
};

export type ResolveProfileResponse =
  | { status: "erased"; as_of: string; profile_id: string | null }
  | { status: "not_found"; as_of: string }
  | { status: "resolved"; as_of: string; profile: ResolvedProfilePayload };

type TimestampLike = Date | string | null;

type ConsentTransitionsRow = {
  marketing_withdrawal_at: TimestampLike;
  analytics_withdrawal_at: TimestampLike;
  marketing_grant_at: TimestampLike;
  analytics_grant_at: TimestampLike;
  analytics_only_grant_at: TimestampLike;
  marketing_downgrade_at: TimestampLike;
  analytics_downgrade_at: TimestampLike;
};

type RawProfileBundle = {
  profile_id: string;
  matched_id_type: "profile_id" | IdentityType;
  matched_id_value_norm: string;
  attributes: Record<string, unknown> | null;
  traits_cache: Record<string, unknown> | null;
  computed_scores: Record<string, unknown> | null;
  suppressed_at: TimestampLike;
  identities: Array<{
    id_type: IdentityType;
    id_value_norm: string;
    priority: number;
    first_seen_at: string;
    last_seen_at: string;
  }>;
  segments: Array<{ audience_id: string; name: string | null }>;
  consent: Array<{
    channel: ConsentLedgerEntry["channel"];
    purpose: string;
    status: ConsentLedgerEntry["status"];
    effective_at: string;
  }>;
  consent_transitions: ConsentTransitionsRow | null;
  account: { account_id: string; external_id: string; linked_at: string } | null;
  recent_events: Array<{
    event_id: string;
    event_name: string;
    effective_at: string;
    properties: Record<string, unknown> | null;
  }>;
};

type ResolveQueryRow = {
  requested_tombstoned: boolean;
  any_input_tombstoned: boolean;
  profile_tombstoned: boolean;
  matched_profile_id: string | null;
  profile: RawProfileBundle | null;
};

function toMillis(value: TimestampLike | undefined): number {
  if (value === null || value === undefined) return Number.NEGATIVE_INFINITY;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

function toIsoString(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function extractFilteredScores(
  graph: SchemaGraph,
  isDefault: boolean,
  traitsCache: Record<string, unknown>,
  computedScores: Record<string, unknown>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = {};
  for (const key of SCORE_KEYS) {
    if (Object.hasOwn(computedScores, key)) {
      merged[key] = computedScores[key];
    } else if (Object.hasOwn(traitsCache, key)) {
      merged[key] = traitsCache[key];
    }
  }
  if (!isDefault) {
    return filterTraitsByPrivacy(graph, merged, "personalization");
  }
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(merged)) {
    if (!SCORE_KEY_SET.has(key)) continue;
    if (evaluateTraitAccess(graph, graph.parentModel, key, "personalization").allowed) {
      out[key] = value;
    }
  }
  return out;
}

function reconcileResolvedConsent(
  entries: readonly ConsentLedgerEntry[],
  asOfIso: string,
  suppressed: boolean,
  transitions: ConsentTransitionsRow | null,
): Record<string, ConsentLedgerEntry["status"]> {
  const base = resolveConsentState(entries, asOfIso);
  const asOfMs = Date.parse(asOfIso);
  const latestEffectiveMs = new Map<string, number>();
  for (const entry of entries) {
    const ts = Date.parse(entry.effectiveAt);
    if (!Number.isFinite(ts) || (Number.isFinite(asOfMs) && ts > asOfMs)) continue;
    const key = `${entry.channel}:${entry.purpose}`;
    const prev = latestEffectiveMs.get(key);
    if (prev === undefined || ts >= prev) latestEffectiveMs.set(key, ts);
  }

  const marketingWithdrawalMs = toMillis(transitions?.marketing_withdrawal_at);
  const analyticsWithdrawalMs = toMillis(transitions?.analytics_withdrawal_at);
  const marketingGrantMs = toMillis(transitions?.marketing_grant_at);
  const analyticsGrantMs = toMillis(transitions?.analytics_grant_at);
  const analyticsOnlyGrantMs = toMillis(transitions?.analytics_only_grant_at);
  const marketingDowngradeMs = toMillis(transitions?.marketing_downgrade_at);
  const analyticsDowngradeMs = toMillis(transitions?.analytics_downgrade_at);

  const out: Record<string, ConsentLedgerEntry["status"]> = {};
  for (const [key, status] of Object.entries(base)) {
    if (suppressed && (status === "subscribed" || status === "pending_double_opt_in")) {
      out[key] = "suppressed";
      continue;
    }
    if (status !== "subscribed") {
      out[key] = status;
      continue;
    }
    const purpose = key.slice(key.indexOf(":") + 1);
    const entryMs = latestEffectiveMs.get(key) ?? Number.NEGATIVE_INFINITY;
    if (purpose === "marketing") {
      const latestGrant = Math.max(entryMs, marketingGrantMs);
      const downgraded = Number.isFinite(marketingDowngradeMs) && marketingDowngradeMs >= latestGrant;
      const withdrawn = Number.isFinite(marketingWithdrawalMs) && marketingWithdrawalMs >= latestGrant;
      out[key] = downgraded || withdrawn ? "unsubscribed" : status;
    } else if (purpose === "analytics") {
      const latestGrant = Math.max(entryMs, analyticsGrantMs);
      const downgraded = Number.isFinite(analyticsDowngradeMs) && analyticsDowngradeMs >= latestGrant;
      const analyticsRegrant =
        Number.isFinite(analyticsOnlyGrantMs) &&
        analyticsOnlyGrantMs === analyticsWithdrawalMs &&
        !(analyticsDowngradeMs >= analyticsWithdrawalMs);
      const withdrawn = Number.isFinite(analyticsWithdrawalMs) && analyticsWithdrawalMs >= latestGrant && !analyticsRegrant;
      out[key] = downgraded || withdrawn ? "unsubscribed" : status;
    } else {
      out[key] = status;
    }
  }
  return out;
}

function filterResolvedEvents(
  graph: SchemaGraph,
  includeEvents: boolean,
  rows: RawProfileBundle["recent_events"],
): Record<string, unknown>[] {
  if (!includeEvents || !graph.models.events) return [];
  const filtered: Record<string, unknown>[] = [];
  for (const row of rows) {
    const candidate = {
      event_id: String(row.event_id),
      event_name: String(row.event_name),
      effective_at: toIsoString(row.effective_at),
      properties: row.properties ?? {},
    };
    const next = filterRowByPrivacy(graph, "events", candidate, "internal_personalization").row;
    if (Object.keys(next).length > 0) filtered.push(next);
  }
  return filtered;
}

export async function resolveWorkspaceProfile(
  deps: Deps,
  workspaceId: string,
  input: ResolveProfileRequest,
): Promise<ResolveProfileResponse> {
  const asOfIso = nowOf(deps).toISOString();
  const requestedProfileId = input.profile_id ? canonicalUuid(input.profile_id) : null;
  const normalizedKeys = extractNormalizedIdentities({
    customerId: input.customer_id ?? null,
    email: input.email ?? null,
    phone: input.phone ?? null,
    externalId: input.external_id ?? null,
    instanceId: input.instance_id ?? null,
  });

  if (requestedProfileId === null && normalizedKeys.length === 0) {
    return { status: "not_found", as_of: asOfIso };
  }

  const requestedTombstoneHashes = requestedProfileId
    ? [erasureHashOf(`profile:${requestedProfileId}`), erasureHashOf(`uid:${requestedProfileId}`)]
    : [];
  const identityPersonKeys = normalizedKeys.map(erasurePersonKeyForIdentity);
  const identityGuards = erasureGuardsForKeys(workspaceId, identityPersonKeys);
  const allInputTombstoneHashes = [...new Set([...requestedTombstoneHashes, ...identityGuards.tombstoneHashes])];
  const idTypes = normalizedKeys.map((key) => key.idType);
  const idValues = normalizedKeys.map((key) => key.idValueNorm);

  const [queryRes, graphSnapshot] = await Promise.all([
    deps.db.execute<ResolveQueryRow>(sql`
      WITH
      requested_tombstone AS (
        SELECT EXISTS (
          SELECT 1 FROM privacy_erasure_tombstones
          WHERE workspace_id = ${workspaceId}::uuid
            AND person_key_hash = ANY(${sql.param(requestedTombstoneHashes)}::text[])
        ) AS hit
      ),
      any_input_tombstone AS (
        SELECT EXISTS (
          SELECT 1 FROM privacy_erasure_tombstones
          WHERE workspace_id = ${workspaceId}::uuid
            AND person_key_hash = ANY(${sql.param(allInputTombstoneHashes)}::text[])
        ) AS hit
      ),
      direct_match AS (
        SELECT p.profile_id, 'profile_id'::text AS matched_id_type, lower(p.profile_id::text) AS matched_id_value_norm, 0 AS ord
        FROM cdp_profiles p
        WHERE ${requestedProfileId}::uuid IS NOT NULL
          AND p.workspace_id = ${workspaceId}::uuid
          AND p.profile_id = ${requestedProfileId}::uuid
        LIMIT 1
      ),
      identity_match AS (
        SELECT i.profile_id, i.id_type AS matched_id_type, i.id_value_norm AS matched_id_value_norm, q.ord::int AS ord
        FROM unnest(${sql.param(idTypes)}::text[], ${sql.param(idValues)}::text[]) WITH ORDINALITY AS q(id_type, id_value_norm, ord)
        JOIN cdp_identities i
          ON i.workspace_id = ${workspaceId}::uuid
         AND i.id_type = q.id_type
         AND (
           i.id_value_norm = q.id_value_norm
           OR (
             i.id_type IN ('customer_id', 'external_id')
             AND i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
             AND lower(i.id_value_norm) = lower(q.id_value_norm)
           )
         )
        JOIN cdp_profiles p
          ON p.workspace_id = i.workspace_id
         AND p.profile_id = i.profile_id
        ORDER BY q.ord ASC, (i.id_value_norm = q.id_value_norm) DESC, i.profile_id ASC
        LIMIT 1
      ),
      matched AS (
        SELECT profile_id, matched_id_type, matched_id_value_norm
        FROM (
          SELECT * FROM direct_match
          UNION ALL
          SELECT * FROM identity_match
        ) candidates
        ORDER BY ord ASC
        LIMIT 1
      ),
      profile_handles AS (
        SELECT m.profile_id,
          ARRAY['uid:' || lower(m.profile_id::text)] || ARRAY(
            SELECT CASE i.id_type
              WHEN 'email_hash' THEN 'em:' || i.id_value_norm
              WHEN 'phone_hash' THEN 'ph:' || i.id_value_norm
              WHEN 'instance_id' THEN 'iid:' || i.id_value_norm
              ELSE 'uid:' || i.id_value_norm
            END
            FROM cdp_identities i
            WHERE i.workspace_id = ${workspaceId}::uuid AND i.profile_id = m.profile_id
            UNION
            SELECT 'uid:' || lower(i.id_value_norm)
            FROM cdp_identities i
            WHERE i.workspace_id = ${workspaceId}::uuid AND i.profile_id = m.profile_id
              AND i.id_type IN ('customer_id', 'external_id')
              AND i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          ) AS consent_keys,
          ARRAY['uid:' || lower(m.profile_id::text), 'profile:' || lower(m.profile_id::text)] || ARRAY(
            SELECT CASE i.id_type
              WHEN 'email_hash' THEN 'em:' || i.id_value_norm
              WHEN 'phone_hash' THEN 'ph:' || i.id_value_norm
              WHEN 'instance_id' THEN 'iid:' || i.id_value_norm
              ELSE 'uid:' || i.id_value_norm
            END
            FROM cdp_identities i
            WHERE i.workspace_id = ${workspaceId}::uuid AND i.profile_id = m.profile_id
            UNION
            SELECT 'uid:' || lower(i.id_value_norm)
            FROM cdp_identities i
            WHERE i.workspace_id = ${workspaceId}::uuid AND i.profile_id = m.profile_id
              AND i.id_type IN ('customer_id', 'external_id')
              AND i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            UNION
            SELECT 'profile:' || lower(i.id_value_norm)
            FROM cdp_identities i
            WHERE i.workspace_id = ${workspaceId}::uuid AND i.profile_id = m.profile_id
              AND i.id_type IN ('customer_id', 'external_id')
              AND i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          ) AS tombstone_keys
        FROM matched m
      ),
      profile_tombstone AS (
        SELECT EXISTS (
          SELECT 1
          FROM profile_handles ph
          JOIN unnest(ph.tombstone_keys) AS k(person_key) ON true
          JOIN privacy_erasure_tombstones t
            ON t.workspace_id = ${workspaceId}::uuid
           AND t.person_key_hash = encode(sha256(convert_to('erasure:' || k.person_key, 'UTF8')), 'hex')
        ) AS hit
      ),
      memberships_ready AS (
        SELECT NOT EXISTS (
          SELECT 1 FROM cdp_data_graphs WHERE workspace_id = ${workspaceId}::uuid AND NOT audiences_ready
        ) AS ready
      )
      SELECT
        (SELECT hit FROM requested_tombstone) AS requested_tombstoned,
        (SELECT hit FROM any_input_tombstone) AS any_input_tombstoned,
        (SELECT hit FROM profile_tombstone) AS profile_tombstoned,
        (SELECT profile_id::text FROM matched LIMIT 1) AS matched_profile_id,
        CASE
          WHEN (SELECT hit FROM requested_tombstone)
            OR (SELECT hit FROM any_input_tombstone)
            OR (SELECT hit FROM profile_tombstone)
          THEN NULL
          ELSE (
            SELECT row_to_json(pr) FROM (
              SELECT
                p.profile_id,
                m.matched_id_type,
                m.matched_id_value_norm,
                p.attributes,
                p.traits_cache,
                p.suppressed_at,
                coalesce((
                  SELECT jsonb_object_agg(t.trait_key, t.value_json)
                  FROM cdp_profile_computed_traits t
                  WHERE t.workspace_id = p.workspace_id
                    AND t.profile_id = p.profile_id
                    AND t.trait_key = ANY(${sql.param(SCORE_KEY_LIST)}::text[])
                ), '{}'::jsonb) AS computed_scores,
                coalesce((
                  SELECT jsonb_agg(r ORDER BY r.priority ASC, r.first_seen_at ASC, r.id_type ASC, r.id_value_norm ASC) FROM (
                    SELECT id_type, id_value_norm, priority, first_seen_at, last_seen_at
                    FROM cdp_identities
                    WHERE workspace_id = p.workspace_id AND profile_id = p.profile_id
                  ) r
                ), '[]'::jsonb) AS identities,
                CASE WHEN (SELECT ready FROM memberships_ready)
                THEN coalesce((
                  SELECT jsonb_agg(seg ORDER BY seg.audience_id ASC)
                  FROM (
                    SELECT e.key AS audience_id, a.name
                    FROM jsonb_each_text(coalesce(p.audiences_cache, '{}'::jsonb)) AS e(key, val)
                    LEFT JOIN cdp_audiences a
                      ON a.workspace_id = p.workspace_id
                     AND a.audience_id::text = lower(e.key)
                    WHERE e.val = 'true'
                      AND (a.audience_id IS NULL OR a.graph_usable)
                  ) seg
                ), '[]'::jsonb)
                ELSE '[]'::jsonb
                END AS segments,
                coalesce((
                  SELECT jsonb_agg(r ORDER BY r.effective_at ASC, (r.status = 'subscribed') DESC, r.status DESC) FROM (
                    SELECT channel, purpose, status, effective_at
                    FROM cdp_effective_consent
                    WHERE workspace_id = p.workspace_id AND profile_id = p.profile_id
                  ) r
                ), '[]'::jsonb) AS consent,
                (
                  SELECT jsonb_build_object(
                    'marketing_withdrawal_at', wd.marketing_withdrawal_at,
                    'analytics_withdrawal_at', wd.analytics_withdrawal_at,
                    'marketing_grant_at', ev.marketing_grant_at,
                    'analytics_grant_at', ev.analytics_grant_at,
                    'analytics_only_grant_at', ev.analytics_only_grant_at,
                    'marketing_downgrade_at', ev.marketing_downgrade_at,
                    'analytics_downgrade_at', ev.analytics_downgrade_at
                  )
                  FROM profile_handles ph
                  CROSS JOIN LATERAL (
                    SELECT
                      MAX(effective_at) FILTER (WHERE scope IN ('denied', 'unknown', 'analytics')) AS marketing_withdrawal_at,
                      MAX(effective_at) FILTER (WHERE scope IN ('denied', 'unknown')) AS analytics_withdrawal_at
                    FROM consent_withdrawal_times
                    WHERE workspace_id = p.workspace_id
                      AND person_key = ANY(ph.consent_keys)
                      AND effective_at <= ${asOfIso}::timestamptz
                  ) wd
                  CROSS JOIN LATERAL (
                    SELECT
                      MAX(occurred_at) FILTER (WHERE can_grant AND consent_scope = 'marketing') AS marketing_grant_at,
                      MAX(occurred_at) FILTER (WHERE can_grant AND consent_scope IN ('marketing', 'analytics')) AS analytics_grant_at,
                      MAX(occurred_at) FILTER (WHERE can_grant AND consent_scope = 'analytics') AS analytics_only_grant_at,
                      MAX(occurred_at) FILTER (WHERE consent_scope IN ('denied', 'unknown', 'analytics')) AS marketing_downgrade_at,
                      MAX(occurred_at) FILTER (WHERE consent_scope IN ('denied', 'unknown')) AS analytics_downgrade_at
                    FROM cdp_consent_transitions
                    WHERE workspace_id = p.workspace_id
                      AND occurred_at <= ${asOfIso}::timestamptz
                      AND person_keys && ph.consent_keys
                      AND EXISTS (SELECT 1 FROM events e WHERE e.workspace_id = p.workspace_id AND e.consent_stated = true)
                  ) ev
                  WHERE ph.profile_id = p.profile_id
                ) AS consent_transitions,
                (
                  SELECT jsonb_build_object(
                    'account_id', a.account_id,
                    'external_id', a.external_id,
                    'linked_at', am.linked_at
                  )
                  FROM cdp_related.account a
                  JOIN cdp_account_memberships am
                    ON am.workspace_id = a.workspace_id
                   AND am.account_id = a.account_id
                   AND am.profile_id = a.profile_id
                  WHERE a.workspace_id = p.workspace_id
                    AND a.profile_id = p.profile_id
                  ORDER BY am.linked_at DESC, a.account_id ASC
                  LIMIT 1
                ) AS account,
                CASE WHEN ${input.include_events}::boolean
                THEN coalesce((
                  SELECT jsonb_agg(r ORDER BY r.effective_at DESC, r.event_id DESC) FROM (
                    SELECT event_id, event_name, effective_at, properties
                    FROM cdp_events
                    WHERE workspace_id = p.workspace_id AND profile_id = p.profile_id
                    ORDER BY effective_at DESC, event_id DESC
                    LIMIT ${input.events_limit}
                  ) r
                ), '[]'::jsonb)
                ELSE '[]'::jsonb
                END AS recent_events
              FROM matched m
              JOIN cdp_profiles p
                ON p.workspace_id = ${workspaceId}::uuid
               AND p.profile_id = m.profile_id
              LIMIT 1
            ) pr
          )
        END AS profile
    `),
    loadDataGraph(deps.db, workspaceId),
  ]);

  const row = queryRes.rows[0];
  if (row?.requested_tombstoned) {
    return { status: "erased", as_of: asOfIso, profile_id: requestedProfileId };
  }
  if (row?.profile_tombstoned) {
    return {
      status: "erased",
      as_of: asOfIso,
      profile_id: row.matched_profile_id ? canonicalUuid(row.matched_profile_id) : requestedProfileId,
    };
  }
  if (row?.any_input_tombstoned) {
    return { status: "erased", as_of: asOfIso, profile_id: null };
  }

  const prof = row?.profile;
  if (!prof) {
    return { status: "not_found", as_of: asOfIso };
  }

  const { graph, isDefault } = graphSnapshot;
  const profileId = canonicalUuid(String(prof.profile_id));
  const consentEntries: ConsentLedgerEntry[] = prof.consent.map((entry) => ({
    channel: entry.channel,
    purpose: String(entry.purpose),
    status: entry.status,
    effectiveAt: toIsoString(entry.effective_at),
  }));

  return {
    status: "resolved",
    as_of: asOfIso,
    profile: {
      profile_id: profileId,
      matched_by: {
        id_type: prof.matched_id_type,
        id_value_norm: String(prof.matched_id_value_norm),
      },
      identities: prof.identities.map((identity) => ({
        id_type: identity.id_type,
        id_value_norm: String(identity.id_value_norm),
        priority: Number(identity.priority),
        first_seen_at: toIsoString(identity.first_seen_at),
        last_seen_at: toIsoString(identity.last_seen_at),
      })),
      attributes: filterRowByPrivacy(graph, graph.parentModel, prof.attributes ?? {}, "internal_personalization").row,
      scores: extractFilteredScores(graph, isDefault, prof.traits_cache ?? {}, prof.computed_scores ?? {}),
      segments: prof.segments.map((seg) => ({
        audience_id: canonicalUuid(String(seg.audience_id)),
        name: seg.name === null ? null : String(seg.name),
      })),
      consent: reconcileResolvedConsent(consentEntries, asOfIso, prof.suppressed_at !== null, prof.consent_transitions),
      account: prof.account
        ? {
            account_id: canonicalUuid(String(prof.account.account_id)),
            external_id: String(prof.account.external_id),
            linked_at: toIsoString(prof.account.linked_at),
          }
        : null,
      recent_events: filterResolvedEvents(graph, input.include_events, prof.recent_events),
    },
  };
}
