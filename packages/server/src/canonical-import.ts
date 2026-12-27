// Canonical `archway.migration.v1` NDJSON/JSON backfill importer for Archway Connections.
//
// Guarantees:
//   1. Strict `archway.migration.v1` validation for `event`, `customer`, and `order` with zero PII in errors.
//   2. Deterministic idempotent `messageId = "canonical:" + source_system + ":" + entity_type + ":" + external_id`.
//   3. Monotonic `source_updated_at` watermark protection so historical backfills never overwrite newer
//      Fast-Start/live profile traits (equal/older/null -> `skippedStale`).
//   4. Watermark-safe `is_deleted: true` soft-delete handling (`skippedDeleted`) and GDPR erasure tombstone compliance.
//   5. Zero live external destination fan-out (events stamped `backfill: true` + `integrations: { All: false }`,
//      zero `deliveries` enqueued, zero journey runs enrolled, zero cohort syncs triggered).
//   6. Read-only `?dryRun=1` simulation computing exact counts with zero DB mutations.
import { createHash, randomUUID } from "node:crypto";
import { extractNormalizedIdentities } from "@archwayai/connections-cdp";
import type { IdentityType, NormalizedIdentityKey } from "@archwayai/connections-cdp";
import {
  CANONICAL_MIGRATION_CONTRACT_VERSION,
  canonicalMessageId,
  parseCanonicalJsonObject,
  parseCanonicalNdjsonLines,
  parseCanonicalNullableNumber,
  parseCanonicalTimestamp,
  parseCanonicalTimestampUs,
  personKeysOf,
  PROTOCOL_VERSION,
  sanitizeIdentityId,
  SEGMENT_EVENT_ALIASES,
  toSnakeEventName,
  validateConnectionsCanonicalRecord,
} from "@archwayai/connections-spec";
import type {
  CanonicalCustomerRecord,
  CanonicalEventRecord,
  CanonicalOrderRecord,
  ConnectionsCanonicalRecord,
  ParsedCanonicalTimestamp,
} from "@archwayai/connections-spec";
import { and, eq, sql } from "drizzle-orm";
import { runWithWorkspaceScope, withWorkspaceScope } from "./db/client.ts";
import type { Db } from "./db/client.ts";
import { sources } from "./db/schema.ts";
import type { Deps } from "./deps.ts";
import { nowOf } from "./deps.ts";
import {
  acquireErasureLocks,
  canonicalUuid,
  erasureGuardsForKeys,
  erasureHashOf,
  findErasureTombstones,
  profileLockKey,
} from "./lifecycle.ts";

export const CANONICAL_BACKFILL_SOURCE_NAME = "__archway_canonical_backfill" as const;
export const MAX_CANONICAL_IMPORT_BODY_BYTES = 1024 * 1024;
export const MAX_CANONICAL_IMPORT_RECORDS = 1_000;
export const MAX_CANONICAL_IMPORT_ERRORS = 100;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SAFE_EVENT_NAME_RE = /^[a-z][a-z0-9_]{0,127}$/;
const FORBIDDEN_ATTR_KEYS = new Set(["__proto__", "constructor", "prototype", "email", "raw_email", "phone", "ssn_last4", "password", "secret"]);
const BACKFILL_META_KEY = "_archway_backfill" as const;

const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

function deterministicUuid(seed: string): string {
  const digest = createHash("sha256").update(seed, "utf8").digest();
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export interface CanonicalImportError {
  readonly index: number;
  readonly line?: number;
  readonly message: string;
}

export interface CanonicalImportSummary {
  readonly accepted: number;
  readonly created: number;
  readonly updated: number;
  readonly skippedStale: number;
  readonly skippedDeleted: number;
  readonly rejected: number;
  readonly errors: CanonicalImportError[];
}

export type CanonicalInputItem =
  | { readonly ok: true; readonly index: number; readonly line?: number; readonly value: unknown }
  | { readonly ok: false; readonly index: number; readonly line?: number; readonly message: string };

export type ParsedCanonicalRequestBody =
  | { readonly ok: true; readonly items: CanonicalInputItem[] }
  | { readonly ok: false; readonly status: 400 | 415; readonly error: string; readonly message: string; readonly maxRecords?: number };

export function parseCanonicalImportRequestBody(
  contentTypeHeader: string | undefined,
  rawText: string,
  maxRecords: number = MAX_CANONICAL_IMPORT_RECORDS,
): ParsedCanonicalRequestBody {
  const mediaType = (contentTypeHeader ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (mediaType === "application/x-ndjson" || mediaType === "application/ndjson") {
    const parsedLines = parseCanonicalNdjsonLines(rawText);
    if (parsedLines.length > maxRecords) {
      return {
        ok: false,
        status: 400,
        error: "batch_too_large",
        message: `Batch exceeds maximum of ${maxRecords} records`,
        maxRecords,
      };
    }
    return { ok: true, items: parsedLines };
  }

  if (mediaType === "application/json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawText);
    } catch {
      return { ok: false, status: 400, error: "invalid_json", message: "Request body must be valid JSON" };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, status: 400, error: "invalid_body", message: "JSON body must be an object with a 'records' array" };
    }
    const records = (parsed as { records?: unknown }).records;
    if (!Array.isArray(records)) {
      return { ok: false, status: 400, error: "invalid_body", message: "JSON body must contain a 'records' array" };
    }
    if (records.length > maxRecords) {
      return {
        ok: false,
        status: 400,
        error: "batch_too_large",
        message: `Batch exceeds maximum of ${maxRecords} records`,
        maxRecords,
      };
    }
    return {
      ok: true,
      items: records.map((value, index) => ({ ok: true as const, index, value })),
    };
  }

  return {
    ok: false,
    status: 415,
    error: "unsupported_media_type",
    message: "Content-Type must be application/x-ndjson or application/json",
  };
}

function isStrictlyNewer(incomingUs: bigint | null, existingUs: bigint | null): boolean {
  if (incomingUs === null) return false;
  if (existingUs === null) return true;
  return incomingUs > existingUs;
}

function isStrictlyOlder(incomingUs: bigint | null, existingUs: bigint | null): boolean {
  if (existingUs === null) return false;
  if (incomingUs === null) return true;
  return incomingUs < existingUs;
}

function maxTimestampUs(...values: readonly (bigint | null | undefined)[]): bigint | null {
  let best: bigint | null = null;
  for (const v of values) {
    if (v === null || v === undefined) continue;
    if (best === null || v > best) best = v;
  }
  return best;
}

function parseOptionalTs(raw: string | null): ParsedCanonicalTimestamp | null {
  return raw === null ? null : parseCanonicalTimestamp(raw);
}

function normalizeEventName(raw: string | null): string {
  if (!raw || !raw.trim()) return "canonical_event";
  const lower = raw.trim().toLowerCase();
  if (Object.hasOwn(SEGMENT_EVENT_ALIASES, lower)) {
    return SEGMENT_EVENT_ALIASES[lower]!;
  }
  const snake = toSnakeEventName(raw);
  if (snake && SAFE_EVENT_NAME_RE.test(snake)) return snake;
  const prefixed = `ev_${snake}`.slice(0, 128);
  return SAFE_EVENT_NAME_RE.test(prefixed) ? prefixed : "canonical_event";
}

function normalizeCurrency(raw: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().toUpperCase();
  return trimmed.length > 0 ? trimmed : null;
}

function stringField(obj: Record<string, unknown> | null, keys: readonly string[]): string | undefined {
  if (!obj) return undefined;
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && val.trim().length > 0) return val.trim();
  }
  return undefined;
}

type BackfillProfileMeta = {
  source_updated_at: string | null;
  written_at: string;
  source_system: string;
  external_id: string;
  deleted: boolean;
};

function readBackfillMeta(attributes: Record<string, unknown> | null | undefined): BackfillProfileMeta | null {
  if (!attributes || typeof attributes !== "object") return null;
  const raw = attributes[BACKFILL_META_KEY];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.written_at !== "string") return null;
  return {
    source_updated_at: typeof rec.source_updated_at === "string" ? rec.source_updated_at : null,
    written_at: rec.written_at,
    source_system: typeof rec.source_system === "string" ? rec.source_system : "",
    external_id: typeof rec.external_id === "string" ? rec.external_id : "",
    deleted: rec.deleted === true,
  };
}

type ProfileState = {
  readonly profileId: string;
  exists: boolean;
  deleted: boolean;
  watermarkUs: bigint | null;
  sourceSystem: string | null;
  attributes: Record<string, unknown>;
};

type EventState = {
  exists: boolean;
  deleted: boolean;
  watermarkUs: bigint | null;
};

type BatchOverlay = {
  readonly profilesById: Map<string, ProfileState>;
  readonly profileIdByIdentityKey: Map<string, string>;
  readonly eventsByMessageId: Map<string, EventState>;
};

function customerIdentitiesOf(record: CanonicalCustomerRecord): NormalizedIdentityKey[] {
  const namespacedExternal = `${record.source_system}:${record.external_id}`;
  const out = extractNormalizedIdentities({
    customerId: record.source_system === "shopify" ? record.external_id : null,
    email: record.email,
    phone: record.phone,
    externalId: namespacedExternal,
  });
  // Guarantee at least one stable namespaced external_id even if raw external_id is a sentinel string.
  if (!out.some((id) => id.idType === "external_id" && id.idValueNorm === namespacedExternal)) {
    out.push({ idType: "external_id", idValueNorm: namespacedExternal, priority: 35 });
  }
  return out;
}

/**
 * The user ids `mapWebhook` (sources/webhook-events.ts) gives this Shopify customer: `shopify:<webhook source id>:<customer id>`, one per Shopify
 * webhook source of the workspace. A customer that webhooks created before the projection also linked `shopify:<customer id>` is found under them.
 */
function shopifyWebhookUserIds(sourceSystem: string, externalId: string | null, webhookSourceIds: readonly string[]): string[] {
  const clean = sourceSystem === "shopify" ? sanitizeIdentityId(externalId) : undefined;
  return clean ? webhookSourceIds.map((sourceId) => `shopify:${sourceId}:${clean}`) : [];
}

function customerLookupPairs(sourceSystem: string, externalId: string | null, email: string | null, phone: string | null, webhookSourceIds: readonly string[]): {
  readonly idTypes: IdentityType[];
  readonly idValues: string[];
  readonly directProfileIds: string[];
} {
  const idTypes: IdentityType[] = [];
  const idValues: string[] = [];
  const directProfileIds: string[] = [];
  const seen = new Set<string>();
  const add = (idType: IdentityType, idValue: string) => {
    const key = `${idType}\0${idValue}`;
    if (seen.has(key)) return;
    seen.add(key);
    idTypes.push(idType);
    idValues.push(idValue);
  };

  if (externalId) {
    const clean = sanitizeIdentityId(externalId);
    const namespaced = `${sourceSystem}:${externalId}`;
    if (sourceSystem === "shopify" && clean) {
      add("customer_id", clean);
    }
    add("external_id", namespaced);
    if (clean) {
      add("external_id", clean);
      if (UUID_RE.test(clean)) {
        directProfileIds.push(canonicalUuid(clean));
      }
    }
    for (const webhookUserId of shopifyWebhookUserIds(sourceSystem, externalId, webhookSourceIds)) add("customer_id", webhookUserId);
  }

  const emailNorm = email?.trim().toLowerCase();
  if (emailNorm && emailNorm.includes("@")) {
    add("email_hash", sha256Hex(emailNorm));
  }
  const phoneDigits = phone?.replace(/\D/g, "") ?? "";
  if (phoneDigits.length >= 7) {
    add("phone_hash", sha256Hex(phoneDigits));
  }

  return { idTypes, idValues, directProfileIds };
}

function identityKeyStrings(lookup: { readonly idTypes: readonly IdentityType[]; readonly idValues: readonly string[] }): string[] {
  const keys: string[] = [];
  for (let i = 0; i < lookup.idTypes.length; i++) {
    const t = lookup.idTypes[i]!;
    const v = lookup.idValues[i]!;
    keys.push(`${t}:${(t === "customer_id" || t === "external_id") && UUID_RE.test(v) ? canonicalUuid(v) : v}`);
  }
  return keys;
}

