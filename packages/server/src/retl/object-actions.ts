import { createHash } from "node:crypto";
import { evaluateColumnAccess } from "@archwayai/connections-cdp";
import type { SchemaGraph } from "@archwayai/connections-cdp";
import { klaviyoAdapter } from "@archwayai/connections-destinations";
import { readBoundedText } from "@archwayai/connections-sdk";
import { applyConsentGate, ConsentScope, parseEvent, satisfies } from "@archwayai/connections-spec";
import type { ConsentCategory } from "@archwayai/connections-spec";
import { z } from "zod";
import { loopbackOrigin } from "../warehouses/common.ts";
import type { WarehouseRow } from "../warehouses/common.ts";

/**
 * Direct CRM and ESP object sync: one warehouse row becomes one record in HubSpot, Salesforce or Klaviyo.
 * Every mapped column passes the Data Graph firewall for `external_destination` before anything is planned,
 * and every written record passes the consent gate. Deletes carry only the match key and skip the gate,
 * so a withdrawal can still remove the record.
 */

export const OBJECT_TARGETS = [
  "hubspot_contact", "hubspot_company", "hubspot_deal", "salesforce_contact", "salesforce_account", "klaviyo_profile",
] as const;
export type ObjectTarget = typeof OBJECT_TARGETS[number];
export const OBJECT_SYNC_MODES = ["upsert", "insert_only", "update_only", "mirror_delete"] as const;
export type ObjectSyncMode = typeof OBJECT_SYNC_MODES[number];

type Family = "hubspot" | "salesforce" | "klaviyo";
type TargetDef = {
  readonly family: Family;
  readonly object: string;
  readonly requiredScope: ConsentCategory;
  readonly deleteMode: "archive" | "delete";
  readonly field: RegExp;
  readonly matchField: RegExp;
  readonly batch: number;
};

const HUBSPOT_FIELD = /^[a-z][a-z0-9_]{0,63}$/;
const SALESFORCE_FIELD = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const KLAVIYO_FIELD = /^(?:email|phone_number|external_id|first_name|last_name|organization|title|locale|properties\.[A-Za-z0-9_]{1,50})$/;

/** What differs per target, in one table. Person records that feed messaging (Klaviyo) need marketing consent. */
export const OBJECT_TARGET_DEFS: Readonly<Record<ObjectTarget, TargetDef>> = {
  hubspot_contact: { family: "hubspot", object: "contacts", requiredScope: "analytics", deleteMode: "archive", field: HUBSPOT_FIELD, matchField: HUBSPOT_FIELD, batch: 100 },
  hubspot_company: { family: "hubspot", object: "companies", requiredScope: "analytics", deleteMode: "archive", field: HUBSPOT_FIELD, matchField: HUBSPOT_FIELD, batch: 100 },
  hubspot_deal: { family: "hubspot", object: "deals", requiredScope: "analytics", deleteMode: "archive", field: HUBSPOT_FIELD, matchField: HUBSPOT_FIELD, batch: 100 },
  salesforce_contact: { family: "salesforce", object: "Contact", requiredScope: "analytics", deleteMode: "delete", field: SALESFORCE_FIELD, matchField: SALESFORCE_FIELD, batch: 200 },
  salesforce_account: { family: "salesforce", object: "Account", requiredScope: "analytics", deleteMode: "delete", field: SALESFORCE_FIELD, matchField: SALESFORCE_FIELD, batch: 200 },
  klaviyo_profile: { family: "klaviyo", object: "profile", requiredScope: "marketing", deleteMode: "delete", field: KLAVIYO_FIELD, matchField: /^(?:email|phone_number|external_id)$/, batch: 1 },
};

const column = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);
const mapping = z.strictObject({ source_column: column, target_field: z.string().min(1).max(64) });

