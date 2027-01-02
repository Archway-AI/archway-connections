import type { MappingReview, ProfileField } from "./profile-mapping.ts";

export interface StudioSessionContext {
  readonly actor: string;
  readonly org_id: string;
  readonly store_id: string | null;
  readonly local_role: string;
  readonly workspace_id: string;
  readonly allowed_workspace_ids: readonly string[];
}

export interface StudioOverviewCounts {
  readonly sources_total: number;
  readonly sources_active: number;
  readonly destinations_total: number;
  readonly destinations_enabled: number;
  readonly destinations_paused: number;
  readonly events_total: number;
  readonly events_24h: number;
  readonly deliveries_delivered_24h: number;
  readonly deliveries_uncertain_24h: number;
  readonly deliveries_failed_24h: number;
  readonly deliveries_pending: number;
  readonly deliveries_blocked_consent_24h: number;
  readonly deliveries_dead_total: number;
  readonly engine_rejections_24h: number;
  readonly tracking_plans_active: number;
  readonly tracking_violations_24h: number;
  readonly retl_syncs_total: number;
  readonly retl_syncs_enabled: number;
  readonly order_attribution_total: number;
  readonly cdp_profiles_total: number | null;
  readonly cdp_identities_total: number | null;
  readonly cdp_consent_total: number | null;
  readonly cdp_events_total: number | null;
  readonly cdp_audiences_total: number | null;
  readonly cdp_lists_total: number | null;
  readonly cdp_journeys_total: number | null;
  readonly cdp_commerce_orders_total: number | null;
}

export interface StudioSourceSummary {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly key_prefix: string | null;
  readonly default_consent_scope: string;
  readonly environment: string;
  readonly rate_limit_per_minute: number;
  readonly disabled: boolean;
  readonly events_total: number;
  readonly events_24h: number;
  readonly last_event_at: string | null;
}

export interface StudioDestinationSummary {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly test_mode: boolean;
  readonly consent_category: string | null;
  readonly paused_reason: string | null;
  readonly needs_reauth: boolean;
  readonly breaker_state: string;
  readonly delivered_24h: number;
  readonly uncertain_24h: number;
  readonly failed_24h: number;
  readonly pending: number;
  readonly blocked_consent_24h: number;
  readonly success_rate_24h: number | null;
  readonly last_delivered_at: string | null;
}

export interface StudioOverviewResponse {
  readonly workspace: {
    readonly id: string;
    readonly slug: string;
    readonly name: string;
    readonly shop_domain: string | null;
  };
  readonly dry_run_mode: boolean;
  readonly cdp_enabled: boolean;
  readonly generated_at: string;
  readonly counts: StudioOverviewCounts;
  readonly event_volume_daily: ReadonlyArray<{
    readonly day: string;
    readonly events: number;
  }>;
  readonly top_event_names: ReadonlyArray<{
    readonly event_name: string;
    readonly count: number;
  }>;
  readonly consent_breakdown: ReadonlyArray<{
    readonly scope: string;
    readonly count: number;
  }>;
  readonly sources_summary: readonly StudioSourceSummary[];
  readonly destinations_summary: readonly StudioDestinationSummary[];
  readonly session_context?: StudioSessionContext | undefined;
}

export interface SourceRecord {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly key_prefix: string | null;
  readonly default_consent_scope: string;
  readonly environment: string;
  readonly rate_limit_per_minute: number;
  readonly disabled: boolean;
}

export interface EventDeliveryOutcome {
  readonly destination_id: string;
  readonly status: string;
  readonly attempts: number;
  readonly last_error: string | null;
}

export interface EventRecord {
  readonly id: string | number;
  readonly event_id: string;
  readonly event_name: string;
  readonly source_id: string;
  readonly occurred_at: string;
  readonly received_at: string;
  readonly consent_scope: string;
  readonly consent_stated?: boolean;
  readonly payload: Record<string, unknown>;
  readonly deliveries: readonly EventDeliveryOutcome[];
}