// The webhook user ids of a Shopify customer are person keys too, so an erasure that tombstoned the webhook-created profile also stops its import.
function personKeysForCustomer(record: CanonicalCustomerRecord, webhookSourceIds: readonly string[]): string[] {
  const base = personKeysOf({
    email: record.email ?? undefined,
    phone: record.phone ?? undefined,
    user_id: record.external_id,
  });
  const out = new Set<string>(base);
  out.add(`uid:${record.source_system}:${record.external_id}`);
  if (UUID_RE.test(record.external_id)) out.add(`uid:${canonicalUuid(record.external_id)}`);
  for (const id of shopifyWebhookUserIds(record.source_system, record.external_id, webhookSourceIds)) out.add(`uid:${id}`);
  return [...out];
}

function personKeysForOrder(record: CanonicalOrderRecord, webhookSourceIds: readonly string[]): string[] {
  const base = personKeysOf({
    email: record.email ?? undefined,
    user_id: record.customer_external_id ?? undefined,
  });
  const out = new Set<string>(base);
  if (record.customer_external_id) {
    out.add(`uid:${record.source_system}:${record.customer_external_id}`);
    if (UUID_RE.test(record.customer_external_id)) out.add(`uid:${canonicalUuid(record.customer_external_id)}`);
    for (const id of shopifyWebhookUserIds(record.source_system, record.customer_external_id, webhookSourceIds)) out.add(`uid:${id}`);
  }
  return [...out];
}

function personKeysForEvent(record: CanonicalEventRecord, webhookSourceIds: readonly string[]): string[] {
  const out = new Set<string>();
  if (record.person_external_id) {
    for (const k of personKeysOf({ user_id: record.person_external_id })) out.add(k);
    out.add(`uid:${record.source_system}:${record.person_external_id}`);
    if (UUID_RE.test(record.person_external_id)) out.add(`uid:${canonicalUuid(record.person_external_id)}`);
    for (const id of shopifyWebhookUserIds(record.source_system, record.person_external_id, webhookSourceIds)) out.add(`uid:${id}`);
  }
  return [...out];
}

/** The workspace's Shopify webhook sources, whose ids are part of the user ids `mapWebhook` gives Shopify customers. */
async function shopifyWebhookSourceIds(deps: Deps, workspaceId: string): Promise<string[]> {
  if (!deps.cdpEnabled) return [];
  const rows = await runWithWorkspaceScope(workspaceId, () =>
    deps.db.select({ id: sources.id }).from(sources).where(and(eq(sources.workspaceId, workspaceId), eq(sources.kind, "shopify"))));
  return rows.map((row) => canonicalUuid(row.id)).sort();
}

async function ensureBackfillSource(txDb: Db, workspaceId: string, dryRun: boolean): Promise<string | null> {
  if (!dryRun) {
    await txDb
      .insert(sources)
      .values({
        workspaceId,
        kind: "reverse_etl",
        name: CANONICAL_BACKFILL_SOURCE_NAME,
        defaultConsentScope: "unknown",
        environment: "production",
      })
      .onConflictDoNothing({ target: [sources.workspaceId, sources.name] });
  }
  const [src] = await txDb
    .select({ id: sources.id })
    .from(sources)
    .where(and(eq(sources.workspaceId, workspaceId), eq(sources.name, CANONICAL_BACKFILL_SOURCE_NAME)))
    .limit(1);
  return src?.id ?? null;
}

interface DbIdentityMatch {
  readonly profileId: string;
  readonly priority: number;
  readonly firstSeenAtMs: number;
}

interface BatchPrefetch {
  readonly overlay: BatchOverlay;
  readonly dbIdentityMatchByKey: Map<string, DbIdentityMatch>;
  readonly directProfileCreatedAtById: Map<string, number>;
  readonly tombstonedHashes: Set<string>;
}

type ProfileWriteOp =
  | {
      readonly kind: "stub";
      readonly profileId: string;
      readonly attributes: Record<string, unknown>;
      readonly createdAtIso: string;
      readonly updatedAtIso: string;
    }
  | {
      readonly kind: "active";
      readonly profileId: string;
      readonly attributes: Record<string, unknown>;
      readonly createdAtIso: string;
      readonly updatedAtIso: string;
    }
  | {
      readonly kind: "tombstone";
      readonly profileId: string;
      readonly attributes: Record<string, unknown>;
      readonly suppressedAtIso: string;
      readonly createdAtIso: string;
      readonly updatedAtIso: string;
      readonly mergeAttributes: boolean;
    };

interface IdentityWriteRow {
  readonly idType: IdentityType;
  readonly idValueNorm: string;
  readonly profileId: string;
  readonly priority: number;
  readonly firstSeenAtIso: string;
  readonly lastSeenAtIso: string;
  readonly sourceEventId: string;
}

interface EndpointWriteRow {
  readonly endpointId: string;
  readonly profileId: string;
  readonly channel: "email" | "sms";
  readonly addressOrToken: string;
  readonly addressHash: string;
  readonly lastSeenAtIso: string;
  readonly createdAtIso: string;
}

interface ConsentWriteRow {
  readonly consentId: string;
  readonly profileId: string;
  readonly channel: "email" | "sms";
  readonly status: "subscribed" | "unsubscribed";
  readonly evidenceJson: string;
  readonly effectiveAtIso: string;
}

type EventTableOp =
  | {
      readonly kind: "insert_only" | "upsert";
      readonly eventId: string;
      readonly eventName: string;
      readonly type: "identify" | "track";
      readonly occurredAtIso: string;
      readonly consentScope: "marketing" | "analytics" | "unknown";
      readonly payload: Record<string, unknown>;
      readonly personKeys: readonly string[];
    }
  | {
      readonly kind: "update_deleted";
      readonly eventId: string;
      readonly occurredAtIso: string;
      readonly payload: Record<string, unknown>;
    }
  | {
      readonly kind: "delete";
      readonly eventId: string;
    };

type CdpEventOp =
  | {
      readonly kind: "insert_only" | "upsert";
      readonly eventId: string;
      readonly profileId: string;
      readonly eventName: string;
      readonly effectiveAtIso: string;
      readonly properties: Record<string, unknown>;
      readonly erasureHashes: readonly string[];
    }
  | {
      readonly kind: "delete";
      readonly eventId: string;
    };

type CommerceOrderOp =
  | {
      readonly kind: "insert_only" | "upsert";
      readonly orderId: string;
      readonly profileId: string;
      readonly totalMinor: number;
      readonly currency: string;
      readonly status: string;
      readonly createdAtIso: string;
    }
  | {
      readonly kind: "delete";
      readonly orderId: string;
    };

interface BatchWriteQueue {
  readonly profileWrites: Map<string, ProfileWriteOp>;
  readonly suppressEndpointsProfileIds: Set<string>;
  readonly identityUpserts: Map<string, IdentityWriteRow>;
  readonly endpointUpserts: Map<string, EndpointWriteRow>;
  readonly consentInserts: ConsentWriteRow[];
  readonly eventOps: Map<string, EventTableOp>;
  readonly cdpEventOps: Map<string, CdpEventOp>;
  readonly commerceOrderOps: Map<string, CommerceOrderOp>;
}

interface PreparedCanonicalRecord {
  readonly record: ConnectionsCanonicalRecord;
  readonly messageId: string;
  readonly pKeys: readonly string[];
  readonly guards: { readonly lockKeys: readonly string[]; readonly tombstoneHashes: readonly string[] };
  readonly lookup: {
    readonly idTypes: readonly IdentityType[];
    readonly idValues: readonly string[];
    readonly directProfileIds: readonly string[];
  } | null;
  readonly lookupKeys: readonly string[];
}

function compareIdentityMatches(a: DbIdentityMatch, b: DbIdentityMatch): number {
  if (a.priority !== b.priority) return a.priority - b.priority;
  if (a.firstSeenAtMs !== b.firstSeenAtMs) return a.firstSeenAtMs - b.firstSeenAtMs;
  return a.profileId < b.profileId ? -1 : a.profileId > b.profileId ? 1 : 0;
}

function toEpochMs(value: Date | string): number {
  if (value instanceof Date) return value.getTime();
  const ms = Date.parse(String(value));
  return Number.isFinite(ms) ? ms : 0;
}

function resolveCdpProfileInMemory(
  lookup: { readonly idTypes: readonly IdentityType[]; readonly idValues: readonly string[]; readonly directProfileIds: readonly string[] },
  lookupKeys: readonly string[],
  prefetch: BatchPrefetch,
): ProfileState | null {
  const { overlay, dbIdentityMatchByKey, directProfileCreatedAtById } = prefetch;

  for (const key of lookupKeys) {
    const cachedPid = overlay.profileIdByIdentityKey.get(key);
    if (cachedPid) {
      const cachedState = overlay.profilesById.get(cachedPid);
      if (cachedState) return cachedState;
    }
  }
  for (const directPid of lookup.directProfileIds) {
    const cachedState = overlay.profilesById.get(directPid);
    if (cachedState) {
      for (const key of lookupKeys) overlay.profileIdByIdentityKey.set(key, directPid);
      return cachedState;
    }
  }

  let bestIdentityMatch: DbIdentityMatch | null = null;
  for (const key of lookupKeys) {
    const m = dbIdentityMatchByKey.get(key);
    if (!m) continue;
    if (!bestIdentityMatch || compareIdentityMatches(m, bestIdentityMatch) < 0) {
      bestIdentityMatch = m;
    }
  }
  if (bestIdentityMatch) {
    const state = overlay.profilesById.get(bestIdentityMatch.profileId) ?? null;
    if (state) {
      for (const key of lookupKeys) overlay.profileIdByIdentityKey.set(key, state.profileId);
      return state;
    }
  }

  let bestDirectPid: string | null = null;
  let bestDirectCreatedAt = Number.POSITIVE_INFINITY;
  for (const directPid of lookup.directProfileIds) {
    const createdAtMs = directProfileCreatedAtById.get(directPid);
    if (createdAtMs === undefined) continue;
    if (
      bestDirectPid === null ||
      createdAtMs < bestDirectCreatedAt ||
      (createdAtMs === bestDirectCreatedAt && directPid < bestDirectPid)
    ) {
      bestDirectPid = directPid;
      bestDirectCreatedAt = createdAtMs;
    }
  }
  if (bestDirectPid) {
    const state = overlay.profilesById.get(bestDirectPid) ?? null;
    if (state) {
      for (const key of lookupKeys) overlay.profileIdByIdentityKey.set(key, state.profileId);
      return state;
    }
  }

  return null;
}

