// Custom object types and records: request shapes, and the check of a record's attributes against its type's fields.
import { OBJECT_TYPE_SLUG } from "@archwayai/connections-cdp";
import { z } from "zod";

export const MAX_OBJECT_TYPES = 100;
export const MAX_OBJECT_FIELDS = 64;
export const MAX_RECORDS_PER_REQUEST = 500;
const MAX_STRING_ATTRIBUTE = 4096;

/** A field name is a lowercase identifier, so it can appear in an AudienceIR `object` filter path. */
export const OBJECT_FIELD_NAME = /^[a-z_][a-z0-9_]{0,62}$/;
export const OBJECT_FIELD_TYPES = ["string", "number", "integer", "boolean", "date", "datetime"] as const;
export type ObjectFieldType = typeof OBJECT_FIELD_TYPES[number];

const ObjectFieldSchema = z.strictObject({
  type: z.enum(OBJECT_FIELD_TYPES),
  required: z.boolean().default(false),
});
export type ObjectField = z.infer<typeof ObjectFieldSchema>;
export type ObjectFields = Readonly<Record<string, ObjectField>>;

const noNul = (value: string) => !value.includes("\u0000");

export const ObjectTypeRequestSchema = z.strictObject({
  slug: z.string().regex(OBJECT_TYPE_SLUG),
  name: z.string().trim().min(1).max(200).refine(noNul, "must not contain NUL"),
  fields: z.record(z.string().regex(OBJECT_FIELD_NAME), ObjectFieldSchema)
    .refine((fields) => Object.keys(fields).length <= MAX_OBJECT_FIELDS, `A type has at most ${MAX_OBJECT_FIELDS} fields.`),
});

const RecordInputSchema = z.strictObject({
  record_id: z.string().min(1).max(256).refine(noNul, "must not contain NUL"),
  profile_id: z.string().uuid().optional(),
  attributes: z.record(z.string(), z.unknown()).default({}),
});
export type ObjectRecordInput = z.infer<typeof RecordInputSchema>;

/** One record, or `{ records: [...] }` for a batch that is written whole or not at all. */
export const ObjectRecordsRequestSchema = z.union([
  RecordInputSchema.transform((record) => [record]),
  z.strictObject({ records: z.array(RecordInputSchema).min(1).max(MAX_RECORDS_PER_REQUEST) }).transform((body) => body.records),
]).superRefine((records, ctx) => {
  const seen = new Set<string>();
  records.forEach((record, i) => {
    if (seen.has(record.record_id)) ctx.addIssue({ code: "custom", path: [i, "record_id"], message: "Each record_id appears once per request." });
    seen.add(record.record_id);
  });
});

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;

function isCalendarDate(year: number, month: number, day: number): boolean {
  if (year < 1 || month < 1 || month > 12 || day < 1) return false;
  const probe = new Date(0);
  probe.setUTCFullYear(year, month - 1, day);
  return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

/** The stored form of one attribute value, or undefined when it does not fit the field type. */
function normalizeValue(type: ObjectFieldType, value: unknown): unknown {
  switch (type) {
    case "string": return typeof value === "string" && value.length <= MAX_STRING_ATTRIBUTE && noNul(value) ? value : undefined;
    case "number": return typeof value === "number" && Number.isFinite(value) ? value : undefined;
    case "integer": return typeof value === "number" && Number.isSafeInteger(value) ? value : undefined;
    case "boolean": return typeof value === "boolean" ? value : undefined;
    case "date": {
      const parts = typeof value === "string" ? DATE.exec(value) : null;
      return parts && isCalendarDate(Number(parts[1]), Number(parts[2]), Number(parts[3])) ? value : undefined;
    }
    case "datetime": {
      const parts = typeof value === "string" ? DATETIME.exec(value) : null;
      if (!parts || !isCalendarDate(Number(parts[1]), Number(parts[2]), Number(parts[3]))) return undefined;
      const at = new Date(value as string);
      return Number.isFinite(at.getTime()) && at.getUTCFullYear() >= 1 && at.getUTCFullYear() <= 9999 ? at.toISOString() : undefined;
    }
  }
}

export type AttributeCheck =
  | { readonly ok: true; readonly attributes: Record<string, unknown> }
  | { readonly ok: false; readonly issues: readonly string[] };

/**
 * Checks a record's attributes against its type: every key is a declared field, every value fits its field type, and
 * every required field is present. A date is stored as YYYY-MM-DD and a datetime as a UTC ISO timestamp.
 */
export function checkRecordAttributes(fields: ObjectFields, attributes: Record<string, unknown>): AttributeCheck {
  const issues: string[] = [];
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(attributes)) {
    const field = Object.hasOwn(fields, key) ? fields[key] : undefined;
    if (!field) {
      issues.push(`${key} is not a field of this type`);
      continue;
    }
    const normalized = normalizeValue(field.type, value);
    if (normalized === undefined) issues.push(`${key} must be a ${field.type}`);
    else Object.defineProperty(out, key, { value: normalized, enumerable: true });
  }
  for (const [key, field] of Object.entries(fields)) {
    if (field.required && !Object.hasOwn(attributes, key)) issues.push(`${key} is required`);
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, attributes: out };
}

/** Field changes that stored records could violate: a changed type, or a field that becomes required. */
export function incompatibleFieldChanges(before: ObjectFields, after: ObjectFields): string[] {
  const changes: string[] = [];
  for (const [key, field] of Object.entries(after)) {
    const old = Object.hasOwn(before, key) ? before[key] : undefined;
    if (old && old.type !== field.type) changes.push(`${key} changes type from ${old.type} to ${field.type}`);
    if (field.required && !old?.required) changes.push(`${key} becomes required`);
  }
  return changes;
}
