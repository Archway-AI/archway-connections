import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import { isBlockedHostname } from "@archwayai/connections-sdk";
import { z } from "zod";
import { DEFAULT_COMMERCE_SCHEMA_GRAPH, evaluateColumnAccess, evaluateEventPropertyAccess, evaluateTraitAccess, filterRowByPrivacy, filterTraitsByPrivacy } from "./privacy-firewall.ts";
import type { ColumnAccessContext, SchemaGraph } from "./privacy-firewall.ts";
import { erasureTombstoneHash } from "./profiles.ts";

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SafeKey = z
  .string()
  .min(1)
  .max(128)
  .refine((k) => !FORBIDDEN_KEYS.has(k), { message: "forbidden key name" });

export function isJourneyCorrelationState(key: string): boolean {
  return key === "__correlation_field" || key === "__hold_match_correlation";
}

const ContextKey = SafeKey.refine(key => !isJourneyCorrelationState(key), { message: "reserved correlation state" });

export function isSafeJourneyWebhookUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.origin === "null") return false;
  const host = u.hostname.toLowerCase().replace(/(?<!\.)\.+$/, "");
  const unbracketed = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIP(unbracketed) !== 0) return false;
  return !isBlockedHostname(host);
}

export type MessagingChannel = "email" | "sms" | "push" | "in_app_modal" | "in_app_feed";

// Plans belong to the immutable journey version. Campaigns chooses a variant from
// fresh, privacy-filtered recipient attributes at delivery (including after review).
function canonicalLanguage(raw: unknown): string | undefined {
  if (typeof raw !== "string") return;
  const code = raw.trim().replaceAll("_", "-");
  if (!/^[a-z]{2,3}(-[a-z]{4})?(-[a-z]{2}|-\d{3})?$/i.test(code)) return;
  try {
    return Intl.getCanonicalLocales(code)[0];
  } catch {
    return;
  }
}

const messageLocale = z.string().transform(canonicalLanguage).pipe(z.string());