async function prefetchCanonicalBatch(
  txDb: Db,
  workspaceId: string,
  sourceId: string | null,
  prepared: readonly PreparedCanonicalRecord[],
  cdpEnabled: boolean,
  dryRun: boolean,
): Promise<BatchPrefetch> {
  const overlay: BatchOverlay = {
    profilesById: new Map(),
    profileIdByIdentityKey: new Map(),
    eventsByMessageId: new Map(),
  };
  const dbIdentityMatchByKey = new Map<string, DbIdentityMatch>();
  const directProfileCreatedAtById = new Map<string, number>();

  const uniqueMessageIds = [...new Set(prepared.map((p) => p.messageId))];

  // 1. Batch prefetch existing events rows
  if (sourceId && uniqueMessageIds.length > 0) {
    const evRes = await txDb.execute<{
      event_id: string;
      occurred_at: Date | string;
      payload: Record<string, unknown> | null;
    }>(
      sql`SELECT event_id, occurred_at, payload
          FROM events
          WHERE source_id = ${sourceId}::uuid
            AND event_id = ANY(${sql.param(uniqueMessageIds)}::text[])`,
    );
    for (const row of evRes.rows) {
      const payload = row.payload ?? {};
      const props = (payload.properties && typeof payload.properties === "object" ? payload.properties : {}) as Record<string, unknown>;
      const rawWatermark = typeof props.source_updated_at === "string" ? props.source_updated_at : null;
      overlay.eventsByMessageId.set(String(row.event_id), {
        exists: true,
        deleted: props.is_deleted === true,
        watermarkUs: rawWatermark ? parseCanonicalTimestampUs(rawWatermark) : null,
      });
    }
  }

  // 2. Batch prefetch existing cdp_events rows for messageIds not found in events
  if (cdpEnabled && uniqueMessageIds.length > 0) {
    const missingMessageIds = uniqueMessageIds.filter((id) => !overlay.eventsByMessageId.has(id));
    if (missingMessageIds.length > 0) {
      const cdpEvRes = await txDb.execute<{
        event_id: string;
        effective_at: Date | string;
        properties: Record<string, unknown> | null;
      }>(
        sql`SELECT event_id, effective_at, properties
            FROM cdp_events
            WHERE workspace_id = ${workspaceId}::uuid
              AND event_id = ANY(${sql.param(missingMessageIds)}::text[])`,
      );
      for (const row of cdpEvRes.rows) {
        const props = row.properties ?? {};
        const rawWatermark = typeof props.source_updated_at === "string" ? props.source_updated_at : null;
        overlay.eventsByMessageId.set(String(row.event_id), {
          exists: true,
          deleted: props.is_deleted === true,
          watermarkUs: rawWatermark ? parseCanonicalTimestampUs(rawWatermark) : parseCanonicalTimestampUs(row.effective_at),
        });
      }
    }
  }

  for (const id of uniqueMessageIds) {
    if (!overlay.eventsByMessageId.has(id)) {
      overlay.eventsByMessageId.set(id, { exists: false, deleted: false, watermarkUs: null });
    }
  }

  const allLockKeys = new Set<string>();
  const allTombstoneHashes = new Set<string>();
  for (const item of prepared) {
    for (const k of item.guards.lockKeys) allLockKeys.add(k);
    for (const h of item.guards.tombstoneHashes) allTombstoneHashes.add(h);
  }

  // 3. Batch prefetch CDP identities, profiles, and live-event watermarks
  if (cdpEnabled) {
    const exactTypes: string[] = [];
    const exactValues: string[] = [];
    const exactLookupKeys: string[] = [];
    const exactSeen = new Set<string>();
    const uuidFallbackCandidates = new Map<string, { readonly idType: string; readonly lower: string; readonly lookupKey: string }>();
    const directProfileIdSet = new Set<string>();

    for (const item of prepared) {
      const lookup = item.lookup;
      if (!lookup) continue;
      for (let i = 0; i < lookup.idTypes.length; i += 1) {
        const idType = lookup.idTypes[i]!;
        const idVal = lookup.idValues[i]!;
        const lookupKey = item.lookupKeys[i]!;
        const pushExact = (t: string, v: string) => {
          const k = `${t}\0${v}\0${lookupKey}`;
          if (!exactSeen.has(k)) {
            exactSeen.add(k);
            exactTypes.push(t);
            exactValues.push(v);
            exactLookupKeys.push(lookupKey);
          }
        };
        pushExact(idType, idVal);
        if ((idType === "customer_id" || idType === "external_id") && UUID_RE.test(idVal)) {
          const lower = idVal.toLowerCase();
          pushExact(idType, lower);
          pushExact(idType, idVal.toUpperCase());
          if (!uuidFallbackCandidates.has(lookupKey)) {
            uuidFallbackCandidates.set(lookupKey, { idType, lower, lookupKey });
          }
        }
      }
      for (const directPid of lookup.directProfileIds) {
        directProfileIdSet.add(directPid);
      }
    }

    const recordIdentityMatch = (lookupKey: string, match: DbIdentityMatch) => {
      const prev = dbIdentityMatchByKey.get(lookupKey);
      if (!prev || compareIdentityMatches(match, prev) < 0) {
        dbIdentityMatchByKey.set(lookupKey, match);
      }
    };

    if (exactTypes.length > 0) {
      const idRes = await txDb.execute<{
        lookup_key: string;
        profile_id: string;
        priority: number;
        first_seen_at: Date | string;
      }>(
        sql`SELECT q.lookup_key, i.profile_id, i.priority, i.first_seen_at
            FROM unnest(
              ${sql.param(exactTypes)}::text[],
              ${sql.param(exactValues)}::text[],
              ${sql.param(exactLookupKeys)}::text[]
            ) AS q(id_type, id_value_norm, lookup_key)
            JOIN cdp_identities i
              ON i.workspace_id = ${workspaceId}::uuid
             AND i.id_type = q.id_type
             AND i.id_value_norm = q.id_value_norm
            ORDER BY i.priority ASC, i.first_seen_at ASC, i.profile_id ASC`,
      );
      for (const row of idRes.rows) {
        recordIdentityMatch(String(row.lookup_key), {
          profileId: canonicalUuid(String(row.profile_id)),
          priority: Number(row.priority),
          firstSeenAtMs: toEpochMs(row.first_seen_at),
        });
      }
    }

    // Legacy mixed-case UUID fallback: executed whenever any input record supplies a UUID customer_id/external_id,
    // preserving exact (priority, first_seen_at, profile_id) precedence across both exact PK index hits and
    // legacy mixed-case UUID rows (so a lower-priority exact email match never overrides a higher-priority UUID).
    if (uuidFallbackCandidates.size > 0) {
      const uuidList = [...uuidFallbackCandidates.values()];
      const fbRes = await txDb.execute<{
        lookup_key: string;
        profile_id: string;
        priority: number;
        first_seen_at: Date | string;
      }>(
        sql`SELECT q.lookup_key, i.profile_id, i.priority, i.first_seen_at
            FROM unnest(
              ${sql.param(uuidList.map((c) => c.idType))}::text[],
              ${sql.param(uuidList.map((c) => c.lower))}::text[],
              ${sql.param(uuidList.map((c) => c.lookupKey))}::text[]
            ) AS q(id_type, id_value_lower, lookup_key)
            JOIN cdp_identities i
              ON i.workspace_id = ${workspaceId}::uuid
             AND i.id_type = q.id_type
             AND (i.id_value_norm COLLATE public.archway_ci) = (q.id_value_lower COLLATE public.archway_ci)
            WHERE i.id_type IN ('customer_id', 'external_id')
              AND i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
            ORDER BY i.priority ASC, i.first_seen_at ASC, i.profile_id ASC`,
      );
      for (const row of fbRes.rows) {
        recordIdentityMatch(String(row.lookup_key), {
          profileId: canonicalUuid(String(row.profile_id)),
          priority: Number(row.priority),
          firstSeenAtMs: toEpochMs(row.first_seen_at),
        });
      }
    }

    const candidateProfileIds = new Set<string>(directProfileIdSet);
    for (const m of dbIdentityMatchByKey.values()) {
      candidateProfileIds.add(m.profileId);
    }

    if (candidateProfileIds.size > 0) {
      const candidateList = [...candidateProfileIds];
      const profRes = await txDb.execute<{
        profile_id: string;
        attributes: Record<string, unknown> | null;
        suppressed_at: Date | string | null;
        created_at: Date | string;
        updated_at: Date | string;
      }>(
        sql`SELECT profile_id, attributes, suppressed_at, created_at, updated_at
            FROM cdp_profiles
            WHERE workspace_id = ${workspaceId}::uuid
              AND profile_id = ANY(${sql.param(candidateList)}::uuid[])`,
      );

      const foundProfileIds = profRes.rows.map((r) => canonicalUuid(String(r.profile_id)));
      const liveWatermarkByProfile = new Map<
        string,
        { readonly liveMaxEffectiveUs: bigint | null; readonly liveMaxCreatedUs: bigint | null }
      >();

      if (foundProfileIds.length > 0) {
        const liveRes = await txDb.execute<{
          profile_id: string;
          live_max_effective_at: Date | string | null;
          live_max_created_at: Date | string | null;
        }>(
          sql`SELECT profile_id,
                     MAX(effective_at) AS live_max_effective_at,
                     MAX(created_at) AS live_max_created_at
              FROM cdp_events
              WHERE workspace_id = ${workspaceId}::uuid
                AND profile_id = ANY(${sql.param(foundProfileIds)}::uuid[])
                AND COALESCE(properties ->> 'backfill', 'false') <> 'true'
              GROUP BY profile_id`,
        );
        for (const row of liveRes.rows) {
          liveWatermarkByProfile.set(canonicalUuid(String(row.profile_id)), {
            liveMaxEffectiveUs: parseCanonicalTimestampUs(row.live_max_effective_at),
            liveMaxCreatedUs: parseCanonicalTimestampUs(row.live_max_created_at),
          });
        }
      }

      for (const row of profRes.rows) {
        const pid = canonicalUuid(String(row.profile_id));
        if (directProfileIdSet.has(pid)) {
          directProfileCreatedAtById.set(pid, toEpochMs(row.created_at));
        }
        allLockKeys.add(profileLockKey(workspaceId, pid));
        allTombstoneHashes.add(erasureHashOf(`profile:${pid}`));
        allTombstoneHashes.add(erasureHashOf(`uid:${pid}`));

        const attrs = row.attributes ?? {};
        const meta = readBackfillMeta(attrs);
        const liveWm = liveWatermarkByProfile.get(pid);
        const liveEventMaxUs = liveWm?.liveMaxEffectiveUs ?? null;
        const liveEventCreatedMaxUs = liveWm?.liveMaxCreatedUs ?? null;
        const profileUpdatedUs = parseCanonicalTimestampUs(row.updated_at);

        let effectiveWatermarkUs: bigint | null;
        if (!meta) {
          effectiveWatermarkUs = liveEventMaxUs ?? profileUpdatedUs;
        } else {
          const metaWatermarkUs = parseCanonicalTimestampUs(meta.source_updated_at);
          const metaWrittenUs = parseCanonicalTimestampUs(meta.written_at);
          const touchedExternallyAfterBackfill =
            profileUpdatedUs !== null && metaWrittenUs !== null && profileUpdatedUs > metaWrittenUs;
          const liveEventAfterBackfill =
            liveEventCreatedMaxUs !== null && metaWrittenUs !== null && liveEventCreatedMaxUs > metaWrittenUs;
          const externalWriteUs = touchedExternallyAfterBackfill
            ? (liveEventAfterBackfill ? liveEventMaxUs : profileUpdatedUs)
            : null;
          effectiveWatermarkUs = maxTimestampUs(metaWatermarkUs, liveEventMaxUs, externalWriteUs);
        }

        overlay.profilesById.set(pid, {
          profileId: pid,
          exists: true,
          deleted: row.suppressed_at !== null || meta?.deleted === true,
          watermarkUs: effectiveWatermarkUs,
          sourceSystem: meta?.source_system ?? (typeof attrs.source_system === "string" ? attrs.source_system : null),
          attributes: { ...attrs },
        });
      }
    }
  }

  // 4. Acquire all advisory erasure locks once (live mode), then batch-check all erasure tombstones once
  if (!dryRun && allLockKeys.size > 0) {
    await acquireErasureLocks(txDb, [...allLockKeys]);
  }
  const tombstonedHashes =
    allTombstoneHashes.size > 0
      ? await findErasureTombstones(txDb, workspaceId, [...allTombstoneHashes])
      : new Set<string>();

  return { overlay, dbIdentityMatchByKey, directProfileCreatedAtById, tombstonedHashes };
}

function buildCustomerAttributes(
  existingAttributes: Record<string, unknown>,
  previousSourceSystem: string | null,
  record: CanonicalCustomerRecord,
  parsedAddress: Record<string, unknown> | null,
  parsedPayload: Record<string, unknown> | null,
  watermarkIso: string | null,
  writtenAtIso: string,
  deleted: boolean,
): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(existingAttributes)) {
    if (!FORBIDDEN_ATTR_KEYS.has(k)) next[k] = v;
  }
  const sameSource = previousSourceSystem === null || previousSourceSystem === record.source_system;
  const assignField = (key: string, value: unknown) => {
    if (FORBIDDEN_ATTR_KEYS.has(key)) return;
    if (value !== null && value !== undefined) {
      next[key] = value;
    } else if (sameSource && value === null) {
      next[key] = null;
    }
  };

  assignField("first_name", record.first_name);
  assignField("last_name", record.last_name);
  assignField("accepts_email_marketing", record.accepts_email_marketing);
  assignField("accepts_sms_marketing", record.accepts_sms_marketing);
  assignField("orders_count", record.orders_count);
  assignField("total_spent_minor", record.total_spent_minor);
  if (record.total_spent_minor !== null) {
    next.ltv_minor = record.total_spent_minor;
  }
  const currency = normalizeCurrency(record.currency);
  assignField("currency", currency);
  assignField("tags", record.tags);
  assignField("default_address_json", parsedAddress);
  assignField("payload_json", parsedPayload);
  next.source_system = record.source_system;
  next.external_id = record.external_id;

  // Populate standard address columns recognized by DEFAULT_COMMERCE_SCHEMA_GRAPH when present.
  const country = stringField(parsedAddress, ["country_code", "country"]);
  const city = stringField(parsedAddress, ["city"]);
  const region = stringField(parsedAddress, ["province_code", "province", "region", "state"]);
  const postalCode = stringField(parsedAddress, ["zip", "postal_code", "postalCode"]);
  if (country) next.country = country;
  if (city) next.city = city;
  if (region) next.region = region;
  if (postalCode) next.postal_code = postalCode;

  next[BACKFILL_META_KEY] = {
    source_updated_at: watermarkIso,
    written_at: writtenAtIso,
    source_system: record.source_system,
    external_id: record.external_id,
    deleted,
  } satisfies BackfillProfileMeta;
  return next;
}

