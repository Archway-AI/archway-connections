// Postgres schema. One owner per fact:
//   events      what arrived (consent-gated payload, one row per source and event id)
//   deliveries  what each destination must be sent (the queue: one row per destination and event id, claimed with FOR UPDATE SKIP LOCKED)
//   delivery_log what happened on each attempt (no secrets, no raw personal data)
import type { FilterNode } from "@archwayai/connections-sdk";
import { sql } from "drizzle-orm";
import { bigint, boolean, check, date, doublePrecision, foreignKey, index, integer, jsonb, pgTable, primaryKey, smallint, text, timestamp, unique, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { CONNECTOR_SOURCE_KINDS, WEBHOOK_PROVIDERS } from "../sources/providers.ts";

const id = () => uuid("id").primaryKey().default(sql`uuidv7()`);
const ts = (name: string) => timestamp(name, { withTimezone: true, mode: "date" });

export const workspaces = pgTable("workspaces", {
  id: id(),
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  /** The Shopify-style shop domain an engine source signs with (x-shopify-shop-domain). */
  shopDomain: text("shop_domain").unique(),
  createdAt: ts("created_at").notNull().defaultNow(),
});

export const SOURCE_KINDS = ["http", "engine", "pixel", "reverse_etl", ...WEBHOOK_PROVIDERS, ...CONNECTOR_SOURCE_KINDS] as const;
export const sources = pgTable("sources", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  kind: text("kind", { enum: SOURCE_KINDS }).notNull(),
  name: text("name").notNull(),
  /** First characters of the write key, to tell keys apart in the admin API. */
  keyPrefix: text("key_prefix"),
  /** SHA-256 of the write key, or a domain-prefixed unique fingerprint for a webhook signing secret. */
  keyHash: text("key_hash").unique(),
  /** Engine and webhook sources: the HMAC secret, sealed with CONNECTIONS_SECRET_KEY (AES-256-GCM). */
  hmacSecretSealed: text("hmac_secret_sealed"),
  /** What an event without its own consent block gets. Defaults to unknown: nothing is sent to a marketing destination until a source says otherwise. */
  defaultConsentScope: text("default_consent_scope", { enum: ["marketing", "analytics", "denied", "unknown"] }).notNull().default("unknown"),
  environment: text("environment", { enum: ["test", "preview", "production"] }).notNull().default("production"),
  rateLimitPerMinute: integer("rate_limit_per_minute").notNull().default(600),
  disabledAt: ts("disabled_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
}, (t) => [unique("sources_workspace_name_ux").on(t.workspaceId, t.name)]);

/** One row per Shopify shop that the public app's bridge provisioned. It is the proof that the bridge created the workspace. */
export const shopifyShops = pgTable("shopify_shops", {
  shopId: text("shop_id").primaryKey(),
  workspaceId: uuid("workspace_id").notNull().unique().references(() => workspaces.id, { onDelete: "cascade" }),
  sourceId: uuid("source_id").notNull().references(() => sources.id, { onDelete: "cascade" }),
  /** The app's newest known installation of this shop. A request about an older one is stale. */
  installationGeneration: bigint("installation_generation", { mode: "number" }).notNull(),
  /** The shop's web pixel source. Its publishable key is also kept sealed, so that provisioning can return it again. */
  pixelSourceId: uuid("pixel_source_id").references(() => sources.id, { onDelete: "set null" }),
  pixelKeySealed: text("pixel_key_sealed"),
  /** When the pixel source was last enabled. Events from before it say nothing about tracking now. */
  pixelEnabledAt: ts("pixel_enabled_at"),
  /** Set, and committed, before a shop redaction deletes anything. The shop takes no provision or order while it is set. */
  erasingAt: ts("erasing_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/**
 * Accepted Shopify redactions that are not finished. No column is named `workspace_id`, so erasing the workspace leaves
 * the request in place until it completes.
 */
export const shopifyErasures = pgTable("shopify_erasures", {
  id: id(),
  shopId: text("shop_id").notNull(),
  shopWorkspaceId: uuid("shop_workspace_id").notNull(),
  kind: text("kind").$type<"shop" | "customer">().notNull(),
  payloadSealed: text("payload_sealed"),
  attempts: integer("attempts").notNull().default(0),
  runAfter: ts("run_after").notNull(),
  leasedUntil: ts("leased_until"),
  /** Set once the data is erased and only the second pass over copies outside Postgres is left. */
  firstPassAt: ts("first_pass_at"),
  /** What the first pass deleted, sealed, for the second pass to ask the copies about. */
  scopeSealed: text("scope_sealed"),
  createdAt: ts("created_at").notNull().defaultNow(),
});

/** Which shop first sent each order body. Shopify signs the body and not the shop header. */
export const shopifyOrderBodies = pgTable("shopify_order_bodies", {
  sha256: text("sha256").primaryKey(),
  shopId: text("shop_id").notNull(),
  shopWorkspaceId: uuid("shop_workspace_id").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
}, (t) => [index("shopify_order_bodies_created_ix").on(t.createdAt)]);

export const destinations = pgTable("destinations", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  type: text("type").notNull(),
  name: text("name").notNull(),
  enabled: boolean("enabled").notNull().default(false),
  /** Non-secret settings, validated by the adapter's configSchema (ids, eventMap, ...). */
  config: jsonb("config").$type<Record<string, unknown>>().notNull().default({}),
  /** Optional authenticated source allowlist, then predicates over post-consent events. */
  eventFilter: jsonb("event_filter").$type<{ source_ids?: string[]; rehearsal?: "website" | "warehouse"; segment_since?: string; handoff?: { at: string; relay: string; target: string; owner: "segment" | "direct"; empty?: boolean }; include?: string[]; exclude?: string[]; when?: FilterNode }>().notNull().default({}),
  /** Can only make the adapter's category stricter (analytics to marketing). */
  consentCategory: text("consent_category", { enum: ["marketing", "analytics"] }),
  testMode: boolean("test_mode").notNull().default(false),
  /** Which credential set the CredentialSource uses. Not a secret. */
  credentialRef: text("credential_ref"),
  needsReauthAt: ts("needs_reauth_at"),
  retryWindowHours: integer("retry_window_hours").notNull().default(24),
  /** Set while the destination cannot send and no row is claimed (today: its credentials are missing). The text says why. Cleared by the worker when the cause is gone. */
  pausedReason: text("paused_reason"),
  pausedAt: ts("paused_at"),
  /** Prune deleted finished deliveries of this destination older than this. A replay cannot tell "never sent" from "sent, then pruned" for an event received before it, so it leaves those alone. */
  deliveriesPrunedThrough: ts("deliveries_pruned_through"),
  /** Most requests in flight to this destination across every worker. Null: the service default (4). The in-flight row cap is this times the adapter's batch size. */
  maxConcurrency: integer("max_concurrency"),
  /** Overrides the adapter's vendor limit (requests per second across every worker). Null: the adapter's own. */
  requestsPerSecond: doublePrecision("requests_per_second"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [unique("destinations_workspace_name_ux").on(t.workspaceId, t.name)]);

export const events = pgTable("events", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  sourceId: uuid("source_id").notNull().references(() => sources.id, { onDelete: "cascade" }),
  eventId: text("event_id").notNull(),
  eventName: text("event_name").notNull(),
  type: text("type").notNull(),
  occurredAt: ts("occurred_at").notNull(),
  receivedAt: ts("received_at").notNull().defaultNow(),
  trust: smallint("trust").notNull(),
  /** The effective consent scope after purposes and GPC. */
  consentScope: text("consent_scope").notNull(),
  /** Whether the producer explicitly stated consent (as opposed to falling back to the source default). */
  consentStated: boolean("consent_stated").notNull().default(false),
  /** The ArchwayEvent after the consent gate. Holds raw identity data where consent allows it: the system of record for retries and replay. */
  payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
  /** Hashed handles of the people the event names (see personKeys in the spec package), primary first. Erasure matches any of them. */
  personKeys: text("person_keys").array().notNull().default(sql`'{}'::text[]`),
  /** Keyed hashes a Shopify app order keeps when consent removed the originals. See sources/shopify-order-refs.ts. */
  checkoutRef: text("checkout_ref"),
  customerRef: text("customer_ref"),
}, (t) => [
  unique("events_source_event_ux").on(t.sourceId, t.eventId),
  index("events_person_keys_gin").using("gin", t.personKeys),
  index("events_stated_keys_gin").using("gin", t.personKeys).where(sql`consent_stated = true`),
  index("events_stated_time_ix").on(t.workspaceId, t.occurredAt).where(sql`consent_stated = true`),
  index("events_order_ix").on(t.workspaceId, sql`(payload -> 'properties' ->> 'order_id')`).where(sql`octet_length((payload -> 'properties' ->> 'order_id')) <= 1024`),
  index("events_checkout_ix").on(t.workspaceId, sql`(payload -> 'properties' ->> 'checkout_id')`).where(sql`octet_length((payload -> 'properties' ->> 'checkout_id')) <= 1024`),
  index("events_received_ix").on(t.receivedAt),
  index("events_workspace_time_ix").on(t.workspaceId, t.occurredAt),
  index("events_workspace_event_id_ix").on(t.workspaceId, t.eventId),
]);

/**
 * `maybe_delivered`: a send started and its answer was lost, at a destination that cannot take the same event twice without double counting (GA4 events with no transaction id).
 * Resending could count it twice and not resending could lose it, so the worker records the doubt and does neither. Replay re-sends it only on request (mode `all`).
 */
export const DELIVERY_STATUSES = ["pending", "in_flight", "delivered", "maybe_delivered", "dead", "dropped", "skipped", "blocked_consent"] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

export const deliveries = pgTable("deliveries", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  destinationId: uuid("destination_id").notNull().references(() => destinations.id, { onDelete: "cascade" }),
  eventRowId: uuid("event_row_id").notNull().references(() => events.id, { onDelete: "cascade" }),
  eventId: text("event_id").notNull(),
  status: text("status", { enum: DELIVERY_STATUSES }).notNull(),
  attempts: integer("attempts").notNull().default(0),
  nextAttemptAt: ts("next_attempt_at").notNull().defaultNow(),
  /** A worker that claims a row writes its token; only that token may finish it. A straggler after lease expiry cannot overwrite. */
  leaseToken: uuid("lease_token"),
  lockedUntil: ts("locked_until"),
  /** The vendor rejected a whole batch this item was in: send it alone next time. */
  isolate: boolean("isolate").notNull().default(false),
  trust: smallint("trust").notNull(),
  /** Written, with the lease check, in the one statement that lets a worker send this row. A row that holds it was possibly sent: erasure cannot stop it, and a re-claim of an expired lease must not blindly send it again. Cleared when the row goes back to the queue. */
  sendStartedAt: ts("send_started_at"),
  lastError: text("last_error"),
  lastErrorClass: text("last_error_class"),
  /** Names of identity inputs present on the mapped item (em, ph, fbp ...). Names only. */
  matchInputs: text("match_inputs").array(),
  /** Set only for destinations whose adapter needs per-person order (Klaviyo: the profile before its events): the person's primary key. Rows with the same key are delivered one at a time, oldest `seq` first. */
  orderingKey: text("ordering_key"),
  /** Arrival order. Only meaningful among rows with the same destination and ordering key. */
  seq: bigint("seq", { mode: "number" }).notNull().generatedAlwaysAsIdentity(),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
  deliveredAt: ts("delivered_at"),
}, (t) => [
  uniqueIndex("deliveries_destination_event_ux").on(t.destinationId, t.eventId),
  /** The claim index. An in_flight row's next_attempt_at is its lease end, so one predicate (next_attempt_at <= now) finds due rows and expired leases. */
  index("deliveries_claim_ix").on(t.destinationId, t.nextAttemptAt, t.id).where(sql`status in ('pending', 'in_flight')`),
  index("deliveries_inflight_ix").on(t.destinationId).where(sql`status = 'in_flight'`),
  index("deliveries_dead_ix").on(t.destinationId).where(sql`status = 'dead'`),
  /** Retention: finished deliveries by age. */
  index("deliveries_prune_ix").on(t.updatedAt).where(sql`status not in ('pending', 'in_flight')`),
  index("deliveries_order_ix").on(t.destinationId, t.orderingKey, t.seq).where(sql`ordering_key is not null and status in ('pending', 'in_flight')`),
  index("deliveries_event_ix").on(t.eventRowId),
  index("deliveries_destination_status_ix").on(t.destinationId, t.status, t.createdAt),
]);

export const LOG_OUTCOMES = ["delivered", "maybe_delivered", "retry", "dropped", "dead", "reauth", "skipped", "blocked_consent", "isolated", "dry_run"] as const;
export const deliveryLog = pgTable("delivery_log", {
  id: bigint("id", { mode: "number" }).primaryKey().generatedAlwaysAsIdentity(),
  workspaceId: uuid("workspace_id").notNull(),
  destinationId: uuid("destination_id").notNull(),
  deliveryId: uuid("delivery_id").notNull(),
  eventId: text("event_id").notNull(),
  attempt: integer("attempt").notNull(),
  outcome: text("outcome", { enum: LOG_OUTCOMES }).notNull(),
  /** The HTTP requests of the attempt: method, redacted URL, status, summary. No secrets, no raw personal data. */
  http: jsonb("http").$type<unknown[]>(),
  responseStatus: integer("response_status"),
  responseExcerpt: text("response_excerpt"),
  error: text("error"),
  durationMs: integer("duration_ms"),
  createdAt: ts("created_at").notNull().defaultNow(),
}, (t) => [index("delivery_log_destination_ix").on(t.destinationId, t.id), index("delivery_log_delivery_ix").on(t.deliveryId)]);

export const rateBuckets = pgTable("rate_buckets", {
  destinationId: uuid("destination_id").primaryKey().references(() => destinations.id, { onDelete: "cascade" }),
  tokens: doublePrecision("tokens").notNull(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** The public API's rate limit: one fixed one-minute window per source, shared by every API process (a request is one atomic upsert). */
export const sourceRateWindows = pgTable("source_rate_windows", {
  sourceId: uuid("source_id").primaryKey().references(() => sources.id, { onDelete: "cascade" }),
  windowStart: ts("window_start").notNull(),
  count: integer("count").notNull(),
});

/** Shared per-destination runtime state. Every worker process reads and writes it, so a breaker that opens in one stops all of them. */
export const BREAKER_STATES = ["closed", "open", "half_open"] as const;
export const destinationRuntime = pgTable("destination_runtime", {
  destinationId: uuid("destination_id").primaryKey().references(() => destinations.id, { onDelete: "cascade" }),
  breakerState: text("breaker_state", { enum: BREAKER_STATES }).notNull().default("closed"),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  /** How many times the breaker opened without a success in between. Doubles the open time. */
  openCount: integer("open_count").notNull().default(0),
  openUntil: ts("open_until"),
  /** While half open: the probe request's lease. A probe whose worker died is retried after this. */
  probeUntil: ts("probe_until"),
  /** A 429 with Retry-After pauses the whole destination until then. */
  pausedUntil: ts("paused_until"),
  lastFailureAt: ts("last_failure_at"),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** One row per erasure request. Hashes only: the person keys are hashed again, so the receipt proves what was erased without being a list of people. */
export const erasureReceipts = pgTable("erasure_receipts", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  /** Free text from the requester: a ticket or request id. Not personal data. */
  reference: text("reference"),
  keyHashes: text("key_hashes").array().notNull(),
  status: text("status", { enum: ["completed", "partial"] }).notNull(),
  eventsDeleted: integer("events_deleted").notNull().default(0),
  deliveriesCancelled: integer("deliveries_cancelled").notNull().default(0),
  /** Deliveries whose send had already started when the erasure ran (their send-started marker was set). The vendor may already hold their data: erasure at the vendor is a separate request. */
  inFlightCancelled: integer("in_flight_cancelled").notNull().default(0),
  /** Deliveries cancelled before any send began: queued, retrying, or claimed by a worker that had not yet sent. These were stopped, and the vendor never received them from here. */
  stoppedBeforeSend: integer("stopped_before_send").notNull().default(0),
  sinks: jsonb("sinks").$type<Record<string, { ok: boolean; error?: string }>>().notNull().default({}),
  requestedAt: ts("requested_at").notNull().defaultNow(),
  completedAt: ts("completed_at"),
}, (t) => [index("erasure_receipts_workspace_ix").on(t.workspaceId, t.requestedAt)]);

/** The last time each alert was sent, so several workers evaluating the same alerts send one message per cooldown. */
export const alertState = pgTable("alert_state", {
  key: text("key").primaryKey(),
  lastSentAt: ts("last_sent_at").notNull(),
  lastValue: doublePrecision("last_value"),
});

/**
 * The latest consent withdrawal per person: from `effective_at` on, an event of that person that occurred before it may not go to a destination whose category the scope does not satisfy.
 * Read by routing (so a replay and a late arrival obey it too) and written when an event with a lower scope arrives. One row per (workspace, person key), keeping the latest.
 */
export const consentWithdrawals = pgTable("consent_withdrawals", {
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  personKey: text("person_key").notNull(),
  scope: text("scope", { enum: ["marketing", "analytics", "denied", "unknown"] }).notNull(),
  effectiveAt: ts("effective_at").notNull(),
  liveWithdrawals: jsonb("live_withdrawals").$type<{ scope: string; effective_at: string }[]>().notNull().default([]),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.workspaceId, t.personKey] }),
  index("consent_withdrawals_effective_ix").on(t.effectiveAt),
  index("consent_withdrawals_iid_ix").on(t.workspaceId, sql`btrim(substring(person_key from 5))`).where(sql`person_key LIKE 'iid:%'`),
  index("consent_withdrawals_uid_ix").on(t.workspaceId, sql`btrim(substring(person_key from 5))`).where(sql`person_key LIKE 'uid:%'`),
]);

export const RETL_DRIVERS = ["postgres", "clickhouse", "bigquery", "snowflake", "databricks"] as const;
export const RETL_SYNC_MODES = ["upsert", "insert_only", "diff"] as const;

export type RetlColumnMappingRecord = {
  user_id?: string;
  instance_id?: string;
  group_id?: string;
  email?: string;
  phone?: string;
  first_name?: string;
  last_name?: string;
  city?: string;
  region?: string;
  postal_code?: string;
  country?: string;
  consent_scope?: string;
  traits?: Record<string, string>;
  properties?: Record<string, string>;
};

export type RetlRunSummaryRecord = {
  as_of?: string;
  previous?: Omit<RetlRunSummaryRecord, "previous">;
  phase?: string;
  marketing?: number;
  held_by_consent?: number;
  queued_for_test?: number;
  dry_run: boolean;
  rows_scanned: number;
  added: number;
  updated: number;
  removed: number;
  unchanged: number;
  events_emitted: number;
  events_accepted: number;
  events_rejected: number;
  duration_ms: number;
};

/** Reverse ETL SQL diff syncs: poll read-only Postgres or ClickHouse queries and emit canonical server events into the same router/worker pipeline. */
export const retlSyncs = pgTable("retl_syncs", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  sourceId: uuid("source_id").notNull().references(() => sources.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  enabled: boolean("enabled").notNull().default(false),
  driver: text("driver", { enum: RETL_DRIVERS }).notNull(),
  /** Non-secret credential ref for CredentialSource (CONNECTIONS_WS_<WORKSPACE_ID>_<REF>_RETL_POSTGRES_URL or RETL_CLICKHOUSE_*). */
  connectionRef: text("connection_ref").notNull(),
  querySql: text("query_sql").notNull(),
  primaryKeyColumn: text("primary_key_column").notNull(),
  eventName: text("event_name").notNull().default("identify"),
  eventType: text("event_type", { enum: ["track", "identify", "group"] }).notNull().default("identify"),
  syncMode: text("sync_mode", { enum: RETL_SYNC_MODES }).notNull().default("upsert"),
  removedEventName: text("removed_event_name"),
  columnMapping: jsonb("column_mapping").$type<RetlColumnMappingRecord>().notNull().default({}),
  defaultConsentScope: text("default_consent_scope", { enum: ["marketing", "analytics", "denied", "unknown"] }).notNull().default("unknown"),
  scheduleMinutes: integer("schedule_minutes"),
  dependsOnSyncId: uuid("depends_on_sync_id"),
  /** Lease columns preventing overlapping concurrent runs of the same sync across pooled connections and workers. */
  runningToken: uuid("running_token"),
  runningUntil: ts("running_until"),
  lastRunAt: ts("last_run_at"),
  lastRunStatus: text("last_run_status", { enum: ["ok", "error", "cancelled"] }),
  lastRunError: text("last_run_error"),
  lastRunSummary: jsonb("last_run_summary").$type<RetlRunSummaryRecord>(),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [
  unique("retl_syncs_workspace_name_ux").on(t.workspaceId, t.name),
  unique("retl_syncs_workspace_id_ux").on(t.workspaceId, t.id),
  check("retl_syncs_no_self_check", sql`${t.dependsOnSyncId} <> ${t.id}`),
  foreignKey({ name: "retl_syncs_dependency_fk", columns: [t.workspaceId, t.dependsOnSyncId], foreignColumns: [t.workspaceId, t.id] }),
  index("retl_syncs_dependency_ix").on(t.workspaceId, t.dependsOnSyncId).where(sql`${t.dependsOnSyncId} IS NOT NULL`),
]);

export const retlSyncRuns = pgTable("retl_sync_runs", {
  id: id(),
  position: bigint("position", { mode: "bigint" }).notNull().generatedAlwaysAsIdentity(),
  workspaceId: uuid("workspace_id").notNull(),
  syncId: uuid("sync_id").notNull(),
  leaseToken: uuid("lease_token").notNull(),
  status: text("status", { enum: ["reading", "applying", "completed", "failed", "cancelled", "expired"] }).notNull(),
  warehouseStop: text("warehouse_stop", { enum: ["stopped", "finished"] }),
  trigger: text("trigger", { enum: ["manual", "scheduled"] }).notNull(),
  startedAt: ts("started_at").notNull(),
  finishedAt: ts("finished_at"),
  summary: jsonb("summary").$type<Omit<RetlRunSummaryRecord, "previous">>(),
}, (t) => [
  foreignKey({ name: "retl_sync_runs_sync_fk", columns: [t.workspaceId, t.syncId], foreignColumns: [retlSyncs.workspaceId, retlSyncs.id] }).onDelete("cascade"),
  uniqueIndex("retl_sync_runs_history_ix").on(t.workspaceId, t.syncId, t.position),
  uniqueIndex("retl_sync_runs_target_ix").on(t.workspaceId, t.syncId, t.id),
  uniqueIndex("retl_sync_runs_open_ix").on(t.workspaceId, t.syncId).where(sql`${t.finishedAt} IS NULL`),
  check("retl_sync_runs_warehouse_stop_check", sql`${t.warehouseStop} IS NULL OR (${t.status} = 'cancelled' AND ${t.warehouseStop} IN ('stopped', 'finished'))`),
]);

export const retlSyncDrafts = pgTable("retl_sync_drafts", {
  id: id(),
  position: bigint("position", { mode: "bigint" }).notNull().generatedAlwaysAsIdentity(),
  workspaceId: uuid("workspace_id").notNull(),
  syncId: uuid("sync_id").notNull(),
  authorHash: text("author_hash").notNull(),
  baseVersion: text("base_version").notNull(),
  beforeScheduleMinutes: integer("before_schedule_minutes"),
  proposedScheduleMinutes: integer("proposed_schedule_minutes"),
  mappingField: text("mapping_field", { enum: ["first_name", "last_name", "city", "region", "postal_code", "country"] }),
  beforeColumn: text("before_column"),
  proposedColumn: text("proposed_column"),
  beforeQuerySql: text("before_query_sql"),
  proposedQuerySql: text("proposed_query_sql"),
  queryDigest: text("query_digest"),
  queryRows: integer("query_rows"),
  queryChanged: integer("query_changed"),
  queryHeld: integer("query_held"),
  status: text("status", { enum: ["pending", "approved", "rejected", "withdrawn"] }).notNull().default("pending"),
  reviewerHash: text("reviewer_hash"),
  reviewedVersion: text("reviewed_version"),
  createdAt: ts("created_at").notNull().defaultNow(),
  decidedAt: ts("decided_at"),
}, (t) => [
  foreignKey({ name: "retl_sync_drafts_sync_fk", columns: [t.workspaceId, t.syncId], foreignColumns: [retlSyncs.workspaceId, retlSyncs.id] }).onDelete("cascade"),
  uniqueIndex("retl_sync_drafts_pending_ix").on(t.workspaceId, t.syncId).where(sql`${t.status} = 'pending'`),
  uniqueIndex("retl_sync_drafts_inbox_ix").on(t.workspaceId, t.position),
  uniqueIndex("retl_sync_drafts_history_ix").on(t.workspaceId, t.syncId, t.position),
]);

export const RETL_TRIGGER_MODES = ["incremental", "full_resync", "reset_cdc"] as const;

export const retlSyncTriggers = pgTable("retl_sync_triggers", {
  workspaceId: uuid("workspace_id").notNull(),
  requestId: uuid("request_id").notNull(),
  position: bigint("position", { mode: "bigint" }).notNull().generatedAlwaysAsIdentity(),
  syncId: uuid("sync_id").notNull(),
  authorHash: text("author_hash").notNull(),
  revision: text("revision").notNull(),
  mode: text("mode", { enum: RETL_TRIGGER_MODES }).notNull(),
  runId: uuid("run_id"),
  stale: boolean("stale").notNull().default(false),
  createdAt: ts("created_at").notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.workspaceId, t.requestId] }),
  foreignKey({ name: "retl_sync_triggers_sync_fk", columns: [t.workspaceId, t.syncId], foreignColumns: [retlSyncs.workspaceId, retlSyncs.id] }).onDelete("cascade"),
  foreignKey({ name: "retl_sync_triggers_run_fk", columns: [t.workspaceId, t.syncId, t.runId], foreignColumns: [retlSyncRuns.workspaceId, retlSyncRuns.syncId, retlSyncRuns.id] }).onDelete("cascade"),
  uniqueIndex("retl_sync_triggers_pending_ix").on(t.workspaceId, t.syncId).where(sql`${t.runId} IS NULL AND NOT ${t.stale}`),
  uniqueIndex("retl_sync_triggers_history_ix").on(t.workspaceId, t.syncId, t.position),
]);

/** The receipt outlives the sync, including the history and checkpoints that cascade with it. */
export const retlSyncRetirements = pgTable("retl_sync_retirements", {
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  syncId: uuid("sync_id").notNull(),
  sourceId: uuid("source_id").notNull(),
  destinationId: uuid("destination_id").notNull(),
  actorHash: text("actor_hash").notNull(),
  revision: text("revision").notNull(),
  checkpointRows: integer("checkpoint_rows").notNull(),
  runs: integer("runs").notNull(),
  drafts: integer("drafts").notNull(),
  triggers: integer("triggers").notNull(),
  deletedAt: ts("deleted_at").notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.workspaceId, t.syncId] }),
  unique().on(t.workspaceId, t.sourceId),
  unique().on(t.workspaceId, t.destinationId),
]);