function validPushLink(raw: string, kind: "image" | "deepLink"): boolean {
  const value = raw.trim();
  if (!value) return true;
  if (kind === "deepLink") {
    for (const char of value) if (char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127) return false;
    if (/^(?:javascript|data|file|vbscript|blob|about):/i.test(value)) return false;
    if (!/^https:\/\//i.test(value)) return /^[a-z][a-z0-9+.-]{1,31}:\/\//i.test(value);
  }
  const url = URL.parse(value);
  if (url?.protocol !== "https:" || url.username || url.password) return false;
  if (kind === "deepLink") return true;
  const hostname = url.hostname.replace(/(?<!\.)\.+$/, "").replace(/^\[|\]$/g, "");
  return !isBlockedHostname(hostname) && (isIP(hostname) !== 0 || hostname.includes("."));
}

const journeyLanguagePlan = z.strictObject({
  sourceLanguage: messageLocale,
  defaultLanguage: messageLocale,
  languageProperty: z.enum(["preferred_language", "language"]).optional(),
  useLocaleWhenMissing: z.boolean().optional(),
  translations: z.array(z.discriminatedUnion("channel", [
    z.strictObject({
      locale: messageLocale, channel: z.literal("email"), templateVersionId: z.uuid(),
      subject: z.string().trim().min(1).max(256).regex(/^[^\r\n]+$/), previewText: z.string().max(256).optional(),
      fromName: z.string().max(255).regex(/^[^\r\n]+$/).regex(/\S/).optional(),
    }),
    z.strictObject({
      locale: messageLocale, channel: z.literal("sms"), smsBody: z.string().max(1600).regex(/\S/),
    }),
    z.strictObject({
      locale: messageLocale, channel: z.literal("push"),
      pushTitle: z.string().max(200).regex(/\S/), pushBody: z.string().max(2000).regex(/\S/),
      pushDeepLink: z.string().max(2048).refine(url => validPushLink(url, "deepLink")).optional(),
      pushImageUrl: z.string().max(2048).refine(url => validPushLink(url, "image")).optional(),
    }),
  ])).min(1).max(20),
}).refine(plan => {
  const languages = new Set([plan.sourceLanguage, ...plan.translations.map(t => t.locale)]);
  return languages.size === plan.translations.length + 1 && languages.has(plan.defaultLanguage);
}, "Languages must be unique and include the default");

export type JourneyLanguagePlan = z.infer<typeof journeyLanguagePlan>;

export type JourneyNodeStatus = "draft" | "live" | "manual" | "disabled";
export type JourneyRunStatus =
  | "running"
  | "waiting_time"
  | "waiting_event"
  | "waiting_delivery"
  | "awaiting_review"
  | "exited"
  | "completed"
  | "failed";

export const JourneyExitRuleSchema = z.object({
  eventName: z.string().min(1).max(128),
  matchCorrelationKey: z.boolean().default(false),
  reason: z.string().min(1).max(128).default("exit_rule_matched"),
});
export type JourneyExitRule = z.infer<typeof JourneyExitRuleSchema>;

/** Where a date trigger reads its date: a profile attribute, or a field of a custom object record linked to the profile. */
export const JourneyDatePropertySchema = z.object({
  source: z.enum(["profile", "object"]),
  field: SafeKey,
  objectType: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional(),
  // yearly: the month and day recur (birthdays, anniversaries). once: the exact date (a renewal date).
  recurrence: z.enum(["yearly", "once"]),
});
export type JourneyDateProperty = z.infer<typeof JourneyDatePropertySchema>;

// Identities and secrets are never profile attributes a journey may write.
const PROFILE_UPDATE_FORBIDDEN_KEYS = new Set(["email", "raw_email", "phone", "password", "secret", "ssn_last4", "profile_id"]);
const ProfileUpdateKey = SafeKey.refine((k) => !PROFILE_UPDATE_FORBIDDEN_KEYS.has(k) && !k.startsWith("__"), { message: "this attribute cannot be set by a journey" });
const ProfileUpdateValue = z.union([z.string().max(1024), z.number().finite(), z.boolean(), z.null()]);

export const JourneyNodeSchema = z.discriminatedUnion("type", [
  z.object({
    id: SafeKey,
    type: z.literal("entry"),
    triggerKind: z.enum(["event", "audience_enter", "audience_exit", "date_property", "criteria_met"]),
    eventName: z.string().optional(),
    correlationField: z.string().optional(),
    audienceId: z.uuid().optional(),
    dateProperty: JourneyDatePropertySchema.optional(),
    next: z.string().nullable(),
  }),
  z.object({
    id: SafeKey,
    type: z.literal("time_delay"),
    delaySec: z.number().int().min(0).max(31_536_000),
    next: z.string().nullable(),
  }),
  z.object({
    id: SafeKey,
    type: z.literal("hold_until"),
    /** Only resume for an event matching this run's correlation key. Unset keeps profile-wide holds. */
    matchCorrelationKey: z.boolean().optional(),
    branches: z.array(z.object({ eventName: z.string().min(1), alias: SafeKey.optional(), next: z.string().nullable() })).min(1).max(9),
    timeoutSec: z.number().int().min(1).max(31_536_000),
    timeoutNext: z.string().nullable(),
  }),
  z.object({
    id: SafeKey,
    type: z.literal("conditional_split"),
    branches: z.array(
      z.object({
        label: z.string(),
        field: z.string().min(1),
        op: z.enum(["eq", "neq", "gt", "gte", "lt", "lte", "exists"]),
        value: z.unknown().optional(),
        next: z.string().nullable(),
      }),
    ).min(1).max(20),
    elseNext: z.string().nullable(),
  }),
  z.object({
    id: SafeKey,
    type: z.literal("random_split"),
    salt: z.string().min(1),
    arms: z.array(
      z.object({
        key: z.string().min(1),
        weightPct: z.number().min(0).max(100),
        isHoldout: z.boolean().default(false),
        next: z.string().nullable(),
      }),
    ).min(2).max(10),
  }),
  z.object({
    id: SafeKey,
    type: z.literal("send_message"),
    channel: z.enum(["email", "sms", "push", "in_app_modal", "in_app_feed"]),
    templateVersionId: z.string().min(1),
    languagePlan: journeyLanguagePlan.optional(),
    /** When true, bypasses frequency cap rules with `allowTransactionalOverride: true` and does not count against them. */
    transactional: z.boolean().optional(),
    next: z.string().nullable(),
  }).refine(node => !node.languagePlan || node.languagePlan.translations.every(t => t.channel === node.channel), {
    path: ["languagePlan"], message: "All translations must match the message channel",
  }),
  z.object({
    id: SafeKey,
    type: z.literal("send_to_destination"),
    destinationId: z.string().min(1),
    mode: z.enum(["message", "cohort"]).default("message"),
    next: z.string().nullable(),
  }),
  z.object({
    id: SafeKey,
    type: z.literal("set_variable"),
    key: ContextKey,
    value: z.unknown(),
    next: z.string().nullable(),
  }),
  z.object({
    id: SafeKey,
    type: z.literal("assign_coupon"),
    poolId: z.string().min(1),
    contextKey: ContextKey.default("coupon_code"),
    next: z.string().nullable(),
  }),
  z.object({
    id: SafeKey,
    type: z.literal("invoke_governed_action"),
    actionType: z.string().min(1),
    next: z.string().nullable(),
  }),
  z.object({
    id: SafeKey,
    type: z.literal("path_join"),
    next: z.string().nullable(),
  }),
  z.object({
    id: SafeKey,
    type: z.literal("webhook"),
    url: z.string().max(2048).refine(isSafeJourneyWebhookUrl, { message: "webhook url must be a public credential-free https:// URL" }),
    next: z.string().nullable(),
  }),
  z.object({
    id: SafeKey,
    type: z.literal("update_profile"),
    // A value sets the attribute; null removes it.
    set: z.record(ProfileUpdateKey, ProfileUpdateValue).refine((set) => {
      const n = Object.keys(set).length;
      return n >= 1 && n <= 50;
    }, { message: "update_profile sets 1 to 50 attributes" }),
    next: z.string().nullable(),
  }),
]);
export type JourneyNode = z.infer<typeof JourneyNodeSchema>;
export type JourneyEntryNode = Extract<JourneyNode, { type: "entry" }>;

export const JourneyGraphSchema = z.object({
  journeyId: z.string().min(1).max(128),
  versionId: z.string().min(1).max(128),
  versionNum: z.number().int().positive(),
  entryNodeId: SafeKey,
  nodes: z.array(JourneyNodeSchema).min(1).max(200),
  exitRules: z.array(JourneyExitRuleSchema).max(50).default([]),
  // Unset: a profile enters at most once per correlation key. Set either to let it enter again once its last run has
  // ended and the cooldown, counted from its last entry, has passed.
  allowReentry: z.boolean().optional(),
  reentryCooldownSeconds: z.number().int().min(0).max(31_536_000).optional(),
}).superRefine((graph, ctx) => {
  if (graph.allowReentry === false && graph.reentryCooldownSeconds !== undefined) {
    ctx.addIssue({ code: "custom", path: ["reentryCooldownSeconds"], message: "a re-entry cooldown needs allowReentry" });
  }
  for (const [index, node] of graph.nodes.entries()) {
    if (node.type !== "entry") continue;
    const path = ["nodes", index];
    if ((node.triggerKind === "audience_enter" || node.triggerKind === "audience_exit") && !node.audienceId) {
      ctx.addIssue({ code: "custom", path: [...path, "audienceId"], message: `${node.triggerKind} needs an audienceId` });
    }
    if (node.triggerKind === "date_property" && !node.dateProperty) {
      ctx.addIssue({ code: "custom", path: [...path, "dateProperty"], message: "date_property needs a dateProperty" });
    }
    if (node.dateProperty?.source === "object" && !node.dateProperty.objectType) {
      ctx.addIssue({ code: "custom", path: [...path, "dateProperty", "objectType"], message: "an object date needs its objectType" });
    }
  }
});
export type JourneyGraph = z.infer<typeof JourneyGraphSchema>;

export type JourneyReentryPolicy = { readonly kind: "once" } | { readonly kind: "reenter"; readonly cooldownSec: number };

export function journeyReentryPolicy(graph: JourneyGraph): JourneyReentryPolicy {
  if (graph.allowReentry !== true && graph.reentryCooldownSeconds === undefined) return { kind: "once" };
  return { kind: "reenter", cooldownSec: graph.reentryCooldownSeconds ?? 0 };
}

function hasCorrelatedHold(graph: JourneyGraph): boolean {
  return graph.nodes.some(node => node.type === "hold_until" && node.matchCorrelationKey);
}

export function journeyRequiresCorrelation(graph: JourneyGraph): boolean {
  return graph.exitRules.some(rule => rule.matchCorrelationKey) || hasCorrelatedHold(graph);
}

export function journeyEntryNode(graph: JourneyGraph): JourneyEntryNode | undefined {
  const node = graph.nodes.find((n) => n.id === graph.entryNodeId);
  return node?.type === "entry" ? node : undefined;
}

/** Pin the selected field on the run. The same value in another ID field belongs to a different entity. */
export function journeyCorrelationContext(graph: JourneyGraph): Record<string, string> {
  const entry = journeyEntryNode(graph);
  return entry?.triggerKind === "event" && entry.correlationField && journeyRequiresCorrelation(graph)
    ? { __correlation_field: entry.correlationField }
    : {};
}

const isLeapYear = (year: number) => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/**
 * Which stored dates (YYYY-MM-DD, or an ISO timestamp starting with one) are due on the UTC day of `nowIso`.
 * `occurrence` is that day: one enrollment per date property and occurrence.
 */
export function dateTriggerMatch(
  nowIso: string,
  recurrence: JourneyDateProperty["recurrence"],
): { readonly occurrence: string; readonly monthDays: readonly string[] } | { readonly occurrence: string; readonly date: string } {
  const occurrence = new Date(nowIso).toISOString().slice(0, 10);
  if (recurrence === "once") return { occurrence, date: occurrence };
  const monthDay = occurrence.slice(5);
  const year = Number(occurrence.slice(0, 4));
  return { occurrence, monthDays: monthDay === "02-28" && !isLeapYear(year) ? ["02-28", "02-29"] : [monthDay] };
}

/** A webhook tile tries this many times in all when the receiver answers 429 or 5xx or cannot be reached. */
export const WEBHOOK_MAX_ATTEMPTS = 5;

/** Seconds before webhook retry number `attempt` (1-based): 30s doubling to one hour, never sooner than Retry-After. */
export function journeyWebhookRetryDelaySec(attempt: number, retryAfterSec: number | null): number {
  const backoff = Math.min(3_600, 30 * 2 ** Math.max(0, attempt - 1));
  return retryAfterSec === null ? backoff : Math.min(3_600, Math.max(backoff, retryAfterSec));
}

/** Validates that a JourneyGraph has unique node IDs, a valid entryNodeId, and no dangling next/branch targets. */
export function validateJourneyGraph(rawGraph: JourneyGraph): { readonly graph: JourneyGraph; readonly nodeMap: Map<string, JourneyNode> } {
  const graph = JourneyGraphSchema.parse(rawGraph);
  const nodeMap = new Map<string, JourneyNode>();
  for (const node of graph.nodes) {
    if (nodeMap.has(node.id)) {
      throw new Error(`Duplicate journey node id: "${node.id}".`);
    }
    nodeMap.set(node.id, node);
  }
  if (!nodeMap.has(graph.entryNodeId)) {
    throw new Error(`Journey entryNodeId "${graph.entryNodeId}" does not reference any node.`);
  }
  const checkRef = (fromId: string, ref: string | null): void => {
    if (ref !== null && !nodeMap.has(ref)) {
      throw new Error(`Journey node "${fromId}" references missing target node "${ref}".`);
    }
  };
  for (const node of graph.nodes) {
    if ("next" in node) checkRef(node.id, node.next);
    if (node.type === "hold_until") {
      checkRef(node.id, node.timeoutNext);
      for (const b of node.branches) checkRef(node.id, b.next);
    } else if (node.type === "conditional_split") {
      checkRef(node.id, node.elseNext);
      for (const b of node.branches) checkRef(node.id, b.next);
    } else if (node.type === "random_split") {
      const weightSum = node.arms.reduce((acc, a) => acc + a.weightPct, 0);
      if (Math.abs(weightSum - 100) > 0.001) {
        throw new Error(`Journey random_split node "${node.id}" arm weights must total 100% (got ${weightSum}%).`);
      }
      for (const a of node.arms) checkRef(node.id, a.next);
    }
  }
  return { graph, nodeMap };
}

export interface ChannelActionPort {
  send(req: {
    readonly workspaceId: string;
    readonly journeyId: string;
    readonly journeyRunId: string;
    readonly nodeId: string;
    readonly profileId: string;
    readonly channel: MessagingChannel;
    readonly templateVersionId: string;
    readonly languagePlan?: JourneyLanguagePlan;
    readonly idempotencyKey: string;
    /** Set by the worker after rechecking the enrolled object. Never inferred from template variables. */
    readonly triggerSource?: "object_date";
    readonly contextVars: Readonly<Record<string, unknown>>;
  }): Promise<{ readonly sendId: string; readonly status: "queued" | "sent" | "delivered" | "suppressed" | "deferred" | "held_for_review" | "skipped"; readonly dryRun?: boolean }>;
  retract(sendId: string, reason: string, workspaceId?: string): Promise<void>;
  /** Takes one code from a coupon pool. The same idempotency key returns the same code. A port without it cannot assign coupons. */
  allocateCoupon?(req: {
    readonly workspaceId: string;
    readonly journeyId: string;
    readonly journeyRunId: string;
    readonly nodeId: string;
    readonly profileId: string;
    readonly poolId: string;
    readonly idempotencyKey: string;
  }): Promise<CouponAllocation>;
}

export type CouponAllocation =
  | { readonly status: "allocated"; readonly code: string }
  | { readonly status: "exhausted" }
  | { readonly status: "deferred" };

/** Deterministic salted bucket in [0, 9999] using unsigned 32-bit big-endian SHA-256 prefix (bit-identical across JS, Postgres 18, and ClickHouse). */
export function deterministicBucket(salt: string, profileId: string): number {
  const hash = createHash("sha256").update(`${salt}:${profileId}`, "utf8").digest();
  return hash.readUInt32BE(0) % 10_000;
}

export function pickRandomSplitArm(
  node: Extract<JourneyNode, { type: "random_split" }>,
  profileId: string,
): { readonly key: string; readonly isHoldout: boolean; readonly bucket: number; readonly next: string | null } {
  const bucket = deterministicBucket(node.salt, profileId);
  let cursor = 0;
  for (const arm of node.arms) {
    cursor += Math.round(arm.weightPct * 100);
    if (bucket < cursor) {
      return { key: arm.key, isHoldout: arm.isHoldout, bucket, next: arm.next };
    }
  }
  const fallback = node.arms[node.arms.length - 1]!;
  return { key: fallback.key, isHoldout: fallback.isHoldout, bucket, next: fallback.next };
}

export function journeyDataView(
  snapshot: { readonly graph: SchemaGraph; readonly isDefault: boolean },
  triggerPayload: Record<string, unknown>,
  context: ColumnAccessContext,
) {
  const { graph: dataGraph, isDefault } = snapshot;
  return {
    // The default graph accepts custom fields, but registered restrictions and sensitive nested keys still apply.
    allowSplitKey: (key: string, trait: boolean) => {
      if (!isDefault) return true;
      const column = trait
        ? evaluateTraitAccess(dataGraph, dataGraph.parentModel, key, "segmentation")
        : evaluateColumnAccess(dataGraph, dataGraph.parentModel, key, "segmentation");
      return column.privacy === "unknown_column" ? evaluateEventPropertyAccess(dataGraph, key, "segmentation").allowed : column.allowed;
    },
    allowProfileId: isDefault || evaluateColumnAccess(dataGraph, dataGraph.parentModel, "profile_id", context).allowed,
    attributes: (row: Record<string, unknown>) =>
      isDefault && context !== "external_sync"
        ? row
        : filterRowByPrivacy(dataGraph, dataGraph.parentModel, row, context).row,
    traits: (row: Record<string, unknown>) => (isDefault ? row : filterTraitsByPrivacy(dataGraph, row, context)),
    eventProperties: (properties: Record<string, unknown>) =>
      filterRowByPrivacy(dataGraph, "events", { properties }, context).row.properties ?? {},
    trigger: isDefault
      ? triggerPayload
      : filterRowByPrivacy(dataGraph, "events", { properties: triggerPayload }, context).row.properties ?? {},
  };
}

function readPath(root: Record<string, unknown>, parts: string[]): unknown {
  let cur: unknown = root;
  for (const part of parts) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = Object.hasOwn(cur, part) ? (cur as Record<string, unknown>)[part] : undefined;
  }
  return cur;
}

