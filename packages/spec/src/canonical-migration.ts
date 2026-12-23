// Authoritative TypeScript contract and validator for `archway.migration.v1` canonical NDJSON records
// shared between warehouse migration views and Archway Connections backfill ingestion.
import { firstUnstorable } from "./storable.ts";

export const CANONICAL_MIGRATION_CONTRACT_VERSION = "archway.migration.v1" as const;

export const CANONICAL_MIGRATION_ENTITY_TYPES = [
  "order",
  "customer",
  "event",
  "subscription",
  "ticket",
  "review",
] as const;
export type CanonicalMigrationEntityType = (typeof CANONICAL_MIGRATION_ENTITY_TYPES)[number];

export const CONNECTIONS_SUPPORTED_ENTITY_TYPES = ["event", "customer", "order"] as const;
export type ConnectionsSupportedEntityType = (typeof CONNECTIONS_SUPPORTED_ENTITY_TYPES)[number];

export const CANONICAL_TIMESTAMP_PATTERN =
  /^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]+)?(Z|[+-][0-9]{2}(:?[0-9]{2})?)?$/;

const TIMESTAMP_PARTS_RE =
  /^([0-9]{4})-([0-9]{2})-([0-9]{2})[T ]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]+))?(Z|([+-])([0-9]{2})(?::?([0-9]{2}))?)?$/;

const DECIMAL_STRING_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export type NullableString = string | null;
export type NullableInteger = number | null;
export type NullableNumber = number | string | null;
export type NullableBoolean = boolean | null;
export type NullableTimestamp = string | null;
export type NullableJsonObject = string | Record<string, unknown> | null;
export type NullableJsonArray = string | unknown[] | null;

export interface CanonicalOrderRecord {
  readonly contract_version: typeof CANONICAL_MIGRATION_CONTRACT_VERSION;
  readonly entity_type: "order";
  readonly source_system: "shopify";
  readonly external_id: string;
  readonly source_updated_at: NullableTimestamp;
  readonly source_created_at: NullableTimestamp;
  readonly is_deleted: boolean;
  readonly order_number: NullableInteger;
  readonly order_name: NullableString;
  readonly customer_external_id: NullableString;
  readonly email: NullableString;
  readonly currency: NullableString;
  readonly subtotal_minor: NullableInteger;
  readonly tax_minor: NullableInteger;
  readonly shipping_minor: NullableInteger;
  readonly discount_minor: NullableInteger;
  readonly total_minor: NullableInteger;
  readonly financial_status: NullableString;
  readonly fulfillment_status: NullableString;
  readonly cancelled_at: NullableTimestamp;
  readonly closed_at: NullableTimestamp;
  readonly tags: NullableString;
  readonly note: NullableString;
  readonly payload_json: NullableJsonObject;
}

export interface CanonicalCustomerRecord {
  readonly contract_version: typeof CANONICAL_MIGRATION_CONTRACT_VERSION;
  readonly entity_type: "customer";
  readonly source_system: "shopify" | "klaviyo";
  readonly external_id: string;
  readonly source_updated_at: NullableTimestamp;
  readonly source_created_at: NullableTimestamp;
  readonly is_deleted: boolean;
  readonly email: NullableString;
  readonly phone: NullableString;
  readonly first_name: NullableString;
  readonly last_name: NullableString;
  readonly accepts_email_marketing: NullableBoolean;
  readonly accepts_sms_marketing: NullableBoolean;
  readonly orders_count: NullableInteger;
  readonly total_spent_minor: NullableInteger;
  readonly currency: NullableString;
  readonly tags: NullableString;
  readonly default_address_json: NullableJsonObject;
  readonly payload_json: NullableJsonObject;
}