export type RetlRowIdentityRecord = {
  user_id?: string;
  instance_id?: string;
  group_id?: string;
};

/** Per-row SHA-256 diff state for Reverse ETL syncs. Stores only row keys, hashes, effective consent scope, and non-PII opaque ids — never raw PII. */
export const retlSyncState = pgTable("retl_sync_state", {
  syncId: uuid("sync_id").notNull().references(() => retlSyncs.id, { onDelete: "cascade" }),
  rowKey: text("row_key").notNull(),
  rowHash: text("row_hash").notNull(),
  /** `removed` tombstones preserve monotonic `version` so a row that exits and later re-enters never collides with an earlier event_id. */
  status: text("status", { enum: ["active", "removed"] }).notNull().default("active"),
  version: integer("version").notNull().default(1),
  /** Effective consent scope when the row was last active; stamped on removal events so removals never drift to sync defaults. */
  lastConsentScope: text("last_consent_scope", { enum: ["marketing", "analytics", "denied", "unknown"] }).notNull().default("unknown"),
  /** Non-PII opaque identity fields (user_id, instance_id, group_id) retained only when consent allows identity linking. */
  lastIdentity: jsonb("last_identity").$type<RetlRowIdentityRecord>().notNull().default({}),
  lastSeenAt: ts("last_seen_at").notNull().defaultNow(),
}, (t) => [primaryKey({ columns: [t.syncId, t.rowKey] })]);

