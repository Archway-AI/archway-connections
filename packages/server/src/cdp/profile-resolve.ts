import {
  erasurePersonKeyForIdentity,
  evaluateColumnAccess,
  evaluateEventPropertyAccess,
  evaluateTraitAccess,
  extractNormalizedIdentities,
  filterRowByPrivacy,
  resolveConsentState,
  SCORE_KEYS,
} from "@archwayai/connections-cdp";
import type { ConsentLedgerEntry, IdentityType, SchemaColumn, SchemaGraph } from "@archwayai/connections-cdp";
import { legacyPhoneHashCandidates } from "@archwayai/connections-spec";
import { z } from "zod";
import { withScopedClient } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { canonicalUuid, erasureGuardsForKeys, erasureHashOf } from "../lifecycle.ts";
import { loadDataGraphSnapshot } from "./data-graph.ts";

const SCORE_KEY_LIST = [...SCORE_KEYS];
const SCORE_KEY_SET: ReadonlySet<string> = new Set(SCORE_KEYS);
const MAX_NESTED_JSON_DEPTH = 8;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:?\d{2})?$/i;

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
    include_objects: z.boolean().default(true),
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

/** A custom-object record linked to the profile. */
export type ResolvedObjectRecord = {
  record_id: string;
  attributes: Record<string, unknown>;
  created_at: string;
  updated_at: string;
};

/** Records linked to a profile, keyed by object type slug: the most recently updated first, at most this many per type. */
export const RESOLVED_OBJECT_RECORDS_PER_TYPE = 25;

/** The profile's household (its most recent link when it has several). `members` lists at most this many, oldest link first; `member_count` counts all. */
export const RESOLVED_HOUSEHOLD_MEMBERS = 25;

export type ResolvedHousehold = {
  household_id: string;
  external_id: string;
  member_count: number;
  members: { profile_id: string; linked_at: string }[];
};

/** `household_id` and `household` are present only while the workspace's IDR policy enables the household graph; null when the profile has none. */
export type ResolvedHouseholdFields = { household_id: string | null; household: ResolvedHousehold | null };

export type ResolvedProfilePayload = Partial<ResolvedHouseholdFields> & {
  profile_id: string;
  matched_by: ResolvedMatchedBy;
  identities: ResolvedIdentity[];
  attributes: Record<string, unknown>;
  scores: Record<string, unknown>;
  segments: ResolvedSegment[];
  consent: Record<string, ConsentLedgerEntry["status"]>;
  account: ResolvedAccount | null;
  recent_events: Record<string, unknown>[];
  objects: Record<string, ResolvedObjectRecord[]>;
};

export type ResolveProfileResponse =
  | { status: "erased"; as_of: string; profile_id: string | null }
  | { status: "not_found"; as_of: string }
  | { status: "resolved"; as_of: string; profile: ResolvedProfilePayload };

type RawProfileBundle = {
  profile_id: string;
  matched_id_type: "profile_id" | IdentityType;
  matched_id_value_norm: string;
  attributes: Record<string, unknown> | null;
  traits_cache: Record<string, unknown> | null;
  computed_scores: Record<string, unknown> | null;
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
    resolved_status: ConsentLedgerEntry["status"];
    effective_at: string;
  }>;
  account: { account_id: string; external_id: string; linked_at: string } | null;
  household_graph: boolean;
  household: {
    household_id: string;
    external_id: string;
    member_count: number;
    members: Array<{ profile_id: string; linked_at: string }>;
  } | null;
  recent_events: Array<{
    event_id: string;
    event_name: string;
    effective_at: string;
    properties: unknown;
  }>;
  objects: Record<string, Array<{ record_id: string; attributes: unknown; created_at: string; updated_at: string }>>;
};

type ResolveQueryRow = {
  requested_tombstoned: boolean;
  any_input_tombstoned: boolean;
  tombstoned_candidate_profile_id: string | null;
  profile: RawProfileBundle | null;
};

