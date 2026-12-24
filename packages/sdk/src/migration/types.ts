// Shared model for the offline migration importers. Everything here is pure and deterministic:
// the same export always produces the same config, secret checklist and gap report.
import {
  EventName, PIXEL_EVENT_ALIASES, SEGMENT_EVENT_ALIASES, SHOPIFY_EVENT_ALIASES, toSnakeEventName,
} from "@archwayai/connections-spec";
import {
  CONNECTIONS_CONFIG_V1_SCHEMA_ID, CONNECTIONS_CONFIG_V1_SCHEMA_VERSION, containsUriCredential,
  scanRawSecretsInText, validateConnectionsConfigV1,
} from "../config-v1.ts";
import type {
  ConnectionsConfigV1Document, ConnectionsDestinationV1, ConnectionsSourceV1, ConnectionsTrackingPlanV1,
} from "../config-v1.ts";
import { DEFAULT_SOURCE_RATE_LIMIT_PER_MINUTE } from "../config-as-code.ts";
import type { MoneyMapping } from "../money.ts";
import { isBlockedHostname } from "../ssrf.ts";

export type MigrationIncumbent = "segment" | "rudderstack" | "elevar";

export type ArchwayDestinationType =
  | "meta" | "ga4" | "google_ads" | "klaviyo" | "hubspot" | "posthog" | "webhook" | "segment";

/**
 * The Archway adapters an importer may emit, with the credential keys each adapter reads and whether it
 * accepts `config.money`. Mirrors `packages/destinations`; `types.test.ts` pins the copy.
 */
export const MIGRATION_ADAPTERS: Readonly<Record<ArchwayDestinationType, { readonly credentialKeys: readonly string[]; readonly money: boolean }>> = {
  meta: { credentialKeys: ["access_token"], money: true },
  ga4: { credentialKeys: ["api_secret"], money: true },
  google_ads: { credentialKeys: ["client_id", "client_secret", "refresh_token"], money: true },
  klaviyo: { credentialKeys: ["private_api_key"], money: true },
  hubspot: { credentialKeys: ["access_token"], money: false },
  posthog: { credentialKeys: ["project_api_key"], money: false },
  webhook: { credentialKeys: ["signing_secret"], money: false },
  segment: { credentialKeys: ["write_key"], money: false },
};

/** Segment cloud integrations the temporary `segment` relay can forward to. Mirrors `SEGMENT_TARGETS`. */
export const SEGMENT_RELAY_TARGETS: Readonly<Record<string, string>> = {
  Amplitude: "amplitude",
  "Actions Amplitude": "amplitude",
  "Facebook Conversions API (Actions)": "meta",
  "Google Analytics 4": "ga4",
  HubSpot: "hubspot",
  Klaviyo: "klaviyo",
  "Klaviyo (Actions)": "klaviyo",
  PostHog: "posthog",
  "Slack (Actions)": "slack",
  Webhooks: "webhook",
  "Webhooks (Actions)": "webhook",
};

/** One env var the operator must provision before enabling a destination. Names only, never a value. */
export type RequiredSecret = {
  readonly destination: string;
  readonly type: ArchwayDestinationType;
  readonly key: string;
  readonly secret_ref: string;
  readonly env_var: string;
};

export type MigrationGapRecommendation = "segment_relay" | "keep_incumbent" | "manual_review";

export type MigrationGap = {
  readonly kind: "source" | "destination" | "tracking_plan" | "transformation";
  readonly incumbent_name: string;
  readonly incumbent_type: string;
  readonly reason: string;
  readonly recommendation: MigrationGapRecommendation;
  readonly segment_target?: string;
  readonly money?: MoneyMapping;
  readonly detail: string;
};

/**
 * How one incumbent destination moves to Archway.
 * - `segment_handoff`: relay through Segment first, then switch with the `segment-handoff` API.
 * - `direct_enable`: enable the disabled direct destination after parity, then turn the incumbent off.
 * - `relay_only`: no direct adapter yet; keep forwarding through the Segment relay.
 * - `keep_incumbent`: Archway cannot carry it; leave it on the incumbent.
 */
export type CutoverMode = "segment_handoff" | "direct_enable" | "relay_only" | "keep_incumbent";

export type CutoverTarget = {
  readonly incumbent_destination: string;
  readonly mode: CutoverMode;
  readonly archway_destination: string | null;
  readonly archway_type: ArchwayDestinationType | null;
  readonly relay_destination: string | null;
  readonly segment_target: string | null;
};

export type MoneyRule = {
  readonly destination: string;
  readonly money: MoneyMapping;
  readonly basis: "incumbent_setting" | "default";
};

