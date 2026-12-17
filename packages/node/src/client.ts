// Server-side Node.js / standard Fetch SDK for Archway Connections (clean-room Apache-2.0).
// Features:
//   - Segment-ergonomic methods (track, identify, page, screen, group, alias) + Archway-native consent & trackOrder helpers
//   - Bounded FIFO batch queue (<= 100 events/batch) preserving per-person ordering
//   - Exponential backoff + Retry-After retries on transient 408/425/429/5xx/network faults; manual redirect refusal
//   - Zero PII and zero writeKey leakage in error messages
import { randomUUID } from "node:crypto";
import { normalizeIntegrations, parseEvent, toMinor } from "@archwayai/connections-spec";
import type { ConsentScope, EventSource, PurposeState } from "@archwayai/connections-spec";

export const LIBRARY_NAME = "@archwayai/connections-node";
export const LIBRARY_VERSION = "0.2.0";
export const MAX_BATCH_SIZE = 100;

export type ConsentInput = {
  scope?: ConsentScope;
  policy_revision?: string;
  analytics_storage?: PurposeState;
  ad_storage?: PurposeState;
  ad_user_data?: PurposeState;
  ad_personalization?: PurposeState;
  /** Convenience nested Google Consent Mode purposes; flattened onto canonical ConsentBlock fields on the wire. */
  purposes?: {
    ad_storage?: PurposeState;
    analytics_storage?: PurposeState;
    ad_user_data?: PurposeState;
    ad_personalization?: PurposeState;
  };
  gpc?: boolean;
  region?: string;
  banner_version?: string;
  updated_at?: string;
};

export type CommonEventInput = {
  eventId?: string;
  event_id?: string;
  messageId?: string;
  occurredAt?: string | Date;
  occurred_at?: string | Date;
  timestamp?: string | Date;
  userId?: string;
  user_id?: string;
  anonymousId?: string;
  anonymous_id?: string;
  instance_id?: string;
  sessionId?: string;
  session_id?: string;
  traits?: Record<string, unknown>;
  context?: Record<string, unknown>;
  integrations?: Readonly<Record<string, boolean>>;
  consent?: ConsentInput;
};

export type TrackInput = CommonEventInput & {
  event?: string;
  event_name?: string;
  properties?: Record<string, unknown>;
};

export type IdentifyInput = CommonEventInput & {
  properties?: Record<string, unknown>;
};

export type PageInput = CommonEventInput & {
  name?: string;
  category?: string;
  properties?: Record<string, unknown>;
};

export type ScreenInput = CommonEventInput & {
  name?: string;
  category?: string;
  properties?: Record<string, unknown>;
};

export type GroupInput = CommonEventInput & {
  groupId?: string;
  group_id?: string;
  properties?: Record<string, unknown>;
};

export type AliasInput = CommonEventInput & {
  previousId?: string;
  previous_id?: string;
  properties?: Record<string, unknown>;
};

export type ConsentEventInput = CommonEventInput & {
  scope: ConsentScope;
  policy_revision?: string;
  analytics_storage?: PurposeState;
  ad_storage?: PurposeState;
  ad_user_data?: PurposeState;
  ad_personalization?: PurposeState;
  purposes?: ConsentInput["purposes"];
  gpc?: boolean;
  region?: string;
  banner_version?: string;
  properties?: Record<string, unknown>;
};

export type OrderItemInput = {
  item_id: string;
  name?: string;
  quantity?: number;
  price_minor?: number;
  category?: string;
  brand?: string;
  variant?: string;
};

export type TrackOrderInput = CommonEventInput & {
  orderId: string;
  currency: string;
  /** Merchandise revenue after discounts, excluding tax and shipping, in major units. */
  revenue?: number | string;
  /** Full order total including tax and shipping, in major units. */
  total?: number | string;
  /** Exact integer minor units (e.g. cents for USD, yen for JPY). Takes precedence if both provided. */
  valueMinor?: number;
  items?: OrderItemInput[];
  coupon?: string;
  shippingMinor?: number;
  taxMinor?: number;
  properties?: Record<string, unknown>;
};