export interface OrderTracePurchase {
  readonly event_id: string;
  readonly source_kind: string;
  readonly source_name: string;
  readonly occurred_at: string;
  readonly received_at: string;
  readonly consent_scope: string;
  readonly consent_stated: boolean;
  readonly currency: string | null;
  readonly value_minor: number | null;
  readonly payload: Record<string, unknown>;
}

export interface OrderTraceBrowserObservation extends OrderTracePurchase {
  readonly event_name: string;
}

export interface OrderTraceRefund {
  readonly event_id: string;
  readonly refund_id: string | null;
  readonly occurred_at: string;
  readonly received_at: string;
  readonly consent_scope: string;
  readonly currency: string | null;
  readonly value_minor: number | null;
}

export interface OrderTraceDelivery {
  readonly event_id: string;
  readonly event_name: string | null;
  readonly trust: number;
  readonly destination_id: string;
  readonly destination_name: string;
  readonly destination_type: string;
  readonly status: string;
  readonly attempts: number;
  readonly delivered_at: string | null;
  readonly last_error: string | null;
  readonly match_inputs: readonly string[];
}

export interface OrderTraceRejection {
  readonly id: string | number;
  readonly topic: string;
  readonly code: string;
  readonly error: string;
  readonly refund_id: string | null;
  readonly created_at: string;
}

export interface OrderTraceResponse {
  readonly order_id: string;
  readonly paired_shop: boolean;
  readonly verified_purchase: OrderTracePurchase | null;
  readonly browser_observations: readonly OrderTraceBrowserObservation[];
  readonly refunds: readonly OrderTraceRefund[];
  readonly refund_total_minor: number;
  readonly deliveries: readonly OrderTraceDelivery[];
  readonly engine_rejections: readonly OrderTraceRejection[];
}

export interface DestinationRecord {
  readonly id: string;
  readonly type: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly config: Record<string, unknown>;
  readonly event_filter: Record<string, unknown>;
  readonly consent_category: string | null;
  readonly test_mode: boolean;
  readonly credential_ref: string | null;
  readonly needs_reauth: boolean;
  readonly paused_reason: string | null;
  readonly retry_window_hours: number;
  readonly updated_at: string;
}

export interface SourceHourlyBucket {
  readonly hour: string;
  readonly received: number;
  readonly track: number;
  readonly page: number;
  readonly identify: number;
  readonly screen: number;
  readonly order: number;
}

export interface SourceEventCount {
  readonly label: string;
  readonly received: number | null;
  readonly did_not_match: number | null;
  readonly last_received_at: string | null;
}

export interface SourceMetricsResponse {
  readonly source_id: string;
  readonly window_hours: number;
  readonly total_24h: number;
  readonly hourly_24h: readonly SourceHourlyBucket[];
  readonly did_not_match?: number;
  readonly by_name?: readonly SourceEventCount[];
  readonly by_type?: readonly SourceEventCount[];
}

export interface DestinationHourlyBucket {
  readonly hour: string;
  readonly delivered: number;
  readonly failed: number;
  readonly blocked_consent: number;
  readonly skipped: number;
}

export interface DestinationHealthResponse {
  readonly destination_id: string;
  readonly type: string;
  readonly enabled: boolean;
  readonly test_mode: boolean;
  readonly window_hours: number;
  readonly needs_reauth: boolean;
  readonly paused: boolean;
  readonly paused_reason: string | null;
  readonly counts: Readonly<Record<string, number>>;
  readonly success_rate: number | null;
  readonly queue: {
    readonly pending: number;
    readonly in_flight: number;
  };
  readonly last_error: {
    readonly at: string;
    readonly outcome: string;
    readonly message: string | null;
    readonly http_status: number | null;
  } | null;
  readonly last_success_at: string | null;
  readonly match_inputs: {
    readonly events: number;
    readonly present: Readonly<Record<string, number>>;
  };
  readonly hourly_24h?: readonly DestinationHourlyBucket[] | undefined;
}