export type EventNameMapping = { readonly incumbent: string; readonly archway: string };

export type ChecklistItem = { readonly id: string; readonly title: string; readonly detail: string };

export type TransformationFinding = { readonly pattern: string; readonly archway_equivalent: string };

export type TransformationChecklist = {
  readonly transformation: string;
  readonly language: "javascript" | "python" | "unknown";
  readonly destinations: readonly string[];
  readonly findings: readonly TransformationFinding[];
  readonly portable: boolean;
};

export type MigrationIssue = { readonly path: string; readonly code: string; readonly message: string };

export type MigrationImportSuccess = {
  readonly ok: true;
  readonly incumbent: MigrationIncumbent;
  readonly config: ConnectionsConfigV1Document;
  readonly content_sha256: string;
  readonly revision: string;
  readonly required_secrets: readonly RequiredSecret[];
  /** Paths in the export where a secret was found and dropped. Values are never kept. */
  readonly stripped_secrets: readonly string[];
  readonly money_rules: readonly MoneyRule[];
  readonly event_map: readonly EventNameMapping[];
  readonly gaps: readonly MigrationGap[];
  readonly cutover_targets: readonly CutoverTarget[];
  readonly transformations: readonly TransformationChecklist[];
  readonly checklist: readonly ChecklistItem[];
  readonly warnings: readonly string[];
};

export type MigrationImportFailure = {
  readonly ok: false;
  readonly incumbent: MigrationIncumbent;
  readonly issues: readonly MigrationIssue[];
};

export type MigrationImportResult = MigrationImportSuccess | MigrationImportFailure;

/** Common input options. `workspace_id` makes the env var names exact; without it they keep a `<WORKSPACE_ID>` slot. */
export type MigrationImportOptions = { readonly workspace_id?: string };

export const compareCodePoints = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** First non-empty string among `keys` on `record`. */
export function pick(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = str(record[key]);
    if (value) return value;
  }
  return undefined;
}

function ownAlias(table: Record<string, string>, key: string): string | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/**
 * The canonical Archway name for an incumbent event name, matching the ingest boundary in
 * `@archwayai/connections-spec`. `server` picks `purchase` over `purchase_observed` for "Order Completed".
 * Returns null when no valid event name can be derived.
 */
export function canonicalEventName(raw: string, options: { readonly server?: boolean } = {}): string | null {
  const name = raw.trim();
  if (!name) return null;
  const alias = ownAlias(SHOPIFY_EVENT_ALIASES, name) ?? ownAlias(PIXEL_EVENT_ALIASES, name);
  if (alias) return alias;
  const segment = ownAlias(SEGMENT_EVENT_ALIASES, name.toLowerCase());
  if (segment) return segment === "purchase_observed" && options.server ? "purchase" : segment;
  const candidate = /^[a-z][a-z0-9_]*$/.test(name) ? name : toSnakeEventName(name);
  return EventName.safeParse(candidate).success ? candidate : null;
}

const SECRET_KEY_RE = /secret|token|passw(?:or)?d|credential|authorization|cookie|hmac|(?:^|_)(?:api|private|access|write|signing|auth|license|master|server|team)_?(?:api_?)?keys?$/;

/** True for a key whose value is a credential in any incumbent export. Public site keys (Klaviyo's) are not. */
export function isSecretKey(key: string): boolean {
  const snake = toSnakeEventName(key);
  return !snake.startsWith("public_") && SECRET_KEY_RE.test(snake);
}

/** True for a string that must never be copied into a config. */
export function looksSecret(value: string): boolean {
  return scanRawSecretsInText(value) !== null || containsUriCredential(value, "portable");
}

/** Paths of every secret-bearing key or value under `root`. The values themselves are never returned. */
export function collectSecretPaths(root: unknown, rootPath: string): string[] {
  const out: string[] = [];
  const stack: { value: unknown; path: string; depth: number }[] = [{ value: root, path: rootPath, depth: 0 }];
  while (stack.length > 0) {
    const { value, path, depth } = stack.pop()!;
    if (depth > 64) continue;
    if (typeof value === "string") {
      if (looksSecret(value)) out.push(path);
    } else if (Array.isArray(value)) {
      value.forEach((v, i) => stack.push({ value: v, path: `${path}[${i}]`, depth: depth + 1 }));
    } else if (isRecord(value)) {
      for (const [k, v] of Object.entries(value)) {
        const childPath = `${path}.${k}`;
        const filled = v !== null && v !== undefined && v !== "" && !(Array.isArray(v) && v.length === 0);
        if (isSecretKey(k) && filled) out.push(childPath);
        else stack.push({ value: v, path: childPath, depth: depth + 1 });
      }
    }
  }
  return [...new Set(out)].sort(compareCodePoints);
}