export const PROFILE_RESOLVE_SQL = `
WITH
requested_tombstone AS (
  SELECT EXISTS (
    SELECT 1 FROM privacy_erasure_tombstones
    WHERE workspace_id = $1::uuid
      AND person_key_hash = ANY($3::text[])
  ) AS hit
),
any_input_tombstone AS (
  SELECT EXISTS (
    SELECT 1 FROM privacy_erasure_tombstones
    WHERE workspace_id = $1::uuid
      AND person_key_hash = ANY($4::text[])
  ) AS hit
),
candidate_matches AS (
  SELECT
    $2::uuid AS profile_id,
    'profile_id'::text AS matched_id_type,
    lower($2::text) AS matched_id_value_norm,
    0 AS ord,
    true AS exact_match,
    (p.profile_id IS NOT NULL) AS has_profile
  FROM (SELECT 1) _
  LEFT JOIN cdp_profiles p
    ON p.workspace_id = $1::uuid
   AND p.profile_id = $2::uuid
  WHERE $2::uuid IS NOT NULL
  UNION ALL
  SELECT
    i.profile_id,
    i.id_type AS matched_id_type,
    i.id_value_norm AS matched_id_value_norm,
    q.ord::int AS ord,
    true AS exact_match,
    (p.profile_id IS NOT NULL) AS has_profile
  FROM unnest($5::text[], $6::text[]) WITH ORDINALITY AS q(id_type, id_value_norm, ord)
  JOIN cdp_identities i
    ON i.workspace_id = $1::uuid
   AND i.id_type = q.id_type
   AND i.id_value_norm = q.id_value_norm
  LEFT JOIN cdp_profiles p
    ON p.workspace_id = i.workspace_id
   AND p.profile_id = i.profile_id
  UNION ALL
  SELECT
    i.profile_id,
    i.id_type AS matched_id_type,
    i.id_value_norm AS matched_id_value_norm,
    q.ord::int AS ord,
    (i.id_value_norm = q.id_value_norm) AS exact_match,
    (p.profile_id IS NOT NULL) AS has_profile
  FROM unnest($5::text[], $6::text[]) WITH ORDINALITY AS q(id_type, id_value_norm, ord)
  JOIN cdp_identities i
    ON i.workspace_id = $1::uuid
   AND i.id_type = q.id_type
   AND (i.id_value_norm COLLATE public.archway_ci) = (q.id_value_norm COLLATE public.archway_ci)
  LEFT JOIN cdp_profiles p
    ON p.workspace_id = i.workspace_id
   AND p.profile_id = i.profile_id
  WHERE q.id_type IN ('customer_id', 'external_id')
    AND i.id_type IN ('customer_id', 'external_id')
    AND q.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
),
candidate_profiles AS (
  SELECT DISTINCT ON (profile_id) profile_id, ord, exact_match
  FROM candidate_matches
  ORDER BY profile_id, ord ASC, exact_match DESC
),
candidate_tombstone_keys AS (
  SELECT cp.profile_id, cp.ord, k.person_key
  FROM candidate_profiles cp
  CROSS JOIN LATERAL (
    SELECT 'uid:' || lower(cp.profile_id::text) AS person_key
    UNION
    SELECT 'profile:' || lower(cp.profile_id::text)
    UNION
    SELECT CASE i.id_type
      WHEN 'email_hash' THEN 'em:' || i.id_value_norm
      WHEN 'phone_hash' THEN 'ph:' || i.id_value_norm
      WHEN 'instance_id' THEN 'iid:' || i.id_value_norm
      ELSE 'uid:' || i.id_value_norm
    END
    FROM cdp_identities i
    WHERE i.workspace_id = $1::uuid AND i.profile_id = cp.profile_id
    UNION
    SELECT 'uid:' || lower(i.id_value_norm)
    FROM cdp_identities i
    WHERE i.workspace_id = $1::uuid AND i.profile_id = cp.profile_id
      AND i.id_type IN ('customer_id', 'external_id')
      AND i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    UNION
    SELECT 'profile:' || lower(i.id_value_norm)
    FROM cdp_identities i
    WHERE i.workspace_id = $1::uuid AND i.profile_id = cp.profile_id
      AND i.id_type IN ('customer_id', 'external_id')
      AND i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ) k
),
tombstoned_candidate AS (
  SELECT ctk.profile_id
  FROM candidate_tombstone_keys ctk
  JOIN privacy_erasure_tombstones t
    ON t.workspace_id = $1::uuid
   AND t.person_key_hash = encode(sha256(convert_to('erasure:' || ctk.person_key, 'UTF8')), 'hex')
  ORDER BY ctk.ord ASC, ctk.profile_id ASC
  LIMIT 1
),
matched AS (
  SELECT profile_id, matched_id_type, matched_id_value_norm
  FROM candidate_matches
  WHERE has_profile
  ORDER BY ord ASC, exact_match DESC, profile_id ASC
  LIMIT 1
),
selected_endpoints AS (
  SELECT
    m.profile_id,
    coalesce(email_matched.endpoint_id, email_active.endpoint_id, email_inactive.endpoint_id) AS email_ep_id,
    coalesce(email_matched.status, email_active.status, email_inactive.status) AS email_ep_status,
    coalesce(sms_matched.endpoint_id, sms_active.endpoint_id, sms_inactive.endpoint_id) AS sms_ep_id,
    coalesce(sms_matched.status, sms_active.status, sms_inactive.status) AS sms_ep_status,
    push_active.endpoint_id AS push_ep_id,
    in_app_active.endpoint_id AS in_app_ep_id
  FROM matched m
  LEFT JOIN LATERAL (
    SELECT endpoint_id, status
    FROM cdp_channel_endpoints
    WHERE $7::text IS NOT NULL
      AND workspace_id = $1::uuid
      AND profile_id = m.profile_id
      AND channel = 'email'
      AND address_hash = $7::text
    LIMIT 1
  ) email_matched ON true
  LEFT JOIN LATERAL (
    SELECT endpoint_id, status
    FROM cdp_channel_endpoints
    WHERE workspace_id = $1::uuid
      AND profile_id = m.profile_id
      AND channel = 'email'
      AND status = 'active'
    ORDER BY last_seen_at DESC, endpoint_id ASC
    LIMIT 1
  ) email_active ON true
  LEFT JOIN LATERAL (
    SELECT endpoint_id, status
    FROM cdp_channel_endpoints
    WHERE workspace_id = $1::uuid
      AND profile_id = m.profile_id
      AND channel = 'email'
      AND status <> 'active'
    ORDER BY (status = 'suppressed') DESC, last_seen_at DESC, endpoint_id ASC
    LIMIT 1
  ) email_inactive ON true
  LEFT JOIN LATERAL (
    SELECT endpoint_id, status
    FROM cdp_channel_endpoints
    WHERE $8::text IS NOT NULL
      AND workspace_id = $1::uuid
      AND profile_id = m.profile_id
      AND channel = 'sms'
      AND address_hash = $8::text
    LIMIT 1
  ) sms_matched ON true
  LEFT JOIN LATERAL (
    SELECT endpoint_id, status
    FROM cdp_channel_endpoints
    WHERE workspace_id = $1::uuid
      AND profile_id = m.profile_id
      AND channel = 'sms'
      AND status = 'active'
    ORDER BY last_seen_at DESC, endpoint_id ASC
    LIMIT 1
  ) sms_active ON true
  LEFT JOIN LATERAL (
    SELECT endpoint_id, status
    FROM cdp_channel_endpoints
    WHERE workspace_id = $1::uuid
      AND profile_id = m.profile_id
      AND channel = 'sms'
      AND status <> 'active'
    ORDER BY (status = 'suppressed') DESC, last_seen_at DESC, endpoint_id ASC
    LIMIT 1
  ) sms_inactive ON true
  LEFT JOIN LATERAL (
    SELECT endpoint_id
    FROM cdp_channel_endpoints
    WHERE workspace_id = $1::uuid
      AND profile_id = m.profile_id
      AND channel IN ('push_apns', 'push_fcm', 'push_web', 'push')
      AND status = 'active'
    ORDER BY last_seen_at DESC, endpoint_id ASC
    LIMIT 1
  ) push_active ON true
  LEFT JOIN LATERAL (
    SELECT endpoint_id
    FROM cdp_channel_endpoints
    WHERE workspace_id = $1::uuid
      AND profile_id = m.profile_id
      AND channel IN ('in_app_web', 'in_app_mobile', 'in_app')
      AND status = 'active'
    ORDER BY last_seen_at DESC, endpoint_id ASC
    LIMIT 1
  ) in_app_active ON true
),
consent_transitions AS (
  SELECT
    m.profile_id,
    wd.marketing_withdrawal_at,
    wd.analytics_withdrawal_at,
    ev.marketing_grant_at,
    ev.analytics_grant_at,
    ev.analytics_only_grant_at,
    ev.marketing_downgrade_at,
    ev.analytics_downgrade_at
  FROM matched m
  CROSS JOIN LATERAL (
    SELECT ARRAY['uid:' || lower(m.profile_id::text)] || ARRAY(
      SELECT CASE i.id_type
        WHEN 'email_hash' THEN 'em:' || i.id_value_norm
        WHEN 'phone_hash' THEN 'ph:' || i.id_value_norm
        WHEN 'instance_id' THEN 'iid:' || i.id_value_norm
        ELSE 'uid:' || i.id_value_norm
      END
      FROM cdp_identities i
      WHERE i.workspace_id = $1::uuid AND i.profile_id = m.profile_id
      UNION
      SELECT 'uid:' || lower(i.id_value_norm)
      FROM cdp_identities i
      WHERE i.workspace_id = $1::uuid AND i.profile_id = m.profile_id
        AND i.id_type IN ('customer_id', 'external_id')
        AND i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    ) AS consent_keys
  ) ph
  CROSS JOIN LATERAL (
    SELECT
      MAX(w.effective_at) FILTER (WHERE w.scope IN ('denied', 'unknown', 'analytics')) AS marketing_withdrawal_at,
      MAX(w.effective_at) FILTER (WHERE w.scope IN ('denied', 'unknown')) AS analytics_withdrawal_at
    FROM consent_withdrawal_times w
    WHERE w.workspace_id = $1::uuid
      AND w.effective_at <= $10::timestamptz
      AND (
        (left(w.person_key, 4) = 'uid:' AND lower(btrim(substr(w.person_key, 5))) = lower(m.profile_id::text))
        OR EXISTS (
          SELECT 1
          FROM cdp_identities i
          WHERE i.workspace_id = $1::uuid
            AND i.profile_id = m.profile_id
            AND CASE i.id_type
              WHEN 'instance_id' THEN left(w.person_key, 4) = 'iid:' AND btrim(substr(w.person_key, 5)) = i.id_value_norm
              WHEN 'email_hash' THEN w.person_key = 'em:' || i.id_value_norm
              WHEN 'phone_hash' THEN w.person_key = 'ph:' || i.id_value_norm
              ELSE left(w.person_key, 4) = 'uid:' AND (
                btrim(substr(w.person_key, 5)) = i.id_value_norm
                OR (
                  i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                  AND lower(btrim(substr(w.person_key, 5))) = lower(i.id_value_norm)
                )
              )
            END
        )
      )
  ) wd
  CROSS JOIN LATERAL (
    SELECT
      MAX(ct_ev.occurred_at) FILTER (WHERE ct_ev.can_grant AND ct_ev.consent_scope = 'marketing') AS marketing_grant_at,
      MAX(ct_ev.occurred_at) FILTER (WHERE ct_ev.can_grant AND ct_ev.consent_scope IN ('marketing', 'analytics')) AS analytics_grant_at,
      MAX(ct_ev.occurred_at) FILTER (WHERE ct_ev.can_grant AND ct_ev.consent_scope = 'analytics') AS analytics_only_grant_at,
      MAX(ct_ev.occurred_at) FILTER (WHERE ct_ev.consent_scope IN ('denied', 'unknown', 'analytics')) AS marketing_downgrade_at,
      MAX(ct_ev.occurred_at) FILTER (WHERE ct_ev.consent_scope IN ('denied', 'unknown')) AS analytics_downgrade_at
    FROM cdp_consent_transitions ct_ev
    WHERE ct_ev.workspace_id = $1::uuid
      AND ct_ev.occurred_at <= $10::timestamptz
      AND EXISTS (SELECT 1 FROM events e WHERE e.workspace_id = $1::uuid AND e.consent_stated = true)
      AND (
        ct_ev.person_keys && ph.consent_keys
        OR EXISTS (
          SELECT 1
          FROM unnest(ct_ev.person_keys) AS epk(pk)
          WHERE (left(epk.pk, 4) = 'uid:' AND lower(btrim(substr(epk.pk, 5))) = lower(m.profile_id::text))
             OR EXISTS (
               SELECT 1
               FROM cdp_identities i
               WHERE i.workspace_id = $1::uuid
                 AND i.profile_id = m.profile_id
                 AND CASE i.id_type
                   WHEN 'instance_id' THEN left(epk.pk, 4) = 'iid:' AND btrim(substr(epk.pk, 5)) = i.id_value_norm
                   WHEN 'email_hash' THEN epk.pk = 'em:' || i.id_value_norm
                   WHEN 'phone_hash' THEN epk.pk = 'ph:' || i.id_value_norm
                   ELSE left(epk.pk, 4) = 'uid:' AND (
                     btrim(substr(epk.pk, 5)) = i.id_value_norm
                     OR (
                       i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                       AND lower(btrim(substr(epk.pk, 5))) = lower(i.id_value_norm)
                     )
                   )
                 END
             )
        )
      )
  ) ev
),
memberships_ready AS (
  SELECT NOT EXISTS (
    SELECT 1 FROM cdp_data_graphs WHERE workspace_id = $1::uuid AND NOT audiences_ready
  ) AS ready
)
SELECT
  (SELECT hit FROM requested_tombstone) AS requested_tombstoned,
  (SELECT hit FROM any_input_tombstone) AS any_input_tombstoned,
  (SELECT profile_id::text FROM tombstoned_candidate LIMIT 1) AS tombstoned_candidate_profile_id,
  CASE
    WHEN (SELECT hit FROM requested_tombstone)
      OR (SELECT hit FROM any_input_tombstone)
      OR EXISTS (SELECT 1 FROM tombstoned_candidate)
    THEN NULL
    ELSE (
      SELECT row_to_json(pr) FROM (
        SELECT
          p.profile_id,
          m.matched_id_type,
          m.matched_id_value_norm,
          p.attributes,
          p.traits_cache,
          coalesce((
            SELECT jsonb_object_agg(t.trait_key, t.value_json)
            FROM cdp_profile_computed_traits t
            WHERE t.workspace_id = p.workspace_id
              AND t.profile_id = p.profile_id
              AND t.trait_key = ANY($9::text[])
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
            SELECT jsonb_agg(r ORDER BY r.channel ASC, r.purpose ASC) FROM (
              SELECT DISTINCT ON (ev_c.channel, ev_c.purpose)
                ev_c.channel,
                ev_c.purpose,
                ev_c.effective_at,
                ev_c.resolved_status
              FROM (
                SELECT
                  c.channel,
                  c.purpose,
                  c.effective_at,
                  c.endpoint_id,
                  CASE
                    WHEN p.suppressed_at IS NOT NULL AND c.status IN ('subscribed', 'pending_double_opt_in')
                      THEN 'suppressed'
                    WHEN c.channel = 'email' AND se.email_ep_status IS NOT NULL AND se.email_ep_status <> 'active'
                      AND c.status IN ('subscribed', 'pending_double_opt_in')
                      THEN CASE WHEN se.email_ep_status = 'suppressed' THEN 'suppressed' ELSE 'unsubscribed' END
                    WHEN c.channel = 'sms' AND se.sms_ep_status IS NOT NULL AND se.sms_ep_status <> 'active'
                      AND c.status IN ('subscribed', 'pending_double_opt_in')
                      THEN CASE WHEN se.sms_ep_status = 'suppressed' THEN 'suppressed' ELSE 'unsubscribed' END
                    WHEN c.channel = 'ads' AND c.endpoint_id = se.email_ep_id
                      AND se.email_ep_status IS NOT NULL AND se.email_ep_status <> 'active'
                      AND c.status IN ('subscribed', 'pending_double_opt_in')
                      THEN CASE WHEN se.email_ep_status = 'suppressed' THEN 'suppressed' ELSE 'unsubscribed' END
                    WHEN c.channel = 'ads' AND c.endpoint_id = se.sms_ep_id
                      AND se.sms_ep_status IS NOT NULL AND se.sms_ep_status <> 'active'
                      AND c.status IN ('subscribed', 'pending_double_opt_in')
                      THEN CASE WHEN se.sms_ep_status = 'suppressed' THEN 'suppressed' ELSE 'unsubscribed' END
                    WHEN c.channel = 'ads' AND c.endpoint_id IS NULL
                      AND c.status IN ('subscribed', 'pending_double_opt_in')
                      AND (
                        (se.email_ep_status IS NOT NULL AND se.email_ep_status <> 'active')
                        OR (se.sms_ep_status IS NOT NULL AND se.sms_ep_status <> 'active')
                      )
                      AND coalesce(se.email_ep_status, '') <> 'active'
                      AND coalesce(se.sms_ep_status, '') <> 'active'
                      THEN CASE
                        WHEN se.email_ep_status = 'suppressed' OR se.sms_ep_status = 'suppressed' THEN 'suppressed'
                        ELSE 'unsubscribed'
                      END
                    WHEN c.status = 'subscribed' AND c.purpose = 'marketing' AND (
                      (ct.marketing_downgrade_at IS NOT NULL
                        AND ct.marketing_downgrade_at >= greatest(c.effective_at, coalesce(ct.marketing_grant_at, '-infinity'::timestamptz)))
                      OR (ct.marketing_withdrawal_at IS NOT NULL
                        AND ct.marketing_withdrawal_at >= greatest(c.effective_at, coalesce(ct.marketing_grant_at, '-infinity'::timestamptz)))
                    )
                      THEN 'unsubscribed'
                    WHEN c.status = 'subscribed' AND c.purpose = 'analytics' AND (
                      (ct.analytics_downgrade_at IS NOT NULL
                        AND ct.analytics_downgrade_at >= greatest(c.effective_at, coalesce(ct.analytics_grant_at, '-infinity'::timestamptz)))
                      OR (
                        ct.analytics_withdrawal_at IS NOT NULL
                        AND ct.analytics_withdrawal_at >= greatest(c.effective_at, coalesce(ct.analytics_grant_at, '-infinity'::timestamptz))
                        AND NOT (
                          ct.analytics_only_grant_at IS NOT NULL
                          AND ct.analytics_only_grant_at = ct.analytics_withdrawal_at
                          AND NOT (ct.analytics_downgrade_at IS NOT NULL AND ct.analytics_downgrade_at >= ct.analytics_withdrawal_at)
                        )
                      )
                    )
                      THEN 'unsubscribed'
                    ELSE c.status
                  END AS resolved_status
                FROM cdp_effective_consent c
                LEFT JOIN selected_endpoints se ON se.profile_id = p.profile_id
                LEFT JOIN consent_transitions ct ON ct.profile_id = p.profile_id
                WHERE c.workspace_id = p.workspace_id
                  AND c.profile_id = p.profile_id
                  AND c.effective_at <= $10::timestamptz
                  AND (
                    c.endpoint_id IS NULL
                    OR (c.channel = 'email' AND c.endpoint_id = se.email_ep_id)
                    OR (c.channel = 'sms' AND c.endpoint_id = se.sms_ep_id)
                    OR (c.channel = 'push' AND c.endpoint_id = se.push_ep_id)
                    OR (c.channel = 'in_app' AND c.endpoint_id = se.in_app_ep_id)
                    OR (c.channel = 'ads' AND c.endpoint_id IN (se.email_ep_id, se.sms_ep_id))
                  )
              ) ev_c
              ORDER BY
                ev_c.channel,
                ev_c.purpose,
                ev_c.effective_at DESC,
                (ev_c.endpoint_id IS NOT NULL) DESC,
                CASE ev_c.resolved_status
                  WHEN 'suppressed' THEN 0
                  WHEN 'unsubscribed' THEN 1
                  WHEN 'not_subscribed' THEN 2
                  WHEN 'pending_double_opt_in' THEN 3
                  ELSE 4
                END ASC,
                ev_c.resolved_status ASC
            ) r
          ), '[]'::jsonb) AS consent,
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
          coalesce((SELECT hp.enable_household_graph FROM cdp_idr_policies hp WHERE hp.workspace_id = p.workspace_id), false) AS household_graph,
          (
            SELECT jsonb_build_object(
              'household_id', h.household_id,
              'external_id', h.external_id,
              'member_count', (
                SELECT count(*)::int FROM cdp_household_memberships hc
                WHERE hc.workspace_id = h.workspace_id AND hc.household_id = h.household_id
              ),
              'members', coalesce((
                SELECT jsonb_agg(jsonb_build_object('profile_id', l.profile_id, 'linked_at', l.linked_at) ORDER BY l.linked_at, l.profile_id)
                FROM (
                  SELECT hl.profile_id, hl.linked_at FROM cdp_household_memberships hl
                  WHERE hl.workspace_id = h.workspace_id AND hl.household_id = h.household_id
                  ORDER BY hl.linked_at, hl.profile_id
                  LIMIT ${RESOLVED_HOUSEHOLD_MEMBERS}
                ) l
              ), '[]'::jsonb)
            )
            FROM cdp_related.household h
            JOIN cdp_household_memberships hm
              ON hm.workspace_id = h.workspace_id
             AND hm.household_id = h.household_id
             AND hm.profile_id = h.profile_id
            WHERE h.workspace_id = p.workspace_id
              AND h.profile_id = p.profile_id
            ORDER BY hm.linked_at DESC, h.household_id ASC
            LIMIT 1
          ) AS household,
          CASE WHEN $11::boolean
          THEN coalesce((
            SELECT jsonb_agg(r ORDER BY r.effective_at DESC, r.event_id DESC) FROM (
              SELECT event_id, event_name, effective_at, properties
              FROM cdp_events
              WHERE workspace_id = p.workspace_id AND profile_id = p.profile_id
              ORDER BY effective_at DESC, event_id DESC
              LIMIT $12
            ) r
          ), '[]'::jsonb)
          ELSE '[]'::jsonb
          END AS recent_events,
          CASE WHEN $13::boolean
          THEN coalesce((
            SELECT jsonb_object_agg(per_type.slug, per_type.records)
            FROM (
              SELECT ot.slug, jsonb_agg(jsonb_build_object(
                'record_id', rec.record_id, 'attributes', rec.attributes, 'created_at', rec.created_at, 'updated_at', rec.updated_at
              ) ORDER BY rec.updated_at DESC, rec.record_id ASC) AS records
              FROM cdp_custom_object_types ot
              CROSS JOIN LATERAL (
                SELECT cor.record_id, cor.attributes, cor.created_at, cor.updated_at
                FROM cdp_custom_object_records cor
                WHERE cor.workspace_id = ot.workspace_id AND cor.object_type_id = ot.object_type_id AND cor.profile_id = p.profile_id
                ORDER BY cor.updated_at DESC, cor.record_id ASC
                LIMIT ${RESOLVED_OBJECT_RECORDS_PER_TYPE}
              ) rec
              WHERE ot.workspace_id = p.workspace_id
              GROUP BY ot.slug
            ) per_type
          ), '{}'::jsonb)
          ELSE '{}'::jsonb
          END AS objects
        FROM matched m
        JOIN cdp_profiles p
          ON p.workspace_id = $1::uuid
         AND p.profile_id = m.profile_id
        LIMIT 1
      ) pr
    )
  END AS profile
`;

