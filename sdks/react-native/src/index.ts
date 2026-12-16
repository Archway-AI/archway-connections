import type {
  ConnectionsOptions, Consent, CryptoAdapter, DeepLinkEventOptions, DeferredLinkOptions,
  EligibleCampaign, FlushResult, InboxAction, InboxActionResult, InboxOptions, InboxPage,
  JsonObject, LinkResolution, OrderInput, PushPermission, StorageAdapter, Subscription,
  TrackOrderOptions,
} from "./types.ts";
import { MAX_SAFE_MINOR_UNITS, currencyExponent, toMajor, toMinor } from "./money.ts";
export type * from "./types.ts";
export { MAX_SAFE_MINOR_UNITS, currencyExponent, toMajor, toMinor };

export const LIBRARY_NAME = "@archwayai/connections-react-native";
export const LIBRARY_VERSION = "0.1.0";

const MAX_BATCH_BYTES = 480 * 1024;
const MAX_RESPONSE_BYTES = 1024 * 1024;
const BATCH_WRAPPER_BYTES = 13;
const EVENT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/;

type ErrorCode =
  | "invalid_config" | "invalid_event" | "invalid_link" | "invalid_response"
  | "missing_token" | "token_unavailable" | "crypto_unavailable" | "storage_error"
  | "queue_full" | "closed" | "network_error" | "http_error" | "redirect_refused";

export class ConnectionsError extends Error {
  readonly code: ErrorCode;
  readonly status?: number;

  constructor(code: ErrorCode, message: string, status?: number) {
    super(message);
    this.name = "ConnectionsError";
    this.code = code;
    this.status = status;
  }
}

export class MemoryStorage implements StorageAdapter {
  private readonly snapshots = new Map<string, string>();

  async load(key: string): Promise<string | null> {
    return this.snapshots.get(key) ?? null;
  }

  async save(key: string, snapshot: string): Promise<void> {
    this.snapshots.set(key, snapshot);
  }
}

interface QueuedEvent {
  json: string;
  bytes: number;
}

interface Snapshot {
  version: 1;
  queue: QueuedEvent[];
  installationId: string;
  instanceId: string;
  installed: boolean;
  appVersion?: string;
  consent: Consent;
  consentEpoch?: number;
}

interface Capture {
  id: string;
  explicitEventId?: string;
  occurredAt: string;
  type: "track" | "identify" | "screen" | "group" | "alias" | "consent";
  name: string;
  properties: JsonObject;
  traits?: JsonObject;
  userId?: string;
  device?: { push_token: string; push_permission?: PushPermission };
}

interface StartupEvent {
  capture: Capture;
  context: { consent: Consent; userId?: string; instanceId: string };
  installation?: Pick<Snapshot, "installed" | "appVersion">;
}

function origin(raw: string): string {
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new ConnectionsError("invalid_config", "host must be an HTTPS origin or a loopback HTTP origin"); }
  const loopback = ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(url.protocol === "http:" && loopback))
    || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new ConnectionsError("invalid_config", "host must be an HTTPS origin or a loopback HTTP origin");
  }
  return url.origin;
}

function integer(value: number | undefined, fallback: number, min: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new ConnectionsError("invalid_config", "numeric option is outside its supported range");
  }
  return value;
}

function utf8Size(value: string): number {
  let bytes = 0;
  for (const character of value) {
    const point = character.codePointAt(0)!;
    bytes += point <= 0x7f ? 1 : point <= 0x7ff ? 2 : point <= 0xffff ? 3 : 4;
  }
  return bytes;
}

function defaultCrypto(): CryptoAdapter {
  return {
    randomUUID() {
      if (!globalThis.crypto?.randomUUID) {
        throw new ConnectionsError("crypto_unavailable", "provide a CryptoAdapter for secure UUID generation");
      }
      return globalThis.crypto.randomUUID();
    },
    async sha256(input) {
      if (!globalThis.crypto?.subtle || typeof TextEncoder === "undefined") {
        throw new ConnectionsError("crypto_unavailable", "provide a CryptoAdapter for UTF-8 SHA-256");
      }
      const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
    },
  };
}

function jsonCopy<T>(value: T): T {
  try { return JSON.parse(JSON.stringify(value)) as T; }
  catch { throw new ConnectionsError("invalid_event", "event payload must be JSON-serializable"); }
}

