// Consent audit export: signed counts over a time window that show consent and erasure were enforced, with no personal data in it.
// Every figure is a count, a destination id or type, a scope, or a hash of the chain; nothing names or identifies a person.
import { DEFAULT_COMMERCE_SCHEMA_GRAPH, evaluateColumnAccess, evaluateEventPropertyAccess, evaluateTraitAccess } from "@archwayai/connections-cdp";
import type { SchemaColumn, SchemaGraph } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { withWorkspaceScope } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { canonicalJson, sha256Hex, signHash, signatureValid, verifyStoredChainTx } from "./erasure-certificate.ts";
import type { SigningKeys, VerifyResult } from "./erasure-certificate.ts";

export const CONSENT_AUDIT_SCHEMA = "archway.compliance.consent-audit.v1";

/** The privacy levels that must never reach an external sync. */
const GUARDED = new Set(["sync_blocked", "redacted", "blocked"]);
const CRM_SYNCS = new Set(["hubspot_list", "salesforce_campaign", "klaviyo_list"]);

export type ConsentAuditPayload = {
  schema: typeof CONSENT_AUDIT_SCHEMA;
  workspace_id: string;
  window: { from: string; to: string };
  generated_at: string;
  events: { total: number; by_consent_scope: Record<string, number> };
  blocked_consent_deliveries: { total: number; by_destination: { destination_id: string; destination_type: string; count: number }[] };
  consent_withdrawals: { recorded: number; by_scope: Record<string, number> };
  erasures: {
    receipts: number;
    completed: number;
    partial: number;
    tombstones_recorded: number;
    tombstones_total: number;
    /** Events received in the window, after a tombstone, that still carry a tombstoned person key. Enforcement means zero. */
    resurrected_events: number;
    tombstones_enforced: boolean;
    certificates_issued: number;
    certificates_total: number;
    chain_valid: boolean;
    chain_head_hash: string;
  };
  data_graph_firewall: {
    source: "workspace" | "default";
    fields_by_privacy: Record<string, number>;
    guarded_fields: number;
    /** Guarded fields the firewall would still let out to an external sync. Must be zero. */
    guard_violations: number;
    external_syncs_checked: number;
    /** Fields that enabled external syncs reference and the firewall forbids. Must be zero. */
    external_sync_forbidden_references: number;
    invariant_holds: boolean;
  };
  order_attribution: { refusals: number; by_kind: Record<string, number>; by_scope: Record<string, number> };
};

export type ConsentAuditExport = { payload: ConsentAuditPayload; export_hash: string; signature_hmac: string };

const tally = (rows: { k: string; n: number }[]): Record<string, number> => Object.fromEntries(rows.map((r) => [r.k, r.n]).sort(([a], [b]) => String(a).localeCompare(String(b))));
const sum = (rows: { n: number }[]): number => rows.reduce((t, r) => t + r.n, 0);

/** Counts every Data Graph field by its privacy level and checks that the firewall refuses each guarded one for external syncs. */
function firewallSummary(graph: SchemaGraph) {
  const fields_by_privacy: Record<string, number> = {};
  let guarded = 0;
  let violations = 0;
  const visit = (col: SchemaColumn, allowedExternally: () => boolean) => {
    const level = col.privacy ?? "unclassified";
    fields_by_privacy[level] = (fields_by_privacy[level] ?? 0) + 1;
    if (!GUARDED.has(level)) return;
    guarded++;
    if (allowedExternally()) violations++;
  };
  for (const [modelName, model] of Object.entries(graph.models)) {
    for (const [name, col] of Object.entries(model.columns)) visit(col, () => evaluateColumnAccess(graph, modelName, name, "external_sync").allowed);
  }
  for (const [name, col] of Object.entries(graph.traits ?? {})) visit(col, () => evaluateTraitAccess(graph, graph.parentModel, name, "external_sync").allowed);
  for (const [name, col] of Object.entries(graph.eventProperties ?? {})) visit(col, () => evaluateEventPropertyAccess(graph, name, "external_sync").allowed);
  return { fields_by_privacy: Object.fromEntries(Object.entries(fields_by_privacy).sort(([a], [b]) => a.localeCompare(b))), guarded_fields: guarded, guard_violations: violations };
}