// Same encoding as EnvCredentialSource: UUIDs keep their shape, other IDs are hex-encoded so they cannot alias.
function workspaceToken(id: string): string {
  return /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)
    ? id.replaceAll("-", "_").toUpperCase()
    : "ID" + Buffer.from(id, "utf16le").toString("hex").toUpperCase();
}

const envPart = (part: string): string => part.toUpperCase().replace(/[^A-Z0-9_]/g, "_");

/** `CONNECTIONS_WS_<WORKSPACE_ID>_<REF>_<TYPE>_<KEY>`, exactly as the worker's EnvCredentialSource reads it. */
export function credentialEnvVar(workspaceId: string | undefined, ref: string, type: string, key: string): string {
  const ws = workspaceId ? workspaceToken(workspaceId) : "<WORKSPACE_ID>";
  return `CONNECTIONS_WS_${ws}_${envPart(ref)}_${envPart(type)}_${envPart(key)}`;
}

/** Collects resources while an importer walks an export, then validates and seals them in `finish`. */
export class MigrationDraft {
  readonly incumbent: MigrationIncumbent;
  readonly #workspaceId: string | undefined;
  readonly sources: ConnectionsSourceV1[] = [];
  readonly destinations: ConnectionsDestinationV1[] = [];
  readonly trackingPlans: ConnectionsTrackingPlanV1[] = [];
  readonly secrets: RequiredSecret[] = [];
  readonly moneyRules: MoneyRule[] = [];
  readonly eventMap = new Map<string, string>();
  readonly gaps: MigrationGap[] = [];
  readonly cutover: CutoverTarget[] = [];
  readonly transformations: TransformationChecklist[] = [];
  readonly checklist: ChecklistItem[] = [];
  readonly warnings: string[] = [];
  readonly strippedSecrets: string[] = [];
  readonly #names = new Set<string>();
  readonly #refs = new Set<string>();

  constructor(incumbent: MigrationIncumbent, options: MigrationImportOptions) {
    this.incumbent = incumbent;
    this.#workspaceId = options.workspace_id;
  }