export const ObjectSyncSpecSchema = z.strictObject({
  target: z.enum(OBJECT_TARGETS),
  sync_mode: z.enum(OBJECT_SYNC_MODES),
  /** Data Graph model the rows come from; its column classifications decide what may leave. */
  model: z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,62}$/),
  /** Upserts by Salesforce external id or HubSpot unique property need that field to be one on the vendor side. */
  match_key: mapping,
  field_mappings: z.array(mapping).max(100).default([]),
  /** mirror_delete only: rows whose flag column is truthy are removed with the target's delete mode. */
  delete_behavior: z.strictObject({ flag_column: column, mode: z.enum(["archive", "delete"]) }).optional(),
  consent: z.strictObject({ column: column.optional(), default_scope: ConsentScope.default("unknown") }).default({ default_scope: "unknown" }),
}).superRefine((spec, ctx) => {
  const def = OBJECT_TARGET_DEFS[spec.target];
  if (!def.matchField.test(spec.match_key.target_field)) ctx.addIssue({ code: "custom", path: ["match_key", "target_field"], message: "unsupported match field for this target" });
  const seen = new Set([spec.match_key.target_field]);
  spec.field_mappings.forEach(({ target_field: field }, index) => {
    if (!def.field.test(field)) ctx.addIssue({ code: "custom", path: ["field_mappings", index, "target_field"], message: "unsupported field name for this target" });
    if (seen.has(field)) ctx.addIssue({ code: "custom", path: ["field_mappings", index, "target_field"], message: "duplicate target field" });
    seen.add(field);
  });
  if (spec.sync_mode === "mirror_delete") {
    if (spec.target === "klaviyo_profile" && spec.match_key.target_field === "external_id") {
      ctx.addIssue({ code: "custom", path: ["match_key", "target_field"], message: "Klaviyo profile deletion requires email or phone_number" });
    }
    if (!spec.delete_behavior) ctx.addIssue({ code: "custom", path: ["delete_behavior"], message: "mirror_delete requires delete_behavior" });
    else if (spec.delete_behavior.mode !== def.deleteMode) {
      ctx.addIssue({ code: "custom", path: ["delete_behavior", "mode"], message: `${spec.target} supports only ${def.deleteMode}` });
    }
  } else if (spec.delete_behavior) {
    ctx.addIssue({ code: "custom", path: ["delete_behavior"], message: "delete_behavior applies to mirror_delete only" });
  }
});
export type ObjectSyncSpec = z.output<typeof ObjectSyncSpecSchema>;

export type PrivacyViolation = { readonly column: string; readonly privacy: string; readonly reason: string };

export class ObjectActionError extends Error {
  readonly code: "invalid_spec" | "privacy_blocked" | "invalid_credentials";
  readonly violations: readonly PrivacyViolation[];
  constructor(code: ObjectActionError["code"], message: string, violations: readonly PrivacyViolation[] = []) {
    super(message);
    this.name = "ObjectActionError";
    this.code = code;
    this.violations = violations;
  }
}

/** Parses the spec and runs every mapped column through the firewall. `sync_blocked`, `redacted`, `blocked` and unknown columns fail. */
export function parseObjectSyncSpec(input: unknown, graph: SchemaGraph): ObjectSyncSpec {
  const parsed = ObjectSyncSpecSchema.safeParse(input);
  if (!parsed.success) {
    throw new ObjectActionError("invalid_spec", parsed.error.issues.slice(0, 5).map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; "));
  }
  const spec = parsed.data;
  const violations: PrivacyViolation[] = [];
  for (const { source_column: name } of [spec.match_key, ...spec.field_mappings]) {
    const verdict = evaluateColumnAccess(graph, spec.model, name, "external_destination");
    if (!verdict.allowed) violations.push({ column: name, privacy: verdict.privacy, reason: verdict.reason ?? "blocked by the privacy firewall" });
  }
  if (violations.length) throw new ObjectActionError("privacy_blocked", "mapped columns are blocked from external destinations", violations);
  return spec;
}

type Op = "upsert" | "insert" | "update" | "delete";
export type OutcomeStatus = "ok" | "skipped" | "planned" | "blocked" | "rejected" | "retry" | "reauth";
export type ObjectActionOutcome = {
  readonly index: number;
  readonly op: Op;
  readonly status: OutcomeStatus;
  readonly reason?: string;
  /** First 16 hex of SHA-256 of the match value. Reports never carry raw values. */
  readonly match_hash: string;
  readonly fields: readonly string[];
};
export type ObjectActionReport = {
  readonly target: ObjectTarget;
  readonly sync_mode: ObjectSyncMode;
  readonly dry_run: boolean;
  readonly totals: Readonly<Record<OutcomeStatus, number>>;
  readonly outcomes: readonly ObjectActionOutcome[];
};

type Scalar = string | number | boolean | null;
type Ready = { index: number; op: Op; match: string; matchHash: string; fields: Record<string, Scalar> };
type Settled = { index: number; status: OutcomeStatus; reason?: string };

const hashOf = (value: string) => createHash("sha256").update(value).digest("hex");
const TRUTHY = new Set(["true", "1", "t", "yes", "y"]);
const FALSY = new Set(["false", "0", "f", "no", "n"]);

function deletionFlag(value: unknown, index: number): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "string") {
    const flag = String(value).trim().toLowerCase();
    if (TRUTHY.has(flag)) return true;
    if (FALSY.has(flag)) return false;
  }
  throw new ObjectActionError("invalid_spec", `row ${index}: mirror_delete needs an explicit true or false flag`);
}