function object(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const scopeRank = { denied: 0, unknown: 1, analytics: 2, marketing: 3 } as const;

function consentValid(value: unknown): value is Consent {
  if (!object(value) || typeof value.scope !== "string" || !Object.hasOwn(scopeRank, value.scope)) return false;
  return (value.gpc === undefined || typeof value.gpc === "boolean")
    && (value.policy_revision === undefined || typeof value.policy_revision === "string" && value.policy_revision.length <= 128)
    && (value.region === undefined || typeof value.region === "string" && value.region.length <= 16)
    && ["analytics_storage", "ad_storage", "ad_user_data", "ad_personalization"].every((key) =>
      value[key] === undefined || value[key] === "granted" || value[key] === "denied" || value[key] === "unknown");
}

function restricts(before: Consent, after: Consent): boolean {
  return scopeRank[after.scope] < scopeRank[before.scope]
    || after.gpc === true && before.gpc !== true
    || (["analytics_storage", "ad_storage", "ad_user_data", "ad_personalization"] as const).some((key) =>
      after[key] !== before[key] && after[key] !== "granted" && (after[key] !== undefined || before[key] === "granted"));
}

function retryDelay(header: string | null, attempt: number, base: number, max: number): number {
  if (header !== null) {
    if (/^\d+$/.test(header.trim())) return Number(header) * 1000;
    const date = Date.parse(header);
    if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  }
  return Math.random() * Math.min(base * 2 ** attempt, max);
}

function retryable(status: number): boolean {
  return [408, 425, 429].includes(status) || status >= 500 && status <= 599;
}

function summarize(payload: unknown, batch: QueuedEvent[]): FlushResult {
  if (!object(payload) || !Array.isArray(payload.results) || payload.results.length !== batch.length) {
    throw new ConnectionsError("invalid_response", "collector returned incomplete event results");
  }
  const counts: FlushResult = { accepted: 0, duplicated: 0, rejected: 0, dropped: 0, quarantined: 0 };
  if (payload.results.some((result) => object(result) && Object.hasOwn(result, "event_id"))) {
    const unclaimed = new Map<string, number>();
    for (const entry of batch) {
      const { event_id } = JSON.parse(entry.json) as { event_id: string };
      unclaimed.set(event_id, (unclaimed.get(event_id) ?? 0) + 1);
    }
    for (const result of payload.results) {
      const id: unknown = result?.event_id;
      const available = typeof id === "string" ? unclaimed.get(id) : undefined;
      if (typeof id !== "string" || !available) {
        throw new ConnectionsError("invalid_response", "collector receipt ID did not match the batch");
      }
      unclaimed.set(id, available - 1);
    }
  }
  for (const result of payload.results) {
    switch (result?.status) {
      case "accepted": counts.accepted++; break;
      case "duplicate": counts.duplicated++; break;
      case "rejected": counts.rejected++; break;
      case "dropped":
      case "dropped_contract":
      case "dropped_guardrail": counts.dropped++; break;
      case "quarantined_contract": counts.quarantined++; break;
      default: throw new ConnectionsError("invalid_response", "collector returned an unrecognized event result");
    }
  }
  return counts;
}

function waitForRetry(delay: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, delay);
    signal.addEventListener("abort", done, { once: true });
  });
}

export class ConnectionsClient {
  private readonly options: ConnectionsOptions;
  private readonly host: string;
  private readonly linksHost: string;
  private readonly fetcher: typeof globalThis.fetch;
  private readonly crypto: CryptoAdapter;
  private readonly storage: StorageAdapter;
  private readonly batchSize: number;
  private readonly maxQueueSize: number;
  private readonly maxQueueBytes: number;
  private readonly maxRetries: number;
  private readonly retryBase: number;
  private readonly retryMax: number;
  private readonly timeout: number;
  private readonly interval: number;
  private key?: string;
  private snapshot?: Snapshot;
  private processing: Promise<unknown> = Promise.resolve();
  private drain?: Promise<FlushResult>;
  private activeDrain?: AbortController;
  private restrictionPending = false;
  private startupEvents: StartupEvent[] = [];
  private timer?: ReturnType<typeof setTimeout>;
  private subscriptions: Subscription[] = [];
  private started = false;
  private closed = false;
  private active = false;
  private pendingCaptures = 0;
  private userId?: string;

  constructor(options: ConnectionsOptions) {
    this.options = { ...options };
    this.host = origin(options.host);
    this.linksHost = options.linksHost === undefined ? this.host : origin(options.linksHost);
    if (!/^[\x21-\x7e]+$/.test(options.writeKey) || !["ios", "android"].includes(options.platform)) {
      throw new ConnectionsError("invalid_config", "a valid source write key and mobile platform are required");
    }
    if (options.environment !== undefined && !["test", "preview", "production"].includes(options.environment)) {
      throw new ConnectionsError("invalid_config", "invalid environment");
    }
    if (options.build !== undefined && (typeof options.build !== "string" || options.build.length > 128)) {
      throw new ConnectionsError("invalid_config", "invalid build identifier");
    }
    if (!options.fetch && globalThis.navigator?.product === "ReactNative") {
      throw new ConnectionsError("invalid_config", "provide a React Native fetch adapter that refuses redirects");
    }
    this.fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.crypto = options.crypto ?? defaultCrypto();
    this.storage = options.storage ?? new MemoryStorage();
    this.batchSize = integer(options.batchSize, 20, 1, 100);
    this.maxQueueSize = integer(options.maxQueueSize, 1000, 1, 10_000);
    this.maxQueueBytes = integer(options.maxQueueBytes, 8 * 1024 * 1024, 1, 32 * 1024 * 1024);
    this.maxRetries = integer(options.maxRetries, 3, 0, 10);
    this.retryBase = integer(options.retryBaseMs, 250, 0, 300_000);
    this.retryMax = integer(options.retryMaxMs, 30_000, 0, 300_000);
    this.timeout = integer(options.timeoutMs, 10_000, 1, 300_000);
    this.interval = integer(options.flushIntervalMs, 5000, 1, 3_600_000);
  }