export type EnqueueResult =
  | { eventId: string; queued: true }
  | { eventId: string; queued: false; reason: "disabled" | "closed" | "invalid"; issues?: { path: string; message: string }[] };

export type BatchResult = {
  count: number;
  accepted: number;
  duplicated: number;
  rejected: number;
  status: number;
  dryRun: boolean;
};

export type FlushResult = {
  batches: number;
  accepted: number;
  duplicated: number;
  rejected: number;
  failed: number;
  dryRun: boolean;
};

export type ClientStats = {
  queued: number;
  accepted: number;
  duplicated: number;
  rejected: number;
  dropped: number;
  failedBatches: number;
};

export type ConnectionsClientErrorCode =
  | "invalid_event"
  | "queue_full"
  | "redirect_refused"
  | "http_error"
  | "network_error"
  | "timeout";

export class ConnectionsClientError extends Error {
  readonly code: ConnectionsClientErrorCode;
  readonly status?: number;
  readonly retryable: boolean;

  constructor(code: ConnectionsClientErrorCode, message: string, opts: { status?: number; retryable?: boolean } = {}) {
    super(message);
    this.name = "ConnectionsClientError";
    this.code = code;
    this.status = opts.status;
    this.retryable = opts.retryable ?? false;
  }
}

export type ConnectionsClientOptions = {
  /** Base URL of the Archway Connections collector (e.g. `https://collect.example.com`). */
  host: string;
  /** Per-source write key (sent via `Authorization: Bearer <writeKey>`, never in URLs). */
  writeKey: string;
  environment?: "test" | "preview" | "production";
  source?: EventSource;
  build?: string;
  /** Optional default consent block when omitted on individual calls; leave unset to defer to source defaults. */
  defaultConsent?: ConsentInput;
  /** Trigger background flush once this many events are queued (1..100, default 20). */
  flushAt?: number;
  /** Periodic background flush interval in ms (default 5000; 0 disables timer). */
  flushIntervalMs?: number;
  /** Hard queue cap protecting host memory if collector is down (default 1000). */
  maxQueueSize?: number;
  /** Retries on transient 408/425/429/5xx/network failures (0..10, default 3). */
  maxRetries?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  timeoutMs?: number;
  /** Validate events locally with @archwayai/connections-spec before enqueueing (default true). */
  validateLocally?: boolean;
  /** When true, validates and flushes batches locally without performing HTTP requests. */
  dryRun?: boolean;
  /** When true, all capture calls are silent no-ops. */
  disabled?: boolean;
  fetch?: typeof fetch;
  now?: () => Date;
  random?: () => number;
  onError?: (error: ConnectionsClientError) => void;
  onBatch?: (result: BatchResult) => void;
};

function normalizeHost(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error("ConnectionsClient host must be a valid http(s) URL");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") {
    throw new Error("ConnectionsClient host must use http: or https:");
  }
  if (u.username || u.password) {
    throw new Error("ConnectionsClient host must not embed credentials");
  }
  return u.toString().replace(/\/+$/, "");
}

function parseRetryAfterMs(header: string | null | undefined, nowMs: number, maxMs: number): number | undefined {
  if (!header) return undefined;
  const trimmed = header.trim();
  const sec = Number(trimmed);
  if (Number.isFinite(sec) && sec >= 0) return Math.min(Math.round(sec * 1000), maxMs);
  const parsed = Date.parse(trimmed);
  if (!Number.isNaN(parsed)) return Math.min(Math.max(0, parsed - nowMs), maxMs);
  return undefined;
}

function isoOf(value: string | Date | undefined, fallback: Date): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" && value.trim()) return value.trim();
  return fallback.toISOString();
}