function toIsoString(value: Date | string): string {
  return (value instanceof Date ? value : new Date(value)).toISOString();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidIsoTimestamp(value: string): boolean {
  if (!ISO_TIMESTAMP_RE.test(value)) return false;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return false;
  const [datePart] = value.split(/[Tt]/);
  if (!datePart) return false;
  const parts = datePart.split("-").map(Number);
  const year = parts[0];
  const month = parts[1];
  const day = parts[2];
  if (year === undefined || month === undefined || day === undefined || year === 0) return false;
  const parsed = new Date(0);
  parsed.setUTCFullYear(year, month - 1, day);
  return parsed.getUTCFullYear() === year && parsed.getUTCMonth() === month - 1 && parsed.getUTCDate() === day;
}

function matchesScalarValueType(valueType: SchemaColumn["valueType"], value: unknown): boolean {
  if (value === null) return true;
  switch (valueType) {
    case "string":
      return typeof value === "string";
    case "uuid":
      return typeof value === "string" && UUID_RE.test(value);
    case "timestamp":
      if (value instanceof Date) return Number.isFinite(value.getTime());
      return typeof value === "string" && isValidIsoTimestamp(value);
    case "integer":
      return typeof value === "number" && Number.isSafeInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "jsonb":
      return true;
  }
}

function isNestedKeyAllowed(graph: SchemaGraph, key: string): boolean {
  if (key === "__proto__" || key === "constructor" || key === "prototype") return false;
  if (!evaluateEventPropertyAccess(graph, key, "internal_personalization").allowed) return false;
  const parentCol = graph.models[graph.parentModel]?.columns[key];
  if (parentCol && !evaluateColumnAccess(graph, graph.parentModel, key, "internal_personalization").allowed) {
    return false;
  }
  return true;
}

export function parseJsonObjectOrArray(raw: string): Record<string, unknown> | unknown[] | null {
  const trimmed = raw.trim();
  if (
    !((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]")))
  ) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isPlainRecord(parsed) || Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function sanitizeNestedJsonValue(
  graph: SchemaGraph,
  value: unknown,
  depth: number,
): { keep: true; value: unknown } | { keep: false } {
  if (value === null || typeof value === "boolean") {
    return { keep: true, value };
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? { keep: true, value } : { keep: false };
  }
  if (typeof value === "string") {
    const embedded = parseJsonObjectOrArray(value);
    if (!embedded) return { keep: true, value };
    if (depth >= MAX_NESTED_JSON_DEPTH) return { keep: false };
    const cleaned = sanitizeNestedJsonValue(graph, embedded, depth + 1);
    return cleaned.keep ? { keep: true, value: JSON.stringify(cleaned.value) } : { keep: false };
  }
  if (depth >= MAX_NESTED_JSON_DEPTH) return { keep: false };
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      const cleaned = sanitizeNestedJsonValue(graph, item, depth + 1);
      if (cleaned.keep) out.push(cleaned.value);
    }
    return { keep: true, value: out };
  }
  if (isPlainRecord(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, entryVal] of Object.entries(value)) {
      if (!isNestedKeyAllowed(graph, key)) continue;
      const declaredProp =
        graph.eventProperties && Object.hasOwn(graph.eventProperties, key) ? graph.eventProperties[key] : undefined;
      if (declaredProp && declaredProp.valueType !== "jsonb" && !matchesScalarValueType(declaredProp.valueType, entryVal)) {
        continue;
      }
      const cleaned = sanitizeNestedJsonValue(graph, entryVal, depth + 1);
      if (cleaned.keep) Object.defineProperty(out, key, { value: cleaned.value, enumerable: true });
    }
    return { keep: true, value: out };
  }
  return { keep: false };
}

