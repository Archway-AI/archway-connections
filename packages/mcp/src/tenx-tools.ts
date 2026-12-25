// Connections 10x tools: reconciliation, Data Manager diagnostics, holdout lift, predictive triggers, erasure certificates, consent audit,
// link attribution, governance, in-warehouse Reverse ETL, warehouse audiences, profile decisions, transform dry runs and growth packs.
// Reads run directly. The two erasure writes return a Decision Card and run only with confirm=true, the reviewed approval_digest and
// CONNECTIONS_MCP_ALLOW_MUTATIONS=1. Request schemas mirror the server route schemas so a bad input fails here, not on the server.
import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { applyConsentGate, ConsentScope, effectiveScope, parseEvent } from "@archwayai/connections-spec";
import { previewTransform, validateConnectionsConfigV1 } from "@archwayai/connections-sdk";
import { z } from "zod";
import { isCdpTraitKey } from "./admin-client.ts";
import type { ConnectionsAdminClient } from "./admin-client.ts";
import { buildDecisionCard, gateMutation } from "./decision.ts";
import type { DecisionCard } from "./decision.ts";
import type { ToolAnnotations, ToolContext, ToolDefinition } from "./tools.ts";

const READ_LOCAL: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const READ_API: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const WRITE_API: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };

export const GROWTH_PACK_NAMES = ["dtc-commerce", "subscriptions-retention", "b2b-plg"] as const;
type GrowthPackName = (typeof GROWTH_PACK_NAMES)[number];

/** Action types the server's Action Ledger bridge governs (`GOVERNED_ACTION_TYPES`). */
export const GOVERNED_ACTION_TYPES = [
  "connections.config.apply",
  "connections.tracking_plan.put",
  "connections.profile.split",
  "connections.segment.handoff",
  "connections.audience_sync.activate",
  "connections.journey.go_live",
] as const;

/** Fan-out statuses the server treats as settled. Every other status is retried by `fanout/retry`. */
const SETTLED_FANOUT_STATUSES: ReadonlySet<string> = new Set(["completed", "accepted"]);

function requireClient(ctx: ToolContext): ConnectionsAdminClient {
  if (!ctx.client) throw new Error("Live Connections Admin API not configured. Set CONNECTIONS_URL and CONNECTIONS_ADMIN_KEY.");
  return ctx.client;
}

const WorkspaceRef = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, "Invalid workspace reference").describe("Workspace slug or UUID");
const ServerUuid = z.string().regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i, "Must be a UUID");
const Currency = z.string().regex(/^[A-Z]{3}$/, "Three-letter uppercase ISO 4217 code").describe("ISO 4217 currency, e.g. USD");
const Instant = z.iso.datetime().describe("ISO 8601 UTC instant");
const SyncKey = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const Identifier = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/);
const Namespace = z.array(z.string().min(1).max(63)).min(1).max(2).describe("Warehouse schema path for state tables, e.g. [\"archway_state\"]");
const Confirmation = {
  confirm: z.boolean().optional().default(false),
  approval_digest: z.string().regex(/^[a-f0-9]{64}$/).optional().describe("decision_card.payload.digest from the reviewed proposal"),
};
const ErasureSubjectInput = z.strictObject({
  email: z.string().min(3).max(320).optional(),
  phone: z.string().min(7).max(40).optional(),
  user_id: z.string().min(1).max(128).optional(),
}).describe("The person the erasure removed. Sent to the server for hashing; never shown in a Decision Card.");