function normalizeConsent(input: ConsentInput): Record<string, unknown> {
  const p = input.purposes ?? {};
  const analytics_storage = input.analytics_storage ?? p.analytics_storage;
  const ad_storage = input.ad_storage ?? p.ad_storage;
  const ad_user_data = input.ad_user_data ?? p.ad_user_data;
  const ad_personalization = input.ad_personalization ?? p.ad_personalization;
  const policy_revision = input.policy_revision ?? input.banner_version;
  return {
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
    ...(policy_revision !== undefined ? { policy_revision } : {}),
    ...(analytics_storage !== undefined ? { analytics_storage } : {}),
    ...(ad_storage !== undefined ? { ad_storage } : {}),
    ...(ad_user_data !== undefined ? { ad_user_data } : {}),
    ...(ad_personalization !== undefined ? { ad_personalization } : {}),
    ...(input.gpc !== undefined ? { gpc: input.gpc } : {}),
    ...(input.region !== undefined ? { region: input.region } : {}),
  };
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("aborted"));
      return;
    }
    // Keep active retry/delivery timers referenced so an awaited flush()/close() is not abandoned by early process exit.
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function scrubSecret(text: string, secret: string): string {
  if (!secret || secret.length < 4) return text;
  return text.split(secret).join("[redacted]");
}

function finiteInt(value: number | undefined, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : fallback;
}

const MAX_BATCH_BYTES = 480 * 1024; // Stays safely under the collector's 512 KiB MAX_BODY_BYTES limit.
const MAX_RESPONSE_BYTES = 1024 * 1024;