function evalSplitPredicate(
  actual: unknown,
  op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "exists",
  expected: unknown,
): boolean {
  switch (op) {
    case "exists": return actual !== undefined && actual !== null && actual !== "";
    case "eq": return actual === expected;
    case "neq": return actual !== expected;
    case "gt": return typeof actual === "number" && typeof expected === "number" && actual > expected;
    case "gte": return typeof actual === "number" && typeof expected === "number" && actual >= expected;
    case "lt": return typeof actual === "number" && typeof expected === "number" && actual < expected;
    case "lte": return typeof actual === "number" && typeof expected === "number" && actual <= expected;
  }
}

export function selectJourneyBranch(
  node: Extract<JourneyNode, { type: "conditional_split" }>,
  view: ReturnType<typeof journeyDataView>,
  profile: Readonly<Record<string, unknown>>,
  traits: Readonly<Record<string, unknown>>,
  variables: Record<string, unknown>,
  events: ReadonlyMap<string, Record<string, unknown>>,
) {
  const attributes = view.attributes(profile);
  const vars = { ...view.attributes(variables) };
  for (const [alias, properties] of events) vars[alias] = view.eventProperties(properties);
  const scope = {
    ...attributes,
    profile: attributes,
    person: attributes,
    traits: view.traits(traits),
    trigger: view.trigger,
    vars,
    context_vars: { ...vars, trigger: view.trigger },
  };
  return node.branches.find(branch => {
    const parts = branch.field.split(".").filter(Boolean);
    if (!parts.length || parts.some((key, index) => FORBIDDEN_KEYS.has(key) || !view.allowSplitKey(key, index === 1 && parts[0] === "traits"))) return false;
    return evalSplitPredicate(readPath(scope, parts), branch.op, branch.value);
  });
}