function queueIdentitiesAndEndpoints(
  queue: BatchWriteQueue,
  profileId: string,
  identities: readonly NormalizedIdentityKey[],
  email: string | null,
  phone: string | null,
  messageId: string,
  nowIso: string,
  activeEndpoints: boolean,
): void {
  for (const id of identities) {
    const key = `${id.idType}\0${id.idValueNorm}`;
    const existing = queue.identityUpserts.get(key);
    if (!existing) {
      queue.identityUpserts.set(key, {
        idType: id.idType,
        idValueNorm: id.idValueNorm,
        profileId,
        priority: id.priority,
        firstSeenAtIso: nowIso,
        lastSeenAtIso: nowIso,
        sourceEventId: messageId,
      });
    } else if (existing.profileId === profileId) {
      queue.identityUpserts.set(key, {
        ...existing,
        lastSeenAtIso: nowIso,
      });
    }
  }
  if (!activeEndpoints) return;

  const emailLower = email?.trim().toLowerCase();
  if (emailLower && emailLower.includes("@")) {
    const hash = sha256Hex(emailLower);
    const key = `email\0${hash}`;
    const existing = queue.endpointUpserts.get(key);
    if (!existing) {
      queue.endpointUpserts.set(key, {
        endpointId: randomUUID(),
        profileId,
        channel: "email",
        addressOrToken: emailLower,
        addressHash: hash,
        lastSeenAtIso: nowIso,
        createdAtIso: nowIso,
      });
    } else if (existing.profileId === profileId) {
      queue.endpointUpserts.set(key, {
        ...existing,
        lastSeenAtIso: nowIso,
      });
    }
  }

  const phoneTrimmed = phone?.trim();
  const phoneDigits = phoneTrimmed?.replace(/\D/g, "") ?? "";
  if (phoneTrimmed && phoneDigits.length >= 7) {
    const hash = sha256Hex(phoneDigits);
    const key = `sms\0${hash}`;
    const existing = queue.endpointUpserts.get(key);
    if (!existing) {
      queue.endpointUpserts.set(key, {
        endpointId: randomUUID(),
        profileId,
        channel: "sms",
        addressOrToken: phoneTrimmed,
        addressHash: hash,
        lastSeenAtIso: nowIso,
        createdAtIso: nowIso,
      });
    } else if (existing.profileId === profileId) {
      queue.endpointUpserts.set(key, {
        ...existing,
        lastSeenAtIso: nowIso,
      });
    }
  }
}

function queueProfileWrite(queue: BatchWriteQueue, op: ProfileWriteOp): void {
  const prev = queue.profileWrites.get(op.profileId);
  if (!prev) {
    queue.profileWrites.set(op.profileId, op);
    return;
  }
  if (op.kind === "stub") return;
  if (op.kind === "active") {
    queue.profileWrites.set(op.profileId, {
      ...op,
      createdAtIso: prev.createdAtIso,
    });
    return;
  }
  queue.profileWrites.set(op.profileId, {
    ...op,
    createdAtIso: prev.createdAtIso,
    mergeAttributes: false,
  });
}

function queueEventOp(queue: BatchWriteQueue, op: EventTableOp): void {
  const prev = queue.eventOps.get(op.eventId);
  if (op.kind === "update_deleted" && prev && (prev.kind === "upsert" || prev.kind === "insert_only")) {
    queue.eventOps.set(op.eventId, {
      kind: "upsert",
      eventId: op.eventId,
      eventName: "identify",
      type: "identify",
      occurredAtIso: op.occurredAtIso,
      consentScope: "unknown",
      payload: op.payload,
      personKeys: [],
    });
    return;
  }
  queue.eventOps.set(op.eventId, op);
}

function buildCanonicalEventEnvelope(input: {
  readonly workspaceId: string;
  readonly messageId: string;
  readonly type: "identify" | "track";
  readonly eventName: string;
  readonly segmentEvent?: string;
  readonly occurredAtIso: string;
  readonly userId: string | null;
  readonly traits: Record<string, unknown>;
  readonly properties: Record<string, unknown>;
  readonly consentScope: "marketing" | "analytics" | "unknown";
}): Record<string, unknown> {
  return {
    protocol_version: PROTOCOL_VERSION,
    event_id: input.messageId,
    messageId: input.messageId,
    type: input.type,
    event_name: input.eventName,
    ...(input.segmentEvent ? { segment_event: input.segmentEvent } : {}),
    occurred_at: input.occurredAtIso,
    tenant_id: input.workspaceId,
    source: "server",
    environment: "production",
    build: CANONICAL_MIGRATION_CONTRACT_VERSION,
    identity: { instance_id: null, session_id: null, user_id: input.userId },
    traits: input.traits,
    context: { click_ids: {} },
    // Structural fan-out suppression: even a later manual destination replay will filter this event.
    integrations: { All: false },
    consent: { scope: input.consentScope },
    properties: { backfill: true, ...input.properties },
  };
}

type RecordOutcome = "created" | "updated" | "skippedStale" | "skippedDeleted";

function isAnyTombstoned(tombstonedHashes: ReadonlySet<string>, hashes: readonly string[]): boolean {
  for (const h of hashes) {
    if (tombstonedHashes.has(h)) return true;
  }
  return false;
}

function isProfileTombstonedInMemory(tombstonedHashes: ReadonlySet<string>, profileId: string): boolean {
  const lower = canonicalUuid(profileId);
  return tombstonedHashes.has(erasureHashOf(`profile:${lower}`)) || tombstonedHashes.has(erasureHashOf(`uid:${lower}`));
}

