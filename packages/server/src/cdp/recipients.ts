import { filterRowByPrivacy } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { readDataGraphRow } from "./data-graph.ts";

const endpointChannels = {
  email: ["email"],
  sms: ["sms"],
  push: ["push_apns", "push_fcm", "push_web", "push"],
  in_app: ["in_app_web", "in_app_mobile", "in_app"],
};
type Channel = keyof typeof endpointChannels;
type Timestamp = Date | string | null;
type LookupRow = {
  profile_id: string;
  erased: boolean;
  found: boolean;
  suppressed: boolean;
  attributes: Record<string, unknown> | null;
  address: string | null;
  status: string | null;
  effective_at: Timestamp;
  withdrawal: Timestamp;
  grant_at: Timestamp;
  analytics_at: Timestamp;
  downgrade_at: Timestamp;
  graph_version: number | null;
  graph_json: unknown;
};

function millis(value: Timestamp): number {
  if (value === null) return -Infinity;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : -Infinity;
}

function consentStatus(row: LookupRow, purpose: string) {
  const withdrawal = millis(row.withdrawal);
  const latestGrant = Math.max(millis(row.effective_at), millis(row.grant_at));
  const downgrade = millis(row.downgrade_at);
  if (Number.isFinite(downgrade) && downgrade >= latestGrant) return "unsubscribed";
  // A later explicit analytics re-grant advances the withdrawal timestamp while retaining its stricter scope.
  const analyticsRegrant = purpose === "analytics" && millis(row.analytics_at) === withdrawal && downgrade < withdrawal;
  if (Number.isFinite(withdrawal) && withdrawal >= latestGrant && !analyticsRegrant) return "unsubscribed";
  return row.status ?? "not_subscribed";
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A single statement gives all recipients the same workspace, privacy and consent snapshot. */
export async function lookupRecipients(
  db: Db, workspace: string, profileIds: string[], channel: Channel, purpose: string, asOf: string,
) {
  const forbidden = purpose === "marketing" ? ["denied", "unknown", "analytics"] : ["denied", "unknown"];
  const grants = purpose === "marketing" ? ["marketing"] : ["marketing", "analytics"];
  const isUuid = UUID_RE.test(workspace);
  const candidateWorkspace = isUuid
    ? sql`SELECT id FROM workspaces WHERE id = ${workspace.toLowerCase()}::uuid`
    : sql`SELECT id FROM workspaces WHERE slug = ${workspace}`;
  const result = await db.execute<LookupRow>(sql`
    WITH candidates AS (
      ${candidateWorkspace}
    ), tenant AS (
      SELECT id FROM candidates WHERE (SELECT count(*) FROM candidates) = 1
    ), recipients AS MATERIALIZED (
      SELECT w.id AS ws, r.pid AS profile_id, r.ord, p.profile_id IS NOT NULL AS found,
        p.attributes, p.suppressed_at IS NOT NULL AS suppressed, ep.address_or_token AS address,
        ledger.status, ledger.effective_at,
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
      LEFT JOIN LATERAL (
        SELECT status, effective_at FROM cdp_effective_consent
        WHERE workspace_id = w.id AND profile_id = r.pid AND channel = ${channel} AND purpose = ${purpose}
          AND effective_at <= ${asOf}::timestamptz AND (endpoint_id IS NULL OR endpoint_id = ep.endpoint_id)
        ORDER BY effective_at DESC, (endpoint_id IS NOT NULL) DESC,
          CASE status
            WHEN 'suppressed' THEN 0
            WHEN 'unsubscribed' THEN 1
            WHEN 'not_subscribed' THEN 2
            WHEN 'pending_double_opt_in' THEN 3
            ELSE 4
          END ASC,
          status ASC
        LIMIT 1
      ) ledger ON true
    ), subjects AS MATERIALIZED (
      SELECT DISTINCT ws, profile_id FROM recipients
      WHERE found AND NOT erased AND NOT suppressed AND status = 'subscribed' AND ${purpose}::text IN ('marketing','analytics')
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
        SELECT MAX(effective_at) AS withdrawal FROM consent_withdrawal_times
        WHERE workspace_id = h.ws AND person_key = ANY(h.keys) AND scope = ANY(${sql.param(forbidden)}::text[])
          AND effective_at <= ${asOf}::timestamptz
      ) wd
      CROSS JOIN LATERAL (
        SELECT MAX(occurred_at) FILTER (WHERE can_grant AND consent_scope = ANY(${sql.param(grants)}::text[])) AS grant_at,
               MAX(occurred_at) FILTER (WHERE can_grant AND consent_scope = 'analytics') AS analytics_at,
               MAX(occurred_at) FILTER (WHERE consent_scope = ANY(${sql.param(forbidden)}::text[])) AS downgrade_at
        FROM cdp_consent_transitions WHERE workspace_id = h.ws AND occurred_at <= ${asOf}::timestamptz
          AND person_keys && h.keys
          AND EXISTS (SELECT 1 FROM events e JOIN tenant t ON e.workspace_id = t.id WHERE e.consent_stated = true)
      ) ev
    )
    SELECT r.*, t.withdrawal, t.grant_at, t.analytics_at, t.downgrade_at, g.version AS graph_version, g.graph_json
    FROM recipients r LEFT JOIN transitions t USING (ws, profile_id)
    LEFT JOIN cdp_data_graphs g ON r.ord = 1 AND g.workspace_id = r.ws
    ORDER BY r.ord
  `);
  const first = result.rows[0];
  if (!first) return [];
  const { graph } = readDataGraphRow(first.graph_version === null ? undefined : { version: first.graph_version, graph_json: first.graph_json });
  return result.rows.map((row) => {
    const profile_id = row.profile_id;
    if (row.erased) return { profile_id, status: "erased" } as const;
    if (!row.found) return { profile_id, status: "not_found" } as const;
    const consent_status = consentStatus(row, purpose);
    return {
      profile_id, status: "ok" as const, channel, purpose, address: row.address,
      suppressed: row.suppressed, consent_status,
      has_marketing_consent: !row.suppressed && consent_status === "subscribed",
      attributes: filterRowByPrivacy(graph, graph.parentModel, row.attributes ?? {}, "internal_personalization").row,
    };
  });
}