export interface SimulationProfile {
  readonly profileId: string;
  readonly attributes: Readonly<Record<string, unknown>>;
  readonly correlationKey?: string;
  readonly consentEmailSubscribed?: boolean;
  readonly consentSmsSubscribed?: boolean;
  readonly consentPushSubscribed?: boolean;
  readonly traits?: Readonly<Record<string, unknown>>;
  readonly triggerProps?: Readonly<Record<string, unknown>>;
  readonly futureEvents?: readonly {
    readonly eventName: string;
    readonly atOffsetSec: number;
    readonly correlationKey?: string;
    readonly properties?: Record<string, unknown>;
  }[];
}

export interface SimulationStepTrace {
  readonly nodeId: string;
  readonly nodeType: JourneyNode["type"];
  readonly atOffsetSec: number;
  readonly outcome: string;
}

interface SimulatedMessage {
  readonly nodeId: string;
  readonly channel: MessagingChannel;
  readonly templateVersionId: string;
  readonly locale?: string;
}

export interface SimulationProfileResult {
  readonly profileId: string;
  readonly finalStatus: "completed" | "exited" | "awaiting_review" | "window_ended" | "step_limit_exceeded";
  readonly exitReason?: string;
  readonly messagesWouldSend: readonly SimulatedMessage[];
  readonly holdoutArms: readonly { readonly nodeId: string; readonly armKey: string; readonly isHoldout: boolean; readonly bucket: number }[];
  readonly trace: readonly SimulationStepTrace[];
}

export interface JourneySimulationReport {
  readonly journeyId: string;
  readonly versionId: string;
  readonly horizonSec: number;
  readonly tileArrivals: Readonly<Record<string, number>>;
  readonly profiles: readonly SimulationProfileResult[];
}

const MAX_SIMULATION_STEPS = 100;

// Keep the simulator's preferred-language names and fallback order aligned with
// Campaigns chooseTranslation. Only Campaigns resolves the actual delivery.
// Prefer the generic language to an arbitrary regional spelling. If only
// regional versions exist, favor the same script, then the configured order.
function matchMessageLanguage(language: string | undefined, plan: JourneyLanguagePlan): string {
  if (!language) return plan.defaultLanguage;
  const available = [plan.sourceLanguage, ...plan.translations.map(t => t.locale)];
  if (available.includes(language)) return language;
  const requested = new Intl.Locale(language);
  const base = requested.language;
  if (requested.script && available.includes(base + "-" + requested.script)) return base + "-" + requested.script;
  if (available.includes(base)) return base;
  const alternatives = available.filter(code => code.startsWith(base + "-"));
  const script = requested.maximize().script;
  return alternatives.find(code => new Intl.Locale(code).maximize().script === script)
    ?? alternatives[0] ?? plan.defaultLanguage;
}

const languageNames = new Map<string, string>();
function preferredLanguage(value: string) {
  if (value !== value.trim()) return;
  if (value.toLowerCase() === "france") return "fr";
  if (languageNames.size === 0) {
    for (const code of ["ar", "cs", "da", "de", "el", "en", "es", "fi", "fr", "he", "hi", "hu", "id", "it", "ja", "ko", "nl", "no", "pl", "pt", "ro", "ru", "sv", "th", "tr", "uk", "vi", "zh"]) {
      for (const display of ["en", code]) {
        const name = new Intl.DisplayNames([display], { type: "language" }).of(code);
        if (name) languageNames.set(name.toLowerCase(), code);
      }
    }
  }
  return languageNames.get(value.toLowerCase()) ?? canonicalLanguage(value);
}

function simulatedMessage(
  node: Extract<JourneyNode, { type: "send_message" }>,
  attributes: Readonly<Record<string, unknown>>,
  graph: SchemaGraph,
): SimulatedMessage {
  const source = { nodeId: node.id, channel: node.channel, templateVersionId: node.templateVersionId };
  const plan = node.languagePlan;
  if (!plan) return source;
  const { row } = filterRowByPrivacy(graph, graph.parentModel, {
    locale: attributes.locale, language: attributes.language, preferred_language: attributes.preferred_language,
  }, "internal_personalization");
  const preferred = plan.languageProperty && row[plan.languageProperty];
  const language = typeof preferred === "string" && preferred.trim()
    ? preferredLanguage(preferred)
    : plan.languageProperty && plan.useLocaleWhenMissing === false ? undefined : canonicalLanguage(row.locale);
  const locale = matchMessageLanguage(language, plan);
  const match = plan.translations.find(t => t.locale === locale);
  return {
    ...source, locale,
    templateVersionId: match?.channel === "email" ? match.templateVersionId : node.templateVersionId,
  };
}

/**
 * 30-day (default) virtual-clock Dry-Run Simulator: evaluates a draft or live JourneyGraph across synthetic or sampled
 * profiles without sending any real messages or mutating production state.
 */
