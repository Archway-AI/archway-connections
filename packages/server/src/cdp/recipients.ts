import { filterRowByPrivacy, filterTraitsByPrivacy } from "@archwayai/connections-cdp";
import { sql, type SQL } from "drizzle-orm";
import { runWithWorkspaceScope } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { lookupWorkspacesByRef } from "../db/preauth-lookups.ts";
import { COOKIE_CONSENT_SOURCE, isMessagingChannel } from "./consent-channels.ts";
import { readDataGraphRow } from "./data-graph.ts";

const endpointChannels = {
  email: ["email"],
  sms: ["sms"],
  push: ["push_apns", "push_fcm", "push_web", "push"],
  in_app: ["in_app_web", "in_app_mobile", "in_app"],
};
type Channel = keyof typeof endpointChannels;
type LookupRow = {
  profile_id: string;
  erased: boolean;
  found: boolean;
  suppressed: boolean;
  channel_suppressed: boolean;
  attributes: Record<string, unknown> | null;
  traits_cache: Record<string, unknown> | null;
  address: string | null;
  status: string | null;
  graph_version: number | null;
  graph_json: unknown;
};

/** The purpose a message needs no marketing consent for, such as a receipt or a password reset. */
export const TRANSACTIONAL_PURPOSE = "transactional";

export type Recipient =
  | { readonly profile_id: string; readonly status: "erased" }
  | { readonly profile_id: string; readonly status: "not_found" }
  | {
    readonly profile_id: string;
    readonly status: "ok";
    readonly channel: Channel;
    readonly purpose: string;
    /** The channel endpoint a send would use: the most recently seen active one, or null. */
    readonly address: string | null;
    readonly suppressed: boolean;
    readonly consent_status: string;
    readonly has_marketing_consent: boolean;
    /**
     * True when a message for `purpose` may go to `address` now. It needs an active endpoint (a hard bounce retires
     * one), a profile that is not suppressed, and a channel whose latest consent row for any purpose is not
     * `suppressed` (a complaint suppresses it). A transactional message needs nothing more; any other purpose
     * also needs `consent_status` "subscribed". An erased or unknown profile is never sendable.
     */
    readonly sendable: boolean;
    readonly attributes: Record<string, unknown>;
    /** Computed traits from the profile's traits cache, filtered by the Data Graph for personalization. */
    readonly traits: Record<string, unknown>;
  };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function effectiveLedgerRow(messaging: boolean) {
  return sql`(NOT ${messaging}::boolean OR c.source <> ${COOKIE_CONSENT_SOURCE} OR c.status = 'subscribed')`;
}

/** A current suppression for any purpose protects the channel in both sends and subscription reviews. */
export function channelSuppression(
  workspace: SQL, profile: SQL, endpoint: SQL, channel: SQL, messaging: boolean, asOf: string,
) {
  return sql`
    SELECT bool_or(latest.status = 'suppressed') AS channel_suppressed
    FROM (
      SELECT DISTINCT ON (c.purpose) c.status
      FROM cdp_effective_consent c
      WHERE c.workspace_id = ${workspace} AND c.profile_id = ${profile} AND c.channel = ${channel}
        AND c.effective_at <= ${asOf}::timestamptz
        AND (c.endpoint_id IS NULL OR c.endpoint_id = ${endpoint})
        AND ${effectiveLedgerRow(messaging)}
      ORDER BY c.purpose, c.effective_at DESC, (c.endpoint_id IS NOT NULL) DESC, (c.status = 'suppressed') DESC
    ) latest`;
}