function filterResolvedAttributes(
  graph: SchemaGraph,
  rawAttributes: Record<string, unknown>,
): Record<string, unknown> {
  const { row } = filterRowByPrivacy(graph, graph.parentModel, rawAttributes, "internal_personalization");
  const columns = graph.models[graph.parentModel]?.columns ?? {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    const col = Object.hasOwn(columns, key) ? columns[key] : undefined;
    if (!col) continue;
    if (col.valueType !== "jsonb") {
      if (!matchesScalarValueType(col.valueType, value)) continue;
      Object.defineProperty(out, key, { value, enumerable: true });
      continue;
    }
    const cleaned = sanitizeNestedJsonValue(graph, value, 0);
    if (cleaned.keep) Object.defineProperty(out, key, { value: cleaned.value, enumerable: true });
  }
  return out;
}

function isValidSendTimeDistribution(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === 24 &&
    value.every((item) => typeof item === "number" && Number.isFinite(item))
  );
}

function isAllowedDefaultScoreValue(key: string, value: unknown): boolean {
  if (key === "send_time_distribution") {
    return isValidSendTimeDistribution(value);
  }
  if (value === null) return true;
  if (key === "rfm_segment" || key === "engagement_status") {
    return typeof value === "string";
  }
  return typeof value === "number" && Number.isFinite(value);
}

