// Transport-agnostic agent tool registry powering both the MCP stdio server and the archway-connections CLI.
// Read/dry-run tools execute directly; mutating tools emit a structured Decision Card proposal by default
// and only execute when confirm=true AND allowMutations=true (CONNECTIONS_MCP_ALLOW_MUTATIONS=1).
import {
  applyConsentGate, ConsentScope, currencyExponent, effectiveScope, EventName, formatMinor,
  lookupEventFields, parseEvent, PROTOCOL_VERSION, toMinor, verifyWebhookSignature,
} from "@archwayai/connections-spec";
import {
  CdpListSchema, computeShadowParityReport, CONFIG_V1_REVISION_PATTERN, CONNECTIONS_CONFIG_V1_SCHEMA_ID, CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
  ConnectionsConfigOverlayError, diffDualRunEvents, evaluateFilter, FilterInputSchema, formatFilterExpression,
  getConnectionsConfigJsonSchema, isConnectionsConfigV1, isLegacyConnectionsConfig, importElevarConfig, importRudderstackConfig, importSegmentPlan, mergeConnectionsConfigOverlay, MoneyMappingSchema,
  synthesizeCutoverPlan, validateConnectionsAsset, validateConnectionsConfig, validateConnectionsConfigV1,
  validateExternalWarehouseSql, validateReadOnlySql,
} from "@archwayai/connections-sdk";
import { z } from "zod";
import {
  AdminApiError, CDP_ASSET_KINDS, CdpUseContext, DestinationMoneyRevision, isCdpTraitKey, RetlCursor,
  RetlDecision, RetlDeletionRevision, RetlDraftFilters, RetlDraftProposal, RetlMappingChange, RetlPromotion,
  RetlPromotionSubmission, RetlQueryProposal, RetlTriggerSelector, RetlTriggerOrder, SubscriptionChange, queryDigest,
} from "./admin-client.ts";
import type { ConnectionsAdminClient, DraftDecision } from "./admin-client.ts";
import { auditConnectionsPermissions, verifyConnectionsAgentPack } from "./agent-pack.ts";
import { buildDecisionCard, gateMutation } from "./decision.ts";
import { createMigrationTools } from "./migration-tools.ts";
import { createTenxTools } from "./tenx-tools.ts";

export type ToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
};

export type ToolContext = {
  client?: ConnectionsAdminClient;
  allowMutations: boolean;
  env: Record<string, string | undefined>;
  now: () => Date;
};

export type ToolDefinition<I = unknown> = {
  name: string;
  description: string;
  inputSchema: z.ZodType<I>;
  annotations: ToolAnnotations;
  execute(input: I, ctx: ToolContext): Promise<unknown>;
};

const READ_LOCAL: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const READ_API: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true };
const WRITE_API: ToolAnnotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true };
const DELETE_API: ToolAnnotations = { ...WRITE_API, destructiveHint: true };

function requireClient(ctx: ToolContext): ConnectionsAdminClient {
  if (!ctx.client) {
    throw new Error("Live Connections Admin API not configured. Set CONNECTIONS_URL and CONNECTIONS_ADMIN_KEY.");
  }
  return ctx.client;
}

function gateComposableMutation(input: { confirm?: boolean; approval_digest?: string }, ctx: ToolContext, card: ReturnType<typeof buildDecisionCard>) {
  card.how_to_approve = "Review this proposal and re-invoke with the same inputs, confirm=true, and approval_digest set to decision_card.payload.digest. Mutations must also be enabled.";
  const blocked = gateMutation(input.confirm, ctx.allowMutations, card);
  if (blocked) return blocked;
  if (input.approval_digest !== card.payload.digest) return { status: "approval_mismatch", message: "Approval digest does not match the proposed mutation." };
  return null;
}

const SAFE_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const WEBHOOK_SECRET_ENV_RE = /^(?:[A-Z0-9_]+_)?(?:WEBHOOK|HOOK|WH)_SECRET(?:_[A-Z0-9_]+)?$/i;

const WorkspaceRef = z.string().regex(SAFE_SEGMENT_RE, "Invalid workspace reference").describe("Workspace slug or UUID");
const UuidRef = z.string().regex(SAFE_SEGMENT_RE, "Invalid resource ID").describe("Resource UUID");
const TraitKey = z.string().refine(isCdpTraitKey, "Invalid trait key");
const RetlDriver = z.enum(["postgres", "clickhouse", "bigquery", "snowflake", "databricks"]);
const RetlSyncRef = z.strictObject({ workspace: WorkspaceRef, sync_id: z.uuid() });
const RetlRunRef = RetlSyncRef.extend({ run_id: z.uuid() });
const RetlRunPage = RetlSyncRef.extend({ limit: z.int().min(1).max(100).optional(), cursor: RetlCursor.optional() });
const RetlCancel = RetlRunRef.extend({ confirm: z.boolean().default(false) });
const RetlDraftList = RetlDraftFilters.extend({ workspace: WorkspaceRef, sync_id: z.uuid().optional() });
const RetlDraftRef = RetlSyncRef.extend({ draft_id: z.uuid() });
const RetlPreviewPromotion = RetlPromotion.safeExtend(RetlSyncRef.shape);
const RetlSubmitPromotion = RetlPromotionSubmission.safeExtend({ ...RetlSyncRef.shape, confirm: z.boolean().default(false) });
const RetlDraftSubmit = RetlSyncRef.extend({ ...RetlDraftProposal.shape, confirm: z.boolean().default(false) });
const RetlMappingSubmit = RetlSyncRef.extend({
  ...RetlMappingChange.shape, revision: RetlDraftProposal.shape.revision, confirm: z.boolean().default(false),
});
const RetlQuerySubmit = RetlQueryProposal.extend({ ...RetlSyncRef.shape, confirm: z.boolean().default(false) });
const RetlDraftDecision = RetlDecision.safeExtend({ ...RetlDraftRef.shape, confirm: z.boolean().default(false) });

function draftDecision(decision: DraftDecision): ToolDefinition<z.infer<typeof RetlDraftDecision>> {
  const approve = decision === "approve";
  const verb = { approve: "Approve", reject: "Reject", withdraw: "Withdraw" }[decision];
  const permission = decision === "withdraw"
    ? "Only the author can withdraw a pending draft. Check can_withdraw."
    : "A different operator must review it. When review_policy is owners, the reviewer must be a Console owner.";
  return {
    name: `connections_${decision}_retl_draft`,
    description: `${verb} a test sync draft. ${permission} Supply both reviewed versions. For SQL, supply query_sha256 from query_change.after_sha256. For mappings, repeat mapping_change.field and set mapping_change.column to the reviewed after value, including null. Requires confirmation and mutation permission.`,
    inputSchema: RetlDraftDecision,
    annotations: { ...WRITE_API, idempotentHint: true },
    async execute({ workspace, sync_id, draft_id, confirm, ...versions }, ctx) {
      const change = versions.mapping_change;
      const query = versions.query_sha256;
      const subject = query ? "model SQL" : change ? change.field + " mapping" : "test sync schedule";
      let summary = "Close the draft without changing the test sync.";
      if (approve && query) summary = "Apply the reviewed SQL. The next run may send updated profiles.";
      if (approve && !change && !query) summary = "Apply the reviewed schedule. An enabled test sync may become due on the next poll.";
      if (approve && change) {
        summary = change.column === null
          ? "Stop sending this field in future runs. Existing Klaviyo values remain."
          : `Map ${change.column} to ${change.field}. The next run may send updated profiles.`;
      }
      const card = buildDecisionCard({
        action: `${decision}_retl_draft`,
        title: `${verb} the ${subject} change`,
        summary,
        risk: "medium",
        workspace,
        impact: { sync_id, draft_id, test_only: true, changes_schedule: approve && !change && !query,
          ...(query && { changes_query: approve, query_sha256: query }),
          ...(change && { changes_mapping: approve, mapping_change: change }) },
        payload: { sync_id, draft_id, ...versions },
      });
      const blocked = gateMutation(confirm, ctx.allowMutations, card);
      if (blocked) return blocked;
      const draft = await requireClient(ctx).decideRetlDraft(workspace, sync_id, draft_id, decision, versions);
      return { status: "executed", decision_id: card.id, draft };
    },
  };
}

function validateRetlSql(query: string, driver: z.infer<typeof RetlDriver>) {
  return driver === "postgres" || driver === "clickhouse" ? validateReadOnlySql(query) : validateExternalWarehouseSql(query);
}

const DescribeFields = z.strictObject({
  field: z.string().trim().min(1).max(256).describe("Canonical path, name or alias such as identity.instance_id, anonymous_id or revenue").optional(),
  event_name: EventName.describe("Canonical event name, e.g. purchase or refund").optional(),
});

const MoneyInput = z.strictObject({
  currency: z.string().regex(/^[A-Za-z]{3}$/).toUpperCase().describe("Three-letter currency code, e.g. USD, JPY or KWD"),
  minor: z.int().nonnegative().describe("Amount in integer minor units").optional(),
  decimal: z.string().max(128).regex(/^\d+(?:\.\d+)?$/).describe("Major-unit decimal string, e.g. 12.34").optional(),
}).refine((input) => (input.minor === undefined) !== (input.decimal === undefined), "Supply exactly one of minor or decimal");

const DestinationMoneyInput = z.strictObject({
  workspace: WorkspaceRef,
  destination_id: UuidRef,
  money: MoneyMappingSchema,
  revision: DestinationMoneyRevision.optional().describe("Exact revision from the reviewed Decision Card"),
  confirm: z.boolean().default(false),
});

const FilterArgSchema = z.union([
  z.string().min(1).max(2048),
  z.record(z.string(), z.unknown()),
]);

function parseFilterArg(raw: string | Record<string, unknown>) {
  return FilterInputSchema.safeParse(raw);
}

export function isToolResultFailure(res: unknown): boolean {
  if (!res || typeof res !== "object") return false;
  const rec = res as Record<string, unknown>;
  if (rec.ok === false || rec.valid === false) return true;
  if (rec.status === "invalid" || rec.status === "mutations_disabled" || rec.status === "approval_mismatch") return true;
  if (typeof rec.error === "string" && rec.error.length > 0) return true;
  if (Array.isArray(rec.outcomes) && rec.outcomes.some((o) => o && typeof o === "object" && (o as { ok?: unknown }).ok === false)) {
    return true;
  }
  return false;
}

const v11Confirmation = { confirm: z.boolean().optional().default(false), approval_digest: z.string().regex(/^[a-f0-9]{64}$/).optional() };
const RetlDelete = RetlSyncRef.extend({
  revision: RetlDeletionRevision.describe("Use revision from connections_review_retl_deletion, distinct from sync_revision."),
  ...v11Confirmation,
});
const TriggerRef = RetlTriggerSelector.safeExtend({ workspace: WorkspaceRef });
const TriggerOrder = RetlTriggerOrder.safeExtend({ workspace: WorkspaceRef, ...v11Confirmation });
const triggerEffects = {
  incremental: "Queue changes since the last checkpoint.",
  full_resync: "Queue all eligible profiles, including previously synced rows.",
  reset_cdc: "Advance the checkpoint without sending profiles. Later incremental runs will skip these changes.",
};
const SubscriptionRef = z.strictObject({ workspace: WorkspaceRef, profile_id: z.uuid() });
const CohortSyncRef = z.strictObject({ workspace: WorkspaceRef, sync_id: z.uuid() });
const SubscriptionInput = SubscriptionRef.extend({ ...SubscriptionChange.shape, ...v11Confirmation });
const v11Record = z.record(z.string(), z.unknown());
const SummaryCount = z.number().int().nonnegative().optional().catch(undefined);
const SyncSummary = z.object({ sync_id: z.uuid().optional().catch(undefined) });
const CohortRunSummary = z.object({ delivered: SummaryCount, pending: SummaryCount, dead_letter: SummaryCount });
const TraitComputeSummary = z.object({
  persisted: SummaryCount,
  skipped: z.array(z.unknown()).transform((items) => items.filter(isCdpTraitKey)).optional().catch(undefined),
});
const ScoreComputeSummary = z.object({
  scanned: SummaryCount, persisted: SummaryCount, engine: z.enum(["wasm", "typescript"]).optional().catch(undefined),
});

function redactCdpResult(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactCdpResult);
  if (!value || typeof value !== "object") return value;
  return Object.fromEntries(Object.entries(value).filter(([key]) => !/credential|secret|token/i.test(key)).map(([key, item]) => [key, redactCdpResult(item)]));
}

