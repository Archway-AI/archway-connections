// Typed HTTP client for the Archway Connections Admin API (zero secret leakage, strict path encoding, manual redirect refusal).
import { createHash, createHmac } from "node:crypto";
import { CONFIG_V1_REVISION_PATTERN, isConnectionsConfigV1, isLegacyConnectionsConfig, makeScrubber, MoneyMappingSchema, readBoundedText, scrubDeep } from "@archwayai/connections-sdk";
import type { ConnectionsAsset, MoneyMapping } from "@archwayai/connections-sdk";
import { z } from "zod";

export const CdpUseContext = z.enum([
  "analytics", "internal_personalization", "external_sync", "segmentation",
  "personalization", "warehouse_export", "external_destination",
]);
type CdpUseContext = z.output<typeof CdpUseContext>;
export const CDP_ASSET_KINDS = ["list", "segment", "journey"] as const;
type CdpAssetKind = (typeof CDP_ASSET_KINDS)[number];
type ListMetadata = { name: string; description?: string | null };
/** The person an erasure removed. The server hashes these; they never appear in a certificate. */
export type ErasureSubject = { email?: string; phone?: string; user_id?: string };

const SubscriptionChannel = z.enum(["email", "sms"]);
const SubscriptionAction = z.enum(["subscribe", "unsubscribe"]);
const SubscriptionRevision = z.string().regex(/^[a-f0-9]{64}$/);
export const SubscriptionChange = z.strictObject({
  channel: SubscriptionChannel, action: SubscriptionAction, revision: SubscriptionRevision,
});
const SubscriptionComparison = z.object({
  test_mode: z.literal(true),
  channels: z.array(z.object({
    channel: SubscriptionChannel,
    consent: z.enum(["subscribed", "unsubscribed", "suppressed", "pending_double_opt_in", "not_subscribed", "unknown"]),
    provider: z.enum(["subscribed", "unsubscribed", "never_subscribed", "suppressed", "unknown"]),
    state: z.enum(["ready", "blocked", "matched", "pending", "uncertain"]),
    action: SubscriptionAction.nullable(),
    revision: SubscriptionRevision,
    reason: z.enum([
      "missing_endpoint", "ambiguous_endpoint", "invalid_endpoint", "suppressed", "no_consent",
      "conflicting_consent", "pending_double_opt_in", "sms_proof_required", "provider_unavailable",
      "provider_unsubscribed", "job_uncertain", "job_pending",
    ]).nullable(),
  })).length(2).refine(rows => new Set(rows.map(r => r.channel)).size === 2),
});

const triggerSlug = z.string().max(96).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const triggerMode = z.enum(["incremental", "full_resync", "reset_cdc"]);

export const RetlTriggerSelector = z.strictObject({
  sync_id: z.uuid().optional(),
  sync_slug: triggerSlug.optional(),
}).refine(s => (s.sync_id === undefined) !== (s.sync_slug === undefined), "Choose one sync ID or slug.");

export const RetlTriggerOrder = RetlTriggerSelector.safeExtend({
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  mode: triggerMode,
  request_id: z.uuid(),
});