  /** A destination or source name that is unique in this config and within the 128-character limit. */
  uniqueName(raw: string): string {
    const base = raw.trim().replace(/\s+/g, " ").slice(0, 120) || this.incumbent;
    let name = base;
    for (let n = 2; this.#names.has(name.toLowerCase()); n++) name = `${base} ${n}`;
    this.#names.add(name.toLowerCase());
    return name;
  }

  /** Adds a disabled, test-mode destination with a `$secretRef` and its required env vars. */
  addDestination(input: {
    readonly name: string;
    readonly type: ArchwayDestinationType;
    readonly config: Record<string, unknown>;
    readonly sourceNames?: readonly string[];
    readonly include?: readonly string[];
    readonly money?: MoneyRule["money"];
    readonly moneyBasis?: MoneyRule["basis"];
  }): string {
    const name = this.uniqueName(input.name);
    const ref = this.#uniqueRef(`${this.incumbent}_${toSnakeEventName(name) || input.type}`);
    const adapter = MIGRATION_ADAPTERS[input.type];
    const config = adapter.money && input.money ? { ...input.config, money: input.money } : input.config;
    this.destinations.push({
      type: input.type,
      name,
      enabled: false,
      config,
      eventFilter: {
        ...(input.sourceNames && input.sourceNames.length > 0 ? { sourceNames: [...input.sourceNames] } : {}),
        ...(input.include && input.include.length > 0 ? { include: [...input.include] } : {}),
      },
      consentCategory: null,
      testMode: true,
      credentialRef: { $secretRef: `env:${ref}` },
      retryWindowHours: 24,
      maxConcurrency: null,
      requestsPerSecond: null,
    });
    for (const key of adapter.credentialKeys) {
      this.secrets.push({
        destination: name, type: input.type, key, secret_ref: `env:${ref}`,
        env_var: credentialEnvVar(this.#workspaceId, ref, input.type, key),
      });
    }
    if (adapter.money && input.money) {
      this.moneyRules.push({ destination: name, money: input.money, basis: input.moneyBasis ?? "default" });
    }
    return name;
  }

  addSource(kind: ConnectionsSourceV1["kind"], rawName: string): string {
    const name = this.uniqueName(rawName.replace(/^(?:__archway_|retl:)+/, ""));
    this.sources.push({
      kind, name, defaultConsentScope: "unknown", environment: "production",
      rateLimitPerMinute: DEFAULT_SOURCE_RATE_LIMIT_PER_MINUTE, disabled: false,
    });
    this.checklist.push({
      id: `source_key:${name}`,
      title: `Issue a new Archway write key for "${name}"`,
      detail: `Create the ${kind} source, then put its new write key in the app. Never reuse the ${this.incumbent} write key.`,
    });
    return name;
  }

  mapEvent(incumbent: string, archway: string): void {
    if (incumbent !== archway) this.eventMap.set(incumbent, archway);
  }

  #uniqueRef(raw: string): string {
    const base = raw.replace(/[^A-Za-z0-9_]/g, "_").replace(/_+/g, "_").replace(/^_|_$/g, "").slice(0, 96) || this.incumbent;
    let ref = base;
    for (let n = 2; this.#refs.has(ref); n++) ref = `${base}_${n}`;
    this.#refs.add(ref);
    return ref;
  }

  /** Validates the generated envelope with `validateConnectionsConfigV1` and returns sorted, stable output. */
  finish(): MigrationImportResult {
    const resources: Record<string, unknown> = {};
    if (this.sources.length > 0) resources.sources = this.sources;
    if (this.destinations.length > 0) resources.destinations = this.destinations;
    if (this.trackingPlans.length > 0) resources.trackingPlans = this.trackingPlans;
    const checked = validateConnectionsConfigV1({
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
      resources,
    });
    if (!checked.valid || !checked.canonical || !checked.content_sha256 || !checked.revision) {
      return {
        ok: false,
        incumbent: this.incumbent,
        issues: checked.issues.map((i) => ({ path: i.path, code: i.code, message: i.message })),
      };
    }
    const byKey = <T>(key: (item: T) => string) => (a: T, b: T) => compareCodePoints(key(a), key(b));
    return {
      ok: true,
      incumbent: this.incumbent,
      config: checked.canonical,
      content_sha256: checked.content_sha256,
      revision: checked.revision,
      required_secrets: [...this.secrets].sort(byKey((s) => s.env_var)),
      stripped_secrets: [...new Set(this.strippedSecrets)].sort(compareCodePoints),
      money_rules: [...this.moneyRules].sort(byKey((m) => m.destination)),
      event_map: [...this.eventMap].map(([incumbent, archway]) => ({ incumbent, archway })).sort(byKey((e) => e.incumbent)),
      gaps: [...this.gaps].sort(byKey((g) => `${g.kind}\u0000${g.incumbent_name}\u0000${g.reason}`)),
      cutover_targets: [...this.cutover].sort(byKey((c) => c.incumbent_destination)),
      transformations: [...this.transformations].sort(byKey((t) => t.transformation)),
      checklist: [...this.checklist].sort(byKey((c) => c.id)),
      warnings: [...new Set(this.warnings)].sort(compareCodePoints),
    };
  }
}

/** The `MoneyMapping` for an incumbent's revenue setting: subtotal-style values map to `revenue`, totals to `order_total`. */
export function moneyFromIncumbentSetting(setting: string | undefined): { money: MoneyMapping; basis: MoneyRule["basis"] } {
  const value = setting?.toLowerCase().replace(/[^a-z]/g, "") ?? "";
  if (/subtotal|revenue/.test(value)) {
    return { money: { purchase: "revenue", refund: "refund" }, basis: "incumbent_setting" };
  }
  if (/total/.test(value)) {
    return { money: { purchase: "order_total", refund: "refund" }, basis: "incumbent_setting" };
  }
  return { money: { purchase: "revenue", refund: "refund" }, basis: "default" };
}

/** Non-secret identifiers an incumbent stores for a vendor. */
export type DirectIds = {
  readonly pixelId?: string;
  readonly measurementId?: string;
  readonly customerId?: string;
  readonly conversionActions?: Readonly<Record<string, string>>;
  readonly host?: string;
  readonly url?: string;
};

function publicHttpsUrl(raw: string | undefined): string | undefined {
  if (!raw || looksSecret(raw)) return undefined;
  const url = URL.parse(raw);
  if (!url || url.protocol !== "https:" || url.username || url.password || isBlockedHostname(url.hostname)) return undefined;
  return url.toString();
}

/** The adapter config for a direct destination, or the setting that is missing or unsafe. */
export function directConfig(type: Exclude<ArchwayDestinationType, "segment">, ids: DirectIds):
  { readonly config: Record<string, unknown> } | { readonly missing: string } {
  switch (type) {
    case "meta":
      return ids.pixelId && /^\d+$/.test(ids.pixelId) ? { config: { pixelId: ids.pixelId } } : { missing: "pixelId" };
    case "ga4": {
      const id = ids.measurementId?.toUpperCase();
      return id && /^G-[A-Z0-9]+$/.test(id) ? { config: { measurementId: id } } : { missing: "measurementId" };
    }
    case "google_ads": {
      const customerId = ids.customerId?.replace(/[-\s]/g, "");
      if (!customerId || !/^\d+$/.test(customerId)) return { missing: "customerId" };
      const conversionActions: Record<string, string> = {};
      for (const [event, action] of Object.entries(ids.conversionActions ?? {}).sort(([a], [b]) => compareCodePoints(a, b))) {
        const name = canonicalEventName(event, { server: true });
        if (name && /^(\d+|customers\/\d+\/conversionActions\/\d+)$/.test(action)) conversionActions[name] = action;
      }
      return { config: { customerId, conversionActions } };
    }
    case "posthog": {
      const host = publicHttpsUrl(ids.host);
      return { config: host ? { host: host.replace(/\/$/, "") } : {} };
    }
    case "webhook": {
      const url = publicHttpsUrl(ids.url);
      return url ? { config: { url } } : { missing: "url" };
    }
    case "klaviyo":
    case "hubspot":
      return { config: {} };
  }
}

const PROPERTY_NAME_RE = /^[a-z_][a-z0-9_]{0,63}$/i;
const PROPERTY_RENAMES: Readonly<Record<string, string>> = { orderId: "order_id", products: "items", product: "items" };
const PROPERTY_TYPES = new Set(["string", "boolean", "number", "integer", "null"]);

type PropertyRule = { type?: "string" | "boolean" | "number" | "integer" | "null"; required: boolean; enum?: (string | number | boolean | null)[] };

function matchesType(value: unknown, type: PropertyRule["type"]): boolean {
  if (type === undefined) return true;
  if (type === "null") return value === null;
  if (type === "integer") return Number.isSafeInteger(value);
  if (type === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === type;
}

/** One tracking-plan property rule from a JSON-Schema-like definition. Unknown or composite types stay untyped. */
export function propertyRule(def: unknown, required: boolean): PropertyRule {
  const record = isRecord(def) ? def : {};
  const types = (Array.isArray(record.type) ? record.type : [record.type]).filter((t): t is string => typeof t === "string")
    .flatMap((t) => t.split(",").map((s) => s.trim().toLowerCase()));
  const nonNull = [...new Set(types.filter((t) => t !== "null"))];
  const type = nonNull.length === 1 && PROPERTY_TYPES.has(nonNull[0]!) ? nonNull[0] as PropertyRule["type"]
    : types.length > 0 && nonNull.length === 0 ? "null" : undefined;
  const rawEnum = Array.isArray(record.enum) ? record.enum : undefined;
  const enumValues = rawEnum && rawEnum.length >= 1 && rawEnum.length <= 20 &&
    rawEnum.every((v) => (v === null || typeof v === "boolean" || (typeof v === "number" && Number.isFinite(v)) ||
      (typeof v === "string" && v.length <= 128)) && matchesType(v, type))
    ? rawEnum as PropertyRule["enum"] : undefined;
  return { ...(type ? { type } : {}), required, ...(enumValues ? { enum: enumValues } : {}) };
}

/** A canonical property name, or null when the tracking plan cannot express it. */
export function propertyName(raw: string): string | null {
  const name = PROPERTY_RENAMES[raw] ?? raw;
  return PROPERTY_NAME_RE.test(name) && !["__proto__", "constructor", "prototype"].includes(name) ? name : null;
}

const PLAN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]*$/;

/** A tracking plan name that satisfies the v1 schema. */
export function trackingPlanName(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? "").replace(/[^A-Za-z0-9 _.-]+/g, " ").replace(/\s+/g, " ").trim().replace(/^[^A-Za-z0-9]+/, "").slice(0, 80).trim();
  return PLAN_NAME_RE.test(cleaned) ? cleaned : fallback;
}

export type TrackingEventRules = Record<string, { strip_unknown_properties: boolean; properties: Record<string, PropertyRule> }>;

/** Adds an observe-only draft tracking plan. Observe mode never drops traffic, so collection stays zero-downtime. */
export function addObservePlan(draft: MigrationDraft, name: string, events: TrackingEventRules): void {
  if (Object.keys(events).length === 0) return;
  draft.trackingPlans.push({
    name,
    status: "draft",
    enforcementMode: "observe",
    rules: { allow_unlisted_events: true, events },
  });
}

export function failure(incumbent: MigrationIncumbent, path: string, message: string): MigrationImportFailure {
  return { ok: false, incumbent, issues: [{ path, code: "invalid_export", message }] };
}