function processCustomerRecordInMemory(
  workspaceId: string,
  sourceId: string | null,
  item: PreparedCanonicalRecord,
  record: CanonicalCustomerRecord,
  cdpEnabled: boolean,
  dryRun: boolean,
  nowIso: string,
  prefetch: BatchPrefetch,
  queue: BatchWriteQueue,
): RecordOutcome {
  const { messageId, pKeys, guards, lookup, lookupKeys } = item;
  const { overlay, tombstonedHashes } = prefetch;
  const updatedTs = parseOptionalTs(record.source_updated_at);
  const createdTs = parseOptionalTs(record.source_created_at);
  const incomingWatermarkUs = updatedTs?.epochUs ?? null;
  const effectiveTsIso = updatedTs?.iso ?? createdTs?.iso ?? nowIso;

  const parsedAddressRes = parseCanonicalJsonObject(record.default_address_json);
  const parsedPayloadRes = parseCanonicalJsonObject(record.payload_json);
  const parsedAddress = parsedAddressRes.ok ? parsedAddressRes.value : null;
  const parsedPayload = parsedPayloadRes.ok ? parsedPayloadRes.value : null;

  if (cdpEnabled) {
    const existing = lookup ? resolveCdpProfileInMemory(lookup, lookupKeys, prefetch) : null;

    if (
      isAnyTombstoned(tombstonedHashes, guards.tombstoneHashes) ||
      (existing && isProfileTombstonedInMemory(tombstonedHashes, existing.profileId))
    ) {
      return "skippedDeleted";
    }

    const identities = customerIdentitiesOf(record);
    const registerIdentityOverlay = (profileId: string) => {
      for (const key of lookupKeys) overlay.profileIdByIdentityKey.set(key, profileId);
      for (const id of identities) {
        const key = `${id.idType}:${(id.idType === "customer_id" || id.idType === "external_id") && UUID_RE.test(id.idValueNorm) ? canonicalUuid(id.idValueNorm) : id.idValueNorm}`;
        overlay.profileIdByIdentityKey.set(key, profileId);
      }
    };

    if (record.is_deleted) {
      if (existing) {
        if (!existing.deleted && isStrictlyOlder(incomingWatermarkUs, existing.watermarkUs)) {
          return "skippedStale";
        }
        const nextWatermarkUs = maxTimestampUs(existing.watermarkUs, incomingWatermarkUs);
        const nextWatermarkIso =
          incomingWatermarkUs !== null && (existing.watermarkUs === null || incomingWatermarkUs >= existing.watermarkUs)
            ? updatedTs!.iso
            : readBackfillMeta(existing.attributes)?.source_updated_at ?? null;
        const nextAttrs = {
          ...existing.attributes,
          [BACKFILL_META_KEY]: {
            source_updated_at: nextWatermarkIso,
            written_at: nowIso,
            source_system: record.source_system,
            external_id: record.external_id,
            deleted: true,
          } satisfies BackfillProfileMeta,
        };
        if (!dryRun && (!existing.deleted || isStrictlyNewer(incomingWatermarkUs, existing.watermarkUs))) {
          queueProfileWrite(queue, {
            kind: "tombstone",
            profileId: existing.profileId,
            attributes: nextAttrs,
            suppressedAtIso: effectiveTsIso,
            createdAtIso: effectiveTsIso,
            updatedAtIso: nowIso,
            mergeAttributes: false,
          });
          queue.suppressEndpointsProfileIds.add(existing.profileId);
          if (sourceId) {
            const deletedEnvelope = buildCanonicalEventEnvelope({
              workspaceId,
              messageId,
              type: "identify",
              eventName: "identify",
              occurredAtIso: effectiveTsIso,
              userId: null,
              traits: {},
              properties: {
                contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
                source_system: record.source_system,
                entity_type: "customer",
                external_id: record.external_id,
                canonical_message_id: messageId,
                source_updated_at: nextWatermarkIso,
                is_deleted: true,
              },
              consentScope: "unknown",
            });
            queueEventOp(queue, {
              kind: "update_deleted",
              eventId: messageId,
              occurredAtIso: effectiveTsIso,
              payload: deletedEnvelope,
            });
          }
        }
        existing.deleted = true;
        existing.watermarkUs = nextWatermarkUs;
        existing.attributes = nextAttrs;
        registerIdentityOverlay(existing.profileId);
        return "skippedDeleted";
      }

      // Brand-new soft-deleted customer: create suppressed tombstone profile so older non-deleted rows never resurrect it.
      const tombstoneProfileId = UUID_RE.test(record.external_id) ? canonicalUuid(record.external_id) : randomUUID();
      const tombstoneAttrs: Record<string, unknown> = {
        source_system: record.source_system,
        external_id: record.external_id,
        [BACKFILL_META_KEY]: {
          source_updated_at: updatedTs?.iso ?? null,
          written_at: nowIso,
          source_system: record.source_system,
          external_id: record.external_id,
          deleted: true,
        } satisfies BackfillProfileMeta,
      };
      if (!dryRun) {
        queueProfileWrite(queue, {
          kind: "tombstone",
          profileId: tombstoneProfileId,
          attributes: tombstoneAttrs,
          suppressedAtIso: effectiveTsIso,
          createdAtIso: effectiveTsIso,
          updatedAtIso: nowIso,
          mergeAttributes: true,
        });
        queueIdentitiesAndEndpoints(queue, tombstoneProfileId, identities, null, null, messageId, nowIso, false);
      }
      overlay.profilesById.set(tombstoneProfileId, {
        profileId: tombstoneProfileId,
        exists: true,
        deleted: true,
        watermarkUs: incomingWatermarkUs,
        sourceSystem: record.source_system,
        attributes: tombstoneAttrs,
      });
      registerIdentityOverlay(tombstoneProfileId);
      return "skippedDeleted";
    }

    // Active (is_deleted === false) customer record.
    if (existing) {
      if (existing.deleted) {
        return "skippedDeleted";
      }
      if (!isStrictlyNewer(incomingWatermarkUs, existing.watermarkUs)) {
        return "skippedStale";
      }
    }

    const isCreate = !existing;
    const targetProfileId = existing
      ? existing.profileId
      : UUID_RE.test(record.external_id)
        ? canonicalUuid(record.external_id)
        : randomUUID();
    const nextAttrs = buildCustomerAttributes(
      existing?.attributes ?? {},
      existing?.sourceSystem ?? null,
      record,
      parsedAddress,
      parsedPayload,
      updatedTs?.iso ?? null,
      nowIso,
      false,
    );

    const consentScope: "marketing" | "analytics" =
      record.accepts_email_marketing === true || record.accepts_sms_marketing === true ? "marketing" : "analytics";
    const traitsForEvent: Record<string, unknown> = {
      ...(record.email ? { email: record.email } : {}),
      ...(record.phone ? { phone: record.phone } : {}),
      ...(record.first_name ? { first_name: record.first_name } : {}),
      ...(record.last_name ? { last_name: record.last_name } : {}),
      ...(typeof nextAttrs.city === "string" ? { city: nextAttrs.city } : {}),
      ...(typeof nextAttrs.region === "string" ? { region: nextAttrs.region } : {}),
      ...(typeof nextAttrs.postal_code === "string" ? { postal_code: nextAttrs.postal_code } : {}),
      ...(typeof nextAttrs.country === "string" ? { country: nextAttrs.country } : {}),
    };
    const propsForEvent: Record<string, unknown> = {
      contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
      source_system: record.source_system,
      entity_type: "customer",
      external_id: record.external_id,
      canonical_message_id: messageId,
      source_updated_at: updatedTs?.iso ?? null,
      source_created_at: createdTs?.iso ?? null,
      is_deleted: false,
      accepts_email_marketing: record.accepts_email_marketing,
      accepts_sms_marketing: record.accepts_sms_marketing,
      orders_count: record.orders_count,
      total_spent_minor: record.total_spent_minor,
      currency: normalizeCurrency(record.currency),
      tags: record.tags,
      default_address_json: parsedAddress,
      payload_json: parsedPayload,
    };
    const envelope = buildCanonicalEventEnvelope({
      workspaceId,
      messageId,
      type: "identify",
      eventName: "identify",
      occurredAtIso: effectiveTsIso,
      userId: sanitizeIdentityId(record.external_id),
      traits: traitsForEvent,
      properties: propsForEvent,
      consentScope,
    });

    if (!dryRun) {
      queueProfileWrite(queue, {
        kind: "active",
        profileId: targetProfileId,
        attributes: nextAttrs,
        createdAtIso: createdTs?.iso ?? effectiveTsIso,
        updatedAtIso: nowIso,
      });
      queueIdentitiesAndEndpoints(
        queue,
        targetProfileId,
        identities,
        record.email,
        record.phone,
        messageId,
        nowIso,
        true,
      );

      const consentEvidence = JSON.stringify({
        canonical_message_id: messageId,
        source_system: record.source_system,
        source_updated_at: updatedTs?.iso ?? null,
      });
      if (record.accepts_email_marketing !== null) {
        queue.consentInserts.push({
          consentId: randomUUID(),
          profileId: targetProfileId,
          channel: "email",
          status: record.accepts_email_marketing ? "subscribed" : "unsubscribed",
          evidenceJson: consentEvidence,
          effectiveAtIso: effectiveTsIso,
        });
      }
      if (record.accepts_sms_marketing !== null) {
        queue.consentInserts.push({
          consentId: randomUUID(),
          profileId: targetProfileId,
          channel: "sms",
          status: record.accepts_sms_marketing ? "subscribed" : "unsubscribed",
          evidenceJson: consentEvidence,
          effectiveAtIso: effectiveTsIso,
        });
      }

      if (sourceId) {
        queueEventOp(queue, {
          kind: "upsert",
          eventId: messageId,
          eventName: "identify",
          type: "identify",
          occurredAtIso: effectiveTsIso,
          consentScope,
          payload: envelope,
          personKeys: pKeys,
        });
      }
    }

    const nextState: ProfileState = {
      profileId: targetProfileId,
      exists: true,
      deleted: false,
      watermarkUs: incomingWatermarkUs,
      sourceSystem: record.source_system,
      attributes: nextAttrs,
    };
    overlay.profilesById.set(targetProfileId, nextState);
    registerIdentityOverlay(targetProfileId);
    overlay.eventsByMessageId.set(messageId, { exists: true, deleted: false, watermarkUs: incomingWatermarkUs });
    return isCreate ? "created" : "updated";
  }

  // Core-only mode (cdpEnabled === false): track canonical customer state & watermarks in `events`.
  if (isAnyTombstoned(tombstonedHashes, guards.tombstoneHashes)) {
    return "skippedDeleted";
  }
  const existingEv = overlay.eventsByMessageId.get(messageId) ?? { exists: false, deleted: false, watermarkUs: null };

  if (record.is_deleted) {
    if (existingEv.exists && !existingEv.deleted && isStrictlyOlder(incomingWatermarkUs, existingEv.watermarkUs)) {
      return "skippedStale";
    }
    const nextWatermarkUs = maxTimestampUs(existingEv.watermarkUs, incomingWatermarkUs);
    if (!dryRun && sourceId && (!existingEv.exists || !existingEv.deleted || isStrictlyNewer(incomingWatermarkUs, existingEv.watermarkUs))) {
      const deletedEnvelope = buildCanonicalEventEnvelope({
        workspaceId,
        messageId,
        type: "identify",
        eventName: "identify",
        occurredAtIso: effectiveTsIso,
        userId: null,
        traits: {},
        properties: {
          contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
          source_system: record.source_system,
          entity_type: "customer",
          external_id: record.external_id,
          canonical_message_id: messageId,
          source_updated_at: updatedTs?.iso ?? null,
          is_deleted: true,
        },
        consentScope: "unknown",
      });
      queueEventOp(queue, {
        kind: "upsert",
        eventId: messageId,
        eventName: "identify",
        type: "identify",
        occurredAtIso: effectiveTsIso,
        consentScope: "unknown",
        payload: deletedEnvelope,
        personKeys: [],
      });
    }
    overlay.eventsByMessageId.set(messageId, { exists: true, deleted: true, watermarkUs: nextWatermarkUs });
    return "skippedDeleted";
  }

  if (existingEv.exists) {
    if (existingEv.deleted) return "skippedDeleted";
    if (!isStrictlyNewer(incomingWatermarkUs, existingEv.watermarkUs)) return "skippedStale";
  }

  const consentScope: "marketing" | "analytics" =
    record.accepts_email_marketing === true || record.accepts_sms_marketing === true ? "marketing" : "analytics";
  const envelope = buildCanonicalEventEnvelope({
    workspaceId,
    messageId,
    type: "identify",
    eventName: "identify",
    occurredAtIso: effectiveTsIso,
    userId: sanitizeIdentityId(record.external_id),
    traits: {
      ...(record.email ? { email: record.email } : {}),
      ...(record.phone ? { phone: record.phone } : {}),
      ...(record.first_name ? { first_name: record.first_name } : {}),
      ...(record.last_name ? { last_name: record.last_name } : {}),
    },
    properties: {
      contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
      source_system: record.source_system,
      entity_type: "customer",
      external_id: record.external_id,
      canonical_message_id: messageId,
      source_updated_at: updatedTs?.iso ?? null,
      source_created_at: createdTs?.iso ?? null,
      is_deleted: false,
      accepts_email_marketing: record.accepts_email_marketing,
      accepts_sms_marketing: record.accepts_sms_marketing,
      orders_count: record.orders_count,
      total_spent_minor: record.total_spent_minor,
      currency: normalizeCurrency(record.currency),
      tags: record.tags,
      default_address_json: parsedAddress,
      payload_json: parsedPayload,
    },
    consentScope,
  });

  if (!dryRun && sourceId) {
    queueEventOp(queue, {
      kind: "upsert",
      eventId: messageId,
      eventName: "identify",
      type: "identify",
      occurredAtIso: effectiveTsIso,
      consentScope,
      payload: envelope,
      personKeys: pKeys,
    });
  }
  const outcome: RecordOutcome = existingEv.exists ? "updated" : "created";
  overlay.eventsByMessageId.set(messageId, { exists: true, deleted: false, watermarkUs: incomingWatermarkUs });
  return outcome;
}

function processEventRecordInMemory(
  workspaceId: string,
  sourceId: string | null,
  item: PreparedCanonicalRecord,
  record: CanonicalEventRecord,
  cdpEnabled: boolean,
  dryRun: boolean,
  nowIso: string,
  prefetch: BatchPrefetch,
  queue: BatchWriteQueue,
): RecordOutcome {
  const { messageId, pKeys, guards, lookup, lookupKeys } = item;
  const { overlay, tombstonedHashes } = prefetch;
  const occurredTs = parseOptionalTs(record.occurred_at);
  const createdTs = parseOptionalTs(record.source_created_at);
  const updatedTs = parseOptionalTs(record.source_updated_at);
  const incomingWatermarkUs = updatedTs?.epochUs ?? occurredTs?.epochUs ?? createdTs?.epochUs ?? null;
  const effectiveTs = occurredTs ?? createdTs ?? updatedTs;
  const effectiveIso = effectiveTs?.iso ?? nowIso;

  const existingEv = overlay.eventsByMessageId.get(messageId) ?? { exists: false, deleted: false, watermarkUs: null };

  if (record.is_deleted) {
    if (existingEv.exists && !existingEv.deleted && isStrictlyOlder(incomingWatermarkUs, existingEv.watermarkUs)) {
      return "skippedStale";
    }
    if (!dryRun && existingEv.exists) {
      if (cdpEnabled) {
        queue.cdpEventOps.set(messageId, { kind: "delete", eventId: messageId });
      }
      if (sourceId) {
        queueEventOp(queue, { kind: "delete", eventId: messageId });
      }
    }
    overlay.eventsByMessageId.set(messageId, {
      exists: true,
      deleted: true,
      watermarkUs: maxTimestampUs(existingEv.watermarkUs, incomingWatermarkUs),
    });
    return "skippedDeleted";
  }

  let matchedProfile: ProfileState | null = null;
  if (cdpEnabled && record.person_external_id && lookup) {
    matchedProfile = resolveCdpProfileInMemory(lookup, lookupKeys, prefetch);
  }
  if (
    isAnyTombstoned(tombstonedHashes, guards.tombstoneHashes) ||
    (matchedProfile && isProfileTombstonedInMemory(tombstonedHashes, matchedProfile.profileId))
  ) {
    return "skippedDeleted";
  }

  if (existingEv.exists) {
    return existingEv.deleted ? "skippedDeleted" : "skippedStale";
  }

  const parsedPropsRes = parseCanonicalJsonObject(record.properties_json);
  const parsedProps = parsedPropsRes.ok ? parsedPropsRes.value : null;
  const parsedValRes = parseCanonicalNullableNumber(record.value_amount);
  const numericValue = parsedValRes.ok ? parsedValRes.value : null;
  const canonicalName = normalizeEventName(record.event_name);

  const eventProperties: Record<string, unknown> = {
    backfill: true,
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    source_system: record.source_system,
    entity_type: "event",
    external_id: record.external_id,
    canonical_message_id: messageId,
    event_name: record.event_name,
    source_event_name: record.event_name,
    metric_external_id: record.metric_external_id,
    person_external_id: record.person_external_id,
    campaign_external_id: record.campaign_external_id,
    flow_external_id: record.flow_external_id,
    flow_message_external_id: record.flow_message_external_id,
    occurred_at: occurredTs?.iso ?? null,
    source_created_at: createdTs?.iso ?? null,
    source_updated_at: updatedTs?.iso ?? null,
    value_amount: numericValue,
    ...(typeof record.value_amount === "string" ? { value_amount_raw: record.value_amount } : {}),
    properties_json: parsedProps,
  };

  const envelope = buildCanonicalEventEnvelope({
    workspaceId,
    messageId,
    type: "track",
    eventName: canonicalName,
    segmentEvent: record.event_name ?? undefined,
    occurredAtIso: effectiveIso,
    userId: sanitizeIdentityId(record.person_external_id),
    traits: {},
    properties: eventProperties,
    consentScope: record.person_external_id ? "analytics" : "unknown",
  });

  if (!dryRun) {
    if (sourceId) {
      queueEventOp(queue, {
        kind: "insert_only",
        eventId: messageId,
        eventName: canonicalName,
        type: "track",
        occurredAtIso: effectiveIso,
        consentScope: record.person_external_id ? "analytics" : "unknown",
        payload: envelope,
        personKeys: pKeys,
      });
    }

    if (cdpEnabled) {
      let profileId: string;
      if (matchedProfile) {
        profileId = matchedProfile.profileId;
      } else if (record.person_external_id) {
        profileId = UUID_RE.test(record.person_external_id)
          ? canonicalUuid(record.person_external_id)
          : randomUUID();
        const stubAttrs: Record<string, unknown> = {
          source_system: record.source_system,
          external_id: record.person_external_id,
          [BACKFILL_META_KEY]: {
            source_updated_at: null,
            written_at: nowIso,
            source_system: record.source_system,
            external_id: record.person_external_id,
            deleted: false,
          } satisfies BackfillProfileMeta,
        };
        queueProfileWrite(queue, {
          kind: "stub",
          profileId,
          attributes: stubAttrs,
          createdAtIso: effectiveIso,
          updatedAtIso: nowIso,
        });
        const namespaced = `${record.source_system}:${record.person_external_id}`;
        queueIdentitiesAndEndpoints(
          queue,
          profileId,
          [{ idType: "external_id", idValueNorm: namespaced, priority: 35 }],
          null,
          null,
          messageId,
          nowIso,
          false,
        );
        overlay.profilesById.set(profileId, {
          profileId,
          exists: true,
          deleted: false,
          watermarkUs: null,
          sourceSystem: record.source_system,
          attributes: stubAttrs,
        });
        for (const k of lookupKeys) overlay.profileIdByIdentityKey.set(k, profileId);
      } else {
        profileId = deterministicUuid(`canonical:unattributed:${workspaceId}:${messageId}`);
      }

      const erasureHashes = [...new Set([...pKeys.map(erasureHashOf), erasureHashOf(`profile:${profileId}`)])];
      queue.cdpEventOps.set(messageId, {
        kind: "insert_only",
        eventId: messageId,
        profileId,
        eventName: canonicalName,
        effectiveAtIso: effectiveIso,
        properties: eventProperties,
        erasureHashes,
      });
    }
  } else if (cdpEnabled && !matchedProfile && record.person_external_id) {
    const stubId = deterministicUuid(`dryrun:profile:${workspaceId}:${record.source_system}:${record.person_external_id}`);
    overlay.profilesById.set(stubId, {
      profileId: stubId,
      exists: true,
      deleted: false,
      watermarkUs: null,
      sourceSystem: record.source_system,
      attributes: {},
    });
    for (const k of lookupKeys) overlay.profileIdByIdentityKey.set(k, stubId);
  }

  overlay.eventsByMessageId.set(messageId, { exists: true, deleted: false, watermarkUs: incomingWatermarkUs });
  return "created";
}