  async start(): Promise<void> {
    return this.serial(async () => {
      this.ensureOpen();
      if (this.started) return;
      const state = await this.load();
      const firstActive = this.options.appState ? this.options.appState.currentState : "active";
      const version = this.options.appVersion;
      const context = { consent: state.consent, userId: this.userId, instanceId: state.instanceId };
      this.startupEvents = [];
      if (!state.installed) {
        this.startupEvents.push({
          context, capture: this.capture("track", "application_installed"),
          installation: { installed: true, appVersion: version },
        });
      } else if (version !== undefined && version !== state.appVersion) {
        if (state.appVersion === undefined) await this.save({ ...state, appVersion: version });
        else {
          this.startupEvents.push({
            context, capture: this.capture("track", "application_updated", { previous_version: state.appVersion }),
            installation: { installed: true, appVersion: version },
          });
        }
      }
      if (firstActive === "active") this.startupEvents.push({ context, capture: this.capture("track", "application_opened") });
      await this.enqueueStartup();
      this.active = firstActive === "active";
      this.started = true;
      const app = this.options.appState?.addEventListener("change", (value) => {
        if (value === "active" && !this.active) this.background(this.track("application_opened"));
        this.active = value === "active";
      });
      if (app) this.subscriptions.push(app);
      const nav = this.options.navigation?.subscribe((name) => this.background(this.screen(name)));
      if (nav) this.subscriptions.push(nav);
      this.schedule();
    });
  }

  async track(name: string, properties: JsonObject = {}, idempotencyKey?: string): Promise<string> {
    return this.record(this.capture("track", name, properties, idempotencyKey));
  }

  async identify(userId: string, traits: JsonObject = {}, idempotencyKey?: string): Promise<string> {
    if (!userId.trim() || userId.length > 128) throw new ConnectionsError("invalid_event", "invalid user ID");
    return this.record({ ...this.capture("identify", "identify", {}, idempotencyKey), userId, traits: jsonCopy(traits) });
  }

  async screen(name: string, properties: JsonObject = {}, idempotencyKey?: string): Promise<string> {
    if (!name.trim() || name.length > 256) throw new ConnectionsError("invalid_event", "invalid screen name");
    return this.record(this.capture("screen", "screen_view", { ...properties, name }, idempotencyKey));
  }

  async group(groupId: string, traits: JsonObject = {}, idempotencyKey?: string): Promise<string> {
    if (!groupId.trim() || groupId.length > 128) throw new ConnectionsError("invalid_event", "invalid group ID");
    return this.record({
      ...this.capture("group", "group", { group_id: groupId }, idempotencyKey),
      traits: jsonCopy(traits),
    });
  }

  async alias(previousId: string, idempotencyKey?: string): Promise<string> {
    const trimmed = previousId.trim();
    if (!trimmed || trimmed.length > 128) throw new ConnectionsError("invalid_event", "invalid previous ID");
    return this.record(this.capture("alias", "alias", { previous_id: trimmed }, idempotencyKey));
  }

