// CSV in and out of the CDP: an RFC 4180 streaming parser and serializer, the CSV profile import, and the audience and
// list exports.
//
// Import: POST /workspaces/:ws/cdp/profiles/import-csv
//   Body is text/csv, or JSON { csv, default_consent?, source?, tcpa? }. Query parameters `source`,
//   `default_email_consent`, `default_sms_consent`, `tcpa_sender_id` and `tcpa_disclosure_hash` give a text/csv body the same options.
//   Header columns (case-insensitive): email, phone, external_id, customer_id, email_consent, sms_consent. Every other
//   column is a custom trait kept as a string. A blank cell leaves the trait or consent alone.
//   Answer: { imported, updated, skipped, errors: [{ row, message }], warnings: [{ row, message }] }. `row` counts data rows from 1.
//   Add `?report=skips` for counts of duplicate, unchanged and refused rows within `skipped`.
//   `errors` are invalid rows. `warnings` explain rows that were refused or only partly applied, such as an erased
//   person or a consent that was not changed because the person had unsubscribed.
//
// Export columns, in this order and always: profile_id, email, phone, external_id, suppressed, created_at, attributes.
//   `email` and `phone` are the profile's preferred email and SMS endpoint addresses (active ones first, then oldest),
//   `external_id` its oldest external_id identity, `suppressed` is true/false, `attributes` is the profile's attributes
//   as one JSON cell after the Data Graph privacy filter. Every cell is formula-safe.
import { extractNormalizedIdentities, filterRowByPrivacy } from "@archwayai/connections-cdp";
import { canonicalPhoneDigits } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { runWithWorkspaceScope } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { loadDataGraph } from "./data-graph.ts";
import { ProfileUpsertSchema, upsertProfile } from "./profile-upsert.ts";
import type { ProfileUpsert } from "./profile-upsert.ts";
import { triggerRealtimeAudiences } from "./realtime-evaluator.ts";

// ---------------------------------------------------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------------------------------------------------

export type CsvErrorCode = "unterminated_quote" | "bad_quote" | "row_limit" | "column_limit" | "field_limit" | "byte_limit" | "invalid_utf8";

/** A malformed or oversized CSV. `row` is the 1-based record the problem is in (the header is record 1). */
export class CsvError extends Error {
  readonly code: CsvErrorCode;
  readonly row: number;
  constructor(code: CsvErrorCode, message: string, row: number) {
    super(message);
    this.name = "CsvError";
    this.code = code;
    this.row = row;
  }
}

export type CsvLimits = {
  /** Most records, header included. */
  readonly maxRows: number;
  readonly maxColumns: number;
  /** Most characters in one field. */
  readonly maxFieldChars: number;
  /** Most bytes read from the source. */
  readonly maxBytes: number;
};

export const DEFAULT_CSV_LIMITS: CsvLimits = { maxRows: 100_001, maxColumns: 256, maxFieldChars: 65_536, maxBytes: 16 * 1024 * 1024 };

const START = 0;
const UNQUOTED = 1;
const QUOTED = 2;
const AFTER_QUOTE = 3;

/**
 * The push parser under `parseCsv`. Feed it text in any split, take the records each call completes, then call `finish`.
 * It strips one leading BOM, accepts CRLF, LF and lone CR, skips empty lines, and reads `""` inside quotes as a quote.
 */
export class CsvRecordParser {
  private readonly limits: CsvLimits;
  private record: string[] = [];
  private field = "";
  private state: number = START;
  private emitted = 0;
  private openedAt = 1;
  private sawContent = false;
  private skipLf = false;
  private started = false;

  constructor(limits: Partial<CsvLimits> = {}) {
    this.limits = { ...DEFAULT_CSV_LIMITS, ...limits };
  }

  /** Records completed so far. */
  get rows(): number {
    return this.emitted;
  }