function processOrderRecordInMemory(
  workspaceId: string,
  sourceId: string | null,
  item: PreparedCanonicalRecord,
  record: CanonicalOrderRecord,
  cdpEnabled: boolean,
  dryRun: boolean,
  nowIso: string,
  prefetch: BatchPrefetch,
  queue: BatchWriteQueue,
): RecordOutcome {
  const { messageId, pKeys, guards, lookup, lookupKeys } = item;
  const { overlay, tombstonedHashes } = prefetch;
  const updatedTs = parseOptionalTs(record.source_updated_at);
  const createdTs = parseOptionalTs(record.source_created_at);
  const cancelledTs = parseOptionalTs(record.cancelled_at);
  const closedTs = parseOptionalTs(record.closed_at);
  const incomingWatermarkUs = updatedTs?.epochUs ?? null;
  const effectiveTs = createdTs ?? updatedTs;
  const effectiveIso = effectiveTs?.iso ?? nowIso;

  const existingEv = overlay.eventsByMessageId.get(messageId) ?? { exists: false, deleted: false, watermarkUs: null };

  if (record.is_deleted) {
    if (existingEv.exists && !existingEv.deleted && isStrictlyOlder(incomingWatermarkUs, existingEv.watermarkUs)) {
      return "skippedStale";
    }
    if (!dryRun && existingEv.exists) {
      if (cdpEnabled) {
        queue.cdpEventOps.set(messageId, { kind: "delete", eventId: messageId });
        queue.commerceOrderOps.set(record.external_id, { kind: "delete", orderId: record.external_id });
      }
      if (sourceId) {
        queueEventOp(queue, { kind: "delete", eventId: messageId });
      }
    }
    overlay.eventsByMessageId.set(messageId, {
      exists: true,
      deleted: true,
      watermarkUs: maxTimestampUs(existingEv.watermarkUs, incomingWatermarkUs),
    });
    return "skippedDeleted";
  }

  let matchedProfile: ProfileState | null = null;
  if (cdpEnabled && (record.customer_external_id || record.email) && lookup) {
    matchedProfile = resolveCdpProfileInMemory(lookup, lookupKeys, prefetch);
  }
  if (
    isAnyTombstoned(tombstonedHashes, guards.tombstoneHashes) ||
    (matchedProfile && isProfileTombstonedInMemory(tombstonedHashes, matchedProfile.profileId))
  ) {
    return "skippedDeleted";
  }

  if (existingEv.exists) {
    if (existingEv.deleted) return "skippedDeleted";
    if (!isStrictlyNewer(incomingWatermarkUs, existingEv.watermarkUs)) {
      return "skippedStale";
    }
  }

  const parsedPayloadRes = parseCanonicalJsonObject(record.payload_json);
  const parsedPayload = parsedPayloadRes.ok ? parsedPayloadRes.value : null;
  const currency = normalizeCurrency(record.currency);
  const orderTotalMinor = record.total_minor ?? record.subtotal_minor ?? 0;
  const orderStatus = record.cancelled_at
    ? "cancelled"
    : record.financial_status?.trim() || "paid";

  const orderProperties: Record<string, unknown> = {
    backfill: true,
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    source_system: record.source_system,
    entity_type: "order",
    external_id: record.external_id,
    canonical_message_id: messageId,
    canonical_event_name: "Order Completed",
    order_id: record.external_id,
    order_number: record.order_number,
    order_name: record.order_name,
    customer_external_id: record.customer_external_id,
    currency: currency ?? "USD",
    subtotal_minor: record.subtotal_minor,
    tax_minor: record.tax_minor,
    shipping_minor: record.shipping_minor,
    discount_minor: record.discount_minor,
    total_minor: record.total_minor,
    order_total_minor: record.total_minor,
    value_minor: orderTotalMinor,
    financial_status: record.financial_status,
    fulfillment_status: record.fulfillment_status,
    cancelled_at: cancelledTs?.iso ?? null,
    closed_at: closedTs?.iso ?? null,
    source_created_at: createdTs?.iso ?? null,
    source_updated_at: updatedTs?.iso ?? null,
    tags: record.tags,
    note: record.note,
    payload_json: parsedPayload,
  };

  const envelope = buildCanonicalEventEnvelope({
    workspaceId,
    messageId,
    type: "track",
    eventName: "purchase",
    segmentEvent: "Order Completed",
    occurredAtIso: effectiveIso,
    userId: sanitizeIdentityId(record.customer_external_id),
    traits: record.email ? { email: record.email } : {},
    properties: orderProperties,
    consentScope: record.customer_external_id || record.email ? "analytics" : "unknown",
  });

  if (!dryRun) {
    if (sourceId) {
      queueEventOp(queue, {
        kind: "upsert",
        eventId: messageId,
        eventName: "purchase",
        type: "track",
        occurredAtIso: effectiveIso,
        consentScope: record.customer_external_id || record.email ? "analytics" : "unknown",
        payload: envelope,
        personKeys: pKeys,
      });
    }

    if (cdpEnabled) {
      let profileId: string;
      if (matchedProfile) {
        profileId = matchedProfile.profileId;
      } else if (record.customer_external_id || record.email) {
        profileId =
          record.customer_external_id && UUID_RE.test(record.customer_external_id)
            ? canonicalUuid(record.customer_external_id)
            : randomUUID();
        const stubAttrs: Record<string, unknown> = {
          source_system: record.source_system,
          ...(record.customer_external_id ? { external_id: record.customer_external_id } : {}),
          [BACKFILL_META_KEY]: {
            source_updated_at: null,
            written_at: nowIso,
            source_system: record.source_system,
            external_id: record.customer_external_id ?? "",
            deleted: false,
          } satisfies BackfillProfileMeta,
        };
        queueProfileWrite(queue, {
          kind: "stub",
          profileId,
          attributes: stubAttrs,
          createdAtIso: effectiveIso,
          updatedAtIso: nowIso,
        });
        const stubIds = extractNormalizedIdentities({
          customerId: record.customer_external_id,
          email: record.email,
          externalId: record.customer_external_id ? `${record.source_system}:${record.customer_external_id}` : null,
        });
        queueIdentitiesAndEndpoints(queue, profileId, stubIds, record.email, null, messageId, nowIso, true);
        overlay.profilesById.set(profileId, {
          profileId,
          exists: true,
          deleted: false,
          watermarkUs: null,
          sourceSystem: record.source_system,
          attributes: stubAttrs,
        });
        for (const k of lookupKeys) overlay.profileIdByIdentityKey.set(k, profileId);
      } else {
        profileId = deterministicUuid(`canonical:unattributed:${workspaceId}:${messageId}`);
      }

      const erasureHashes = [...new Set([...pKeys.map(erasureHashOf), erasureHashOf(`profile:${profileId}`)])];
      queue.cdpEventOps.set(messageId, {
        kind: "upsert",
        eventId: messageId,
        profileId,
        eventName: "purchase",
        effectiveAtIso: effectiveIso,
        properties: orderProperties,
        erasureHashes,
      });

      queue.commerceOrderOps.set(record.external_id, {
        kind: existingEv.exists ? "upsert" : "insert_only",
        orderId: record.external_id,
        profileId,
        totalMinor: orderTotalMinor,
        currency: currency ?? "USD",
        status: orderStatus,
        createdAtIso: effectiveIso,
      });
    }
  } else if (cdpEnabled && !matchedProfile && (record.customer_external_id || record.email)) {
    const stubId = deterministicUuid(
      `dryrun:profile:${workspaceId}:${record.source_system}:${record.customer_external_id ?? record.email ?? record.external_id}`,
    );
    overlay.profilesById.set(stubId, {
      profileId: stubId,
      exists: true,
      deleted: false,
      watermarkUs: null,
      sourceSystem: record.source_system,
      attributes: {},
    });
    for (const k of lookupKeys) overlay.profileIdByIdentityKey.set(k, stubId);
  }

  const outcome: RecordOutcome = existingEv.exists ? "updated" : "created";
  overlay.eventsByMessageId.set(messageId, { exists: true, deleted: false, watermarkUs: incomingWatermarkUs });
  return outcome;
}