function declaredTraitColumn(graph: SchemaGraph, key: string): SchemaColumn | undefined {
  if (graph.traits && Object.hasOwn(graph.traits, key)) return graph.traits[key];
  const parentColumns = graph.models[graph.parentModel]?.columns;
  if (parentColumns && Object.hasOwn(parentColumns, key)) return parentColumns[key];
  return undefined;
}

function extractFilteredScores(
  graph: SchemaGraph,
  isDefault: boolean,
  traitsCache: Record<string, unknown>,
  computedScores: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of SCORE_KEYS) {
    if (!SCORE_KEY_SET.has(key)) continue;
    if (!evaluateTraitAccess(graph, graph.parentModel, key, "internal_personalization").allowed) continue;
    const candidate = Object.hasOwn(computedScores, key)
      ? computedScores[key]
      : Object.hasOwn(traitsCache, key)
        ? traitsCache[key]
        : undefined;
    if (candidate === undefined) continue;
    if (isDefault) {
      if (isAllowedDefaultScoreValue(key, candidate)) {
        out[key] = candidate;
      }
      continue;
    }
    const declared = declaredTraitColumn(graph, key);
    if (!declared) continue;
    if (key === "send_time_distribution") {
      if (declared.valueType === "jsonb" && isValidSendTimeDistribution(candidate)) {
        out[key] = candidate;
      }
      continue;
    }
    if (declared.valueType === "jsonb") {
      const cleaned = sanitizeNestedJsonValue(graph, candidate, 0);
      if (cleaned.keep) out[key] = cleaned.value;
    } else if (matchesScalarValueType(declared.valueType, candidate)) {
      out[key] = candidate;
    }
  }
  return out;
}

