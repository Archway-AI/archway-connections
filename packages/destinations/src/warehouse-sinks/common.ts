// What the three warehouse event sinks (BigQuery, Snowflake, object storage) share: one row shape, built once per event, and the helpers every sink needs.
// The row holds no raw identity data. Traits, ip and user agent never reach it. Properties and URLs lose identity keys and email-shaped values at any depth.
// The user, instance and session ids become SHA-256 hashes scoped to the workspace. Person keys become hashes too, so an erasure can still find a person's rows.
// Dedup follows the ClickHouse sink: one insert id per (workspace, source, event, trust), and row_version = trust * 1e13 + received_at_ms decides which copy wins at read time.
import { createHash, createPrivateKey, sign } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { CLICK_ID_QUERY_PARAMS, effectiveScope, personKeys, satisfies, sourceTrust } from "@archwayai/connections-spec";
import type { ArchwayEvent, ConsentScope } from "@archwayai/connections-spec";
import { classifyByStatus, makeScrubber, readBoundedText, redactUrl, request, retryAfterMs, scrubDeep } from "@archwayai/connections-sdk";
import type { DeliveryError, ErrorClass, HttpRecord, HttpResult, MapResult, SendResult } from "@archwayai/connections-sdk";
import { withoutPii } from "../clickhouse/map.ts";

export const WAREHOUSE_SCHEMA_VERSION = 1;

export type WarehouseSinkType = "bigquery_sink" | "snowflake_sink" | "object_storage_sink" | "databricks_sink";

/** One event as every warehouse sink stores it. Field order is column order. */
export type WarehouseEventRow = {
  insert_id: string;
  schema_version: number;
  workspace_id: string;
  event_id: string;
  event_name: string;
  type: string;
  /** RFC 3339, UTC, milliseconds. */
  occurred_at: string;
  received_at: string;
  source: string;
  environment: string;
  consent_scope: ConsentScope;
  trust: number;
  row_version: number;
  user_hash: string | null;
  instance_hash: string | null;
  session_hash: string | null;
  person_key_hashes: string[];
  page_url: string | null;
  page_path: string | null;
  referrer: string | null;
  referrer_origin: string | null;
  locale: string | null;
  timezone: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_term: string | null;
  utm_content: string | null;
  /** Which click ids the event carried (`gclid`, `fbp`), never their values. */
  click_id_types: string[];
  currency: string | null;
  value_minor: number | null;
  order_id: string | null;
  item_count: number | null;
  items_json: string;
  properties_json: string;
};

export type ColumnKind = "string" | "int64" | "timestamp" | "string_array" | "json";

/** The column registry. Every DDL emitter and the Snowflake MERGE read it, so the three sinks cannot drift apart. */
export const WAREHOUSE_COLUMNS: readonly { name: keyof WarehouseEventRow; kind: ColumnKind; required: boolean }[] = [
  { name: "insert_id", kind: "string", required: true },
  { name: "schema_version", kind: "int64", required: true },
  { name: "workspace_id", kind: "string", required: true },
  { name: "event_id", kind: "string", required: true },
  { name: "event_name", kind: "string", required: true },
  { name: "type", kind: "string", required: true },
  { name: "occurred_at", kind: "timestamp", required: true },
  { name: "received_at", kind: "timestamp", required: true },
  { name: "source", kind: "string", required: true },
  { name: "environment", kind: "string", required: true },
  { name: "consent_scope", kind: "string", required: true },
  { name: "trust", kind: "int64", required: true },
  { name: "row_version", kind: "int64", required: true },
  { name: "user_hash", kind: "string", required: false },
  { name: "instance_hash", kind: "string", required: false },
  { name: "session_hash", kind: "string", required: false },
  { name: "person_key_hashes", kind: "string_array", required: false },
  { name: "page_url", kind: "string", required: false },
  { name: "page_path", kind: "string", required: false },
  { name: "referrer", kind: "string", required: false },
  { name: "referrer_origin", kind: "string", required: false },
  { name: "locale", kind: "string", required: false },
  { name: "timezone", kind: "string", required: false },
  { name: "utm_source", kind: "string", required: false },
  { name: "utm_medium", kind: "string", required: false },
  { name: "utm_campaign", kind: "string", required: false },
  { name: "utm_term", kind: "string", required: false },
  { name: "utm_content", kind: "string", required: false },
  { name: "click_id_types", kind: "string_array", required: false },
  { name: "currency", kind: "string", required: false },
  { name: "value_minor", kind: "int64", required: false },
  { name: "order_id", kind: "string", required: false },
  { name: "item_count", kind: "int64", required: false },
  { name: "items_json", kind: "json", required: true },
  { name: "properties_json", kind: "json", required: true },
];

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** A workspace-scoped hash. The workspace id is the salt: one person's id hashes differently in two workspaces, so tables cannot be joined across tenants. */
export const scopedHash = (workspaceId: string, kind: string, value: string): string => sha256(`archway.warehouse.v1:${workspaceId}:${kind}:${value}`);