/** A single statement gives all recipients the same workspace, privacy and consent snapshot. */
export async function lookupRecipients(
  db: Db, workspace: string, profileIds: string[], channel: Channel, purpose: string, asOf: string,
): Promise<Recipient[]> {
  const forbidden = purpose === "marketing" ? ["denied", "unknown", "analytics"] : ["denied", "unknown"];
  const grants = purpose === "marketing" ? ["marketing"] : ["marketing", "analytics"];
  // On a messaging channel, cookie/tracking withdrawals end only grants that cookie consent wrote, and its non-grant rows are ignored.
  const messaging = isMessagingChannel(channel);
  const followsCookies = sql`(NOT ${messaging}::boolean OR c.source = ${COOKIE_CONSENT_SOURCE})`;
  const ledgerRow = effectiveLedgerRow(messaging);
  let workspaceId: string;
  if (UUID_RE.test(workspace)) {
    workspaceId = workspace.toLowerCase();
  } else {
    const matches = await lookupWorkspacesByRef(db, workspace);
    if (matches.length !== 1) return [];
    workspaceId = matches[0]!.id.toLowerCase();
  }
  const candidateWorkspace = sql`SELECT id FROM workspaces WHERE id = ${workspaceId}::uuid`;
  const runQuery = () => db.execute<LookupRow>(sql`
    WITH candidates AS (
      ${candidateWorkspace}
    ), tenant AS (
      SELECT id FROM candidates WHERE (SELECT count(*) FROM candidates) = 1
    ), recipients_base AS MATERIALIZED (
      SELECT w.id AS ws, r.pid AS profile_id, r.ord, p.profile_id IS NOT NULL AS found,
        p.attributes, p.traits_cache, p.suppressed_at IS NOT NULL AS suppressed,
        ep.endpoint_id AS active_endpoint_id, ep.address_or_token AS address,
        EXISTS (SELECT 1 FROM privacy_erasure_tombstones t WHERE t.workspace_id = w.id
          AND t.person_key_hash IN (encode(sha256(convert_to('erasure:profile:' || r.pid, 'UTF8')), 'hex'),
                                    encode(sha256(convert_to('erasure:uid:' || r.pid, 'UTF8')), 'hex'))) AS erased
      FROM tenant w CROSS JOIN unnest(${sql.param(profileIds)}::uuid[]) WITH ORDINALITY r(pid, ord)
      LEFT JOIN cdp_profiles p ON p.workspace_id = w.id AND p.profile_id = r.pid
      LEFT JOIN LATERAL (
        SELECT endpoint_id, address_or_token FROM cdp_channel_endpoints
        WHERE workspace_id = w.id AND profile_id = r.pid AND status = 'active'
          AND channel = ANY(${sql.param(endpointChannels[channel])}::text[])
        ORDER BY last_seen_at DESC, endpoint_id ASC LIMIT 1
      ) ep ON true
    ), subjects AS MATERIALIZED (
      SELECT DISTINCT r.ws, r.profile_id FROM recipients_base r
      WHERE r.found AND NOT r.erased AND NOT r.suppressed AND ${purpose}::text IN ('marketing','analytics')
        AND EXISTS (
          SELECT 1 FROM cdp_effective_consent c
          WHERE c.workspace_id = r.ws AND c.profile_id = r.profile_id
            AND c.channel = ${channel} AND c.purpose = ${purpose}
            AND c.status = 'subscribed' AND c.effective_at <= ${asOf}::timestamptz
            AND (c.endpoint_id IS NULL OR c.endpoint_id = r.active_endpoint_id)
            AND ${followsCookies}
        )
    ), handles AS MATERIALIZED (
      SELECT s.*, ARRAY['uid:' || s.profile_id] || ARRAY(
        SELECT CASE i.id_type WHEN 'email_hash' THEN 'em:' WHEN 'phone_hash' THEN 'ph:'
          WHEN 'instance_id' THEN 'iid:' ELSE 'uid:' END || i.id_value_norm
        FROM cdp_identities i WHERE i.workspace_id = s.ws AND i.profile_id = s.profile_id
          AND i.id_type IN ('email_hash', 'phone_hash', 'instance_id', 'customer_id', 'external_id')
        UNION ALL
        SELECT 'uid:' || lower(i.id_value_norm) FROM cdp_identities i
        WHERE i.workspace_id = s.ws AND i.profile_id = s.profile_id AND i.id_type IN ('customer_id','external_id')
          AND i.id_value_norm ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      ) AS keys FROM subjects s
    ), transitions AS (
      SELECT h.ws, h.profile_id, wd.withdrawal, ev.*
      FROM handles h
      CROSS JOIN LATERAL (
        SELECT MAX(w.effective_at) AS withdrawal FROM consent_withdrawal_times w
        WHERE w.workspace_id = h.ws AND w.scope = ANY(${sql.param(forbidden)}::text[])
          AND w.effective_at <= ${asOf}::timestamptz
          AND (
            (left(w.person_key, 4) = 'uid:' AND lower(btrim(substr(w.person_key, 5))) = lower(h.profile_id::text))
            OR EXISTS (
              SELECT 1 FROM cdp_identities i
              WHERE i.workspace_id = h.ws AND i.profile_id = h.profile_id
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
        SELECT MAX(ct_ev.occurred_at) FILTER (WHERE ct_ev.can_grant AND ct_ev.consent_scope = ANY(${sql.param(grants)}::text[])) AS grant_at,
               MAX(ct_ev.occurred_at) FILTER (WHERE ct_ev.can_grant AND ct_ev.consent_scope = 'analytics') AS analytics_at,
               MAX(ct_ev.occurred_at) FILTER (WHERE ct_ev.consent_scope = ANY(${sql.param(forbidden)}::text[])) AS downgrade_at
        FROM cdp_consent_transitions ct_ev WHERE ct_ev.workspace_id = h.ws AND ct_ev.occurred_at <= ${asOf}::timestamptz
          AND EXISTS (SELECT 1 FROM events e JOIN tenant t ON e.workspace_id = t.id WHERE e.consent_stated = true)
          AND (
            ct_ev.person_keys && h.keys
            OR EXISTS (
              SELECT 1 FROM unnest(ct_ev.person_keys) AS epk(pk)
              WHERE (left(epk.pk, 4) = 'uid:' AND lower(btrim(substr(epk.pk, 5))) = lower(h.profile_id::text))
                OR EXISTS (
                  SELECT 1 FROM cdp_identities i
                  WHERE i.workspace_id = h.ws AND i.profile_id = h.profile_id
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
    )
    SELECT r.profile_id, r.erased, r.found, r.suppressed, r.attributes, r.traits_cache, r.address,
      ledger.resolved_status AS status, coalesce(sup.channel_suppressed, false) AS channel_suppressed,
      g.version AS graph_version, g.graph_json
    FROM recipients_base r
    LEFT JOIN transitions t USING (ws, profile_id)
    LEFT JOIN LATERAL (
      ${channelSuppression(sql`r.ws`, sql`r.profile_id`, sql`r.active_endpoint_id`, sql`${channel}`, messaging, asOf)}
    ) sup ON r.found AND NOT r.erased
    LEFT JOIN LATERAL (
      SELECT ev_c.resolved_status
      FROM (
        SELECT
          c.effective_at,
          c.endpoint_id,
          CASE
            WHEN c.status = 'subscribed' AND NOT r.suppressed AND ${purpose}::text IN ('marketing','analytics') AND ${followsCookies} AND (
              (t.downgrade_at IS NOT NULL
                AND t.downgrade_at >= greatest(c.effective_at, coalesce(t.grant_at, '-infinity'::timestamptz)))
              OR (
                t.withdrawal IS NOT NULL
                AND t.withdrawal >= greatest(c.effective_at, coalesce(t.grant_at, '-infinity'::timestamptz))
                AND NOT (
                  ${purpose}::text = 'analytics'
                  AND t.analytics_at IS NOT NULL
                  AND t.analytics_at = t.withdrawal
                  AND NOT (t.downgrade_at IS NOT NULL AND t.downgrade_at >= t.withdrawal)
                )
              )
            )
              THEN 'unsubscribed'
            ELSE c.status
          END AS resolved_status
        FROM cdp_effective_consent c
        WHERE c.workspace_id = r.ws AND c.profile_id = r.profile_id
          AND c.channel = ${channel} AND c.purpose = ${purpose}
          AND c.effective_at <= ${asOf}::timestamptz
          AND (c.endpoint_id IS NULL OR c.endpoint_id = r.active_endpoint_id)
          AND ${ledgerRow}
      ) ev_c
      ORDER BY ev_c.effective_at DESC, (ev_c.endpoint_id IS NOT NULL) DESC,
        CASE ev_c.resolved_status
          WHEN 'suppressed' THEN 0
          WHEN 'unsubscribed' THEN 1
          WHEN 'not_subscribed' THEN 2
          WHEN 'pending_double_opt_in' THEN 3
          ELSE 4
        END ASC,
        ev_c.resolved_status ASC
      LIMIT 1
    ) ledger ON true
    LEFT JOIN cdp_data_graphs g ON r.ord = 1 AND g.workspace_id = r.ws
    ORDER BY r.ord
  `);
  const result = await runWithWorkspaceScope(workspaceId, runQuery);
  const first = result.rows[0];
  if (!first) return [];
  const { graph, isDefault } = readDataGraphRow(first.graph_version === null ? undefined : { version: first.graph_version, graph_json: first.graph_json });
  return result.rows.map((row): Recipient => {
    const profile_id = row.profile_id;
    if (row.erased) return { profile_id, status: "erased" };
    if (!row.found) return { profile_id, status: "not_found" };
    const consent_status = row.status ?? "not_subscribed";
    const reachable = row.address !== null && !row.suppressed && !row.channel_suppressed;
    return {
      profile_id, status: "ok", channel, purpose, address: row.address,
      suppressed: row.suppressed, consent_status,
      has_marketing_consent: !row.suppressed && consent_status === "subscribed",
      sendable: reachable && (purpose === TRANSACTIONAL_PURPOSE || consent_status === "subscribed"),
      attributes: filterRowByPrivacy(graph, graph.parentModel, row.attributes ?? {}, "internal_personalization").row,
      traits: isDefault ? row.traits_cache ?? {} : filterTraitsByPrivacy(graph, row.traits_cache ?? {}, "personalization"),
    };
  });
}