export interface CanonicalEventRecord {
  readonly contract_version: typeof CANONICAL_MIGRATION_CONTRACT_VERSION;
  readonly entity_type: "event";
  readonly source_system: "klaviyo";
  readonly external_id: string;
  readonly source_updated_at: NullableTimestamp;
  readonly source_created_at: NullableTimestamp;
  readonly is_deleted: boolean;
  readonly event_name: NullableString;
  readonly metric_external_id: NullableString;
  readonly person_external_id: NullableString;
  readonly campaign_external_id: NullableString;
  readonly flow_external_id: NullableString;
  readonly flow_message_external_id: NullableString;
  readonly occurred_at: NullableTimestamp;
  readonly value_amount: NullableNumber;
  readonly properties_json: NullableJsonObject;
}

export interface CanonicalSubscriptionRecord {
  readonly contract_version: typeof CANONICAL_MIGRATION_CONTRACT_VERSION;
  readonly entity_type: "subscription";
  readonly source_system: "recharge";
  readonly external_id: string;
  readonly source_updated_at: NullableTimestamp;
  readonly source_created_at: NullableTimestamp;
  readonly is_deleted: boolean;
  readonly customer_external_id: NullableString;
  readonly address_external_id: NullableString;
  readonly email: NullableString;
  readonly status: NullableString;
  readonly sku: NullableString;
  readonly product_title: NullableString;
  readonly variant_title: NullableString;
  readonly quantity: NullableInteger;
  readonly price_minor: NullableInteger;
  readonly currency: NullableString;
  readonly charge_interval_frequency: NullableInteger;
  readonly order_interval_unit: NullableString;
  readonly next_charge_scheduled_at: NullableTimestamp;
  readonly cancelled_at: NullableTimestamp;
  readonly cancellation_reason: NullableString;
  readonly payload_json: NullableJsonObject;
}

export interface CanonicalTicketRecord {
  readonly contract_version: typeof CANONICAL_MIGRATION_CONTRACT_VERSION;
  readonly entity_type: "ticket";
  readonly source_system: "gorgias";
  readonly external_id: string;
  readonly source_updated_at: NullableTimestamp;
  readonly source_created_at: NullableTimestamp;
  readonly is_deleted: boolean;
  readonly customer_external_id: NullableString;
  readonly customer_email: NullableString;
  readonly subject: NullableString;
  readonly channel: NullableString;
  readonly status: NullableString;
  readonly priority: NullableString;
  readonly assignee_email: NullableString;
  readonly tags_json: NullableJsonArray;
  readonly closed_at: NullableTimestamp;
  readonly last_message_at: NullableTimestamp;
  readonly payload_json: NullableJsonObject;
}

export interface CanonicalReviewRecord {
  readonly contract_version: typeof CANONICAL_MIGRATION_CONTRACT_VERSION;
  readonly entity_type: "review";
  readonly source_system: "okendo";
  readonly external_id: string;
  readonly source_updated_at: NullableTimestamp;
  readonly source_created_at: NullableTimestamp;
  readonly is_deleted: boolean;
  readonly product_external_id: NullableString;
  readonly product_name: NullableString;
  readonly reviewer_display_name: NullableString;
  readonly reviewer_email: NullableString;
  readonly rating: NullableInteger;
  readonly title: NullableString;
  readonly body: NullableString;
  readonly status: NullableString;
  readonly sentiment: NullableString;
  readonly verified_buyer: NullableBoolean;
  readonly tags_json: NullableJsonArray;
  readonly payload_json: NullableJsonObject;
}

export type CanonicalMigrationRecord =
  | CanonicalOrderRecord
  | CanonicalCustomerRecord
  | CanonicalEventRecord
  | CanonicalSubscriptionRecord
  | CanonicalTicketRecord
  | CanonicalReviewRecord;

export type ConnectionsCanonicalRecord =
  | CanonicalOrderRecord
  | CanonicalCustomerRecord
  | CanonicalEventRecord;

export interface ParsedCanonicalTimestamp {
  /** UTC epoch microseconds as exact BigInt for microsecond-accurate Postgres watermark parity. */
  readonly epochUs: bigint;
  /** UTC epoch milliseconds (truncated toward -infinity for fractional milliseconds). */
  readonly epochMs: number;
  /** Canonical UTC RFC 3339 timestamp with microsecond precision when non-zero fractional microseconds exist. */
  readonly iso: string;
  /** Standard JS Date (millisecond precision). */
  readonly date: Date;
}