/** Inspectable, PII-safe record of signed engine webhooks that were acknowledged 200 rejected (pending settlement, mixed currencies, replay window, malformed payload). */
export const engineRejections = pgTable("engine_rejections", {
  id: id(),
  workspaceId: uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
  sourceId: uuid("source_id").notNull().references(() => sources.id, { onDelete: "cascade" }),
  topic: text("topic").notNull(),
  code: text("code").notNull(),
  error: text("error").notNull(),
  orderId: text("order_id"),
  refundId: text("refund_id"),
  createdAt: ts("created_at").notNull().defaultNow(),
}, (t) => [
  index("engine_rejections_workspace_order_ix").on(t.workspaceId, t.orderId, t.createdAt),
]);

const workspaceFk = () => uuid("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" });
export const trackingPlans = pgTable("tracking_plans", {
  id: id(),
  workspaceId: workspaceFk(),
  name: text("name").notNull(),
  status: text("status", { enum: ["draft", "active", "disabled"] }).notNull(),
  enforcementMode: text("enforcement_mode", { enum: ["observe", "quarantine", "drop"] }).notNull(),
  rulesJson: jsonb("rules_json").notNull(),
  version: integer("version").notNull().default(1),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, t => [
  unique().on(t.workspaceId, t.name),
  uniqueIndex("tracking_plans_active_ix").on(t.workspaceId).where(sql`${t.status} = 'active'`),
]);

export const trackingPlanViolations = pgTable("tracking_plan_violations", {
  id: id(),
  workspaceId: workspaceFk(),
  sourceId: uuid("source_id").notNull().references(() => sources.id, { onDelete: "cascade" }),
  planId: uuid("plan_id").notNull().references(() => trackingPlans.id, { onDelete: "cascade" }),
  eventId: text("event_id").notNull(),
  eventName: text("event_name").notNull(),
  planVersion: integer("plan_version"),
  resolvedAt: ts("resolved_at"),
  alertClaim: uuid("alert_claim"),
  alertClaimUntil: ts("alert_claim_until"),
  ruleCode: text("rule_code").notNull(),
  actionTaken: text("action_taken").notNull(),
  samplePath: text("sample_path").notNull(),
  occurredAt: ts("occurred_at").notNull().defaultNow(),
}, t => [
  index("tracking_plan_review_ix").on(t.workspaceId, t.sourceId, t.planId, t.planVersion, t.eventId, t.eventName)
    .where(sql`${t.actionTaken} = 'quarantined' AND ${t.planVersion} IS NOT NULL`),
  index("tracking_plan_violations_recent_ix").on(t.workspaceId, t.occurredAt.desc()),
  index("tracking_plan_violations_prune_ix").on(t.occurredAt),
]);

export const trackingPlanWindows = pgTable("tracking_plan_windows", {
  workspaceId: workspaceFk(),
  sourceId: uuid("source_id").notNull().references(() => sources.id, { onDelete: "cascade" }),
  eventName: text("event_name").notNull(),
  minute: ts("minute").notNull(),
  count: integer("count").notNull(),
}, t => [primaryKey({ columns: [t.workspaceId, t.sourceId, t.eventName, t.minute] }), index("tracking_plan_windows_prune_ix").on(t.minute)]);

export const DEFERRED_LINK_MECHANISMS = ["play_install_referrer", "ios_paste_control", "app_clip", "cdp_identity_stitch"] as const;
export type DeferredLinkMechanism = (typeof DEFERRED_LINK_MECHANISMS)[number];

/** Workspace-owned Universal Links (AASA), Android App Links (assetlinks.json), and custom short-link domain settings. */
export const linkDomainConfigs = pgTable("link_domain_configs", {
  workspaceId: uuid("workspace_id").primaryKey().references(() => workspaces.id, { onDelete: "cascade" }),
  customDomain: text("custom_domain").unique(),
  brandName: text("brand_name").notNull().default("Archway"),
  appleTeamId: text("apple_team_id"),
  appleBundleIds: text("apple_bundle_ids").array().notNull().default(sql`'{}'::text[]`),
  appleAppClipIds: text("apple_app_clip_ids").array().notNull().default(sql`'{}'::text[]`),
  applePaths: text("apple_paths").array().notNull().default(sql`ARRAY['/l/*', '/go/*']::text[]`),
  iosAppStoreUrl: text("ios_app_store_url"),
  androidPackageName: text("android_package_name"),
  androidSha256Fingerprints: text("android_sha256_fingerprints").array().notNull().default(sql`'{}'::text[]`),
  defaultFallbackUrl: text("default_fallback_url"),
  domainVerifiedAt: ts("domain_verified_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
});

/** Owned branded short links with Universal/App Link routes, UTM attribution, and QR support. */
export const shortLinks = pgTable("short_links", {
  id: id(),
  workspaceId: workspaceFk(),
  code: text("code").notNull().unique(),
  targetUrl: text("target_url").notNull(),
  appRoute: text("app_route"),
  iosFallbackUrl: text("ios_fallback_url"),
  androidFallbackUrl: text("android_fallback_url"),
  campaignId: text("campaign_id"),
  utmParams: jsonb("utm_params").$type<Record<string, string>>().notNull().default({}),
  metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
  clickCount: bigint("click_count", { mode: "number" }).notNull().default(0),
  expiresAt: ts("expires_at"),
  disabledAt: ts("disabled_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [index("short_links_workspace_created_ix").on(t.workspaceId, t.createdAt.desc())]);

/** Who a discount code credits (creators/routes.ts). `key` is the caller's own handle for the creator. */
export const creators = pgTable("creators", {
  id: id(),
  workspaceId: workspaceFk(),
  key: text("key").notNull(),
  name: text("name").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
  updatedAt: ts("updated_at").notNull().defaultNow(),
}, (t) => [unique("creators_workspace_key_ux").on(t.workspaceId, t.key), unique("creators_workspace_id_ux").on(t.workspaceId, t.id)]);

/** The one form in which two discount codes are compared, in SQL on both sides. JavaScript's `toLowerCase` is another rule and is never mixed in. */
export const codeKey = (code: unknown) => sql<string>`lower(btrim((${code})::text))`;

/** One assignment of a discount code to a creator, for [startsAt, endsAt). History: a row is never edited, except to set its end. */
export const creatorCodes = pgTable("creator_codes", {
  id: id(),
  workspaceId: workspaceFk(),
  creatorId: uuid("creator_id").notNull(),
  /** As entered, trimmed. Codes are compared with `lower(btrim(code))`. */
  code: text("code").notNull(),
  startsAt: ts("starts_at").notNull(),
  endsAt: ts("ends_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
}, (t) => [
  foreignKey({ name: "creator_codes_creator_fk", columns: [t.workspaceId, t.creatorId], foreignColumns: [creators.workspaceId, creators.id] }),
  uniqueIndex("creator_codes_open_code_ux").on(t.workspaceId, sql`lower(${t.code})`).where(sql`ends_at IS NULL`),
  index("creator_codes_creator_ix").on(t.workspaceId, t.creatorId),
]);

/** Single-use deterministic deferred deep-link intents (zero covert fingerprinting; stores SHA-256 token hash only). */
export const deferredLinkIntents = pgTable("deferred_link_intents", {
  id: id(),
  workspaceId: workspaceFk(),
  linkId: uuid("link_id").notNull().references(() => shortLinks.id, { onDelete: "cascade" }),
  tokenHash: text("token_hash").notNull().unique(),
  mechanism: text("mechanism", { enum: DEFERRED_LINK_MECHANISMS }).notNull(),
  profileId: uuid("profile_id"),
  targetUrl: text("target_url").notNull(),
  appRoute: text("app_route"),
  campaignId: text("campaign_id"),
  utmParams: jsonb("utm_params").$type<Record<string, string>>().notNull().default({}),
  expiresAt: ts("expires_at").notNull(),
  consumedAt: ts("consumed_at"),
  createdAt: ts("created_at").notNull().defaultNow(),
}, (t) => [
  index("deferred_link_intents_ws_profile_ix").on(t.workspaceId, t.profileId).where(sql`profile_id IS NOT NULL`),
  index("deferred_link_intents_expires_ix").on(t.expiresAt),
]);

/** Durable idempotency receipts for transactional `archway.connections.config.v1` applies. */
export const configApplyReceipts = pgTable("config_apply_receipts", {
  workspaceId: workspaceFk(),
  idempotencyKey: text("idempotency_key").notNull(),
  requestFingerprint: text("request_fingerprint").notNull(),
  planHash: text("plan_hash").notNull(),
  previousRevision: text("previous_revision").notNull(),
  revision: text("revision").notNull(),
  receiptJson: jsonb("receipt_json").$type<Record<string, unknown>>().notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.workspaceId, t.idempotencyKey] }),
  index("config_apply_receipts_created_ix").on(t.workspaceId, t.createdAt.desc()),
]);

/**
 * Attribution facts of a paid order, read from its cart attributes. One row for each order that is not refused, written once from the first signed copy, and never part of the order's event. Only a refusal, an
 * erasure and prune take values away.
 * Only order-attribution.ts reads it, through the view order_attribution_readable. The hash columns are what refusals and erasure tombstones are matched by (keyed like the tombstones).
 * A fact that a withdrawal hides is emptied (scope 'none', every value and hash null) and keeps its key. A fact that is refused for good is deleted.
 */
export const orderAttribution = pgTable("order_attribution", {
  workspaceId: workspaceFk(),
  /** The canonical order id, the one ingest correlates an order by (properties.order_id of the purchase). */
  orderId: text("order_id").notNull(),
  /** The stated scope: the strictest of the cart, the order's own consent and Global Privacy Control. 'none' is an order that states no consent, or a fact that was emptied. */
  scope: text("scope", { enum: ["analytics", "marketing", "none"] }).notNull(),
  visitorId: text("visitor_id"),
  /** Not written: the checkout token is stored as `checkoutHash` only. Prune clears old values. */
  checkoutId: text("checkout_id"),
  touches: jsonb("touches").$type<Record<string, unknown>[]>(),
  clickIds: jsonb("click_ids").$type<Record<string, string>>(),
  orderHash: text("order_hash"),
  checkoutHash: text("checkout_hash"),
  visitorHash: text("visitor_hash"),
  /** Erasure hashes of every identity value the first copy carried: every email and phone of the order, its customer, and its addresses, the customer id and the device. */
  personHashes: text("person_hashes").array().notNull().default(sql`'{}'::text[]`),
  /** A hash of the cart as received. A later copy that differs in any hash or in the time of the order is refused (copies must agree). */
  cartHash: text("cart_hash"),
  clickHash: text("click_hash"),
  /** When the order happened (its own time), which a withdrawal's cut-off is compared with. */
  orderedAt: ts("ordered_at").notNull(),
  receivedAt: ts("received_at").notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.workspaceId, t.orderId] }),
  index("order_attribution_received_ix").on(t.workspaceId, t.receivedAt, t.orderId),
  index("order_attribution_order_hash_ix").on(t.workspaceId, t.orderHash),
  index("order_attribution_checkout_hash_ix").on(t.workspaceId, t.checkoutHash),
  index("order_attribution_visitor_hash_ix").on(t.workspaceId, t.visitorHash),
  index("order_attribution_person_ix").using("gin", t.personHashes),
]);