/** Copies only the defined keys, so an omitted optional input never reaches the server as `undefined` or `null`. */
function defined<T extends Record<string, unknown>>(value: T): Partial<T> {
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/**
 * The digest-bound two-key gate: a proposal unless confirmed, refused unless mutations are on, refused unless approval_digest matches
 * the HMAC of the exact inputs the human reviewed. Returns null only when execution is cleared.
 */
function gateWithDigest(input: { confirm?: boolean; approval_digest?: string }, ctx: ToolContext, card: DecisionCard<{ digest: string }>) {
  card.how_to_approve = "Review this proposal and re-invoke with the same inputs, confirm=true, and approval_digest set to decision_card.payload.digest. Mutations must also be enabled.";
  const blocked = gateMutation(input.confirm, ctx.allowMutations, card);
  if (blocked) return blocked;
  if (input.approval_digest !== card.payload.digest) return { status: "approval_mismatch", message: "Approval digest does not match the proposed mutation." };
  return null;
}

// ---- Fan-out view: target names and statuses only ----

const FanoutRow = z.object({ target_kind: z.string(), target_ref: z.string(), status: z.string() });
const CertificateReply = z.object({ fanout: z.array(FanoutRow) });

function fanoutSummary(reply: unknown) {
  const parsed = CertificateReply.safeParse(reply);
  if (!parsed.success) return { fanout_known: false as const };
  const counts: Record<string, number> = {};
  for (const row of parsed.data.fanout) counts[row.status] = (counts[row.status] ?? 0) + 1;
  const pending = parsed.data.fanout.filter((row) => !SETTLED_FANOUT_STATUSES.has(row.status));
  return {
    fanout_known: true as const,
    fanout_status_counts: counts,
    pending_targets: pending.map((row) => ({ target_kind: row.target_kind, target_ref: row.target_ref, status: row.status })),
  };
}

// ---- Growth packs: read from the agent pack directory, never from a path the caller cannot see ----

/** `agent-pack/` beside the package in this repository. Resolves the same from `src/` and `dist/`. */
const DEFAULT_AGENT_PACK_DIR = fileURLToPath(new URL("../../../agent-pack/", import.meta.url));

const PackDir = z.string().trim().min(1).max(1024).optional()
  .describe("Agent pack directory holding growth-packs/. Defaults to the agent-pack beside this package in the Connections repository.");

type PackLoad =
  | { ok: true; name: GrowthPackName; file: string; document: unknown }
  | { ok: false; name: GrowthPackName; file: string; code: "growth_pack_not_found" | "growth_pack_symlink" | "growth_pack_invalid_json" };

function loadGrowthPack(dir: string | undefined, name: GrowthPackName): PackLoad {
  const file = `growth-packs/${name}.json`;
  const full = join(dir ?? DEFAULT_AGENT_PACK_DIR, "growth-packs", `${name}.json`);
  try {
    const stat = lstatSync(full);
    if (stat.isSymbolicLink()) return { ok: false, name, file, code: "growth_pack_symlink" };
    if (!stat.isFile()) return { ok: false, name, file, code: "growth_pack_not_found" };
  } catch {
    return { ok: false, name, file, code: "growth_pack_not_found" };
  }
  try {
    return { ok: true, name, file, document: JSON.parse(readFileSync(full, "utf8")) as unknown };
  } catch {
    return { ok: false, name, file, code: "growth_pack_invalid_json" };
  }
}

const NamedRecord = z.object({ name: z.string() }).loose();
const PackResources = z.object({
  sources: z.array(NamedRecord.extend({ kind: z.string() })).default([]),
  destinations: z.array(NamedRecord.extend({
    type: z.string(), enabled: z.boolean().optional(), testMode: z.boolean().optional(), consentCategory: z.string().nullish(),
    credentialRef: z.object({ $secretRef: z.string() }).nullish(),
  })).default([]),
  trackingPlans: z.array(NamedRecord.extend({
    status: z.string().optional(), enforcementMode: z.string().optional(),
    rules: z.object({ events: z.record(z.string(), z.unknown()).optional() }).loose().optional(),
  })).default([]),
  retlSyncs: z.array(NamedRecord.extend({ connectionRef: z.object({ $secretRef: z.string() }).nullish() })).default([]),
  cdp: z.object({
    audiences: z.array(NamedRecord.extend({ holdoutPct: z.number().optional() })).default([]),
    journeys: z.array(NamedRecord.extend({
      graph: z.object({ nodes: z.array(z.object({ type: z.string(), templateVersionId: z.string().optional() }).loose()).default([]) }).loose(),
    })).default([]),
  }).loose().optional(),
}).loose();

/** Names, counts, flags and `$secretRef` slot names from a validated canonical config. Never a value from a destination config. */
function summarizeGrowthPack(canonical: unknown) {
  const r = PackResources.parse((canonical as { resources?: unknown }).resources ?? {});
  const secretSlots = [
    ...r.destinations.flatMap((d) => d.credentialRef ? [{ resource: `destinations.${d.name}`, type: d.type, secret_ref: d.credentialRef.$secretRef }] : []),
    ...r.retlSyncs.flatMap((s) => s.connectionRef ? [{ resource: `retlSyncs.${s.name}`, type: "retl", secret_ref: s.connectionRef.$secretRef }] : []),
  ];
  const journeys = r.cdp?.journeys ?? [];
  return {
    sources: r.sources.map((s) => ({ name: s.name, kind: s.kind })),
    destinations: r.destinations.map((d) => ({
      name: d.name, type: d.type, enabled: d.enabled ?? false, test_mode: d.testMode ?? false, consent_category: d.consentCategory ?? null,
    })),
    tracking_plans: r.trackingPlans.map((p) => ({
      name: p.name, status: p.status ?? null, enforcement_mode: p.enforcementMode ?? null, events: Object.keys(p.rules?.events ?? {}).sort(),
    })),
    audiences: (r.cdp?.audiences ?? []).map((a) => ({ name: a.name, holdout_pct: a.holdoutPct ?? 0 })),
    journeys: journeys.map((j) => ({
      name: j.name,
      nodes: j.graph.nodes.length,
      template_slots: [...new Set(j.graph.nodes.flatMap((n) => n.templateVersionId ? [n.templateVersionId] : []))].sort(),
    })),
    required_secret_slots: secretSlots.sort((a, b) => a.resource < b.resource ? -1 : a.resource > b.resource ? 1 : 0),
    live_destinations: r.destinations.filter((d) => d.enabled === true && d.testMode !== true).map((d) => d.name),
  };
}

const GROWTH_PACK_HOW_TO =
  "Copy the pack and replace placeholder ids in an overlay. Provision every slot in payload.required_secret_slots. Run connections_config_diff with the pack, review plan_hash and risk, then run connections_config_apply with dry_run=false, confirm=true and plan_hash after a human approves. Every destination ships disabled; journeys apply as drafts.";

// ---- Transform dry run ----

const TransformDryRunInput = z.strictObject({
  transform: z.record(z.string(), z.unknown()).describe("archway.transform/1 spec: { version, name?, ops: [...] }. WASM steps need modules and are refused offline."),
  event: z.record(z.string(), z.unknown()).describe("Sample event. event_id and occurred_at are filled in when absent."),
  consent_scope: ConsentScope.optional().describe("Consent scope to test under. Overrides the event's consent. Defaults to the event's consent, else unknown."),
});

function propertyKeys(properties: Record<string, unknown>): string[] {
  return Object.keys(properties).sort();
}

// ---- Profile decision (Wave 2A contract) ----

const DECISION_IDENTIFIERS = ["profile_id", "customer_id", "email", "phone", "external_id", "instance_id"] as const;
const ProfileDecisionInput = z.strictObject({
  workspace: WorkspaceRef,
  profile_id: ServerUuid.optional(),
  customer_id: z.string().trim().min(1).max(128).optional(),
  email: z.string().trim().email().max(320).optional(),
  phone: z.string().trim().min(7).max(40).optional(),
  external_id: z.string().trim().min(1).max(128).optional(),
  instance_id: z.string().trim().min(1).max(128).optional(),
  fields: z.array(z.enum(["traits", "audiences", "scores", "holdouts", "consent"])).min(1).max(5).optional()
    .describe("Sections to return. The server default applies when omitted."),
  trait_keys: z.array(z.string().refine(isCdpTraitKey, "Invalid trait key")).max(50).optional(),
  bypass_cache: z.boolean().optional(),
}).refine((input) => DECISION_IDENTIFIERS.some((key) => input[key] !== undefined), "Supply at least one identifier: profile_id, customer_id, email, phone, external_id or instance_id");

// ---- Inputs mirroring server route schemas ----

const TriggerInput = z.strictObject({
  workspace: WorkspaceRef,
  triggers: z.strictObject({
    churn_risk: z.strictObject({
      enabled: z.boolean().optional(),
      maxPAlive: z.number().min(0).max(1).optional(),
      minMonetaryQuintile: z.int().min(1).max(5).optional(),
      engagementStatuses: z.array(z.enum(["active", "cooling", "sunset_candidate"])).min(1).optional(),
    }).optional(),
    reorder_window: z.strictObject({
      enabled: z.boolean().optional(),
      windowDays: z.number().positive().max(365).optional(),
      minPAlive: z.number().min(0).max(1).optional(),
    }).optional(),
  }).optional(),
  channel: z.enum(["email", "sms", "push", "in_app"]).optional(),
  limit: z.int().min(1).max(5000).optional(),
  cursor: ServerUuid.optional().describe("next_cursor from the previous page"),
  asOf: Instant.optional(),
});

const GovernanceProposeInput = z.strictObject({
  workspace: WorkspaceRef,
  action_type: z.enum(GOVERNED_ACTION_TYPES),
  risk_tier: z.enum(["medium", "high"]),
  summary: z.string().trim().min(1).max(280).describe("What the mutation does. No personal data or secrets: the server refuses them."),
  impact_preview: z.record(z.string().min(1).max(64), z.unknown()).optional().default({})
    .describe("Counts, names and flags the approver needs. No personal data or secrets."),
  actor_kind: z.literal("agent").optional().default("agent"),
  actor_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/, "Opaque id, never an email").optional().default("connections-mcp"),
  idempotency_key: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/).optional()
    .describe("Defaults to a digest of the proposal, so the same proposal retried is one ledger action"),
});