/**
 * Parses a `nullableTimestamp` string conforming to `archway.migration.v1`
 * (UTC ISO-8601 / RFC 3339 or BigQuery/PostgreSQL/DuckDB SQL timestamp such as `2026-10-01 12:34:56+00`).
 * Returns `null` when invalid.
 */
export function parseCanonicalTimestamp(raw: string): ParsedCanonicalTimestamp | null {
  if (!CANONICAL_TIMESTAMP_PATTERN.test(raw)) return null;
  const m = TIMESTAMP_PARTS_RE.exec(raw);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  const fracRaw = m[7];
  const tzSign = m[9];
  const tzHour = m[10] !== undefined ? Number(m[10]) : 0;
  const tzMinute = m[11] !== undefined ? Number(m[11]) : 0;

  if (year < 1 || year > 9999) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > 31) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  if (tzHour > 23 || tzMinute > 59) return null;

  const check = new Date(0);
  check.setUTCFullYear(year, month - 1, day);
  check.setUTCHours(hour, minute, second, 0);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day ||
    check.getUTCHours() !== hour ||
    check.getUTCMinutes() !== minute ||
    check.getUTCSeconds() !== second
  ) {
    return null;
  }

  const offsetMs =
    tzSign === "+"
      ? (tzHour * 60 + tzMinute) * 60_000
      : tzSign === "-"
        ? -(tzHour * 60 + tzMinute) * 60_000
        : 0;
  const utcWholeSecMs = check.getTime() - offsetMs;
  if (!Number.isFinite(utcWholeSecMs)) return null;

  const frac6 = (fracRaw ?? "").slice(0, 6).padEnd(6, "0");
  const micros = Number(frac6);
  const epochUs = BigInt(utcWholeSecMs) * 1000n + BigInt(micros);
  const msPart = Math.floor(micros / 1000);
  const epochMs = utcWholeSecMs + msPart;
  const date = new Date(epochMs);
  if (!Number.isFinite(date.getTime())) return null;

  const wholeDate = new Date(utcWholeSecMs);
  const isoPrefix = wholeDate.toISOString().slice(0, 19);
  const iso = micros === 0
    ? `${isoPrefix}.000Z`
    : micros % 1000 === 0
      ? `${isoPrefix}.${String(msPart).padStart(3, "0")}Z`
      : `${isoPrefix}.${frac6.replace(/0+$/, "")}Z`;

  return { epochUs, epochMs, iso, date };
}

/** Parses a `nullableTimestamp` value into exact UTC epoch microseconds (`null` if input is `null` or invalid). */
export function parseCanonicalTimestampUs(raw: string | Date | null | undefined): bigint | null {
  if (raw === null || raw === undefined) return null;
  if (raw instanceof Date) {
    const ms = raw.getTime();
    return Number.isFinite(ms) ? BigInt(ms) * 1000n : null;
  }
  return parseCanonicalTimestamp(raw)?.epochUs ?? null;
}

/** Canonical deterministic idempotency message ID for Connections backfill records. */
export function canonicalMessageId(record: Pick<CanonicalMigrationRecord, "source_system" | "entity_type" | "external_id">): string {
  return `canonical:${record.source_system}:${record.entity_type}:${record.external_id}`;
}

export function isConnectionsSupportedEntityType(entityType: string): entityType is ConnectionsSupportedEntityType {
  return entityType === "event" || entityType === "customer" || entityType === "order";
}

type FieldKind =
  | "nullableString"
  | "nullableInteger"
  | "nullableNumber"
  | "nullableBoolean"
  | "nullableTimestamp"
  | "nullableJsonObject"
  | "nullableJsonArray";

type EntitySpec = {
  readonly sourceSystems: readonly string[];
  readonly fields: Readonly<Record<string, FieldKind>>;
};

