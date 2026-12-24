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
import { withWorkspaceScope } from "./db/client.ts";
import type { Db } from "./db/client.ts";
import { events, sources } from "./db/schema.ts";
import type { Deps } from "./deps.ts";
import { nowOf } from "./deps.ts";
import {
  acquireErasureLocks,
  canonicalUuid,
  erasureGuardsForKeys,
  erasureHashOf,
  hasAnyErasureTombstone,
  isProfileTombstoned,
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

function customerLookupPairs(sourceSystem: string, externalId: string | null, email: string | null, phone: string | null): {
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

function personKeysForCustomer(record: CanonicalCustomerRecord): string[] {
  const base = personKeysOf({
    email: record.email ?? undefined,
    phone: record.phone ?? undefined,
    user_id: record.external_id,
  });
  const out = new Set<string>(base);
  out.add(`uid:${record.source_system}:${record.external_id}`);
  if (UUID_RE.test(record.external_id)) out.add(`uid:${canonicalUuid(record.external_id)}`);
  return [...out];
}

function personKeysForOrder(record: CanonicalOrderRecord): string[] {
  const base = personKeysOf({
    email: record.email ?? undefined,
    user_id: record.customer_external_id ?? undefined,
  });
  const out = new Set<string>(base);
  if (record.customer_external_id) {
    out.add(`uid:${record.source_system}:${record.customer_external_id}`);
    if (UUID_RE.test(record.customer_external_id)) out.add(`uid:${canonicalUuid(record.customer_external_id)}`);
  }
  return [...out];
}

function personKeysForEvent(record: CanonicalEventRecord): string[] {
  const out = new Set<string>();
  if (record.person_external_id) {
    for (const k of personKeysOf({ user_id: record.person_external_id })) out.add(k);
    out.add(`uid:${record.source_system}:${record.person_external_id}`);
    if (UUID_RE.test(record.person_external_id)) out.add(`uid:${canonicalUuid(record.person_external_id)}`);
  }
  return [...out];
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

async function loadExistingEventState(
  txDb: Db,
  workspaceId: string,
  sourceId: string | null,
  messageId: string,
  cdpEnabled: boolean,
  overlay: BatchOverlay,
): Promise<EventState> {
  const cached = overlay.eventsByMessageId.get(messageId);
  if (cached) return cached;

  let exists = false;
  let deleted = false;
  let watermarkUs: bigint | null = null;

  if (sourceId) {
    const [ev] = await txDb
      .select({ payload: events.payload, occurredAt: events.occurredAt })
      .from(events)
      .where(and(eq(events.sourceId, sourceId), eq(events.eventId, messageId)))
      .limit(1);
    if (ev) {
      exists = true;
      const props = (ev.payload?.properties ?? {}) as Record<string, unknown>;
      deleted = props.is_deleted === true;
      const rawWatermark = typeof props.source_updated_at === "string" ? props.source_updated_at : null;
      watermarkUs = rawWatermark ? parseCanonicalTimestampUs(rawWatermark) : null;
    }
  }

  if (!exists && cdpEnabled) {
    const cdpEv = await txDb.execute<{ effective_at: Date | string; properties: Record<string, unknown> | null }>(
      sql`SELECT effective_at, properties FROM cdp_events
          WHERE workspace_id = ${workspaceId}::uuid AND event_id = ${messageId}
          LIMIT 1`,
    );
    const row = cdpEv.rows[0];
    if (row) {
      exists = true;
      const props = row.properties ?? {};
      deleted = props.is_deleted === true;
      const rawWatermark = typeof props.source_updated_at === "string" ? props.source_updated_at : null;
      watermarkUs = rawWatermark ? parseCanonicalTimestampUs(rawWatermark) : parseCanonicalTimestampUs(row.effective_at);
    }
  }

  const state: EventState = { exists, deleted, watermarkUs };
  overlay.eventsByMessageId.set(messageId, state);
  return state;
}

async function resolveCdpProfileState(
  txDb: Db,
  workspaceId: string,
  lookup: { readonly idTypes: readonly IdentityType[]; readonly idValues: readonly string[]; readonly directProfileIds: readonly string[] },
  overlay: BatchOverlay,
): Promise<ProfileState | null> {
  const lookupKeys = identityKeyStrings(lookup);
  for (const key of lookupKeys) {
    const cachedPid = overlay.profileIdByIdentityKey.get(key);
    if (cachedPid) {
      const cachedState = overlay.profilesById.get(cachedPid);
      if (cachedState) return cachedState;
    }
  }
  for (const directPid of lookup.directProfileIds) {
    const cachedState = overlay.profilesById.get(directPid);
    if (cachedState) return cachedState;
  }

  let matchedProfileId: string | null = null;
  if (lookup.idTypes.length > 0) {
    // Expand exact B-tree lookup pairs with lower/upper variants for UUID external/customer IDs so
    // the PRIMARY KEY (workspace_id, id_type, id_value_norm) index handles >99.99% of lookups
    // in O(log N) instead of a full-table OR + regex sequential scan.
    const exactTypes: string[] = [];
    const exactValues: string[] = [];
    const exactSeen = new Set<string>();
    const uuidTypes: string[] = [];
    const uuidValuesLower: string[] = [];
    for (let i = 0; i < lookup.idTypes.length; i += 1) {
      const idType = lookup.idTypes[i]!;
      const idVal = lookup.idValues[i]!;
      const pushExact = (t: string, v: string) => {
        const k = `${t}\0${v}`;
        if (!exactSeen.has(k)) {
          exactSeen.add(k);
          exactTypes.push(t);
          exactValues.push(v);
        }
      };
      pushExact(idType, idVal);
      if ((idType === "customer_id" || idType === "external_id") && UUID_RE.test(idVal)) {
        const lower = idVal.toLowerCase();
        pushExact(idType, lower);
        pushExact(idType, idVal.toUpperCase());
        uuidTypes.push(idType);
        uuidValuesLower.push(lower);
      }
    }

    const idRes = uuidTypes.length === 0
      ? await txDb.execute<{ profile_id: string }>(
        sql`SELECT i.profile_id
            FROM cdp_identities i
            JOIN unnest(${sql.param(exactTypes)}::text[], ${sql.param(exactValues)}::text[]) AS q(id_type, id_value_norm)
              ON i.id_type = q.id_type
             AND i.id_value_norm = q.id_value_norm
            WHERE i.workspace_id = ${workspaceId}::uuid
            ORDER BY i.priority ASC, i.first_seen_at ASC, i.profile_id ASC
            LIMIT 1`,
      )
      : await txDb.execute<{ profile_id: string }>(
        // Preserve exact (priority, first_seen_at, profile_id) precedence across both exact PK index hits
        // and legacy mixed-case UUID customer_id/external_id rows so a lower-priority exact match (e.g. email)
        // never overrides a higher-priority legacy mixed-case UUID.
        sql`SELECT profile_id FROM (
              (
                SELECT i.profile_id, i.priority, i.first_seen_at
                FROM cdp_identities i
                JOIN unnest(${sql.param(exactTypes)}::text[], ${sql.param(exactValues)}::text[]) AS q(id_type, id_value_norm)
                  ON i.id_type = q.id_type
                 AND i.id_value_norm = q.id_value_norm
                WHERE i.workspace_id = ${workspaceId}::uuid
                ORDER BY i.priority ASC, i.first_seen_at ASC, i.profile_id ASC
                LIMIT 1
              )
              UNION ALL
              (
                SELECT i.profile_id, i.priority, i.first_seen_at
                FROM cdp_identities i
                JOIN unnest(${sql.param(uuidTypes)}::text[], ${sql.param(uuidValuesLower)}::text[]) AS q(id_type, id_value_lower)
                  ON i.id_type = q.id_type
                 AND (i.id_value_norm COLLATE public.archway_ci) = (q.id_value_lower COLLATE public.archway_ci)
                WHERE i.workspace_id = ${workspaceId}::uuid
                  AND i.id_type IN ('customer_id', 'external_id')
                  AND i.id_value_norm ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
                ORDER BY i.priority ASC, i.first_seen_at ASC, i.profile_id ASC
                LIMIT 1
              )
            ) candidates
            ORDER BY priority ASC, first_seen_at ASC, profile_id ASC
            LIMIT 1`,
      );
    if (idRes.rows[0]?.profile_id) {
      matchedProfileId = canonicalUuid(String(idRes.rows[0].profile_id));
    }
  }

  if (!matchedProfileId && lookup.directProfileIds.length > 0) {
    const profRes = await txDb.execute<{ profile_id: string }>(
      sql`SELECT profile_id FROM cdp_profiles
          WHERE workspace_id = ${workspaceId}::uuid
            AND profile_id = ANY(${sql.param([...lookup.directProfileIds])}::uuid[])
          ORDER BY created_at ASC, profile_id ASC
          LIMIT 1`,
    );
    if (profRes.rows[0]?.profile_id) {
      matchedProfileId = canonicalUuid(String(profRes.rows[0].profile_id));
    }
  }

  if (!matchedProfileId) return null;

  const existingCached = overlay.profilesById.get(matchedProfileId);
  if (existingCached) {
    for (const key of lookupKeys) overlay.profileIdByIdentityKey.set(key, matchedProfileId);
    return existingCached;
  }

  const profRowRes = await txDb.execute<{
    attributes: Record<string, unknown> | null;
    suppressed_at: Date | string | null;
    updated_at: Date | string;
    live_max_effective_at: Date | string | null;
    live_max_created_at: Date | string | null;
  }>(
    sql`SELECT
          p.attributes,
          p.suppressed_at,
          p.updated_at,
          (
            SELECT MAX(e.effective_at)
            FROM cdp_events e
            WHERE e.workspace_id = p.workspace_id
              AND e.profile_id = p.profile_id
              AND COALESCE(e.properties ->> 'backfill', 'false') <> 'true'
          ) AS live_max_effective_at,
          (
            SELECT MAX(e.created_at)
            FROM cdp_events e
            WHERE e.workspace_id = p.workspace_id
              AND e.profile_id = p.profile_id
              AND COALESCE(e.properties ->> 'backfill', 'false') <> 'true'
          ) AS live_max_created_at
        FROM cdp_profiles p
        WHERE p.workspace_id = ${workspaceId}::uuid
          AND p.profile_id = ${matchedProfileId}::uuid
        LIMIT 1`,
  );
  const row = profRowRes.rows[0];
  if (!row) return null;

  const attrs = row.attributes ?? {};
  const meta = readBackfillMeta(attrs);
  const liveEventMaxUs = parseCanonicalTimestampUs(row.live_max_effective_at);
  const liveEventCreatedMaxUs = parseCanonicalTimestampUs(row.live_max_created_at);
  const profileUpdatedUs = parseCanonicalTimestampUs(row.updated_at);

  let effectiveWatermarkUs: bigint | null;
  if (!meta) {
    // Profile created/updated solely by Fast-Start live events or admin API:
    // prefer the live event timestamp when present so live events protect against older historical backfills
    // even under unmocked wall-clock tests; fall back to profile.updated_at for admin-created profiles.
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

  const state: ProfileState = {
    profileId: matchedProfileId,
    exists: true,
    deleted: row.suppressed_at !== null || meta?.deleted === true,
    watermarkUs: effectiveWatermarkUs,
    sourceSystem: meta?.source_system ?? (typeof attrs.source_system === "string" ? attrs.source_system : null),
    attributes: { ...attrs },
  };
  overlay.profilesById.set(matchedProfileId, state);
  for (const key of lookupKeys) overlay.profileIdByIdentityKey.set(key, matchedProfileId);
  return state;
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

async function upsertIdentitiesAndEndpoints(
  txDb: Db,
  workspaceId: string,
  profileId: string,
  identities: readonly NormalizedIdentityKey[],
  email: string | null,
  phone: string | null,
  messageId: string,
  nowIso: string,
  activeEndpoints: boolean,
): Promise<void> {
  for (const id of identities) {
    await txDb.execute(
      sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority, first_seen_at, last_seen_at, source_event_id)
          VALUES (${workspaceId}::uuid, ${id.idType}, ${id.idValueNorm}, ${profileId}::uuid, ${id.priority}, ${nowIso}::timestamptz, ${nowIso}::timestamptz, ${messageId})
          ON CONFLICT (workspace_id, id_type, id_value_norm) DO UPDATE
          SET last_seen_at = EXCLUDED.last_seen_at
          WHERE cdp_identities.profile_id = ${profileId}::uuid`,
    );
  }
  if (!activeEndpoints) return;

  const emailLower = email?.trim().toLowerCase();
  if (emailLower && emailLower.includes("@")) {
    await txDb.execute(
      sql`INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at, created_at)
          VALUES (${workspaceId}::uuid, ${randomUUID()}::uuid, ${profileId}::uuid, 'email', ${emailLower}, ${sha256Hex(emailLower)}, 'active', ${nowIso}::timestamptz, ${nowIso}::timestamptz)
          ON CONFLICT (workspace_id, channel, address_hash) DO UPDATE
          SET last_seen_at = EXCLUDED.last_seen_at
          WHERE cdp_channel_endpoints.profile_id = ${profileId}::uuid`,
    );
  }

  const phoneTrimmed = phone?.trim();
  const phoneDigits = phoneTrimmed?.replace(/\D/g, "") ?? "";
  if (phoneTrimmed && phoneDigits.length >= 7) {
    await txDb.execute(
      sql`INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, status, last_seen_at, created_at)
          VALUES (${workspaceId}::uuid, ${randomUUID()}::uuid, ${profileId}::uuid, 'sms', ${phoneTrimmed}, ${sha256Hex(phoneDigits)}, 'active', ${nowIso}::timestamptz, ${nowIso}::timestamptz)
          ON CONFLICT (workspace_id, channel, address_hash) DO UPDATE
          SET last_seen_at = EXCLUDED.last_seen_at
          WHERE cdp_channel_endpoints.profile_id = ${profileId}::uuid`,
    );
  }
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

async function processCustomerRecord(
  txDb: Db,
  workspaceId: string,
  sourceId: string | null,
  record: CanonicalCustomerRecord,
  cdpEnabled: boolean,
  dryRun: boolean,
  now: Date,
  overlay: BatchOverlay,
): Promise<RecordOutcome> {
  const messageId = canonicalMessageId(record);
  const nowIso = now.toISOString();
  const updatedTs = parseOptionalTs(record.source_updated_at);
  const createdTs = parseOptionalTs(record.source_created_at);
  const incomingWatermarkUs = updatedTs?.epochUs ?? null;
  const effectiveTsIso = updatedTs?.iso ?? createdTs?.iso ?? nowIso;
  const effectiveDate = updatedTs?.date ?? createdTs?.date ?? now;

  const parsedAddressRes = parseCanonicalJsonObject(record.default_address_json);
  const parsedPayloadRes = parseCanonicalJsonObject(record.payload_json);
  const parsedAddress = parsedAddressRes.ok ? parsedAddressRes.value : null;
  const parsedPayload = parsedPayloadRes.ok ? parsedPayloadRes.value : null;

  const pKeys = personKeysForCustomer(record);
  const guards = erasureGuardsForKeys(workspaceId, pKeys);
  const lookup = customerLookupPairs(record.source_system, record.external_id, record.email, record.phone);
  const lookupKeys = identityKeyStrings(lookup);

  if (cdpEnabled) {
    const existing = await resolveCdpProfileState(txDb, workspaceId, lookup, overlay);
    if (!dryRun) {
      const lockKeys = [
        ...guards.lockKeys,
        ...(existing ? [profileLockKey(workspaceId, existing.profileId)] : []),
      ];
      await acquireErasureLocks(txDb, lockKeys);
    }

    if (
      (await hasAnyErasureTombstone(txDb, workspaceId, guards.tombstoneHashes)) ||
      (existing && (await isProfileTombstoned(txDb, workspaceId, existing.profileId)))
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
          // Newer active profile is protected by monotonic watermark against an older historical delete.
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
          await txDb.execute(
            sql`UPDATE cdp_profiles
                SET suppressed_at = COALESCE(suppressed_at, ${effectiveTsIso}::timestamptz),
                    attributes = ${JSON.stringify(nextAttrs)}::jsonb,
                    updated_at = ${nowIso}::timestamptz
                WHERE workspace_id = ${workspaceId}::uuid
                  AND profile_id = ${existing.profileId}::uuid`,
          );
          await txDb.execute(
            sql`UPDATE cdp_channel_endpoints
                SET status = 'suppressed', last_seen_at = ${nowIso}::timestamptz
                WHERE workspace_id = ${workspaceId}::uuid
                  AND profile_id = ${existing.profileId}::uuid
                  AND status = 'active'`,
          );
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
            await txDb
              .update(events)
              .set({ occurredAt: effectiveDate, receivedAt: now, payload: deletedEnvelope, personKeys: [] })
              .where(and(eq(events.sourceId, sourceId), eq(events.eventId, messageId)));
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
        await txDb.execute(
          sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, suppressed_at, created_at, updated_at)
              VALUES (${workspaceId}::uuid, ${tombstoneProfileId}::uuid, ${JSON.stringify(tombstoneAttrs)}::jsonb, ${effectiveTsIso}::timestamptz, ${effectiveTsIso}::timestamptz, ${nowIso}::timestamptz)
              ON CONFLICT (workspace_id, profile_id) DO UPDATE
              SET suppressed_at = COALESCE(cdp_profiles.suppressed_at, EXCLUDED.suppressed_at),
                  attributes = cdp_profiles.attributes || EXCLUDED.attributes,
                  updated_at = EXCLUDED.updated_at`,
        );
        await upsertIdentitiesAndEndpoints(txDb, workspaceId, tombstoneProfileId, identities, null, null, messageId, nowIso, false);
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
        // Never resurrect a soft-deleted profile from historical backfill.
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
      if (isCreate) {
        await txDb.execute(
          sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, created_at, updated_at)
              VALUES (${workspaceId}::uuid, ${targetProfileId}::uuid, ${JSON.stringify(nextAttrs)}::jsonb, ${createdTs?.iso ?? effectiveTsIso}::timestamptz, ${nowIso}::timestamptz)
              ON CONFLICT (workspace_id, profile_id) DO UPDATE
              SET attributes = EXCLUDED.attributes, updated_at = EXCLUDED.updated_at`,
        );
      } else {
        await txDb.execute(
          sql`UPDATE cdp_profiles
              SET attributes = ${JSON.stringify(nextAttrs)}::jsonb,
                  updated_at = ${nowIso}::timestamptz
              WHERE workspace_id = ${workspaceId}::uuid
                AND profile_id = ${targetProfileId}::uuid`,
        );
      }

      await upsertIdentitiesAndEndpoints(
        txDb,
        workspaceId,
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
        await txDb.execute(
          sql`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, evidence, effective_at)
              VALUES (${randomUUID()}::uuid, ${workspaceId}::uuid, ${targetProfileId}::uuid, 'email', 'marketing', ${record.accepts_email_marketing ? "subscribed" : "unsubscribed"}, 'canonical_backfill', ${consentEvidence}::jsonb, ${effectiveTsIso}::timestamptz)`,
        );
      }
      if (record.accepts_sms_marketing !== null) {
        await txDb.execute(
          sql`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, evidence, effective_at)
              VALUES (${randomUUID()}::uuid, ${workspaceId}::uuid, ${targetProfileId}::uuid, 'sms', 'marketing', ${record.accepts_sms_marketing ? "subscribed" : "unsubscribed"}, 'canonical_backfill', ${consentEvidence}::jsonb, ${effectiveTsIso}::timestamptz)`,
        );
      }

      if (sourceId) {
        await txDb
          .insert(events)
          .values({
            workspaceId,
            sourceId,
            eventId: messageId,
            eventName: "identify",
            type: "identify",
            occurredAt: effectiveDate,
            receivedAt: now,
            trust: 2,
            consentScope,
            consentStated: false,
            payload: envelope,
            personKeys: pKeys,
          })
          .onConflictDoUpdate({
            target: [events.sourceId, events.eventId],
            set: {
              occurredAt: effectiveDate,
              receivedAt: now,
              consentScope,
              payload: envelope,
              personKeys: pKeys,
            },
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
  if (!dryRun) {
    await acquireErasureLocks(txDb, guards.lockKeys);
  }
  if (await hasAnyErasureTombstone(txDb, workspaceId, guards.tombstoneHashes)) {
    return "skippedDeleted";
  }
  const existingEv = await loadExistingEventState(txDb, workspaceId, sourceId, messageId, false, overlay);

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
      await txDb
        .insert(events)
        .values({
          workspaceId,
          sourceId,
          eventId: messageId,
          eventName: "identify",
          type: "identify",
          occurredAt: effectiveDate,
          receivedAt: now,
          trust: 2,
          consentScope: "unknown",
          consentStated: false,
          payload: deletedEnvelope,
          personKeys: [],
        })
        .onConflictDoUpdate({
          target: [events.sourceId, events.eventId],
          set: { occurredAt: effectiveDate, receivedAt: now, payload: deletedEnvelope, personKeys: [] },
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
    await txDb
      .insert(events)
      .values({
        workspaceId,
        sourceId,
        eventId: messageId,
        eventName: "identify",
        type: "identify",
        occurredAt: effectiveDate,
        receivedAt: now,
        trust: 2,
        consentScope,
        consentStated: false,
        payload: envelope,
        personKeys: pKeys,
      })
      .onConflictDoUpdate({
        target: [events.sourceId, events.eventId],
        set: { occurredAt: effectiveDate, receivedAt: now, consentScope, payload: envelope, personKeys: pKeys },
      });
  }
  const outcome: RecordOutcome = existingEv.exists ? "updated" : "created";
  overlay.eventsByMessageId.set(messageId, { exists: true, deleted: false, watermarkUs: incomingWatermarkUs });
  return outcome;
}

async function processEventRecord(
  txDb: Db,
  workspaceId: string,
  sourceId: string | null,
  record: CanonicalEventRecord,
  cdpEnabled: boolean,
  dryRun: boolean,
  now: Date,
  overlay: BatchOverlay,
): Promise<RecordOutcome> {
  const messageId = canonicalMessageId(record);
  const nowIso = now.toISOString();
  const occurredTs = parseOptionalTs(record.occurred_at);
  const createdTs = parseOptionalTs(record.source_created_at);
  const updatedTs = parseOptionalTs(record.source_updated_at);
  const incomingWatermarkUs = updatedTs?.epochUs ?? occurredTs?.epochUs ?? createdTs?.epochUs ?? null;
  const effectiveTs = occurredTs ?? createdTs ?? updatedTs;
  const effectiveIso = effectiveTs?.iso ?? nowIso;
  const effectiveDate = effectiveTs?.date ?? now;

  const pKeys = personKeysForEvent(record);
  const guards = erasureGuardsForKeys(workspaceId, pKeys);
  const existingEv = await loadExistingEventState(txDb, workspaceId, sourceId, messageId, cdpEnabled, overlay);

  if (record.is_deleted) {
    if (existingEv.exists && !existingEv.deleted && isStrictlyOlder(incomingWatermarkUs, existingEv.watermarkUs)) {
      return "skippedStale";
    }
    if (!dryRun && existingEv.exists) {
      if (cdpEnabled) {
        await txDb.execute(
          sql`DELETE FROM cdp_events WHERE workspace_id = ${workspaceId}::uuid AND event_id = ${messageId}`,
        );
      }
      if (sourceId) {
        await txDb.delete(events).where(and(eq(events.sourceId, sourceId), eq(events.eventId, messageId)));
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
  const lookup = customerLookupPairs(record.source_system, record.person_external_id, null, null);
  if (cdpEnabled && record.person_external_id) {
    matchedProfile = await resolveCdpProfileState(txDb, workspaceId, lookup, overlay);
  }
  if (!dryRun) {
    const lockKeys = [
      ...guards.lockKeys,
      ...(matchedProfile ? [profileLockKey(workspaceId, matchedProfile.profileId)] : []),
    ];
    await acquireErasureLocks(txDb, lockKeys);
  }
  if (
    (await hasAnyErasureTombstone(txDb, workspaceId, guards.tombstoneHashes)) ||
    (matchedProfile && (await isProfileTombstoned(txDb, workspaceId, matchedProfile.profileId)))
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
      await txDb
        .insert(events)
        .values({
          workspaceId,
          sourceId,
          eventId: messageId,
          eventName: canonicalName,
          type: "track",
          occurredAt: effectiveDate,
          receivedAt: now,
          trust: 2,
          consentScope: record.person_external_id ? "analytics" : "unknown",
          consentStated: false,
          payload: envelope,
          personKeys: pKeys,
        })
        .onConflictDoNothing({ target: [events.sourceId, events.eventId] });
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
        await txDb.execute(
          sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, created_at, updated_at)
              VALUES (${workspaceId}::uuid, ${profileId}::uuid, ${JSON.stringify(stubAttrs)}::jsonb, ${effectiveIso}::timestamptz, ${nowIso}::timestamptz)
              ON CONFLICT (workspace_id, profile_id) DO NOTHING`,
        );
        const namespaced = `${record.source_system}:${record.person_external_id}`;
        await upsertIdentitiesAndEndpoints(
          txDb,
          workspaceId,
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
        for (const k of identityKeyStrings(lookup)) overlay.profileIdByIdentityKey.set(k, profileId);
      } else {
        profileId = deterministicUuid(`canonical:unattributed:${workspaceId}:${messageId}`);
      }

      const erasureHashes = [...new Set([...pKeys.map(erasureHashOf), erasureHashOf(`profile:${profileId}`)])];
      await txDb.execute(
        sql`INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties, created_at, erasure_hashes, source_trust)
            VALUES (${workspaceId}::uuid, ${messageId}, ${profileId}::uuid, ${canonicalName}, ${effectiveIso}::timestamptz, ${JSON.stringify(eventProperties)}::jsonb, ${nowIso}::timestamptz, ${sql.param(erasureHashes)}::text[], 2)
            ON CONFLICT (workspace_id, event_id) DO NOTHING`,
      );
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
    for (const k of identityKeyStrings(lookup)) overlay.profileIdByIdentityKey.set(k, stubId);
  }

  overlay.eventsByMessageId.set(messageId, { exists: true, deleted: false, watermarkUs: incomingWatermarkUs });
  return "created";
}

