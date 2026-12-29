// Typed client for the Connections Admin API (`/admin/v1`). Runs unchanged in Node (tests, scripts) and in the Studio page.
// Every path here is a route mounted by packages/server/src/app.ts, cdp/admin-crud.ts, cdp/routes.ts, cdp/cohort-sync.ts,
// cdp/decision-routes.ts, cdp/lift-routes.ts, cdp/frequency-cap-runtime.ts and sources/connector-routes.ts.

export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export type JsonRecord = { readonly [key: string]: Json };

/** What a failed call means to its caller. Views branch on `code`, never on the message. */
export type StudioErrorCode =
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "cdp_disabled"
  | "conflict"
  | "invalid_request"
  | "rate_limited"
  | "server_error"
  | "network"
  | "invalid_response";

export class StudioApiError extends Error {
  readonly code: StudioErrorCode;
  readonly status: number;
  /** The server's own error string (`stale_preview`, `unsettled_deliveries`, `compile_refused`, ...), when it sent one. */
  readonly serverError: string | null;
  readonly detail: string | null;
  /** The parsed error body, for errors that carry data (`changes` on `fields_incompatible`). Null when the body was not JSON. */
  readonly body: unknown;
  constructor(code: StudioErrorCode, status: number, serverError: string | null, detail: string | null, body: unknown = null) {
    super(detail ?? serverError ?? code);
    this.name = "StudioApiError";
    this.code = code;
    this.status = status;
    this.serverError = serverError;
    this.detail = detail;
    this.body = body;
  }
}

export const isCdpDisabled = (err: unknown): boolean => err instanceof StudioApiError && err.code === "cdp_disabled";

// ---- Payloads -------------------------------------------------------------------------------------------------------

export type ConsentScope = "marketing" | "analytics" | "denied" | "unknown";
export type DeliveryStatus = "pending" | "in_flight" | "delivered" | "maybe_delivered" | "dead" | "dropped" | "skipped" | "blocked_consent";
export type LogOutcome = "delivered" | "maybe_delivered" | "retry" | "dropped" | "dead" | "reauth" | "skipped" | "blocked_consent" | "isolated" | "dry_run";

export interface Workspace { readonly id: string; readonly slug: string; readonly name: string }
export interface Source {
  readonly id: string; readonly kind: string; readonly name: string; readonly key_prefix: string | null;
  readonly default_consent_scope: ConsentScope; readonly environment: string; readonly rate_limit_per_minute: number; readonly disabled: boolean;
}
export interface CatalogEntry { readonly type: string; readonly [key: string]: Json }
export interface Destination {
  readonly id: string; readonly type: string; readonly name: string; readonly enabled: boolean;
  readonly config: JsonRecord; readonly event_filter: JsonRecord; readonly consent_category: "marketing" | "analytics" | null;
  readonly test_mode: boolean; readonly credential_ref: string | null; readonly needs_reauth: boolean;
  readonly paused_reason: string | null; readonly retry_window_hours: number; readonly updated_at: string;
}
export interface DestinationHealth {
  readonly destination_id: string; readonly type: string; readonly enabled: boolean; readonly test_mode: boolean;
  readonly window_hours: number; readonly needs_reauth: boolean; readonly paused: boolean; readonly paused_reason: string | null;
  readonly counts: Readonly<Partial<Record<DeliveryStatus, number>>>;
  readonly success_rate: number | null;
  readonly queue: { readonly pending: number; readonly in_flight: number };
  readonly last_error: { readonly at: string; readonly outcome: string; readonly message: string | null; readonly http_status: number | null } | null;
  readonly last_success_at: string | null;
  readonly match_inputs: { readonly events: number; readonly present: Readonly<Record<string, number>> };
}
export type PurchaseMoney = "legacy" | "revenue" | "order_total";
export type RefundMoney = "legacy" | "refund";
export interface MoneyMapping { readonly purchase: PurchaseMoney; readonly refund: RefundMoney }
export interface MoneyDestination { readonly id: string; readonly name: string; readonly type: string; readonly enabled: boolean; readonly money: MoneyMapping }
export interface MoneyResult {
  readonly destination_id: string; readonly type: string; readonly name: string; readonly enabled: boolean;
  readonly before: MoneyMapping; readonly after: MoneyMapping; readonly revision: string; readonly unsettled: number; readonly applied: boolean;
  readonly sample: { readonly examined: number; readonly changed: number; readonly unchanged: number; readonly missing: number };
}
export interface ReplayResult { readonly [key: string]: Json }
export interface TestSendResult {
  readonly decision: JsonRecord; readonly test_mode?: boolean; readonly dry_run?: boolean; readonly vendor_event?: string;
  readonly match_inputs?: readonly string[]; readonly http?: Json; readonly outcomes?: readonly JsonRecord[];
}
export interface EventDelivery { readonly destination_id: string; readonly status: DeliveryStatus; readonly attempts: number; readonly last_error: string | null }
export interface InspectedEvent {
  readonly id: number; readonly event_id: string; readonly event_name: string; readonly source_id: string;
  readonly occurred_at: string; readonly received_at: string; readonly consent_scope: ConsentScope;
  /** Masked by the server: identity values replaced, click ids reduced to "present". */
  readonly payload: JsonRecord;
  readonly deliveries: readonly EventDelivery[];
}
export interface DeliveryLogEntry {
  readonly id: number; readonly destinationId: string; readonly deliveryId: string; readonly eventId: string; readonly attempt: number;
  readonly outcome: LogOutcome; readonly responseStatus: number | null; readonly error: string | null; readonly durationMs: number | null; readonly createdAt: string;
}
export interface DeliveryLogPage { readonly entries: readonly DeliveryLogEntry[]; readonly next_before_id: number | null }
export interface TraceObservation {
  readonly event_id: string; readonly event_name?: string; readonly source_kind: string; readonly source_name: string;
  readonly occurred_at: string; readonly received_at: string; readonly consent_scope: ConsentScope; readonly consent_stated: boolean;
  readonly currency: string | null; readonly value_minor: number | null; readonly payload: JsonRecord;
}
export interface TraceRefund {
  readonly event_id: string; readonly refund_id: string | null; readonly occurred_at: string; readonly received_at: string;
  readonly consent_scope: ConsentScope; readonly currency: string | null; readonly value_minor: number | null;
}
export interface TraceDelivery {
  readonly event_id: string; readonly event_name: string | null; readonly trust: number; readonly destination_id: string;
  readonly destination_name: string; readonly destination_type: string; readonly status: DeliveryStatus; readonly attempts: number;
  readonly delivered_at: string | null; readonly last_error: string | null; readonly match_inputs: readonly string[] | null;
}
export interface TraceRejection { readonly id: string; readonly topic: string; readonly code: string; readonly error: string; readonly refund_id: string | null; readonly created_at: string }
export interface OrderTrace {
  readonly order_id: string; readonly paired_shop: boolean;
  readonly verified_purchase: TraceObservation | null;
  readonly browser_observations: readonly TraceObservation[];
  readonly refunds: readonly TraceRefund[];
  readonly refund_total_minor: number;
  readonly deliveries: readonly TraceDelivery[];
  readonly engine_rejections: readonly TraceRejection[];
}
export interface EngineRejection extends TraceRejection { readonly source_id: string; readonly order_id: string | null }
export interface OrderAttributionPage { readonly rows: readonly JsonRecord[]; readonly next_cursor: string | null }
export interface GrowthOverview {
  readonly window: { readonly days: number; readonly from: string; readonly to: string; readonly environment: string | null };
  readonly engine: "clickhouse" | "postgres";
  readonly totals: { readonly events: number; readonly page_views: number; readonly unique_instances: number; readonly leads: number; readonly sign_ups: number };
  readonly consent: readonly { readonly scope: string; readonly events: number }[];
  readonly destinations: readonly {
    readonly id: string; readonly name: string; readonly type: string; readonly enabled: boolean; readonly test_mode: boolean;
    readonly paused_reason: string | null; readonly needs_reauth: boolean; readonly delivered: number; readonly failed: number;
    readonly blocked_consent: number; readonly pending: number; readonly success_rate: number | null;
  }[];
}
export type EnforcementMode = "observe" | "quarantine" | "drop";
export type PlanStatus = "draft" | "active" | "disabled";
export interface TrackingPlan {
  readonly id: string; readonly name: string; readonly status: PlanStatus; readonly enforcement_mode: EnforcementMode;
  readonly rules: JsonRecord; readonly version: number; readonly created_at: string; readonly updated_at: string;
}
export interface TrackingPlanInput { readonly name: string; readonly status: PlanStatus; readonly enforcement_mode: EnforcementMode; readonly rules: JsonRecord }
export interface TrackingViolation {
  readonly id: number; readonly source_id: string; readonly plan_id: string; readonly event_id: string; readonly event_name: string;
  readonly rule_code: string; readonly action_taken: string; readonly sample_path: string | null; readonly occurred_at: string;
}
export interface Erasure {
  readonly id: string; readonly reference: string | null; readonly status: "completed" | "partial"; readonly events_deleted: number;
  readonly deliveries_cancelled: number; readonly stopped_before_send: number; readonly in_flight_cancelled: number;
  readonly sinks: Json; readonly key_count: number; readonly requested_at: string; readonly completed_at: string | null;
}
export interface ErasureSubject { readonly email?: string; readonly phone?: string; readonly user_id?: string; readonly instance_id?: string; readonly reference?: string }