  feed(text: string): string[][] {
    const out: string[][] = [];
    let i = 0;
    if (!this.started && text.length > 0) {
      this.started = true;
      if (text.charCodeAt(0) === 0xfeff) i = 1;
    }
    for (; i < text.length; i++) {
      const ch = text[i]!;
      if (this.skipLf) {
        this.skipLf = false;
        if (ch === "\n") continue;
      }
      switch (this.state) {
        case QUOTED:
          if (ch === '"') this.state = AFTER_QUOTE;
          else this.append(ch);
          break;
        case AFTER_QUOTE:
          if (ch === '"') {
            this.append('"');
            this.state = QUOTED;
          } else if (ch === ",") {
            this.endField();
            this.state = START;
          } else if (ch === "\n" || ch === "\r") {
            this.endRecord(ch === "\r", out);
          } else {
            throw new CsvError("bad_quote", `Unexpected character after a closing quote in row ${this.emitted + 1}.`, this.emitted + 1);
          }
          break;
        case START:
          if (ch === '"') {
            this.state = QUOTED;
            this.sawContent = true;
            this.openedAt = this.emitted + 1;
          } else if (ch === ",") {
            this.endField();
          } else if (ch === "\n" || ch === "\r") {
            this.endRecord(ch === "\r", out);
          } else {
            this.append(ch);
            this.state = UNQUOTED;
          }
          break;
        default:
          if (ch === ",") {
            this.endField();
            this.state = START;
          } else if (ch === "\n" || ch === "\r") {
            this.endRecord(ch === "\r", out);
          } else {
            this.append(ch);
          }
      }
    }
    return out;
  }

  finish(): string[][] {
    if (this.state === QUOTED) {
      throw new CsvError("unterminated_quote", `Unterminated quoted field starting in row ${this.openedAt}.`, this.openedAt);
    }
    const out: string[][] = [];
    if (this.sawContent || this.record.length > 0 || this.field.length > 0) this.endRecord(false, out);
    return out;
  }

  private append(ch: string): void {
    if (this.field.length >= this.limits.maxFieldChars) {
      throw new CsvError("field_limit", `A field in row ${this.emitted + 1} is longer than ${this.limits.maxFieldChars} characters.`, this.emitted + 1);
    }
    this.field += ch;
    this.sawContent = true;
  }

  private endField(): void {
    this.record.push(this.field);
    this.field = "";
    this.sawContent = true;
    if (this.record.length > this.limits.maxColumns) {
      throw new CsvError("column_limit", `Row ${this.emitted + 1} has more than ${this.limits.maxColumns} columns.`, this.emitted + 1);
    }
  }

  private endRecord(crSeen: boolean, out: string[][]): void {
    if (crSeen) this.skipLf = true;
    const blank = this.state === START && !this.sawContent && this.record.length === 0;
    if (!blank) {
      this.endField();
      if (this.emitted + 1 > this.limits.maxRows) {
        throw new CsvError("row_limit", `More than ${this.limits.maxRows} rows.`, this.emitted + 1);
      }
      out.push(this.record);
      this.emitted++;
    }
    this.record = [];
    this.field = "";
    this.state = START;
    this.sawContent = false;
  }
}

export type CsvSource = string | Uint8Array | ArrayBuffer | ReadableStream<Uint8Array | string> | AsyncIterable<Uint8Array | string> | Iterable<Uint8Array | string>;

async function* chunksOf(source: CsvSource): AsyncGenerator<Uint8Array | string> {
  if (typeof source === "string") {
    yield source;
  } else if (source instanceof Uint8Array) {
    yield source;
  } else if (source instanceof ArrayBuffer) {
    yield new Uint8Array(source);
  } else if (Symbol.asyncIterator in source) {
    yield* source as AsyncIterable<Uint8Array | string>;
  } else if (typeof (source as { getReader?: unknown }).getReader === "function") {
    const reader = (source as unknown as ReadableStream<Uint8Array | string>).getReader();
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) return;
        yield next.value;
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  } else {
    yield* source as Iterable<Uint8Array | string>;
  }
}

/**
 * Reads records one at a time from a string, bytes, a web stream or an async iterable of either. Memory is bounded by
 * one chunk plus one record. A multi-byte character split across chunks decodes correctly. Throws `CsvError`.
 */
export async function* parseCsv(source: CsvSource, limits: Partial<CsvLimits> = {}): AsyncGenerator<string[]> {
  const parser = new CsvRecordParser(limits);
  const max = { ...DEFAULT_CSV_LIMITS, ...limits }.maxBytes;
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let bytes = 0;
  const decode = (chunk: Uint8Array | string, last: boolean): string => {
    if (typeof chunk === "string") return chunk;
    try {
      return decoder.decode(chunk, { stream: !last });
    } catch {
      throw new CsvError("invalid_utf8", `The input is not valid UTF-8 near row ${parser.rows + 1}.`, parser.rows + 1);
    }
  };
  for await (const chunk of chunksOf(source)) {
    bytes += typeof chunk === "string" ? Buffer.byteLength(chunk, "utf8") : chunk.byteLength;
    if (bytes > max) throw new CsvError("byte_limit", `The input is larger than ${max} bytes.`, parser.rows + 1);
    yield* parser.feed(decode(chunk, false));
  }
  yield* parser.feed(decode(new Uint8Array(0), true));
  yield* parser.finish();
}