function normalizeEventProperties(raw: unknown): Record<string, unknown> | null {
  if (raw === null || raw === undefined) return {};
  if (isPlainRecord(raw)) return raw;
  if (typeof raw === "string") {
    const parsed = parseJsonObjectOrArray(raw);
    return isPlainRecord(parsed) ? parsed : null;
  }
  return null;
}

function filterResolvedEvents(
  graph: SchemaGraph,
  includeEvents: boolean,
  rows: RawProfileBundle["recent_events"],
): Record<string, unknown>[] {
  if (!includeEvents || !graph.models.events) return [];
  const filtered: Record<string, unknown>[] = [];
  for (const row of rows) {
    const normalizedProps = normalizeEventProperties(row.properties);
    const candidate: Record<string, unknown> = {
      event_id: String(row.event_id),
      event_name: String(row.event_name),
      effective_at: toIsoString(row.effective_at),
      ...(normalizedProps !== null ? { properties: normalizedProps } : {}),
    };
    const next = filterRowByPrivacy(graph, "events", candidate, "internal_personalization").row;
    if (Object.keys(next).length === 0) continue;
    if (Object.hasOwn(next, "properties")) {
      const propsObj = normalizeEventProperties(next.properties);
      if (propsObj === null) {
        delete next.properties;
      } else {
        const cleanedProps = sanitizeNestedJsonValue(graph, propsObj, 0);
        next.properties = cleanedProps.keep && isPlainRecord(cleanedProps.value) ? cleanedProps.value : {};
      }
    }
    filtered.push(next);
  }
  return filtered;
}