const RetlTriggerView = z.object({
  sync_id: z.uuid(),
  sync_slug: triggerSlug.nullable(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  running: z.boolean(),
  can_trigger: z.boolean(),
  request: z.object({
    id: z.uuid(),
    mode: triggerMode,
    status: z.enum(["queued", "running", "completed", "failed", "cancelled", "stale"]),
    run_id: z.uuid().nullable(),
  }).nullable(),
});

export const RetlCursor = z.string().regex(/^[A-Za-z0-9_-]{1,512}$/);
const RunCount = z.int().nonnegative();
const KlaviyoMembership = z.strictObject({
  sync_id: z.uuid(),
  checked_at: z.iso.datetime(),
  expected: RunCount,
  observed: RunCount,
  matched: RunCount,
  missing: RunCount,
  other: RunCount,
  pages: z.int().positive(),
  pending: RunCount,
  dead_letter: RunCount,
}).refine(row => row.expected === row.matched + row.missing && row.observed === row.matched + row.other);

const RetlRun = z.object({
  id: z.uuid(),
  sync_id: z.uuid(),
  status: z.enum(["reading", "applying", "completed", "failed", "cancelled", "expired"]),
  trigger: z.enum(["manual", "scheduled"]),
  started_at: z.iso.datetime(),
  finished_at: z.iso.datetime().nullable(),
  can_cancel: z.boolean(),
  warehouse_stop: z.enum(["unconfirmed", "stopped", "finished"]).optional(),
  summary: z.object({
    as_of: z.iso.datetime().optional(),
    dry_run: z.literal(false),
    rows_scanned: RunCount,
    added: RunCount,
    updated: RunCount,
    removed: RunCount,
    unchanged: RunCount,
    events_emitted: RunCount,
    events_accepted: RunCount,
    events_rejected: RunCount,
    queued_for_test: RunCount.optional(),
    held_by_consent: RunCount.optional(),
    duration_ms: RunCount,
  }).nullable(),
}).refine(run => (run.status === "completed") === (run.summary !== null) &&
  (!run.can_cancel || run.status === "reading") &&
  (run.status === "cancelled" ? run.finished_at !== null : run.warehouse_stop === undefined));
const RetlHistory = z.object({ runs: z.array(RetlRun).max(100), next_cursor: RetlCursor.nullable() });

export const RetlDeletionRevision = z.string().regex(/^[a-f0-9]{64}$/);
const RetlDeletion = z.object({
  sync_id: z.uuid(),
  revision: RetlDeletionRevision,
  impact: z.object({ checkpoint_rows: RunCount, runs: RunCount, drafts: RunCount, triggers: RunCount }),
});
const RetlDeletionReview = RetlDeletion.extend({
  sync_revision: RetlDeletionRevision,
  can_delete: z.boolean(),
  blockers: z.array(z.enum([
    "pause_required", "active_run", "unsettled_deliveries", "dependent_syncs",
    "pending_drafts", "queued_runs", "route_changed",
  ])),
}).refine(review => review.can_delete === (review.blockers.length === 0));
const RetlDeletionReceipt = RetlDeletion.extend({ deleted: z.literal(true) });

function retirementPath(workspace: string, syncId: string) {
  return `/admin/v1/workspaces/${seg(workspace)}/retl/syncs/${z.uuid().parse(syncId)}/retirement`;
}

const DraftStatus = z.enum(["pending", "approved", "rejected", "withdrawn"]);
const decisionStatus = { approve: "approved", reject: "rejected", withdraw: "withdrawn" } as const;
export type DraftDecision = keyof typeof decisionStatus;
const DraftVersion = z.string().regex(/^[a-f0-9]{64}$/);
const ScheduleMinutes = z.int().min(1).max(10_080).nullable();
const ProfileField = z.enum(["first_name", "last_name", "city", "region", "postal_code", "country"]);
const ProfileColumn = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
  .refine(name => !["prototype", "constructor", "__proto__"].includes(name.toLowerCase()), "Reserved column name")
  .nullable();
export const RetlMappingChange = z.strictObject({
  field: ProfileField,
  column: ProfileColumn.describe("Warehouse column to map, or null to stop sending this field"),
});
export const RetlDraftFilters = z.strictObject({
  status: DraftStatus.optional(),
  updated_since: z.iso.datetime({ offset: true }).optional(),
  limit: z.int().min(1).max(100).optional(),
  cursor: z.uuid().optional(),
});
export const RetlDraftProposal = z.strictObject({
  schedule_minutes: ScheduleMinutes.describe("Interval in minutes, or null for manual runs only"),
  revision: DraftVersion.describe("The klaviyo_test_revision of the reviewed sync"),
});
const SyncChangeSchema = z.literal("archway.connections.sync-change/v1");
const SyncChange = z.union([
  z.strictObject({ schema: SyncChangeSchema, schedule_minutes: ScheduleMinutes }),
  z.strictObject({
    schema: SyncChangeSchema,
    mapping_change: z.strictObject({ field: ProfileField, operation: z.enum(["set", "remove"]) }),
  }),
]);
export const RetlPromotion = z.strictObject({
  promotion: SyncChange,
  column: ProfileColumn.unwrap().optional().describe("Local target column, required only for a set operation"),
}).refine(({ promotion, column }) =>
  ("mapping_change" in promotion && promotion.mapping_change.operation === "set") === (column !== undefined),
  "Supply a local column only when setting a mapping.");
export const RetlPromotionSubmission = RetlPromotion.safeExtend({
  preview_version: DraftVersion.describe("Version from the target operator's current promotion preview"),
});
const PromotionPreview = z.strictObject({ sync_id: z.uuid(), preview_version: DraftVersion });
const PromotionDiff = z.union([
  PromotionPreview.extend({ before_schedule_minutes: ScheduleMinutes, proposed_schedule_minutes: ScheduleMinutes })
    .refine(diff => diff.before_schedule_minutes !== diff.proposed_schedule_minutes),
  PromotionPreview.extend({
    mapping_change: z.strictObject({ field: ProfileField, before: ProfileColumn, after: ProfileColumn })
      .refine(change => change.before !== change.after),
  }),
]);
const ModelSql = z.string().min(1).max(16_384).refine(sql => !sql.includes("\0") && sql.isWellFormed(), "Invalid model SQL.");
export const RetlQueryProposal = z.strictObject({
  revision: DraftVersion,
  query_sql: z.string().trim().pipe(ModelSql),
});
export function queryDigest(sql: string) {
  return createHash("sha256").update(sql).digest("hex");
}
const DraftProposal = z.union([RetlDraftProposal, RetlQueryProposal, z.strictObject({
  revision: DraftVersion, mapping_change: RetlMappingChange,
}), RetlPromotionSubmission]);
export const RetlDraftVersions = z.strictObject({
  draft_version: DraftVersion,
  resource_version: DraftVersion,
});
export const RetlDecision = RetlDraftVersions.extend({
  mapping_change: RetlMappingChange.optional(),
  query_sha256: DraftVersion.optional().describe("For model SQL, repeat the reviewed query_change.after_sha256"),
}).refine(input => !input.mapping_change || !input.query_sha256, "Review only one kind of change at a time.");
const DraftRecord = z.object({
  id: z.uuid(),
  sync_id: z.uuid(),
  status: DraftStatus,
  ...RetlDraftVersions.shape,
  created_at: z.iso.datetime(),
  decided_at: z.iso.datetime().nullable(),
  is_author: z.boolean(),
  can_approve: z.boolean(),
  can_reject: z.boolean(),
  can_withdraw: z.literal(true).optional(),
  review_policy: z.literal("owners").optional(),
  stale: z.boolean(),
});
const ScheduleDraft = DraftRecord.extend({
  query_change: z.never().optional(),
  before_schedule_minutes: ScheduleMinutes,
  proposed_schedule_minutes: ScheduleMinutes,
  current_schedule_minutes: ScheduleMinutes,
  mapping_change: z.never().optional(),
});
const MappingDraft = DraftRecord.extend({
  query_change: z.never().optional(),
  before_schedule_minutes: z.never().optional(),
  proposed_schedule_minutes: z.never().optional(),
  current_schedule_minutes: z.never().optional(),
  mapping_change: z.object({
    field: ProfileField, before: ProfileColumn, after: ProfileColumn, current: ProfileColumn,
    current_hidden: z.literal(true).optional(),
  }).refine(change => change.before !== change.after && (!change.current_hidden || change.current === null)),
});
const QueryDraft = DraftRecord.extend({
  before_schedule_minutes: z.never().optional(),
  proposed_schedule_minutes: z.never().optional(),
  current_schedule_minutes: z.never().optional(),
  mapping_change: z.never().optional(),
  query_change: z.strictObject({
    before_sha256: DraftVersion, after_sha256: DraftVersion,
    rows: z.int().min(1).max(10_000), changed: z.int().nonnegative(), held: z.int().nonnegative(),
  }).refine(change => change.before_sha256 !== change.after_sha256 &&
    change.changed <= change.rows && change.held <= change.rows),
});
const QueryDetail = z.strictObject({
  id: z.uuid(), sync_id: z.uuid(), draft_version: DraftVersion,
  before_sql: ModelSql, after_sql: ModelSql,
});
const RetlDraft = z.union([ScheduleDraft, MappingDraft, QueryDraft]).refine(draft => {
  if (draft.status !== "pending") {
    return draft.decided_at !== null && !draft.stale && !draft.can_approve && !draft.can_reject && !draft.can_withdraw;
  }
  if (draft.decided_at !== null || (draft.stale && draft.can_approve)) return false;
  return draft.is_author ? !draft.can_approve && !draft.can_reject : !draft.can_withdraw;
});
const PromotionReceipt = z.union([ScheduleDraft.strict(), MappingDraft.strict()]).refine(draft => {
  if (draft.stale || draft.decided_at !== null || draft.can_approve || draft.can_reject) return false;
  const change = draft.mapping_change;
  if (change) return !change.current_hidden && change.current === change.before;
  return draft.current_schedule_minutes === draft.before_schedule_minutes &&
    draft.before_schedule_minutes !== draft.proposed_schedule_minutes;
});
const RetlDraftPage = z.object({ drafts: z.array(RetlDraft).max(100), next_cursor: z.uuid().nullable() });

function matchesDecision(draft: z.infer<typeof RetlDraft>, expected: z.infer<typeof RetlDecision>) {
  if (draft.query_change?.after_sha256 !== expected.query_sha256) return false;
  return draft.mapping_change?.field === expected.mapping_change?.field &&
    draft.mapping_change?.after === expected.mapping_change?.column;
}

function matchesPromotion(
  result: z.infer<typeof PromotionDiff> | z.infer<typeof RetlDraft>,
  { promotion, column }: z.infer<typeof RetlPromotion>,
) {
  if ("schedule_minutes" in promotion) {
    return "proposed_schedule_minutes" in result && result.proposed_schedule_minutes === promotion.schedule_minutes;
  }
  return "mapping_change" in result && result.mapping_change?.field === promotion.mapping_change.field &&
    result.mapping_change.after === (column ?? null);
}

function draftsPath(workspace: string, syncId?: string): string {
  const base = `/admin/v1/workspaces/${seg(workspace)}/retl`;
  return syncId === undefined ? base + "/drafts" : base + "/syncs/" + seg(syncId) + "/drafts";
}

export const DestinationMoneyRevision = z.string().regex(/^[a-f0-9]{64}$/);
const DestinationMoneyResponse = z.object({
  destination_id: z.string(),
  type: z.string().min(1),
  before: MoneyMappingSchema,
  after: MoneyMappingSchema,
  revision: DestinationMoneyRevision,
  unsettled: z.int().nonnegative(),
  applied: z.boolean(),
  sample: z.object({
    examined: z.int().nonnegative(),
    changed: z.int().nonnegative(),
    missing: z.int().nonnegative(),
    unchanged: z.int().nonnegative(),
  }),
});

export type ConnectionsAdminClientOptions = {
  baseUrl: string;
  adminKey: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
};

export class AdminApiError extends Error {
  readonly status: number;
  readonly body?: unknown;

  constructor(status: number, message: string, body?: unknown) {
    super(message);
    this.name = "AdminApiError";
    this.status = status;
    this.body = body;
  }
}

function membershipError(error: unknown): never {
  if (!(error instanceof AdminApiError) || !error.status) throw new AdminApiError(0, "Klaviyo comparison request failed.");
  const body = error.body;
  const code = body && typeof body === "object" && "error" in body ? body.error : undefined;
  const failures = [
    [404, "not_found", "Check the workspace and Klaviyo audience sync ID."],
    [409, "membership_changed", "The sync changed during comparison. Read it again."],
    [409, "membership_unavailable", "Check the sync configuration and workspace mode."],
    [422, "membership_limit", "The list or sync exceeded the comparison limit. No partial counts returned."],
    [502, "membership_read_failed", "Check Klaviyo read access and retry the comparison."],
  ] as const;
  const known = failures.find(([status, name]) => status === error.status && name === code);
  if (!known) throw new AdminApiError(error.status, `Admin API HTTP ${error.status}`);
  const [status, name, message] = known;
  throw new AdminApiError(status, `${message} (${name})`, { code: name });
}

function draftRequestError(error: unknown, decision?: DraftDecision): never {
  if (error instanceof AdminApiError) {
    if (error.status === 428) {
      throw new AdminApiError(428, "Action Ledger requires a warrant. Use the owner API for this change.");
    }
    if (decision && error.status === 403) {
      throw new AdminApiError(403, decision === "withdraw"
        ? "Check author access and can_withdraw on the pending draft."
        : "Check reviewer access. The author cannot review, and the policy may require a Console owner.");
    }
    if (decision && error.status === 409) {
      throw new AdminApiError(409, "Read the draft again. Check its status and both versions. For SQL, check whether the projected data changed.");
    }
    if (decision) throw error;
    if (error.status === 400) {
      throw new AdminApiError(400, "Check the proposed schedule, mapping or SQL and the target warehouse columns. A new query must preserve keys, identities and consent.");
    }
    if (error.status === 409) {
      throw new AdminApiError(409, "Check the target sync and its pending drafts. Review a fresh preview or revision before submitting.");
    }
  }
  throw error;
}

function normalizeBaseUrl(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("CONNECTIONS_URL must be a valid http(s) URL");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") {
    throw new Error("CONNECTIONS_URL must use http: or https:");
  }
  if (u.username || u.password) {
    throw new Error("CONNECTIONS_URL must not embed credentials");
  }
  return u.toString().replace(/\/+$/, "");
}