export type FieldPrivacy = "approved" | "redacted" | "sync_only" | "sync_blocked" | "blocked";
export interface DataGraphField { readonly name: string; readonly valueType: string; readonly privacy?: FieldPrivacy; readonly sensitivity: string; readonly allowed_uses?: readonly string[] }
export interface DataGraphModel {
  readonly name: string; readonly kind: string; readonly tableName: string; readonly primaryKey: string;
  readonly columns: Readonly<Record<string, DataGraphField>>;
  readonly relations?: readonly { readonly name: string; readonly targetModel: string; readonly cardinality: string }[];
}
export interface DataGraph {
  readonly parentModel: string; readonly models: Readonly<Record<string, DataGraphModel>>;
  readonly traits?: Readonly<Record<string, DataGraphField>>; readonly eventProperties?: Readonly<Record<string, DataGraphField>>;
}
export interface DataGraphResponse { readonly graph: DataGraph; readonly version: number; readonly isDefault: boolean }
export interface SavedAudience {
  readonly holdout_pct?: number;
  readonly audience_id: string; readonly name: string; readonly portability_tier: string; readonly ir_json: Json;
  readonly created_at: string; readonly updated_at: string; readonly graph_usable: boolean;
}
export type AudienceDialect = "postgres" | "clickhouse";
export type AudienceContext = "analytics" | "internal_personalization" | "external_sync" | "segmentation" | "personalization" | "warehouse_export" | "external_destination";
export interface CompiledAudience {
  readonly dialect: string; readonly tier: string; readonly sql: string; readonly params: readonly Json[];
  readonly portabilityTier: string; readonly guardrails: readonly string[];
}
export interface AudienceExplanation {
  readonly audience_id: string; readonly profile_id: string; readonly matched: boolean; readonly reason?: string;
  readonly suppressed?: boolean; readonly logic?: string;
  readonly clauses: readonly { readonly kind: string; readonly description: string; readonly matched: boolean }[];
}
export interface StaticList { readonly list_id: string; readonly name: string; readonly description: string | null; readonly created_at: string; readonly updated_at: string }
export interface Profile {
  readonly profile_id: string; readonly collection: string; readonly attributes: JsonRecord; readonly traits: JsonRecord;
  readonly audiences: JsonRecord; readonly suppressed: boolean; readonly created_at: string; readonly updated_at: string;
}
export interface JourneySummary {
  readonly journey_id: string; readonly name: string; readonly status: string; readonly updated_at: string;
  readonly latest_version_num: number | null; readonly active_runs: number;
}
export type JourneyNodeStatus = "draft" | "manual" | "live" | "disabled";
export interface JourneyDetail {
  readonly journey_id: string;
  readonly name: string;
  readonly version_num: number | null;
  readonly graph: Json;
  readonly node_statuses: Readonly<Record<string, JourneyNodeStatus>>;
}
export interface JourneyRun {
  readonly run_id: string; readonly profile_id: string; readonly current_node_id: string | null; readonly status: string;
  readonly next_wake_at: string | null; readonly created_at: string; readonly updated_at: string;
}
export interface SimulationProfileInput {
  readonly profileId: string; readonly attributes?: JsonRecord; readonly correlationKey?: string; readonly consentEmailSubscribed?: boolean;
  readonly futureEvents?: readonly { readonly eventName: string; readonly atOffsetSec: number; readonly correlationKey?: string; readonly properties?: JsonRecord }[];
}
export interface SimulationStep { readonly nodeId: string; readonly nodeType: string; readonly atOffsetSec: number; readonly outcome: string }
export interface SimulationReport {
  readonly journeyId: string; readonly versionId: string; readonly horizonSec: number;
  readonly tileArrivals: Readonly<Record<string, number>>;
  readonly profiles: readonly {
    readonly profileId: string; readonly finalStatus: string; readonly exitReason?: string;
    readonly messagesWouldSend: readonly { readonly nodeId: string; readonly channel: string; readonly templateVersionId: string }[];
    readonly holdoutArms: readonly { readonly nodeId: string; readonly armKey: string; readonly isHoldout: boolean; readonly bucket: number }[];
    readonly trace: readonly SimulationStep[];
  }[];
}
export interface AudienceSync {
  readonly sync_id: string; readonly audience_id: string; readonly name: string; readonly destination_type: string;
  readonly enabled: boolean; readonly schedule_minutes: number; readonly last_synced_at: string | null; readonly last_generation: number;
}
export interface CohortOutbox {
  readonly counts: { readonly pending: number; readonly leased: number; readonly delivered: number; readonly dead_letter: number; readonly [status: string]: number };
  readonly rows: readonly JsonRecord[];
}
export interface AudienceSyncCreate {
  readonly audience_id: string; readonly name: string; readonly destination_type: string;
  readonly config: Readonly<Record<string, string>>; readonly credentials: Readonly<Record<string, string>>;
  readonly enabled?: boolean; readonly schedule_minutes?: number;
}
/** Everything a sync lets you change. `enabled: false` is the only pause and `true` the only resume. */
export interface AudienceSyncPatch {
  readonly enabled?: boolean; readonly name?: string; readonly schedule_minutes?: number; readonly credentials?: Readonly<Record<string, string>>;
}