/** Object attributes are merchant JSON, so they pass the same per-key firewall as nested event properties. */
export function filterObjectAttributes(graph: SchemaGraph, attributes: unknown) {
  const cleaned = isPlainRecord(attributes) ? sanitizeNestedJsonValue(graph, attributes, 0) : undefined;
  return cleaned?.keep && isPlainRecord(cleaned.value) ? cleaned.value : {};
}

function filterResolvedObjects(graph: SchemaGraph, raw: RawProfileBundle["objects"]): Record<string, ResolvedObjectRecord[]> {
  const out: Record<string, ResolvedObjectRecord[]> = {};
  for (const [slug, records] of Object.entries(raw)) {
    const value = records.map((record) => {
      return {
        record_id: String(record.record_id),
        attributes: filterObjectAttributes(graph, record.attributes),
        created_at: toIsoString(record.created_at),
        updated_at: toIsoString(record.updated_at),
      };
    });
    Object.defineProperty(out, slug, { value, enumerable: true });
  }
  return out;
}

function resolvedHouseholdFields(raw: RawProfileBundle["household"]): ResolvedHouseholdFields {
  if (!raw) return { household_id: null, household: null };
  const householdId = canonicalUuid(String(raw.household_id));
  return {
    household_id: householdId,
    household: {
      household_id: householdId,
      external_id: String(raw.external_id),
      member_count: Number(raw.member_count),
      members: raw.members.map((m) => ({ profile_id: canonicalUuid(String(m.profile_id)), linked_at: toIsoString(m.linked_at) })),
    },
  };
}