  async trackOrder(order: OrderInput, opts: TrackOrderOptions = {}): Promise<string> {
    const orderId = typeof order.orderId === "string" ? order.orderId.trim() : "";
    if (!orderId || orderId.length > 128) {
      throw new ConnectionsError("invalid_event", "orderId is required");
    }
    const currency = typeof order.currency === "string" ? order.currency.trim().toUpperCase() : "";
    if (!/^[A-Z]{3}$/.test(currency)) {
      throw new ConnectionsError("invalid_event", "currency must be a 3-letter ISO code");
    }
    let valueMinor: number;
    if (order.valueMinor !== undefined) {
      if (!Number.isSafeInteger(order.valueMinor) || order.valueMinor < 0 || order.valueMinor > MAX_SAFE_MINOR_UNITS) {
        throw new ConnectionsError("invalid_event", "valueMinor must be a non-negative safe integer");
      }
      valueMinor = order.valueMinor;
    } else if (order.total !== undefined) {
      const parsed = toMinor(order.total, currency);
      if (parsed === null || parsed < 0) {
        throw new ConnectionsError("invalid_event", "total must be a valid non-negative decimal");
      }
      valueMinor = parsed;
    } else {
      throw new ConnectionsError("invalid_event", "trackOrder requires valueMinor or total");
    }
    if (order.properties !== undefined && !object(order.properties)) {
      throw new ConnectionsError("invalid_event", "order properties must be a JSON object");
    }
    const properties: JsonObject = {
      ...(order.properties ?? {}),
      order_id: orderId,
      currency,
      value_minor: valueMinor,
    };
    if (order.items !== undefined) {
      if (!Array.isArray(order.items) || order.items.length > 200) {
        throw new ConnectionsError("invalid_event", "items must be an array of at most 200 entries");
      }
      for (const item of order.items) {
        if (!object(item) || typeof item.item_id !== "string" || !item.item_id.trim() || item.item_id.length > 128) {
          throw new ConnectionsError("invalid_event", "each order item requires a valid item_id");
        }
        if (item.quantity !== undefined && (!Number.isSafeInteger(item.quantity) || item.quantity < 1 || item.quantity > 100_000)) {
          throw new ConnectionsError("invalid_event", "order item quantity must be between 1 and 100000");
        }
        if (item.price_minor !== undefined && (!Number.isSafeInteger(item.price_minor) || item.price_minor < 0 || item.price_minor > MAX_SAFE_MINOR_UNITS)) {
          throw new ConnectionsError("invalid_event", "order item price_minor must be a non-negative safe integer");
        }
      }
      properties.items = jsonCopy(order.items);
    }
    if (order.coupon !== undefined) {
      properties.coupon = order.coupon;
    }
    if (order.shippingMinor !== undefined) {
      if (!Number.isSafeInteger(order.shippingMinor) || order.shippingMinor < 0 || order.shippingMinor > MAX_SAFE_MINOR_UNITS) {
        throw new ConnectionsError("invalid_event", "shippingMinor must be a non-negative safe integer");
      }
      properties.shipping_minor = order.shippingMinor;
    }
    if (order.taxMinor !== undefined) {
      if (!Number.isSafeInteger(order.taxMinor) || order.taxMinor < 0 || order.taxMinor > MAX_SAFE_MINOR_UNITS) {
        throw new ConnectionsError("invalid_event", "taxMinor must be a non-negative safe integer");
      }
      properties.tax_minor = order.taxMinor;
    }
    let explicitEventId: string | undefined;
    if (opts.eventId !== undefined) {
      if (typeof opts.eventId !== "string" || !EVENT_ID_RE.test(opts.eventId)) {
        throw new ConnectionsError("invalid_event", "invalid eventId");
      }
      explicitEventId = opts.eventId;
    } else if (opts.idempotencyKey === undefined) {
      const derived = `purchase_${orderId}`;
      if (!EVENT_ID_RE.test(derived)) {
        throw new ConnectionsError("invalid_event", "orderId produces an invalid eventId");
      }
      explicitEventId = derived;
    }
    const captured = this.capture("track", "purchase", properties, opts.idempotencyKey);
    return this.record({ ...captured, explicitEventId });
  }

  async getConsent(): Promise<Consent> {
    return this.serial(async () => ({ ...(await this.load()).consent }));
  }

  async setConsent(consent: Consent, idempotencyKey?: string): Promise<string> {
    const next = jsonCopy(consent);
    if (!consentValid(next)) throw new ConnectionsError("invalid_event", "invalid consent");
    const change = this.capture("consent", "consent_changed", {}, idempotencyKey);
    this.ensureOpen();
    if (this.snapshot && restricts(this.snapshot.consent, next)) this.activeDrain?.abort();
    return this.serial(async () => {
      this.ensureOpen();
      const state = await this.load();
      const restrictive = this.restrictionPending || restricts(state.consent, next);
      if (restrictive) {
        this.restrictionPending = true;
        this.activeDrain?.abort();
      }
      const queue = restrictive ? [] : state.queue;
      const consentEpoch = (state.consentEpoch ?? 0) + Number(restrictive);
      // Discard deferred captures on restriction without reporting the install again on restart.
      const installation = restrictive ? this.startupEvents[0]?.installation : undefined;
      const [id] = await this.append({ ...state, ...installation, consent: next, consentEpoch, queue }, [change]);
      if (restrictive) this.startupEvents = [];
      this.restrictionPending = false;
      this.schedule();
      return id!;
    });
  }

  /** Clear the user binding and rotate its anonymous instance on account sign-out. */
  async resetIdentity(): Promise<void> {
    await this.serial(async () => {
      this.ensureOpen();
      const state = await this.load();
      await this.save({ ...state, instanceId: this.crypto.randomUUID() });
      this.userId = undefined;
    });
  }

  async registerPushToken(token: string, permission?: PushPermission, idempotencyKey?: string): Promise<string> {
    return this.push("device_token_registered", token, permission, idempotencyKey);
  }

  async unregisterPushToken(token: string, idempotencyKey?: string): Promise<string> {
    return this.push("device_token_unregistered", token, undefined, idempotencyKey);
  }

  flush(): Promise<FlushResult> {
    if (this.closed) return Promise.reject(new ConnectionsError("closed", "Connections client is disposed"));
    if (!this.drain) {
      clearTimeout(this.timer);
      this.timer = undefined;
      const controller = new AbortController();
      const task = this.drainQueue(controller);
      this.drain = task.finally(() => {
        this.activeDrain = undefined;
        this.drain = undefined;
        if (controller.signal.aborted) this.schedule();
      });
    }
    return this.drain;
  }

  async dispose(): Promise<void> {
    await this.serial(async () => {
      this.closed = true;
      this.activeDrain?.abort();
      clearTimeout(this.timer);
      this.timer = undefined;
      for (const subscription of this.subscriptions.splice(0)) subscription.remove();
    });
  }

  async fetchEligibleInApp(): Promise<{ campaigns: EligibleCampaign[] }> {
    const headers = await this.shopperHeaders(false);
    if (headers.authorization === undefined) {
      headers["x-archway-cid"] = await this.serial(async () => (await this.load()).installationId);
    }
    return this.getJson("/v1/in-app/eligible", headers);
  }