const AssetDigest = z.string().regex(/^[a-f0-9]{64}$/);
const AssetExport = z.object({ asset: z.unknown(), digest: AssetDigest });
const AssetReceipt = z.object({
  revision: AssetDigest,
  id: z.uuid().nullable(),
  digest: AssetDigest,
  action: z.enum(["create", "update", "unchanged"]),
  applied: z.boolean(),
  dry_run: z.boolean(),
});

const ListName = CdpListSchema.shape.name;
const ListDescription = CdpListSchema.shape.description.removeDefault().optional();
const ListRef = z.strictObject({ workspace: WorkspaceRef, list_id: z.uuid() });
const MemberChange = ListRef.extend({ profile_ids: z.array(z.uuid()).min(1).max(1000), ...v11Confirmation });
const ListRead = ListRef.extend({ context: CdpUseContext.optional() });
const ListSelector = z.array(z.uuid()).max(50).optional();
const ListReceipt = z.object({
  list_id: z.uuid(),
  added: z.int().nonnegative().optional(),
  removed: z.int().nonnegative().optional(),
  deleted: z.boolean().optional(),
});

function listTarget(id?: string | null, name?: string) {
  return { ...(id ? { list_id: id } : {}), ...(name ? { name } : {}) };
}

function listWrite<I extends {
  workspace: string;
  confirm: boolean;
  approval_digest?: string;
  list_id?: string;
  name?: string;
  profile_ids?: string[];
}>(
  name: string,
  title: string,
  inputSchema: z.ZodType<I>,
  send: (client: ConnectionsAdminClient, input: I) => Promise<unknown>,
  annotations: ToolAnnotations = WRITE_API,
): ToolDefinition<I> {
  return {
    name, inputSchema, annotations,
    description: `${title}. Requires confirmation and the reviewed approval digest.`,
    async execute(input, ctx) {
      const { confirm: _confirm, approval_digest: _approval, ...approved } = input;
      const client = requireClient(ctx);
      const digest = client.approvalDigest(name, approved);
      const card = buildDecisionCard({
        action: name, title, summary: `${title} in workspace ${input.workspace}.`,
        risk: "high", workspace: input.workspace,
        impact: {
          ...listTarget(input.list_id, input.name),
          ...(input.profile_ids ? { submitted_profiles: input.profile_ids.length } : {}),
        },
        payload: { digest },
      });
      const blocked = gateComposableMutation(input, ctx, card);
      if (blocked) return blocked;
      const receipt = ListReceipt.safeParse(await send(client, input));
      if (!receipt.success) throw new Error("Invalid list operation response");
      return { status: "executed", decision_id: card.id, result: receipt.data };
    },
  };
}

const ConfigApply = z.strictObject({
  workspace: WorkspaceRef,
  config: z.record(z.string(), z.unknown()).describe("Desired config document"),
  overlay: z.record(z.string(), z.unknown()).optional().describe("Optional environment overlay"),
  dry_run: z.boolean().optional().default(true),
  prune: z.boolean().optional().default(false),
  authorize_destructive: z.boolean().default(false).describe("Propose a v1 prune with deletions for review in the CLI."),
  ...v11Confirmation,
  plan_hash: z.string().regex(CONFIG_V1_REVISION_PATTERN, "plan_hash must match sha256:<64-hex>").optional(),
  expected_revision: z.string().regex(CONFIG_V1_REVISION_PATTERN, "expected_revision must match sha256:<64-hex>").optional(),
  idempotency_key: z.string().min(1).max(256).optional(),
});

const PrunePlan = z.object({
  ok: z.literal(true),
  prune: z.literal(true),
  current_revision: z.string().regex(CONFIG_V1_REVISION_PATTERN),
  plan_hash: z.string().regex(CONFIG_V1_REVISION_PATTERN),
  summary: z.object({
    create: z.int().nonnegative(), update: z.int().nonnegative(), delete: z.int().nonnegative(), unchanged: z.int().nonnegative(),
  }),
  changes: z.array(z.object({
    resource: z.string().min(1),
    action: z.enum(["create", "update", "delete", "unchanged"]),
  })),
});

async function reviewedConfigPrune(input: z.output<typeof ConfigApply>, ctx: ToolContext, surface: "cli" | "mcp") {
  const client = requireClient(ctx);
  const { workspace, config, overlay, idempotency_key, plan_hash, expected_revision } = input;
  const action = "connections_config_apply";
  const request = { workspace, config, overlay, prune: true, authorize_destructive: true, idempotency_key };
  if (input.dry_run || !input.confirm) {
    const result = PrunePlan.safeParse(await client.diffWorkspaceConfigV1(workspace, config, { overlay, prune: true }));
    if (!result.success) return { status: "invalid", message: "Could not verify the prune plan." };
    const plan = result.data;
    const deletions = plan.changes.filter(change => change.action === "delete").map(change => change.resource);
    if (deletions.length !== plan.summary.delete) return { status: "invalid", message: "Incomplete deletion list." };
    if (!deletions.length) return { status: "invalid", message: "No resources to delete. Omit destructive authorization." };
    if ((plan_hash && plan_hash !== plan.plan_hash) || (expected_revision && expected_revision !== plan.current_revision)) {
      return { status: "approval_mismatch", message: "The workspace plan or revision changed. Review a fresh diff." };
    }
    const review = { plan_hash: plan.plan_hash, expected_revision: plan.current_revision };
    const card = buildDecisionCard({
      action, title: "Review config deletions", risk: "high", workspace,
      summary: `Apply the reviewed config and delete ${deletions.length} resources in ${workspace}.`,
      impact: { summary: plan.summary, deletions },
      payload: {
        ...review, prune: true, authorize_destructive: true,
        ...(surface === "cli" ? { digest: client.approvalDigest(action, { ...request, ...review }) } : {}),
      },
    });
    card.how_to_approve = surface === "cli"
      ? "Review every deletion. Repeat with the same inputs, --plan-hash, --expected-revision and --approval-digest from the payload, --confirm and CONNECTIONS_MCP_ALLOW_MUTATIONS=1. Omit --dry-run."
      : "Ask an operator to review the diff in the CLI using config apply with --prune --authorize-destructive. MCP cannot authorize deletions.";
    return { status: "proposal_required", decision_card: card };
  }

  // Never accept a digest or a caller-supplied identity as operator authority in MCP.
  if (surface !== "cli") return { status: "mutations_disabled", message: "Only the operator CLI can authorize config deletions." };
  if (!ctx.allowMutations) return { status: "mutations_disabled", message: "Live mutations are disabled." };
  if (!plan_hash || !expected_revision || input.approval_digest !== client.approvalDigest(action, { ...request, plan_hash, expected_revision })) {
    return { status: "approval_mismatch", message: "Supply the reviewed plan hash, revision and approval digest for this prune." };
  }
  return client.applyWorkspaceConfigV1(workspace, config, {
    overlay, prune: true, authorizeDestructive: true, dryRun: false,
    expectedRevision: expected_revision, expectedPlanHash: plan_hash, idempotencyKey: idempotency_key,
  });
}

export function createConnectionsTools(): Map<string, ToolDefinition<unknown>> {
  return createTools("mcp");
}

export function createCliTools(): Map<string, ToolDefinition<unknown>> {
  return createTools("cli");
}