// ---------------------------------------------------------------------------------------------------------------------
// Serializer
// ---------------------------------------------------------------------------------------------------------------------

/**
 * Keeps a spreadsheet from running a cell as a formula: any cell starting with `=`, `+`, `-`, `@`, tab, CR, LF,
 * or leading whitespace followed by a formula trigger gets a leading apostrophe.
 */
export function neutralizeFormula(text: string): string {
  return /^[\t\r\n]|^[\s\uFEFF]*[=+\-@]/.test(text) ? `'${text}` : text;
}

function cellText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? "" : value.toISOString();
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** One CSV cell: formula-neutralized, then quoted when it holds a comma, quote, line break or edge space. */
export function csvCell(value: unknown): string {
  const text = neutralizeFormula(cellText(value));
  return /[",\r\n]|^\s|\s$/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

/** One CSV record, ended with CRLF. */
export const csvLine = (cells: readonly unknown[]): string => `${cells.map(csvCell).join(",")}\r\n`;

/** A file name that is safe in a Content-Disposition header: letters, digits, dot, dash and underscore, ending in `.csv`. */
export function safeCsvFilename(name: string): string {
  const base = name.replace(/\.csv$/i, "").replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+/, "").slice(0, 100);
  return `${base || "export"}.csv`;
}

/**
 * A streamed `text/csv` download. The header goes first, then each row as the source yields it, in ~64 KiB writes. A
 * client that disconnects cancels the source.
 */
export function csvResponse(args: { filename: string; header: readonly string[]; rows: AsyncIterable<readonly unknown[]> | Iterable<readonly unknown[]> }): Response {
  const encoder = new TextEncoder();
  const iterator: AsyncIterator<readonly unknown[]> = Symbol.asyncIterator in args.rows
    ? (args.rows as AsyncIterable<readonly unknown[]>)[Symbol.asyncIterator]()
    : (async function* () { yield* args.rows as Iterable<readonly unknown[]>; })();
  let headerSent = false;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let buffer = headerSent ? "" : csvLine(args.header);
      headerSent = true;
      while (buffer.length < 65_536) {
        const next = await iterator.next();
        if (next.done) {
          if (buffer) controller.enqueue(encoder.encode(buffer));
          controller.close();
          return;
        }
        buffer += csvLine(next.value);
      }
      controller.enqueue(encoder.encode(buffer));
    },
    async cancel() {
      await iterator.return?.();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="${safeCsvFilename(args.filename)}"`,
      "x-content-type-options": "nosniff",
      "cache-control": "no-store",
    },
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------------------------------------------------

export const MAX_IMPORT_ROWS = 10_000;
const MAX_IMPORT_BYTES = 8 * 1024 * 1024;
const MAX_TRAIT_COLUMNS = 100;
const MAX_TRAIT_VALUE_CHARS = 1024;
const TRAIT_KEY = /^[A-Za-z_][A-Za-z0-9_ .:-]{0,63}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ConsentStatus = z.enum(["subscribed", "unsubscribed", "not_subscribed"]);
type ConsentStatusValue = z.infer<typeof ConsentStatus>;
const Tcpa = z.object({ sender_id: z.string().trim().min(1).max(64), disclosure_copy_hash: z.string().regex(/^[0-9a-f]{64}$/) });
const SourceName = z.string().trim().regex(/^[A-Za-z0-9_.:-]{1,48}$/);

export type ImportOptions = {
  readonly source: string;
  readonly defaultConsent: { readonly email?: ConsentStatusValue; readonly sms?: ConsentStatusValue };
  readonly tcpa?: z.infer<typeof Tcpa>;
  readonly reportSkips?: boolean;
};

type Identifier = "email" | "phone" | "external_id" | "customer_id";
type Plan = {
  readonly identifiers: ReadonlyMap<Identifier, number>;
  readonly consent: ReadonlyMap<"email" | "sms", number>;
  readonly traits: ReadonlyMap<string, number>;
  readonly width: number;
};

/** Maps the header row to columns. Returns a message when the header cannot be imported. */
export function planImportHeader(header: readonly string[]): Plan | string {
  const identifiers = new Map<Identifier, number>();
  const consent = new Map<"email" | "sms", number>();
  const traits = new Map<string, number>();
  const seen = new Set<string>();
  for (const [index, raw] of header.entries()) {
    const name = raw.trim();
    const lower = name.toLowerCase();
    if (!name) return `Header column ${index + 1} is empty.`;
    if (seen.has(lower)) return `Header column "${name.slice(0, 64)}" appears more than once.`;
    seen.add(lower);
    if (lower === "email" || lower === "phone" || lower === "external_id" || lower === "customer_id") identifiers.set(lower, index);
    else if (lower === "email_consent") consent.set("email", index);
    else if (lower === "sms_consent") consent.set("sms", index);
    else {
      if (!TRAIT_KEY.test(name) || FORBIDDEN_KEYS.has(name)) return `Header column ${index + 1} is not a valid trait name.`;
      traits.set(name, index);
    }
  }
  if (identifiers.size === 0) return "The header needs at least one of email, phone, external_id or customer_id.";
  if (traits.size > MAX_TRAIT_COLUMNS) return `The header has more than ${MAX_TRAIT_COLUMNS} trait columns.`;
  return { identifiers, consent, traits, width: header.length };
}

export type ImportRow = {
  readonly input: ProfileUpsert;
  /** The requested consent rows, before the current state is consulted. */
  readonly traits: Readonly<Record<string, string>>;
  readonly consent: ReadonlyArray<{ readonly channel: "email" | "sms"; readonly status: ConsentStatusValue }>;
};

/** Validates one data row. Returns the upsert input, or a message that names the problem without echoing the value. */
export function buildImportRow(plan: Plan, cells: readonly string[], options: ImportOptions): ImportRow | string {
  if (cells.length !== plan.width) return `Expected ${plan.width} fields but found ${cells.length}.`;
  const cell = (index: number | undefined): string => (index === undefined ? "" : (cells[index] ?? "").trim());
  const email = cell(plan.identifiers.get("email"));
  const phone = cell(plan.identifiers.get("phone"));
  const externalId = cell(plan.identifiers.get("external_id"));
  const customerId = cell(plan.identifiers.get("customer_id"));
  if (!email && !phone && !externalId && !customerId) return "The row has no email, phone, external_id or customer_id.";
  if (email && !z.string().email().max(320).safeParse(email).success) return "email is not a valid address.";
  if (phone && (phone.length > 40 || canonicalPhoneDigits(phone) === undefined)) return "phone is not a valid number.";
  if (externalId.length > 128) return "external_id is longer than 128 characters.";
  if (customerId.length > 128) return "customer_id is longer than 128 characters.";
  const traits: Record<string, string> = {};
  for (const [key, index] of plan.traits) {
    const value = cell(index);
    if (!value) continue;
    if (value.length > MAX_TRAIT_VALUE_CHARS) return `Trait "${key.slice(0, 64)}" is longer than ${MAX_TRAIT_VALUE_CHARS} characters.`;
    traits[key] = value;
  }
  const consent: Array<{ channel: "email" | "sms"; status: ConsentStatusValue }> = [];
  for (const channel of ["email", "sms"] as const) {
    const raw = cell(plan.consent.get(channel)).toLowerCase();
    const address = channel === "email" ? email : phone;
    let status: ConsentStatusValue | undefined;
    if (raw) {
      const parsed = ConsentStatus.safeParse(raw);
      if (!parsed.success) return `${channel}_consent must be subscribed, unsubscribed or not_subscribed.`;
      if (!address) return `${channel}_consent is set but the row has no ${channel === "email" ? "email" : "phone"}.`;
      status = parsed.data;
    } else if (address) {
      status = options.defaultConsent[channel];
    }
    if (!status) continue;
    if (channel === "sms" && status === "subscribed" && !options.tcpa) {
      return "sms_consent=subscribed needs tcpa_sender_id and tcpa_disclosure_hash (SMS marketing consent proof).";
    }
    consent.push({ channel, status });
  }
  const input = ProfileUpsertSchema.safeParse({
    ...(email ? { email } : {}),
    ...(phone ? { phone } : {}),
    ...(externalId ? { external_id: externalId } : {}),
    ...(customerId ? { customer_id: customerId } : {}),
    attributes: traits,
    consent: consent.map(entry => ({
      channel: entry.channel, purpose: "marketing", status: entry.status, source: options.source,
      ...(entry.channel === "sms" && entry.status === "subscribed" && options.tcpa
        ? { tcpa_evidence: { opt_in_method: "import", sender_id: options.tcpa.sender_id, disclosure_copy_hash: options.tcpa.disclosure_copy_hash } }
        : {}),
    })),
  });
  if (!input.success) return input.error.issues[0]?.message ?? "The row is invalid.";
  return { input: input.data, traits, consent };
}

type Row = { row: number; message: string };
type SkipReason = "duplicate" | "unchanged" | "refused";
export type ImportResult = {
  imported: number;
  updated: number;
  skipped: number;
  skip_counts?: Record<SkipReason, number>;
  errors: Row[];
  warnings: Row[];
};

function skip(result: ImportResult, reason: SkipReason): void {
  result.skipped++;
  if (result.skip_counts) result.skip_counts[reason]++;
}

const RANK_STATUS = sql`CASE l.status WHEN 'suppressed' THEN 0 WHEN 'unsubscribed' THEN 1 WHEN 'not_subscribed' THEN 2 WHEN 'pending_double_opt_in' THEN 3 ELSE 4 END`;

async function currentConsent(deps: Deps, workspaceId: string, profileId: string, nowIso: string): Promise<Map<string, string>> {
  const { rows } = await deps.db.execute<{ channel: string; status: string }>(sql`
    SELECT DISTINCT ON (l.channel) l.channel, l.status FROM cdp_consent_ledger l
    WHERE l.workspace_id = ${workspaceId}::uuid AND l.profile_id = ${profileId}::uuid AND l.purpose = 'marketing'
      AND l.channel IN ('email','sms') AND l.effective_at <= ${nowIso}::timestamptz
      AND NOT EXISTS (SELECT 1 FROM cdp_split_grants g WHERE g.consent_id = l.consent_id)
    ORDER BY l.channel, l.effective_at DESC, (l.endpoint_id IS NOT NULL) DESC, ${RANK_STATUS}`);
  return new Map(rows.map(r => [r.channel, r.status]));
}

/**
 * Imports parsed rows one profile at a time through `upsertProfile`, so erasure tombstones, the IDR policy and endpoint
 * ownership are enforced exactly as on POST /cdp/profiles. A person is matched by any identifier already on a profile.
 */
export async function importProfileRows(
  deps: Deps, workspaceId: string, plan: Plan, rows: AsyncIterable<string[]>, options: ImportOptions,
): Promise<ImportResult> {
  const result: ImportResult = { imported: 0, updated: 0, skipped: 0, errors: [], warnings: [] };
  const seen = options.reportSkips ? new Set<string>() : undefined;
  if (seen) result.skip_counts = { duplicate: 0, unchanged: 0, refused: 0 };
  const touched: string[] = [];
  let rowNo = 0;
  let unexpected = 0;
  for await (const cells of rows) {
    rowNo++;
    const built = buildImportRow(plan, cells, options);
    if (typeof built === "string") {
      result.errors.push({ row: rowNo, message: built });
      continue;
    }
    try {
      // A repeated row may follow a changed trait or an opt-out. Classify it only after checking current state.
      const key = seen ? JSON.stringify(built.input) : "";
      await importOne(deps, workspaceId, rowNo, built, result, touched, seen?.has(key) ?? false);
      seen?.add(key);
    } catch {
      // One failed row must not discard the rows already written. Give up only when the database keeps failing.
      result.errors.push({ row: rowNo, message: "The row could not be written." });
      if (++unexpected > 20) throw new Error("csv import aborted after repeated write failures");
    }
  }
  // One real-time evaluation for the whole file. A file past the real-time bound is a bulk load, left to the materializer.
  await triggerRealtimeAudiences(deps, workspaceId, touched, "profile_upsert");
  return result;
}

async function importOne(deps: Deps, workspaceId: string, rowNo: number, built: ImportRow, result: ImportResult, touched: string[], repeated: boolean): Promise<void> {
  const nowIso = nowOf(deps).toISOString();
  const { input } = built;
  const ids = extractNormalizedIdentities({
    customerId: input.customer_id ?? null, email: input.email ?? null, phone: input.phone ?? null, externalId: input.external_id ?? null,
  });
  const owners = ids.length === 0 ? [] : (await deps.db.execute<{ profile_id: string }>(sql`
    SELECT DISTINCT profile_id FROM cdp_identities
    WHERE workspace_id = ${workspaceId}::uuid
      AND (id_type, id_value_norm) IN (SELECT t.a, t.b FROM unnest(${sql.param(ids.map(i => i.idType))}::text[], ${sql.param(ids.map(i => i.idValueNorm))}::text[]) AS t(a, b))`)).rows;
  if (owners.length > 1) {
    skip(result, "refused");
    result.warnings.push({ row: rowNo, message: "The identifiers belong to different profiles, so the row was not imported." });
    return;
  }
  const consent: ProfileUpsert["consent"] = input.consent ?? [];
  if (owners.length === 0) {
    const out = await upsertProfile(deps, workspaceId, input, { realtime: false, protectOptOut: true });
    if (out.status === 201) {
      for (const skipped of out.skipped_consent ?? []) {
        result.warnings.push({ row: rowNo, message: `${skipped.channel} consent was not changed because the person is ${skipped.reason}.` });
      }
      result.imported++;
      touched.push(out.profile_id);
    } else refused(result, rowNo, out.error);
    return;
  }
  const profileId = owners[0]!.profile_id;
  const [profile, identities, current, suppressedEndpoints] = await Promise.all([
    deps.db.execute<{ attributes: Record<string, unknown>; suppressed_at: string | null }>(sql`
      SELECT attributes, suppressed_at FROM cdp_profiles WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${profileId}::uuid`),
    deps.db.execute<{ id_type: string; id_value_norm: string }>(sql`
      SELECT id_type, id_value_norm FROM cdp_identities WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${profileId}::uuid`),
    currentConsent(deps, workspaceId, profileId, nowIso),
    deps.db.execute<{ channel: string }>(sql`
      SELECT DISTINCT channel FROM cdp_channel_endpoints
      WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${profileId}::uuid AND status = 'suppressed'`),
  ]);
  const attributes = profile.rows[0]?.attributes ?? {};
  const held = new Set(identities.rows.map(r => `${r.id_type}:${r.id_value_norm}`));
  const epSuppressed = new Set(suppressedEndpoints.rows.map(r => r.channel));
  let changed = ids.some(i => !held.has(`${i.idType}:${i.idValueNorm}`));
  for (const [key, value] of Object.entries(built.traits)) {
    if (attributes[key] !== value) changed = true;
  }
  // An import never reverses an unsubscribe or a suppression (also re-checked inside upsertProfile's lock).
  const applied: typeof consent = [];
  let heldConsent = false;
  for (const entry of consent) {
    const now = current.get(entry.channel);
    if (now === entry.status) continue;
    const isSuppressed = now === "suppressed" || epSuppressed.has(entry.channel) || (entry.status === "subscribed" && profile.rows[0]?.suppressed_at != null);
    const blocked = isSuppressed || (now === "unsubscribed" && entry.status !== "unsubscribed");
    if (blocked) {
      heldConsent = true;
      result.warnings.push({ row: rowNo, message: `${entry.channel} consent was not changed because the person is ${isSuppressed ? "suppressed" : "unsubscribed"}.` });
      continue;
    }
    applied.push(entry);
  }
  if (!changed && applied.length === 0) {
    skip(result, heldConsent ? "refused" : repeated ? "duplicate" : "unchanged");
    return;
  }
  const out = await upsertProfile(deps, workspaceId, { ...input, profile_id: profileId, consent: applied }, { realtime: false, protectOptOut: true });
  if (out.status === 201) {
    for (const skipped of out.skipped_consent ?? []) {
      result.warnings.push({ row: rowNo, message: `${skipped.channel} consent was not changed because the person is ${skipped.reason}.` });
    }
    if (!changed && applied.length > 0 && (out.skipped_consent?.length ?? 0) === applied.length) {
      skip(result, "refused");
      return;
    }
    result.updated++;
    touched.push(out.profile_id);
  } else refused(result, rowNo, out.error);
}

function refused(result: ImportResult, row: number, error: string): void {
  skip(result, "refused");
  const message = error === "profile_erased" ? "The person was erased, so the row was not imported."
    : error === "identity_policy_conflict" ? "The identity policy refused the row."
    : "An identifier belongs to another profile, so the row was not imported.";
  result.warnings.push({ row, message });
}

const JsonImportBody = z.object({
  csv: z.string(),
  default_consent: z.object({ email: ConsentStatus.optional(), sms: ConsentStatus.optional() }).strict().optional(),
  source: SourceName.optional(),
  tcpa: Tcpa.optional(),
}).strict();

function mediaType(header: string | undefined): { type: string; charset?: string } {
  const [type = "", ...params] = (header ?? "").split(";");
  const charset = params.map(p => p.trim().toLowerCase()).find(p => p.startsWith("charset="))?.slice(8).replaceAll('"', "");
  return { type: type.trim().toLowerCase(), ...(charset ? { charset } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------------
// Export
// ---------------------------------------------------------------------------------------------------------------------

export const EXPORT_COLUMNS = ["profile_id", "email", "phone", "external_id", "suppressed", "created_at", "attributes"] as const;
const EXPORT_PAGE = 500;

type ExportRow = {
  profile_id: string; email: string | null; phone: string | null; external_id: string | null;
  suppressed_at: string | null; created_at: string; attributes: Record<string, unknown>;
};

const exportSelect = sql`p.profile_id, p.attributes, p.suppressed_at, p.created_at,
  (SELECT e.address_or_token FROM cdp_channel_endpoints e WHERE e.workspace_id = p.workspace_id AND e.profile_id = p.profile_id AND e.channel = 'email'
    ORDER BY (e.status = 'active') DESC, e.created_at, e.endpoint_id LIMIT 1) AS email,
  (SELECT e.address_or_token FROM cdp_channel_endpoints e WHERE e.workspace_id = p.workspace_id AND e.profile_id = p.profile_id AND e.channel = 'sms'
    ORDER BY (e.status = 'active') DESC, e.created_at, e.endpoint_id LIMIT 1) AS phone,
  (SELECT i.id_value_norm FROM cdp_identities i WHERE i.workspace_id = p.workspace_id AND i.profile_id = p.profile_id AND i.id_type = 'external_id'
    ORDER BY i.first_seen_at, i.id_value_norm LIMIT 1) AS external_id`;

/**
 * Pages through profiles by keyset on profile_id, `EXPORT_PAGE` at a time, so memory stays flat however large the set is.
 * Pages are separate reads, so the export is not a point-in-time snapshot.
 */
async function* exportRows(deps: Deps, workspaceId: string, page: (after: string | undefined) => PromiseLike<{ rows: unknown[] }>): AsyncGenerator<unknown[]> {
  const { graph } = await runWithWorkspaceScope(workspaceId, () => loadDataGraph(deps.db, workspaceId));
  let after: string | undefined;
  for (;;) {
    const { rows } = await runWithWorkspaceScope(workspaceId, () => page(after)) as { rows: ExportRow[] };
    for (const r of rows) {
      const attributes = filterRowByPrivacy(graph, graph.parentModel, r.attributes ?? {}, "internal_personalization").row;
      yield [r.profile_id, r.email, r.phone, r.external_id, r.suppressed_at ? "true" : "false", new Date(r.created_at).toISOString(), attributes];
    }
    if (rows.length < EXPORT_PAGE) return;
    after = rows.at(-1)!.profile_id;
  }
}

export function mountCsvIoRoutes(
  admin: Hono,
  deps: Deps,
  workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
): void {
  admin.post("/workspaces/:ws/cdp/profiles/import-csv", async c => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const media = mediaType(c.req.header("content-type"));
    const query = c.req.query();
    let source: CsvSource;
    let optionInput: Record<string, unknown> = {
      source: query.source,
      default_consent: query.default_email_consent || query.default_sms_consent
        ? { email: query.default_email_consent || undefined, sms: query.default_sms_consent || undefined } : undefined,
      tcpa: query.tcpa_sender_id || query.tcpa_disclosure_hash
        ? { sender_id: query.tcpa_sender_id, disclosure_copy_hash: query.tcpa_disclosure_hash } : undefined,
    };
    if (media.type === "text/csv" || media.type === "application/csv") {
      if (media.charset && media.charset !== "utf-8") return c.json({ error: "unsupported_charset" }, 415);
      source = c.req.raw.body ?? "";
    } else if (media.type === "application/json") {
      const body = JsonImportBody.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues.map(i => ({ path: i.path, message: i.message })) }, 400);
      optionInput = { ...optionInput, ...Object.fromEntries(Object.entries(body.data).filter(([k, v]) => k !== "csv" && v !== undefined)) };
      source = body.data.csv;
    } else {
      return c.json({ error: "unsupported_media_type", accepted: ["text/csv", "application/json"] }, 415);
    }
    const parsedOptions = z.object({
      source: SourceName.optional(), default_consent: z.object({ email: ConsentStatus.optional(), sms: ConsentStatus.optional() }).optional(), tcpa: Tcpa.optional(),
    }).safeParse(optionInput);
    if (!parsedOptions.success) return c.json({ error: "invalid_options", issues: parsedOptions.error.issues.map(i => ({ path: i.path, message: i.message })) }, 400);
    const options: ImportOptions = {
      reportSkips: query.report === "skips",
      source: parsedOptions.data.source ?? "csv_import",
      defaultConsent: parsedOptions.data.default_consent ?? {},
      ...(parsedOptions.data.tcpa ? { tcpa: parsedOptions.data.tcpa } : {}),
    };

    const records = parseCsv(source, { maxRows: MAX_IMPORT_ROWS + 1, maxBytes: MAX_IMPORT_BYTES });
    try {
      const head = await records.next();
      if (head.done) return c.json({ error: "empty_csv" }, 400);
      const plan = planImportHeader(head.value);
      if (typeof plan === "string") return c.json({ error: "invalid_header", message: plan }, 400);
      // Parse everything first: a malformed file or one over the row cap is refused before any profile is written.
      const rows: string[][] = [];
      for await (const record of records) rows.push(record);
      const result = await importProfileRows(deps, w.id, plan, (async function* () { yield* rows; })(), options);
      return c.json(result);
    } catch (err) {
      if (err instanceof CsvError) {
        const status = err.code === "row_limit" || err.code === "byte_limit" ? 413 : 400;
        return c.json({ error: err.code === "row_limit" ? "too_many_rows" : "invalid_csv", code: err.code, message: err.message, row: err.row, ...(status === 413 ? { max_rows: MAX_IMPORT_ROWS } : {}) }, status);
      }
      throw err;
    }
  });

  admin.get("/workspaces/:ws/cdp/audiences/:audienceId/export.csv", async c => {
    const w = await workspaceOf(c.req.param("ws"));
    const id = c.req.param("audienceId");
    if (!w || !UUID_RE.test(id)) return c.json({ error: "not_found" }, 404);
    const audienceId = id.toLowerCase();
    const [found, readiness] = await Promise.all([
      deps.db.execute<{ graph_usable: boolean }>(sql`SELECT graph_usable FROM cdp_audiences WHERE workspace_id = ${w.id}::uuid AND audience_id = ${audienceId}::uuid`),
      deps.db.execute<{ audiences_ready: boolean }>(sql`SELECT audiences_ready FROM cdp_data_graphs WHERE workspace_id = ${w.id}::uuid LIMIT 1`),
    ]);
    if (!found.rowCount) return c.json({ error: "not_found" }, 404);
    if (readiness.rows[0] && readiness.rows[0].audiences_ready === false) {
      return c.json({ error: "audiences_rebuilding" }, 409);
    }
    if (found.rows[0]!.graph_usable === false) {
      return c.json({ error: "audience_graph_unusable" }, 409);
    }
    const rows = exportRows(deps, w.id, after => deps.db.execute(sql`
      SELECT ${exportSelect} FROM cdp_profiles p
      WHERE p.workspace_id = ${w.id}::uuid AND p.audiences_cache ->> ${audienceId}::text = 'true'
        ${after ? sql`AND p.profile_id > ${after}::uuid` : sql``}
      ORDER BY p.profile_id LIMIT ${EXPORT_PAGE}`));
    return csvResponse({ filename: `audience-${audienceId}.csv`, header: EXPORT_COLUMNS, rows });
  });

  admin.get("/workspaces/:ws/cdp/lists/:listId/export.csv", async c => {
    const w = await workspaceOf(c.req.param("ws"));
    const id = c.req.param("listId");
    if (!w || !UUID_RE.test(id)) return c.json({ error: "not_found" }, 404);
    const listId = id.toLowerCase();
    const found = await deps.db.execute(sql`SELECT 1 FROM cdp_lists WHERE workspace_id = ${w.id}::uuid AND list_id = ${listId}::uuid`);
    if (!found.rowCount) return c.json({ error: "not_found" }, 404);
    const rows = exportRows(deps, w.id, after => deps.db.execute(sql`
      SELECT ${exportSelect} FROM cdp_list_memberships m
      JOIN cdp_profiles p ON p.workspace_id = m.workspace_id AND p.profile_id = m.profile_id
      WHERE m.workspace_id = ${w.id}::uuid AND m.list_id = ${listId}::uuid
        ${after ? sql`AND m.profile_id > ${after}::uuid` : sql``}
      ORDER BY m.profile_id LIMIT ${EXPORT_PAGE}`));
    return csvResponse({ filename: `list-${listId}.csv`, header: EXPORT_COLUMNS, rows });
  });
}