  async fetchInbox(options: InboxOptions = {}): Promise<InboxPage> {
    return this.getJson(`/v1/inbox${this.query(options)}`, await this.shopperHeaders(true));
  }

  async inboxAction(id: string, action: InboxAction): Promise<InboxActionResult> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
      || !["seen", "read", "interacted", "archive"].includes(action)) {
      throw new ConnectionsError("invalid_event", "invalid inbox message or action");
    }
    return this.getJson(`/v1/inbox/${id}/${action}`, await this.shopperHeaders(true), "POST");
  }

  async markAllRead(feedId?: string): Promise<{ updated: number; has_more?: boolean }> {
    return this.getJson(`/v1/inbox/mark-all-read${this.query({ feedId })}`, await this.shopperHeaders(true), "POST");
  }

  async resolveUniversalLink(input: string): Promise<LinkResolution> {
    let code: string;
    try {
      const url = new URL(input);
      const match = /^\/(?:l\/)?([^/]+)$/.exec(url.pathname);
      if (url.origin !== this.linksHost || url.username || url.password || !match) throw new Error();
      code = decodeURIComponent(match[1]!);
      if (!/^[A-Za-z0-9_-]{4,64}$/.test(code)) throw new Error();
    } catch { throw new ConnectionsError("invalid_link", "invalid or untrusted Archway Link"); }
    return this.linkRequest(`/v1/links/resolve?code=${encodeURIComponent(code)}`);
  }

  async resolveDeferredLink(
    token: string,
    mechanism: "play_install_referrer" | "ios_paste_control" | "app_clip" =
      this.options.platform === "android" ? "play_install_referrer" : "ios_paste_control",
  ): Promise<LinkResolution> {
    this.ensureOpen();
    if (token.trim().length < 8 || token.length > 256 ||
        !["play_install_referrer", "ios_paste_control", "app_clip"].includes(mechanism)) {
      throw new ConnectionsError("invalid_link", "invalid deferred link");
    }
    const scope = await this.serial(async () => {
      this.ensureConsentPersisted();
      return (await this.load()).consent.scope;
    });
    return this.linkRequest("/v1/links/deferred/resolve", JSON.stringify({
      mechanism, deferred_token: token, consent_scope: scope,
    }));
  }

  async resolveDeferredLinkWithIdentity(opts: DeferredLinkOptions = {}): Promise<LinkResolution> {
    this.ensureOpen();
    const mechanism = opts.mechanism ?? (this.options.platform === "android" ? "play_install_referrer" : "ios_paste_control");
    if (!["play_install_referrer", "ios_paste_control", "app_clip", "cdp_identity_stitch"].includes(mechanism)) {
      throw new ConnectionsError("invalid_link", "invalid deferred link mechanism");
    }
    const { scope, instanceId, userId } = await this.serial(async () => {
      this.ensureConsentPersisted();
      const state = await this.load();
      return { scope: state.consent.scope, instanceId: state.instanceId, userId: this.userId };
    });
    const payload: JsonObject = {
      mechanism,
      consent_scope: scope,
      instance_id: instanceId,
      ...(userId ? { user_id: userId } : {}),
    };
    if (mechanism === "cdp_identity_stitch") {
      let customerToken: string | null | undefined;
      try { customerToken = await this.options.customerToken?.(); }
      catch { throw new ConnectionsError("token_unavailable", "could not obtain a signed customer token"); }
      if (!customerToken) throw new ConnectionsError("missing_token", "cdp_identity_stitch requires a signed customer token");
      if (!/^[\x21-\x7e]+$/.test(customerToken) || customerToken.length < 16 || customerToken.length > 2048) {
        throw new ConnectionsError("token_unavailable", "invalid signed customer token");
      }
      await this.serial(async () => {
        this.ensureOpen();
        this.ensureConsentPersisted();
        payload.consent_scope = (await this.load()).consent.scope;
      });
      payload.customer_token = customerToken;
    } else {
      const token = opts.token ?? "";
      if (token.trim().length < 8 || token.length > 256) {
        throw new ConnectionsError("invalid_link", "invalid deferred link");
      }
      payload.deferred_token = token;
    }
    return this.linkRequest("/v1/links/deferred/resolve", JSON.stringify(payload));
  }

  async openUniversalLink(input: string, opts: DeepLinkEventOptions = {}): Promise<LinkResolution> {
    const resolution = await this.resolveUniversalLink(input);
    if (opts.trackEvent !== false) {
      await this.trackDeepLinkOpened(resolution, { deferred: false, idempotencyKey: opts.idempotencyKey });
    }
    return resolution;
  }

  async trackDeepLinkOpened(
    resolution: LinkResolution,
    opts: { deferred?: boolean; mechanism?: string; idempotencyKey?: string } = {},
  ): Promise<string> {
    const props: JsonObject = {
      link_id: resolution.link_id,
      target_url: resolution.target_url,
      route: resolution.route,
      deferred: Boolean(opts.deferred),
    };
    if (resolution.app_route !== null) props.app_route = resolution.app_route;
    if (resolution.code) props.link_code = resolution.code;
    if (resolution.campaign_id) props.campaign_id = resolution.campaign_id;
    if (opts.mechanism ?? resolution.mechanism) props.mechanism = opts.mechanism ?? resolution.mechanism;
    if (resolution.utm_params && object(resolution.utm_params)) {
      props.utm_params = jsonCopy(resolution.utm_params);
    }
    return this.track("deep_link_opened", props, opts.idempotencyKey);
  }

  private serial<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.processing.then(operation);
    this.processing = result.catch(() => {});
    return result;
  }

  private ensureOpen(): void {
    if (this.closed) throw new ConnectionsError("closed", "Connections client is disposed");
  }

  private async load(): Promise<Snapshot> {
    if (this.snapshot) return this.snapshot;
    const namespace = await this.hash(this.options.writeKey);
    this.key = `archway-connections/v1/${this.host}/${this.options.platform}/${namespace}`;
    let saved: Snapshot | undefined;
    try {
      const raw = await this.storage.load(this.key);
      if (raw !== null) {
        const data: unknown = JSON.parse(raw);
        if (!object(data) || data.version !== 1 || typeof data.installationId !== "string"
          || data.instanceId !== undefined && typeof data.instanceId !== "string"
          || typeof data.installed !== "boolean" || !consentValid(data.consent)
          || data.consentEpoch !== undefined && (typeof data.consentEpoch !== "number"
            || !Number.isSafeInteger(data.consentEpoch) || data.consentEpoch < 0)
          || !Array.isArray(data.queue) || !data.queue.every((entry) => object(entry)
            && typeof entry.json === "string" && entry.bytes === utf8Size(entry.json)
            && entry.bytes <= MAX_BATCH_BYTES - BATCH_WRAPPER_BYTES)) {
          throw new Error();
        }
        saved = data as unknown as Snapshot;
      }
    } catch { throw new ConnectionsError("storage_error", "could not load SDK state"); }
    const state: Snapshot = saved ? {
      ...saved,
      // Older snapshots used the durable installation marker as the anonymous instance ID.
      instanceId: saved.instanceId ?? saved.installationId,
    } : {
      version: 1, queue: [], installationId: this.crypto.randomUUID(), instanceId: this.crypto.randomUUID(),
      installed: false, consent: { scope: "unknown" },
    };
    if (saved && saved.instanceId !== undefined) this.snapshot = state;
    else await this.save(state);
    return state;
  }

  private async save(next: Snapshot): Promise<void> {
    try { await this.storage.save(this.key!, JSON.stringify(next)); }
    catch { throw new ConnectionsError("storage_error", "could not save SDK state"); }
    this.snapshot = next;
  }

  private async hash(key: string): Promise<string> {
    let result: string;
    try { result = await this.crypto.sha256(key); }
    catch { throw new ConnectionsError("crypto_unavailable", "could not compute the event or storage identifier"); }
    if (!/^[a-f0-9]{64}$/.test(result)) {
      throw new ConnectionsError("crypto_unavailable", "SHA-256 adapter must return lowercase hexadecimal");
    }
    return result;
  }

  private capture(type: Capture["type"], name: string, properties: JsonObject = {}, key?: string): Capture {
    if (!/^[a-z][a-z0-9_]{0,127}$/.test(name) || !object(properties) || key === "") {
      throw new ConnectionsError("invalid_event", "invalid event name, properties, or idempotency key");
    }
    return { type, name, properties: jsonCopy(properties), id: key ?? this.crypto.randomUUID(), occurredAt: new Date().toISOString() };
  }

  private async record(event: Capture): Promise<string> {
    this.ensureOpen();
    if (this.pendingCaptures >= this.maxQueueSize) throw new ConnectionsError("queue_full", "offline queue is full");
    this.pendingCaptures++;
    try {
      return await this.serial(async () => {
        this.ensureOpen();
        this.ensureConsentPersisted();
        const [id] = await this.append(await this.load(), [event]);
        if (event.userId !== undefined) this.userId = event.userId;
        this.schedule();
        return id!;
      });
    } finally {
      this.pendingCaptures--;
    }
  }

  private ensureConsentPersisted(): void {
    if (this.restrictionPending) throw new ConnectionsError("storage_error", "restrictive consent change is pending persistence");
  }

  private async enqueueStartup(): Promise<void> {
    if (this.restrictionPending) return;
    while (this.startupEvents.length > 0) {
      const first = this.startupEvents[0]!;
      const state = await this.load();
      try {
        await this.append({ ...state, ...first.installation }, [first.capture], first.context);
      } catch (error) {
        if (error instanceof ConnectionsError && error.code === "queue_full") return;
        throw error;
      }
      this.startupEvents.shift();
    }
  }

  private async drainQueue(controller: AbortController): Promise<FlushResult> {
    const total: FlushResult = { accepted: 0, duplicated: 0, rejected: 0, dropped: 0, quarantined: 0 };
    while (!controller.signal.aborted) {
      const selection = await this.serial(async () => {
        if (this.closed || controller.signal.aborted) return;
        this.ensureConsentPersisted();
        this.activeDrain = controller;
        await this.enqueueStartup();
        const state = await this.load();
        if (state.queue.length > 0) {
          return { batch: this.batch(state.queue), consentEpoch: state.consentEpoch ?? 0 };
        }
      });
      if (!selection) break;
      const report = await this.deliver(selection.batch, controller.signal);
      if (!report) break;
      await this.serial(async () => {
        if (controller.signal.aborted) return;
        const state = await this.load();
        if ((state.consentEpoch ?? 0) !== selection.consentEpoch) return;
        await this.save({ ...state, queue: state.queue.slice(selection.batch.length) });
        for (const key of ["accepted", "duplicated", "rejected", "dropped", "quarantined"] as const) total[key] += report[key];
      });
    }
    return total;
  }

  private async append(
    state: Snapshot, events: Capture[],
    context: StartupEvent["context"] = { consent: state.consent, userId: this.userId, instanceId: state.instanceId },
  ): Promise<string[]> {
    if (state.queue.length + events.length > this.maxQueueSize) throw new ConnectionsError("queue_full", "offline queue is full");
    let bytes = state.queue.reduce((total, entry) => total + entry.bytes, 0);
    const queue = [...state.queue];
    const ids: string[] = [];
    for (const event of events) {
      const id = event.explicitEventId ?? await this.hash(event.id);
      const json = JSON.stringify({
        protocol_version: "archway.event.v1",
        event_id: id,
        type: event.type,
        event_name: event.name,
        occurred_at: event.occurredAt,
        source: this.options.platform,
        environment: this.options.environment ?? "production",
        ...(this.options.build !== undefined ? { build: this.options.build } : {}),
        identity: { instance_id: context.instanceId, user_id: event.userId ?? context.userId },
        traits: event.traits,
        context: {
          locale: this.options.locale, timezone: this.options.timezone,
          library: { name: LIBRARY_NAME, version: LIBRARY_VERSION },
          device: {
            id: state.installationId, platform: this.options.platform, app_version: this.options.appVersion,
            os_version: this.options.osVersion, ...event.device,
          },
        },
        consent: context.consent,
        properties: event.properties,
      });
      const size = utf8Size(json);
      if (size + BATCH_WRAPPER_BYTES > MAX_BATCH_BYTES) throw new ConnectionsError("invalid_event", "event exceeds the batch size limit");
      bytes += size;
      if (bytes > this.maxQueueBytes) throw new ConnectionsError("queue_full", "offline queue is full");
      queue.push({ json, bytes: size });
      ids.push(id);
    }
    await this.save({ ...state, queue });
    return ids;
  }

  private async push(name: string, token: string, permission?: PushPermission, key?: string): Promise<string> {
    if (!token.trim() || token.length > 512 || permission && !["granted", "denied", "provisional", "not_determined"].includes(permission)) {
      throw new ConnectionsError("invalid_event", "invalid push token or permission");
    }
    return this.record({
      ...this.capture("track", name, {}, key),
      device: { push_token: token, push_permission: permission },
    });
  }

  private schedule(): void {
    if (this.closed || this.restrictionPending || this.options.autoFlush === false || this.timer !== undefined || !this.snapshot?.queue.length) return;
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.background(this.flush());
    }, this.snapshot.queue.length >= Math.min(this.batchSize, this.maxQueueSize) ? 0 : this.interval);
  }

  private background(operation: Promise<unknown>): void {
    void operation.catch((error: unknown) => {
      const safe = error instanceof ConnectionsError ? error : new ConnectionsError("network_error", "background operation failed");
      try { this.options.onError?.(safe); } catch { /* Background error reporting must not interrupt capture. */ }
    });
  }

  private batch(queue: QueuedEvent[]): QueuedEvent[] {
    let bytes = BATCH_WRAPPER_BYTES;
    const batch: QueuedEvent[] = [];
    for (const item of queue) {
      const nextBytes = item.bytes + (batch.length > 0 ? 1 : 0);
      if (batch.length >= this.batchSize || bytes + nextBytes > MAX_BATCH_BYTES) break;
      batch.push(item);
      bytes += nextBytes;
    }
    return batch;
  }

  private async deliver(batch: QueuedEvent[], signal: AbortSignal): Promise<FlushResult | undefined> {
    const body = `{"events":[${batch.map((entry) => entry.json).join(",")}]}`;
    const headers = { authorization: `Bearer ${this.options.writeKey}`, "content-type": "application/json" };
    for (let attempt = 0; !signal.aborted; attempt++) {
      let res: Awaited<ReturnType<ConnectionsClient["request"]>> | undefined;
      try {
        res = await this.request(this.host + "/v1/batch", { method: "POST", body, headers }, true, signal);
      } catch (error) {
        if (signal.aborted) return;
        if (attempt >= this.maxRetries || !(error instanceof ConnectionsError) || error.code !== "network_error") throw error;
      }
      if (signal.aborted) return;
      if (res && (res.ok || res.status === 400 && object(res.data) && Array.isArray(res.data.results))) {
        const report = summarize(res.data, batch);
        if (res.status === 400 && (report.accepted > 0 || report.duplicated > 0 || report.rejected === 0)) {
          throw new ConnectionsError("invalid_response", "collector receipt contradicts HTTP 400", 400);
        }
        return report;
      }
      const delay = retryDelay(res?.retryAfter ?? null, attempt, this.retryBase, this.retryMax);
      if (res && (!retryable(res.status) || attempt >= this.maxRetries || delay > this.retryMax)) {
        throw new ConnectionsError("http_error", `collector returned HTTP ${res.status}`, res.status);
      }
      await waitForRetry(delay, signal);
    }
  }

  private async request(url: string, options: RequestInit, collection = false, signal?: AbortSignal) {
    const controller = new AbortController();
    const cancel = () => controller.abort();
    if (signal?.aborted) cancel();
    signal?.addEventListener("abort", cancel, { once: true });
    const timeout = setTimeout(cancel, this.timeout);
    try {
      const response = await this.fetcher(url, { ...options, redirect: "manual", signal: controller.signal });
      if (response.redirected || response.type === "opaqueredirect" || response.status >= 300 && response.status < 400) {
        await response.body?.cancel?.().catch(() => {});
        throw new ConnectionsError("redirect_refused", "HTTP redirect refused", response.status);
      }
      if (!response.ok && !(collection && response.status === 400)) {
        await response.body?.cancel?.().catch(() => {});
        return { ok: false, status: response.status, retryAfter: response.headers.get("retry-after"), data: null as unknown };
      }
      let data: unknown;
      try { data = await this.responseJson(response); }
      catch {
        if (response.status !== 400) {
          if (controller.signal.aborted) throw new ConnectionsError("network_error", "HTTP request timed out");
          throw new ConnectionsError("invalid_response", "service returned invalid JSON");
        }
      }
      return { ok: response.ok, status: response.status, retryAfter: response.headers.get("retry-after"), data };
    } catch (error) {
      if (error instanceof ConnectionsError) throw error;
      throw new ConnectionsError("network_error", "HTTP request failed");
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", cancel);
    }
  }

  private async responseJson(response: Response): Promise<unknown> {
    if (Number(response.headers.get("content-length")) > MAX_RESPONSE_BYTES) {
      await response.body?.cancel?.().catch(() => {});
      throw new Error();
    }
    if (response.body?.getReader && typeof TextDecoder !== "undefined") {
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parts = [];
      let bytes = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > MAX_RESPONSE_BYTES) {
            await reader.cancel().catch(() => {});
            throw new Error();
          }
          parts.push(decoder.decode(value, { stream: true }));
        }
        parts.push(decoder.decode());
        return JSON.parse(parts.join(""));
      } finally { reader.releaseLock(); }
    }
    const text = await response.text();
    if (utf8Size(text) > MAX_RESPONSE_BYTES) throw new Error();
    return JSON.parse(text);
  }

  private async shopperHeaders(required: boolean): Promise<Record<string, string>> {
    this.ensureOpen();
    let token: string | null | undefined;
    try { token = await this.options.customerToken?.(); }
    catch { throw new ConnectionsError("token_unavailable", "could not obtain a signed customer token"); }
    if (required && !token) throw new ConnectionsError("missing_token", "a signed customer token is required");
    if (token && !/^[\x21-\x7e]+$/.test(token)) throw new ConnectionsError("token_unavailable", "invalid signed customer token");
    return {
      ...(this.options.workspaceId ? { "x-archway-workspace": this.options.workspaceId } : {}),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    };
  }

  private query(options: InboxOptions): string {
    const q = new URLSearchParams();
    for (const [key, value] of Object.entries(options)) {
      if (value !== undefined) q.set(key, String(value));
    }
    return q.size ? `?${q.toString()}` : "";
  }

  private async getJson<T>(path: string, headers: Record<string, string>, method = "GET"): Promise<T> {
    const res = await this.request(this.host + path, { method, headers });
    if (!res.ok) throw new ConnectionsError("http_error", `Bell Inbox returned HTTP ${res.status}`, res.status);
    if (!object(res.data)) throw new ConnectionsError("invalid_response", "Bell Inbox returned an invalid result");
    return res.data as T;
  }

  private async linkRequest(path: string, body?: string): Promise<LinkResolution> {
    this.ensureOpen();
    // Only the collector is authorized to receive the source key. linksHost validates incoming URLs.
    const headers = { authorization: `Bearer ${this.options.writeKey}` };
    const res = await this.request(this.host + path, body === undefined ? { headers } : {
      method: "POST", headers: { ...headers, "content-type": "application/json" }, body,
    });
    if (!res.ok) throw new ConnectionsError("http_error", `Links service returned HTTP ${res.status}`, res.status);
    const data = res.data;
    if (!object(data) || typeof data.link_id !== "string" || typeof data.target_url !== "string" ||
        !(data.app_route === null || typeof data.app_route === "string")) {
      throw new ConnectionsError("invalid_response", "Links service returned an invalid route");
    }
    return { ...data, link_id: data.link_id, app_route: data.app_route, target_url: data.target_url,
      route: data.app_route ?? data.target_url };
  }
}