export async function resolveWorkspaceProfile(
  deps: Deps,
  workspaceId: string,
  input: ResolveProfileRequest,
): Promise<ResolveProfileResponse> {
  const asOfIso = nowOf(deps).toISOString();
  const requestedProfileId = input.profile_id ? canonicalUuid(input.profile_id) : null;
  // A phone is also looked up under its legacy bare 10-digit hash, right behind the canonical one so the canonical identity wins when both exist.
  const legacyPhoneHashes = legacyPhoneHashCandidates(input.phone).slice(1);
  const normalizedKeys = extractNormalizedIdentities({
    customerId: input.customer_id ?? null,
    email: input.email ?? null,
    phone: input.phone ?? null,
    externalId: input.external_id ?? null,
    instanceId: input.instance_id ?? null,
  }).flatMap((key) => key.idType === "phone_hash"
    ? [key, ...legacyPhoneHashes.map((idValueNorm) => ({ ...key, idValueNorm }))]
    : [key]);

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
  const inputEmailHash = normalizedKeys.find((key) => key.idType === "email_hash")?.idValueNorm ?? null;
  const inputPhoneHash = normalizedKeys.find((key) => key.idType === "phone_hash")?.idValueNorm ?? null;

  const includeObjects = input.include_objects ?? true;
  const { row, graphSnapshot } = await withScopedClient(
    deps.db,
    { kind: "workspace", workspaceId },
    async (client) => {
      const snapshot = await loadDataGraphSnapshot(client, workspaceId);
      const queryRes = await client.query<ResolveQueryRow>(PROFILE_RESOLVE_SQL, [
        workspaceId,
        requestedProfileId,
        requestedTombstoneHashes,
        allInputTombstoneHashes,
        idTypes,
        idValues,
        inputEmailHash,
        inputPhoneHash,
        SCORE_KEY_LIST,
        asOfIso,
        input.include_events,
        input.events_limit,
        includeObjects,
      ]);
      return { row: queryRes.rows[0], graphSnapshot: snapshot };
    },
    {
      beginSql: "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
      setupSql: ["SET LOCAL statement_timeout = '10000'", "SET LOCAL lock_timeout = '3000'"],
    },
  );

  if (row?.requested_tombstoned) {
    return { status: "erased", as_of: asOfIso, profile_id: requestedProfileId };
  }
  if (row?.tombstoned_candidate_profile_id) {
    return {
      status: "erased",
      as_of: asOfIso,
      profile_id: canonicalUuid(row.tombstoned_candidate_profile_id),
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
    status: entry.resolved_status,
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
      attributes: filterResolvedAttributes(graph, prof.attributes ?? {}),
      scores: extractFilteredScores(graph, isDefault, prof.traits_cache ?? {}, prof.computed_scores ?? {}),
      segments: prof.segments.map((seg) => ({
        audience_id: canonicalUuid(String(seg.audience_id)),
        name: seg.name === null ? null : String(seg.name),
      })),
      consent: resolveConsentState(consentEntries, asOfIso),
      account: prof.account
        ? {
            account_id: canonicalUuid(String(prof.account.account_id)),
            external_id: String(prof.account.external_id),
            linked_at: toIsoString(prof.account.linked_at),
          }
        : null,
      ...(prof.household_graph ? resolvedHouseholdFields(prof.household) : {}),
      recent_events: filterResolvedEvents(graph, input.include_events, prof.recent_events),
      objects: includeObjects ? filterResolvedObjects(graph, prof.objects ?? {}) : {},
    },
  };
}