const seg = (value: string): string => {
  if (!value || value === "." || value === ".." || /[\r\n\0]/.test(value)) {
    throw new Error("Invalid URL path segment");
  }
  return encodeURIComponent(value);
};

const workspaceHeader = (workspace: string): string => {
  const trimmed = workspace.trim();
  if (!trimmed || trimmed === "." || trimmed === ".." || /[\r\n\0\s/]/.test(trimmed)) {
    throw new Error("Invalid workspace reference");
  }
  return trimmed;
};

// Keep keys compatible with the CDP Data Graph identifier and reserved-name rules.
export function isCdpTraitKey(value: unknown): value is string {
  return typeof value === "string" && /^[a-z_][a-z0-9_]{0,62}$/.test(value) &&
    !["__proto__", "constructor", "prototype"].includes(value);
}

export class ConnectionsAdminClient {
  private readonly baseUrl: string;
  private readonly adminKey: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;
  private readonly scrub: (text: string) => string;

  constructor(opts: ConnectionsAdminClientOptions) {
    this.baseUrl = normalizeBaseUrl(opts.baseUrl);
    this.adminKey = opts.adminKey.trim();
    if (!this.adminKey) throw new Error("CONNECTIONS_ADMIN_KEY must not be empty");
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.timeoutMs = Math.max(Math.trunc(opts.timeoutMs ?? 15_000), 100);
    this.scrub = makeScrubber([this.adminKey]);
  }