export function simulateJourney(
  rawGraph: JourneyGraph,
  profiles: readonly SimulationProfile[],
  options: {
    readonly horizonSec?: number;
    readonly dataGraph?: { readonly graph: SchemaGraph; readonly isDefault: boolean };
    readonly nodeStatuses?: Readonly<Record<string, JourneyNodeStatus>>;
  } = {},
): JourneySimulationReport {
  const { graph, nodeMap } = validateJourneyGraph(rawGraph);
  const horizonSec = options.horizonSec ?? 30 * 86_400;
  const tileArrivals = new Map<string, number>();
  const dataGraph = options.dataGraph ?? { graph: DEFAULT_COMMERCE_SCHEMA_GRAPH, isDefault: true };

  const results: SimulationProfileResult[] = [];
  const requiresHoldKey = hasCorrelatedHold(graph);
  for (const profile of profiles) {
    if (requiresHoldKey && !profile.correlationKey?.trim()) {
      throw new Error("Journey simulation requires a non-empty correlationKey when a hold uses matchCorrelationKey.");
    }
    const events = [...(profile.futureEvents ?? [])].sort((a, b) => a.atOffsetSec - b.atOffsetSec);
    const consumedEventIndices = new Set<number>();
    const matchedEvents = new Map<string, Record<string, unknown>>();
    const view = journeyDataView(dataGraph, profile.triggerProps ?? {}, "segmentation");
    const trace: SimulationStepTrace[] = [];
    const messagesWouldSend: SimulatedMessage[] = [];
    const holdoutArms: { nodeId: string; armKey: string; isHoldout: boolean; bucket: number }[] = [];
    const contextVars: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    let attributes: Readonly<Record<string, unknown>> = profile.attributes;
    let currentId: string | null = graph.entryNodeId;
    let clockSec = 0;
    let finalStatus: SimulationProfileResult["finalStatus"] = "completed";
    let exitReason: string | undefined;

    const sameCorrelation = (key?: string) => profile.correlationKey !== undefined && key?.trim() === profile.correlationKey.trim();
    const matchesExitRule = (e: { readonly eventName: string; readonly correlationKey?: string }): boolean =>
      graph.exitRules.some(
        (rule) =>
          rule.eventName === e.eventName &&
          (!rule.matchCorrelationKey || sameCorrelation(e.correlationKey)),
      );

    const findExitBetween = (fromSec: number, toSec: number) =>
      events.find((e, idx) => !consumedEventIndices.has(idx) && e.atOffsetSec >= fromSec && e.atOffsetSec <= toSec && matchesExitRule(e));

    let stepsRun = 0;
    while (stepsRun < MAX_SIMULATION_STEPS && currentId !== null) {
      stepsRun += 1;
      const node = nodeMap.get(currentId);
      if (!node) throw new Error(`Journey simulation encountered missing node "${currentId}".`);
      tileArrivals.set(node.id, (tileArrivals.get(node.id) ?? 0) + 1);

      const exitNow = findExitBetween(clockSec, clockSec);
      if (exitNow && node.type !== "entry") {
        finalStatus = "exited";
        exitReason = `exit_event:${exitNow.eventName}`;
        trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: clockSec, outcome: exitReason });
        currentId = null;
        break;
      }

      const nodeStatus =
        options.nodeStatuses && Object.hasOwn(options.nodeStatuses, node.id) ? options.nodeStatuses[node.id]! : "live";
      if (nodeStatus === "disabled") {
        trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: clockSec, outcome: "skipped_disabled" });
        currentId = "next" in node ? node.next : null;
        continue;
      }

      switch (node.type) {
        case "entry":
          trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: clockSec, outcome: "entered" });
          currentId = node.next;
          break;
        case "time_delay": {
          const targetSec = clockSec + node.delaySec;
          const midExit = findExitBetween(clockSec, Math.min(targetSec, horizonSec));
          if (midExit) {
            clockSec = midExit.atOffsetSec;
            finalStatus = "exited";
            exitReason = `exit_event:${midExit.eventName}`;
            trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: clockSec, outcome: exitReason });
            currentId = null;
          } else if (targetSec > horizonSec) {
            finalStatus = "window_ended";
            trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: horizonSec, outcome: "waiting_beyond_horizon" });
            currentId = null;
          } else {
            clockSec = targetSec;
            trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: clockSec, outcome: "delay_elapsed" });
            currentId = node.next;
          }
          break;
        }
        case "hold_until": {
          const deadline = clockSec + node.timeoutSec;
          const branchNames = new Set(node.branches.map((b) => b.eventName));
          const hitIdx = events.findIndex(
            (e, idx) =>
              !consumedEventIndices.has(idx) &&
              e.atOffsetSec >= clockSec &&
              e.atOffsetSec <= Math.min(deadline, horizonSec) &&
              (matchesExitRule(e) || (branchNames.has(e.eventName) &&
                (!node.matchCorrelationKey || sameCorrelation(e.correlationKey)))),
          );
          const hit = hitIdx >= 0 ? events[hitIdx] : undefined;
          if (hit && matchesExitRule(hit)) {
            consumedEventIndices.add(hitIdx);
            clockSec = hit.atOffsetSec;
            finalStatus = "exited";
            exitReason = `exit_event:${hit.eventName}`;
            trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: clockSec, outcome: exitReason });
            currentId = null;
          } else if (hit) {
            consumedEventIndices.add(hitIdx);
            const matched = node.branches.find((b) => b.eventName === hit.eventName)!;
            clockSec = hit.atOffsetSec;
            if (matched.alias) matchedEvents.set(matched.alias, hit.properties ?? {});
            trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: clockSec, outcome: `matched:${hit.eventName}` });
            currentId = matched.next;
          } else if (deadline > horizonSec) {
            finalStatus = "window_ended";
            trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: horizonSec, outcome: "waiting_beyond_horizon" });
            currentId = null;
          } else {
            clockSec = deadline;
            trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: clockSec, outcome: "timeout" });
            currentId = node.timeoutNext;
          }
          break;
        }
        case "conditional_split": {
          const hit = selectJourneyBranch(node, view, attributes, profile.traits ?? {}, contextVars, matchedEvents);
          trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: clockSec, outcome: hit ? `branch:${hit.label}` : "branch:else" });
          currentId = hit ? hit.next : node.elseNext;
          break;
        }
        case "random_split": {
          const picked = pickRandomSplitArm(node, profile.profileId);
          holdoutArms.push({ nodeId: node.id, armKey: picked.key, isHoldout: picked.isHoldout, bucket: picked.bucket });
          trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: clockSec, outcome: `arm:${picked.key}` });
          currentId = picked.next;
          break;
        }
        case "send_message": {
          if (nodeStatus === "manual") {
            finalStatus = "awaiting_review";
            trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: clockSec, outcome: "held_manual_review" });
            currentId = null;
            break;
          }
          if (nodeStatus === "draft") {
            trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: clockSec, outcome: "skipped_draft" });
            currentId = node.next;
            break;
          }
          if ((node.channel === "email" && profile.consentEmailSubscribed === false) ||
              (node.channel === "sms" && profile.consentSmsSubscribed === false) ||
              (node.channel === "push" && profile.consentPushSubscribed === false)) {
            trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: clockSec, outcome: "skipped_unsubscribed" });
            currentId = node.next;
            break;
          }
          messagesWouldSend.push(simulatedMessage(node, attributes, dataGraph.graph));
          trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: clockSec, outcome: `would_send:${node.channel}` });
          currentId = node.next;
          break;
        }
        case "set_variable":
          matchedEvents.delete(node.key);
          contextVars[node.key] = node.value;
          trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: clockSec, outcome: `set:${node.key}` });
          currentId = node.next;
          break;
        case "assign_coupon":
          matchedEvents.delete(node.contextKey);
          contextVars[node.contextKey] = `SIM-${node.poolId.slice(0, 6).toUpperCase()}`;
          trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: clockSec, outcome: `coupon:${node.poolId}` });
          currentId = node.next;
          break;
        case "update_profile": {
          const next: Record<string, unknown> = { ...attributes };
          for (const [key, value] of Object.entries(node.set)) {
            if (value === null) delete next[key];
            else next[key] = value;
          }
          attributes = next;
          trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: clockSec, outcome: `updated_profile:${Object.keys(node.set).join(",")}` });
          currentId = node.next;
          break;
        }
        case "send_to_destination":
        case "invoke_governed_action":
        case "path_join":
        case "webhook":
          trace.push({ nodeId: node.id, nodeType: node.type, atOffsetSec: clockSec, outcome: `passed:${node.type}` });
          currentId = node.next;
          break;
      }
    }

    if (currentId !== null && finalStatus === "completed") {
      finalStatus = "step_limit_exceeded";
    }

    results.push({
      profileId: profile.profileId,
      finalStatus,
      ...(exitReason ? { exitReason } : {}),
      messagesWouldSend,
      holdoutArms,
      trace,
    });
  }

  return {
    journeyId: graph.journeyId,
    versionId: graph.versionId,
    horizonSec,
    tileArrivals: Object.fromEntries(tileArrivals.entries()),
    profiles: results,
  };
}

