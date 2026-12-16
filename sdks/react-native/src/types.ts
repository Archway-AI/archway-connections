export type JsonObject = Record<string, unknown>;
export type Platform = "ios" | "android";
export type ConsentScope = "marketing" | "analytics" | "unknown" | "denied";
export type PurposeState = "granted" | "denied" | "unknown";

export interface Consent {
  scope: ConsentScope;
  policy_revision?: string;
  analytics_storage?: PurposeState;
  ad_storage?: PurposeState;
  ad_user_data?: PurposeState;
  ad_personalization?: PurposeState;
  gpc?: boolean;
  region?: string;
}

/** Persistent implementations can use a single SQLite row per key and atomic replacement on save. */
export interface StorageAdapter {
  load(key: string): Promise<string | null>;
  save(key: string, snapshot: string): Promise<void>;
}

export interface CryptoAdapter {
  randomUUID(): string;
  /** SHA-256 of the exact UTF-8 bytes, encoded as lowercase hexadecimal. */
  sha256(input: string): Promise<string>;
}

export interface Subscription {
  remove(): void;
}

export interface AppStateAdapter {
  currentState: string | null;
  addEventListener(event: "change", handler: (state: string) => void): Subscription;
}

export interface NavigationAdapter {
  subscribe(handler: (screenName: string) => void): Subscription;
}

export type PushPermission = "granted" | "denied" | "provisional" | "not_determined";

export interface ConnectionsOptions {
  host: string;
  writeKey: string;
  platform: Platform;
  environment?: "test" | "preview" | "production";
  build?: string;
  storage?: StorageAdapter;
  crypto?: CryptoAdapter;
  /** The transport must honor abort and reject redirects before following them. */
  fetch?: typeof globalThis.fetch;
  appState?: AppStateAdapter;
  navigation?: NavigationAdapter;
  appVersion?: string;
  osVersion?: string;
  locale?: string;
  timezone?: string;
  /** Optional configured workspace guard for the Bell Inbox client. */
  workspaceId?: string;
  /** Fetch a short-lived signed customer token from your application backend. */
  customerToken?: () => Promise<string | null> | string | null;
  /** Trusted origin for incoming short links. Authenticated requests always go to host. */
  linksHost?: string;
  batchSize?: number;
  maxQueueSize?: number;
  maxQueueBytes?: number;
  autoFlush?: boolean;
  flushIntervalMs?: number;
  maxRetries?: number;
  retryBaseMs?: number;
  retryMaxMs?: number;
  timeoutMs?: number;
  onError?: (error: Error) => void;
}

export interface FlushResult {
  accepted: number;
  duplicated: number;
  rejected: number;
  dropped: number;
  quarantined: number;
}

export interface InboxOptions {
  feedId?: string;
  status?: "all" | "unread" | "unseen";
  cursor?: string;
  limit?: number;
}

export interface InboxMessage {
  workspaceId: string;
  messageId: string;
  profileId: string;
  feedId: string;
  sourceModule: string;
  campaignId: string | null;
  journeyRunId: string | null;
  payload: JsonObject;
  actionUrl: string | null;
  priority: number;
  deliveryStatus: string;
  expiresAt: string | null;
  seenAt: string | null;
  readAt: string | null;
  interactedAt: string | null;
  archivedAt: string | null;
  retractedAt: string | null;
  createdAt: string;
}

export interface InboxPage {
  items: InboxMessage[];
  metadata: { total_count: number; unread_count: number; unseen_count: number };
  next_cursor: string | null;
}

export type InboxAction = "seen" | "read" | "interacted" | "archive";
export interface InboxActionResult {
  message: InboxMessage;
  event: { event_name: string; event_id: string } | null;
  changed: boolean;
}

export interface EligibleCampaign {
  campaignId: string;
  name: string;
  status: string;
  priority: number;
  allowAnonymous: boolean;
  triggerRule: { eventName: string } & JsonObject;
  elements: JsonObject[];
  minTriggerIntervalSec: number;
  maxImpressions: number;
  startsAt: string | null;
  endsAt: string | null;
}

/** The Links service may return campaign and other application-specific fields. */
export interface LinkResolution extends JsonObject {
  link_id: string;
  code?: string;
  app_route: string | null;
  target_url: string;
  campaign_id?: string | null;
  utm_params?: Record<string, string>;
  mechanism?: string;
  /** App route, falling back to the web target when absent. */
  route: string;
}

export interface OrderItem {
  item_id: string;
  name?: string;
  quantity?: number;
  price_minor?: number;
  category?: string;
  brand?: string;
  variant?: string;
}

export interface OrderInput {
  orderId: string;
  currency: string;
  valueMinor?: number;
  total?: string | number | bigint;
  items?: OrderItem[];
  coupon?: string;
  shippingMinor?: number;
  taxMinor?: number;
  properties?: JsonObject;
}

export interface TrackOrderOptions {
  eventId?: string;
  idempotencyKey?: string;
}

export type DeferredLinkMechanism =
  | "play_install_referrer"
  | "ios_paste_control"
  | "app_clip"
  | "cdp_identity_stitch";

export interface DeferredLinkOptions {
  token?: string;
  mechanism?: DeferredLinkMechanism;
}

export interface DeepLinkEventOptions {
  trackEvent?: boolean;
  idempotencyKey?: string;
}