const InWarehousePlanInput = z.strictObject({
  workspace: WorkspaceRef,
  sync_id: SyncKey,
  dialect: z.enum(["postgres", "clickhouse", "bigquery", "snowflake", "databricks", "redshift"]),
  state_namespace: Namespace,
  model_sql: z.string().min(1).max(16_384).describe("Read-only model SELECT"),
  primary_key_column: Identifier,
  hash_columns: z.array(Identifier).max(256).optional(),
  consent_column: Identifier.optional(),
  default_consent_scope: ConsentScope.optional(),
  sync_mode: z.enum(["upsert", "insert_only", "diff"]).optional(),
  page_size: z.int().min(1).max(50_000).optional(),
});

const WarehouseMaterializeInput = z.strictObject({
  workspace: WorkspaceRef,
  connection_ref: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/).describe("Sealed warehouse connection reference, not a credential"),
  driver: z.enum(["bigquery", "snowflake", "databricks", "redshift"]),
  audience_id: SyncKey,
  ir: z.record(z.string(), z.unknown()).describe("AudienceIR JSON (audience-ir/1)"),
  holdout: z.strictObject({ bps: z.int().min(0).max(10_000), salt: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/) }),
  page_size: z.int().min(1).max(50_000).optional(),
  max_pages: z.int().min(1).max(100).optional(),
  cursor: z.string().max(512).optional(),
  state_namespace: Namespace.optional().describe("When given, the reply also carries the stateful materialization SQL plan for review"),
});