async function flushCanonicalBatchWrites(
  txDb: Db,
  workspaceId: string,
  sourceId: string | null,
  cdpEnabled: boolean,
  nowIso: string,
  queue: BatchWriteQueue,
): Promise<void> {
  if (cdpEnabled) {
    // 1. Flush cdp_profiles (disjoint sets by profileId: stub -> active -> tombstone)
    const stubProfiles: Extract<ProfileWriteOp, { kind: "stub" }>[] = [];
    const activeProfiles: Extract<ProfileWriteOp, { kind: "active" }>[] = [];
    const tombstoneProfiles: Extract<ProfileWriteOp, { kind: "tombstone" }>[] = [];
    for (const op of queue.profileWrites.values()) {
      if (op.kind === "stub") stubProfiles.push(op);
      else if (op.kind === "active") activeProfiles.push(op);
      else tombstoneProfiles.push(op);
    }

    if (stubProfiles.length > 0) {
      await txDb.execute(
        sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, created_at, updated_at)
            SELECT ${workspaceId}::uuid, u.profile_id, u.attributes::jsonb, u.created_at::timestamptz, u.updated_at::timestamptz
            FROM unnest(
              ${sql.param(stubProfiles.map((p) => p.profileId))}::uuid[],
              ${sql.param(stubProfiles.map((p) => JSON.stringify(p.attributes)))}::text[],
              ${sql.param(stubProfiles.map((p) => p.createdAtIso))}::text[],
              ${sql.param(stubProfiles.map((p) => p.updatedAtIso))}::text[]
            ) AS u(profile_id, attributes, created_at, updated_at)
            ON CONFLICT (workspace_id, profile_id) DO NOTHING`,
      );
    }

    if (activeProfiles.length > 0) {
      await txDb.execute(
        sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, created_at, updated_at)
            SELECT ${workspaceId}::uuid, u.profile_id, u.attributes::jsonb, u.created_at::timestamptz, u.updated_at::timestamptz
            FROM unnest(
              ${sql.param(activeProfiles.map((p) => p.profileId))}::uuid[],
              ${sql.param(activeProfiles.map((p) => JSON.stringify(p.attributes)))}::text[],
              ${sql.param(activeProfiles.map((p) => p.createdAtIso))}::text[],
              ${sql.param(activeProfiles.map((p) => p.updatedAtIso))}::text[]
            ) AS u(profile_id, attributes, created_at, updated_at)
            ON CONFLICT (workspace_id, profile_id) DO UPDATE
            SET attributes = EXCLUDED.attributes,
                updated_at = EXCLUDED.updated_at`,
      );
    }

    if (tombstoneProfiles.length > 0) {
      const replaceTombstones = tombstoneProfiles.filter((p) => !p.mergeAttributes);
      const mergeTombstones = tombstoneProfiles.filter((p) => p.mergeAttributes);
      if (replaceTombstones.length > 0) {
        await txDb.execute(
          sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, suppressed_at, created_at, updated_at)
              SELECT ${workspaceId}::uuid, u.profile_id, u.attributes::jsonb, u.suppressed_at::timestamptz, u.created_at::timestamptz, u.updated_at::timestamptz
              FROM unnest(
                ${sql.param(replaceTombstones.map((p) => p.profileId))}::uuid[],
                ${sql.param(replaceTombstones.map((p) => JSON.stringify(p.attributes)))}::text[],
                ${sql.param(replaceTombstones.map((p) => p.suppressedAtIso))}::text[],
                ${sql.param(replaceTombstones.map((p) => p.createdAtIso))}::text[],
                ${sql.param(replaceTombstones.map((p) => p.updatedAtIso))}::text[]
              ) AS u(profile_id, attributes, suppressed_at, created_at, updated_at)
              ON CONFLICT (workspace_id, profile_id) DO UPDATE
              SET suppressed_at = COALESCE(cdp_profiles.suppressed_at, EXCLUDED.suppressed_at),
                  attributes = EXCLUDED.attributes,
                  updated_at = EXCLUDED.updated_at`,
        );
      }
      if (mergeTombstones.length > 0) {
        await txDb.execute(
          sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, suppressed_at, created_at, updated_at)
              SELECT ${workspaceId}::uuid, u.profile_id, u.attributes::jsonb, u.suppressed_at::timestamptz, u.created_at::timestamptz, u.updated_at::timestamptz
              FROM unnest(
                ${sql.param(mergeTombstones.map((p) => p.profileId))}::uuid[],
                ${sql.param(mergeTombstones.map((p) => JSON.stringify(p.attributes)))}::text[],
                ${sql.param(mergeTombstones.map((p) => p.suppressedAtIso))}::text[],
                ${sql.param(mergeTombstones.map((p) => p.createdAtIso))}::text[],
                ${sql.param(mergeTombstones.map((p) => p.updatedAtIso))}::text[]
              ) AS u(profile_id, attributes, suppressed_at, created_at, updated_at)
              ON CONFLICT (workspace_id, profile_id) DO UPDATE
              SET suppressed_at = COALESCE(cdp_profiles.suppressed_at, EXCLUDED.suppressed_at),
                  attributes = cdp_profiles.attributes || EXCLUDED.attributes,
                  updated_at = EXCLUDED.updated_at`,
        );
      }
    }

    // 2. Flush cdp_identities via UNNEST
    if (queue.identityUpserts.size > 0) {
      const rows = [...queue.identityUpserts.values()];
      await txDb.execute(
        sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority, first_seen_at, last_seen_at, source_event_id)
            SELECT ${workspaceId}::uuid, u.id_type, u.id_value_norm, u.profile_id, u.priority, u.first_seen_at::timestamptz, u.last_seen_at::timestamptz, u.source_event_id
            FROM unnest(
              ${sql.param(rows.map((r) => r.idType))}::text[],
              ${sql.param(rows.map((r) => r.idValueNorm))}::text[],
              ${sql.param(rows.map((r) => r.profileId))}::uuid[],
              ${sql.param(rows.map((r) => r.priority))}::smallint[],
              ${sql.param(rows.map((r) => r.firstSeenAtIso))}::text[],
              ${sql.param(rows.map((r) => r.lastSeenAtIso))}::text[],
              ${sql.param(rows.map((r) => r.sourceEventId))}::text[]
            ) AS u(id_type, id_value_norm, profile_id, priority, first_seen_at, last_seen_at, source_event_id)
            ON CONFLICT (workspace_id, id_type, id_value_norm) DO UPDATE
            SET last_seen_at = EXCLUDED.last_seen_at
            WHERE cdp_identities.profile_id = EXCLUDED.profile_id`,
      );
    }

    // 3. Flush cdp_channel_endpoints upserts, then suppress endpoints for soft-deleted profiles
    if (queue.endpointUpserts.size > 0) {
      const rows = [...queue.endpointUpserts.values()];
      await txDb.execute(
        sql`INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at, created_at)
            SELECT ${workspaceId}::uuid, u.endpoint_id, u.profile_id, u.channel, u.address_or_token, u.address_hash, 'active', u.last_seen_at::timestamptz, u.created_at::timestamptz
            FROM unnest(
              ${sql.param(rows.map((r) => r.endpointId))}::uuid[],
              ${sql.param(rows.map((r) => r.profileId))}::uuid[],
              ${sql.param(rows.map((r) => r.channel))}::text[],
              ${sql.param(rows.map((r) => r.addressOrToken))}::text[],
              ${sql.param(rows.map((r) => r.addressHash))}::text[],
              ${sql.param(rows.map((r) => r.lastSeenAtIso))}::text[],
              ${sql.param(rows.map((r) => r.createdAtIso))}::text[]
            ) AS u(endpoint_id, profile_id, channel, address_or_token, address_hash, last_seen_at, created_at)
            ON CONFLICT (workspace_id, channel, address_hash) DO UPDATE
            SET last_seen_at = EXCLUDED.last_seen_at
            WHERE cdp_channel_endpoints.profile_id = EXCLUDED.profile_id`,
      );
    }

    if (queue.suppressEndpointsProfileIds.size > 0) {
      await txDb.execute(
        sql`UPDATE cdp_channel_endpoints
            SET status = 'suppressed', last_seen_at = ${nowIso}::timestamptz
            WHERE workspace_id = ${workspaceId}::uuid
              AND profile_id = ANY(${sql.param([...queue.suppressEndpointsProfileIds])}::uuid[])
              AND status = 'active'`,
      );
    }

    // 4. Flush cdp_consent_ledger inserts
    if (queue.consentInserts.length > 0) {
      const rows = queue.consentInserts;
      await txDb.execute(
        sql`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, evidence, effective_at)
            SELECT u.consent_id, ${workspaceId}::uuid, u.profile_id, u.channel, 'marketing', u.status, 'canonical_backfill', u.evidence::jsonb, u.effective_at::timestamptz
            FROM unnest(
              ${sql.param(rows.map((r) => r.consentId))}::uuid[],
              ${sql.param(rows.map((r) => r.profileId))}::uuid[],
              ${sql.param(rows.map((r) => r.channel))}::text[],
              ${sql.param(rows.map((r) => r.status))}::text[],
              ${sql.param(rows.map((r) => r.evidenceJson))}::text[],
              ${sql.param(rows.map((r) => r.effectiveAtIso))}::text[]
            ) AS u(consent_id, profile_id, channel, status, evidence, effective_at)`,
      );
    }
  }

  // 5. Flush events table (disjoint sets by eventId: delete -> insert_only -> upsert -> update_deleted)
  if (sourceId && queue.eventOps.size > 0) {
    const deleteIds: string[] = [];
    const insertOnlyEvents: Extract<EventTableOp, { kind: "insert_only" | "upsert" }>[] = [];
    const upsertEvents: Extract<EventTableOp, { kind: "insert_only" | "upsert" }>[] = [];
    const updateDeletedEvents: Extract<EventTableOp, { kind: "update_deleted" }>[] = [];

    for (const op of queue.eventOps.values()) {
      if (op.kind === "delete") deleteIds.push(op.eventId);
      else if (op.kind === "insert_only") insertOnlyEvents.push(op);
      else if (op.kind === "upsert") upsertEvents.push(op);
      else if (op.kind === "update_deleted") updateDeletedEvents.push(op);
    }

    if (deleteIds.length > 0) {
      await txDb.execute(
        sql`DELETE FROM events
            WHERE source_id = ${sourceId}::uuid
              AND event_id = ANY(${sql.param(deleteIds)}::text[])`,
      );
    }

    if (insertOnlyEvents.length > 0) {
      await txDb.execute(
        sql`INSERT INTO events (workspace_id, source_id, event_id, event_name, type, occurred_at, received_at, trust, consent_scope, consent_stated, payload, person_keys)
            SELECT ${workspaceId}::uuid, ${sourceId}::uuid, u.event_id, u.event_name, u.type, u.occurred_at::timestamptz, ${nowIso}::timestamptz, 2, u.consent_scope, false, u.payload::jsonb,
                   ARRAY(SELECT jsonb_array_elements_text(u.person_keys_json::jsonb))
            FROM unnest(
              ${sql.param(insertOnlyEvents.map((r) => r.eventId))}::text[],
              ${sql.param(insertOnlyEvents.map((r) => r.eventName))}::text[],
              ${sql.param(insertOnlyEvents.map((r) => r.type))}::text[],
              ${sql.param(insertOnlyEvents.map((r) => r.occurredAtIso))}::text[],
              ${sql.param(insertOnlyEvents.map((r) => r.consentScope))}::text[],
              ${sql.param(insertOnlyEvents.map((r) => JSON.stringify(r.payload)))}::text[],
              ${sql.param(insertOnlyEvents.map((r) => JSON.stringify(r.personKeys)))}::text[]
            ) AS u(event_id, event_name, type, occurred_at, consent_scope, payload, person_keys_json)
            ON CONFLICT (source_id, event_id) DO NOTHING`,
      );
    }

    if (upsertEvents.length > 0) {
      await txDb.execute(
        sql`INSERT INTO events (workspace_id, source_id, event_id, event_name, type, occurred_at, received_at, trust, consent_scope, consent_stated, payload, person_keys)
            SELECT ${workspaceId}::uuid, ${sourceId}::uuid, u.event_id, u.event_name, u.type, u.occurred_at::timestamptz, ${nowIso}::timestamptz, 2, u.consent_scope, false, u.payload::jsonb,
                   ARRAY(SELECT jsonb_array_elements_text(u.person_keys_json::jsonb))
            FROM unnest(
              ${sql.param(upsertEvents.map((r) => r.eventId))}::text[],
              ${sql.param(upsertEvents.map((r) => r.eventName))}::text[],
              ${sql.param(upsertEvents.map((r) => r.type))}::text[],
              ${sql.param(upsertEvents.map((r) => r.occurredAtIso))}::text[],
              ${sql.param(upsertEvents.map((r) => r.consentScope))}::text[],
              ${sql.param(upsertEvents.map((r) => JSON.stringify(r.payload)))}::text[],
              ${sql.param(upsertEvents.map((r) => JSON.stringify(r.personKeys)))}::text[]
            ) AS u(event_id, event_name, type, occurred_at, consent_scope, payload, person_keys_json)
            ON CONFLICT (source_id, event_id) DO UPDATE
            SET occurred_at = EXCLUDED.occurred_at,
                received_at = EXCLUDED.received_at,
                consent_scope = EXCLUDED.consent_scope,
                payload = EXCLUDED.payload,
                person_keys = EXCLUDED.person_keys`,
      );
    }

    if (updateDeletedEvents.length > 0) {
      await txDb.execute(
        sql`UPDATE events AS e
            SET occurred_at = u.occurred_at::timestamptz,
                received_at = ${nowIso}::timestamptz,
                payload = u.payload::jsonb,
                person_keys = '{}'::text[]
            FROM unnest(
              ${sql.param(updateDeletedEvents.map((r) => r.eventId))}::text[],
              ${sql.param(updateDeletedEvents.map((r) => r.occurredAtIso))}::text[],
              ${sql.param(updateDeletedEvents.map((r) => JSON.stringify(r.payload)))}::text[]
            ) AS u(event_id, occurred_at, payload)
            WHERE e.source_id = ${sourceId}::uuid
              AND e.event_id = u.event_id`,
      );
    }
  }

  if (cdpEnabled) {
    // 6. Flush cdp_events (disjoint sets by eventId: delete -> insert_only -> upsert)
    if (queue.cdpEventOps.size > 0) {
      const deleteIds: string[] = [];
      const insertOnlyCdpEvents: Extract<CdpEventOp, { kind: "insert_only" | "upsert" }>[] = [];
      const upsertCdpEvents: Extract<CdpEventOp, { kind: "insert_only" | "upsert" }>[] = [];

      for (const op of queue.cdpEventOps.values()) {
        if (op.kind === "delete") deleteIds.push(op.eventId);
        else if (op.kind === "insert_only") insertOnlyCdpEvents.push(op);
        else upsertCdpEvents.push(op);
      }

      if (deleteIds.length > 0) {
        await txDb.execute(
          sql`DELETE FROM cdp_events
              WHERE workspace_id = ${workspaceId}::uuid
                AND event_id = ANY(${sql.param(deleteIds)}::text[])`,
        );
      }

      if (insertOnlyCdpEvents.length > 0) {
        await txDb.execute(
          sql`INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties, created_at, erasure_hashes, source_trust)
              SELECT ${workspaceId}::uuid, u.event_id, u.profile_id, u.event_name, u.effective_at::timestamptz, u.properties::jsonb, ${nowIso}::timestamptz,
                     ARRAY(SELECT jsonb_array_elements_text(u.erasure_hashes_json::jsonb)), 2
              FROM unnest(
                ${sql.param(insertOnlyCdpEvents.map((r) => r.eventId))}::text[],
                ${sql.param(insertOnlyCdpEvents.map((r) => r.profileId))}::uuid[],
                ${sql.param(insertOnlyCdpEvents.map((r) => r.eventName))}::text[],
                ${sql.param(insertOnlyCdpEvents.map((r) => r.effectiveAtIso))}::text[],
                ${sql.param(insertOnlyCdpEvents.map((r) => JSON.stringify(r.properties)))}::text[],
                ${sql.param(insertOnlyCdpEvents.map((r) => JSON.stringify(r.erasureHashes)))}::text[]
              ) AS u(event_id, profile_id, event_name, effective_at, properties, erasure_hashes_json)
              ON CONFLICT (workspace_id, event_id) DO NOTHING`,
        );
      }

      if (upsertCdpEvents.length > 0) {
        await txDb.execute(
          sql`INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties, created_at, erasure_hashes, source_trust)
              SELECT ${workspaceId}::uuid, u.event_id, u.profile_id, u.event_name, u.effective_at::timestamptz, u.properties::jsonb, ${nowIso}::timestamptz,
                     ARRAY(SELECT jsonb_array_elements_text(u.erasure_hashes_json::jsonb)), 2
              FROM unnest(
                ${sql.param(upsertCdpEvents.map((r) => r.eventId))}::text[],
                ${sql.param(upsertCdpEvents.map((r) => r.profileId))}::uuid[],
                ${sql.param(upsertCdpEvents.map((r) => r.eventName))}::text[],
                ${sql.param(upsertCdpEvents.map((r) => r.effectiveAtIso))}::text[],
                ${sql.param(upsertCdpEvents.map((r) => JSON.stringify(r.properties)))}::text[],
                ${sql.param(upsertCdpEvents.map((r) => JSON.stringify(r.erasureHashes)))}::text[]
              ) AS u(event_id, profile_id, event_name, effective_at, properties, erasure_hashes_json)
              ON CONFLICT (workspace_id, event_id) DO UPDATE
              SET effective_at = EXCLUDED.effective_at,
                  properties = EXCLUDED.properties,
                  erasure_hashes = EXCLUDED.erasure_hashes`,
        );
      }
    }

    // 7. Flush commerce_orders (disjoint sets by orderId: delete -> insert_only -> upsert)
    if (queue.commerceOrderOps.size > 0) {
      const deleteOrderIds: string[] = [];
      const insertOnlyOrders: Extract<CommerceOrderOp, { kind: "insert_only" | "upsert" }>[] = [];
      const upsertOrders: Extract<CommerceOrderOp, { kind: "insert_only" | "upsert" }>[] = [];

      for (const op of queue.commerceOrderOps.values()) {
        if (op.kind === "delete") deleteOrderIds.push(op.orderId);
        else if (op.kind === "insert_only") insertOnlyOrders.push(op);
        else upsertOrders.push(op);
      }

      if (deleteOrderIds.length > 0) {
        await txDb.execute(
          sql`DELETE FROM commerce_orders
              WHERE workspace_id = ${workspaceId}::uuid
                AND order_id = ANY(${sql.param(deleteOrderIds)}::text[])`,
        );
      }

      if (insertOnlyOrders.length > 0) {
        // First-time canonical backfill insert must never overwrite a newer live Fast-Start commerce_orders row.
        await txDb.execute(
          sql`INSERT INTO commerce_orders (workspace_id, order_id, profile_id, total_minor, currency, status, created_at)
              SELECT ${workspaceId}::uuid, u.order_id, u.profile_id, u.total_minor, u.currency, u.status, u.created_at::timestamptz
              FROM unnest(
                ${sql.param(insertOnlyOrders.map((r) => r.orderId))}::text[],
                ${sql.param(insertOnlyOrders.map((r) => r.profileId))}::uuid[],
                ${sql.param(insertOnlyOrders.map((r) => r.totalMinor))}::bigint[],
                ${sql.param(insertOnlyOrders.map((r) => r.currency))}::text[],
                ${sql.param(insertOnlyOrders.map((r) => r.status))}::text[],
                ${sql.param(insertOnlyOrders.map((r) => r.createdAtIso))}::text[]
              ) AS u(order_id, profile_id, total_minor, currency, status, created_at)
              ON CONFLICT (workspace_id, order_id) DO NOTHING`,
        );
      }

      if (upsertOrders.length > 0) {
        await txDb.execute(
          sql`INSERT INTO commerce_orders (workspace_id, order_id, profile_id, total_minor, currency, status, created_at)
              SELECT ${workspaceId}::uuid, u.order_id, u.profile_id, u.total_minor, u.currency, u.status, u.created_at::timestamptz
              FROM unnest(
                ${sql.param(upsertOrders.map((r) => r.orderId))}::text[],
                ${sql.param(upsertOrders.map((r) => r.profileId))}::uuid[],
                ${sql.param(upsertOrders.map((r) => r.totalMinor))}::bigint[],
                ${sql.param(upsertOrders.map((r) => r.currency))}::text[],
                ${sql.param(upsertOrders.map((r) => r.status))}::text[],
                ${sql.param(upsertOrders.map((r) => r.createdAtIso))}::text[]
              ) AS u(order_id, profile_id, total_minor, currency, status, created_at)
              ON CONFLICT (workspace_id, order_id) DO UPDATE
              SET total_minor = EXCLUDED.total_minor,
                  currency = EXCLUDED.currency,
                  status = EXCLUDED.status`,
        );
      }
    }
  }
}

export interface ImportCanonicalOptions {
  readonly workspaceId: string;
  readonly dryRun?: boolean;
}

/**
 * Validates and imports canonical `archway.migration.v1` records (`event`, `customer`, `order`)
 * into Connections idempotent event and CDP stores with batch prefetches + set-based PostgreSQL
 * `UNNEST` writes, monotonic watermark protection, soft-delete handling, GDPR tombstone
 * enforcement, and zero live external destination fan-out.
 */
export async function importCanonicalItems(
  deps: Deps,
  items: readonly CanonicalInputItem[],
  options: ImportCanonicalOptions,
): Promise<CanonicalImportSummary> {
  const dryRun = options.dryRun === true;
  const cdpEnabled = deps.cdpEnabled === true;
  const now = nowOf(deps);
  const nowIso = now.toISOString();

  let created = 0;
  let updated = 0;
  let skippedStale = 0;
  let skippedDeleted = 0;
  let rejected = 0;
  const errors: CanonicalImportError[] = [];
  const prepared: PreparedCanonicalRecord[] = [];

  const pushError = (index: number, line: number | undefined, message: string) => {
    rejected += 1;
    if (errors.length < MAX_CANONICAL_IMPORT_ERRORS) {
      errors.push(line !== undefined ? { index, line, message } : { index, message });
    }
  };

  const webhookSourceIds = await shopifyWebhookSourceIds(deps, options.workspaceId);
  for (const item of items) {
    if (!item.ok) {
      pushError(item.index, item.line, item.message);
      continue;
    }
    const validated = validateConnectionsCanonicalRecord(item.value);
    if (!validated.ok) {
      pushError(item.index, item.line, validated.message);
      continue;
    }
    const record = validated.record;
    const messageId = canonicalMessageId(record);
    if (record.entity_type === "customer") {
      const pKeys = personKeysForCustomer(record, webhookSourceIds);
      const lookup = customerLookupPairs(record.source_system, record.external_id, record.email, record.phone, webhookSourceIds);
      prepared.push({
        record,
        messageId,
        pKeys,
        guards: erasureGuardsForKeys(options.workspaceId, pKeys),
        lookup,
        lookupKeys: identityKeyStrings(lookup),
      });
    } else if (record.entity_type === "event") {
      const pKeys = personKeysForEvent(record, webhookSourceIds);
      const lookup = record.person_external_id
        ? customerLookupPairs(record.source_system, record.person_external_id, null, null, webhookSourceIds)
        : null;
      prepared.push({
        record,
        messageId,
        pKeys,
        guards: erasureGuardsForKeys(options.workspaceId, pKeys),
        lookup,
        lookupKeys: lookup ? identityKeyStrings(lookup) : [],
      });
    } else {
      const pKeys = personKeysForOrder(record, webhookSourceIds);
      const lookup =
        record.customer_external_id || record.email
          ? customerLookupPairs(record.source_system, record.customer_external_id, record.email, null, webhookSourceIds)
          : null;
      prepared.push({
        record,
        messageId,
        pKeys,
        guards: erasureGuardsForKeys(options.workspaceId, pKeys),
        lookup,
        lookupKeys: lookup ? identityKeyStrings(lookup) : [],
      });
    }
  }

  if (prepared.length > 0) {
    await withWorkspaceScope(deps.db, options.workspaceId, async (tx) => {
      const txDb = tx as unknown as Db;
      const sourceId = await ensureBackfillSource(txDb, options.workspaceId, dryRun);
      const prefetch = await prefetchCanonicalBatch(txDb, options.workspaceId, sourceId, prepared, cdpEnabled, dryRun);

      const queue: BatchWriteQueue = {
        profileWrites: new Map(),
        suppressEndpointsProfileIds: new Set(),
        identityUpserts: new Map(),
        endpointUpserts: new Map(),
        consentInserts: [],
        eventOps: new Map(),
        cdpEventOps: new Map(),
        commerceOrderOps: new Map(),
      };

      for (const item of prepared) {
        let outcome: RecordOutcome;
        if (item.record.entity_type === "customer") {
          outcome = processCustomerRecordInMemory(
            options.workspaceId,
            sourceId,
            item,
            item.record,
            cdpEnabled,
            dryRun,
            nowIso,
            prefetch,
            queue,
          );
        } else if (item.record.entity_type === "event") {
          outcome = processEventRecordInMemory(
            options.workspaceId,
            sourceId,
            item,
            item.record,
            cdpEnabled,
            dryRun,
            nowIso,
            prefetch,
            queue,
          );
        } else {
          outcome = processOrderRecordInMemory(
            options.workspaceId,
            sourceId,
            item,
            item.record,
            cdpEnabled,
            dryRun,
            nowIso,
            prefetch,
            queue,
          );
        }
        if (outcome === "created") created += 1;
        else if (outcome === "updated") updated += 1;
        else if (outcome === "skippedStale") skippedStale += 1;
        else skippedDeleted += 1;
      }

      if (!dryRun) {
        await flushCanonicalBatchWrites(txDb, options.workspaceId, sourceId, cdpEnabled, nowIso, queue);
      }
    });
  }

  return {
    accepted: created + updated + skippedStale + skippedDeleted,
    created,
    updated,
    skippedStale,
    skippedDeleted,
    rejected,
    errors,
  };
}