/**
 * What a shopper refused, withdrew or stated for ad credit. Rows are only added and the first write of a row wins. A row hides the facts of its subject ordered at or before covers_until (the same millisecond counts: both times are kept in milliseconds)
 * ('infinity' is permanent: one row for each subject and scope, source ''). `scope` is the consent withdrawn: analytics hides the fact, marketing its click ids.
 * A dated row belongs to the message that stated it (a hash of its source and message id). Erasure tombstones act as permanent refusals in the view and are not copied here.
 */
export const attributionRefusals = pgTable("attribution_refusals", {
  workspaceId: workspaceFk(),
  /** `closed` is the system's own refusal of one order (a later copy that differs, and prune before it empties or removes a fact); the view matches it against the order of the fact alone. */
  kind: text("kind", { enum: ["order", "checkout", "visitor", "closed"] }).notNull(),
  subjectHash: text("subject_hash").notNull(),
  scope: text("scope", { enum: ["analytics", "marketing"] }).notNull(),
  source: text("source").notNull(),
  coversUntil: ts("covers_until").notNull(),
  createdAt: ts("created_at").notNull().defaultNow(),
}, (t) => [
  primaryKey({ columns: [t.workspaceId, t.kind, t.subjectHash, t.scope, t.source] }),
  index("attribution_refusals_compact_ix").on(t.createdAt).where(sql`covers_until < 'infinity'`),
]);

/**
 * What a message named together with an order or a checkout. An anchor is the hash of an order or checkout, a key the hash of anything else the message names (a person key, a visitor, or the other anchor).
 * Rows are only added, from the message alone. The view follows the links from a fact's order and checkout to every key it reaches. Prune removes a link past the retention of facts when no fact can reach its anchor.
 */
export const attributionLinks = pgTable("attribution_links", {
  workspaceId: workspaceFk(),
  anchorHash: text("anchor_hash").notNull(),
  keyHash: text("key_hash").notNull(),
  /** The day (UTC) on which a message stated the link. One row for each link for each day: prune forgets each row by its own day. */
  day: date("day").notNull(),
}, (t) => [
  primaryKey({ columns: [t.workspaceId, t.anchorHash, t.keyHash, t.day] }),
  index("attribution_links_day_ix").on(t.day),
  index("attribution_links_key_ix").on(t.workspaceId, t.keyHash),
]);