async function processOrderRecord(
  txDb: Db,
  workspaceId: string,
  sourceId: string | null,
  record: CanonicalOrderRecord,
  cdpEnabled: boolean,
  dryRun: boolean,
  now: Date,
  overlay: BatchOverlay,
): Promise<RecordOutcome> {
  const messageId = canonicalMessageId(record);
  const nowIso = now.toISOString();
  const updatedTs = parseOptionalTs(record.source_updated_at);
  const createdTs = parseOptionalTs(record.source_created_at);
  const cancelledTs = parseOptionalTs(record.cancelled_at);
  const closedTs = parseOptionalTs(record.closed_at);
  const incomingWatermarkUs = updatedTs?.epochUs ?? null;
  const effectiveTs = createdTs ?? updatedTs;
  const effectiveIso = effectiveTs?.iso ?? nowIso;
  const effectiveDate = effectiveTs?.date ?? now;

  const pKeys = personKeysForOrder(record);
  const guards = erasureGuardsForKeys(workspaceId, pKeys);
  const existingEv = await loadExistingEventState(txDb, workspaceId, sourceId, messageId, cdpEnabled, overlay);

  if (record.is_deleted) {
    if (existingEv.exists && !existingEv.deleted && isStrictlyOlder(incomingWatermarkUs, existingEv.watermarkUs)) {
      return "skippedStale";
    }
    if (!dryRun && existingEv.exists) {
      if (cdpEnabled) {
        await txDb.execute(
          sql`DELETE FROM cdp_events WHERE workspace_id = ${workspaceId}::uuid AND event_id = ${messageId}`,
        );
        await txDb.execute(
          sql`DELETE FROM commerce_orders WHERE workspace_id = ${workspaceId}::uuid AND order_id = ${record.external_id}`,
        );
      }
      if (sourceId) {
        await txDb.delete(events).where(and(eq(events.sourceId, sourceId), eq(events.eventId, messageId)));
      }
    }
    overlay.eventsByMessageId.set(messageId, {
      exists: true,
      deleted: true,
      watermarkUs: maxTimestampUs(existingEv.watermarkUs, incomingWatermarkUs),
    });
    return "skippedDeleted";
  }

  const lookup = customerLookupPairs(record.source_system, record.customer_external_id, record.email, null);
  let matchedProfile: ProfileState | null = null;
  if (cdpEnabled && (record.customer_external_id || record.email)) {
    matchedProfile = await resolveCdpProfileState(txDb, workspaceId, lookup, overlay);
  }

  if (!dryRun) {
    const lockKeys = [
      ...guards.lockKeys,
      ...(matchedProfile ? [profileLockKey(workspaceId, matchedProfile.profileId)] : []),
    ];
    await acquireErasureLocks(txDb, lockKeys);
  }
  if (
    (await hasAnyErasureTombstone(txDb, workspaceId, guards.tombstoneHashes)) ||
    (matchedProfile && (await isProfileTombstoned(txDb, workspaceId, matchedProfile.profileId)))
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
      await txDb
        .insert(events)
        .values({
          workspaceId,
          sourceId,
          eventId: messageId,
          eventName: "purchase",
          type: "track",
          occurredAt: effectiveDate,
          receivedAt: now,
          trust: 2,
          consentScope: record.customer_external_id || record.email ? "analytics" : "unknown",
          consentStated: false,
          payload: envelope,
          personKeys: pKeys,
        })
        .onConflictDoUpdate({
          target: [events.sourceId, events.eventId],
          set: { occurredAt: effectiveDate, receivedAt: now, payload: envelope, personKeys: pKeys },
        });
    }

    if (cdpEnabled) {
      let profileId: string;
      if (matchedProfile) {
        // Link order to existing profile WITHOUT clobbering its newer traits or watermark!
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
        await txDb.execute(
          sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, created_at, updated_at)
              VALUES (${workspaceId}::uuid, ${profileId}::uuid, ${JSON.stringify(stubAttrs)}::jsonb, ${effectiveIso}::timestamptz, ${nowIso}::timestamptz)
              ON CONFLICT (workspace_id, profile_id) DO NOTHING`,
        );
        const stubIds = extractNormalizedIdentities({
          customerId: record.customer_external_id,
          email: record.email,
          externalId: record.customer_external_id ? `${record.source_system}:${record.customer_external_id}` : null,
        });
        await upsertIdentitiesAndEndpoints(
          txDb,
          workspaceId,
          profileId,
          stubIds,
          record.email,
          null,
          messageId,
          nowIso,
          true,
        );
        overlay.profilesById.set(profileId, {
          profileId,
          exists: true,
          deleted: false,
          watermarkUs: null,
          sourceSystem: record.source_system,
          attributes: stubAttrs,
        });
        for (const k of identityKeyStrings(lookup)) overlay.profileIdByIdentityKey.set(k, profileId);
      } else {
        profileId = deterministicUuid(`canonical:unattributed:${workspaceId}:${messageId}`);
      }

      const erasureHashes = [...new Set([...pKeys.map(erasureHashOf), erasureHashOf(`profile:${profileId}`)])];
      await txDb.execute(
        sql`INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties, created_at, erasure_hashes, source_trust)
            VALUES (${workspaceId}::uuid, ${messageId}, ${profileId}::uuid, 'purchase', ${effectiveIso}::timestamptz, ${JSON.stringify(orderProperties)}::jsonb, ${nowIso}::timestamptz, ${sql.param(erasureHashes)}::text[], 2)
            ON CONFLICT (workspace_id, event_id) DO UPDATE
            SET effective_at = EXCLUDED.effective_at,
                properties = EXCLUDED.properties,
                erasure_hashes = EXCLUDED.erasure_hashes`,
      );

      if (existingEv.exists) {
        await txDb.execute(
          sql`INSERT INTO commerce_orders (workspace_id, order_id, profile_id, total_minor, currency, status, created_at)
              VALUES (${workspaceId}::uuid, ${record.external_id}, ${profileId}::uuid, ${orderTotalMinor}, ${currency ?? "USD"}, ${orderStatus}, ${effectiveIso}::timestamptz)
              ON CONFLICT (workspace_id, order_id) DO UPDATE
              SET total_minor = EXCLUDED.total_minor,
                  currency = EXCLUDED.currency,
                  status = EXCLUDED.status`,
        );
      } else {
        // First-time canonical backfill insert must never overwrite a newer live Fast-Start commerce_orders row.
        await txDb.execute(
          sql`INSERT INTO commerce_orders (workspace_id, order_id, profile_id, total_minor, currency, status, created_at)
              VALUES (${workspaceId}::uuid, ${record.external_id}, ${profileId}::uuid, ${orderTotalMinor}, ${currency ?? "USD"}, ${orderStatus}, ${effectiveIso}::timestamptz)
              ON CONFLICT (workspace_id, order_id) DO NOTHING`,
        );
      }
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
    for (const k of identityKeyStrings(lookup)) overlay.profileIdByIdentityKey.set(k, stubId);
  }

  const outcome: RecordOutcome = existingEv.exists ? "updated" : "created";
  overlay.eventsByMessageId.set(messageId, { exists: true, deleted: false, watermarkUs: incomingWatermarkUs });
  return outcome;
}

export interface ImportCanonicalOptions {
  readonly workspaceId: string;
  readonly dryRun?: boolean;
}

/**
 * Validates and imports canonical `archway.migration.v1` records (`event`, `customer`, `order`)
 * into Connections idempotent event and CDP stores with monotonic watermark protection, soft-delete
 * handling, GDPR tombstone enforcement, and zero live external destination fan-out.
 */
export async function importCanonicalItems(
  deps: Deps,
  items: readonly CanonicalInputItem[],
  options: ImportCanonicalOptions,
): Promise<CanonicalImportSummary> {
  const dryRun = options.dryRun === true;
  const cdpEnabled = deps.cdpEnabled === true;
  const now = nowOf(deps);

  let created = 0;
  let updated = 0;
  let skippedStale = 0;
  let skippedDeleted = 0;
  let rejected = 0;
  const errors: CanonicalImportError[] = [];
  const validRecords: ConnectionsCanonicalRecord[] = [];

  const pushError = (index: number, line: number | undefined, message: string) => {
    rejected += 1;
    if (errors.length < MAX_CANONICAL_IMPORT_ERRORS) {
      errors.push(line !== undefined ? { index, line, message } : { index, message });
    }
  };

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
    validRecords.push(validated.record);
  }

  if (validRecords.length > 0) {
    const overlay: BatchOverlay = {
      profilesById: new Map(),
      profileIdByIdentityKey: new Map(),
      eventsByMessageId: new Map(),
    };

    await withWorkspaceScope(deps.db, options.workspaceId, async (tx) => {
      const txDb = tx as unknown as Db;
      const sourceId = await ensureBackfillSource(txDb, options.workspaceId, dryRun);

      for (const record of validRecords) {
        let outcome: RecordOutcome;
        if (record.entity_type === "customer") {
          outcome = await processCustomerRecord(txDb, options.workspaceId, sourceId, record, cdpEnabled, dryRun, now, overlay);
        } else if (record.entity_type === "event") {
          outcome = await processEventRecord(txDb, options.workspaceId, sourceId, record, cdpEnabled, dryRun, now, overlay);
        } else {
          outcome = await processOrderRecord(txDb, options.workspaceId, sourceId, record, cdpEnabled, dryRun, now, overlay);
        }
        if (outcome === "created") created += 1;
        else if (outcome === "updated") updated += 1;
        else if (outcome === "skippedStale") skippedStale += 1;
        else skippedDeleted += 1;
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