export type ObjectFieldType = "string" | "number" | "integer" | "boolean" | "date" | "datetime";
export const OBJECT_FIELD_TYPES: readonly ObjectFieldType[] = ["string", "number", "integer", "boolean", "date", "datetime"];
export interface ObjectFieldDef { readonly type: ObjectFieldType; readonly required: boolean }
export interface ObjectType {
  readonly object_type_id: string; readonly slug: string; readonly name: string;
  readonly fields: Readonly<Record<string, ObjectFieldDef>>; readonly created_at: string; readonly updated_at: string;
}
export interface ObjectRecord {
  readonly object_type: string; readonly record_id: string; readonly profile_id: string | null; readonly attributes: JsonRecord;
  readonly created_at: string; readonly updated_at: string;
}
export interface ObjectRecordInput { readonly record_id: string; readonly profile_id?: string; readonly attributes?: JsonRecord }
export interface ObjectUpsertResult { readonly created: number; readonly updated: number; readonly unchanged: number }

export type CsvConsent = "subscribed" | "unsubscribed" | "not_subscribed";
export type CsvImportQuery = {
  readonly source?: string;
  readonly default_email_consent?: CsvConsent;
  readonly default_sms_consent?: CsvConsent;
  readonly tcpa_sender_id?: string;
  readonly tcpa_disclosure_hash?: string;
};
export interface CsvRowMessage { readonly row: number; readonly message: string }
export interface CsvImportResult { readonly imported: number; readonly updated: number; readonly skipped: number; readonly errors: readonly CsvRowMessage[]; readonly warnings: readonly CsvRowMessage[] }

export type SuppressionChannel = "email" | "sms" | "push";
export type SuppressionFilters = {
  readonly channel?: SuppressionChannel | "all"; readonly reason?: string; readonly source?: string;
  readonly since?: string; readonly until?: string; readonly limit?: number; readonly cursor?: string;
};
export interface Suppression {
  readonly profile_id: string; readonly channel: string; readonly reason: string | null; readonly source: string;
  readonly since: string; readonly email: string | null; readonly phone: string | null;
}
export interface SuppressionPage { readonly suppressions: readonly Suppression[]; readonly next_cursor: string | null }
export interface BulkSuppressInput {
  readonly entries: readonly { readonly email?: string; readonly phone?: string }[];
  readonly channel: SuppressionChannel | "all"; readonly reason: string; readonly source?: string;
}
export interface BulkSuppressResult { readonly suppressed: number; readonly skipped: number; readonly errors: readonly JsonRecord[]; readonly erased: number; readonly created_profiles: number }
export type UnsuppressInput =
  | { readonly email: string; readonly channel: SuppressionChannel | "all"; readonly reason: string }
  | { readonly phone: string; readonly channel: SuppressionChannel | "all"; readonly reason: string }
  | { readonly profile_id: string; readonly channel: SuppressionChannel | "all"; readonly reason: string };
export interface UnsuppressResult { readonly profile_id: string; readonly channel: string; readonly unsuppressed: boolean; readonly channels: readonly string[]; readonly profile_suppressed: boolean }

