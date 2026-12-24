// Structural browser types. The package compiles without the DOM lib, and tests drive every browser feature with plain objects.

export type ConsentScope = "marketing" | "analytics" | "denied" | "unknown";
export type PurposeState = "granted" | "denied" | "unknown";

export interface ConsentPurposes {
  analytics_storage?: PurposeState;
  ad_storage?: PurposeState;
  ad_user_data?: PurposeState;
  ad_personalization?: PurposeState;
}

/** What a CMP adapter or `setConsent` reports. `source` names the CMP. */
export interface ConsentState extends ConsentPurposes {
  scope: ConsentScope;
  source: string;
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export interface EventTargetLike {
  addEventListener?(type: string, listener: (event?: unknown) => void): void;
  removeEventListener?(type: string, listener: (event?: unknown) => void): void;
}

export interface DocumentLike extends EventTargetLike {
  cookie: string;
  title?: string;
  referrer?: string;
  visibilityState?: string;
}

export interface LocationLike {
  href: string;
  hostname: string;
  protocol: string;
}

export interface HistoryLike {
  pushState(...args: unknown[]): void;
  replaceState(...args: unknown[]): void;
}

export interface NavigatorLike {
  sendBeacon?(url: string, data?: unknown): boolean;
  globalPrivacyControl?: boolean;
}

export interface BrowserLikeWindow extends EventTargetLike {
  location: LocationLike;
  document?: DocumentLike;
  history?: HistoryLike;
  navigator?: NavigatorLike;
  localStorage?: StorageLike;
  /** CMP globals (OneTrust, Cookiebot, dataLayer, Shopify) are read by name. */
  [global: string]: unknown;
}

export type ClickIdKey = "gclid" | "gbraid" | "wbraid" | "fbclid" | "ttclid" | "msclkid" | "li_fat_id" | "rdt_cid" | "twclid";
export type AdCookieKey = "fbp" | "fbc" | "ga";
export type UtmKey = "source" | "medium" | "campaign" | "term" | "content";

/** One visit that carried a campaign signal: click ids, UTM parameters or an external referrer. */
export interface Touch {
  at: string;
  click_ids: Partial<Record<ClickIdKey, string>>;
  utm: Partial<Record<UtmKey, string>>;
  landing_path?: string;
  referrer_origin?: string;
}

export interface Attribution {
  first?: Touch;
  last?: Touch;
  /** `_fbp`, `_fbc` and `_ga`, read on each event and never written. */
  cookies: Partial<Record<AdCookieKey, string>>;
}

/** One `/v1/batch` item, as `@archwayai/connections-spec` parses it. */
export interface WireEvent {
  event_id: string;
  type: "track" | "page" | "identify" | "consent";
  event_name: string;
  occurred_at: string;
  source: "web";
  identity: { instance_id: string; user_id?: string };
  traits?: Record<string, unknown>;
  context: Record<string, unknown>;
  consent?: ConsentPurposes & { scope: ConsentScope; source?: string; gpc?: boolean };
  properties?: Record<string, unknown>;
}

export interface ClientStats {
  queued: number;
  pendingConsent: number;
  sent: number;
  rejected: number;
  failedBatches: number;
  retries: number;
  droppedByConsent: number;
  droppedOverflow: number;
}