/** The stored form of one person key (`em:<sha>`, `uid:cust_42`, `iid:...`). An erasure hashes the person's keys the same way to find their rows. */
export const personKeyHash = (workspaceId: string, personKey: string): string => scopedHash(workspaceId, "pk", personKey);

/** sha256(workspace_id:source:event_id:trust). The browser and server copies of one order get different ids, so neither is dropped as a repeat of the other. */
export const insertId = (r: { workspace_id: string; source: string; event_id: string; trust: number }): string =>
  sha256(`${r.workspace_id}:${r.source}:${r.event_id}:${r.trust}`);

/** trust * 1e13 + received_at epoch ms: below 2^53, so a JSON number. The highest row_version per (workspace_id, event_id) is the row to read. */
export const rowVersion = (trust: number, receivedAt: Date): number => trust * 10_000_000_000_000 + receivedAt.getTime();

/** A hash over the batch's sorted insert ids. The same events give the same token on every retry, whatever order the worker sends them in. */
export const batchToken = (rows: readonly { insert_id: string }[]): string => sha256(rows.map((r) => r.insert_id).sort().join("\n"));

/** Keys removed on top of the ClickHouse list (`withoutPii`): a user agent is a fingerprint, and these name an address. Compared lower-case with `-` as `_`. */
const EXTRA_PII_KEYS = new Set(["user_agent", "useragent", "client_ip", "remote_addr", "x_forwarded_for"]);
const normKey = (key: string): string => key.toLowerCase().replaceAll("-", "_");
const EMAIL_LIKE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function withoutExtraKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutExtraKeys);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).filter(([k]) => !EXTRA_PII_KEYS.has(normKey(k))).map(([k, v]) => [k, withoutExtraKeys(v)]));
  }
  return value;
}

/** Properties with no identity data: the ClickHouse rules plus user agent and forwarded addresses. */
export const stripPii = (value: unknown): unknown => withoutPii(withoutExtraKeys(value));

/** Is this query parameter or object key identity data? Asks `withoutPii` itself, so URLs and properties follow one list. */
const isIdentityKey = (key: string): boolean => EXTRA_PII_KEYS.has(normKey(key)) || Object.keys(withoutPii({ [key]: 0 }) as object).length === 0;