export interface RetlSync {
  readonly id: string; readonly name: string; readonly enabled: boolean; readonly driver: string; readonly event_name: string;
  readonly sync_mode: string; readonly schedule_minutes: number | null; readonly last_run_at: string | null;
  readonly last_run_status: "ok" | "error" | "cancelled" | null; readonly last_run_error: string | null; readonly last_run_summary: Json;
}

// Profile Decision API (cdp/decision-routes.ts). The body is strict: unknown keys answer 400.
export type DecisionField = "traits" | "audiences" | "scores" | "holdouts" | "consent";
export interface ProfileDecisionInput {
  readonly profile_id?: string; readonly customer_id?: string; readonly email?: string; readonly phone?: string;
  readonly external_id?: string; readonly instance_id?: string;
  readonly fields?: readonly DecisionField[]; readonly trait_keys?: readonly string[]; readonly bypass_cache?: boolean;
}
export interface DecisionHoldout { readonly journey_id: string; readonly split_node_id: string; readonly arm: string; readonly is_holdout: boolean; readonly assigned_at: string }
export type ProfileDecisionResponse =
  | { readonly status: "not_found"; readonly as_of: string }
  | { readonly status: "erased"; readonly as_of: string; readonly profile_id: string | null }
  | {
    readonly status: "resolved"; readonly as_of: string; readonly profile_id: string;
    /** For email and phone matches the value is a hash, never the raw identifier. */
    readonly matched_by: { readonly id_type: string; readonly id_value_norm: string };
    readonly traits?: JsonRecord; readonly audiences?: readonly { readonly audience_id: string; readonly name: string | null }[];
    readonly scores?: JsonRecord; readonly holdouts?: readonly DecisionHoldout[];
    readonly consent?: Readonly<Record<string, string>>;
    /** Only resolved decisions are cached, so only they say whether this read was a hit. */
    readonly cache: { readonly hit: boolean };
  };

// Journey holdout lift (cdp/lift-routes.ts, report built by connections-cdp holdout-lift.ts). Money is in minor units.
export type JourneyLiftQuery = {
  readonly currency: string; readonly windowDays?: number; readonly minProfilesPerArm?: number; readonly asOf?: string;
  readonly splitNodeId?: string; readonly cupedLookbackDays?: number; readonly expectedHoldoutShare?: number; readonly sequentialAlpha?: number;
};
export interface HoldoutArmReport {
  readonly profiles: number; readonly converters: number; readonly conversion_rate: number | null; readonly gross_revenue_minor: number;
  readonly refunds_minor: number; readonly net_revenue_minor: number; readonly net_revenue_per_user_minor: number | null;
}
export interface JourneyHoldoutLiftResponse {
  readonly journey_id: string; readonly split_node_id?: string | null; readonly currency: string; readonly window_days: number; readonly as_of: string;
  readonly engine: "wasm" | "typescript"; readonly primary_metric: "net_revenue_per_user"; readonly min_profiles_per_arm: number;
  readonly arms: { readonly treatment: HoldoutArmReport; readonly holdout: HoldoutArmReport };
  readonly conversion: {
    readonly absolute_lift: number | null; readonly relative_lift_pct: number | null; readonly ci95: readonly [number, number] | null;
    readonly z: number | null; readonly p_value: number | null; readonly statistically_significant: boolean;
  };
  readonly net_revenue_per_user: {
    readonly absolute_lift_minor: number | null; readonly relative_lift_pct: number | null; readonly ci95_minor: readonly [number, number] | null;
    readonly t: number | null; readonly df: number | null; readonly p_value: number | null; readonly statistically_significant: boolean;
  };
  readonly incremental_net_revenue_minor: number | null; readonly incremental_net_revenue_ci95_minor: readonly [number, number] | null;
  readonly statistically_significant: boolean; readonly insufficient_sample: boolean;
  readonly warnings: readonly ("insufficient_sample" | "srm_detected")[];
  readonly excluded_profiles: { readonly suppressed: number; readonly erased: number };
  readonly srm?: { readonly expected_holdout_share: number; readonly observed_holdout_share: number; readonly chi_squared: number; readonly p_value: number; readonly detected: boolean };
  readonly cuped?: {
    readonly lookback_days?: number; readonly theta: number; readonly variance_reduction_pct: number; readonly adjusted_lift_minor: number;
    readonly adjusted_relative_lift_pct: number | null; readonly adjusted_ci95_minor: readonly [number, number]; readonly t: number | null; readonly df: number;
    readonly p_value: number; readonly statistically_significant: boolean; readonly incremental_net_revenue_minor: number;
    readonly incremental_net_revenue_ci95_minor: readonly [number, number];
  };
  readonly sequential?: {
    readonly method: "msprt"; readonly alpha: number; readonly revenue_basis: "cuped" | "raw";
    readonly conversion: { readonly mixing_variance: number; readonly always_valid_p_value: number; readonly confidence_sequence: readonly [number, number]; readonly statistically_significant: boolean } | null;
    readonly net_revenue_per_user: { readonly mixing_variance: number; readonly always_valid_p_value: number; readonly confidence_sequence_minor: readonly [number, number]; readonly statistically_significant: boolean } | null;
  };
}