/** Creates the Connections 10x tools. `createConnectionsTools()` registers them. */
export function createTenxTools(): Map<string, ToolDefinition<unknown>> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const list: ToolDefinition<any>[] = [
    // ---- Paid signal and attribution ----
    {
      name: "connections_reconciliation_report",
      description: "Read the reconciliation scorecard: per destination, what Connections received versus what each ad platform accepted, with money in minor units, over the last `days` (1-90, default 30). Free of personal data.",
      inputSchema: z.strictObject({ workspace: WorkspaceRef, days: z.int().min(1).max(90).optional(), currency: Currency.optional() }),
      annotations: READ_API,
      async execute(input: { workspace: string; days?: number; currency?: string }, ctx: ToolContext) {
        return requireClient(ctx).getReconciliationReport(input.workspace, defined({ days: input.days, currency: input.currency }));
      },
    },
    {
      name: "connections_google_ads_diagnostics",
      description: "Look up the processing status of one Google Ads Data Manager ingestion request by request_id for a google_ads_data_manager destination. Read-only; returns a summary without personal data.",
      inputSchema: z.strictObject({
        workspace: WorkspaceRef,
        destination_id: ServerUuid.describe("google_ads_data_manager destination UUID"),
        request_id: z.string().regex(/^[A-Za-z0-9._:-]{1,128}$/).describe("Data Manager request id from the delivery log"),
      }),
      annotations: READ_API,
      async execute(input: { workspace: string; destination_id: string; request_id: string }, ctx: ToolContext) {
        return requireClient(ctx).getDataManagerDiagnostics(input.workspace, input.destination_id, { request_id: input.request_id });
      },
    },
    {
      name: "connections_links_attribution_report",
      description: "Read the link attribution report: clicks, attributed orders and verified net revenue per link over the last `days` (1-365, default 30). Currency defaults to that of most attributed orders.",
      inputSchema: z.strictObject({ workspace: WorkspaceRef, days: z.int().min(1).max(365).optional(), currency: Currency.optional() }),
      annotations: READ_API,
      async execute(input: { workspace: string; days?: number; currency?: string }, ctx: ToolContext) {
        return requireClient(ctx).getLinkAttributionReport(input.workspace, defined({ days: input.days, currency: input.currency }));
      },
    },
    {
      name: "connections_creator_credit_report",
      description: "Read the creator credit report: orders and verified net revenue per creator and discount code over the last `days` (1-365, default 30). A creator gets the order when the shopper typed their code, with or without a link click. One order can be in this report and in the link attribution report, so never add the two. Currency defaults to that of most credited orders.",
      inputSchema: z.strictObject({ workspace: WorkspaceRef, days: z.int().min(1).max(365).optional(), currency: Currency.optional() }),
      annotations: READ_API,
      async execute(input: { workspace: string; days?: number; currency?: string }, ctx: ToolContext) {
        return requireClient(ctx).getCreatorCreditReport(input.workspace, defined({ days: input.days, currency: input.currency }));
      },
    },
    {
      name: "connections_dry_run_transform",
      description: "Offline. Validate an archway.transform/1 pipeline and run it once on a sample event under a consent scope, including the post-transform consent re-gate. Returns pass, drop, error or invalid with changed property paths, the keys the re-gate removed and a step trace. Never returns a property value.",
      inputSchema: TransformDryRunInput,
      annotations: READ_LOCAL,
      async execute(input: z.output<typeof TransformDryRunInput>, ctx: ToolContext) {
        const now = ctx.now();
        const candidate = {
          event_id: "evt_transform_dry_run",
          occurred_at: now.toISOString(),
          ...input.event,
          ...(input.consent_scope ? { consent: { scope: input.consent_scope } } : {}),
        };
        const parsed = parseEvent(candidate, { now, consent: { scope: "unknown" } });
        if (!parsed.ok) return { ok: false, verdict: "invalid", error: "invalid_sample_event", issues: parsed.issues };
        const scope = effectiveScope(parsed.event.consent);
        const before = propertyKeys(applyConsentGate(parsed.event, scope).properties);
        const preview = await previewTransform(input.transform, parsed.event);
        if (!preview.ok) return { ok: false, verdict: "invalid", error: "invalid_transform", issues: preview.issues, effective_consent_scope: scope };
        const { result } = preview;
        if (result.kind === "error") {
          return { ok: false, verdict: "error", error: result.code, message: result.message, ...(result.step !== undefined ? { step: result.step } : {}), effective_consent_scope: scope };
        }
        const regate = result.trace.find((line) => line.op === "consent_gate");
        return {
          ok: true,
          verdict: result.kind === "keep" ? "pass" : "drop",
          effective_consent_scope: scope,
          ...(result.kind === "drop" ? { drop_reason: result.reason } : {}),
          event_name: { before: parsed.event.event_name, after: result.kind === "keep" ? result.event.event_name : null },
          property_keys: { before, after: result.kind === "keep" ? propertyKeys(result.event.properties) : [] },
          ...(preview.changes ? { changes: { added: preview.changes.added, removed: preview.changes.removed, changed: preview.changes.changed } } : {}),
          consent_regate_removed: regate?.removed ?? [],
          trace: result.trace,
        };
      },
    },

    // ---- Holdouts, lift and predictive triggers ----
    {
      name: "cdp_journey_lift",
      description: "Read the holdout incrementality report for a journey's random_split arms: verified net revenue per profile, conversion lift and confidence over `windowDays` after enrollment. A journey with several random_split nodes needs splitNodeId; without it the server answers 409 ambiguous_split_node.",
      inputSchema: z.strictObject({
        workspace: WorkspaceRef,
        journey_id: ServerUuid,
        currency: Currency,
        splitNodeId: z.string().min(1).max(128).optional().describe("random_split node id of the experiment to read"),
        windowDays: z.int().min(1).max(365).optional(),
        minProfilesPerArm: z.int().min(2).max(1_000_000).optional(),
        asOf: Instant.optional(),
      }),
      annotations: READ_API,
      async execute(input: { workspace: string; journey_id: string; currency: string; splitNodeId?: string; windowDays?: number; minProfilesPerArm?: number; asOf?: string }, ctx: ToolContext) {
        const { workspace, journey_id, ...query } = input;
        return requireClient(ctx).getCdpJourneyLift(workspace, journey_id, { ...defined(query), currency: query.currency });
      },
    },
    {
      name: "cdp_evaluate_predictive_triggers",
      description: "Dry-run the churn_risk and reorder_window predictive triggers over computed scores. Always sends dry_run=true: it never sends or enrolls. Returns consented candidate profile ids with reasons, exclusion counts and next_cursor.",
      inputSchema: TriggerInput,
      annotations: READ_API,
      async execute(input: z.output<typeof TriggerInput>, ctx: ToolContext) {
        const { workspace, ...body } = input;
        return requireClient(ctx).evaluateCdpPredictiveTriggers(workspace, defined(body));
      },
    },
    {
      name: "cdp_preview_warehouse_materialize",
      description: "Preview an AudienceIR audience compiled to warehouse SQL with a deterministic holdout split: member counts per arm by page, and with state_namespace the stateful materialization SQL plan. Runs read queries only and writes nothing.",
      inputSchema: WarehouseMaterializeInput,
      annotations: READ_API,
      async execute(input: z.output<typeof WarehouseMaterializeInput>, ctx: ToolContext) {
        const { workspace, ...body } = input;
        return requireClient(ctx).previewWarehouseMaterialize(workspace, defined(body));
      },
    },
    {
      name: "cdp_profile_decision",
      description: "Low-latency decision lookup for one profile by any identifier: traits, audiences, scores, holdout arms and consent. Read-only. Errors never echo the identifier.",
      inputSchema: ProfileDecisionInput,
      annotations: READ_API,
      async execute(input: z.output<typeof ProfileDecisionInput>, ctx: ToolContext) {
        const { workspace, ...body } = input;
        return requireClient(ctx).getCdpProfileDecision(workspace, defined(body));
      },
    },

    // ---- Compliance proof ----
    {
      name: "connections_list_erasure_certificates",
      description: "List signed erasure certificates, newest first. Page with before_seq. Certificates hold hashes, never identifiers.",
      inputSchema: z.strictObject({ workspace: WorkspaceRef, limit: z.int().min(1).max(500).optional(), before_seq: z.int().min(1).optional() }),
      annotations: READ_API,
      async execute(input: { workspace: string; limit?: number; before_seq?: number }, ctx: ToolContext) {
        return requireClient(ctx).listErasureCertificates(input.workspace, defined({ limit: input.limit, before_seq: input.before_seq }));
      },
    },
    {
      name: "connections_get_erasure_certificate",
      description: "Read one erasure certificate and the status of each downstream fan-out target.",
      inputSchema: z.strictObject({ workspace: WorkspaceRef, certificate_id: ServerUuid }),
      annotations: READ_API,
      async execute(input: { workspace: string; certificate_id: string }, ctx: ToolContext) {
        return requireClient(ctx).getErasureCertificate(input.workspace, input.certificate_id);
      },
    },
    {
      name: "connections_verify_erasure_chain",
      description: "Verify the hash chain and signatures of the workspace's stored erasure certificates, or of a supplied copy (for example one held by a regulator). Returns chain_valid and the first failure.",
      inputSchema: z.strictObject({
        workspace: WorkspaceRef,
        certificates: z.array(z.unknown()).max(10_000).optional().describe("Certificates to verify instead of the stored chain"),
      }),
      annotations: READ_API,
      async execute(input: { workspace: string; certificates?: unknown[] }, ctx: ToolContext) {
        return requireClient(ctx).verifyErasureChain(input.workspace, defined({ certificates: input.certificates }));
      },
    },
    {
      name: "connections_export_consent_audit",
      description: "Export the consent audit for the last `days` (1-400, default 30): consent decisions and changes by purpose and source, for a DSAR or regulator response.",
      inputSchema: z.strictObject({ workspace: WorkspaceRef, days: z.int().min(1).max(400).optional() }),
      annotations: READ_API,
      async execute(input: { workspace: string; days?: number }, ctx: ToolContext) {
        return requireClient(ctx).exportConsentAudit(input.workspace, defined({ days: input.days }));
      },
    },
    {
      name: "connections_issue_erasure_certificate",
      description: "Propose or issue a signed certificate for a completed erasure receipt, optionally fanning the erasure out to downstream vendors. Returns a Decision Card unless confirm=true, the reviewed approval_digest and CONNECTIONS_MCP_ALLOW_MUTATIONS=1.",
      inputSchema: z.strictObject({
        workspace: WorkspaceRef,
        receipt_id: ServerUuid.describe("Erasure receipt UUID"),
        fanout: z.boolean().optional().describe("Also propagate the erasure to the configured downstream targets"),
        subject: ErasureSubjectInput.optional(),
        ...Confirmation,
      }),
      annotations: WRITE_API,
      async execute(input: { workspace: string; receipt_id: string; fanout?: boolean; subject?: z.output<typeof ErasureSubjectInput>; confirm: boolean; approval_digest?: string }, ctx: ToolContext) {
        const { confirm: _confirm, approval_digest: _digest, ...approved } = input;
        const client = requireClient(ctx);
        const card = buildDecisionCard({
          action: "connections_issue_erasure_certificate",
          title: input.fanout ? "Issue erasure certificate and fan out" : "Issue erasure certificate",
          summary: `Sign a certificate for erasure receipt ${input.receipt_id}${input.fanout ? " and propagate the erasure to downstream vendors" : ""}.`,
          risk: input.fanout ? "high" : "medium",
          workspace: input.workspace,
          impact: { receipt_id: input.receipt_id, fanout: input.fanout === true, subject_keys: Object.keys(defined(input.subject ?? {})).sort() },
          payload: { digest: client.approvalDigest("connections_issue_erasure_certificate", approved) },
        });
        const blocked = gateWithDigest(input, ctx, card);
        if (blocked) return blocked;
        const result = await client.issueErasureCertificate(input.workspace, input.receipt_id, defined({ fanout: input.fanout, subject: input.subject }));
        return { status: "executed", decision_id: card.id, result };
      },
    },
    {
      name: "connections_retry_erasure_fanout",
      description: "Propose or retry the downstream fan-out of an erasure certificate for targets that have not settled. The proposal lists pending targets. Execution needs confirm=true, the reviewed approval_digest and CONNECTIONS_MCP_ALLOW_MUTATIONS=1.",
      inputSchema: z.strictObject({
        workspace: WorkspaceRef,
        certificate_id: ServerUuid,
        subject: ErasureSubjectInput.optional(),
        ...Confirmation,
      }),
      annotations: WRITE_API,
      async execute(input: { workspace: string; certificate_id: string; subject?: z.output<typeof ErasureSubjectInput>; confirm: boolean; approval_digest?: string }, ctx: ToolContext) {
        const { confirm: _confirm, approval_digest: _digest, ...approved } = input;
        const client = requireClient(ctx);
        const preview = input.confirm ? undefined : fanoutSummary(await client.getErasureCertificate(input.workspace, input.certificate_id));
        const card = buildDecisionCard({
          action: "connections_retry_erasure_fanout",
          title: "Retry erasure fan-out",
          summary: `Retry unsettled downstream erasure targets of certificate ${input.certificate_id}.`,
          risk: "high",
          workspace: input.workspace,
          impact: { certificate_id: input.certificate_id, subject_keys: Object.keys(defined(input.subject ?? {})).sort() },
          ...(preview ? { preview } : {}),
          payload: { digest: client.approvalDigest("connections_retry_erasure_fanout", approved) },
        });
        const blocked = gateWithDigest(input, ctx, card);
        if (blocked) return blocked;
        const result = await client.retryErasureFanout(input.workspace, input.certificate_id, defined({ subject: input.subject }));
        return { status: "executed", decision_id: card.id, result };
      },
    },

    // ---- Governance ----
    {
      name: "connections_governance_attention",
      description: "Read the governance attention inbox: Action Ledger mode, ledger reachability, pending approval count and the governed action types.",
      inputSchema: z.strictObject({ workspace: WorkspaceRef }),
      annotations: READ_API,
      async execute(input: { workspace: string }, ctx: ToolContext) {
        return requireClient(ctx).getGovernanceAttention(input.workspace);
      },
    },
    {
      name: "connections_governance_propose",
      description: "Propose a governed mutation at the Action Ledger without running it, and get its Decision Card and warrant requirement. Changes nothing in Connections. In enforced mode the mutation later needs the warrant a human grants.",
      inputSchema: GovernanceProposeInput,
      // Read-only for Connections: the ledger records a pending approval, and the idempotency key makes a retry the same action.
      annotations: READ_API,
      async execute(input: z.output<typeof GovernanceProposeInput>, ctx: ToolContext) {
        const { workspace, ...proposal } = input;
        const idempotency_key = proposal.idempotency_key ?? `mcp_${createHash("sha256")
          .update(JSON.stringify([workspace, proposal.action_type, proposal.risk_tier, proposal.summary, proposal.impact_preview]))
          .digest("hex").slice(0, 32)}`;
        const reply = await requireClient(ctx).proposeGovernedAction(workspace, { ...proposal, idempotency_key });
        const r = (reply && typeof reply === "object" ? reply : {}) as Record<string, unknown>;
        const card = buildDecisionCard({
          action: proposal.action_type,
          title: `Governed proposal: ${proposal.action_type}`,
          summary: proposal.summary,
          risk: proposal.risk_tier,
          workspace,
          impact: proposal.impact_preview,
          payload: {
            idempotency_key,
            action_id: r.action_id ?? null,
            decision_card_url: r.decision_card_url ?? null,
            requires_warrant: r.requires_warrant === true,
          },
        });
        card.how_to_approve = r.requires_warrant === true
          ? "A human approves this action at decision_card_url. Run the governed mutation with the granted warrant; the server refuses it without one."
          : "The Action Ledger does not require a warrant in this mode. Run the mutation through its own Decision Card gate.";
        return { status: r.proposed === true ? "proposed" : "not_proposed", proposal: reply, decision_card: card };
      },
    },

    // ---- In-warehouse Reverse ETL ----
    {
      name: "connections_plan_in_warehouse_retl",
      description: "Plan an in-warehouse Reverse ETL diff without running it: the state table, delta and commit SQL for the dialect, and the first page query. Read-only.",
      inputSchema: InWarehousePlanInput,
      annotations: READ_API,
      async execute(input: z.output<typeof InWarehousePlanInput>, ctx: ToolContext) {
        const { workspace, ...body } = input;
        return requireClient(ctx).planInWarehouseRetl(workspace, defined(body));
      },
    },
    {
      name: "connections_preview_retl_object_actions",
      description: "Preview CRM object actions (create, update, associate) for up to 200 sample rows against the workspace Data Graph privacy rules, without sending anything. Privacy violations come back by path.",
      inputSchema: z.strictObject({
        workspace: WorkspaceRef,
        spec: z.record(z.string(), z.unknown()).describe("Object action spec"),
        rows: z.array(z.record(z.string().max(128), z.unknown())).max(200),
      }),
      annotations: READ_API,
      async execute(input: { workspace: string; spec: Record<string, unknown>; rows: Record<string, unknown>[] }, ctx: ToolContext) {
        return requireClient(ctx).previewRetlObjectActions(input.workspace, { spec: input.spec, rows: input.rows });
      },
    },

    // ---- Growth packs ----
    {
      name: "connections_list_growth_packs",
      description: "Offline. List the canonical growth packs (dtc-commerce, subscriptions-retention, b2b-plg) in the agent pack with their validity, content_sha256 and resource counts.",
      inputSchema: z.strictObject({ dir: PackDir }),
      annotations: READ_LOCAL,
      async execute(input: { dir?: string }) {
        return {
          growth_packs: GROWTH_PACK_NAMES.map((name) => {
            const loaded = loadGrowthPack(input.dir, name);
            if (!loaded.ok) return { name, file: loaded.file, available: false, error: loaded.code };
            const checked = validateConnectionsConfigV1(loaded.document);
            if (!checked.valid || !checked.canonical) return { name, file: loaded.file, available: true, valid: false, issues: checked.issues.length };
            const s = summarizeGrowthPack(checked.canonical);
            return {
              name, file: loaded.file, available: true, valid: true, content_sha256: checked.content_sha256,
              counts: {
                sources: s.sources.length, destinations: s.destinations.length, tracking_plans: s.tracking_plans.length,
                audiences: s.audiences.length, journeys: s.journeys.length, secret_slots: s.required_secret_slots.length,
              },
            };
          }),
        };
      },
    },
    {
      name: "connections_preview_growth_pack",
      description: "Offline. Load and validate one growth pack, summarize its sources, destinations, tracking plans, audiences, journeys and required secret slots, and return a Decision Card for a human to approve the apply.",
      inputSchema: z.strictObject({ name: z.enum(GROWTH_PACK_NAMES), dir: PackDir, workspace: WorkspaceRef.optional() }),
      annotations: READ_LOCAL,
      async execute(input: { name: GrowthPackName; dir?: string; workspace?: string }) {
        const loaded = loadGrowthPack(input.dir, input.name);
        if (!loaded.ok) return { ok: false, status: "invalid", name: input.name, error: loaded.code, message: `${loaded.file} could not be read. Pass dir pointing at an agent pack that holds growth-packs/.` };
        const checked = validateConnectionsConfigV1(loaded.document);
        if (!checked.valid || !checked.canonical) return { ok: false, status: "invalid", name: input.name, issues: checked.issues, warnings: checked.warnings };
        const summary = summarizeGrowthPack(checked.canonical);
        const card = buildDecisionCard({
          action: "connections_config_apply",
          title: `Apply the ${input.name} growth pack`,
          summary: `Create ${summary.sources.length} source(s), ${summary.destinations.length} disabled destination(s), ${summary.tracking_plans.length} tracking plan(s), ${summary.audiences.length} audience(s) and ${summary.journeys.length} draft journey(s).`,
          risk: summary.live_destinations.length > 0 ? "high" : "medium",
          workspace: input.workspace ?? "{workspace}",
          impact: {
            destinations: summary.destinations.length,
            live_destinations: summary.live_destinations,
            secret_slots: summary.required_secret_slots.length,
            journeys: summary.journeys.length,
          },
          payload: {
            pack: input.name,
            content_sha256: checked.content_sha256,
            revision: checked.revision,
            required_secret_slots: summary.required_secret_slots.map((s) => s.secret_ref),
          },
        });
        card.how_to_approve = GROWTH_PACK_HOW_TO;
        return {
          status: "proposal_ready",
          name: input.name,
          file: loaded.file,
          content_sha256: checked.content_sha256,
          revision: checked.revision,
          warnings: checked.warnings,
          summary,
          decision_card: card,
        };
      },
    },
  ];
  return new Map(list.map((tool) => [tool.name, tool as ToolDefinition<unknown>]));
}