function createTools(surface: "cli" | "mcp"): Map<string, ToolDefinition<unknown>> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const list: ToolDefinition<any>[] = [
    // ---- Offline / Local Tools (zero network, zero secrets required) ----
    {
      name: "connections_describe_fields",
      description:
        "Look up event fields, aliases, units, privacy and applicable events offline. Omit both arguments for the full catalog. Use event_name to resolve ambiguous aliases such as total. Returns metadata only.",
      inputSchema: DescribeFields,
      annotations: READ_LOCAL,
      async execute(input: z.infer<typeof DescribeFields>) {
        const fields = lookupEventFields(input);
        const result = { version: PROTOCOL_VERSION, fields };
        if (!fields.length) return { ...result, message: "No matching fields in this catalog. Check the field and event_name." };
        if (input.field && fields.length > 1) {
          return { ...result, message: "Ambiguous field. Specify event_name or a canonical path to select one match." };
        }
        return result;
      },
    },
    {
      name: "connections_money",
      description:
        "Convert one nonnegative amount offline. Supply currency and exactly one of minor (safe integer) or decimal (major-unit string). Extra decimal digits round half up. Returns minor units, currency exponent and an exact decimal string.",
      inputSchema: MoneyInput,
      annotations: READ_LOCAL,
      async execute(input: z.infer<typeof MoneyInput>) {
        const { currency } = input;
        const minor = input.minor ?? toMinor(input.decimal, currency);
        if (minor === undefined) return { error: "Amount exceeds the safe integer range in minor units." };
        return { currency, exponent: currencyExponent(currency), minor, decimal: formatMinor(minor, currency) };
      },
    },
    {
      name: "connections_evaluate_filter",
      description:
        "Parse and validate a destination subscription filter (DSL expression or AST), apply the Archway consent gate to a sample event, and return whether the event matches plus the canonical formatted expression.",
      inputSchema: z.object({
        filter: FilterArgSchema.describe('Filter DSL string (e.g. `event_name == "purchase" && properties.value_minor >= 5000`) or structured FilterNode AST'),
        event: z.record(z.string(), z.unknown()).describe("Sample event payload to evaluate after applying the consent gate"),
      }),
      annotations: READ_LOCAL,
      async execute(input, ctx) {
        const parsedFilter = parseFilterArg(input.filter);
        if (!parsedFilter.success) {
          return { ok: false, error: "invalid_filter", issues: parsedFilter.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) };
        }
        const now = ctx.now();
        const candidate = {
          event_id: "evt_preview_0001",
          occurred_at: now.toISOString(),
          ...input.event,
        };
        const parsed = parseEvent(candidate, { now, consent: { scope: "unknown" } });
        if (!parsed.ok) {
          return { ok: false, error: "invalid_sample_event", issues: parsed.issues };
        }
        const scope = effectiveScope(parsed.event.consent);
        const gated = applyConsentGate(parsed.event, scope);
        const matched = evaluateFilter(parsedFilter.data, gated);
        return {
          ok: true,
          matched,
          effective_consent_scope: scope,
          canonical_expression: formatFilterExpression(parsedFilter.data),
          ast: parsedFilter.data,
        };
      },
    },
    {
      name: "connections_validate_retl_sql",
      description: "Validate a Reverse ETL SQL query against the read-only SQL guard (single SELECT/WITH statement, no DDL/DML/dollar-quoting/forbidden functions) before creating a sync.",
      inputSchema: z.object({
        query_sql: z.string().min(1).max(16_384).describe("SQL query to validate"),
        driver: RetlDriver.default("postgres").describe("Reverse ETL warehouse dialect"),
      }),
      annotations: READ_LOCAL,
      async execute(input) {
        const res = validateRetlSql(input.query_sql, input.driver);
        return res.ok ? { valid: true, cleaned_sql: res.sql } : { valid: false, error: res.error };
      },
    },
    {
      name: "connections_verify_webhook",
      description: "Verify an incoming Archway webhook signature header (`t=<unix>,v1=<hex>`) in constant time. Prefer passing `secret_env` (an environment variable name) instead of a raw secret.",
      inputSchema: z.object({
        raw_body: z.string().describe("Exact raw UTF-8 HTTP request body"),
        signature: z.string().describe("Value of the x-archway-signature header"),
        secret_env: z
          .string()
          .regex(WEBHOOK_SECRET_ENV_RE, "secret_env must name a webhook signing secret environment variable (e.g. CONNECTIONS_WEBHOOK_SECRET)")
          .optional()
          .describe("Environment variable holding the webhook signing secret (recommended)"),
        secret: z.string().min(1).optional().describe("Raw signing secret (prefer secret_env when possible)"),
        tolerance_sec: z.number().int().min(1).max(86_400).optional().describe("Allowed timestamp skew in seconds (default 300)"),
        now_sec: z.number().int().optional().describe("Reference Unix timestamp in seconds (defaults to current time)"),
      }),
      annotations: READ_LOCAL,
      async execute(input, ctx) {
        const secret = input.secret_env
          ? Object.hasOwn(ctx.env, input.secret_env)
            ? ctx.env[input.secret_env]
            : undefined
          : input.secret;
        if (!secret) {
          return { ok: false, reason: "webhook signing secret unavailable" };
        }
        return verifyWebhookSignature(input.raw_body, input.signature, secret, {
          toleranceSec: input.tolerance_sec,
          nowSec: input.now_sec ?? Math.floor(ctx.now().getTime() / 1000),
        });
      },
    },

    // ---- Live Read & Dry-Run Inspection Tools (zero side effects) ----
    {
      name: "connections_list_catalog",
      description: "List all available destination adapters with machine-readable JSON Schemas, consent categories, rate limits, declarative actions, and dynamic field keys.",
      inputSchema: z.object({}),
      annotations: READ_API,
      async execute(_input, ctx) {
        return requireClient(ctx).getCatalog();
      },
    },
    {
      name: "connections_list_workspaces",
      description: "List all Archway Connections workspaces configured on the server.",
      inputSchema: z.object({}),
      annotations: READ_API,
      async execute(_input, ctx) {
        return { workspaces: await requireClient(ctx).listWorkspaces() };
      },
    },
    {
      name: "connections_list_sources",
      description: "List configured event sources (http, pixel, engine, reverse_etl) for a workspace (write keys are never returned).",
      inputSchema: z.object({ workspace: WorkspaceRef }),
      annotations: READ_API,
      async execute(input, ctx) {
        return { sources: await requireClient(ctx).listSources(input.workspace) };
      },
    },
    {
      name: "connections_list_destinations",
      description: "List configured destinations, subscription filters, consent overrides, test_mode, reauth status, and paused_reason for a workspace.",
      inputSchema: z.object({ workspace: WorkspaceRef }),
      annotations: READ_API,
      async execute(input, ctx) {
        return { destinations: await requireClient(ctx).listDestinations(input.workspace) };
      },
    },
    {
      name: "connections_destination_health",
      description: "Inspect a destination's delivery success rate, queue depth, dead letters, last error, and identity match input coverage over a rolling window.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        destination_id: UuidRef,
        hours: z.number().int().min(1).max(24 * 30).optional().describe("Lookback window in hours (default 24, max 720)"),
      }),
      annotations: READ_API,
      async execute(input, ctx) {
        return requireClient(ctx).getDestinationHealth(input.workspace, input.destination_id, input.hours);
      },
    },
    {
      name: "connections_analytics_overview",
      description:
        "Fetch a read-only, zero-PII aggregate growth analytics overview for a workspace (funnel, daily volume, consent mix, top pages, UTM sources, referrers, short links, experiment cohorts, and destination health).",
      inputSchema: z.strictObject({
        workspace: WorkspaceRef,
        days: z.number().int().min(1).max(90).optional().describe("Lookback window in days (default 30, max 90)"),
        environment: z.enum(["production", "preview", "test"]).optional().describe("Optional event environment filter"),
      }),
      annotations: READ_API,
      async execute(input, ctx) {
        return requireClient(ctx).getAnalyticsOverview(input.workspace, {
          ...(input.days !== undefined ? { days: input.days } : {}),
          ...(input.environment !== undefined ? { environment: input.environment } : {}),
        });
      },
    },
    {
      name: "connections_inspect_events",
      description: "Inspect recent stored events (with PII masked) and their per-destination delivery statuses.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        source_id: UuidRef.optional(),
        destination_id: UuidRef.optional(),
        event_name: z.string().max(128).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      }),
      annotations: READ_API,
      async execute(input, ctx) {
        const events = await requireClient(ctx).listEvents(input.workspace, {
          source_id: input.source_id,
          destination_id: input.destination_id,
          event_name: input.event_name,
          limit: input.limit,
        });
        return { events };
      },
    },
    {
      name: "connections_inspect_log",
      description: "Inspect redacted delivery_log entries (HTTP status, error class, duration, outcomes) for debugging failed or consent-blocked deliveries.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        destination_id: UuidRef.optional(),
        status: z.string().max(32).optional(),
        event_id: z.string().max(128).optional(),
        before_id: z.number().int().positive().optional(),
        limit: z.number().int().min(1).max(500).optional(),
      }),
      annotations: READ_API,
      async execute(input, ctx) {
        return requireClient(ctx).listLog(input.workspace, {
          destination_id: input.destination_id,
          status: input.status,
          event_id: input.event_id,
          before_id: input.before_id,
          limit: input.limit,
        });
      },
    },
    {
      name: "connections_test_send",
      description: "Test a sample or custom event through source filters, consent and mapping. Some adapters transmit test events to vendor endpoints.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        destination_id: UuidRef,
        source_id: z.uuid().optional().describe("Workspace source UUID to simulate, required for source-restricted destinations"),
        event: z.record(z.string(), z.unknown()).optional().describe("Optional custom event payload; omits to use the server's sample purchase event"),
      }),
      annotations: READ_API,
      async execute(input, ctx) {
        return requireClient(ctx).testSend(input.workspace, input.destination_id, {
          ...(input.event ? { event: input.event } : {}),
          ...(input.source_id ? { source_id: input.source_id } : {}),
          live: false,
        });
      },
    },
    {
      name: "connections_resolve_dynamic_field",
      description: "Query live scrubbed choice options (e.g. lists, channels, pixels) for a declarative action destination without exposing credentials.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        destination_id: UuidRef,
        action: z.string().regex(SAFE_SEGMENT_RE, "Invalid action key"),
        field: z.string().regex(SAFE_SEGMENT_RE, "Invalid field key"),
      }),
      annotations: READ_API,
      async execute(input, ctx) {
        return requireClient(ctx).resolveDynamicField(input.workspace, input.destination_id, input.action, input.field);
      },
    },
    {
      name: "connections_list_retl_syncs",
      description: "List configured Reverse ETL SQL diff syncs and their latest run summaries for a workspace.",
      inputSchema: z.object({ workspace: WorkspaceRef }),
      annotations: READ_API,
      async execute(input, ctx) {
        return { syncs: await requireClient(ctx).listRetlSyncs(input.workspace) };
      },
    },
    {
      name: "connections_list_retl_drafts",
      description: "List schedule, mapping and model SQL drafts in this workspace, optionally for one sync. Filter by status or updated_since and use next_cursor for older drafts.",
      inputSchema: RetlDraftList,
      annotations: READ_API,
      async execute({ workspace, sync_id, ...filters }: z.infer<typeof RetlDraftList>, ctx) {
        return requireClient(ctx).listRetlDrafts(workspace, sync_id, filters);
      },
    },
    {
      name: "connections_get_retl_draft",
      description: "Inspect a test schedule, mapping or model SQL summary. Review whether a decision is allowed and keep draft_version and resource_version together.",
      inputSchema: RetlDraftRef,
      annotations: READ_API,
      async execute({ workspace, sync_id, draft_id }: z.infer<typeof RetlDraftRef>, ctx) {
        return requireClient(ctx).getRetlDraft(workspace, sync_id, draft_id);
      },
    },
    {
      name: "connections_get_retl_draft_query",
      description: "Read both SQL statements for a specific draft as a Console operator after checking their hashes. Only request this in a trusted context where SQL may be displayed.",
      inputSchema: RetlDraftRef,
      annotations: READ_API,
      async execute({ workspace, sync_id, draft_id }: z.infer<typeof RetlDraftRef>, ctx) {
        return requireClient(ctx).getRetlDraftQuery(workspace, sync_id, draft_id);
      },
    },
    {
      name: "connections_export_retl_draft",
      description: "Export an approved change still effective on a test Klaviyo sync. The portable JSON omits local bindings and grants no authority.",
      inputSchema: RetlDraftRef,
      annotations: READ_API,
      async execute({ workspace, sync_id, draft_id }: z.infer<typeof RetlDraftRef>, ctx) {
        return requireClient(ctx).exportRetlDraft(workspace, sync_id, draft_id);
      },
    },
    {
      name: "connections_preview_retl_promotion",
      description: "Compare portable sync change JSON with a target test sync. Supply column only for a set operation. Review the local diff and preview_version before submitting.",
      inputSchema: RetlPreviewPromotion,
      annotations: READ_API,
      async execute({ workspace, sync_id, ...request }: z.infer<typeof RetlPreviewPromotion>, ctx) {
        return requireClient(ctx).previewRetlPromotion(workspace, sync_id, request);
      },
    },
    {
      name: "connections_review_retl_deletion",
      description: "Review blockers, record counts and the exact deletion revision for one Klaviyo test sync.",
      inputSchema: RetlSyncRef,
      annotations: READ_API,
      async execute({ workspace, sync_id }: z.infer<typeof RetlSyncRef>, ctx) {
        return requireClient(ctx).reviewRetlDeletion(workspace, sync_id);
      },
    },
    {
      name: "connections_delete_retl_sync",
      description: "Delete a paused Klaviyo test sync after connections_review_retl_deletion reports can_delete. Requires approval of the exact deletion revision.",
      inputSchema: RetlDelete,
      annotations: { ...DELETE_API, idempotentHint: true },
      async execute({ workspace, sync_id, revision, confirm, approval_digest }: z.infer<typeof RetlDelete>, ctx) {
        const client = requireClient(ctx);
        const action = "connections_delete_retl_sync";
        const digest = client.approvalDigest(action, { workspace, sync_id, revision });
        const card = buildDecisionCard({
          action, workspace, title: "Delete the paused warehouse sync", risk: "high",
          summary: "Permanently remove this test sync, its checkpoint, runs, drafts and trigger history. The source is disabled and the route stays disabled. Events and Klaviyo profiles remain.",
          impact: { test_only: true, sync_id, revision }, payload: { digest },
        });
        const blocked = gateComposableMutation({ confirm, approval_digest }, ctx, card);
        if (blocked) return blocked;
        const result = await client.deleteRetlSync(workspace, sync_id, revision);
        return { status: "executed", decision_id: card.id, result };
      },
    },
    {
      name: "connections_get_retl_trigger",
      description: "Read the latest custom run request and configuration revision for one enabled Klaviyo test sync. Choose its ID or unique slug.",
      inputSchema: TriggerRef,
      annotations: READ_API,
      async execute({ workspace, ...selector }: z.infer<typeof TriggerRef>, ctx) {
        return (await requireClient(ctx).retlTrigger(workspace, selector)).view;
      },
    },
    {
      name: "connections_trigger_retl_sync",
      description: "Queue a reviewed Klaviyo test sync by ID or slug. Use a new request UUID per intent and reuse it on retry. A queued request has not completed.",
      inputSchema: TriggerOrder,
      annotations: { ...WRITE_API, idempotentHint: true },
      async execute(input: z.infer<typeof TriggerOrder>, ctx) {
        const client = requireClient(ctx);
        const { workspace, confirm, approval_digest, ...order } = input;
        const action = "connections_trigger_retl_sync";
        const digest = client.approvalDigest(action, { workspace, ...order });
        const card = buildDecisionCard({
          action, title: "Review a custom warehouse run", workspace,
          summary: triggerEffects[order.mode], risk: "medium",
          impact: { test_only: true, ...order }, payload: { digest },
        });
        const blocked = gateComposableMutation({ confirm, approval_digest }, ctx, card);
        if (blocked) return blocked;
        const { view: result, accepted } = await client.retlTrigger(workspace, order);
        if (!result.request) throw new Error("Missing custom run receipt.");
        return { status: result.request.status, accepted, decision_id: card.id, result };
      },
    },
    {
      name: "connections_list_retl_runs",
      description: "List Reverse ETL attempts, newest first. Pass next_cursor as cursor to read older attempts. Completed counts do not prove delivery.",
      inputSchema: RetlRunPage,
      annotations: READ_API,
      async execute({ workspace, sync_id, limit, cursor }: z.infer<typeof RetlRunPage>, ctx) {
        return requireClient(ctx).listRetlRuns(workspace, sync_id, { limit, cursor });
      },
    },
    {
      name: "connections_get_retl_run",
      description: "Inspect one Reverse ETL attempt, cancellation eligibility and completed counts. Only warehouse_stop=stopped confirms a stopped query. With warehouse_stop=finished the results were discarded. A missing or unconfirmed value means the query may still be running.",
      inputSchema: RetlRunRef,
      annotations: READ_API,
      async execute({ workspace, sync_id, run_id }: z.infer<typeof RetlRunRef>, ctx) {
        return requireClient(ctx).getRetlRun(workspace, sync_id, run_id);
      },
    },
    {
      name: "connections_explain_retl_sync",
      description: "Compare recorded sync attempts and completed row, consent and event counts. Cite the source and as-of times. A mapping_draft proposes removing optional profile fields for operator review only. Null is unknown. Event acceptance does not prove delivery. Never infer causality or approve a send.",
      inputSchema: z.strictObject({ workspace: WorkspaceRef, sync_id: UuidRef }),
      annotations: READ_API,
      async execute(input, ctx) {
        return requireClient(ctx).diagnoseRetlSync(input.workspace, input.sync_id);
      },
    },
    {
      name: "connections_preview_retl_sync",
      description: "Run a read-only dry-run diff preview (`dry_run: true`) on a Reverse ETL sync to inspect exact added/updated/removed/unchanged counts without mutating state or emitting events.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        sync_id: UuidRef,
        max_rows: z.number().int().min(1).max(50_000).optional(),
      }),
      annotations: READ_API,
      async execute(input, ctx) {
        return requireClient(ctx).runRetlSync(input.workspace, input.sync_id, {
          dry_run: true,
          ...(input.max_rows !== undefined ? { max_rows: input.max_rows } : {}),
        });
      },
    },

    // ---- Approval-Gated Mutating Tools (emit Decision Card proposal unless confirm=true + CONNECTIONS_MCP_ALLOW_MUTATIONS=1) ----
    {
      name: "connections_update_destination_money",
      description:
        "Preview which purchase and refund amounts a destination sends. Review the sample and unsettled deliveries before applying with the same inputs, the preview revision, confirm=true and CONNECTIONS_MCP_ALLOW_MUTATIONS=1.",
      inputSchema: DestinationMoneyInput,
      annotations: WRITE_API,
      async execute(input: z.infer<typeof DestinationMoneyInput>, ctx) {
        const { workspace, destination_id, money, confirm, revision } = input;
        const client = requireClient(ctx);
        const preview = confirm ? undefined : await client.updateDestinationMoney(workspace, destination_id, { money });
        const card = buildDecisionCard({
          action: "update_destination_money",
          title: `Update destination amounts (${destination_id})`,
          summary: `Use ${money.purchase} for purchases and ${money.refund} for refunds. Explicit choices skip events missing the selected amount or currency.`,
          risk: "high",
          workspace,
          impact: { destination_id, unsettled: preview?.unsettled, sample: preview?.sample },
          preview,
          payload: { destination_id, money, revision: preview?.revision },
        });
        card.how_to_approve = "Preview without confirm. Review the result and repeat the same inputs with revision set to decision_card.payload.revision, confirm=true and CONNECTIONS_MCP_ALLOW_MUTATIONS=1.";
        const blocked = gateMutation(confirm, ctx.allowMutations, card);
        if (blocked) return blocked;
        if (!revision) return { status: "approval_mismatch", message: "Preview without confirm and supply the reviewed revision to apply." };
        try {
          const result = await client.updateDestinationMoney(workspace, destination_id, { money, revision });
          return { status: "executed", decision_id: card.id, result };
        } catch (error) {
          if (error instanceof AdminApiError && error.status === 409) {
            return { status: "invalid", error: "Destination money conflict (HTTP 409). Check unsettled deliveries and review a fresh preview." };
          }
          throw error;
        }
      },
    },
    {
      name: "connections_update_destination_filter",
      description:
        "Propose or apply a partial subscription filter update (`include`, `exclude`, `when` Filter AST/DSL; pass null to clear a field) on a destination while preserving omitted filter fields. Returns a Decision Card proposal with before/after filters unless confirm=true and CONNECTIONS_MCP_ALLOW_MUTATIONS=1.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        destination_id: UuidRef,
        include: z.array(z.string().min(1).max(128)).nullable().optional(),
        exclude: z.array(z.string().min(1).max(128)).nullable().optional(),
        when: FilterArgSchema.nullable().optional().describe("Subscription filter DSL expression or AST (or null to clear)"),
        enabled: z.boolean().optional(),
        confirm: z.boolean().optional().default(false),
      }),
      annotations: WRITE_API,
      async execute(input, ctx) {
        const hasFilterChange = input.include !== undefined || input.exclude !== undefined || input.when !== undefined;
        if (!hasFilterChange && input.enabled === undefined) {
          return { status: "invalid", error: "provide at least one of include, exclude, when, or enabled" };
        }
        let parsedWhen;
        if (input.when !== undefined && input.when !== null) {
          const check = parseFilterArg(input.when);
          if (!check.success) {
            return { status: "invalid", error: check.error.issues[0]?.message ?? "invalid filter" };
          }
          parsedWhen = check.data;
        }
        const client = requireClient(ctx);
        const dests = (await client.listDestinations(input.workspace)) as { id?: string; event_filter?: Record<string, unknown>; enabled?: boolean }[];
        const existing = dests.find((d) => d.id === input.destination_id);
        if (!existing) {
          return { status: "invalid", error: `destination not found: ${input.destination_id}` };
        }
        const beforeFilter = (existing.event_filter && typeof existing.event_filter === "object" ? existing.event_filter : {}) as Record<string, unknown>;
        const afterFilter: Record<string, unknown> = { ...beforeFilter };
        if (input.include !== undefined) {
          if (input.include === null) delete afterFilter.include;
          else afterFilter.include = input.include;
        }
        if (input.exclude !== undefined) {
          if (input.exclude === null) delete afterFilter.exclude;
          else afterFilter.exclude = input.exclude;
        }
        if (input.when !== undefined) {
          if (input.when === null) delete afterFilter.when;
          else afterFilter.when = parsedWhen;
        }
        // Let the server retain its current source list even if an operator changed it since the read.
        const predicates = { ...afterFilter };
        delete predicates.source_ids;
        const patch = {
          ...(hasFilterChange ? { event_filter: predicates } : {}),
          ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
        };
        const card = buildDecisionCard({
          action: "update_destination_filter",
          title: `Update destination filter (${input.destination_id})`,
          summary: parsedWhen
            ? `Apply post-consent subscription filter \`${formatFilterExpression(parsedWhen)}\` to destination ${input.destination_id} (preserving other existing filter rules).`
            : `Update event_filter/enabled settings on destination ${input.destination_id}.`,
          risk: input.enabled === true ? "medium" : "low",
          workspace: input.workspace,
          impact: {
            destination_id: input.destination_id,
            ...(parsedWhen ? { canonical_when: formatFilterExpression(parsedWhen) } : {}),
            ...(input.when === null ? { cleared_when: true } : {}),
            ...(Array.isArray(afterFilter.include) ? { include_count: afterFilter.include.length } : {}),
            ...(Array.isArray(afterFilter.exclude) ? { exclude_count: afterFilter.exclude.length } : {}),
            ...(input.enabled !== undefined ? { enabled: input.enabled } : {}),
          },
          preview: {
            before_filter: beforeFilter,
            after_filter: afterFilter,
            ...(input.enabled !== undefined ? { before_enabled: existing.enabled, after_enabled: input.enabled } : {}),
          },
          payload: patch,
        });
        const blocked = gateMutation(input.confirm, ctx.allowMutations, card);
        if (blocked) return blocked;
        const updated = await client.patchDestination(input.workspace, input.destination_id, patch);
        return { status: "executed", decision_id: card.id, destination: updated };
      },
    },
    {
      name: "connections_create_retl_sync",
      description:
        "Validate and propose (or create) a read-only Reverse ETL SQL diff sync. Returns a Decision Card proposal unless confirm=true and CONNECTIONS_MCP_ALLOW_MUTATIONS=1.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        name: z.string().min(1).max(128),
        enabled: z.boolean().optional().default(false),
        driver: RetlDriver,
        connection_ref: z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/),
        query_sql: z.string().min(1).max(16_384),
        primary_key_column: z.string().min(1).max(128),
        event_name: EventName.optional().default("identify"),
        event_type: z.enum(["track", "identify", "group"]).optional().default("identify"),
        sync_mode: z.enum(["upsert", "insert_only", "diff"]).optional().default("upsert"),
        removed_event_name: EventName.nullable().optional(),
        column_mapping: z.record(z.string(), z.unknown()).optional().default({}),
        default_consent_scope: ConsentScope.optional().default("unknown"),
        schedule_minutes: z.number().int().min(1).max(10_080).nullable().optional(),
        confirm: z.boolean().optional().default(false),
      }),
      annotations: WRITE_API,
      async execute(input, ctx) {
        const sqlCheck = validateRetlSql(input.query_sql, input.driver);
        if (!sqlCheck.ok) {
          return { status: "invalid", error: sqlCheck.error };
        }
        if (input.sync_mode === "diff" && !input.removed_event_name) {
          return { status: "invalid", error: "diff mode requires removed_event_name" };
        }
        const { workspace, confirm, ...payload } = input;
        const card = buildDecisionCard({
          action: "create_retl_sync",
          title: `Create Reverse ETL sync "${input.name}"`,
          summary: `Create ${input.driver} ${input.sync_mode} Reverse ETL sync "${input.name}" emitting ${input.event_type}/${input.event_name} (default consent: ${input.default_consent_scope}).`,
          risk: input.default_consent_scope === "marketing" ? "high" : "medium",
          workspace,
          impact: {
            driver: input.driver,
            connection_ref: input.connection_ref,
            sync_mode: input.sync_mode,
            default_consent_scope: input.default_consent_scope,
            enabled: input.enabled,
          },
          payload,
        });
        const blocked = gateMutation(confirm, ctx.allowMutations, card);
        if (blocked) return blocked;
        const created = await requireClient(ctx).createRetlSync(workspace, payload);
        return { status: "executed", decision_id: card.id, sync: created };
      },
    },
    {
      name: "connections_propose_retl_draft",
      description: "Submit a schedule change for an enabled test Klaviyo warehouse sync. Requires confirmation and mutation permission. Another operator reviews the draft.",
      inputSchema: RetlDraftSubmit,
      annotations: WRITE_API,
      async execute({ workspace, sync_id, confirm, ...proposal }: z.infer<typeof RetlDraftSubmit>, ctx) {
        const card = buildDecisionCard({
          action: "propose_retl_draft",
          title: "Submit a test sync schedule for review",
          summary: "Save a draft for another operator. The current schedule stays in effect.",
          risk: "low",
          workspace,
          impact: { sync_id, test_only: true, schedule_minutes: proposal.schedule_minutes, changes_schedule: false },
          payload: { sync_id, ...proposal },
        });
        const blocked = gateMutation(confirm, ctx.allowMutations, card);
        if (blocked) return blocked;
        const draft = await requireClient(ctx).proposeRetlDraft(workspace, sync_id, proposal);
        return { status: "executed", decision_id: card.id, draft };
      },
    },
    {
      name: "connections_propose_retl_query",
      description: "Submit a read-only model SQL change for an enabled test Klaviyo sync. Requires confirmation, mutation permission and independent review. Do not include secrets or customer data.",
      inputSchema: RetlQuerySubmit,
      annotations: WRITE_API,
      async execute({ workspace, sync_id, confirm, ...proposal }: z.infer<typeof RetlQuerySubmit>, ctx) {
        const query_sha256 = queryDigest(proposal.query_sql);
        const card = buildDecisionCard({
          action: "propose_retl_query",
          title: "Submit model SQL for review",
          summary: "Check the proposed query against the test warehouse. A different operator must approve it before it takes effect.",
          risk: "medium",
          workspace,
          impact: { sync_id, test_only: true, changes_query: false, query_sha256 },
          payload: { sync_id, revision: proposal.revision, query_sha256 },
        });
        const blocked = gateMutation(confirm, ctx.allowMutations, card);
        if (blocked) return blocked;
        const draft = await requireClient(ctx).proposeRetlDraft(workspace, sync_id, proposal);
        return { status: "executed", decision_id: card.id, draft };
      },
    },
    {
      name: "connections_propose_retl_mapping",
      description: "Submit one optional Klaviyo profile field mapping for review on an enabled test sync. A null column removes the mapping. Requires confirmation and mutation permission.",
      inputSchema: RetlMappingSubmit,
      annotations: WRITE_API,
      async execute({ workspace, sync_id, revision, confirm, ...mapping_change }: z.infer<typeof RetlMappingSubmit>, ctx) {
        const proposal = { revision, mapping_change };
        const card = buildDecisionCard({
          action: "propose_retl_mapping",
          title: `Submit a ${mapping_change.field} mapping change for review`,
          summary: mapping_change.column === null
            ? "Propose omitting this field from future runs. Existing Klaviyo values remain."
            : `Check ${mapping_change.column} against the saved warehouse query. A second operator must approve the change.`,
          risk: "medium",
          workspace,
          impact: { sync_id, test_only: true, mapping_change, changes_mapping: false },
          payload: { sync_id, ...proposal },
        });
        const blocked = gateMutation(confirm, ctx.allowMutations, card);
        if (blocked) return blocked;
        const draft = await requireClient(ctx).proposeRetlDraft(workspace, sync_id, proposal);
        return { status: "executed", decision_id: card.id, draft };
      },
    },
    {
      name: "connections_submit_retl_promotion",
      description: "Submit the previewed change for independent approval on the target test sync. Repeat the promotion, local column if applicable and preview_version. Requires confirmation and mutation permission.",
      inputSchema: RetlSubmitPromotion,
      annotations: WRITE_API,
      async execute({ workspace, sync_id, confirm, ...request }: z.infer<typeof RetlSubmitPromotion>, ctx) {
        const card = buildDecisionCard({
          action: "submit_retl_promotion",
          title: "Submit a change for review on the target sync",
          summary: "Create a pending draft using the target's local configuration. A second operator must approve it before it takes effect.",
          risk: "medium",
          workspace,
          impact: { sync_id, test_only: true, changes_schedule: false, changes_mapping: false },
          payload: { sync_id, ...request },
        });
        const blocked = gateMutation(confirm, ctx.allowMutations, card);
        if (blocked) return blocked;
        const draft = await requireClient(ctx).proposeRetlDraft(workspace, sync_id, request);
        return { status: "executed", decision_id: card.id, draft };
      },
    },
    draftDecision("approve"),
    draftDecision("reject"),
    draftDecision("withdraw"),
    {
      name: "connections_cancel_retl_run",
      description: "Propose cancelling one test sync run during its warehouse read. Execution requires confirmation and mutation permission. Check warehouse_stop with connections_get_retl_run to verify the query stopped.",
      inputSchema: RetlCancel,
      annotations: { ...WRITE_API, idempotentHint: true },
      async execute({ workspace, sync_id, run_id, confirm }: z.infer<typeof RetlCancel>, ctx) {
        const card = buildDecisionCard({
          action: "cancel_retl_run",
          title: "Cancel this test warehouse run",
          summary: "Discard this read before changes apply and try to stop the warehouse query. The query may finish. The schedule and checkpoint stay in place.",
          risk: "medium",
          workspace,
          impact: { required_phase: "reading", test_only: true },
          payload: { sync_id, run_id },
        });
        const blocked = gateMutation(confirm, ctx.allowMutations, card);
        if (blocked) return blocked;
        const run = await requireClient(ctx).cancelRetlRun(workspace, sync_id, run_id);
        return { status: "executed", decision_id: card.id, run };
      },
    },
    {
      name: "connections_run_retl_sync",
      description:
        "Preview and propose (or execute live) a Reverse ETL sync run. When confirm=false, automatically runs a dry-run diff preview and embeds exact change counts in the Decision Card.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        sync_id: UuidRef,
        max_rows: z.number().int().min(1).max(50_000).optional(),
        confirm: z.boolean().optional().default(false),
      }),
      annotations: WRITE_API,
      async execute(input, ctx) {
        const client = requireClient(ctx);
        const needPreview = input.confirm !== true || !ctx.allowMutations;
        const preview = needPreview
          ? ((await client.runRetlSync(input.workspace, input.sync_id, {
              dry_run: true,
              ...(input.max_rows !== undefined ? { max_rows: input.max_rows } : {}),
            })) as Record<string, unknown>)
          : undefined;
        const eventsToEmit = typeof preview?.events_emitted === "number" ? preview.events_emitted : undefined;
        const card = buildDecisionCard({
          action: "run_retl_sync",
          title: `Run Reverse ETL sync (${input.sync_id})`,
          summary:
            eventsToEmit !== undefined
              ? `Live run will emit ${eventsToEmit} server events (added: ${preview?.added ?? 0}, updated: ${preview?.updated ?? 0}, removed: ${preview?.removed ?? 0}, unchanged: ${preview?.unchanged ?? 0}).`
              : `Execute live Reverse ETL sync ${input.sync_id}.`,
          risk: eventsToEmit !== undefined && eventsToEmit > 1000 ? "high" : "medium",
          workspace: input.workspace,
          impact: {
            sync_id: input.sync_id,
            ...(input.max_rows !== undefined ? { max_rows: input.max_rows } : {}),
            ...(eventsToEmit !== undefined ? { events_to_emit: eventsToEmit } : {}),
          },
          ...(preview ? { preview } : {}),
          payload: { dry_run: false, ...(input.max_rows !== undefined ? { max_rows: input.max_rows } : {}) },
        });
        const blocked = gateMutation(input.confirm, ctx.allowMutations, card);
        if (blocked) return blocked;
        const res = await client.runRetlSync(input.workspace, input.sync_id, {
          dry_run: false,
          ...(input.max_rows !== undefined ? { max_rows: input.max_rows } : {}),
        });
        return { status: "executed", decision_id: card.id, result: res };
      },
    },
    {
      name: "connections_replay_destination",
      description:
        "Propose or execute a time-bounded delivery replay on a destination (`mode: failed` or `all`). Returns a Decision Card proposal unless confirm=true and CONNECTIONS_MCP_ALLOW_MUTATIONS=1.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        destination_id: UuidRef,
        from: z.iso.datetime({ offset: true }).describe("Inclusive ISO-8601 start timestamp with timezone offset"),
        to: z.iso.datetime({ offset: true }).describe("Inclusive ISO-8601 end timestamp with timezone offset"),
        mode: z.enum(["failed", "all"]).optional().default("failed"),
        confirm: z.boolean().optional().default(false),
      }),
      annotations: WRITE_API,
      async execute(input, ctx) {
        const body = { from: input.from, to: input.to, mode: input.mode };
        const card = buildDecisionCard({
          action: "replay_destination",
          title: `Replay ${input.mode} deliveries (${input.destination_id})`,
          summary: `Re-queue ${input.mode} deliveries for destination ${input.destination_id} between ${input.from} and ${input.to}.`,
          risk: input.mode === "all" ? "high" : "medium",
          workspace: input.workspace,
          impact: { destination_id: input.destination_id, ...body },
          payload: body,
        });
        const blocked = gateMutation(input.confirm, ctx.allowMutations, card);
        if (blocked) return blocked;
        const res = await requireClient(ctx).replayDestination(input.workspace, input.destination_id, body);
        return { status: "executed", decision_id: card.id, result: res };
      },
    },

    // ---- Optional Composable CDP Read & Dry-Run Tools ----
    {
      name: "cdp_list_profiles",
      description:
        "List privacy-filtered CDP profiles in a workspace with optional search, saved audience filter, limit, and offset.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        search: z.string().min(1).max(128).optional().describe("Optional identity or attribute search term"),
        audience_id: UuidRef.optional().describe("Filter to profiles currently belonging to a saved audience UUID"),
        limit: z.number().int().min(1).max(200).optional(),
        offset: z.number().int().min(0).optional(),
      }),
      annotations: READ_API,
      async execute(input, ctx) {
        const { workspace, ...query } = input;
        return requireClient(ctx).listCdpProfiles(workspace, query);
      },
    },
    {
      name: "cdp_klaviyo_membership",
      description: "Read the configured Klaviyo list and compare its profile counts with one audience sync. Other members may belong to unrelated sources. This does not change membership or verify marketing consent.",
      inputSchema: CohortSyncRef,
      annotations: READ_API,
      async execute({ workspace, sync_id }: z.infer<typeof CohortSyncRef>, ctx) {
        return requireClient(ctx).klaviyoMembership(workspace, sync_id);
      },
    },
    {
      name: "cdp_klaviyo_subscriptions",
      description: "Compare email and SMS marketing consent with an isolated Klaviyo test receiver. No live requests.",
      inputSchema: SubscriptionRef,
      annotations: READ_API,
      async execute({ workspace, profile_id }: z.infer<typeof SubscriptionRef>, ctx) {
        return requireClient(ctx).klaviyoSubscriptions(workspace, profile_id);
      },
    },
    {
      name: "cdp_test_klaviyo_subscription",
      description: "Rehearse one reviewed change on a test receiver. Check status again after a pending or uncertain result.",
      inputSchema: SubscriptionInput,
      annotations: WRITE_API,
      async execute(input: z.infer<typeof SubscriptionInput>, ctx) {
        const client = requireClient(ctx);
        const { workspace, profile_id, channel, action, revision } = input;
        const name = "cdp_test_klaviyo_subscription";
        const digest = client.approvalDigest(name, { workspace, profile_id, channel, action, revision });
        const card = buildDecisionCard({
          action: name, title: "Review a Klaviyo test subscription",
          summary: `Rehearse ${action} for ${channel} marketing on an isolated receiver. Local consent stays unchanged.`,
          risk: "medium", workspace,
          impact: { test_only: true, profile_id, channel, action },
          payload: { digest },
        });
        const blocked = gateComposableMutation(input, ctx, card);
        if (blocked) return blocked;
        const result = await client.klaviyoSubscriptions(workspace, profile_id, { channel, action, revision });
        const selected = result.channels.find(row => row.channel === channel);
        if (!selected || selected.state === "ready" || selected.action !== null) {
          throw new Error("Test action not confirmed. Read the subscription status before continuing.");
        }
        return { status: selected.state, decision_id: card.id, result };
      },
    },
    {
      name: "cdp_get_profile",
      description:
        "Fetch a complete privacy-filtered Profile 360 view (attributes, computed traits, audience memberships, linked identities, channel endpoints, consent ledger, recent events, orders, merges, and active journey runs).",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        profile_id: UuidRef.describe("Profile UUID"),
      }),
      annotations: READ_API,
      async execute(input, ctx) {
        return requireClient(ctx).getCdpProfile(input.workspace, input.profile_id);
      },
    },
    {
      name: "cdp_list_lists",
      description: "List static CDP lists in a workspace.",
      inputSchema: z.strictObject({ workspace: WorkspaceRef }),
      annotations: READ_API,
      async execute(input, ctx) {
        return redactCdpResult(await requireClient(ctx).listCdpLists(input.workspace));
      },
    },
    {
      name: "cdp_get_list",
      description: "Read one static CDP list definition without its membership.",
      inputSchema: ListRef,
      annotations: READ_API,
      async execute(input, ctx) {
        return redactCdpResult(await requireClient(ctx).getCdpList(input.workspace, input.list_id));
      },
    },
    {
      name: "cdp_list_members",
      description: "Read the profile IDs in one static CDP list.",
      inputSchema: ListRead,
      annotations: READ_API,
      async execute(input, ctx) {
        return redactCdpResult(await requireClient(ctx).listCdpListMembers(input.workspace, input.list_id, input.context));
      },
    },
    {
      name: "cdp_resolve_list",
      description: "Resolve the current profile IDs for a static CDP list.",
      inputSchema: ListRead,
      annotations: READ_API,
      async execute(input, ctx) {
        return redactCdpResult(await requireClient(ctx).resolveCdpList(input.workspace, input.list_id, input.context));
      },
    },
    {
      name: "cdp_resolve_audiences",
      description: "Resolve the union of included static lists and dynamic audiences, then subtract exclusions.",
      inputSchema: z.strictObject({
        workspace: WorkspaceRef,
        context: CdpUseContext.optional(),
        include_audience_ids: ListSelector,
        exclude_audience_ids: ListSelector,
        include_list_ids: ListSelector,
        exclude_list_ids: ListSelector,
      }),
      annotations: READ_API,
      async execute({ workspace, ...selectors }, ctx) {
        return redactCdpResult(await requireClient(ctx).resolveCdpAudiences(workspace, selectors));
      },
    },
    listWrite("cdp_create_list", "Create a static CDP list",
      z.strictObject({ workspace: WorkspaceRef, name: ListName, description: ListDescription, ...v11Confirmation }),
      (client, { workspace, name, description }) => client.createCdpList(workspace, { name, description })),
    listWrite("cdp_update_list", "Update static list metadata",
      ListRef.extend({ name: ListName.optional(), description: ListDescription, ...v11Confirmation })
        .refine(input => input.name !== undefined || input.description !== undefined, "Provide a name or description"),
      (client, { workspace, list_id, name, description }) => client.updateCdpList(workspace, list_id, { name, description })),
    listWrite("cdp_delete_list", "Delete a static CDP list and its memberships",
      ListRef.extend(v11Confirmation),
      (client, { workspace, list_id }) => client.deleteCdpList(workspace, list_id), DELETE_API),
    listWrite("cdp_add_list_members", "Add profiles to a static CDP list", MemberChange,
      (client, { workspace, list_id, profile_ids }) => client.changeCdpListMembers(workspace, list_id, "add", profile_ids)),
    listWrite("cdp_remove_list_members", "Remove profiles from a static CDP list", MemberChange,
      (client, { workspace, list_id, profile_ids }) => client.changeCdpListMembers(workspace, list_id, "remove", profile_ids), DELETE_API),
    {
      name: "cdp_list_audiences",
      description: "List all saved Composable CDP audiences and their AudienceIR definitions in a workspace.",
      inputSchema: z.object({ workspace: WorkspaceRef }),
      annotations: READ_API,
      async execute(input, ctx) {
        return requireClient(ctx).listCdpAudiences(input.workspace);
      },
    },
    {
      name: "cdp_explain_audience",
      description:
        "Run a live clause-by-clause AudienceIR qualification audit explaining exactly why a specific profile qualifies or fails to qualify for a saved audience.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        audience_id: UuidRef.describe("Saved audience UUID"),
        profile_id: UuidRef.describe("Profile UUID to explain"),
      }),
      annotations: READ_API,
      async execute(input, ctx) {
        return requireClient(ctx).explainCdpAudience(input.workspace, input.audience_id, input.profile_id);
      },
    },
    {
      name: "cdp_compile_audience",
      description:
        "Dry-run compile an AudienceIR segment against Postgres 18 or ClickHouse through the 5-level Privacy Firewall without storing or syncing anything.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        ir: z.record(z.string(), z.unknown()).describe("AudienceIR JSON definition (version: audience-ir/1)"),
        driver: z.enum(["postgres", "clickhouse"]).optional().default("postgres"),
        context: z.enum(["internal_personalization", "external_sync"]).optional().default("internal_personalization"),
      }),
      annotations: READ_API,
      async execute(input, ctx) {
        return requireClient(ctx).compileCdpAudience(input.workspace, {
          ir: input.ir,
          dialect: input.driver,
          context: input.context,
        });
      },
    },
    {
      name: "cdp_list_journeys",
      description: "List all Composable CDP Journeys, their lifecycle status, active version, and per-node execution modes.",
      inputSchema: z.object({ workspace: WorkspaceRef }),
      annotations: READ_API,
      async execute(input, ctx) {
        return requireClient(ctx).listCdpJourneys(input.workspace);
      },
    },
    {
      name: "cdp_list_journey_runs",
      description: "Inspect recent or active execution runs for a Journey with optional status filter.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        journey_id: UuidRef.describe("Journey UUID"),
        status: z
          .enum(["running", "waiting_time", "waiting_event", "waiting_delivery", "awaiting_review", "exited", "completed", "failed"])
          .optional(),
        limit: z.number().int().min(1).max(200).optional(),
      }),
      annotations: READ_API,
      async execute(input, ctx) {
        const { workspace, journey_id, ...query } = input;
        return requireClient(ctx).listCdpJourneyRuns(workspace, journey_id, query);
      },
    },
    {
      name: "cdp_simulate_journey",
      description:
        "Run a zero-send 30-day virtual-clock Dry-Run Simulation of a JourneyGraph against synthetic profiles to inspect tile arrivals, exit rules, holdouts, and messages that would send.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        graph: z.record(z.string(), z.unknown()).describe("JourneyGraph JSON"),
        profiles: z.array(z.record(z.string(), z.unknown())).min(1).max(100).describe("Synthetic SimulationProfile records"),
        horizon_sec: z.number().int().min(60).max(31_536_000).optional(),
        node_statuses: z.record(z.string(), z.enum(["draft", "manual", "live", "disabled"])).optional(),
      }),
      annotations: READ_API,
      async execute(input, ctx) {
        const { workspace, ...body } = input;
        return requireClient(ctx).simulateCdpJourney(workspace, body);
      },
    },

    {
      name: "connections_get_tracking_plan", description: "Read the workspace tracking plans and their current enforcement configuration.",
      inputSchema: z.object({ workspace: WorkspaceRef }), annotations: READ_API,
      async execute(input, ctx) { return requireClient(ctx).getTrackingPlan(input.workspace); },
    },
    {
      name: "connections_list_contract_violations", description: "Read recent redacted tracking plan violations for the workspace.",
      inputSchema: z.object({ workspace: WorkspaceRef }), annotations: READ_API,
      async execute(input, ctx) { return requireClient(ctx).listContractViolations(input.workspace); },
    },
    {
      name: "cdp_get_data_graph", description: "Read the workspace data graph, including the default graph when none is saved.",
      inputSchema: z.object({ workspace: WorkspaceRef }), annotations: READ_API,
      async execute(input, ctx) { return requireClient(ctx).getCdpDataGraph(input.workspace); },
    },
    {
      name: "cdp_get_idr_policy", description: "Read the workspace identity resolution policy and cardinality limits.",
      inputSchema: z.object({ workspace: WorkspaceRef }), annotations: READ_API,
      async execute(input, ctx) { return requireClient(ctx).getCdpIdrPolicy(input.workspace); },
    },
    {
      name: "cdp_list_idr_conflicts", description: "Read redacted workspace identity resolution conflicts.",
      inputSchema: z.object({ workspace: WorkspaceRef }), annotations: READ_API,
      async execute(input, ctx) { return requireClient(ctx).listCdpIdrConflicts(input.workspace); },
    },
    {
      name: "cdp_list_accounts", description: "List workspace account graph profiles.",
      inputSchema: z.object({ workspace: WorkspaceRef }), annotations: READ_API,
      async execute(input, ctx) { return requireClient(ctx).listCdpAccounts(input.workspace); },
    },
    {
      name: "cdp_get_account", description: "Read an account profile and its workspace memberships.",
      inputSchema: z.object({ workspace: WorkspaceRef, account_id: UuidRef }), annotations: READ_API,
      async execute(input, ctx) { return requireClient(ctx).getCdpAccount(input.workspace, input.account_id); },
    },
    {
      name: "connections_put_tracking_plan", description: "Propose or update a workspace tracking plan. Execution requires the reviewed digest, confirmation, and enabled mutations.",
      inputSchema: z.object({ workspace: WorkspaceRef, name: z.string().min(1), status: z.enum(["draft", "active", "disabled"]), enforcement_mode: z.enum(["observe", "quarantine", "drop"]), rules_json: z.record(z.string(), z.unknown()), confirm: z.boolean().optional().default(false), approval_digest: z.string().regex(/^[a-f0-9]{64}$/).optional() }), annotations: WRITE_API,
      async execute(input, ctx) {
        const { confirm: _confirm, approval_digest: _approvalDigest, ...approvedInput } = input;
        const digest = requireClient(ctx).approvalDigest("connections_put_tracking_plan", approvedInput);
        const card = buildDecisionCard({ action: "connections_put_tracking_plan", title: "Update tracking plan", summary: "Update the workspace tracking plan.", risk: "high", workspace: input.workspace, impact: {}, payload: { digest } });
        const blocked = gateComposableMutation(input, ctx, card); if (blocked) return blocked;
        const { workspace, ...body } = approvedInput;
        return { status: "executed", decision_id: card.id, result: await requireClient(ctx).putTrackingPlan(workspace, body) };
      },
    },
    {
      name: "cdp_put_data_graph", description: "Propose or replace the workspace data graph. Execution requires the reviewed digest, confirmation, and enabled mutations.",
      inputSchema: z.object({ workspace: WorkspaceRef, graph: z.record(z.string(), z.unknown()), confirm: z.boolean().optional().default(false), approval_digest: z.string().regex(/^[a-f0-9]{64}$/).optional() }), annotations: WRITE_API,
      async execute(input, ctx) {
        const { confirm: _confirm, approval_digest: _approvalDigest, ...approvedInput } = input;
        const digest = requireClient(ctx).approvalDigest("cdp_put_data_graph", approvedInput);
        const card = buildDecisionCard({ action: "cdp_put_data_graph", title: "Update data graph", summary: "Update the workspace data graph.", risk: "high", workspace: input.workspace, impact: {}, payload: { digest } });
        const blocked = gateComposableMutation(input, ctx, card); if (blocked) return blocked;
        return { status: "executed", decision_id: card.id, result: await requireClient(ctx).putCdpDataGraph(input.workspace, input.graph) };
      },
    },
    {
      name: "cdp_put_idr_policy", description: "Propose or update workspace identity resolution settings. Execution requires the reviewed digest, confirmation, and enabled mutations.",
      inputSchema: z.object({ workspace: WorkspaceRef, policy: z.record(z.string(), z.unknown()), confirm: z.boolean().optional().default(false), approval_digest: z.string().regex(/^[a-f0-9]{64}$/).optional() }), annotations: WRITE_API,
      async execute(input, ctx) {
        const { confirm: _confirm, approval_digest: _approvalDigest, ...approvedInput } = input;
        const digest = requireClient(ctx).approvalDigest("cdp_put_idr_policy", approvedInput);
        const card = buildDecisionCard({ action: "cdp_put_idr_policy", title: "Update identity policy", summary: "Update the workspace identity policy.", risk: "high", workspace: input.workspace, impact: {}, payload: { digest } });
        const blocked = gateComposableMutation(input, ctx, card); if (blocked) return blocked;
        return { status: "executed", decision_id: card.id, result: await requireClient(ctx).putCdpIdrPolicy(input.workspace, input.policy) };
      },
    },
    {
      name: "cdp_split_profile", description: "Propose or detach an identity from a profile. A reason, reviewed digest, confirmation, and enabled mutations are required.",
      inputSchema: z.object({ workspace: WorkspaceRef, profile_id: UuidRef, id_type: z.string().min(1), id_value_norm: z.string().min(1), reason: z.string().trim().min(1), confirm: z.boolean().optional().default(false), approval_digest: z.string().regex(/^[a-f0-9]{64}$/).optional() }), annotations: WRITE_API,
      async execute(input, ctx) {
        const { confirm: _confirm, approval_digest: _approvalDigest, ...approvedInput } = input;
        const digest = requireClient(ctx).approvalDigest("cdp_split_profile", approvedInput);
        const card = buildDecisionCard({ action: "cdp_split_profile", title: "Split profile identity", summary: "Split an identity from a profile.", risk: "high", workspace: input.workspace, impact: {}, payload: { digest } });
        const blocked = gateComposableMutation(input, ctx, card); if (blocked) return blocked;
        const { workspace, profile_id, ...body } = approvedInput;
        return { status: "executed", decision_id: card.id, result: await requireClient(ctx).splitCdpProfile(workspace, profile_id, body) };
      },
    },

    ...([ ["cdp_list_traits", "traits"], ["cdp_list_audience_syncs", "audience-syncs"], ["cdp_list_cohort_outbox", "cohort-outbox"] ] as const).map(([name, resource]) => ({
      name, description: `Read workspace ${resource}.`, inputSchema: z.object({ workspace: WorkspaceRef }), annotations: READ_API,
      async execute(input: { workspace: string }, ctx: ToolContext) { return redactCdpResult(await requireClient(ctx).cdpV11b(input.workspace, "GET", [resource])); },
    })),
    ...([
      { name: "cdp_upsert_trait", resource: "traits", method: "POST", schema: { key: TraitKey, name: z.string().min(1), source_kind: z.enum(["events", "data_graph"]), event_name: z.string().optional(), entity_name: z.string().optional(), property_path: z.string().optional(), aggregation: z.enum(["count", "sum", "avg", "min", "max", "first", "last", "most_frequent", "exists"]), window: z.enum(["7d", "30d", "90d", "365d", "lifetime"]), filter_json: v11Record.optional(), enabled: z.boolean().optional() } },
      { name: "cdp_delete_trait", resource: "traits", method: "DELETE", idField: "key", schema: { key: TraitKey } },
      { name: "cdp_compute_traits", resource: "traits", method: "POST", suffix: "compute", result: TraitComputeSummary, schema: { asOf: z.iso.datetime().optional() } },
      { name: "cdp_compute_scores", resource: "scores", method: "POST", suffix: "compute", result: ScoreComputeSummary, schema: { asOf: z.string().optional(), timezone: z.string().optional(), currency: z.string().regex(/^[A-Z]{3}$/).optional() } },
      { name: "cdp_create_audience_sync", resource: "audience-syncs", method: "POST", result: SyncSummary, schema: { audience_id: UuidRef, name: z.string().min(1), destination_type: z.enum(["meta_custom_audience", "google_customer_match", "tiktok_custom_audience", "pinterest_audience", "snapchat_audience", "linkedin_matched_audience", "hubspot_list", "salesforce_campaign", "klaviyo_list", "signed_webhook"]), config: v11Record, credentials: z.record(z.string(), z.string()), schedule_minutes: z.number().int().positive().optional(), enabled: z.boolean().optional() } },
      { name: "cdp_patch_audience_sync", resource: "audience-syncs", method: "PATCH", idField: "sync_id", result: SyncSummary, schema: { sync_id: UuidRef, name: z.string().optional(), credentials: z.record(z.string(), z.string()).optional(), schedule_minutes: z.number().int().positive().optional(), enabled: z.boolean().optional() } },
      { name: "cdp_delete_audience_sync", resource: "audience-syncs", method: "DELETE", idField: "sync_id", schema: { sync_id: UuidRef } },
      { name: "cdp_run_audience_sync", resource: "audience-syncs", method: "POST", idField: "sync_id", suffix: "run", result: CohortRunSummary, schema: { sync_id: UuidRef } },
    ] as const).map((spec) => ({
      name: spec.name, description: `Propose or execute ${spec.name}; requires confirmation and the exact reviewed digest.`,
      inputSchema: z.object({ workspace: WorkspaceRef, ...spec.schema, ...v11Confirmation }), annotations: spec.method === "DELETE" ? DELETE_API : WRITE_API,
      async execute(input: Record<string, unknown> & { workspace: string; confirm?: boolean; approval_digest?: string }, ctx: ToolContext) {
        const { confirm: _confirm, approval_digest: _approval, ...approved } = input;
        const digest = requireClient(ctx).approvalDigest(spec.name, approved);
        const card = buildDecisionCard({ action: spec.name, title: "CDP mutation", summary: `Execute ${spec.name}.`, risk: "high", workspace: input.workspace, impact: {}, payload: { digest } });
        const blocked = gateComposableMutation(input, ctx, card); if (blocked) return blocked;
        const { workspace, ...body } = approved;
        const path: string[] = [spec.resource];
        if ("idField" in spec) { path.push(String(body[spec.idField])); delete body[spec.idField]; }
        if ("suffix" in spec) path.push(spec.suffix);
        const response = await requireClient(ctx).cdpV11b(workspace, spec.method, path, spec.method === "DELETE" ? undefined : body);
        const summary = "result" in spec ? spec.result.safeParse(response) : undefined;
        const result = summary?.success ? Object.fromEntries(Object.entries(summary.data).filter(([, value]) => value !== undefined)) : {};
        return { status: "executed", decision_id: card.id, ...(Object.keys(result).length ? { result } : {}) };
      },
    })),

    // ---- Optional Composable CDP Approval-Gated Write Tools ----
    {
      name: "cdp_create_audience",
      description:
        "Propose or create a saved AudienceIR segment in a workspace. Returns a Decision Card proposal unless confirm=true and CONNECTIONS_MCP_ALLOW_MUTATIONS=1.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        name: z.string().min(1).max(128),
        description: z.string().max(1024).optional(),
        ir: z.record(z.string(), z.unknown()).describe("AudienceIR JSON definition (version: audience-ir/1)"),
        confirm: z.boolean().optional().default(false),
      }),
      annotations: WRITE_API,
      async execute(input, ctx) {
        const { workspace, confirm, ...payload } = input;
        const card = buildDecisionCard({
          action: "cdp_create_audience",
          title: `Create CDP audience "${input.name}"`,
          summary: `Save AudienceIR definition "${input.name}" in workspace ${workspace}.`,
          risk: "low",
          workspace,
          impact: { name: input.name },
          payload,
        });
        const blocked = gateMutation(confirm, ctx.allowMutations, card);
        if (blocked) return blocked;
        const audience = await requireClient(ctx).createCdpAudience(workspace, payload);
        return { status: "executed", decision_id: card.id, audience };
      },
    },
    {
      name: "cdp_create_journey",
      description:
        "Propose or create a CDP Journey with versioned JourneyGraph and optional initial status/node statuses. Returns a Decision Card proposal unless confirm=true and CONNECTIONS_MCP_ALLOW_MUTATIONS=1.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        name: z.string().min(1).max(128),
        status: z.enum(["draft", "active", "paused", "archived"]).optional().default("draft"),
        graph: z.record(z.string(), z.unknown()).describe("JourneyGraph JSON"),
        node_statuses: z.record(z.string(), z.enum(["draft", "manual", "live", "disabled"])).optional(),
        confirm: z.boolean().optional().default(false),
      }),
      annotations: WRITE_API,
      async execute(input, ctx) {
        const { workspace, confirm, ...payload } = input;
        const card = buildDecisionCard({
          action: "cdp_create_journey",
          title: `Create CDP journey "${input.name}" (${payload.status})`,
          summary: `Create Journey "${input.name}" in status=${payload.status} in workspace ${workspace}.`,
          risk: payload.status === "active" ? "high" : "low",
          workspace,
          impact: { name: input.name, status: payload.status },
          payload,
        });
        const blocked = gateMutation(confirm, ctx.allowMutations, card);
        if (blocked) return blocked;
        const journey = await requireClient(ctx).createCdpJourney(workspace, payload);
        return { status: "executed", decision_id: card.id, journey };
      },
    },
    {
      name: "cdp_set_journey_node_status",
      description:
        "Propose or change a Journey tile's execution mode (`draft | manual | live | disabled`). Moving a node to `live` is marked high-risk and requires human approval.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        journey_id: UuidRef,
        node_id: z.string().regex(SAFE_SEGMENT_RE, "Invalid node_id"),
        status: z.enum(["draft", "manual", "live", "disabled"]),
        confirm: z.boolean().optional().default(false),
      }),
      annotations: WRITE_API,
      async execute(input, ctx) {
        const card = buildDecisionCard({
          action: "cdp_set_journey_node_status",
          title: `Set journey node "${input.node_id}" -> ${input.status}`,
          summary: `Change node ${input.node_id} on journey ${input.journey_id} to mode=${input.status}.`,
          risk: input.status === "live" ? "high" : "medium",
          workspace: input.workspace,
          impact: { journey_id: input.journey_id, node_id: input.node_id, status: input.status },
          payload: { status: input.status },
        });
        const blocked = gateMutation(input.confirm, ctx.allowMutations, card);
        if (blocked) return blocked;
        const result = await requireClient(ctx).setCdpJourneyNodeStatus(
          input.workspace,
          input.journey_id,
          input.node_id,
          input.status,
        );
        return { status: "executed", decision_id: card.id, result };
      },
    },
    {
      name: "cdp_materialize",
      description:
        "Propose or execute set-based SQL computed traits and saved audience materialization (optionally emitting `audience_entered`/`audience_exited` cohort diff events).",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        emit_cohort_events: z.boolean().optional().default(false),
        confirm: z.boolean().optional().default(false),
      }),
      annotations: WRITE_API,
      async execute(input, ctx) {
        const body = { emit_cohort_events: input.emit_cohort_events };
        const card = buildDecisionCard({
          action: "cdp_materialize",
          title: `Materialize CDP traits & audiences (${input.workspace})`,
          summary: `Refresh SQL computed traits and saved audience memberships in workspace ${input.workspace} (emit_cohort_events=${input.emit_cohort_events}).`,
          risk: input.emit_cohort_events ? "medium" : "low",
          workspace: input.workspace,
          impact: body,
          payload: body,
        });
        const blocked = gateMutation(input.confirm, ctx.allowMutations, card);
        if (blocked) return blocked;
        const result = await requireClient(ctx).materializeCdp(input.workspace, body);
        return { status: "executed", decision_id: card.id, result };
      },
    },
    ...CDP_ASSET_KINDS.flatMap(kind => {
      const idField = `${kind}_id`;
      const version = `archway.${kind}/1`;
      const action = `cdp_import_${kind}`;
      const importSchema = z.strictObject({
        workspace: WorkspaceRef,
        asset: z.strictObject({
          schemaVersion: z.literal(version),
          [kind]: z.unknown().describe(`Portable ${kind} definition`),
        }),
        digest: AssetDigest.optional().describe("Optional SHA-256 from the exported asset"),
        dry_run: z.boolean().default(false),
        ...v11Confirmation,
      });
      return [
        {
          name: `cdp_export_${kind}`,
          description: `Export a portable ${version} definition and its canonical SHA-256 digest.`,
          inputSchema: z.strictObject({ workspace: WorkspaceRef, [idField]: z.uuid() }),
          annotations: READ_API,
          async execute(input: { workspace: string } & Record<string, string>, ctx: ToolContext) {
            const response = await requireClient(ctx).exportCdpAsset(input.workspace, kind, input[idField]!);
            const parsed = AssetExport.safeParse(response);
            if (!parsed.success) throw new Error("Invalid asset export response");
            const checked = validateConnectionsAsset(parsed.data.asset);
            if (!checked.valid || checked.normalized.schemaVersion !== version || checked.digest !== parsed.data.digest) {
              throw new Error("Invalid asset export or digest mismatch");
            }
            return { asset: checked.normalized, digest: checked.digest };
          },
        },
        {
          name: action,
          description: `Preview (dry_run=true) or import a ${version} definition by name. Writes require confirmation and the reviewed approval digest.`,
          inputSchema: importSchema,
          annotations: WRITE_API,
          async execute(input: z.output<typeof importSchema>, ctx: ToolContext) {
            const checked = validateConnectionsAsset(input.asset);
            if (!checked.valid || checked.normalized.schemaVersion !== version) return { error: "invalid_asset" };
            if (input.digest !== undefined && checked.digest !== input.digest) return { error: "asset_digest_mismatch" };
            const client = requireClient(ctx);
            const { workspace, dry_run } = input;
            const envelope = { asset: checked.normalized, digest: checked.digest };
            const preview = AssetReceipt.safeParse(await client.importCdpAsset(workspace, kind, { ...envelope, dry_run: true }));
            if (!preview.success || !preview.data.dry_run || preview.data.applied) {
              throw new Error("Invalid asset preview response");
            }
            if (dry_run) return preview.data;

            const { revision, action: change, digest } = preview.data;
            const reviewed = { revision, action: change, digest };
            const card = buildDecisionCard({
              action, title: `Import CDP ${kind}`, risk: "high", workspace,
              summary: `Upsert the ${version} definition by name in workspace ${workspace}.`,
              impact: {
                asset_digest: checked.digest,
                ...(checked.normalized.schemaVersion === "archway.list/1"
                  ? listTarget(preview.data.id, checked.normalized.list.name) : {}),
              },
              preview: reviewed,
              payload: { digest: client.approvalDigest(action, { workspace, ...envelope, reviewed }) },
            });
            const blocked = gateComposableMutation(input, ctx, card);
            if (blocked) return blocked;
            const receipt = AssetReceipt.safeParse(await client.importCdpAsset(workspace, kind, {
              ...envelope, dry_run: false, expected_revision: revision,
            }));
            if (!receipt.success || receipt.data.dry_run || !receipt.data.applied || !receipt.data.id ||
                receipt.data.revision !== revision || receipt.data.action !== change || receipt.data.digest !== digest ||
                (preview.data.id && preview.data.id !== receipt.data.id)) {
              throw new Error("Invalid asset import response");
            }
            return { status: "executed", decision_id: card.id, result: receipt.data };
          },
        },
      ];
    }),
    {
      name: "connections_validate_config",
      description:
        "Validate an archway.connections.config/1 declarative workspace configuration offline for schema conformance, raw secret rejection, read-only SQL safety, SSRF URL safety, and key uniqueness.",
      inputSchema: z.object({
        config: z.record(z.string(), z.unknown()).describe("Declarative archway.connections.config/1 JSON object"),
      }),
      annotations: READ_LOCAL,
      async execute(input) {
        return validateConnectionsConfig(input.config);
      },
    },
    {
      name: "connections_export_config",
      description:
        "Export a workspace's portable, secret-free archway.connections.config/1 declarative configuration and deterministic SHA-256 digest.",
      inputSchema: z.object({ workspace: WorkspaceRef }),
      annotations: READ_API,
      async execute(input, ctx) {
        return requireClient(ctx).exportWorkspaceConfig(input.workspace);
      },
    },
    {
      name: "connections_diff_config",
      description:
        "Compare a desired archway.connections.config/1 declarative configuration against live workspace state without writing any changes.",
      inputSchema: z.object({
        workspace: WorkspaceRef,
        config: z.record(z.string(), z.unknown()).describe("Desired archway.connections.config/1 JSON object"),
      }),
      annotations: READ_API,
      async execute(input, ctx) {
        return requireClient(ctx).diffWorkspaceConfig(input.workspace, input.config);
      },
    },
    {
      name: "connections_apply_config",
      description:
        "Preview (dry_run=true) or apply a declarative archway.connections.config/1 configuration idempotently. Non-dry-run execution requires the reviewed approval_digest, confirm=true, and CONNECTIONS_MCP_ALLOW_MUTATIONS=1.",
      inputSchema: z.strictObject({
        workspace: WorkspaceRef,
        config: z.record(z.string(), z.unknown()).describe("Desired archway.connections.config/1 JSON object"),
        dry_run: z.boolean().optional().default(false),
        ...v11Confirmation,
      }),
      annotations: WRITE_API,
      async execute(input, ctx) {
        const validation = validateConnectionsConfig(input.config, { skipAdapterUrlChecks: true });
        if (!validation.valid || !validation.normalized) {
          return { status: "invalid", validation };
        }
        const normalizedPayload = validation.normalized as unknown as Record<string, unknown>;
        const client = requireClient(ctx);
        if (input.dry_run) {
          return client.applyWorkspaceConfig(input.workspace, normalizedPayload, { dryRun: true });
        }
        const digest = client.approvalDigest("connections_apply_config", {
          workspace: input.workspace,
          config: validation.normalized,
        });
        const preview = !input.confirm
          ? await client.diffWorkspaceConfig(input.workspace, normalizedPayload)
          : undefined;
        const card = buildDecisionCard({
          action: "connections_apply_config",
          title: `Apply declarative config (${input.workspace})`,
          summary: `Apply archway.connections.config/1 (digest ${validation.digest?.slice(0, 12)}) to workspace ${input.workspace}.`,
          risk: "high",
          workspace: input.workspace,
          impact: {
            config_digest: validation.digest,
            sources: validation.normalized.sources.length,
            destinations: validation.normalized.destinations.length,
            tracking_plans: validation.normalized.trackingPlans.length,
            retl_syncs: validation.normalized.retlSyncs.length,
            link_domain: validation.normalized.linkDomain !== null,
            ...(validation.normalized.cdp
              ? {
                  cdp_idr_policy: Boolean(validation.normalized.cdp.idrPolicy),
                  cdp_data_graph: validation.normalized.cdp.dataGraph !== undefined,
                  cdp_computed_traits: validation.normalized.cdp.computedTraits.length,
                  cdp_audiences: validation.normalized.cdp.audiences.length,
                  cdp_lists: validation.normalized.cdp.lists?.length ?? 0,
                  cdp_journeys: validation.normalized.cdp.journeys.length,
                }
              : {}),
          },
          ...(preview && typeof preview === "object" ? { preview: preview as Record<string, unknown> } : {}),
          payload: { digest, config_digest: validation.digest },
        });
        const blocked = gateComposableMutation(input, ctx, card);
        if (blocked) return blocked;
        const result = await client.applyWorkspaceConfig(input.workspace, normalizedPayload, { dryRun: false });
        return { status: "executed", decision_id: card.id, result };
      },
    },
    // ---- Estate Config-as-Code v1 (`archway.connections.config.v1`) & Agent Pack Tools ----
    {
      name: "connections_config_schema",
      description: "Return the Draft 2020-12 JSON Schema for archway.connections.config.v1.",
      inputSchema: z.strictObject({}),
      annotations: READ_LOCAL,
      async execute() {
        return getConnectionsConfigJsonSchema();
      },
    },
    {
      name: "connections_config_export",
      description:
        "Export a workspace's canonical, secret-free archway.connections.config.v1 configuration with deterministic content_sha256 and revision.",
      inputSchema: z.strictObject({ workspace: WorkspaceRef }),
      annotations: READ_API,
      async execute(input, ctx) {
        return requireClient(ctx).exportWorkspaceConfigV1(input.workspace);
      },
    },
    {
      name: "connections_config_validate",
      description:
        "Validate an archway.connections.config.v1 (or legacy archway.connections.config/1) document with an optional overlay and zero side effects.",
      inputSchema: z.strictObject({
        config: z.record(z.string(), z.unknown()).describe("Config document to validate"),
        overlay: z.record(z.string(), z.unknown()).optional().describe("Optional environment overlay"),
        workspace: WorkspaceRef.optional().describe("Optional workspace for live server adapter & CDP validation"),
      }),
      annotations: READ_LOCAL,
      async execute(input, ctx) {
        if (input.workspace !== undefined) {
          return requireClient(ctx).validateWorkspaceConfigV1(input.workspace, input.config, { overlay: input.overlay });
        }
        let candidate: unknown = input.config;
        let adaptedFrom: string | undefined;
        if (input.overlay !== undefined) {
          const base = validateConnectionsConfigV1(input.config);
          adaptedFrom = base.adapted_from;
          if (!base.valid || !base.canonical) return base;
          try {
            candidate = mergeConnectionsConfigOverlay(base.canonical, input.overlay);
          } catch (err) {
            if (err instanceof ConnectionsConfigOverlayError) {
              return {
                valid: false,
                schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
                schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
                canonical: null,
                content_sha256: null,
                revision: null,
                ...(adaptedFrom ? { adapted_from: adaptedFrom } : {}),
                issues: [{ path: err.path, severity: "error", code: err.code, message: err.message }],
                warnings: [],
              };
            }
            throw err;
          }
        }
        const checked = validateConnectionsConfigV1(candidate);
        return adaptedFrom && !checked.adapted_from ? { ...checked, adapted_from: adaptedFrom } : checked;
      },
    },
    {
      name: "connections_config_diff",
      description:
        "Diff desired archway.connections.config.v1 configuration (plus optional overlay) against live workspace state, returning plan_hash, summary, and risk.",
      inputSchema: z.strictObject({
        workspace: WorkspaceRef,
        config: z.record(z.string(), z.unknown()).describe("Desired config document"),
        overlay: z.record(z.string(), z.unknown()).optional().describe("Optional environment overlay"),
        prune: z.boolean().optional().default(false).describe("Include safe deletes for unmanaged workspace resources"),
      }),
      annotations: READ_API,
      async execute(input, ctx) {
        return requireClient(ctx).diffWorkspaceConfigV1(input.workspace, input.config, {
          overlay: input.overlay,
          prune: input.prune,
        });
      },
    },
    {
      name: "connections_config_apply",
      description:
        "Preview (dry_run=true default) or transactionally apply archway.connections.config.v1. Deletions are proposal-only in MCP. Live apply requires dry_run=false, confirm=true, matching plan_hash, and CONNECTIONS_MCP_ALLOW_MUTATIONS=1.",
      inputSchema: ConfigApply,
      annotations: DELETE_API,
      async execute(input, ctx) {
        if (input.authorize_destructive && (!input.prune || !isConnectionsConfigV1(input.config) || isLegacyConnectionsConfig(input.config))) {
          return { status: "invalid", message: "Destructive authorization requires a v1 config with prune=true." };
        }
        if (!input.authorize_destructive && input.approval_digest !== undefined) {
          return { status: "invalid", message: "A v1 approval digest only applies to a reviewed destructive prune." };
        }
        let localCandidate: unknown = input.config;
        if (input.overlay !== undefined) {
          const base = validateConnectionsConfigV1(input.config, { skipAdapterUrlChecks: true });
          if (!base.valid || !base.canonical) {
            return { status: "invalid", validation: base };
          }
          try {
            localCandidate = mergeConnectionsConfigOverlay(base.canonical, input.overlay);
          } catch (err) {
            if (err instanceof ConnectionsConfigOverlayError) {
              return {
                status: "invalid",
                validation: {
                  valid: false,
                  issues: [{ path: err.path, severity: "error", code: err.code, message: err.message }],
                  warnings: [],
                },
              };
            }
            throw err;
          }
        }
        const validation = validateConnectionsConfigV1(localCandidate, { skipAdapterUrlChecks: true });
        if (!validation.valid || !validation.canonical) {
          return { status: "invalid", validation };
        }
        if (input.authorize_destructive) return reviewedConfigPrune(input, ctx, surface);
        const client = requireClient(ctx);
        if (input.dry_run) {
          return client.applyWorkspaceConfigV1(input.workspace, input.config, {
            overlay: input.overlay,
            dryRun: true,
            prune: input.prune,
            expectedRevision: input.expected_revision,
            expectedPlanHash: input.plan_hash,
          });
        }

        const preview = !input.confirm
          ? await client.diffWorkspaceConfigV1(input.workspace, input.config, {
              overlay: input.overlay,
              prune: input.prune,
            })
          : undefined;
        const previewRec = preview && typeof preview === "object" ? (preview as Record<string, unknown>) : undefined;
        const previewRisk =
          previewRec && typeof previewRec.risk === "object" && previewRec.risk !== null
            ? (previewRec.risk as { level?: string }).level
            : undefined;
        const cardRisk =
          previewRisk === "low" || previewRisk === "medium" || previewRisk === "high"
            ? previewRisk
            : "high";

        const card = buildDecisionCard({
          action: "connections_config_apply",
          title: `Apply ${CONNECTIONS_CONFIG_V1_SCHEMA_ID} (${input.workspace})`,
          summary: `Apply ${CONNECTIONS_CONFIG_V1_SCHEMA_ID} (sha256 ${validation.content_sha256?.slice(0, 12)}) to workspace ${input.workspace}${input.prune ? " with prune=true" : ""}.`,
          risk: cardRisk,
          workspace: input.workspace,
          impact: {
            content_sha256: validation.content_sha256,
            prune: input.prune,
            ...(previewRec?.summary ? { summary: previewRec.summary } : {}),
            ...(previewRec?.risk ? { risk: previewRec.risk } : {}),
          },
          ...(previewRec ? { preview: previewRec } : {}),
          payload: {
            plan_hash: input.plan_hash ?? (typeof previewRec?.plan_hash === "string" ? previewRec.plan_hash : null),
            expected_revision:
              input.expected_revision ??
              (typeof previewRec?.current_revision === "string" ? previewRec.current_revision : null),
            content_sha256: validation.content_sha256,
          },
        });
        card.how_to_approve =
          "Review the plan_hash and risk assessment. Re-invoke connections_config_apply with dry_run=false, confirm=true, plan_hash set to the reviewed plan_hash, and CONNECTIONS_MCP_ALLOW_MUTATIONS=1.";

        const blocked = gateMutation(input.confirm, ctx.allowMutations, card);
        if (blocked) return blocked;
        if (!input.plan_hash) {
          return {
            status: "approval_mismatch",
            error: "PLAN_HASH_REQUIRED",
            message: "Live connections_config_apply requires plan_hash matching the reviewed diff.",
          };
        }

        const receipt = await client.applyWorkspaceConfigV1(input.workspace, input.config, {
          overlay: input.overlay,
          dryRun: false,
          prune: input.prune,
          expectedRevision: input.expected_revision,
          expectedPlanHash: input.plan_hash,
          idempotencyKey: input.idempotency_key,
        });
        return {
          status: "executed",
          decision_id: card.id,
          ...(receipt && typeof receipt === "object" ? (receipt as Record<string, unknown>) : { result: receipt }),
        };
      },
    },
    {
      name: "connections_permissions_audit",
      description:
        "Audit an agent pack directory's permissions.json (default-deny, known allowlist, zero wildcards, apply approval gates) and mcp.json.",
      inputSchema: z.strictObject({
        dir: z.string().trim().min(1).max(1024).describe("Path to agent-pack directory"),
      }),
      annotations: READ_LOCAL,
      async execute(input) {
        return auditConnectionsPermissions(input.dir);
      },
    },
    {
      name: "connections_pack_verify",
      description:
        "Verify a self-contained Archway Connections agent pack for zero symlinks, manifest SHA-256 + byte-size integrity, valid config + overlays, SKILL.md tool subset, permissions audit, and eval cases.",
      inputSchema: z.strictObject({
        dir: z.string().trim().min(1).max(1024).describe("Path to agent-pack directory"),
      }),
      annotations: READ_LOCAL,
      async execute(input) {
        return verifyConnectionsAgentPack(input.dir);
      },
    },
    ...createMigrationTools({
      importSegmentPlan,
      importRudderstackConfig,
      importElevarConfig,
      computeShadowParityReport,
      diffDualRunEvents,
      synthesizeCutoverPlan,
    }).values(),
    ...createTenxTools().values(),
  ];

  return new Map(list.map((t) => [t.name, t]));
}