// Workspace frequency caps (policy shape from connections-cdp frequency-cap.ts). The server fills workspaceId.
export type FrequencyCapChannel = "email" | "sms" | "push" | "in_app";
export type FrequencyCapScope = "all_channels" | FrequencyCapChannel;
export interface FrequencyCapRuleDto { readonly id: string; readonly scope: FrequencyCapScope; readonly maxSends: number; readonly windowSec: number; readonly allowTransactionalOverride?: boolean }
export interface FrequencyCapPolicyDto {
  readonly workspaceId?: string;
  readonly rules: readonly FrequencyCapRuleDto[];
  readonly cooldownSec?: Readonly<Partial<Record<FrequencyCapScope, number>>>;
  readonly quietHours?: { readonly startHour: number; readonly endHour: number; readonly timezone: string };
}
export interface FrequencyCapEvalInput {
  readonly profile_id?: string;
  readonly channel: FrequencyCapChannel;
  readonly at?: string;
  readonly transactional?: boolean;
  /** A draft policy to dry-run instead of the saved workspace policy. */
  readonly policy?: FrequencyCapPolicyDto;
  readonly prior_sends?: readonly { readonly channel: FrequencyCapChannel; readonly sent_at: string; readonly transactional?: boolean }[];
}
export type FrequencyCapVerdictDto =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly reason: "channel_cap" | "global_cap" | "cooldown" | "quiet_hours"; readonly retryAfterSec: number; readonly matchedRuleId?: string };
export interface FrequencyCapEvalResponse {
  readonly verdict: FrequencyCapVerdictDto;
  readonly policy_applied: boolean;
  readonly prior_send_count: number;
  readonly at: string;
}

// Declarative source connectors (sources/connector-routes.ts). Preview and the Studio's replay plans write nothing.
export interface SourceConnectorSummary {
  readonly provider: string; readonly label: string; readonly version: number;
  readonly signature: { readonly scheme: string; readonly headers: readonly string[]; readonly encoding: string; readonly timestamp: string; readonly toleranceSec: number };
  readonly topicHeader?: string;
  readonly events: readonly { readonly topic: string; readonly eventName: string; readonly type: "track" | "identify"; readonly description: string }[];
  readonly consent: readonly string[];
}
export interface SourceConnectorPreviewInput {
  readonly payload?: Json;
  /** The topic header, for providers whose body does not name it (Recharge). */
  readonly topic?: string;
  /** Checks a captured delivery's signature against the source's sealed secret. */
  readonly signature?: { readonly source_id: string; readonly headers: Readonly<Record<string, string>>; readonly raw_body: string; readonly method?: string; readonly uri?: string };
}
export interface SourceConnectorReplayInput {
  readonly source_id: string;
  readonly deliveries: readonly { readonly payload: Json; readonly topic?: string }[];
  readonly checkpoint?: Json;
  readonly window?: { readonly since?: string; readonly until?: string; readonly limit?: number };
}

// ---- Client ---------------------------------------------------------------------------------------------------------

export interface StudioApiClientOptions {
  /** Admin key or Console OIDC JWT. Sent only as `Authorization: Bearer`. */
  readonly token: string;
  /** Workspace slug or UUID. */
  readonly workspace: string;
  /** Defaults to `/admin/v1`, same origin. Tests pass an absolute loopback URL. */
  readonly apiBase?: string;
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
  /** Extra fetch options. The Studio page adds `mode: "same-origin"`. */
  readonly init?: RequestInit;
}

type Query = Readonly<Record<string, string | number | boolean | undefined>>;
type Method = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

const WORKSPACE_RE = /^[A-Za-z0-9][A-Za-z0-9-]{1,62}$/;

function codeFor(status: number, serverError: string | null): StudioErrorCode {
  if (serverError === "cdp_disabled" || serverError === "CDP_DISABLED") return "cdp_disabled";
  if (status === 401) return "unauthorized";
  if (status === 403) return "forbidden";
  if (status === 404) return "not_found";
  if (status === 409) return "conflict";
  if (status === 429) return "rate_limited";
  if (status >= 400 && status < 500) return "invalid_request";
  return "server_error";
}

function errorFields(body: unknown): { serverError: string | null; detail: string | null } {
  if (!body || typeof body !== "object") return { serverError: null, detail: null };
  const rec = body as Record<string, unknown>;
  const raw = rec.error;
  if (typeof raw === "string") return { serverError: raw, detail: typeof rec.detail === "string" ? rec.detail : null };
  if (raw && typeof raw === "object") {
    const nested = raw as Record<string, unknown>;
    return { serverError: typeof nested.code === "string" ? nested.code : null, detail: typeof nested.message === "string" ? nested.message : null };
  }
  return { serverError: null, detail: null };
}

export class StudioApiClient {
  #readOnly = false;
  get readOnly() { return this.#readOnly; }
  readonly workspace: string;
  #token: string;
  readonly #base: string;
  readonly #fetch: typeof fetch;
  readonly #signal: AbortSignal | undefined;
  readonly #init: RequestInit;

  constructor(options: StudioApiClientOptions) {
    if (!WORKSPACE_RE.test(options.workspace)) throw new StudioApiError("invalid_request", 0, null, "workspace must be a slug or UUID");
    if (!options.token || /\s/.test(options.token)) throw new StudioApiError("invalid_request", 0, null, "token must be a single bearer credential");
    this.workspace = options.workspace;
    this.#token = options.token;
    this.#base = (options.apiBase ?? "/admin/v1").replace(/\/+$/, "");
    this.#fetch = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.#signal = options.signal;
    this.#init = options.init ?? {};
  }

  /** Drops the credential. Every later call fails with `unauthorized` without touching the network. */
  forget(): void {
    this.#token = "";
  }

  get #ws(): string {
    return `/workspaces/${encodeURIComponent(this.workspace)}`;
  }