const ENTITY_SPECS: Readonly<Record<CanonicalMigrationEntityType, EntitySpec>> = {
  order: {
    sourceSystems: ["shopify"],
    fields: {
      order_number: "nullableInteger",
      order_name: "nullableString",
      customer_external_id: "nullableString",
      email: "nullableString",
      currency: "nullableString",
      subtotal_minor: "nullableInteger",
      tax_minor: "nullableInteger",
      shipping_minor: "nullableInteger",
      discount_minor: "nullableInteger",
      total_minor: "nullableInteger",
      financial_status: "nullableString",
      fulfillment_status: "nullableString",
      cancelled_at: "nullableTimestamp",
      closed_at: "nullableTimestamp",
      tags: "nullableString",
      note: "nullableString",
      payload_json: "nullableJsonObject",
    },
  },
  customer: {
    sourceSystems: ["shopify", "klaviyo"],
    fields: {
      email: "nullableString",
      phone: "nullableString",
      first_name: "nullableString",
      last_name: "nullableString",
      accepts_email_marketing: "nullableBoolean",
      accepts_sms_marketing: "nullableBoolean",
      orders_count: "nullableInteger",
      total_spent_minor: "nullableInteger",
      currency: "nullableString",
      tags: "nullableString",
      default_address_json: "nullableJsonObject",
      payload_json: "nullableJsonObject",
    },
  },
  event: {
    sourceSystems: ["klaviyo"],
    fields: {
      event_name: "nullableString",
      metric_external_id: "nullableString",
      person_external_id: "nullableString",
      campaign_external_id: "nullableString",
      flow_external_id: "nullableString",
      flow_message_external_id: "nullableString",
      occurred_at: "nullableTimestamp",
      value_amount: "nullableNumber",
      properties_json: "nullableJsonObject",
    },
  },
  subscription: {
    sourceSystems: ["recharge"],
    fields: {
      customer_external_id: "nullableString",
      address_external_id: "nullableString",
      email: "nullableString",
      status: "nullableString",
      sku: "nullableString",
      product_title: "nullableString",
      variant_title: "nullableString",
      quantity: "nullableInteger",
      price_minor: "nullableInteger",
      currency: "nullableString",
      charge_interval_frequency: "nullableInteger",
      order_interval_unit: "nullableString",
      next_charge_scheduled_at: "nullableTimestamp",
      cancelled_at: "nullableTimestamp",
      cancellation_reason: "nullableString",
      payload_json: "nullableJsonObject",
    },
  },
  ticket: {
    sourceSystems: ["gorgias"],
    fields: {
      customer_external_id: "nullableString",
      customer_email: "nullableString",
      subject: "nullableString",
      channel: "nullableString",
      status: "nullableString",
      priority: "nullableString",
      assignee_email: "nullableString",
      tags_json: "nullableJsonArray",
      closed_at: "nullableTimestamp",
      last_message_at: "nullableTimestamp",
      payload_json: "nullableJsonObject",
    },
  },
  review: {
    sourceSystems: ["okendo"],
    fields: {
      product_external_id: "nullableString",
      product_name: "nullableString",
      reviewer_display_name: "nullableString",
      reviewer_email: "nullableString",
      rating: "nullableInteger",
      title: "nullableString",
      body: "nullableString",
      status: "nullableString",
      sentiment: "nullableString",
      verified_buyer: "nullableBoolean",
      tags_json: "nullableJsonArray",
      payload_json: "nullableJsonObject",
    },
  },
};

const ENVELOPE_REQUIRED_KEYS = [
  "contract_version",
  "entity_type",
  "source_system",
  "external_id",
  "source_updated_at",
  "source_created_at",
  "is_deleted",
] as const;