  approvalDigest(action: string, input: unknown): string {
    const canonical = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(canonical);
      if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([key, item]) => [key, canonical(item)]));
      return value;
    };
    return createHmac("sha256", this.adminKey).update("connections-approval-v1\0").update(JSON.stringify(canonical({ baseUrl: this.baseUrl, action, input }))).digest("hex");
  }

  private scrubBody(val: unknown): unknown {
    if (val === undefined || val === null) return val;
    if (typeof val === "string") return this.scrub(val).slice(0, 300);
    return scrubDeep(val, this.scrub);
  }

  private async call<T>(...args: Parameters<ConnectionsAdminClient["callWithStatus"]>): Promise<T> {
    return (await this.callWithStatus(...args)).data as T;
  }

  private async callWithStatus(
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    path: string,
    body?: unknown,
    query?: Record<string, string | number | undefined>,
    sensitive = false,
    extraHeaders?: Record<string, string | undefined>,
  ) {
    const qs = new URLSearchParams();
    if (query) {
      for (const [k, v] of Object.entries(query)) {
        if (v !== undefined && v !== "") qs.set(k, String(v));
      }
    }
    const suffix = qs.size > 0 ? `?${qs.toString()}` : "";
    const url = `${this.baseUrl}${path}${suffix}`;

    const headers: Record<string, string> = {
      authorization: `Bearer ${this.adminKey}`,
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    };
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        if (v !== undefined && v !== "") headers[k] = v;
      }
    }

    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        redirect: "manual",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (e) {
      throw new AdminApiError(0, sensitive ? "Admin API request failed" : this.scrub(`Admin API request failed: ${(e as Error).message}`).slice(0, 300));
    }

    if (res.status >= 300 && res.status < 400) {
      throw new AdminApiError(res.status, `Admin API refused HTTP ${res.status} redirect`);
    }

    const { text } = await readBoundedText(res, 10 * 1024 * 1024).catch(() => ({ text: "" }));
    let parsed: unknown;
    try {
      parsed = text ? JSON.parse(text) : undefined;
    } catch {
      parsed = text ? this.scrub(text).slice(0, 300) : undefined;
    }

    if (!res.ok) {
      if (sensitive) throw new AdminApiError(res.status, `Admin API HTTP ${res.status}`);
      const detail =
        parsed && typeof parsed === "object" && "detail" in parsed && typeof (parsed as { detail?: unknown }).detail === "string"
          ? `: ${(parsed as { detail: string }).detail}`
          : parsed && typeof parsed === "object" && "error" in parsed && typeof (parsed as { error?: unknown }).error === "string"
            ? `: ${(parsed as { error: string }).error}`
            : "";
      throw new AdminApiError(res.status, this.scrub(`Admin API HTTP ${res.status}${detail}`).slice(0, 300), this.scrubBody(parsed));
    }
    return { data: parsed, status: res.status };
  }

  getTrackingPlan(workspace: string): Promise<unknown> { return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/tracking-plans`, undefined, undefined, true); }
  listContractViolations(workspace: string): Promise<unknown> { return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/tracking-plans/violations`, undefined, undefined, true); }
  putTrackingPlan(workspace: string, plan: Record<string, unknown>): Promise<unknown> { return this.call("PUT", `/admin/v1/workspaces/${seg(workspace)}/tracking-plans`, plan, undefined, true); }
  getCdpDataGraph(workspace: string): Promise<unknown> { return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/cdp/data-graph`, undefined, undefined, true); }
  putCdpDataGraph(workspace: string, graph: Record<string, unknown>): Promise<unknown> { return this.call("PUT", `/admin/v1/workspaces/${seg(workspace)}/cdp/data-graph`, { graph }, undefined, true); }
  getCdpIdrPolicy(workspace: string): Promise<unknown> { return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/cdp/idr-policy`, undefined, undefined, true); }
  putCdpIdrPolicy(workspace: string, policy: Record<string, unknown>): Promise<unknown> { return this.call("PUT", `/admin/v1/workspaces/${seg(workspace)}/cdp/idr-policy`, policy, undefined, true); }
  listCdpIdrConflicts(workspace: string): Promise<unknown> { return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/cdp/idr-conflicts`, undefined, undefined, true); }
  listCdpAccounts(workspace: string): Promise<unknown> { return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/cdp/accounts`, undefined, undefined, true); }
  getCdpAccount(workspace: string, accountId: string): Promise<unknown> { return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/cdp/accounts/${seg(accountId)}`, undefined, undefined, true); }
  splitCdpProfile(workspace: string, profileId: string, body: { id_type: string; id_value_norm: string; reason: string }): Promise<unknown> { return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/cdp/profiles/${seg(profileId)}/split`, body, undefined, true); }

  healthz(): Promise<{ ok: boolean }> {
    return this.call("GET", "/healthz");
  }

  readyz(): Promise<{ ready: boolean }> {
    return this.call("GET", "/readyz");
  }

  getCatalog(): Promise<{ destinations: unknown[] }> {
    return this.call("GET", "/admin/v1/destinations/catalog");
  }

  listWorkspaces(): Promise<unknown[]> {
    return this.call("GET", "/admin/v1/workspaces");
  }

  listSources(workspace: string): Promise<unknown[]> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/sources`);
  }

  listDestinations(workspace: string): Promise<unknown[]> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/destinations`);
  }

  patchDestination(workspace: string, destinationId: string, patch: Record<string, unknown>): Promise<unknown> {
    return this.call("PATCH", `/admin/v1/workspaces/${seg(workspace)}/destinations/${seg(destinationId)}`, patch);
  }

  async updateDestinationMoney(workspace: string, destinationId: string, body: { money: MoneyMapping; revision?: string }) {
    const path = `/admin/v1/workspaces/${seg(workspace)}/destinations/${seg(destinationId)}/money`;
    const result = DestinationMoneyResponse.safeParse(await this.call("POST", path, body, undefined, true));
    if (
      !result.success ||
      result.data.destination_id !== destinationId ||
      result.data.after.purchase !== body.money.purchase ||
      result.data.after.refund !== body.money.refund ||
      result.data.applied !== (body.revision !== undefined) ||
      (result.data.applied && result.data.revision !== body.revision)
    ) {
      throw new Error("Unexpected destination money response. Check the current mapping before proceeding.");
    }
    return result.data;
  }

  getDestinationHealth(workspace: string, destinationId: string, hours?: number): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/destinations/${seg(destinationId)}/health`, undefined, { hours });
  }

  testSend(workspace: string, destinationId: string, body: { event?: unknown; source_id?: string; live?: boolean } = {}): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/destinations/${seg(destinationId)}/test-send`, { ...body, live: body.live ?? false });
  }

  resolveDynamicField(workspace: string, destinationId: string, action: string, field: string): Promise<{ choices: { label: string; value: string; description?: string }[] }> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/destinations/${seg(destinationId)}/dynamic-fields/${seg(action)}/${seg(field)}`);
  }

  listEvents(workspace: string, query: { source_id?: string; destination_id?: string; event_name?: string; limit?: number } = {}): Promise<unknown[]> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/events`, undefined, query);
  }

  listLog(workspace: string, query: { destination_id?: string; status?: string; event_id?: string; before_id?: number; limit?: number } = {}): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/log`, undefined, query);
  }

  getAnalyticsOverview(workspace: string, query: { days?: number; environment?: "production" | "preview" | "test" } = {}): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/analytics/overview`, undefined, query);
  }

  replayDestination(workspace: string, destinationId: string, body: { from: string; to: string; mode?: "failed" | "all" }): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/destinations/${seg(destinationId)}/replay`, body);
  }

  diagnoseRetlSync(workspace: string, id: string): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/retl/syncs/${seg(id)}/diagnosis`, undefined, undefined, true);
  }

  listRetlSyncs(workspace: string): Promise<unknown[]> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/retl/syncs`);
  }

  async reviewRetlDeletion(workspace: string, syncId: string) {
    const response = await this.callWithStatus("GET", retirementPath(workspace, syncId), undefined, undefined, true);
    const review = RetlDeletionReview.safeParse(response.data);
    if (response.status !== 200 || !review.success || review.data.sync_id !== syncId.toLowerCase()) {
      throw new Error("Unexpected sync deletion review. Check the selected sync.");
    }
    return review.data;
  }

  async deleteRetlSync(workspace: string, syncId: string, revision: string) {
    const body = { revision: RetlDeletionRevision.parse(revision), confirm: true };
    const response = await this.callWithStatus("DELETE", retirementPath(workspace, syncId), body, undefined, true);
    const receipt = RetlDeletionReceipt.safeParse(response.data);
    if (response.status !== 200 || !receipt.success || receipt.data.sync_id !== syncId.toLowerCase() ||
        receipt.data.revision !== revision) {
      throw new Error("Deletion not confirmed. Keep the original sync ID and revision if you retry.");
    }
    return receipt.data;
  }

  async listRetlDrafts(workspace: string, syncId?: string, filters: z.infer<typeof RetlDraftFilters> = {}) {
    const response = await this.callWithStatus("GET", draftsPath(workspace, syncId), undefined, filters, true);
    const result = RetlDraftPage.safeParse(response.data);
    if (response.status !== 200 || !result.success || result.data.drafts.some(draft =>
      (syncId !== undefined && draft.sync_id !== syncId.toLowerCase()) ||
      (filters.status !== undefined && draft.status !== filters.status))) {
      throw new Error("Unexpected sync drafts response.");
    }
    return result.data;
  }

  async getRetlDraft(workspace: string, syncId: string, draftId: string) {
    const path = draftsPath(workspace, syncId) + "/" + seg(draftId);
    const response = await this.callWithStatus("GET", path, undefined, undefined, true);
    const result = RetlDraft.safeParse(response.data);
    if (response.status !== 200 || !result.success || result.data.id !== draftId.toLowerCase() || result.data.sync_id !== syncId.toLowerCase()) {
      throw new Error("Unexpected sync draft response.");
    }
    return result.data;
  }

  async getRetlDraftQuery(workspace: string, syncId: string, draftId: string) {
    const draft = await this.getRetlDraft(workspace, syncId, draftId);
    if (!draft.query_change) throw new Error("Choose a model SQL draft.");
    const path = draftsPath(workspace, syncId) + "/" + seg(draftId) + "/query";
    const response = await this.callWithStatus("GET", path, undefined, undefined, true);
    const result = QueryDetail.safeParse(response.data);
    if (response.status !== 200 || !result.success || result.data.id !== draft.id || result.data.sync_id !== draft.sync_id ||
        result.data.draft_version !== draft.draft_version ||
        queryDigest(result.data.before_sql) !== draft.query_change.before_sha256 ||
        queryDigest(result.data.after_sql) !== draft.query_change.after_sha256) {
      throw new Error("SQL does not match the draft. Read the draft again before deciding.");
    }
    return result.data;
  }

  async exportRetlDraft(workspace: string, syncId: string, draftId: string) {
    const path = draftsPath(workspace, syncId) + "/" + seg(draftId) + "/export";
    const response = await this.callWithStatus("GET", path, undefined, undefined, true);
    const result = SyncChange.safeParse(response.data);
    if (response.status !== 200 || !result.success) {
      throw new Error("Unexpected export. Check the approved change on the source sync.");
    }
    return result.data;
  }

  async previewRetlPromotion(workspace: string, syncId: string, input: z.infer<typeof RetlPromotion>) {
    const body = RetlPromotion.parse(input);
    const response = await this.callWithStatus("POST", draftsPath(workspace, syncId) + "/preview", body, undefined, true)
      .catch(draftRequestError);
    const result = PromotionDiff.safeParse(response.data);
    if (response.status !== 200 || !result.success || result.data.sync_id !== syncId.toLowerCase() ||
        !matchesPromotion(result.data, body)) {
      throw new Error("Unexpected promotion preview. Check the target sync and proposed change.");
    }
    return result.data;
  }

  async proposeRetlDraft(workspace: string, syncId: string, input: z.infer<typeof DraftProposal>) {
    const proposal = DraftProposal.parse(input);
    const response = await this.callWithStatus("POST", draftsPath(workspace, syncId), proposal, undefined, true)
      .catch(draftRequestError);
    const result = ("promotion" in proposal ? PromotionReceipt : RetlDraft).safeParse(response.data);
    const draft = result.data;
    const unconfirmed = "Submission not confirmed. Check the pending drafts before retrying.";
    if (response.status !== 200 || !draft || draft.status !== "pending" || !draft.is_author ||
        draft.sync_id !== syncId.toLowerCase()) throw new Error(unconfirmed);
    if ("promotion" in proposal) {
      if (!matchesPromotion(draft, proposal)) throw new Error(unconfirmed);
    } else if ("query_sql" in proposal) {
      if (draft.stale || draft.query_change?.after_sha256 !== queryDigest(proposal.query_sql)) throw new Error(unconfirmed);
    } else if ("mapping_change" in proposal) {
      if (draft.mapping_change?.field !== proposal.mapping_change.field ||
          draft.mapping_change.after !== proposal.mapping_change.column) throw new Error(unconfirmed);
    } else if (draft.proposed_schedule_minutes !== proposal.schedule_minutes) throw new Error(unconfirmed);
    return draft;
  }

  async decideRetlDraft(
    workspace: string, syncId: string, draftId: string, decision: DraftDecision,
    input: z.infer<typeof RetlDecision>,
  ) {
    const versions = RetlDecision.parse(input);
    const path = draftsPath(workspace, syncId) + "/" + seg(draftId) + "/" + seg(decision);
    const response = await this.callWithStatus("POST", path, versions, undefined, true)
      .catch(error => draftRequestError(error, decision));
    const result = RetlDraft.safeParse(response.data);
    if (response.status !== 200 || !result.success || result.data.id !== draftId.toLowerCase() || result.data.sync_id !== syncId.toLowerCase() ||
        result.data.draft_version !== versions.draft_version || result.data.is_author !== (decision === "withdraw") ||
        !matchesDecision(result.data, versions) ||
        result.data.status !== decisionStatus[decision]) {
      throw new Error("Decision not confirmed. Read the sync draft again before retrying.");
    }
    return result.data;
  }

  async retlTrigger(workspace: string, input: z.infer<typeof RetlTriggerSelector> | z.infer<typeof RetlTriggerOrder>) {
    const path = `/admin/v1/workspaces/${seg(workspace)}/retl/triggers`;
    const writing = "request_id" in input;
    const response = writing
      ? await this.callWithStatus("POST", path, { ...RetlTriggerOrder.parse(input), confirm: true }, undefined, true)
      : await this.callWithStatus("GET", path, undefined, RetlTriggerSelector.parse(input), true);
    const view = RetlTriggerView.safeParse(response.data);
    if (!view.success || (input.sync_id && view.data.sync_id !== input.sync_id.toLowerCase()) ||
        (input.sync_slug && view.data.sync_slug !== input.sync_slug)) {
      throw new Error("Unexpected custom run status. Check the selected sync.");
    }
    if (writing && (view.data.request?.id !== input.request_id.toLowerCase() || view.data.request.mode !== input.mode)) {
      throw new Error("Could not verify the run request. Read its status before trying again.");
    }
    return { view: view.data, accepted: writing && response.status === 202 };
  }

  async listRetlRuns(workspace: string, syncId: string, page: { limit?: number; cursor?: string } = {}) {
    const path = `/admin/v1/workspaces/${seg(workspace)}/retl/syncs/${seg(syncId)}/runs`;
    const response = await this.callWithStatus("GET", path, undefined, page, true);
    const result = RetlHistory.safeParse(response.data);
    if (response.status !== 200 || !result.success || result.data.runs.some(run => run.sync_id !== syncId.toLowerCase())) {
      throw new Error("Unexpected sync history response.");
    }
    return result.data;
  }

  async getRetlRun(workspace: string, syncId: string, runId: string) {
    const path = `/admin/v1/workspaces/${seg(workspace)}/retl/syncs/${seg(syncId)}/runs/${seg(runId)}`;
    const response = await this.callWithStatus("GET", path, undefined, undefined, true);
    const result = RetlRun.safeParse(response.data);
    if (response.status !== 200 || !result.success ||
        result.data.id !== runId.toLowerCase() || result.data.sync_id !== syncId.toLowerCase()) {
      throw new Error("Unexpected sync run response.");
    }
    return result.data;
  }

  async cancelRetlRun(workspace: string, syncId: string, runId: string) {
    const path = `/admin/v1/workspaces/${seg(workspace)}/retl/syncs/${seg(syncId)}/runs/${seg(runId)}/cancel`;
    const response = await this.callWithStatus("POST", path, {}, undefined, true);
    const result = RetlRun.safeParse(response.data);
    if (response.status !== 200 || !result.success || result.data.status !== "cancelled" ||
        result.data.id !== runId.toLowerCase() || result.data.sync_id !== syncId.toLowerCase()) {
      throw new Error("Cancellation not confirmed. Check the run status before retrying.");
    }
    return result.data;
  }

  createRetlSync(workspace: string, body: Record<string, unknown>): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/retl/syncs`, body);
  }

  runRetlSync(workspace: string, syncId: string, body: { dry_run?: boolean; max_rows?: number } = {}): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/retl/syncs/${seg(syncId)}/run`, body);
  }

  listErasures(workspace: string): Promise<unknown[]> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/erasures`);
  }

  // ---- Optional Composable CDP Admin APIs (`/admin/v1/workspaces/:ws/cdp/*`) ----

  listCdpProfiles(
    workspace: string,
    query: { search?: string; audience_id?: string; limit?: number; offset?: number } = {},
  ): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/cdp/profiles`, undefined, query);
  }

  async klaviyoMembership(workspace: string, syncId: string) {
    const id = z.uuid().parse(syncId).toLowerCase();
    const path = `/admin/v1/workspaces/${seg(workspace)}/cdp/audience-syncs/${id}/klaviyo-membership`;
    const response = await this.callWithStatus("GET", path).catch(membershipError);
    const result = KlaviyoMembership.safeParse(response.data);
    if (response.status !== 200 || !result.success || result.data.sync_id.toLowerCase() !== id) {
      throw new Error("Unexpected Klaviyo membership comparison. Check the sync and read it again.");
    }
    return result.data;
  }

  async klaviyoSubscriptions(workspace: string, profileId: string, change?: z.infer<typeof SubscriptionChange>) {
    const path = `/admin/v1/workspaces/${seg(workspace)}/cdp/profiles/${seg(profileId)}/klaviyo-subscriptions`;
    const body = change && { ...SubscriptionChange.parse(change), confirm: true };
    const response = await this.call(body ? "POST" : "GET", path, body, undefined, true);
    const comparison = SubscriptionComparison.safeParse(response);
    if (!comparison.success) throw new Error("Unexpected Klaviyo test status. Check both channels before continuing.");
    return comparison.data;
  }

  getCdpProfile(workspace: string, profileId: string): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/cdp/profiles/${seg(profileId)}`);
  }

  createCdpProfile(workspace: string, body: Record<string, unknown>): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/cdp/profiles`, body);
  }

  patchCdpProfile(workspace: string, profileId: string, body: Record<string, unknown>): Promise<unknown> {
    return this.call("PATCH", `/admin/v1/workspaces/${seg(workspace)}/cdp/profiles/${seg(profileId)}`, body);
  }

  mergeCdpProfiles(workspace: string, body: { from_profile_id: string; to_profile_id: string; reason?: string }): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/cdp/profiles/merge`, body);
  }

  recordCdpConsent(workspace: string, profileId: string, body: Record<string, unknown>): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/cdp/profiles/${seg(profileId)}/consent`, body);
  }

  upsertCdpEndpoint(workspace: string, profileId: string, body: Record<string, unknown>): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/cdp/profiles/${seg(profileId)}/endpoints`, body);
  }

  getCdpRecipient(
    workspace: string,
    profileId: string,
    query: { channel?: string; purpose?: string } = {},
  ): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/cdp/profiles/${seg(profileId)}/recipient`, undefined, query);
  }

  listCdpAudiences(workspace: string): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/cdp/audiences`);
  }

  getCdpAudience(workspace: string, audienceId: string): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/cdp/audiences/${seg(audienceId)}`);
  }

  createCdpAudience(workspace: string, body: Record<string, unknown>): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/cdp/audiences`, body);
  }

  deleteCdpAudience(workspace: string, audienceId: string): Promise<unknown> {
    return this.call("DELETE", `/admin/v1/workspaces/${seg(workspace)}/cdp/audiences/${seg(audienceId)}`);
  }

  explainCdpAudience(workspace: string, audienceId: string, profileId: string): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/cdp/audiences/${seg(audienceId)}/explain`, {
      profile_id: profileId,
    });
  }

  async resolveCdpAudiences(workspace: string, body: {
    context?: CdpUseContext;
    include_audience_ids?: string[];
    exclude_audience_ids?: string[];
    include_list_ids?: string[];
    exclude_list_ids?: string[];
  }): Promise<unknown> {
    const usesLists = body.include_list_ids?.length || body.exclude_list_ids?.length;
    const result = await this.cdpV11b(workspace, "POST", ["audiences", "resolve"], body);
    if (usesLists && (!result || typeof result !== "object" || !("lists_resolved" in result) || result.lists_resolved !== true)) {
      throw new Error("Server did not confirm list resolution. Upgrade the server before using list selectors.");
    }
    return result;
  }

  listCdpLists(workspace: string): Promise<unknown> {
    return this.cdpV11b(workspace, "GET", ["lists"]);
  }

  getCdpList(workspace: string, listId: string): Promise<unknown> {
    return this.cdpV11b(workspace, "GET", ["lists", listId]);
  }

  createCdpList(workspace: string, body: ListMetadata): Promise<unknown> {
    return this.cdpV11b(workspace, "POST", ["lists"], body);
  }

  updateCdpList(workspace: string, listId: string, body: Partial<ListMetadata>): Promise<unknown> {
    return this.cdpV11b(workspace, "PATCH", ["lists", listId], body);
  }

  deleteCdpList(workspace: string, listId: string): Promise<unknown> {
    return this.cdpV11b(workspace, "DELETE", ["lists", listId]);
  }

  listCdpListMembers(workspace: string, listId: string, context?: CdpUseContext): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/cdp/lists/${seg(listId)}/members`, undefined, { context }, true);
  }

  changeCdpListMembers(workspace: string, listId: string, operation: "add" | "remove", profileIds: string[]): Promise<unknown> {
    return this.cdpV11b(workspace, "POST", ["lists", listId, "members", operation], { profile_ids: profileIds });
  }

  resolveCdpList(workspace: string, listId: string, context?: CdpUseContext): Promise<unknown> {
    return this.cdpV11b(workspace, "POST", ["lists", listId, "resolve"], context ? { context } : undefined);
  }

  exportCdpAsset(workspace: string, kind: CdpAssetKind, id: string): Promise<unknown> {
    return this.cdpV11b(workspace, "GET", [`${kind}s`, id, "export"]);
  }

  importCdpAsset(
    workspace: string,
    kind: CdpAssetKind,
    body: { asset: ConnectionsAsset; digest: string } & ({ dry_run: true } | { dry_run: false; expected_revision: string }),
  ): Promise<unknown> {
    return this.cdpV11b(workspace, "POST", [`${kind}s`, "import"], body);
  }

  compileCdpAudience(workspace: string, body: Record<string, unknown>): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/cdp/audiences/compile`, body);
  }

  cdpV11b(workspace: string, method: "GET" | "POST" | "PATCH" | "DELETE", path: string[], body?: unknown): Promise<unknown> {
    if (path[0] === "traits") {
      if (method === "DELETE" && (path.length !== 2 || !isCdpTraitKey(path[1]))) throw new Error("Invalid trait key");
      if (method === "POST" && path.length === 1 &&
        (!body || typeof body !== "object" || !Object.hasOwn(body, "key") || !isCdpTraitKey((body as { key: unknown }).key))) {
        throw new Error("Invalid trait key");
      }
    }
    return this.call(method, `/admin/v1/workspaces/${seg(workspace)}/cdp/${path.map(seg).join("/")}`, body, undefined, true);
  }

  listCdpJourneys(workspace: string): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/cdp/journeys`);
  }

  createCdpJourney(workspace: string, body: Record<string, unknown>): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/cdp/journeys`, body);
  }

  patchCdpJourney(workspace: string, journeyId: string, body: Record<string, unknown>): Promise<unknown> {
    return this.call("PATCH", `/admin/v1/workspaces/${seg(workspace)}/cdp/journeys/${seg(journeyId)}`, body);
  }

  setCdpJourneyNodeStatus(
    workspace: string,
    journeyId: string,
    nodeId: string,
    status: "draft" | "manual" | "live" | "disabled",
  ): Promise<unknown> {
    return this.call(
      "PATCH",
      `/admin/v1/workspaces/${seg(workspace)}/cdp/journeys/${seg(journeyId)}/nodes/${seg(nodeId)}/status`,
      { status },
    );
  }

  enrollCdpJourney(workspace: string, journeyId: string, body: Record<string, unknown>): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/cdp/journeys/${seg(journeyId)}/enroll`, body);
  }

  listCdpJourneyRuns(
    workspace: string,
    journeyId: string,
    query: { status?: string; limit?: number } = {},
  ): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/cdp/journeys/${seg(journeyId)}/runs`, undefined, query);
  }

  simulateCdpJourney(workspace: string, body: Record<string, unknown>): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/cdp/journeys/simulate`, body);
  }

  materializeCdp(workspace: string, body: { emit_cohort_events?: boolean } = {}): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/cdp/materialize`, body);
  }

  // ---- Connections 10x Admin APIs. Routes that carry personal data or certificates pass `sensitive` so errors never echo a body. ----

  getReconciliationReport(workspace: string, query: { days?: number; currency?: string } = {}): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/reconciliation`, undefined, query);
  }

  getDataManagerDiagnostics(workspace: string, destinationId: string, body: { request_id: string }): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/destinations/${seg(destinationId)}/diagnostics/data-manager`, body);
  }

  getCdpJourneyLift(
    workspace: string,
    journeyId: string,
    query: { currency: string; windowDays?: number; minProfilesPerArm?: number; asOf?: string; splitNodeId?: string },
  ): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/cdp/journeys/${seg(journeyId)}/lift`, undefined, query);
  }

  /** Evaluation never sends or enrolls: the server accepts only `dry_run: true`, and this client always sends it. */
  evaluateCdpPredictiveTriggers(workspace: string, body: Record<string, unknown>): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/cdp/triggers/evaluate`, { ...body, dry_run: true });
  }

  listErasureCertificates(workspace: string, query: { limit?: number; before_seq?: number } = {}): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/compliance/certificates`, undefined, query, true);
  }

  getErasureCertificate(workspace: string, certificateId: string): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/compliance/certificates/${seg(certificateId)}`, undefined, undefined, true);
  }

  verifyErasureChain(workspace: string, body: { certificates?: unknown[] } = {}): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/compliance/certificates/verify-chain`, body, undefined, true);
  }

  exportConsentAudit(workspace: string, query: { days?: number } = {}): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/compliance/consent-audit`, undefined, query, true);
  }

  issueErasureCertificate(workspace: string, receiptId: string, body: { fanout?: boolean; subject?: ErasureSubject }): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/compliance/erasures/${seg(receiptId)}/certificate`, body, undefined, true);
  }

  retryErasureFanout(workspace: string, certificateId: string, body: { subject?: ErasureSubject }): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/compliance/certificates/${seg(certificateId)}/fanout/retry`, body, undefined, true);
  }

  getLinkAttributionReport(workspace: string, query: { days?: number; currency?: string } = {}): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/links/attribution`, undefined, query);
  }

  getCreatorCreditReport(workspace: string, query: { days?: number; currency?: string } = {}): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/creator-credit`, undefined, query);
  }

  getGovernanceAttention(workspace: string): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/governance/attention`);
  }

  proposeGovernedAction(workspace: string, body: {
    actor_kind: "person" | "agent";
    actor_id: string;
    action_type: string;
    idempotency_key: string;
    risk_tier: "medium" | "high";
    summary: string;
    impact_preview: Record<string, unknown>;
  }): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/governance/propose`, body);
  }

  planInWarehouseRetl(workspace: string, body: Record<string, unknown>): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/retl/in-warehouse-plan`, body);
  }

  previewRetlObjectActions(workspace: string, body: { spec: unknown; rows: Record<string, unknown>[] }): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/retl/object-actions/preview`, body, undefined, true);
  }

  previewWarehouseMaterialize(workspace: string, body: Record<string, unknown>): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/cdp/audiences/warehouse-materialize`, body);
  }

  getCdpProfileDecision(workspace: string, body: Record<string, unknown>): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/cdp/profiles/decision`, body, undefined, true);
  }

  exportWorkspaceConfig(workspace: string): Promise<unknown> {
    return this.call("GET", `/admin/v1/workspaces/${seg(workspace)}/config`);
  }

  diffWorkspaceConfig(workspace: string, config: Record<string, unknown>): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/config/diff`, { config });
  }

  applyWorkspaceConfig(
    workspace: string,
    config: Record<string, unknown>,
    opts: { dryRun?: boolean } = {},
  ): Promise<unknown> {
    return this.call("POST", `/admin/v1/workspaces/${seg(workspace)}/config/apply`, {
      config,
      ...(opts.dryRun ? { dry_run: true } : {}),
    });
  }

  // ---- Estate Config-as-Code v1 (`archway.connections.config.v1`) Admin APIs ----

  getConfigSchema(): Promise<Record<string, unknown>> {
    return this.call("GET", "/v1/config/schema.json");
  }

  getMcpManifest(): Promise<Record<string, unknown>> {
    return this.call("GET", "/mcp/manifest");
  }

  exportWorkspaceConfigV1(workspace: string): Promise<unknown> {
    return this.call("GET", "/v1/config/export", undefined, undefined, false, {
      "x-archway-workspace": workspaceHeader(workspace),
    });
  }

  validateWorkspaceConfigV1(
    workspace: string,
    config: Record<string, unknown>,
    opts: { overlay?: Record<string, unknown> } = {},
  ): Promise<unknown> {
    return this.call(
      "POST",
      "/v1/config/validate",
      {
        config,
        ...(opts.overlay !== undefined ? { overlay: opts.overlay } : {}),
      },
      undefined,
      false,
      { "x-archway-workspace": workspaceHeader(workspace) },
    );
  }

  diffWorkspaceConfigV1(
    workspace: string,
    config: Record<string, unknown>,
    opts: { overlay?: Record<string, unknown>; prune?: boolean } = {},
  ): Promise<unknown> {
    return this.call(
      "POST",
      "/v1/config/diff",
      {
        config,
        ...(opts.overlay !== undefined ? { overlay: opts.overlay } : {}),
        ...(opts.prune !== undefined ? { prune: opts.prune } : {}),
      },
      undefined,
      opts.prune === true,
      { "x-archway-workspace": workspaceHeader(workspace) },
    );
  }

  async applyWorkspaceConfigV1(
    workspace: string,
    config: Record<string, unknown>,
    opts: {
      overlay?: Record<string, unknown>;
      dryRun?: boolean;
      prune?: boolean;
      authorizeDestructive?: boolean;
      expectedRevision?: string;
      expectedPlanHash?: string;
      idempotencyKey?: string;
    } = {},
  ): Promise<unknown> {
    const destructive = opts.authorizeDestructive === true;
    if (destructive && (opts.prune !== true || opts.dryRun !== false || !isConnectionsConfigV1(config) ||
        isLegacyConnectionsConfig(config) || !CONFIG_V1_REVISION_PATTERN.test(opts.expectedPlanHash ?? "") ||
        !CONFIG_V1_REVISION_PATTERN.test(opts.expectedRevision ?? ""))) {
      throw new Error("Destructive authorization requires a live v1 prune, reviewed plan and revision.");
    }
    const result = await this.call(
      "POST",
      "/v1/config/apply",
      {
        config,
        dry_run: opts.dryRun !== false,
        // Older strict servers must reject a live prune instead of deleting without review.
        ...(opts.prune && opts.dryRun === false ? { authorize_destructive: destructive } : {}),
        ...(opts.overlay !== undefined ? { overlay: opts.overlay } : {}),
        ...(opts.prune !== undefined ? { prune: opts.prune } : {}),
        ...(opts.expectedRevision !== undefined ? { expected_revision: opts.expectedRevision } : {}),
        ...(opts.expectedPlanHash !== undefined ? { plan_hash: opts.expectedPlanHash } : {}),
        ...(opts.idempotencyKey !== undefined ? { idempotency_key: opts.idempotencyKey } : {}),
      },
      undefined,
      destructive,
      {
        "x-archway-workspace": workspaceHeader(workspace),
        ...(opts.expectedRevision !== undefined ? { "if-match": `"${opts.expectedRevision}"` } : {}),
        ...(opts.idempotencyKey !== undefined ? { "idempotency-key": opts.idempotencyKey } : {}),
      },
    );
    if (!destructive) return result;

    const receipt = z.object({
      ok: z.literal(true), applied: z.literal(true), dry_run: z.literal(false), idempotent_replay: z.boolean(),
      previous_revision: z.literal(opts.expectedRevision!), plan_hash: z.literal(opts.expectedPlanHash!),
      revision: z.string().regex(CONFIG_V1_REVISION_PATTERN),
      plan: z.object({
        plan_hash: z.literal(opts.expectedPlanHash!),
        current_revision: z.literal(opts.expectedRevision!),
        prune: z.literal(true),
        summary: z.object({ create: z.int().nonnegative(), update: z.int().nonnegative(), delete: z.int().positive() }),
      }),
      applied_counts: z.record(z.string(), z.int().nonnegative()),
      warnings: z.array(z.string()),
    }).safeParse(result);
    if (!receipt.success) {
      throw new Error("Config deletion not confirmed. Verify the workspace before retrying.");
    }
    const { plan, applied_counts, warnings, ...verified } = receipt.data;
    const pruned = applied_counts.pruned;
    if (pruned === undefined) throw new Error("Missing deletion count. Verify the workspace before retrying.");
    const written = Object.values(applied_counts).reduce((sum, count) => sum + count, 0) - pruned;
    const complete = pruned === plan.summary.delete && written === plan.summary.create + plan.summary.update;
    return {
      ...verified,
      ok: complete,
      status: complete ? "executed" : "partial",
      pruned,
      expected_deletions: plan.summary.delete,
      written,
      expected_writes: plan.summary.create + plan.summary.update,
      warning_count: warnings.length,
      ...(!complete || warnings.length ? { message: "Check the workspace export and run a fresh diff before retrying." } : {}),
    };
  }
}