export interface ClaimedJourneyRun {
  readonly workspaceId: string;
  readonly runId: string;
  readonly journeyId: string;
  readonly journeyVersionId: string;
  readonly profileId: string;
  readonly currentNodeId: string;
  readonly claimToken: string;
  readonly contextVars: Record<string, unknown>;
  readonly triggerPayload: Record<string, unknown>;
  readonly correlationKey: string;
  readonly timeoutAt: string | null;
  readonly leaseExpiresAt: string;
}

function asPlainRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? { ...(value as Record<string, unknown>) }
    : {};
}

const JOURNEY_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
type JourneyRlsScope =
  | { readonly kind: "workspace"; readonly workspaceId: string }
  | { readonly kind: "system" };

// The server and the standalone journey runner share this transaction preamble.
// Until the dual readers retire, even a legacy zero can conflict with a canonical scope.
export const LEGACY_SCOPE_EMPTY_SQL = `
  NULLIF(pg_catalog.btrim(pg_catalog.current_setting('archway.workspace_id', true)), '') IS NULL
  AND NULLIF(pg_catalog.btrim(pg_catalog.current_setting('archway.system_scope', true)), '') IS NULL`;

export function journeyRlsScopeSql(scope: JourneyRlsScope): string {
  const workspace = scope.kind === "workspace" ? scope.workspaceId.trim().toLowerCase() : "";
  if (scope.kind === "workspace" && !JOURNEY_UUID_RE.test(workspace)) {
    throw new Error("PostgresJourneyRunner: workspaceId must be a valid UUID");
  }
  return `DO $rls$
  BEGIN
    IF NOT (${LEGACY_SCOPE_EMPTY_SQL}) THEN
      RAISE EXCEPTION 'incompatible legacy RLS scope' USING ERRCODE = '22023';
    END IF;
    PERFORM pg_catalog.set_config('app.workspace_id', '${workspace}', true),
            pg_catalog.set_config('app.system_scope', '${scope.kind === "system" ? "1" : "0"}', true);
  END
  $rls$`;
}

/** Structural single-connection Postgres query executor matching `pg.PoolClient` / `pg.Client`. */
export interface JourneyQueryExecutor {
  query<R extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly unknown[],
  ): Promise<{ readonly rows: readonly R[]; readonly rowCount: number | null }>;
}

// pg@8 exposes these fields at runtime but omits them from its TypeScript declarations.
// Wrappers must forward live state. Missing readiness or queue information fails closed.
interface PinnedJourneyClient {
  getTransactionStatus(): string | null;
  readonly readyForQuery?: boolean;
  readonly activeQuery?: unknown;
  readonly queryQueue?: readonly unknown[];
  readonly pipeline?: boolean;
  readonly _sentQueryQueue?: readonly unknown[];
}

function isIdleJourneyClient(client: PinnedJourneyClient): boolean {
  // Status describes the last ReadyForQuery, even while a new BEGIN is in flight.
  if (client.getTransactionStatus() !== "I" || client.readyForQuery !== true) return false;
  // pg@8.23 deprecates its getters. The active slot is undefined on a fresh connection.
  const active = "_activeQuery" in client ? client._activeQuery : client.activeQuery;
  const queued = "_queryQueue" in client ? client._queryQueue : client.queryQueue;
  return ("activeQuery" in client || "_activeQuery" in client) && active == null
    && Array.isArray(queued) && queued.length === 0
    && (!client.pipeline || client._sentQueryQueue?.length === 0);
}

/** Structural Postgres query client matching `pg.Pool` (preferred, with `connect()`) or a pinned `pg.Client` / `pg.PoolClient`. */
export type JourneySqlClient = JourneyQueryExecutor & (
  | { connect(): Promise<JourneyQueryExecutor & { release(destroy?: boolean): void }> }
  | PinnedJourneyClient
);

/** Postgres 18 SKIP LOCKED runtime for live journey runs, exit-rule retraction, and version-pinned wakeups. */
export class PostgresJourneyRunner {
  private readonly sql: JourneySqlClient;
  private readonly channelPort: ChannelActionPort;
  private readonly now: () => Date;

  constructor(options: { readonly sql: JourneySqlClient; readonly channelPort: ChannelActionPort; readonly now?: () => Date }) {
    this.sql = options.sql;
    this.channelPort = options.channelPort;
    this.now = options.now ?? (() => new Date());
  }

  private async withScopedTx<T>(scope: JourneyRlsScope, fn: (client: JourneyQueryExecutor) => Promise<T>): Promise<T> {
    const scopeSql = journeyRlsScopeSql(scope);
    // pg.Client also exposes connect(). Only take ownership of an idle pinned client.
    const pinned = "getTransactionStatus" in this.sql;
    if (pinned && !isIdleJourneyClient(this.sql)) {
      throw new Error("PostgresJourneyRunner requires an idle PostgreSQL client");
    }
    const pooledClient = pinned ? null : await this.sql.connect();
    const client: JourneyQueryExecutor = pooledClient ?? this.sql;
    // Rollback restores session-level legacy settings, so discard rejected checkouts.
    let broken = true;
    try {
      await client.query(`BEGIN; ${scopeSql}`);
      broken = false;
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      // BEGIN may have succeeded even when the scope guard rejected the preamble.
      try {
        await client.query("ROLLBACK");
      } catch {
        broken = true;
      }
      throw err;
    } finally {
      pooledClient?.release(broken);
    }
  }