  /** One transport for JSON and text bodies. Returns the response text of a 2xx; every failure becomes a StudioApiError. */
  async #send(method: Method, path: string, wire: { readonly body?: string; readonly contentType?: string; readonly accept: string }, query?: Query): Promise<string> {
    if (!this.#token) throw new StudioApiError("unauthorized", 0, null, "disconnected");
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query ?? {})) if (value !== undefined && value !== "") params.set(key, String(value));
    const search = params.toString();
    const url = this.#base + path + (search ? `?${search}` : "");
    let response: Response;
    try {
      response = await this.#fetch(url, {
        credentials: "omit", cache: "no-store", redirect: "error", ...this.#init,
        method, signal: this.#signal,
        headers: { Authorization: `Bearer ${this.#token}`, Accept: wire.accept, ...(wire.contentType ? { "Content-Type": wire.contentType } : {}) },
        body: wire.body,
      });
    } catch (err) {
      if (this.#signal?.aborted) throw err;
      throw new StudioApiError("network", 0, null, "request failed");
    }
    const text = await response.text();
    if (!response.ok) {
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      const { serverError, detail } = errorFields(parsed);
      throw new StudioApiError(codeFor(response.status, serverError), response.status, serverError, detail, parsed);
    }
    if (method === "GET" && path === `${this.#ws}/destinations`) {
      this.#readOnly = response.headers.get("X-Connections-Role") === "read_only";
    }
    return text;
  }

  async #call<T>(method: Method, path: string, body?: unknown, query?: Query): Promise<T> {
    const text = await this.#send(method, path, {
      accept: "application/json",
      ...(body === undefined ? {} : { body: JSON.stringify(body), contentType: "application/json" }),
    }, query);
    if (!text) return null as T;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new StudioApiError("invalid_response", 200, null, "response was not JSON");
    }
  }

  /** A text/csv request body (when `csv` is given) and/or a text response. Errors are still JSON and map the same way. */
  #text(method: Method, path: string, csv?: string, query?: Query): Promise<string> {
    return this.#send(method, path, { accept: "text/csv, application/json;q=0.5", ...(csv === undefined ? {} : { body: csv, contentType: "text/csv" }) }, query);
  }

  async #csvCall<T>(path: string, csv: string, query?: Query): Promise<T> {
    const text = await this.#send("POST", path, { accept: "application/json", body: csv, contentType: "text/csv" }, query);
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new StudioApiError("invalid_response", 200, null, "response was not JSON");
    }
  }

  /** CDP routes are not mounted when the server runs with CONNECTIONS_CDP_ENABLED=0, so a collection read answers 404. */
  async #cdpCollection<T>(path: string, query?: Query): Promise<T> {
    try {
      return await this.#call<T>("GET", this.#ws + path, undefined, query);
    } catch (err) {
      if (err instanceof StudioApiError && err.status === 404) throw new StudioApiError("cdp_disabled", 404, err.serverError, "CDP is disabled on this server");
      throw err;
    }
  }

  #id(value: string): string {
    if (!value || value === "." || value === "..") {
      throw new StudioApiError("invalid_request", 0, "invalid_path", "Identifier must not be empty or a dot segment");
    }
    return encodeURIComponent(value);
  }

  // Workspaces, sources, destinations, catalog
  listWorkspaces() { return this.#call<readonly Workspace[]>("GET", "/workspaces"); }
  listSources() { return this.#call<readonly Source[]>("GET", `${this.#ws}/sources`); }
  destinationCatalog() { return this.#call<{ readonly destinations: readonly CatalogEntry[] }>("GET", "/destinations/catalog"); }
  listDestinations() { return this.#call<readonly Destination[]>("GET", `${this.#ws}/destinations`); }
  destinationHealth(id: string, hours?: number) {
    return this.#call<DestinationHealth>("GET", `${this.#ws}/destinations/${this.#id(id)}/health`, undefined, { hours });
  }
  replayDestination(id: string, range: { readonly from: string; readonly to: string; readonly mode: "failed" | "all" }) {
    return this.#call<ReplayResult>("POST", `${this.#ws}/destinations/${this.#id(id)}/replay`, range);
  }
  /** Always requests test mode. Use the reply to identify simulation or vendor acceptance. */
  testSend(id: string, input: { readonly event?: JsonRecord; readonly source_id?: string } = {}) {
    return this.#call<TestSendResult>("POST", `${this.#ws}/destinations/${this.#id(id)}/test-send`, input);
  }
  listMoneyDestinations() { return this.#call<{ readonly destinations: readonly MoneyDestination[] }>("GET", `${this.#ws}/destination-money`); }
  previewMoney(id: string, money: MoneyMapping) {
    return this.#call<MoneyResult>("POST", `${this.#ws}/destinations/${this.#id(id)}/money`, { money });
  }
  /** Revision-fenced: the server answers 409 `stale_preview` when anything changed since the preview that issued `revision`. */
  applyMoney(id: string, money: MoneyMapping, revision: string) {
    return this.#call<MoneyResult>("POST", `${this.#ws}/destinations/${this.#id(id)}/money`, { money, revision });
  }
  analyticsOverview(query: { readonly days?: number; readonly environment?: "production" | "preview" | "test" } = {}) {
    return this.#call<GrowthOverview>("GET", `${this.#ws}/analytics/overview`, undefined, query);
  }

  // Events, delivery log, order trace
  listEvents(query: { readonly source_id?: string; readonly destination_id?: string; readonly event_name?: string; readonly limit?: number } = {}) {
    return this.#call<readonly InspectedEvent[]>("GET", `${this.#ws}/events`, undefined, query);
  }
  deliveryLog(query: { readonly destination_id?: string; readonly status?: LogOutcome; readonly event_id?: string; readonly before_id?: number; readonly limit?: number } = {}) {
    return this.#call<DeliveryLogPage>("GET", `${this.#ws}/log`, undefined, query);
  }
  traceOrder(orderId: string) { return this.#call<OrderTrace>("GET", `${this.#ws}/orders/${this.#id(orderId)}/trace`); }
  engineRejections(query: { readonly order_id?: string; readonly limit?: number } = {}) {
    return this.#call<readonly EngineRejection[]>("GET", `${this.#ws}/engine-rejections`, undefined, query);
  }
  orderAttribution(query: { readonly from?: string; readonly to?: string; readonly cursor?: string; readonly limit?: number } = {}) {
    return this.#call<OrderAttributionPage>("GET", `${this.#ws}/order-attribution`, undefined, query);
  }

  // Tracking plans, violations, erasures
  listTrackingPlans() { return this.#call<{ readonly tracking_plans: readonly TrackingPlan[] }>("GET", `${this.#ws}/tracking-plans`); }
  putTrackingPlan(plan: TrackingPlanInput) { return this.#call<TrackingPlan>("PUT", `${this.#ws}/tracking-plans`, plan); }
  trackingViolations(limit?: number) {
    return this.#call<{ readonly violations: readonly TrackingViolation[] }>("GET", `${this.#ws}/tracking-plans/violations`, undefined, { limit });
  }
  listErasures() { return this.#call<readonly Erasure[]>("GET", `${this.#ws}/erasures`); }
  requestErasure(subject: ErasureSubject) { return this.#call<JsonRecord>("POST", `${this.#ws}/erasures`, subject); }

  // Composable CDP
  dataGraph() { return this.#cdpCollection<DataGraphResponse>("/cdp/data-graph"); }
  listAudiences() { return this.#cdpCollection<{ readonly audiences: readonly SavedAudience[] }>("/cdp/audiences"); }
  compileAudience(input: { readonly ir: Json; readonly dialect?: AudienceDialect; readonly context?: AudienceContext }) {
    return this.#call<CompiledAudience>("POST", `${this.#ws}/cdp/audiences/compile`, input);
  }
  saveAudience(input: { readonly name: string; readonly ir: Json; readonly audience_id?: string }) {
    return this.#call<{ readonly audience_id: string; readonly name: string; readonly portability_tier: string }>("POST", `${this.#ws}/cdp/audiences`, input);
  }
  explainAudience(audienceId: string, profileId: string) {
    return this.#call<AudienceExplanation>("POST", `${this.#ws}/cdp/audiences/${this.#id(audienceId)}/explain`, { profile_id: profileId });
  }
  listLists() { return this.#cdpCollection<{ readonly lists: readonly StaticList[] }>("/cdp/lists"); }
  createList(input: { readonly name: string; readonly description?: string }) { return this.#call<StaticList>("POST", `${this.#ws}/cdp/lists`, input); }
  listMembers(listId: string) { return this.#call<JsonRecord>("GET", `${this.#ws}/cdp/lists/${this.#id(listId)}/members`); }
  addListMembers(listId: string, profileIds: readonly string[]) {
    return this.#call<{ readonly list_id: string; readonly added: number }>("POST", `${this.#ws}/cdp/lists/${this.#id(listId)}/members/add`, { profile_ids: profileIds });
  }
  removeListMembers(listId: string, profileIds: readonly string[]) {
    return this.#call<{ readonly list_id: string; readonly removed: number }>("POST", `${this.#ws}/cdp/lists/${this.#id(listId)}/members/remove`, { profile_ids: profileIds });
  }
  listProfiles(query: { readonly search?: string; readonly audience_id?: string; readonly limit?: number; readonly offset?: number } = {}) {
    return this.#cdpCollection<{ readonly profiles: readonly Profile[]; readonly count: number }>("/cdp/profiles", query);
  }
  getProfile(profileId: string) { return this.#call<JsonRecord>("GET", `${this.#ws}/cdp/profiles/${this.#id(profileId)}`); }
  listJourneys() { return this.#cdpCollection<{ readonly journeys: readonly JourneySummary[] }>("/cdp/journeys"); }
  getJourney(journeyId: string) {
    return this.#call<JourneyDetail>("GET", `${this.#ws}/cdp/journeys/${this.#id(journeyId)}`);
  }
  simulateJourney(input: { readonly graph: Json; readonly profiles: readonly SimulationProfileInput[]; readonly horizon_sec?: number; readonly node_statuses?: Readonly<Record<string, JourneyNodeStatus>> }) {
    return this.#call<SimulationReport>("POST", `${this.#ws}/cdp/journeys/simulate`, input);
  }
  journeyRuns(journeyId: string, query: { readonly status?: string; readonly limit?: number } = {}) {
    return this.#call<{ readonly journey_id: string; readonly runs: readonly JourneyRun[] }>("GET", `${this.#ws}/cdp/journeys/${this.#id(journeyId)}/runs`, undefined, query);
  }
  setJourneyNodeStatus(journeyId: string, nodeId: string, status: JourneyNodeStatus, expectedVersion?: number) {
    return this.#call<{ readonly journey_id: string; readonly node_id: string; readonly status: JourneyNodeStatus }>(
      "PATCH", `${this.#ws}/cdp/journeys/${this.#id(journeyId)}/nodes/${this.#id(nodeId)}/status`, { status, ...(expectedVersion === undefined ? {} : { expected_version_num: expectedVersion }) },
    );
  }
  listAudienceSyncs() { return this.#cdpCollection<readonly AudienceSync[]>("/cdp/audience-syncs"); }
  cohortOutbox() { return this.#cdpCollection<CohortOutbox>("/cdp/cohort-outbox"); }
  createAudienceSync(input: AudienceSyncCreate) { return this.#call<AudienceSync>("POST", `${this.#ws}/cdp/audience-syncs`, input); }
  updateAudienceSync(syncId: string, patch: AudienceSyncPatch) { return this.#call<AudienceSync>("PATCH", `${this.#ws}/cdp/audience-syncs/${this.#id(syncId)}`, patch); }
  /** 409 `drain_required` while members are still synced downstream: pause first and let the outbox drain. */
  deleteAudienceSync(syncId: string) { return this.#call<{ readonly deleted: boolean }>("DELETE", `${this.#ws}/cdp/audience-syncs/${this.#id(syncId)}`); }
  runAudienceSync(syncId: string) { return this.#call<JsonRecord>("POST", `${this.#ws}/cdp/audience-syncs/${this.#id(syncId)}/run`, {}); }

  // Custom objects
  listObjectTypes() { return this.#cdpCollection<{ readonly types: readonly ObjectType[] }>("/cdp/objects/types"); }
  /** 201 creates, 200 updates. 409 `fields_incompatible` (with `changes` on `err.body`) once the type has records. */
  putObjectType(input: { readonly slug: string; readonly name: string; readonly fields: Readonly<Record<string, ObjectFieldDef>> }) {
    return this.#call<ObjectType>("POST", `${this.#ws}/cdp/objects/types`, input);
  }
  listObjectRecords(slug: string, query: { readonly limit?: number; readonly cursor?: string; readonly profile_id?: string } = {}) {
    return this.#call<{ readonly records: readonly ObjectRecord[]; readonly next_cursor: string | null }>("GET", `${this.#ws}/cdp/objects/${this.#id(slug)}/records`, undefined, query);
  }
  upsertObjectRecord(slug: string, record: ObjectRecordInput) {
    return this.#call<ObjectUpsertResult>("POST", `${this.#ws}/cdp/objects/${this.#id(slug)}/records`, record);
  }
  upsertObjectRecords(slug: string, records: readonly ObjectRecordInput[]) {
    return this.#call<ObjectUpsertResult>("POST", `${this.#ws}/cdp/objects/${this.#id(slug)}/records`, { records });
  }

  // CSV import and export
  importProfilesCsv(csv: string, query: CsvImportQuery = {}) { return this.#csvCall<CsvImportResult>(`${this.#ws}/cdp/profiles/import-csv`, csv, query); }
  exportAudienceCsv(audienceId: string) { return this.#text("GET", `${this.#ws}/cdp/audiences/${this.#id(audienceId)}/export.csv`); }
  exportListCsv(listId: string) { return this.#text("GET", `${this.#ws}/cdp/lists/${this.#id(listId)}/export.csv`); }

  // Suppressions
  listSuppressions(filters: SuppressionFilters = {}) { return this.#cdpCollection<SuppressionPage>("/cdp/suppressions", filters); }
  exportSuppressionsCsv(filters: Omit<SuppressionFilters, "limit" | "cursor"> = {}) { return this.#text("GET", `${this.#ws}/cdp/suppressions/export.csv`, undefined, filters); }
  bulkSuppress(input: BulkSuppressInput) { return this.#call<BulkSuppressResult>("POST", `${this.#ws}/cdp/suppressions/bulk`, input); }
  bulkSuppressCsv(csv: string, query: { readonly channel: SuppressionChannel | "all"; readonly reason: string; readonly source?: string }) {
    return this.#csvCall<BulkSuppressResult>(`${this.#ws}/cdp/suppressions/bulk`, csv, query);
  }
  unsuppress(input: UnsuppressInput) { return this.#call<UnsuppressResult>("DELETE", `${this.#ws}/cdp/suppressions`, input); }

  // Metrics: the server has no volume endpoint, so the Studio reads the overview's top events and the newest events.
  async studioOverviewTopEvents(): Promise<readonly { readonly event_name: string; readonly count: number }[]> {
    const overview = await this.#call<{ readonly top_event_names?: readonly { readonly event_name: string; readonly count: number }[] } | null>("GET", `${this.#ws}/studio/overview`);
    return overview?.top_event_names ?? [];
  }

  // Decisions, experiments, frequency caps
  decideProfile(input: ProfileDecisionInput) { return this.#call<ProfileDecisionResponse>("POST", `${this.#ws}/cdp/profiles/decision`, input); }
  /** 409 `ambiguous_split_node` when the journey has several random splits and `splitNodeId` is missing. */
  journeyHoldoutLift(journeyId: string, query: JourneyLiftQuery) {
    return this.#call<JourneyHoldoutLiftResponse>("GET", `${this.#ws}/cdp/journeys/${this.#id(journeyId)}/lift`, undefined, query);
  }
  getFrequencyCaps() { return this.#call<{ readonly policy: FrequencyCapPolicyDto | null }>("GET", `${this.#ws}/cdp/frequency-caps`); }
  putFrequencyCaps(policy: FrequencyCapPolicyDto) { return this.#call<{ readonly policy: FrequencyCapPolicyDto }>("PUT", `${this.#ws}/cdp/frequency-caps`, policy); }
  deleteFrequencyCaps() { return this.#call<{ readonly deleted: boolean }>("DELETE", `${this.#ws}/cdp/frequency-caps`); }
  evaluateFrequencyCaps(input: FrequencyCapEvalInput) { return this.#call<FrequencyCapEvalResponse>("POST", `${this.#ws}/cdp/frequency-caps/evaluate`, input); }

  // Declarative source connectors
  listSourceConnectors() { return this.#call<{ readonly connectors: readonly SourceConnectorSummary[] }>("GET", "/sources/connectors"); }
  previewSourceConnector(provider: string, input: SourceConnectorPreviewInput) {
    return this.#call<JsonRecord>("POST", `${this.#ws}/sources/connectors/${this.#id(provider)}/preview`, input);
  }
  /** Always a dry run: the Studio never sends `mode: "live"`, so nothing is ingested. */
  planSourceConnectorReplay(provider: string, input: SourceConnectorReplayInput) {
    return this.#call<JsonRecord>("POST", `${this.#ws}/sources/connectors/${this.#id(provider)}/replay-plan`, { ...input, mode: "dry_run" });
  }

  // Reverse ETL and config-as-code
  listRetlSyncs() { return this.#call<readonly RetlSync[]>("GET", `${this.#ws}/retl/syncs`); }
  runRetlSync(id: string, input: { readonly dry_run: boolean; readonly max_rows?: number }) {
    return this.#call<JsonRecord>("POST", `${this.#ws}/retl/syncs/${this.#id(id)}/run`, input);
  }
  exportConfig() { return this.#call<JsonRecord>("GET", `${this.#ws}/config/export`); }
  validateConfig(config: Json) { return this.#call<JsonRecord>("POST", `${this.#ws}/config/validate`, { config }); }
  diffConfig(config: Json) { return this.#call<JsonRecord>("POST", `${this.#ws}/config/diff`, { config }); }
}