/** A URL without identity or click-id parameters, email-shaped values or a fragment (`#access_token=...`). One that does not parse keeps only its path. */
export function cleanUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    for (const [k, v] of [...u.searchParams.entries()]) {
      if (isIdentityKey(k) || CLICK_ID_QUERY_PARAMS.has(k.toLowerCase()) || EMAIL_LIKE.test(v.trim())) u.searchParams.delete(k);
    }
    u.hash = "";
    u.username = "";
    u.password = "";
    return u.toString();
  } catch {
    return raw.split(/[?#]/, 1)[0] || null;
  }
}

const isoMs = (d: Date): string => d.toISOString();

/**
 * Maps one event to its warehouse row, or a skip. Pure: the same event at the same `now` gives the same row.
 * Skips: no workspace; consent below analytics (`unknown`, `denied`); Reverse ETL output (`properties.retl_sync`), which came from a warehouse and would loop back into one.
 */
export function mapWarehouseRow(event: ArchwayEvent, now: Date): MapResult {
  if (!event.tenant_id) return { kind: "skip", reason: "no tenant_id (workspace) on the event" };
  const scope = effectiveScope(event.consent);
  if (!satisfies(scope, "analytics")) return { kind: "skip", reason: `consent scope ${scope} does not allow analytics` };
  const props = (event.properties ?? {}) as Record<string, unknown>;
  if (props.retl_sync !== undefined && props.retl_sync !== null) return { kind: "skip", reason: "Reverse ETL output (properties.retl_sync) never loops back into a warehouse" };
  const occurred = new Date(event.occurred_at);
  if (Number.isNaN(occurred.getTime())) return { kind: "skip", reason: "occurred_at is not a date" };
  const ws = event.tenant_id;
  const trust = sourceTrust(event.source);
  const { items, ...rest } = props as { items?: unknown } & Record<string, unknown>;
  const itemList = Array.isArray(items) ? (stripPii(items) as unknown[]) : [];
  const properties = stripPii(rest) as Record<string, unknown>;
  const campaign = event.context.campaign;
  const hashOf = (kind: string, value: string | null | undefined) => (value ? scopedHash(ws, kind, value) : null);
  const keys = personKeys(event);
  const clickIds = (event.context.click_ids ?? {}) as Record<string, unknown>;
  const row: WarehouseEventRow = {
    insert_id: insertId({ workspace_id: ws, source: event.source, event_id: event.event_id, trust }),
    schema_version: WAREHOUSE_SCHEMA_VERSION,
    workspace_id: ws,
    event_id: event.event_id,
    event_name: event.event_name,
    type: event.type,
    occurred_at: isoMs(occurred),
    received_at: isoMs(now),
    source: event.source,
    environment: event.environment,
    consent_scope: scope,
    trust,
    row_version: rowVersion(trust, now),
    user_hash: hashOf("uid", event.identity.user_id),
    instance_hash: hashOf("iid", event.identity.instance_id),
    session_hash: hashOf("sid", event.identity.session_id),
    person_key_hashes: keys.map((k) => personKeyHash(ws, k)),
    page_url: cleanUrl(event.context.page_url),
    page_path: event.context.page_path ?? null,
    referrer: cleanUrl(event.context.referrer),
    referrer_origin: event.context.referrer_origin ?? null,
    locale: event.context.locale ?? null,
    timezone: event.context.timezone ?? null,
    utm_source: campaign?.source ?? null,
    utm_medium: campaign?.medium ?? null,
    utm_campaign: campaign?.name ?? null,
    utm_term: campaign?.term ?? null,
    utm_content: campaign?.content ?? null,
    click_id_types: Object.keys(clickIds).filter((k) => typeof clickIds[k] === "string" && clickIds[k] !== "").sort(),
    currency: typeof properties.currency === "string" ? properties.currency : null,
    value_minor: Number.isSafeInteger(properties.value_minor) ? (properties.value_minor as number) : null,
    order_id: typeof properties.order_id === "string" ? properties.order_id : null,
    item_count: itemList.length > 0 ? itemList.length : null,
    items_json: JSON.stringify(itemList),
    properties_json: JSON.stringify(properties),
  };
  return { kind: "item", item: row, matchInputs: keys.length ? ["person_keys"] : [], vendorEventName: event.event_name };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Erasure receipts

/** Optional provenance & shared-browser guards applied to explicit `insertIds` / `serverInsertIds` / `eventIds` warehouse DELETE clauses. */
export type WarehouseErasureSqlOptions = {
  /**
   * Provenance-bound warehouse `insert_id` digests (`sha256(workspace_id:source:event_id:trust)`) for rows deleted in Postgres.
   * Each digest pins `(workspace_id, source, event_id, trust)` so a browser event can never match an authenticated server purchase.
   */
  insertIds?: readonly string[];
  /**
   * Provenance-bound warehouse `insert_id` digests (`sha256(workspace_id:source:event_id:trust)`) for authenticated server
   * rows (`trust >= 2`) deleted in Postgres, guarded independently with `trust >= 2` so mixing server and browser targets
   * never weakens the explicit `trust < 2` guard on browser `insertIds`.
   */
  serverInsertIds?: readonly string[];
  /**
   * When true, explicit `insertIds` / `serverInsertIds` / `eventIds` matches are constrained so they never delete rows belonging to another
   * person (enforcing `person_key_hashes ⊆ allowedPersonKeys`, `trust < 2` on browser/bare IDs, and `trust >= 2` on server IDs).
   */
  keepOtherPeople?: boolean;
  /**
   * Full set of person keys (the subject's non-browser keys plus erased browser `iid:` keys) permitted on rows deleted by
   * explicit `insertIds` / `serverInsertIds` / `eventIds` under `keepOtherPeople`.
   */
  allowedPersonKeys?: readonly string[];
  /**
   * Optional upper bound on `trust` for explicit `insertIds` / `eventIds` matches (e.g. `1` for browser/pixel sweeps,
   * emitting `trust < 2` in SQL so authenticated server purchases/refunds can never match).
   */
  maxEventTrust?: number;
};

/** The proof an erasure statement was built for one person in one workspace. Holds hashes only, so it can be logged and kept. */
export type WarehouseErasureReceipt = {
  kind: "archway.warehouse_erasure.v1";
  sink: WarehouseSinkType;
  workspace_id: string;
  /** The fully qualified table the statement deletes from. */
  target: string;
  /** Sorted, unique. */
  person_key_hashes: string[];
  /** Sorted, unique sha256 hashes of deleted event_ids when bare event_id deletion is included. */
  event_id_hashes?: string[];
  /** Sorted, unique warehouse insert_id digests (`sha256(ws:source:event_id:trust)`) when provenance-pinned deletion is included. */
  insert_ids?: string[];
  /** Upper bound ISO timestamp applied to person-key matching and explicit event occurrence time when bounded to a redaction cutoff. */
  received_before?: string;
  statement_sha256: string;
  requested_at: string;
  /** sha256 over every field above: recomputing it shows the receipt was not edited. */
  receipt_id: string;
};

export type WarehouseErasure<P> = { sql: string; params: P; receipt: WarehouseErasureReceipt };

const receiptId = (r: Omit<WarehouseErasureReceipt, "receipt_id">): string =>
  sha256(JSON.stringify(
    r.insert_ids !== undefined
      ? [r.kind, r.sink, r.workspace_id, r.target, r.person_key_hashes, r.statement_sha256, r.requested_at, r.event_id_hashes ?? null, r.received_before ?? null, r.insert_ids]
      : r.received_before !== undefined
        ? [r.kind, r.sink, r.workspace_id, r.target, r.person_key_hashes, r.statement_sha256, r.requested_at, r.event_id_hashes ?? null, r.received_before]
        : r.event_id_hashes !== undefined
          ? [r.kind, r.sink, r.workspace_id, r.target, r.person_key_hashes, r.statement_sha256, r.requested_at, r.event_id_hashes]
          : [r.kind, r.sink, r.workspace_id, r.target, r.person_key_hashes, r.statement_sha256, r.requested_at],
  ));

export function erasureReceipt(o: {
  sink: WarehouseSinkType;
  workspaceId: string;
  target: string;
  personKeyHashes: readonly string[];
  eventIdHashes?: readonly string[];
  insertIds?: readonly string[];
  receivedBefore?: Date;
  sql: string;
  requestedAt: Date;
}): WarehouseErasureReceipt {
  const eventIdHashes = o.eventIdHashes && o.eventIdHashes.length > 0 ? [...new Set(o.eventIdHashes)].sort() : undefined;
  const insertIds = o.insertIds && o.insertIds.length > 0 ? [...new Set(o.insertIds)].sort() : undefined;
  if (o.receivedBefore !== undefined && Number.isNaN(o.receivedBefore.getTime())) {
    throw new Error("erasure receivedBefore must be a valid Date");
  }
  const receivedBefore = o.receivedBefore ? isoMs(o.receivedBefore) : undefined;
  const body: Omit<WarehouseErasureReceipt, "receipt_id"> = {
    kind: "archway.warehouse_erasure.v1",
    sink: o.sink,
    workspace_id: o.workspaceId,
    target: o.target,
    person_key_hashes: [...new Set(o.personKeyHashes)].sort(),
    ...(eventIdHashes ? { event_id_hashes: eventIdHashes } : {}),
    ...(insertIds ? { insert_ids: insertIds } : {}),
    ...(receivedBefore ? { received_before: receivedBefore } : {}),
    statement_sha256: sha256(o.sql),
    requested_at: isoMs(o.requestedAt),
  };
  return { ...body, receipt_id: receiptId(body) };
}

export const verifyErasureReceipt = (r: WarehouseErasureReceipt): boolean => {
  const { receipt_id, ...body } = r;
  return receipt_id === receiptId(body);
};

/** Deduplicated, non-empty event ids sorted deterministically for bound DELETE parameters. */
export function erasureEventIds(eventIdList: readonly string[] = []): string[] {
  return [...new Set(eventIdList.filter((id) => typeof id === "string" && id.length > 0))].sort();
}

/** Deduplicated, valid warehouse `insert_id` digests sorted deterministically for bound DELETE parameters. */
export function erasureInsertIds(insertIdList: readonly string[] = []): string[] {
  return [...new Set(insertIdList.filter((id) => typeof id === "string" && id.length > 0))].sort();
}

/** Workspace-scoped hashes of event ids for tamper-evident erasure receipts (no raw event ids in receipts). */
export function erasureEventIdHashes(workspaceId: string, eventIds: readonly string[]): string[] {
  return eventIds.map((id) => scopedHash(workspaceId, "eid", id));
}

/** Person keys (as the erasure subsystem holds them) to the hashes stored in `person_key_hashes`. Throws on an empty list unless event ids are provided. */
export function erasureHashes(workspaceId: string, personKeyList: readonly string[], allowEmpty = false): string[] {
  const keys = personKeyList.filter((k) => typeof k === "string" && k.length > 0);
  if (!workspaceId) throw new Error("erasure needs a workspace id");
  if (keys.length === 0) {
    if (allowEmpty) return [];
    throw new Error("erasure needs at least one person key");
  }
  return [...new Set(keys.map((k) => personKeyHash(workspaceId, k)))].sort();
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Errors, secrets and HTTP

/** Settings or credential problems a retry cannot fix: the worker parks the destination. */
const REAUTH_CODES = new Set(["missing_credentials", "invalid_credentials", "config_invalid", "url_not_allowed"]);

/** 401 and 403 reauth, 408, 429 and 5xx retry, other 4xx drop. A settings problem reauths. */
export const classifyWarehouseError = (error: DeliveryError): ErrorClass => (error.code && REAUTH_CODES.has(error.code) ? "reauth" : classifyByStatus(error));

/** Every secret a send could echo: credential values, each line of a PEM key, and tokens or signatures made from them. */
export function sinkScrubber(credentials: Record<string, string>, derived: Iterable<string | undefined> = []): (result: SendResult) => SendResult {
  const values: string[] = [];
  for (const v of Object.values(credentials)) {
    if (!v) continue;
    values.push(v);
    if (v.includes("-----BEGIN")) for (const line of v.split(/\r?\n/)) if (line.length >= 16 && !line.startsWith("-----")) values.push(line.trim());
  }
  for (const v of derived) if (v) values.push(v);
  const scrub = makeScrubber(values);
  return (result) => ({ ...result, http: scrubDeep(result.http, scrub), outcomes: scrubDeep(result.outcomes, scrub) });
}

export const failAllWith = (count: number, error: DeliveryError): SendResult => ({ http: [], outcomes: Array.from({ length: count }, () => ({ ok: false as const, error })) });

/** The test-mode answer: nothing leaves the process. */
export const dryRun = (count: number, record: Omit<HttpRecord, "durationMs">): SendResult => ({
  dryRun: true,
  http: [{ ...record, durationMs: 0 }],
  outcomes: Array.from({ length: count }, () => ({ ok: true as const })),
});

const NEVER_SENT = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "ERR_INVALID_URL"]);

/** The SDK's `request`, for a binary body (a gzip object). Same record, same redaction, no redirects. */
export async function requestBytes(o: {
  fetch: typeof fetch; method: "PUT" | "POST"; url: string; headers: Record<string, string>; body: Uint8Array<ArrayBuffer>; summary: Record<string, unknown>; timeoutMs?: number; signal?: AbortSignal;
}): Promise<HttpResult> {
  const started = performance.now();
  const record: HttpRecord = { method: o.method, url: redactUrl(o.url), durationMs: 0, request: o.summary };
  try {
    const signals = [AbortSignal.timeout(o.timeoutMs ?? 30_000), ...(o.signal ? [o.signal] : [])];
    const res = await o.fetch(o.url, { method: o.method, headers: o.headers, body: o.body, redirect: "manual", signal: AbortSignal.any(signals) });
    const { text } = await readBoundedText(res, 64 * 1024).catch(() => ({ text: "" }));
    record.status = res.status;
    record.responseExcerpt = "";
    record.durationMs = Math.round(performance.now() - started);
    return { record, status: res.status, text, headers: res.headers };
  } catch (e) {
    record.durationMs = Math.round(performance.now() - started);
    const err = e as Error & { cause?: { code?: string } };
    const neverSent = err.cause?.code !== undefined && NEVER_SENT.has(err.cause.code);
    return { record, text: "", error: { message: `${err.name}: ${err.message}`.slice(0, 300), network: true, ambiguous: !neverSent } };
  }
}

export const parseJsonObject = (text: string): Record<string, unknown> | undefined => {
  try {
    const v: unknown = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};

// ---------------------------------------------------------------------------------------------------------------------------------
// RSA keys and JWTs (Google service accounts, Snowflake key pairs)

/** An RSA private key of at least 2048 bits, or undefined. The error never names the key. */
export function loadRsaPrivateKey(pem: string, passphrase?: string): KeyObject | undefined {
  try {
    const key = createPrivateKey({ key: pem, ...(passphrase ? { passphrase } : {}) });
    return key.asymmetricKeyType === "rsa" && (key.asymmetricKeyDetails?.modulusLength ?? 0) >= 2048 ? key : undefined;
  } catch {
    return undefined;
  }
}

export function signJwtRs256(key: KeyObject, claims: Record<string, string | number>, kid?: string): string {
  const encode = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
  const body = `${encode({ alg: "RS256", typ: "JWT", ...(kid ? { kid } : {}) })}.${encode(claims)}`;
  return `${body}.${sign("RSA-SHA256", Buffer.from(body), key).toString("base64url")}`;
}

export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

type CachedToken = { token: string; expiresAtMs: number };
/** Per fetch implementation, so each test's fake fetch has its own cache; production's one global fetch shares tokens across batches. */
const googleTokenCaches = new WeakMap<typeof fetch, Map<string, CachedToken>>();
const MAX_CACHED_TOKENS = 256;

export type GoogleToken = { token?: string; record?: HttpRecord; error?: DeliveryError; assertion?: string };

/**
 * A Google access token for `scope`: the `access_token` credential as given, or a service-account JWT (`client_email` + `private_key`) exchanged at the token endpoint.
 * Exchanged tokens are cached under a digest of the credential and scope until a minute before they expire.
 */
export async function googleAccessToken(ctx: { credentials: Record<string, string>; fetch: typeof fetch; now: Date; signal?: AbortSignal }, scope: string): Promise<GoogleToken> {
  const { access_token, client_email, private_key, private_key_id } = ctx.credentials;
  if (access_token) return { token: access_token };
  if (!client_email || !private_key) return { error: { message: "set access_token, or client_email and private_key of a service account", code: "missing_credentials" } };
  const nowMs = ctx.now.getTime();
  const cacheKey = sha256(JSON.stringify([client_email, private_key, scope]));
  let cache = googleTokenCaches.get(ctx.fetch);
  if (!cache) googleTokenCaches.set(ctx.fetch, (cache = new Map()));
  const hit = cache.get(cacheKey);
  if (hit && nowMs < hit.expiresAtMs) return { token: hit.token };
  const key = loadRsaPrivateKey(private_key);
  if (!key) return { error: { message: "private_key is not an RSA private key of 2048 bits or more", code: "invalid_credentials" } };
  const iat = Math.floor(nowMs / 1000);
  const assertion = signJwtRs256(key, { iss: client_email, scope, aud: GOOGLE_TOKEN_URL, iat, exp: iat + 3600 }, private_key_id);
  const r = await request({
    fetch: ctx.fetch, method: "POST", url: GOOGLE_TOKEN_URL,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    rawBody: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }).toString(),
    summary: { grant_type: "jwt-bearer", scope }, excerptChars: 0, signal: ctx.signal,
  });
  if (r.error) return { record: r.record, error: r.error, assertion };
  const body = parseJsonObject(r.text);
  const token = typeof body?.access_token === "string" ? body.access_token : undefined;
  if (r.status === 200 && token) {
    const expiresIn = typeof body?.expires_in === "number" ? body.expires_in : 3600;
    const ttl = Math.min(3_540_000, expiresIn * 1000 - 60_000);
    if (ttl > 0) {
      if (cache.size >= MAX_CACHED_TOKENS) cache.delete(cache.keys().next().value!);
      cache.set(cacheKey, { token, expiresAtMs: nowMs + ttl });
    }
    return { token, record: r.record, assertion };
  }
  const code = typeof body?.error === "string" ? body.error : undefined;
  r.record.responseExcerpt = code ?? "";
  // invalid_grant and unauthorized_client are a revoked or wrong key: park the destination whatever status Google answered with.
  const status = code === "invalid_grant" || code === "unauthorized_client" ? 401 : r.status;
  return { record: r.record, assertion, error: { message: `token endpoint HTTP ${r.status}${code ? `: ${code}` : ""}`, status, code, retryAfterMs: retryAfterMs(r.headers) } };
}

/** Drops a cached Google token after the API refused it, so the next send mints a fresh one. */
export function forgetGoogleToken(ctx: { credentials: Record<string, string>; fetch: typeof fetch }, scope: string): void {
  const { client_email, private_key } = ctx.credentials;
  if (client_email && private_key) googleTokenCaches.get(ctx.fetch)?.delete(sha256(JSON.stringify([client_email, private_key, scope])));
}