  /**
   * Atomically enrolls a profile into a published journey version and registers all Exit Rule subscriptions,
   * acquiring sorted UID + profile advisory locks in a separate statement on a pinned transaction connection
   * so PostgreSQL READ COMMITTED takes a fresh MVCC snapshot before checking tombstones.
   */
  async enroll(params: {
    workspaceId: string;
    graph: JourneyGraph;
    profileId: string;
    correlationKey?: string;
    triggerEventId?: string;
    triggerPayload?: Record<string, unknown>;
  }): Promise<{ runId: string }> {
    validateJourneyGraph(params.graph);
    const requiresCorrelation = journeyRequiresCorrelation(params.graph);
    const corr = params.correlationKey?.trim() ?? "";
    if (requiresCorrelation && !corr) {
      throw new Error("Journey enrollment requires a non-empty correlationKey when an exit rule or hold uses matchCorrelationKey.");
    }
    const runId = randomUUID();
    const nowIso = this.now().toISOString();
    const canonicalWs = params.workspaceId.trim().toLowerCase();
    const canonicalProfile = params.profileId.toLowerCase();
    const lockKeys = [
      `${canonicalWs}:key:uid:${canonicalProfile}`,
      `${canonicalWs}:profile:${canonicalProfile}`,
    ].sort();
    const tombstoneHashes = [
      erasureTombstoneHash(`profile:${canonicalProfile}`),
      erasureTombstoneHash(`uid:${canonicalProfile}`),
    ];
    const collapsedSubs = new Map<string, string>();
    for (const rule of params.graph.exitRules) {
      const ruleCorr = rule.matchCorrelationKey ? corr : "";
      const existing = collapsedSubs.get(rule.eventName);
      if (existing === undefined || ruleCorr === "") {
        collapsedSubs.set(rule.eventName, ruleCorr);
      }
    }
    const subEvents = [...collapsedSubs.keys()];
    const subCorrKeys = [...collapsedSubs.values()];

    return this.withScopedTx({ kind: "workspace", workspaceId: canonicalWs }, async (client) => {
      // 1. Separate lock statement: waits for any concurrent erasure transaction to commit BEFORE taking the next snapshot.
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtextextended(k, 0))
         FROM unnest($1::text[]) WITH ORDINALITY AS t(k, ord)
         ORDER BY ord`,
        [lockKeys],
      );
      // 2. Fresh READ COMMITTED snapshot after lock acquisition sees any newly committed erasure tombstone.
      const tombCheck = await client.query(
        `SELECT 1 FROM privacy_erasure_tombstones
         WHERE workspace_id = $1::uuid AND person_key_hash = ANY($2::text[])
         LIMIT 1`,
        [canonicalWs, tombstoneHashes],
      );
      if (tombCheck.rows.length > 0) {
        throw new Error("profile_erased: cannot enroll tombstoned profile into journey.");
      }
      await client.query(
        `WITH inserted_run AS (
           INSERT INTO journey_runs (
             workspace_id, run_id, journey_id, journey_version_id, profile_id,
             correlation_key, entry_seq, trigger_event_id, trigger_payload,
             current_node_id, status, next_wake_at, created_at, updated_at, context_vars
           ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, 1, $7, $8::jsonb, $9, 'waiting_time', $10::timestamptz, $10::timestamptz, $10::timestamptz, $13::jsonb)
           RETURNING workspace_id, run_id, profile_id
         ),
         inserted_subs AS (
           INSERT INTO journey_exit_subscriptions (workspace_id, run_id, profile_id, event_name, correlation_key, created_at)
           SELECT r.workspace_id, r.run_id, r.profile_id, sub.event_name, sub.correlation_key, $10::timestamptz
           FROM inserted_run r
           CROSS JOIN unnest($11::text[], $12::text[]) AS sub(event_name, correlation_key)
           ON CONFLICT DO NOTHING
           RETURNING run_id
         )
         SELECT run_id FROM inserted_run`,
        [
          canonicalWs,
          runId,
          params.graph.journeyId,
          params.graph.versionId,
          canonicalProfile,
          corr,
          params.triggerEventId ?? null,
          JSON.stringify(params.triggerPayload ?? {}),
          params.graph.entryNodeId,
          nowIso,
          subEvents,
          subCorrKeys,
          JSON.stringify(journeyCorrelationContext(params.graph)),
        ],
      );
      return { runId };
    });
  }

  /**
   * Atomically exits matching journey runs, retracts open In-App cards in Postgres, clears subscriptions,
   * and persists durable `retraction_pending` records so transient `channelPort.retract()` failures can be retried.
   */
  async handleExitEvent(params: {
    workspaceId: string;
    profileId: string;
    eventName: string;
    correlationKey?: string;
    reason?: string;
  }): Promise<{ exitedRunIds: string[]; retractedMessageIds: string[]; failedRetractionMessageIds: string[] }> {
    const nowIso = this.now().toISOString();
    const reason = params.reason ?? `exit_event:${params.eventName}`;
    const canonicalWs = params.workspaceId.trim().toLowerCase();
    const canonicalProfile = params.profileId.toLowerCase();
    const lockKeys = [
      `${canonicalWs}:key:uid:${canonicalProfile}`,
      `${canonicalWs}:profile:${canonicalProfile}`,
    ].sort();

    const row = await this.withScopedTx({ kind: "workspace", workspaceId: canonicalWs }, async (client) => {
      await client.query(
        `SELECT pg_advisory_xact_lock(hashtextextended(k, 0))
         FROM unnest($1::text[]) WITH ORDINALITY AS t(k, ord)
         ORDER BY ord`,
        [lockKeys],
      );
      const res = await client.query<{
        exited_run_ids: string[] | null;
        retracted_rows: Array<{ message_id: string; run_id: string; step_log_id: number }> | null;
      }>(
        `WITH matched AS (
           SELECT s.run_id
           FROM journey_exit_subscriptions s
           WHERE s.workspace_id = $1::uuid
             AND s.profile_id = $2::uuid
             AND s.event_name = $3
             AND (s.correlation_key = '' OR s.correlation_key = $4)
         ),
         exited AS (
           UPDATE journey_runs r
           SET status = 'exited', next_wake_at = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = $5::timestamptz
           FROM matched m
           WHERE r.workspace_id = $1::uuid AND r.run_id = m.run_id
             AND r.status IN ('running', 'waiting_time', 'waiting_event', 'waiting_delivery', 'awaiting_review')
           RETURNING r.run_id
         ),
         retracted AS (
           UPDATE in_app_messages m
           SET delivery_status = 'retracted', retracted_at = $5::timestamptz, retract_reason = $6
           WHERE m.workspace_id = $1::uuid
             AND m.journey_run_id IN (SELECT run_id FROM exited)
             AND m.retracted_at IS NULL
           RETURNING m.message_id, m.journey_run_id
         ),
         held_sends AS (
           SELECT DISTINCT s.run_id AS journey_run_id, s.detail ->> 'send_id' AS target_id
           FROM journey_run_steps s
           WHERE s.workspace_id = $1::uuid
             AND s.run_id IN (SELECT run_id FROM exited)
             AND s.outcome = 'held_for_review'
             AND (s.detail ->> 'send_id') IS NOT NULL
         ),
         to_retract AS (
           SELECT r.journey_run_id, r.message_id::text AS target_id FROM retracted r
           UNION ALL
           SELECT h.journey_run_id, h.target_id FROM held_sends h
         ),
         logged AS (
           INSERT INTO journey_run_steps (workspace_id, run_id, node_id, outcome, detail, executed_at)
           SELECT $1::uuid, t.journey_run_id, '__exit__', 'retraction_pending',
                  jsonb_build_object('message_id', t.target_id, 'reason', $6::text), $5::timestamptz
           FROM to_retract t
           RETURNING step_log_id, run_id, detail ->> 'message_id' AS message_id
         ),
         cleared AS (
           DELETE FROM journey_exit_subscriptions
           WHERE workspace_id = $1::uuid AND run_id IN (SELECT run_id FROM exited)
           RETURNING run_id
         )
         SELECT
           COALESCE((SELECT array_agg(run_id) FROM exited), ARRAY[]::uuid[]) AS exited_run_ids,
           COALESCE((SELECT jsonb_agg(jsonb_build_object('message_id', message_id, 'run_id', run_id, 'step_log_id', step_log_id)) FROM logged), '[]'::jsonb) AS retracted_rows`,
        [canonicalWs, canonicalProfile, params.eventName, params.correlationKey ?? "", nowIso, reason],
      );
      return res.rows[0];
    });

    const exitedRunIds = (row?.exited_run_ids ?? []).map(String);
    const pendingRetractions = Array.isArray(row?.retracted_rows) ? row.retracted_rows : [];
    const retractedMessageIds: string[] = [];
    const failedRetractionMessageIds: string[] = [];

    for (const item of pendingRetractions) {
      try {
        await this.channelPort.retract(item.message_id, reason, canonicalWs);
        await this.withScopedTx({ kind: "workspace", workspaceId: canonicalWs }, (client) =>
          client.query(
            `UPDATE journey_run_steps SET outcome = 'retracted', executed_at = $2::timestamptz WHERE step_log_id = $1 AND workspace_id = $3::uuid`,
            [item.step_log_id, this.now().toISOString(), canonicalWs],
          ),
        );
        retractedMessageIds.push(item.message_id);
      } catch {
        failedRetractionMessageIds.push(item.message_id);
      }
    }

    return { exitedRunIds, retractedMessageIds, failedRetractionMessageIds };
  }

  /** Retries any persisted `retraction_pending` channel retractions after a transient channelPort outage. */
  async retryPendingRetractions(workspaceId: string, limit = 50): Promise<{ retried: string[]; failed: string[] }> {
    const canonicalWs = workspaceId.trim().toLowerCase();
    const pending = await this.withScopedTx({ kind: "workspace", workspaceId: canonicalWs }, (client) =>
      client.query<{ step_log_id: number; detail: { message_id?: string; reason?: string } }>(
        `SELECT step_log_id, detail FROM journey_run_steps
         WHERE workspace_id = $1::uuid AND outcome = 'retraction_pending'
         ORDER BY step_log_id ASC
         LIMIT $2`,
        [canonicalWs, limit],
      ),
    );
    const retried: string[] = [];
    const failed: string[] = [];
    for (const row of pending.rows) {
      const msgId = row.detail?.message_id;
      const reason = row.detail?.reason ?? "exit_retraction_retry";
      if (!msgId) continue;
      try {
        await this.channelPort.retract(msgId, reason, canonicalWs);
        await this.withScopedTx({ kind: "workspace", workspaceId: canonicalWs }, (client) =>
          client.query(
            `UPDATE journey_run_steps SET outcome = 'retracted', executed_at = $2::timestamptz WHERE step_log_id = $1 AND workspace_id = $3::uuid`,
            [row.step_log_id, this.now().toISOString(), canonicalWs],
          ),
        );
        retried.push(msgId);
      } catch {
        failed.push(msgId);
      }
    }
    return { retried, failed };
  }

  /**
   * Claims up to `limit` due `waiting_time` runs AND expired `running` leases atomically using `FOR UPDATE SKIP LOCKED`.
   * Assigns a unique fenced `claimToken` (`${workerId}:${uuid}`) as `lease_owner` so stale workers cannot overwrite reclaimed runs.
   */
  async claimDueBatch(
    workerId: string,
    limit = 50,
    leaseSec = 30,
  ): Promise<ClaimedJourneyRun[]> {
    const now = this.now();
    const nowIso = now.toISOString();
    const leaseUntil = new Date(now.getTime() + leaseSec * 1000).toISOString();
    const claimToken = `${workerId}:${randomUUID()}`;
    const res = await this.withScopedTx({ kind: "system" }, (client) =>
      client.query<{
        workspace_id: string;
        run_id: string;
        journey_id: string;
        journey_version_id: string;
        profile_id: string;
        current_node_id: string;
        context_vars: unknown;
        trigger_payload: unknown;
        correlation_key: string | null;
        timeout_at: Date | string | null;
      }>(
        `WITH due AS (
           SELECT workspace_id, run_id FROM journey_runs
           WHERE (status IN ('waiting_time', 'waiting_event', 'waiting_delivery') AND next_wake_at IS NOT NULL AND next_wake_at <= $1::timestamptz)
              OR (status = 'running' AND lease_expires_at IS NOT NULL AND lease_expires_at <= $1::timestamptz)
           ORDER BY COALESCE(next_wake_at, lease_expires_at) ASC
           FOR UPDATE SKIP LOCKED
           LIMIT $2
         )
         UPDATE journey_runs r
         SET status = 'running', lease_owner = $3, lease_expires_at = $4::timestamptz, updated_at = $1::timestamptz
         FROM due
         WHERE r.workspace_id = due.workspace_id AND r.run_id = due.run_id
         RETURNING r.workspace_id, r.run_id, r.journey_id, r.journey_version_id, r.profile_id, r.current_node_id,
                   r.context_vars, r.trigger_payload, r.correlation_key, r.timeout_at`,
        [nowIso, limit, claimToken, leaseUntil],
      ),
    );
    return res.rows.map((r) => ({
      workspaceId: r.workspace_id,
      runId: r.run_id,
      journeyId: r.journey_id,
      journeyVersionId: r.journey_version_id,
      profileId: r.profile_id,
      currentNodeId: r.current_node_id,
      claimToken,
      contextVars: asPlainRecord(r.context_vars),
      triggerPayload: asPlainRecord(r.trigger_payload),
      correlationKey: r.correlation_key ?? "",
      timeoutAt: r.timeout_at ? new Date(r.timeout_at).toISOString() : null,
      leaseExpiresAt: leaseUntil,
    }));
  }

  /**
   * Fenced transition update: only commits if this worker still owns the active `claimToken` lease on a `running` run.
   * Preserves (and extends) the lease when `nextStatus === 'running'`; clears lease fields only when leaving `running`.
   */
  async advanceClaimedRun(params: {
    workspaceId: string;
    runId: string;
    claimToken: string;
    nextNodeId: string;
    nextStatus: JourneyRunStatus;
    nextWakeAt?: string | null;
    extendLeaseSec?: number;
  }): Promise<boolean> {
    const now = this.now();
    const nowIso = now.toISOString();
    const canonicalWs = params.workspaceId.trim().toLowerCase();
    const stayingRunning = params.nextStatus === "running";
    const extendedLeaseIso = stayingRunning
      ? new Date(now.getTime() + Math.max(1, params.extendLeaseSec ?? 30) * 1000).toISOString()
      : null;
    const res = await this.withScopedTx({ kind: "workspace", workspaceId: canonicalWs }, (client) =>
      client.query<{ run_id: string }>(
        `UPDATE journey_runs
         SET current_node_id = $4,
             status = $5,
             next_wake_at = $6::timestamptz,
             lease_owner = CASE WHEN $5 = 'running' THEN lease_owner ELSE NULL END,
             lease_expires_at = CASE WHEN $5 = 'running' THEN GREATEST(COALESCE(lease_expires_at, $8::timestamptz), $8::timestamptz) ELSE NULL END,
             updated_at = $7::timestamptz
         WHERE workspace_id = $1::uuid
           AND run_id = $2::uuid
           AND status = 'running'
           AND lease_owner = $3
         RETURNING run_id`,
        [
          canonicalWs,
          params.runId,
          params.claimToken,
          params.nextNodeId,
          params.nextStatus,
          params.nextWakeAt ?? null,
          nowIso,
          extendedLeaseIso,
        ],
      ),
    );
    return res.rows.length === 1;
  }
}