async function tableExists(deps: Deps, name: string): Promise<boolean> {
  const { rows } = await deps.db.execute<{ present: boolean }>(sql`SELECT to_regclass(${`public.${name}`}) IS NOT NULL AS present`);
  return rows[0]!.present;
}

async function dataGraphFirewall(deps: Deps, workspaceId: string): Promise<ConsentAuditPayload["data_graph_firewall"]> {
  let graph: SchemaGraph = DEFAULT_COMMERCE_SCHEMA_GRAPH;
  let source: "workspace" | "default" = "default";
  if (await tableExists(deps, "cdp_data_graphs")) {
    const { rows } = await deps.db.execute<{ graph_json: SchemaGraph }>(sql`SELECT graph_json FROM cdp_data_graphs WHERE workspace_id = ${workspaceId}::uuid`);
    if (rows[0]) { graph = rows[0].graph_json; source = "workspace"; }
  }
  const summary = firewallSummary(graph);
  let checked = 0;
  let forbidden = 0;
  if (await tableExists(deps, "cdp_audience_syncs")) {
    const { rows } = await deps.db.execute<{ destination_type: string; config_json: Record<string, unknown> }>(sql`SELECT destination_type, config_json
      FROM cdp_audience_syncs WHERE workspace_id = ${workspaceId}::uuid AND enabled`);
    for (const sync of rows) {
      checked++;
      const cfg = sync.config_json ?? {};
      const fields = [
        ...(CRM_SYNCS.has(sync.destination_type) && typeof cfg.external_id_field === "string" ? [cfg.external_id_field] : []),
        ...(cfg.allow_email === true ? ["email_hash"] : []),
        ...(cfg.allow_phone === true ? ["phone_hash"] : []),
      ];
      forbidden += fields.filter((f) => !evaluateColumnAccess(graph, graph.parentModel, f, "external_sync").allowed).length;
    }
  }
  return {
    source, ...summary, external_syncs_checked: checked, external_sync_forbidden_references: forbidden,
    invariant_holds: summary.guard_violations === 0 && forbidden === 0,
  };
}