async function readBoundedResponseJson(res: Response): Promise<unknown> {
  if (!res.body || typeof res.body.getReader !== "function") {
    const raw = await res.text();
    if (Buffer.byteLength(raw, "utf8") > MAX_RESPONSE_BYTES) throw new Error("response too large");
    return JSON.parse(raw);
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      if (total + value.byteLength > MAX_RESPONSE_BYTES) {
        await reader.cancel().catch(() => {});
        throw new Error("response too large");
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return JSON.parse(Buffer.concat(chunks, total).toString("utf8"));
}

export class ConnectionsClient {
  private readonly endpoint: string;
  private readonly writeKey: string;
  private readonly environment: "test" | "preview" | "production";
  private readonly source: EventSource;
  private readonly build?: string;
  private readonly defaultConsent?: Record<string, unknown>;
  private readonly flushAt: number;
  private readonly flushIntervalMs: number;
  private readonly maxQueueSize: number;
  private readonly maxRetries: number;
  private readonly retryBaseMs: number;
  private readonly retryMaxMs: number;
  private readonly timeoutMs: number;
  private readonly validateLocally: boolean;
  private readonly dryRun: boolean;
  private readonly disabled: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => Date;
  private readonly random: () => number;
  private readonly onError?: (error: ConnectionsClientError) => void;
  private readonly onBatch?: (result: BatchResult) => void;

  /** Pre-serialized JSON snapshots of queued events so batch assembly can never fail on non-serializable values or post-enqueue mutations. */
  private readonly queue: string[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private activeDrain: Promise<FlushResult> | null = null;
  private activeDrainAbort: AbortController | null = null;
  private closed = false;

  private acceptedCount = 0;
  private duplicatedCount = 0;
  private rejectedCount = 0;
  private droppedCount = 0;
  private failedBatchesCount = 0;

  constructor(opts: ConnectionsClientOptions) {
    this.disabled = opts.disabled ?? false;
    this.dryRun = opts.dryRun ?? false;
    this.endpoint = this.disabled || this.dryRun ? (opts.host ? `${normalizeHost(opts.host)}/v1/batch` : "https://dry-run.invalid/v1/batch") : `${normalizeHost(opts.host)}/v1/batch`;
    this.writeKey = (opts.writeKey ?? "").trim();
    if (!this.disabled && !this.dryRun && !this.writeKey) {
      throw new Error("ConnectionsClient requires a non-empty writeKey");
    }
    this.environment = opts.environment ?? "production";
    this.source = opts.source ?? "server";
    this.build = opts.build;
    this.defaultConsent = opts.defaultConsent ? normalizeConsent(opts.defaultConsent) : undefined;
    this.flushAt = Math.min(Math.max(finiteInt(opts.flushAt, 20), 1), MAX_BATCH_SIZE);
    this.flushIntervalMs = Math.max(finiteInt(opts.flushIntervalMs, 5000), 0);
    this.maxQueueSize = Math.max(finiteInt(opts.maxQueueSize, 1000), this.flushAt);
    this.maxRetries = Math.min(Math.max(finiteInt(opts.maxRetries, 3), 0), 10);
    this.retryBaseMs = Math.max(finiteInt(opts.retryBaseMs, 250), 10);
    this.retryMaxMs = Math.max(finiteInt(opts.retryMaxMs, 10_000), this.retryBaseMs);
    this.timeoutMs = Math.max(finiteInt(opts.timeoutMs, 10_000), 100);
    this.validateLocally = opts.validateLocally ?? true;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
    this.now = opts.now ?? (() => new Date());
    this.random = opts.random ?? Math.random;
    this.onError = opts.onError;
    this.onBatch = opts.onBatch;
  }

  /** Returns live counters for observability and health checks. */
  stats(): ClientStats {
    return {
      queued: this.queue.length,
      accepted: this.acceptedCount,
      duplicated: this.duplicatedCount,
      rejected: this.rejectedCount,
      dropped: this.droppedCount,
      failedBatches: this.failedBatchesCount,
    };
  }

  track(input: TrackInput): EnqueueResult {
    const name = input.event_name ?? input.event;
    if (!name || typeof name !== "string") {
      return this.rejectInvalid(input, "evt", [{ path: "event_name", message: "track requires event or event_name" }]);
    }
    return this.enqueue(this.buildEnvelope("track", name, "evt", input, input.properties));
  }

  identify(input: IdentifyInput): EnqueueResult {
    return this.enqueue(this.buildEnvelope("identify", "identify", "identify", input, input.properties));
  }

  page(input: PageInput): EnqueueResult {
    const props: Record<string, unknown> = {
      ...(input.properties ?? {}),
      ...(input.name ? { name: input.name } : {}),
      ...(input.category ? { category: input.category } : {}),
    };
    return this.enqueue(this.buildEnvelope("page", "page_view", "page", input, props));
  }

  screen(input: ScreenInput): EnqueueResult {
    const props: Record<string, unknown> = {
      ...(input.properties ?? {}),
      ...(input.name ? { name: input.name } : {}),
      ...(input.category ? { category: input.category } : {}),
    };
    return this.enqueue(this.buildEnvelope("screen", "screen_view", "screen", input, props));
  }

  group(input: GroupInput): EnqueueResult {
    const groupId = input.group_id ?? input.groupId;
    if (!groupId) {
      return this.rejectInvalid(input, "group", [{ path: "properties.group_id", message: "group requires groupId or group_id" }]);
    }
    const props: Record<string, unknown> = { ...(input.properties ?? {}), group_id: groupId };
    return this.enqueue(this.buildEnvelope("group", "group", "group", input, props));
  }

  alias(input: AliasInput): EnqueueResult {
    const previousId = input.previous_id ?? input.previousId;
    if (!previousId) {
      return this.rejectInvalid(input, "alias", [{ path: "properties.previous_id", message: "alias requires previousId or previous_id" }]);
    }
    const props: Record<string, unknown> = { ...(input.properties ?? {}), previous_id: previousId };
    return this.enqueue(this.buildEnvelope("alias", "alias", "alias", input, props));
  }

  consent(input: ConsentEventInput): EnqueueResult {
    const consent: ConsentInput = {
      scope: input.scope,
      ...(input.policy_revision !== undefined ? { policy_revision: input.policy_revision } : {}),
      ...(input.analytics_storage !== undefined ? { analytics_storage: input.analytics_storage } : {}),
      ...(input.ad_storage !== undefined ? { ad_storage: input.ad_storage } : {}),
      ...(input.ad_user_data !== undefined ? { ad_user_data: input.ad_user_data } : {}),
      ...(input.ad_personalization !== undefined ? { ad_personalization: input.ad_personalization } : {}),
      ...(input.purposes ? { purposes: input.purposes } : {}),
      ...(input.gpc !== undefined ? { gpc: input.gpc } : {}),
      ...(input.region !== undefined ? { region: input.region } : {}),
      ...(input.banner_version !== undefined ? { banner_version: input.banner_version } : {}),
    };
    return this.enqueue(this.buildEnvelope("consent", "consent_updated", "consent", { ...input, consent }, input.properties));
  }

  /**
   * Authoritative server-side purchase helper: derives deterministic `event_id = purchase_<orderId>`
   * so browser pixel purchases and server checkout purchases deduplicate automatically across ad platforms.
   */
  trackOrder(input: TrackOrderInput): EnqueueResult {
    const orderId = input.orderId?.trim();
    if (!orderId) {
      return this.rejectInvalid(input, "purchase", [{ path: "properties.order_id", message: "trackOrder requires orderId" }]);
    }
    const currency = input.currency?.trim().toUpperCase();
    if (!currency || currency.length !== 3) {
      return this.rejectInvalid(input, "purchase", [{ path: "properties.currency", message: "trackOrder requires a 3-letter ISO currency code" }]);
    }
    const total = toMinor(input.total, currency);
    const revenue = toMinor(input.revenue, currency);
    for (const [key, raw, minor] of [
      ["order_total_minor", input.total, total],
      ["revenue_minor", input.revenue, revenue],
    ] as const) {
      if (raw === undefined) continue;
      const existing = input.properties?.[key];
      if (minor === undefined || minor < 0 || (existing !== undefined && existing !== minor)) {
        return this.rejectInvalid(input, "purchase", [{ path: "properties." + key, message: "Invalid or conflicting trackOrder amount" }]);
      }
    }
    const valueMinor = input.valueMinor ?? total ?? revenue;
    if (valueMinor === undefined || !Number.isSafeInteger(valueMinor) || valueMinor < 0) {
      return this.rejectInvalid(input, "purchase", [{ path: "properties.value_minor", message: "trackOrder requires a valid valueMinor, total or revenue" }]);
    }
    const eventId = input.event_id ?? input.eventId ?? input.messageId ?? `purchase_${orderId}`;
    const props: Record<string, unknown> = {
      ...(input.properties ?? {}),
      order_id: orderId,
      currency,
      value_minor: valueMinor,
      ...(total !== undefined ? { order_total_minor: total } : {}),
      ...(revenue !== undefined ? { revenue_minor: revenue } : {}),
      ...(input.items ? { items: input.items } : {}),
      ...(input.coupon ? { coupon: input.coupon } : {}),
      ...(input.shippingMinor !== undefined ? { shipping_minor: input.shippingMinor } : {}),
      ...(input.taxMinor !== undefined ? { tax_minor: input.taxMinor } : {}),
    };
    return this.enqueue(this.buildEnvelope("track", "purchase", "purchase", { ...input, event_id: eventId }, props));
  }

  /** Flushes all currently queued events in FIFO batches of up to 100, coalescing concurrent flush calls safely. */
  async flush(opts: { signal?: AbortSignal } = {}): Promise<FlushResult> {
    this.clearTimer();
    const aggregate: FlushResult = { batches: 0, accepted: 0, duplicated: 0, rejected: 0, failed: 0, dryRun: this.dryRun };
    if (this.disabled) return aggregate;

    for (;;) {
      if (this.activeDrain) {
        const activeAbort = this.activeDrainAbort;
        const onOuterAbort = () => activeAbort?.abort(opts.signal?.reason);
        if (opts.signal?.aborted) onOuterAbort();
        else opts.signal?.addEventListener("abort", onOuterAbort, { once: true });
        try {
          const prev = await this.activeDrain;
          aggregate.batches += prev.batches;
          aggregate.accepted += prev.accepted;
          aggregate.duplicated += prev.duplicated;
          aggregate.rejected += prev.rejected;
          aggregate.failed += prev.failed;
        } finally {
          opts.signal?.removeEventListener("abort", onOuterAbort);
        }
        if (this.queue.length === 0 || opts.signal?.aborted) return aggregate;
      }
      if (this.queue.length === 0 || opts.signal?.aborted) return aggregate;

      const drainAc = new AbortController();
      const onOuterAbort = () => drainAc.abort(opts.signal?.reason);
      if (opts.signal?.aborted) onOuterAbort();
      else opts.signal?.addEventListener("abort", onOuterAbort, { once: true });

      const drain = this.runDrain(drainAc.signal);
      this.activeDrain = drain;
      this.activeDrainAbort = drainAc;
      try {
        const res = await drain;
        aggregate.batches += res.batches;
        aggregate.accepted += res.accepted;
        aggregate.duplicated += res.duplicated;
        aggregate.rejected += res.rejected;
        aggregate.failed += res.failed;
      } finally {
        opts.signal?.removeEventListener("abort", onOuterAbort);
        if (this.activeDrain === drain) {
          this.activeDrain = null;
          this.activeDrainAbort = null;
        }
      }
      if (this.queue.length === 0 || opts.signal?.aborted) return aggregate;
    }
  }

  /** Stops accepting new events, cancels the background flush timer, and drains the remaining queue bounded by timeoutMs. */
  async close(opts: { timeoutMs?: number } = {}): Promise<FlushResult> {
    this.closed = true;
    this.clearTimer();
    const timeoutMs = opts.timeoutMs ?? 5_000;
    const ac = new AbortController();
    // Keep the close deadline timer referenced so an awaited close() cannot be abandoned before finishing or timing out.
    const t = setTimeout(() => ac.abort(new ConnectionsClientError("timeout", `flush timed out after ${timeoutMs}ms`)), timeoutMs);
    try {
      return await this.flush({ signal: ac.signal });
    } finally {
      clearTimeout(t);
    }
  }

  // ---- Internal helpers ----

  private resolveEventId(input: CommonEventInput, prefix: string): string {
    return input.event_id ?? input.eventId ?? input.messageId ?? `${prefix}_${randomUUID()}`;
  }

  private rejectInvalid(input: CommonEventInput, prefix: string, issues: { path: string; message: string }[]): EnqueueResult {
    const eventId = this.resolveEventId(input, prefix);
    if (this.disabled) return { eventId, queued: false, reason: "disabled" };
    if (this.closed) return { eventId, queued: false, reason: "closed" };
    this.rejectedCount++;
    this.reportError(new ConnectionsClientError("invalid_event", `invalid event (${issues[0]?.path ?? "event"}: ${issues[0]?.message ?? "schema error"})`));
    return { eventId, queued: false, reason: "invalid", issues };
  }

  private buildEnvelope(
    type: "track" | "identify" | "page" | "screen" | "group" | "alias" | "consent",
    eventName: string,
    prefix: string,
    input: CommonEventInput,
    properties?: Record<string, unknown>,
  ): { eventId: string; raw: Record<string, unknown> } {
    const now = this.now();
    const eventId = this.resolveEventId(input, prefix);
    const occurredAt = isoOf(input.occurred_at ?? input.occurredAt ?? input.timestamp, now);
    const userId = input.user_id ?? input.userId;
    const instanceId = input.instance_id ?? input.anonymousId ?? input.anonymous_id;
    const sessionId = input.session_id ?? input.sessionId;
    const identity: Record<string, string> = {};
    if (userId) identity.user_id = userId;
    if (instanceId) identity.instance_id = instanceId;
    if (sessionId) identity.session_id = sessionId;

    const consent = input.consent ? normalizeConsent(input.consent) : this.defaultConsent;
    const context: Record<string, unknown> = {
      ...(input.context ?? {}),
      library: (input.context as { library?: unknown } | undefined)?.library ?? { name: LIBRARY_NAME, version: LIBRARY_VERSION },
    };

    const raw: Record<string, unknown> = {
      event_id: eventId,
      type,
      event_name: eventName,
      occurred_at: occurredAt,
      source: this.source,
      environment: this.environment,
      ...(this.build ? { build: this.build } : {}),
      ...(Object.keys(identity).length > 0 ? { identity } : {}),
      ...(input.traits ? { traits: input.traits } : {}),
      context,
      ...(input.integrations !== undefined ? { integrations: normalizeIntegrations(input.integrations) } : {}),
      ...(consent ? { consent } : {}),
      ...(properties && Object.keys(properties).length > 0 ? { properties } : {}),
    };
    return { eventId, raw };
  }

  private enqueue(built: { eventId: string; raw: Record<string, unknown> }): EnqueueResult {
    if (this.disabled) return { eventId: built.eventId, queued: false, reason: "disabled" };
    if (this.closed) return { eventId: built.eventId, queued: false, reason: "closed" };

    // Serialize and snapshot per-event before validation and queueing so BigInt/circular values reject only this event and never poison neighboring batch events.
    let serialized: string;
    let snapshot: Record<string, unknown>;
    try {
      serialized = JSON.stringify(built.raw);
      snapshot = JSON.parse(serialized) as Record<string, unknown>;
    } catch {
      this.rejectedCount++;
      this.reportError(new ConnectionsClientError("invalid_event", "event payload is not JSON-serializable"));
      return { eventId: built.eventId, queued: false, reason: "invalid", issues: [{ path: "", message: "event payload is not JSON-serializable" }] };
    }
    if (Buffer.byteLength(serialized, "utf8") + 13 > MAX_BATCH_BYTES) {
      this.rejectedCount++;
      this.reportError(new ConnectionsClientError("invalid_event", `event payload exceeds maximum batch size of ${MAX_BATCH_BYTES} bytes`));
      return { eventId: built.eventId, queued: false, reason: "invalid", issues: [{ path: "", message: `event payload exceeds ${MAX_BATCH_BYTES} bytes` }] };
    }

    if (this.validateLocally) {
      const checked = parseEvent(snapshot, {
        source: this.source,
        environment: this.environment,
        now: this.now(),
        consent: { scope: "unknown" },
      });
      if (!checked.ok) {
        this.rejectedCount++;
        const first = checked.issues[0];
        this.reportError(new ConnectionsClientError("invalid_event", `invalid event (${first?.path || "event"}: ${first?.message ?? "schema error"})`));
        return { eventId: built.eventId, queued: false, reason: "invalid", issues: checked.issues };
      }
    }

    if (this.queue.length >= this.maxQueueSize) {
      this.queue.shift();
      this.droppedCount++;
      this.reportError(new ConnectionsClientError("queue_full", `queue exceeded maxQueueSize (${this.maxQueueSize}); dropped oldest event`));
    }

    this.queue.push(serialized);
    if (this.queue.length >= this.flushAt) {
      void this.flush().catch(() => {});
    } else {
      this.scheduleTimer();
    }
    return { eventId: built.eventId, queued: true };
  }

  private scheduleTimer(): void {
    if (this.timer || this.flushIntervalMs <= 0 || this.closed) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.flush().catch(() => {});
    }, this.flushIntervalMs);
    this.timer.unref?.();
  }

  private clearTimer(): void {
    if (!this.timer) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private reportError(err: ConnectionsClientError): void {
    this.onError?.(err);
  }

  private takeNextBatch(): string[] {
    const slice: string[] = [];
    // Account for '{"events":[' + ']}' wrapper overhead (13 bytes) plus comma separators.
    let bytes = 13;
    while (this.queue.length > 0 && slice.length < MAX_BATCH_SIZE) {
      const next = this.queue[0]!;
      const nextBytes = Buffer.byteLength(next, "utf8") + (slice.length > 0 ? 1 : 0);
      if (slice.length > 0 && bytes + nextBytes > MAX_BATCH_BYTES) break;
      this.queue.shift();
      slice.push(next);
      bytes += nextBytes;
    }
    return slice;
  }

  private async runDrain(signal?: AbortSignal): Promise<FlushResult> {
    const out: FlushResult = { batches: 0, accepted: 0, duplicated: 0, rejected: 0, failed: 0, dryRun: this.dryRun };
    while (this.queue.length > 0 && !signal?.aborted) {
      const slice = this.takeNextBatch();
      const batch = await this.sendBatch(slice, signal);
      out.batches++;
      if (batch.ok) {
        out.accepted += batch.result.accepted;
        out.duplicated += batch.result.duplicated;
        out.rejected += batch.result.rejected;
        this.acceptedCount += batch.result.accepted;
        this.duplicatedCount += batch.result.duplicated;
        this.rejectedCount += batch.result.rejected;
        this.onBatch?.(batch.result);
      } else {
        out.failed += slice.length;
        this.failedBatchesCount++;
        this.reportError(batch.error);
      }
    }
    return out;
  }

  private async sendBatch(
    events: string[],
    outerSignal?: AbortSignal,
  ): Promise<{ ok: true; result: BatchResult } | { ok: false; error: ConnectionsClientError }> {
    if (this.dryRun) {
      return {
        ok: true,
        result: { count: events.length, accepted: events.length, duplicated: 0, rejected: 0, status: 202, dryRun: true },
      };
    }

    const body = `{"events":[${events.join(",")}]}`;
    let lastError: ConnectionsClientError = new ConnectionsClientError("network_error", "batch delivery failed", { retryable: true });

    for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
      if (outerSignal?.aborted) {
        return { ok: false, error: new ConnectionsClientError("timeout", "batch aborted before send", { retryable: false }) };
      }

      const signals = [AbortSignal.timeout(this.timeoutMs), ...(outerSignal ? [outerSignal] : [])];
      let res: Response;
      try {
        res = await this.fetchImpl(this.endpoint, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${this.writeKey}`,
            "user-agent": `${LIBRARY_NAME}/${LIBRARY_VERSION}`,
          },
          body,
          redirect: "manual",
          signal: AbortSignal.any(signals),
        });
      } catch (e) {
        const name = (e as Error)?.name;
        const code: ConnectionsClientErrorCode = name === "TimeoutError" || name === "AbortError" ? "timeout" : "network_error";
        lastError = new ConnectionsClientError(code, scrubSecret(`${name ?? "Error"} sending batch`, this.writeKey), { retryable: !outerSignal?.aborted });
        if (attempt < this.maxRetries && !outerSignal?.aborted) {
          await sleep(this.backoffMs(attempt), outerSignal).catch(() => {});
          continue;
        }
        return { ok: false, error: lastError };
      }

      const status = res.status;
      // Refuse redirects so Authorization: Bearer <writeKey> is never forwarded to another origin.
      if (status >= 300 && status < 400) {
        await res.body?.cancel().catch(() => {});
        return { ok: false, error: new ConnectionsClientError("redirect_refused", `HTTP ${status} redirect refused`, { status, retryable: false }) };
      }

      if (status >= 200 && status < 300) {
        let accepted = events.length;
        let duplicated = 0;
        let rejected = 0;
        try {
          const parsed = (await readBoundedResponseJson(res)) as { results?: { status?: string }[]; accepted?: number; rejected?: number };
          if (Array.isArray(parsed.results)) {
            accepted = parsed.results.filter((r) => r.status === "accepted").length;
            duplicated = parsed.results.filter((r) => r.status === "duplicate").length;
            rejected = parsed.results.filter((r) => r.status === "rejected").length;
          } else if (typeof parsed.accepted === "number") {
            accepted = parsed.accepted;
            rejected = typeof parsed.rejected === "number" ? parsed.rejected : 0;
          }
        } catch {
          // Non-JSON 2xx still counts as delivered.
        }
        return { ok: true, result: { count: events.length, accepted, duplicated, rejected, status, dryRun: false } };
      }

      let serverCode = "";
      try {
        const errJson = (await readBoundedResponseJson(res)) as { error?: unknown };
        // Scrub the full string BEFORE truncating so a writeKey straddling the 64-char boundary cannot expose its prefix.
        if (typeof errJson?.error === "string") serverCode = ` (${scrubSecret(errJson.error, this.writeKey).slice(0, 64)})`;
      } catch {
        // Ignore unparseable error bodies — never echo raw bodies that might contain PII or secrets.
      }

      const retryable = status === 408 || status === 425 || status === 429 || status >= 500;
      lastError = new ConnectionsClientError("http_error", `HTTP ${status}${serverCode}`, { status, retryable });
      if (retryable && attempt < this.maxRetries && !outerSignal?.aborted) {
        const retryAfter = parseRetryAfterMs(res.headers.get("retry-after"), this.now().getTime(), this.retryMaxMs);
        await sleep(retryAfter ?? this.backoffMs(attempt), outerSignal).catch(() => {});
        continue;
      }
      return { ok: false, error: lastError };
    }

    return { ok: false, error: lastError };
  }

  private backoffMs(attempt: number): number {
    const exp = Math.min(this.retryBaseMs * 2 ** attempt, this.retryMaxMs);
    return Math.round(exp * (0.5 + this.random() * 0.5));
  }
}