function cell(row: WarehouseRow, name: string): unknown {
  return Object.hasOwn(row, name) ? row[name] : undefined;
}

function scalar(value: unknown): Scalar | undefined {
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? undefined : value.toISOString();
  if (typeof value === "string") return value.length <= 1024 ? value : undefined;
  return undefined;
}

function matchValue(target: ObjectTarget, value: unknown): string | undefined {
  const text = typeof value === "string" ? value.trim() : typeof value === "number" || typeof value === "bigint" ? String(value) : undefined;
  if (!text || text.length > 255 || [...text].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)) return undefined;
  if (target === "klaviyo_profile" && /["\\]/.test(text)) return undefined;
  return text;
}

type Prepared = { ready: Ready } | { settled: Settled & { op: Op; matchHash: string } };

function prepare(spec: ObjectSyncSpec, row: WarehouseRow, index: number, now: Date): Prepared {
  const def = OBJECT_TARGET_DEFS[spec.target];
  const deleting = spec.sync_mode === "mirror_delete" && spec.delete_behavior !== undefined &&
    deletionFlag(cell(row, spec.delete_behavior.flag_column), index);
  const op: Op = deleting ? "delete" : spec.sync_mode === "insert_only" ? "insert" : spec.sync_mode === "update_only" ? "update" : "upsert";
  const match = matchValue(spec.target, cell(row, spec.match_key.source_column));
  if (match === undefined) return { settled: { index, op, matchHash: "", status: "rejected", reason: "invalid_match_key" } };
  const matchHash = hashOf(match).slice(0, 16);
  if (op === "delete") return { ready: { index, op, match, matchHash, fields: {} } };

  const extra: Record<string, Scalar> = { [spec.match_key.target_field]: match };
  for (const { source_column: name, target_field: field } of spec.field_mappings) {
    const value = scalar(cell(row, name) ?? null);
    if (value === undefined) return { settled: { index, op, matchHash, status: "rejected", reason: "unsupported_value" } };
    extra[field] = value;
  }
  let scope: ConsentScope = spec.consent.default_scope;
  if (spec.consent.column) {
    const stated = ConsentScope.safeParse(String(cell(row, spec.consent.column) ?? "").trim().toLowerCase());
    scope = stated.success ? stated.data : "unknown";
  }
  const event = parseEvent({
    type: "identify", event_name: "identify", event_id: `objsync_${matchHash}`, occurred_at: now.toISOString(),
    source: "server", environment: "production", identity: { user_id: `objsync_${matchHash}` }, traits: { extra }, consent: { scope },
  });
  if (!event.ok) return { settled: { index, op, matchHash, status: "rejected", reason: "unsupported_value" } };
  const gated = applyConsentGate(event.event, scope).traits.extra;
  if (!gated || !satisfies(scope, def.requiredScope)) return { settled: { index, op, matchHash, status: "blocked", reason: "consent" } };
  return { ready: { index, op, match, matchHash, fields: { ...gated } } };
}

export type ObjectActionRuntime = {
  readonly credentials: { readonly token: string; readonly instance_url?: string };
  readonly fetch?: typeof fetch;
  /** Offline HTTP tests only. Never resolved from a request or a connection. */
  readonly loopbackOrigin?: string;
  readonly now?: () => Date;
};

class VendorFailure extends Error {
  readonly status: "retry" | "reauth" | "rejected";
  constructor(status: VendorFailure["status"], reason: string) {
    super(reason);
    this.status = status;
  }
}

/** 401/403 need new credentials; 408/425/429/5xx and network failures can be retried; any other 4xx is a rejection. */
export function classifyVendorStatus(status: number): "retry" | "reauth" | "rejected" {
  if (status === 401 || status === 403) return "reauth";
  if (status === 408 || status === 425 || status === 429 || status >= 500) return "retry";
  return "rejected";
}

type Http = (method: string, url: string, body?: unknown, allow?: readonly number[]) => Promise<{ status: number; body: Record<string, unknown> | unknown[] }>;

function vendorHttp(runtime: ObjectActionRuntime, family: Family): Http {
  const loopback = loopbackOrigin({ loopbackOrigin: runtime.loopbackOrigin });
  const token = runtime.credentials.token;
  if (typeof token !== "string" || !/^[\x21-\x7e]{1,4096}$/.test(token)) throw new ObjectActionError("invalid_credentials", "invalid vendor credentials");
  const headers: Record<string, string> = family === "klaviyo"
    ? { authorization: `Klaviyo-API-Key ${token}`, revision: klaviyoAdapter.configSchema.parse({}).revision, "content-type": "application/vnd.api+json", accept: "application/vnd.api+json" }
    : { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" };
  return async (method, url, body, allow = []) => {
    const target = new URL(url);
    const sent = loopback ? `${loopback}${target.pathname}${target.search}` : target.href;
    let response: Response;
    try {
      response = await (runtime.fetch ?? fetch)(sent, {
        method, headers, redirect: "manual", signal: AbortSignal.timeout(30_000),
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch {
      throw new VendorFailure("retry", "network");
    }
    if (!response.ok && !allow.includes(response.status)) {
      void response.body?.cancel().catch(() => {});
      throw new VendorFailure(classifyVendorStatus(response.status), `http_${response.status}`);
    }
    try {
      const text = (await readBoundedText(response, 1024 * 1024, { throwOnOverflow: true })).text.trim();
      const parsed: unknown = text ? JSON.parse(text) : {};
      if (!parsed || typeof parsed !== "object") throw new Error();
      return { status: response.status, body: parsed as Record<string, unknown> | unknown[] };
    } catch {
      throw new VendorFailure("retry", "unreadable_response");
    }
  };
}

const ok = (records: readonly Ready[]): Settled[] => records.map(({ index }) => ({ index, status: "ok" }));
const skip = (records: readonly Ready[], reason: string): Settled[] => records.map(({ index }) => ({ index, status: "skipped", reason }));
const results = (body: unknown): Record<string, unknown>[] => {
  const list = body && typeof body === "object" && !Array.isArray(body) ? (body as { results?: unknown }).results : undefined;
  return Array.isArray(list) ? list.filter((item): item is Record<string, unknown> => !!item && typeof item === "object") : [];
};

async function hubspot(def: TargetDef, spec: ObjectSyncSpec, op: Op, chunk: Ready[], http: Http): Promise<Settled[]> {
  const base = `https://api.hubapi.com/crm/v3/objects/${def.object}`;
  const idProperty = spec.match_key.target_field;
  const keyOf = (value: unknown) => String(value ?? "").toLowerCase();
  if (op === "upsert") {
    const { status, body } = await http("POST", `${base}/batch/upsert`, {
      inputs: chunk.map((r) => ({ idProperty, id: r.match, properties: r.fields })),
    });
    if (status === 200) return ok(chunk);
    const written = new Set(results(body).map((item) => keyOf((item.properties as Record<string, unknown> | undefined)?.[idProperty])));
    return chunk.map((r) => written.has(keyOf(r.match)) ? { index: r.index, status: "ok" } : { index: r.index, status: "rejected", reason: "vendor_rejected" });
  }
  const { body } = await http("POST", `${base}/batch/read`, { idProperty, properties: [idProperty], inputs: chunk.map((r) => ({ id: r.match })) });
  const existing = new Map<string, string>();
  for (const item of results(body)) {
    const id = String(item.id ?? "");
    if (/^[0-9]{1,20}$/.test(id)) existing.set(keyOf((item.properties as Record<string, unknown> | undefined)?.[idProperty]), id);
  }
  const found = chunk.filter((r) => existing.has(keyOf(r.match)));
  const missing = chunk.filter((r) => !existing.has(keyOf(r.match)));
  if (op === "insert") {
    if (missing.length) await http("POST", `${base}/batch/create`, { inputs: missing.map((r) => ({ properties: r.fields })) });
    return [...ok(missing), ...skip(found, "exists")];
  }
  if (found.length) {
    const inputs = found.map((r) => ({ id: existing.get(keyOf(r.match))!, ...(op === "update" ? { properties: r.fields } : {}) }));
    await http("POST", `${base}/batch/${op === "update" ? "update" : "archive"}`, { inputs });
  }
  return [...ok(found), ...skip(missing, "not_found")];
}

const SALESFORCE_ID = /^(?:[a-zA-Z0-9]{15}|[a-zA-Z0-9]{18})$/;
const soqlString = (value: string) => `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

function salesforceInstance(runtime: ObjectActionRuntime): string {
  try {
    const url = new URL(runtime.credentials.instance_url ?? "");
    if (url.protocol !== "https:" || !url.hostname.endsWith(".my.salesforce.com") || url.port || url.username || url.password ||
      url.pathname !== "/" || url.search || url.hash) throw new Error();
    return url.origin;
  } catch {
    throw new ObjectActionError("invalid_credentials", "invalid Salesforce instance URL");
  }
}

async function salesforce(def: TargetDef, spec: ObjectSyncSpec, op: Op, chunk: Ready[], http: Http, instance: string): Promise<Settled[]> {
  const api = `${instance}/services/data/v62.0`;
  const external = spec.match_key.target_field;
  const type = def.object;
  const perItem = (records: readonly Ready[], body: unknown): Settled[] => {
    if (!Array.isArray(body) || body.length !== records.length) throw new VendorFailure("retry", "unreadable_response");
    return records.map((r, i) => (body[i] as { success?: unknown } | null)?.success === true
      ? { index: r.index, status: "ok" }
      : { index: r.index, status: "rejected", reason: "vendor_rejected" });
  };
  if (op === "upsert") {
    const { body } = await http("PATCH", `${api}/composite/sobjects/${type}/${external}`, {
      allOrNone: false, records: chunk.map((r) => ({ attributes: { type }, ...r.fields, [external]: r.match })),
    });
    return perItem(chunk, body);
  }
  const soql = `SELECT Id, ${external} FROM ${type} WHERE ${external} IN (${chunk.map((r) => soqlString(r.match)).join(", ")})`;
  const { body } = await http("GET", `${api}/query?q=${encodeURIComponent(soql)}`);
  const records = !Array.isArray(body) && Array.isArray(body.records) ? body.records as Record<string, unknown>[] : [];
  const existing = new Map<string, string>();
  for (const record of records) {
    if (typeof record.Id === "string" && SALESFORCE_ID.test(record.Id)) existing.set(String(record[external] ?? ""), record.Id);
  }
  const found = chunk.filter((r) => existing.has(r.match));
  const missing = chunk.filter((r) => !existing.has(r.match));
  if (op === "insert") {
    if (!missing.length) return skip(found, "exists");
    const created = await http("POST", `${api}/composite/sobjects`, {
      allOrNone: false, records: missing.map((r) => ({ attributes: { type }, ...r.fields, [external]: r.match })),
    });
    return [...perItem(missing, created.body), ...skip(found, "exists")];
  }
  if (!found.length) return skip(missing, "not_found");
  const response = op === "update"
    ? await http("PATCH", `${api}/composite/sobjects`, {
        allOrNone: false, records: found.map((r) => ({ attributes: { type }, id: existing.get(r.match)!, ...r.fields })),
      })
    : await http("DELETE", `${api}/composite/sobjects?ids=${found.map((r) => existing.get(r.match)!).join(",")}&allOrNone=false`);
  return [...perItem(found, response.body), ...skip(missing, "not_found")];
}

const klaviyoProfile = z.object({ type: z.literal("profile"), id: z.string().regex(/^[A-Za-z0-9]{1,64}$/) });
const klaviyoLookup = z.object({
  data: z.array(klaviyoProfile.extend({
    attributes: z.object({ external_id: z.string().nullish(), email: z.string().nullish() }).optional(),
  })),
  links: z.object({ next: z.unknown().optional() }).nullish(),
});
const klaviyoProfiles = "https://a.klaviyo.com/api/profiles/";

async function lookupProfile(http: Http, field: string, value: string) {
  const filter = encodeURIComponent(`equals(${field},"${value}")`);
  const { body } = await http("GET", `${klaviyoProfiles}?filter=${filter}&fields%5Bprofile%5D=external_id,email`);
  const lookup = klaviyoLookup.safeParse(body);
  if (!lookup.success) throw new VendorFailure("retry", "unreadable_response");
  const { data, links } = lookup.data;
  if (data.length > 1 || links?.next != null) throw new VendorFailure("rejected", "ambiguous_match");
  return data[0];
}

const klaviyoTestAccount = z.object({
  data: z.tuple([z.object({ type: z.literal("account"), id: z.string(), attributes: z.object({ test_account: z.literal(true) }) })]),
  links: z.object({ next: z.null().optional() }).nullish(),
});

type EmailChangeDestination = {
  readonly accountId: string;
  readonly destinationId: string;
  readonly runtime: ObjectActionRuntime;
  readonly reviewDigest?: string;
};
type EmailChangeOutcome = {
  readonly destination_id: string;
  readonly status: OutcomeStatus;
  readonly reason?: string;
  readonly review_digest?: string;
};

async function checkEmailChange(
  { accountId, destinationId, runtime, reviewDigest }: EmailChangeDestination, ready: Ready, dryRun: boolean,
): Promise<Omit<EmailChangeOutcome, "destination_id">> {
  const email = ready.fields.email;
  if (typeof email !== "string" || !z.email().max(254).safeParse(email).success) {
    return { status: "rejected", reason: "invalid_email" };
  }
  if (!dryRun && !reviewDigest) return { status: "blocked", reason: "review_required" };
  const http = vendorHttp(runtime, "klaviyo");
  const account = await http("GET", "https://a.klaviyo.com/api/accounts?fields%5Baccount%5D=test_account");
  const target = klaviyoTestAccount.safeParse(account.body);
  if (!target.success || target.data.data[0].id !== accountId) return { status: "blocked", reason: "account_mismatch" };

  const profile = await lookupProfile(http, "external_id", ready.match);
  if (!profile) return { status: "skipped", reason: "not_found" };
  if (profile.attributes?.external_id !== ready.match || profile.attributes.email === undefined) {
    throw new VendorFailure("retry", "unreadable_response");
  }
  const next = await lookupProfile(http, "email", email);
  if (next && next.id !== profile.id) return { status: "blocked", reason: "email_owned_by_another_profile" };
  if (profile.attributes.email?.toLowerCase() === email.toLowerCase()) {
    return { status: "skipped", reason: "unchanged" };
  }
  if (next) return { status: "retry", reason: "inconsistent_lookup" };

  const digest = hashOf(JSON.stringify(["klaviyo-email-v1", destinationId, accountId, profile.id, ready.match, profile.attributes.email, email]));
  if (dryRun) return { status: "planned", review_digest: digest };
  if (reviewDigest !== digest) return { status: "blocked", reason: "stale_review" };

  // The external ID selects the entity. Never change that key, create a profile or merge two profiles.
  const unconfirmed = { status: "blocked", reason: "unconfirmed_update" } as const;
  let acknowledged = false;
  try {
    const { body } = await http("PATCH", `${klaviyoProfiles}${profile.id}/`, {
      data: { type: "profile", id: profile.id, attributes: { email } },
    });
    const updated = z.object({ data: klaviyoProfile }).safeParse(body);
    if (!updated.success || updated.data.data.id !== profile.id) return unconfirmed;
    acknowledged = true;
    const saved = await lookupProfile(http, "external_id", ready.match);
    if (saved?.id !== profile.id || saved.attributes?.external_id !== ready.match ||
        saved.attributes.email?.toLowerCase() !== email.toLowerCase()) return unconfirmed;
    return { status: "ok" };
  } catch (error) {
    // A lost PATCH response or failed verification may hide a committed update.
    if (error instanceof VendorFailure && (acknowledged || error.status === "retry")) return unconfirmed;
    throw error;
  }
}

/** Trusted callers supply workspace-bound destinations. Preview reads only. Each reviewed account settles independently. */
export async function runKlaviyoEmailChange(input: {
  spec: unknown;
  graph: SchemaGraph;
  row: WarehouseRow;
  destinations: readonly EmailChangeDestination[];
  dryRun?: boolean;
}): Promise<EmailChangeOutcome[]> {
  const spec = parseObjectSyncSpec(input.spec, input.graph);
  if (spec.target !== "klaviyo_profile" || spec.sync_mode !== "update_only" ||
      spec.match_key.target_field !== "external_id" || spec.field_mappings.length !== 1 ||
      spec.field_mappings[0]?.target_field !== "email") {
    throw new ObjectActionError("invalid_spec", "email changes require update_only by external_id with one email mapping");
  }
  const ids = input.destinations.map(d => d.destinationId);
  if (!ids.length || ids.some(id => !z.uuid().safeParse(id).success || id !== id.toLowerCase()) || new Set(ids).size !== ids.length) {
    throw new ObjectActionError("invalid_spec", "provide distinct destination IDs");
  }
  const accounts = input.destinations.map(d => d.accountId);
  if (accounts.some(id => !/^[A-Za-z0-9]{1,64}$/.test(id)) || new Set(accounts).size !== accounts.length) {
    throw new ObjectActionError("invalid_spec", "provide distinct Klaviyo account IDs");
  }
  const prepared = prepare(spec, input.row, 0, new Date());
  const results: EmailChangeOutcome[] = [];
  for (const destination of input.destinations) {
    const destination_id = destination.destinationId;
    try {
      const result = "ready" in prepared
        ? await checkEmailChange(destination, prepared.ready, input.dryRun !== false)
        : { status: prepared.settled.status, reason: prepared.settled.reason };
      results.push({ destination_id, ...result });
    } catch (error) {
      if (error instanceof VendorFailure) {
        results.push({ destination_id, status: error.status, reason: error.message });
      } else if (error instanceof ObjectActionError && error.code === "invalid_credentials") {
        results.push({ destination_id, status: "reauth", reason: error.code });
      } else throw error;
    }
  }
  return results;
}

async function klaviyo(spec: ObjectSyncSpec, op: Op, chunk: Ready[], http: Http): Promise<Settled[]> {
  const base = "https://a.klaviyo.com/api";
  const field = spec.match_key.target_field;
  const settled: Settled[] = [];
  for (const record of chunk) {
    const attributes: Record<string, unknown> = {};
    const properties: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record.fields)) {
      if (key.startsWith("properties.")) properties[key.slice("properties.".length)] = value;
      else attributes[key] = value;
    }
    if (Object.keys(properties).length) attributes.properties = properties;
    if (op === "upsert") {
      await http("POST", `${base}/profile-import/`, { data: { type: "profile", attributes } });
      settled.push({ index: record.index, status: "ok" });
    } else if (op === "insert") {
      const { status } = await http("POST", `${base}/profiles/`, { data: { type: "profile", attributes } }, [409]);
      settled.push(status === 409 ? { index: record.index, status: "skipped", reason: "exists" } : { index: record.index, status: "ok" });
    } else if (op === "update") {
      const id = (await lookupProfile(http, field, record.match))?.id;
      if (!id) {
        settled.push({ index: record.index, status: "skipped", reason: "not_found" });
        continue;
      }
      await http("PATCH", `${base}/profiles/${id}/`, { data: { type: "profile", id, attributes } });
      settled.push({ index: record.index, status: "ok" });
    } else {
      await http("POST", `${base}/data-privacy-deletion-jobs/`, {
        data: { type: "data-privacy-deletion-job", attributes: { profile: { data: { type: "profile", attributes: { [field]: record.match } } } } },
      });
      settled.push({ index: record.index, status: "ok", reason: "deletion_requested" });
    }
  }
  return settled;
}

/**
 * Plans (dry run) or dispatches one batch of rows. Batch failures are classified per record: `reauth` stops the
 * remaining calls of the run, `retry` marks records the caller may resend, `rejected` is permanent.
 */
export async function runObjectActions(input: {
  spec: unknown;
  graph: SchemaGraph;
  rows: readonly WarehouseRow[];
  runtime?: ObjectActionRuntime;
  dryRun?: boolean;
}): Promise<ObjectActionReport> {
  const spec = parseObjectSyncSpec(input.spec, input.graph);
  const def = OBJECT_TARGET_DEFS[spec.target];
  const dryRun = input.dryRun ?? false;
  if (input.rows.length > 10_000) throw new ObjectActionError("invalid_spec", "at most 10,000 rows per call");
  const now = input.runtime?.now?.() ?? new Date();
  const prepared = input.rows.map((row, index) => prepare(spec, row, index, now));
  const ready = prepared.flatMap((p) => ("ready" in p ? [p.ready] : []));
  if (spec.sync_mode === "mirror_delete") {
    const operations = new Map<string, Op>();
    for (const { index, match, op } of ready) {
      const key = spec.match_key.target_field.toLowerCase() === "email" ? match.toLowerCase() : match;
      const prior = operations.get(key);
      if (prior && prior !== op) throw new ObjectActionError("invalid_spec", `row ${index}: conflicting mirror operations for one key`);
      operations.set(key, op);
    }
  }
  const settled = new Map<number, Settled>();
  for (const p of prepared) if ("settled" in p) settled.set(p.settled.index, p.settled);

  if (dryRun) {
    for (const r of ready) settled.set(r.index, { index: r.index, status: "planned" });
  } else if (ready.length) {
    if (!input.runtime) throw new ObjectActionError("invalid_credentials", "vendor credentials are required");
    const runtime = input.runtime;
    const http = vendorHttp(runtime, def.family);
    const instance = def.family === "salesforce" ? salesforceInstance(runtime) : "";
    let reauth = false;
    for (const op of ["delete", "upsert", "insert", "update"] as const) {
      const group = ready.filter((r) => r.op === op);
      for (let offset = 0; offset < group.length; offset += def.batch) {
        const chunk = group.slice(offset, offset + def.batch);
        if (reauth) {
          for (const r of chunk) settled.set(r.index, { index: r.index, status: "reauth", reason: "credentials_rejected" });
          continue;
        }
        try {
          const outcome = def.family === "hubspot" ? await hubspot(def, spec, op, chunk, http)
            : def.family === "salesforce" ? await salesforce(def, spec, op, chunk, http, instance)
            : await klaviyo(spec, op, chunk, http);
          for (const s of outcome) settled.set(s.index, s);
        } catch (error) {
          if (!(error instanceof VendorFailure)) throw error;
          if (error.status === "reauth") reauth = true;
          for (const r of chunk) settled.set(r.index, { index: r.index, status: error.status, reason: error.message });
        }
      }
    }
  }

  const outcomes = prepared.map((p): ObjectActionOutcome => {
    const base = "ready" in p ? p.ready : p.settled;
    const fields = "ready" in p ? Object.keys(p.ready.fields).sort() : [];
    const s = settled.get(base.index)!;
    return { index: base.index, op: base.op, status: s.status, ...(s.reason ? { reason: s.reason } : {}), match_hash: base.matchHash, fields };
  });
  const totals = { ok: 0, skipped: 0, planned: 0, blocked: 0, rejected: 0, retry: 0, reauth: 0 };
  for (const o of outcomes) totals[o.status]++;
  return { target: spec.target, sync_mode: spec.sync_mode, dry_run: dryRun, totals, outcomes };
}