export interface StudioDeliveryItem {
  readonly id: string;
  readonly event_id: string;
  readonly event_name: string | null;
  readonly destination_id: string;
  readonly destination_name: string;
  readonly destination_type: string;
  readonly status: string;
  readonly attempts: number;
  readonly last_error: string | null;
  readonly last_error_class: string | null;
  readonly match_inputs: readonly string[];
  readonly next_attempt_at: string;
  readonly delivered_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface DeliveryLogEntry {
  readonly id: number;
  readonly attempt?: number | null | undefined;
  readonly deliveryId?: string | undefined;
  readonly delivery_id?: string | undefined;
  readonly eventId?: string | undefined;
  readonly event_id?: string | undefined;
  readonly destinationId?: string | undefined;
  readonly destination_id?: string | undefined;
  readonly outcome: string;
  readonly responseStatus?: number | null | undefined;
  readonly response_status?: number | null | undefined;
  readonly durationMs?: number | null | undefined;
  readonly duration_ms?: number | null | undefined;
  readonly error?: string | null | undefined;
  readonly createdAt?: string | undefined;
  readonly created_at?: string | undefined;
}

export interface DeliveryLogResponse {
  readonly deliveries?: readonly EventDeliveryOutcome[];
  readonly entries: readonly DeliveryLogEntry[];
  readonly next_before_id: number | null;
}

export interface ProfileSummary {
  readonly identity_count?: number;
  readonly profile_id: string;
  readonly collection: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly traits: Readonly<Record<string, unknown>>;
  readonly audiences: Readonly<Record<string, unknown>>;
  readonly suppressed: boolean;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface ProfilesListResponse {
  readonly cdpDisabled?: boolean | undefined;
  readonly workspace_id?: string | undefined;
  readonly count: number;
  readonly limit: number;
  readonly offset: number;
  readonly profiles: readonly ProfileSummary[];
}

export interface ProfileIdentity {
  readonly id_type: string;
  readonly id_value_norm: string;
  readonly priority: number;
  readonly first_seen_at: string;
  readonly last_seen_at: string;
}

export interface ProfileEndpoint {
  readonly endpoint_id: string;
  readonly channel: string;
  readonly address_or_token: string;
  readonly status: string;
  readonly locale: string | null;
  readonly timezone: string | null;
  readonly last_seen_at: string;
}

export interface ProfileOrder {
  readonly order_id: string;
  readonly total_minor: number;
  readonly currency: string;
  readonly status: string;
  readonly created_at: string;
}

export interface ProfileRecentEvent {
  readonly event_id: string;
  readonly event_name: string;
  readonly effective_at: string;
  readonly properties: Readonly<Record<string, unknown>>;
}

export interface ProfileMerge {
  readonly merge_id: string;
  readonly from_profile_id: string;
  readonly to_profile_id: string;
  readonly reason: string;
  readonly merged_at: string;
}

export interface ProfileJourneyRun {
  readonly run_id: string;
  readonly journey_id: string;
  readonly current_node_id: string;
  readonly status: string;
  readonly next_wake_at: string | null;
  readonly updated_at: string;
}

export interface ProfileDetailResponse {
  readonly klaviyo_subscription_test?: true;
  readonly profile_id: string;
  readonly collection: string;
  readonly as_of: string;
  readonly suppressed: boolean;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly traits: Readonly<Record<string, unknown>>;
  readonly trait_computed_at?: Readonly<Record<string, string>>;
  readonly audiences: Readonly<Record<string, unknown>>;
  readonly identities: readonly ProfileIdentity[];
  readonly endpoints: readonly ProfileEndpoint[];
  readonly consent_state: Readonly<Record<string, unknown>>;
  readonly recent_events: readonly ProfileRecentEvent[];
  readonly orders: readonly ProfileOrder[];
  readonly merges: readonly ProfileMerge[];
  readonly journey_runs: readonly ProfileJourneyRun[];
  readonly created_at: string;
  readonly updated_at: string;
}

export interface IdrPolicy {
  readonly strict_auth: boolean;
  readonly max_instance_ids: number;
  readonly max_email_hashes: number;
  readonly max_phone_hashes: number;
  readonly denylist_values: readonly string[];
  readonly enable_account_graph: boolean;
  readonly enable_household_graph: boolean;
}

export interface IdrConflict {
  readonly conflict_id: string;
  readonly graph_type: string;
  readonly reason: string;
  readonly id_type: string;
  readonly id_value_hash: string;
  readonly existing_profile_id: string | null;
  readonly incoming_event_id: string | null;
  readonly created_at: string;
}

export interface IdrResponse {
  readonly cdpDisabled?: boolean | undefined;
  readonly policy: IdrPolicy | null;
  readonly conflicts: readonly IdrConflict[];
}

interface PlanEvents {
  readonly allow_unlisted_events?: boolean | undefined;
  readonly events?: Readonly<Record<string, unknown>> | undefined;
}

export interface TrackingPlanRecord {
  readonly id: string;
  readonly workspace_id: string;
  readonly name: string;
  readonly status: string;
  readonly enforcement_mode: string;
  readonly rules: PlanEvents & {
    readonly versions?: Readonly<Record<string, PlanEvents>>;
    readonly sources?: readonly { readonly name: string; readonly version: string; readonly enforcement_mode: string }[];
    readonly [key: string]: unknown;
  };
  readonly version: number;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface TrackingViolationRecord {
  readonly plan_version?: number | null;
  readonly resolved_at?: string | null;
  readonly id: string | number;
  readonly source_id: string | null;
  readonly plan_id: string | null;
  readonly event_id: string;
  readonly event_name: string;
  readonly rule_code: string;
  readonly action_taken: string;
  readonly sample_path: string | null;
  readonly occurred_at: string;
}

export interface EngineRejectionRecord {
  readonly id: string | number;
  readonly source_id: string | null;
  readonly topic: string;
  readonly code: string;
  readonly error: string;
  readonly order_id: string | null;
  readonly refund_id: string | null;
  readonly created_at: string;
}

export interface ErasureRecord {
  readonly id: string;
  readonly reference: string | null;
  readonly status: string;
  readonly events_deleted: number;
  readonly deliveries_cancelled: number;
  readonly stopped_before_send: number;
  readonly in_flight_cancelled: number;
  readonly sinks: unknown;
  readonly key_count: number;
  readonly requested_at: string;
  readonly completed_at: string | null;
}

export interface QuarantineReview {
  readonly open_events: number;
  readonly violations: readonly TrackingViolationRecord[];
}

export interface SchemasResponse {
  readonly quarantine?: QuarantineReview | null;
  readonly tracking_plans: readonly TrackingPlanRecord[];
  readonly violations: readonly TrackingViolationRecord[];
  readonly engine_rejections: readonly EngineRejectionRecord[];
  readonly erasures: readonly ErasureRecord[];
}

export interface AudienceRecord {
  readonly name_conflict_off_page?: boolean;
  readonly text_equality_field?: string;
  readonly revision?: string;
  readonly priority_list_id?: string | null;
  readonly priority_rank?: number | null;
  readonly audience_id: string;
  readonly name: string;
  readonly portability_tier: string;
  readonly ir_json?: unknown;
  readonly holdout_pct: number;
  readonly holdout_salt: string | null;
  readonly graph_usable: boolean;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface StaticListRecord {
  readonly list_id: string;
  readonly name: string;
  readonly description: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface JourneyRecord {
  readonly journey_id: string;
  readonly name: string;
  readonly status: string;
  readonly latest_version_num: number | null;
  readonly active_runs: number;
  readonly updated_at: string;
}

export interface CohortOutboxRow {
  readonly id: string;
  readonly sync_id: string;
  readonly audience_id: string;
  readonly generation: number | string;
  readonly action: string;
  readonly priority: string;
  readonly status: string;
  readonly attempts: number;
  readonly next_attempt_at: string;
  readonly last_error: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

export interface CohortOutboxResponse {
  readonly counts: {
    readonly pending: number;
    readonly leased: number;
    readonly delivered: number;
    readonly dead_letter: number;
  };
  readonly rows: readonly CohortOutboxRow[];
}

export interface AudiencesResponse {
  readonly cdpDisabled?: boolean | undefined;
  readonly audiences: readonly AudienceRecord[];
  readonly audiences_next_cursor?: string;
  readonly lists: readonly StaticListRecord[];
  readonly lists_next_cursor?: string;
  readonly listsUnavailable?: boolean;
  readonly journeys: readonly JourneyRecord[];
  readonly journeysUnavailable?: boolean;
  readonly cohort_outbox: CohortOutboxResponse | null;
}

export interface RetlRunSummary {
  readonly as_of?: string;
  readonly phase?: string;
  readonly rows_scanned: number;
  readonly added: number;
  readonly updated: number;
  readonly removed: number;
  readonly unchanged: number;
  readonly events_accepted: number;
  readonly events_rejected: number;
  readonly queued_for_test?: number;
  readonly held_by_consent?: number;
  readonly previous?: Omit<RetlRunSummary, "previous">;
}

export interface RetlRun {
  readonly id: string;
  readonly sync_id: string;
  readonly status: "reading" | "applying" | "completed" | "failed" | "cancelled" | "expired";
  readonly trigger: "manual" | "scheduled";
  readonly started_at: string;
  readonly finished_at: string | null;
  readonly can_cancel: boolean;
  readonly warehouse_stop?: "unconfirmed" | "stopped" | "finished";
  readonly summary: (Omit<RetlRunSummary, "previous"> & { readonly duration_ms: number }) | null;
}

export interface RetlRunPage {
  readonly runs: readonly RetlRun[];
  readonly next_cursor: string | null;
}

export interface QueryChange {
  readonly before_sha256: string;
  readonly after_sha256: string;
  readonly rows: number;
  readonly changed: number;
  readonly held: number;
}

export type RetlSyncDraft = {
  readonly id: string;
  readonly sync_id: string;
  readonly status: "pending" | "approved" | "rejected" | "withdrawn";
  readonly draft_version: string;
  readonly resource_version: string;
  readonly created_at: string;
  readonly decided_at: string | null;
  readonly is_author: boolean;
  readonly can_approve: boolean;
  readonly can_reject: boolean;
  readonly can_withdraw?: true;
  readonly review_policy?: "owners";
  readonly stale: boolean;
} & ({
  readonly before_schedule_minutes: number | null;
  readonly proposed_schedule_minutes: number | null;
  readonly current_schedule_minutes: number | null;
} | { readonly mapping_change: MappingReview } | { readonly query_change: QueryChange });

export interface RetlSyncDraftPage {
  readonly drafts: readonly RetlSyncDraft[];
  readonly next_cursor: string | null;
}

export interface RetlSyncRecord {
  readonly klaviyo_test_revision?: string;
  readonly id: string;
  readonly source_id: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly driver: string;
  readonly connection_ref: string;
  readonly query_sql: string;
  readonly primary_key_column: string;
  readonly column_mapping?: Readonly<Partial<Record<
    "user_id" | "email" | ProfileField | "consent_scope", string
  >> & { traits?: Readonly<Record<string, string>> }>;
  readonly event_name: string;
  readonly event_type: string;
  readonly sync_mode: string;
  readonly removed_event_name: string | null;
  readonly default_consent_scope: string;
  readonly schedule_minutes: number | null;
  readonly last_run_at: string | null;
  readonly last_run_status: string | null;
  readonly last_run_error: string | null;
  readonly last_run_summary: RetlRunSummary | null;
  readonly last_completed_summary?: RetlRunSummary;
  readonly updated_at: string;
}

export interface OrderAttributionRow {
  readonly order_id: string;
  readonly visitor_id: string | null;
  readonly consent_scope: string;
  readonly touches: readonly Record<string, unknown>[];
  readonly click_ids: Readonly<Record<string, string>>;
  readonly ordered_at: string;
  readonly received_at: string;
}

type GraphFields = Readonly<Record<string, { readonly sensitivity?: string | undefined }>>;

export interface DataGraphSnapshot {
  readonly version: number;
  readonly isDefault: boolean;
  readonly graph: {
    readonly parentModel?: string | undefined;
    readonly models?: Readonly<Record<string, { readonly columns?: GraphFields }>> | undefined;
    readonly traits?: GraphFields | undefined;
    readonly eventProperties?: GraphFields | undefined;
    readonly relations?: readonly unknown[] | undefined;
  };
}

export interface SyncsResponse {
  readonly syncs: readonly RetlSyncRecord[];
  readonly order_attribution: {
    readonly rows: readonly OrderAttributionRow[];
    readonly next_cursor: string | null;
  };
  readonly data_graph: DataGraphSnapshot | null;
  readonly cdpDisabled?: boolean | undefined;
}

/* ── Segment-parity interactive CRUD, Catalog, Event Tester, Replay & Config types ── */

export interface DestinationActionManifest {
  readonly key: string;
  readonly name: string;
  readonly description: string;
  readonly category?: string | undefined;
  readonly default_trigger?: string | undefined;
  readonly fields_schema: Readonly<Record<string, unknown>>;
  readonly dynamic_fields: readonly string[];
}

export interface DestinationCatalogItem {
  readonly type: string;
  readonly label: string;
  readonly category: string;
  readonly limits: {
    readonly maxBatch?: number | undefined;
    readonly maxRps?: number | undefined;
    readonly [key: string]: unknown;
  };
  readonly ordering?: "person" | undefined;
  readonly credential_keys: readonly string[];
  readonly config_schema: Readonly<Record<string, unknown>>;
  readonly actions: readonly DestinationActionManifest[];
}

export interface DestinationCatalogResponse {
  readonly destinations: readonly DestinationCatalogItem[];
}

export interface SourceConnectorEventSpec {
  readonly topic: string;
  readonly eventName: string;
  readonly type: "track" | "identify";
  readonly description: string;
}

export interface SourceConnectorSpecSummary {
  readonly provider: string;
  readonly label: string;
  readonly version: number;
  readonly signature: {
    readonly scheme: string;
    readonly headers: readonly string[];
    readonly encoding: "hex" | "base64";
    readonly timestamp: "header" | "payload";
    readonly toleranceSec: number;
  };
  readonly topicHeader?: string | undefined;
  readonly events: readonly SourceConnectorEventSpec[];
  readonly consent: readonly string[];
}

export interface SourceConnectorsResponse {
  readonly connectors: readonly SourceConnectorSpecSummary[];
}

export interface CreateSourcePayload {
  readonly kind: string;
  readonly name: string;
  readonly default_consent_scope?: "marketing" | "analytics" | "denied" | "unknown" | undefined;
  readonly environment?: "test" | "preview" | "production" | undefined;
  readonly rate_limit_per_minute?: number | undefined;
  readonly hmac_secret?: string | undefined;
}

export interface CreateSourceResponse {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly default_consent_scope: string;
  readonly write_key?: string | undefined;
  readonly hmac_secret?: string | undefined;
}

export interface UpdateSourcePayload {
  readonly rate_limit_per_minute?: number | undefined;
  readonly default_consent_scope?: "marketing" | "analytics" | "denied" | "unknown" | undefined;
  readonly environment?: "test" | "preview" | "production" | undefined;
  readonly disabled?: boolean | undefined;
}

export interface RotateSourceCredentialsPayload {
  readonly hmac_secret?: string | undefined;
}

export interface RotateSourceCredentialsResponse {
  readonly id: string;
  readonly kind: string;
  readonly name: string;
  readonly key_prefix: string | null;
  readonly write_key?: string | undefined;
  readonly hmac_secret?: string | undefined;
}

export interface EventFilterConfig {
  readonly source_ids?: readonly string[] | null | undefined;
  readonly include?: readonly string[] | undefined;
  readonly exclude?: readonly string[] | undefined;
  readonly when?: unknown;
}

export interface CreateDestinationPayload {
  readonly type: string;
  readonly name: string;
  readonly enabled?: boolean | undefined;
  readonly config?: Readonly<Record<string, unknown>> | undefined;
  readonly event_filter?: EventFilterConfig | undefined;
  readonly consent_category?: "marketing" | "analytics" | null | undefined;
  readonly test_mode?: boolean | undefined;
  readonly credential_ref?: string | null | undefined;
  readonly retry_window_hours?: number | undefined;
}

export interface UpdateDestinationPayload {
  readonly name?: string | undefined;
  readonly enabled?: boolean | undefined;
  readonly config?: Readonly<Record<string, unknown>> | undefined;
  readonly event_filter?: EventFilterConfig | undefined;
  readonly consent_category?: "marketing" | "analytics" | null | undefined;
  readonly test_mode?: boolean | undefined;
  readonly credential_ref?: string | null | undefined;
  readonly retry_window_hours?: number | undefined;
  readonly expected_updated_at?: string | undefined;
}

export interface TestSendPayload {
  readonly preview?: boolean | undefined;
  readonly event?: unknown;
  readonly source_id?: string | undefined;
  readonly live?: boolean | undefined;
}

export interface TestSendHttpRecord {
  readonly method?: string | undefined;
  readonly url?: string | undefined;
  readonly status?: number | null | undefined;
  readonly duration_ms?: number | undefined;
  readonly request?: unknown;
  readonly response?: unknown;
  readonly [key: string]: unknown;
}

export interface TestSendOutcome {
  readonly ok: boolean;
  readonly class?: string | undefined;
  readonly message?: string | undefined;
  readonly status?: number | null | undefined;
}

export interface TestSendResponse {
  readonly preview?: unknown;
  readonly decision: {
    readonly kind: string;
    readonly reason?: string | undefined;
    readonly [key: string]: unknown;
  };
  readonly test_mode?: boolean | undefined;
  readonly dry_run?: boolean | undefined;
  readonly vendor_event?: string | undefined;
  readonly match_inputs?: readonly string[] | undefined;
  readonly transform_trace?: unknown;
  readonly http?: readonly TestSendHttpRecord[] | undefined;
  readonly outcomes?: readonly TestSendOutcome[] | undefined;
  readonly error?: string | undefined;
  readonly detail?: string | undefined;
}

export interface ReplayPayload {
  readonly from: string;
  readonly to: string;
  readonly mode: "failed" | "all";
}

export interface ReplayResponse {
  readonly queued?: number | undefined;
  readonly reset?: number | undefined;
  readonly skipped?: number | undefined;
  readonly [key: string]: unknown;
}

export interface MoneyMapping {
  readonly purchase: string;
  readonly refund: string;
}

export interface MoneyDestinationItem {
  readonly id: string;
  readonly name: string;
  readonly type: string;
  readonly enabled: boolean;
  readonly money: MoneyMapping;
}

export interface MoneyDestinationsResponse {
  readonly destinations: readonly MoneyDestinationItem[];
}

export interface MoneyPreviewApplyPayload {
  readonly money: MoneyMapping;
  readonly revision?: string | undefined;
}

export interface MoneyPreviewApplyResponse {
  readonly destination_id: string;
  readonly type: string;
  readonly name: string;
  readonly enabled: boolean;
  readonly before: MoneyMapping;
  readonly after: MoneyMapping;
  readonly revision: string;
  readonly unsettled: number;
  readonly applied: boolean;
  readonly sample: {
    readonly examined: number;
    readonly changed: number;
    readonly missing: number;
    readonly unchanged: number;
  };
}

export interface TrackingPropertyRule {
  readonly type?: "string" | "boolean" | "number" | "integer" | "null" | undefined;
  readonly required?: boolean | undefined;
  readonly enum?: readonly (string | number | boolean | null)[] | undefined;
}

export interface TrackingEventRule {
  readonly max_per_minute?: number | undefined;
  readonly strip_unknown_properties?: boolean | undefined;
  readonly properties?: Readonly<Record<string, TrackingPropertyRule>> | undefined;
}

export interface TrackingPlanRules {
  readonly allow_unlisted_events: boolean;
  readonly events: Readonly<Record<string, TrackingEventRule>>;
}

export interface TrackingPlanPutPayload {
  readonly name: string;
  readonly status: "draft" | "active" | "disabled";
  readonly enforcement_mode: "observe" | "quarantine" | "drop";
  readonly rules: TrackingPlanRules;
}

export interface ConfigExportV1Response {
  readonly schema: string;
  readonly schema_version: string;
  readonly revision: string;
  readonly content_sha256: string;
  readonly config: Readonly<Record<string, unknown>>;
  readonly [key: string]: unknown;
}

export interface ConfigDiffResponse {
  readonly ok: boolean;
  readonly [key: string]: unknown;
}