const KNOWN_ENTITY_SET = new Set<string>(CANONICAL_MIGRATION_ENTITY_TYPES);

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sanitizeJsonTree(value: unknown, depth = 0): unknown {
  if (depth > 32) return null;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeJsonTree(item, depth + 1));
  }
  if (isPlainJsonObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
      Object.defineProperty(out, k, { value: sanitizeJsonTree(v, depth + 1), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return value;
}

/** Parses a `nullableJsonObject` field into a clean plain object or `null`. Rejects arrays and invalid JSON. */
export function parseCanonicalJsonObject(
  value: unknown,
): { readonly ok: true; readonly value: Record<string, unknown> | null } | { readonly ok: false } {
  if (value === null) return { ok: true, value: null };
  if (Array.isArray(value)) return { ok: false };
  if (isPlainJsonObject(value)) {
    return { ok: true, value: sanitizeJsonTree(value) as Record<string, unknown> };
  }
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (!isPlainJsonObject(parsed)) return { ok: false };
      return { ok: true, value: sanitizeJsonTree(parsed) as Record<string, unknown> };
    } catch {
      return { ok: false };
    }
  }
  return { ok: false };
}

/** Parses a `nullableJsonArray` field into a clean array or `null`. Rejects plain objects and invalid JSON. */
export function parseCanonicalJsonArray(
  value: unknown,
): { readonly ok: true; readonly value: unknown[] | null } | { readonly ok: false } {
  if (value === null) return { ok: true, value: null };
  if (Array.isArray(value)) {
    return { ok: true, value: sanitizeJsonTree(value) as unknown[] };
  }
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (!Array.isArray(parsed)) return { ok: false };
      return { ok: true, value: sanitizeJsonTree(parsed) as unknown[] };
    } catch {
      return { ok: false };
    }
  }
  return { ok: false };
}

/** Parses a `nullableNumber` field (JSON number, numeric decimal string, or null) into a finite number or `null`. */
export function parseCanonicalNullableNumber(
  value: unknown,
): { readonly ok: true; readonly value: number | null } | { readonly ok: false } {
  if (value === null) return { ok: true, value: null };
  if (typeof value === "number") {
    return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed || !DECIMAL_STRING_RE.test(trimmed)) return { ok: false };
    const n = Number(trimmed);
    return Number.isFinite(n) ? { ok: true, value: n } : { ok: false };
  }
  return { ok: false };
}

function validateField(name: string, kind: FieldKind, value: unknown): string | null {
  switch (kind) {
    case "nullableString":
      if (value !== null && typeof value !== "string") {
        return `field '${name}' must be a string or null`;
      }
      return null;
    case "nullableInteger":
      if (value !== null && (typeof value !== "number" || !Number.isSafeInteger(value))) {
        return `field '${name}' must be an integer or null`;
      }
      return null;
    case "nullableNumber":
      if (!parseCanonicalNullableNumber(value).ok) {
        return `field '${name}' must be a finite number, decimal string, or null`;
      }
      return null;
    case "nullableBoolean":
      if (value !== null && typeof value !== "boolean") {
        return `field '${name}' must be a boolean or null`;
      }
      return null;
    case "nullableTimestamp":
      if (value !== null) {
        if (typeof value !== "string" || parseCanonicalTimestamp(value) === null) {
          return `field '${name}' must be a valid UTC timestamp or null`;
        }
      }
      return null;
    case "nullableJsonObject":
      if (!parseCanonicalJsonObject(value).ok) {
        return `field '${name}' must be a JSON object, JSON object string, or null`;
      }
      return null;
    case "nullableJsonArray":
      if (!parseCanonicalJsonArray(value).ok) {
        return `field '${name}' must be a JSON array, JSON array string, or null`;
      }
      return null;
  }
}

export type ValidateCanonicalRecordResult<T extends CanonicalMigrationRecord = CanonicalMigrationRecord> =
  | { readonly ok: true; readonly record: T }
  | { readonly ok: false; readonly message: string };

/**
 * Strictly validates an unknown value against the `archway.migration.v1` Draft 2020-12 JSON Schema
 * (`additionalProperties: false`, all required fields present, exact `entity_type` + `source_system` pairings).
 * Error messages NEVER echo raw field values or PII.
 */