/** Builds and signs the export for `[from, to]`. */
export async function buildConsentAuditExport(deps: Deps, workspaceId: string, window: { from: Date; to: Date }): Promise<ConsentAuditExport> {
  return withWorkspaceScope(deps.db, workspaceId, async (tx) => {
    const txDeps: Deps = { ...deps, db: tx as unknown as Db };
    const ws = sql`${workspaceId}::uuid`;
    const from = window.from.toISOString();
    const to = window.to.toISOString();
    const within = (col: string) => sql`${sql.identifier(col)} >= ${from}::timestamptz AND ${sql.identifier(col)} <= ${to}::timestamptz`;
    const q = async <T extends Record<string, unknown>>(query: ReturnType<typeof sql>) => (await txDeps.db.execute<T>(query)).rows;

    const events = await q<{ k: string; n: number }>(sql`SELECT consent_scope AS k, count(*)::int AS n FROM events WHERE workspace_id = ${ws} AND ${within("received_at")} GROUP BY 1`);
    const blocked = await q<{ destination_id: string; destination_type: string; n: number }>(sql`SELECT d.destination_id, dest.type AS destination_type, count(*)::int AS n
      FROM deliveries d JOIN destinations dest ON dest.id = d.destination_id
      WHERE d.workspace_id = ${ws} AND d.status = 'blocked_consent' AND d.created_at >= ${from}::timestamptz AND d.created_at <= ${to}::timestamptz
      GROUP BY 1, 2 ORDER BY 1`);
    const withdrawals = await q<{ k: string; n: number }>(sql`SELECT scope AS k, count(*)::int AS n FROM consent_withdrawals WHERE workspace_id = ${ws} AND ${within("effective_at")} GROUP BY 1`);
    const receipts = await q<{ k: string; n: number }>(sql`SELECT status AS k, count(*)::int AS n FROM erasure_receipts WHERE workspace_id = ${ws} AND ${within("requested_at")} GROUP BY 1`);
    const [tombstones] = await q<{ recorded: number; total: number }>(sql`SELECT count(*) FILTER (WHERE ${within("erased_at")})::int AS recorded, count(*)::int AS total
      FROM privacy_erasure_tombstones WHERE workspace_id = ${ws}`);
    // An event's person keys are hashed the way lifecycle.ts hashes them for tombstones: sha256('erasure:' || key).
    const [resurrected] = await q<{ n: number }>(sql`SELECT count(DISTINCT e.id)::int AS n FROM events e
      CROSS JOIN LATERAL unnest(e.person_keys) AS k(key)
      JOIN privacy_erasure_tombstones t ON t.workspace_id = e.workspace_id AND t.person_key_hash = encode(sha256(convert_to('erasure:' || k.key, 'UTF8')), 'hex')
      WHERE e.workspace_id = ${ws} AND e.received_at >= ${from}::timestamptz AND e.received_at <= ${to}::timestamptz AND e.received_at > t.erased_at`);
    const [certificates] = await q<{ issued: number; total: number }>(sql`SELECT count(*) FILTER (WHERE ${within("created_at")})::int AS issued, count(*)::int AS total
      FROM compliance_erasure_certificates WHERE workspace_id = ${ws}`);
    const chain = await verifyStoredChainTx(txDeps, workspaceId);
    const refusalsByKind = await q<{ k: string; n: number }>(sql`SELECT kind AS k, count(*)::int AS n FROM attribution_refusals WHERE workspace_id = ${ws} AND ${within("created_at")} GROUP BY 1`);
    const refusalsByScope = await q<{ k: string; n: number }>(sql`SELECT scope AS k, count(*)::int AS n FROM attribution_refusals WHERE workspace_id = ${ws} AND ${within("created_at")} GROUP BY 1`);
    const firewall = await dataGraphFirewall(txDeps, workspaceId);

    const receiptsBy = tally(receipts);
    const payload: ConsentAuditPayload = {
      schema: CONSENT_AUDIT_SCHEMA,
      workspace_id: workspaceId.toLowerCase(),
      window: { from, to },
      generated_at: nowOf(deps).toISOString(),
      events: { total: sum(events), by_consent_scope: tally(events) },
      blocked_consent_deliveries: {
        total: sum(blocked),
        by_destination: blocked.map((r) => ({ destination_id: r.destination_id, destination_type: r.destination_type, count: r.n })),
      },
      consent_withdrawals: { recorded: sum(withdrawals), by_scope: tally(withdrawals) },
      erasures: {
        receipts: sum(receipts),
        completed: receiptsBy.completed ?? 0,
        partial: receiptsBy.partial ?? 0,
        tombstones_recorded: tombstones!.recorded,
        tombstones_total: tombstones!.total,
        resurrected_events: resurrected!.n,
        tombstones_enforced: resurrected!.n === 0,
        certificates_issued: certificates!.issued,
        certificates_total: certificates!.total,
        chain_valid: chain.chain_valid,
        chain_head_hash: chain.head_hash,
      },
      data_graph_firewall: firewall,
      order_attribution: { refusals: sum(refusalsByKind), by_kind: tally(refusalsByKind), by_scope: tally(refusalsByScope) },
    };
    const exportHash = sha256Hex(canonicalJson(payload));
    return { payload, export_hash: exportHash, signature_hmac: signHash(deps.secretKey, payload.workspace_id, CONSENT_AUDIT_SCHEMA, exportHash) };
  });
}

/** Verifies an export offline: its schema, the hash of its payload and its signature. */
export function verifyConsentAuditExport(doc: unknown, keys: SigningKeys): VerifyResult {
  if (typeof doc !== "object" || doc === null) return { valid: false, reason: "malformed_export" };
  const { payload, export_hash: hash, signature_hmac: signature } = doc as Partial<ConsentAuditExport>;
  if (!payload || payload.schema !== CONSENT_AUDIT_SCHEMA || typeof payload.workspace_id !== "string") return { valid: false, reason: "unknown_schema" };
  if (typeof hash !== "string" || typeof signature !== "string") return { valid: false, reason: "malformed_export" };
  if (sha256Hex(canonicalJson(payload)) !== hash) return { valid: false, reason: "export_hash_mismatch" };
  if (!signatureValid(keys, payload.workspace_id, CONSENT_AUDIT_SCHEMA, hash, signature)) return { valid: false, reason: "signature_invalid" };
  return { valid: true };
}