export function validateCanonicalMigrationRecord(raw: unknown): ValidateCanonicalRecordResult {
  if (!isPlainJsonObject(raw)) {
    return { ok: false, message: "record must be a JSON object" };
  }
  if (firstUnstorable(raw) !== undefined) {
    return { ok: false, message: "record contains unstorable unicode characters" };
  }
  if (raw.contract_version !== CANONICAL_MIGRATION_CONTRACT_VERSION) {
    return { ok: false, message: `contract_version must be '${CANONICAL_MIGRATION_CONTRACT_VERSION}'` };
  }
  const entityType = raw.entity_type;
  if (typeof entityType !== "string" || !KNOWN_ENTITY_SET.has(entityType)) {
    return { ok: false, message: "invalid or unsupported entity_type" };
  }
  const typedEntity = entityType as CanonicalMigrationEntityType;
  const spec = ENTITY_SPECS[typedEntity];

  if (typeof raw.source_system !== "string" || !spec.sourceSystems.includes(raw.source_system)) {
    return {
      ok: false,
      message: `invalid source_system for entity_type '${typedEntity}'; expected ${spec.sourceSystems.join(" or ")}`,
    };
  }
  if (typeof raw.external_id !== "string" || raw.external_id.length < 1) {
    return { ok: false, message: "field 'external_id' must be a non-empty string" };
  }
  if (typeof raw.is_deleted !== "boolean") {
    return { ok: false, message: "field 'is_deleted' must be a boolean" };
  }

  // Enforce exact required keys and `additionalProperties: false`.
  const allowedKeys = new Set<string>([...ENVELOPE_REQUIRED_KEYS, ...Object.keys(spec.fields)]);
  for (const requiredKey of allowedKeys) {
    if (!Object.hasOwn(raw, requiredKey)) {
      return { ok: false, message: `missing required field '${requiredKey}'` };
    }
  }
  for (const actualKey of Object.keys(raw)) {
    if (!allowedKeys.has(actualKey)) {
      return { ok: false, message: "unexpected property (additionalProperties: false)" };
    }
  }

  for (const tsField of ["source_updated_at", "source_created_at"] as const) {
    const err = validateField(tsField, "nullableTimestamp", raw[tsField]);
    if (err) return { ok: false, message: err };
  }

  for (const [fieldName, fieldKind] of Object.entries(spec.fields)) {
    const err = validateField(fieldName, fieldKind, raw[fieldName]);
    if (err) return { ok: false, message: err };
  }

  return { ok: true, record: raw as unknown as CanonicalMigrationRecord };
}

export function isConnectionsCanonicalRecord(
  record: CanonicalMigrationRecord,
): record is ConnectionsCanonicalRecord {
  return record.entity_type === "event" || record.entity_type === "customer" || record.entity_type === "order";
}

/**
 * Validates a record against `archway.migration.v1` AND enforces that its `entity_type`
 * is supported by Connections (`event | customer | order`).
 */
export function validateConnectionsCanonicalRecord(
  raw: unknown,
): ValidateCanonicalRecordResult<ConnectionsCanonicalRecord> {
  const checked = validateCanonicalMigrationRecord(raw);
  if (!checked.ok) return checked;
  if (!isConnectionsCanonicalRecord(checked.record)) {
    return {
      ok: false,
      message: `unsupported entity_type '${checked.record.entity_type}'; supported types are event, customer, order`,
    };
  }
  return { ok: true, record: checked.record };
}

export type ParsedNdjsonItem =
  | { readonly ok: true; readonly index: number; readonly line: number; readonly value: unknown }
  | { readonly ok: false; readonly index: number; readonly line: number; readonly message: string };

/**
 * Splits a raw NDJSON string into non-empty lines with 0-based `index` and 1-based physical `line`.
 * Never includes raw line text in parse errors to avoid leaking PII.
 */
export function parseCanonicalNdjsonLines(rawText: string): ParsedNdjsonItem[] {
  const lines = rawText.split(/\r?\n/);
  const items: ParsedNdjsonItem[] = [];
  let index = 0;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i]!;
    if (rawLine.trim().length === 0) continue;
    const lineNum = i + 1;
    try {
      const parsed: unknown = JSON.parse(rawLine);
      items.push({ ok: true, index, line: lineNum, value: parsed });
    } catch {
      items.push({ ok: false, index, line: lineNum, message: "invalid JSON syntax" });
    }
    index += 1;
  }
  return items;
}
