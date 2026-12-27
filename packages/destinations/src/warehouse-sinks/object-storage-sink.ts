// Object storage event sink: S3, Cloudflare R2 and Google Cloud Storage. Each batch is one gzip NDJSON object in a Hive-style partition,
// plus (by default) a small manifest that a loader turns into an Iceberg commit:
//   {prefix}/workspace_id={ws}/dt=YYYY-MM-DD/hr=HH/{batch_token}.ndjson.gz
//   {prefix}/_manifests/dt=YYYY-MM-DD/{batch_token}.manifest.json
// groupKey keeps one batch inside one (workspace, day, hour) partition. The object name is the batch token, so a retry overwrites the same object
// with the same events: the end state is one object per batch, however many attempts it took. The manifest is written after the data, so a
// manifest never names a missing object; when the manifest write fails the batch is retried and both are written again.
// With fileFormat `parquet` the data object is one GZIP Parquet file, `{batch_token}.parquet` in the same partition, and tableFormat picks the artifact:
//   manifest_only  {prefix}/_manifests/dt=YYYY-MM-DD/{batch_token}.manifest.json      (file_format PARQUET)
//   iceberg_v2     {prefix}/_iceberg_commits/dt=YYYY-MM-DD/{batch_token}.iceberg.json  (an append snapshot and the table metadata after it)
//   delta          {prefix}/_delta_commits/dt=YYYY-MM-DD/{batch_token}.delta.json      (protocol, metaData and add actions, one per line)
// This sink sends up to two requests per batch (data, then manifest or commit), where the adapter contract expects one. The manifest can be turned off.
// Facts:
//   S3 PutObject with Signature Version 4: docs.aws.amazon.com/AmazonS3/latest/API/sig-v4-header-based-auth.html (x-amz-content-sha256 is required by S3).
//   R2 speaks the S3 API at https://{account_id}.r2.cloudflarestorage.com, region `auto`: developers.cloudflare.com/r2/api/s3/api/.
//   GCS media upload: POST https://storage.googleapis.com/upload/storage/v1/b/{bucket}/o?uploadType=media&name={object}: cloud.google.com/storage/docs/uploading-objects.
import { createHash, createHmac } from "node:crypto";
import { gzipSync } from "node:zlib";
import { createPinnedFetch, failAll, httpError, isBlockedHostname, okAll, resolvePublicDns } from "@archwayai/connections-sdk";
import type { DeliveryError, DestinationAdapter, DnsLookupFn, HttpRecord, HttpResult, MappedItem, SendContext, SendResult } from "@archwayai/connections-sdk";
import { z } from "zod";
import {
  batchToken, classifyWarehouseError, dryRun, googleAccessToken, forgetGoogleToken, mapWarehouseRow, requestBytes, sinkScrubber, WAREHOUSE_COLUMNS, WAREHOUSE_SCHEMA_VERSION,
} from "./common.ts";
import type { ColumnKind, WarehouseEventRow } from "./common.ts";
import { buildDeltaCommitLog, buildIcebergSnapshotCommit, buildIcebergTableMetadata, canonicalJson, deltaTableMetaData, icebergFieldIds } from "./iceberg-catalog.ts";
import { encodeWarehouseParquet } from "./parquet-writer.ts";

const PREFIX = z.string().max(512).regex(/^(?:[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*)?$/).refine((p) => !p.split("/").some((s) => s === "." || s === ".."), "no . or .. segments");
const S3_BUCKET = /^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/;
const S3_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/;
const GCS_BUCKET = /^[a-z0-9][a-z0-9._-]{1,61}[a-z0-9]$/;

/** How each batch's data object is encoded, and which commit artifact describes it. Iceberg and Delta read Parquet only. */
const FORMATS = {
  fileFormat: z.enum(["ndjson_gz", "parquet"]).default("ndjson_gz"),
  tableFormat: z.enum(["manifest_only", "iceberg_v2", "delta"]).default("manifest_only"),
};

export const objectStorageSinkConfig = z.discriminatedUnion("provider", [
  z.object({
    provider: z.literal("s3"),
    bucket: z.string().regex(S3_BUCKET),
    region: z.string().regex(S3_REGION),
    /** An S3-compatible server. Its origin must be listed in CONNECTIONS_OBJECT_STORAGE_ALLOWED_ORIGINS and be a public https host. */
    endpoint: z.url().optional(),
    prefix: PREFIX.default("archway/events"),
    writeManifest: z.boolean().default(true),
    ...FORMATS,
  }),
  z.object({
    provider: z.literal("r2"),
    accountId: z.string().regex(/^[a-f0-9]{32}$/),
    bucket: z.string().regex(S3_BUCKET),
    prefix: PREFIX.default("archway/events"),
    writeManifest: z.boolean().default(true),
    ...FORMATS,
  }),
  z.object({
    provider: z.literal("gcs"),
    bucket: z.string().regex(GCS_BUCKET),
    prefix: PREFIX.default("archway/events"),
    writeManifest: z.boolean().default(true),
    ...FORMATS,
  }),
]).superRefine((c, ctx) => {
  if (c.tableFormat !== "manifest_only" && c.fileFormat !== "parquet") {
    ctx.addIssue({ code: "custom", path: ["tableFormat"], message: "iceberg_v2 and delta table formats require fileFormat 'parquet'" });
  }
});
export type ObjectStorageSinkConfig = z.infer<typeof objectStorageSinkConfig>;

/**
 * A custom S3 endpoint may only name a server the operator chose. Origins compare whole (scheme, host, port), so `https://ok.example@evil.example`
 * or a host that only starts like an allowed one fails. Private, loopback and metadata hosts fail even when listed.
 */
export function objectStorageEndpointProblem(endpoint: string, env: Record<string, string | undefined> = process.env): string | undefined {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return "endpoint is not a valid https url";
  }
  if (u.protocol !== "https:") return "endpoint must be https";
  if (u.username || u.password) return "endpoint must not embed credentials";
  if (u.search || u.hash || (u.pathname !== "/" && u.pathname !== "")) return "endpoint must be an origin only, with no path, query or fragment";
  if (isBlockedHostname(u.hostname)) return `endpoint host ${u.hostname} is private or reserved`;
  const allowed = (env.CONNECTIONS_OBJECT_STORAGE_ALLOWED_ORIGINS ?? "").split(",").map((v) => { try { return new URL(v.trim()).origin; } catch { return undefined; } });
  return allowed.includes(u.origin) ? undefined : `endpoint ${u.origin} is not allowed: list its origin in CONNECTIONS_OBJECT_STORAGE_ALLOWED_ORIGINS`;
}

/**
 * Resolves a custom S3 endpoint's hostname via DNS, verifies every returned A/AAAA record is a public unicast IP,
 * and returns a fetch pinned to those addresses so DNS rebinding cannot redirect uploads to private or metadata hosts.
 */
export async function resolveObjectStorageEndpointFetch(
  endpoint: string,
  lookupFn?: DnsLookupFn,
): Promise<{ readonly ok: true; readonly fetch: typeof fetch } | { readonly ok: false; readonly error: DeliveryError }> {
  let hostname: string;
  try {
    hostname = new URL(endpoint).hostname;
  } catch {
    return { ok: false, error: { message: "endpoint is not a valid https url", code: "url_not_allowed" } };
  }
  const resolved = await resolvePublicDns(hostname, lookupFn);
  if (!resolved.ok) {
    if (resolved.kind === "lookup_failed") {
      return { ok: false, error: { message: `object storage endpoint ${resolved.error}`, network: true, ambiguous: false } };
    }
    return { ok: false, error: { message: `object storage endpoint ${resolved.error}`, code: "url_not_allowed" } };
  }
  return { ok: true, fetch: createPinnedFetch(hostname, resolved.addresses) };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// AWS Signature Version 4

/** RFC 3986 encoding as SigV4 wants it: every byte but A-Z a-z 0-9 - _ . ~ is %XX. `encodeURIComponent` leaves !'()* alone, so they are added. */
export const awsUriEncode = (s: string): string => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
/** An object key as a URL path: each segment encoded, slashes kept. */
const encodeKey = (key: string): string => key.split("/").map(awsUriEncode).join("/");

const sha256Hex = (data: string | Uint8Array): string => createHash("sha256").update(data).digest("hex");
const hmac = (key: string | Buffer, data: string): Buffer => createHmac("sha256", key).update(data, "utf8").digest();

export type SigV4Input = {
  method: string;
  /** Path already encoded (as sent). */
  url: string;
  /** Headers to sign besides host and x-amz-date, which are added. */
  headers: Record<string, string>;
  payloadHash: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  region: string;
  service: string;
  now: Date;
};

/** Signs a request. Returns the headers to send (host is left to fetch) and the signature, so a caller can scrub it. */
export function signV4(o: SigV4Input): { headers: Record<string, string>; signature: string; canonicalRequest: string; stringToSign: string } {
  const u = new URL(o.url);
  const amzDate = o.now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const dateStamp = amzDate.slice(0, 8);
  const toSign: Record<string, string> = { ...Object.fromEntries(Object.entries(o.headers).map(([k, v]) => [k.toLowerCase(), v])), host: u.host, "x-amz-date": amzDate };
  if (o.sessionToken) toSign["x-amz-security-token"] = o.sessionToken;
  const names = Object.keys(toSign).sort();
  const canonicalHeaders = names.map((n) => `${n}:${toSign[n]!.trim().replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = names.join(";");
  const query = [...u.searchParams.entries()].map(([k, v]) => [awsUriEncode(k), awsUriEncode(v)] as const)
    .sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0)).map(([k, v]) => `${k}=${v}`).join("&");
  const canonicalRequest = [o.method, u.pathname || "/", query, canonicalHeaders, signedHeaders, o.payloadHash].join("\n");
  const scope = `${dateStamp}/${o.region}/${o.service}/aws4_request`;
  const stringToSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256Hex(canonicalRequest)].join("\n");
  const kSigning = hmac(hmac(hmac(hmac(`AWS4${o.secretAccessKey}`, dateStamp), o.region), o.service), "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");
  const { host: _host, ...send } = toSign;
  return {
    headers: { ...send, authorization: `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}` },
    signature, canonicalRequest, stringToSign,
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Batches, keys and manifests

const partitionOf = (row: WarehouseEventRow) => ({ workspace_id: row.workspace_id, dt: row.occurred_at.slice(0, 10), hr: row.occurred_at.slice(11, 13) });
const byInsertId = (rows: readonly WarehouseEventRow[]): WarehouseEventRow[] => [...rows].sort((a, b) => (a.insert_id < b.insert_id ? -1 : a.insert_id > b.insert_id ? 1 : 0));
const dataKeyOf = (base: string, p: ReturnType<typeof partitionOf>, file: string) => `${base}workspace_id=${encodeURIComponent(p.workspace_id)}/dt=${p.dt}/hr=${p.hr}/${file}`;

function manifestJson(o: { token: string; location: string; fileFormat: "NDJSON" | "PARQUET"; body: Uint8Array; sorted: readonly WarehouseEventRow[] }): string {
  const { workspace_id, dt, hr } = partitionOf(o.sorted[0]!);
  const times = o.sorted.map((r) => r.occurred_at).sort();
  return JSON.stringify({
    format: "archway.warehouse_manifest.v1",
    schema_version: WAREHOUSE_SCHEMA_VERSION,
    batch_token: o.token,
    data_file: { location: o.location, file_format: o.fileFormat, compression: "gzip", record_count: o.sorted.length, file_size_in_bytes: o.body.byteLength, content_sha256: sha256Hex(o.body) },
    partition: { workspace_id, dt, hr },
    partition_spec: [
      { name: "workspace_id", source_column: "workspace_id", transform: "identity" },
      { name: "dt", source_column: "occurred_at", transform: "day" },
      { name: "hr", source_column: "occurred_at", transform: "hour" },
    ],
    min_occurred_at: times[0],
    max_occurred_at: times.at(-1),
  });
}

export type ObjectBatch = { token: string; dataKey: string; manifestKey: string; body: Uint8Array<ArrayBuffer>; manifest: string; rows: number };

/** The gzip NDJSON object and manifest for one batch. Rows are sorted by insert_id, so a batch's bytes do not depend on the order the worker sent them in. */
export function buildObjectBatch(prefix: string, rows: readonly WarehouseEventRow[], location: (key: string) => string): ObjectBatch {
  const sorted = byInsertId(rows);
  const body = gzipSync(Buffer.from(sorted.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8"));
  return { ...describeBatch(prefix, sorted, body, location), body };
}

// A loader checks the digest of the bytes it received. Recompressing can change the gzip representation.
function describeBatch(prefix: string, sorted: readonly WarehouseEventRow[], body: Uint8Array, location: (key: string) => string) {
  const token = batchToken(sorted);
  const partition = partitionOf(sorted[0]!);
  const base = prefix ? `${prefix}/` : "";
  const dataKey = dataKeyOf(base, partition, `${token}.ndjson.gz`);
  const manifestKey = `${base}_manifests/dt=${partition.dt}/${token}.manifest.json`;
  const manifest = manifestJson({ token, location: location(dataKey), fileFormat: "NDJSON", body, sorted });
  return { token, dataKey, manifestKey, manifest, rows: sorted.length };
}

/** @internal The consumer derives the expected location from its own config, never from the supplied manifest. */
export function describeStagedObject(config: ObjectStorageSinkConfig, sorted: readonly WarehouseEventRow[], body: Uint8Array) {
  return describeBatch(config.prefix, sorted, body, targetOf(config).location);
}

export type ObjectUploadRole = "data" | "manifest" | "iceberg_commit" | "delta_commit";
export type ObjectUpload = { role: ObjectUploadRole; key: string; body: Uint8Array<ArrayBuffer>; contentType: string };

export type OpenTableObjectBatch = {
  token: string;
  rows: number;
  fileFormat: ObjectStorageSinkConfig["fileFormat"];
  tableFormat: ObjectStorageSinkConfig["tableFormat"];
  /** The data object first, then its manifest or commit artifact. Uploaded in this order, so an artifact never names a missing object. */
  uploads: ObjectUpload[];
};

/** A UUID-shaped name derived from `seed`: the same table root always gets the same table id. */
function uuidFrom(seed: string): string {
  const h = sha256Hex(seed);
  const variant = ((Number.parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const json = (value: unknown, contentType: string, role: ObjectUploadRole, key: string): ObjectUpload => ({ role, key, body: Buffer.from(typeof value === "string" ? value : JSON.stringify(value), "utf8"), contentType });

/**
 * The objects for one batch in the configured file and table format. NDJSON is `buildObjectBatch`, unchanged. Parquet is one GZIP Parquet file,
 * plus a manifest (manifest_only), an Iceberg v2 snapshot commit (iceberg_v2) or Delta actions (delta). Commits read the real Parquet footer.
 * Every timestamp in a commit is the batch's latest occurred_at and every table id comes from the table root, so a retry writes the same bytes.
 */
export function buildOpenTableObjectBatch(
  config: Pick<ObjectStorageSinkConfig, "prefix" | "writeManifest" | "fileFormat" | "tableFormat">,
  rows: readonly WarehouseEventRow[],
  location: (key: string) => string,
): OpenTableObjectBatch {
  const { fileFormat, tableFormat } = config;
  if (fileFormat === "ndjson_gz") {
    const b = buildObjectBatch(config.prefix, rows, location);
    const uploads: ObjectUpload[] = [{ role: "data", key: b.dataKey, body: b.body, contentType: "application/gzip" }];
    if (config.writeManifest) uploads.push(json(b.manifest, "application/json", "manifest", b.manifestKey));
    return { token: b.token, rows: b.rows, fileFormat, tableFormat, uploads };
  }
  const sorted = byInsertId(rows);
  const token = batchToken(sorted);
  const partition = partitionOf(sorted[0]!);
  const base = config.prefix ? `${config.prefix}/` : "";
  const dataKey = dataKeyOf(base, partition, `${token}.parquet`);
  const tableRoot = location(config.prefix).replace(/\/$/, "");
  const clock = new Date(sorted.map((r) => r.occurred_at).sort().at(-1)!);
  const iceberg = tableFormat === "iceberg_v2" ? buildIcebergTableMetadata({ tableUuid: uuidFrom(`archway.iceberg:${tableRoot}`), location: tableRoot, now: clock }) : undefined;
  const file = encodeWarehouseParquet(sorted, { compression: "GZIP", ...(iceberg ? { fieldIds: icebergFieldIds(iceberg) } : {}) });
  const uploads: ObjectUpload[] = [{ role: "data", key: dataKey, body: new Uint8Array(file.bytes), contentType: "application/vnd.apache.parquet" }];

  if (iceberg) {
    const built = buildIcebergSnapshotCommit(iceberg, { dataFiles: [{ bytes: file.bytes }], now: clock });
    // The catalog puts data files under `<location>/data/`; this sink keeps the Hive layout under the prefix, which Iceberg allows as an absolute path.
    const { commit_sha256: _digest, ...body } = { ...built, data_files: built.data_files.map((f) => ({ ...f, "file-path": location(dataKey) })) };
    uploads.push(json({ ...body, commit_sha256: sha256Hex(canonicalJson(body)) }, "application/json", "iceberg_commit", `${base}_iceberg_commits/dt=${partition.dt}/${token}.iceberg.json`));
  } else if (tableFormat === "delta") {
    // Version 0 of a table rooted at the prefix: `add.path` is the data key relative to the root. A loader renumbers it when it appends to `_delta_log`.
    const metaData = deltaTableMetaData({ tableId: uuidFrom(`archway.delta:${tableRoot}`), now: clock });
    const log = buildDeltaCommitLog({ version: 0, metaData, dataFiles: [{ bytes: file.bytes }], now: clock });
    uploads.push(json(log.text, "application/x-ndjson", "delta_commit", `${base}_delta_commits/dt=${partition.dt}/${token}.delta.json`));
  } else if (config.writeManifest) {
    uploads.push(json(manifestJson({ token, location: location(dataKey), fileFormat: "PARQUET", body: file.bytes, sorted }), "application/json", "manifest", `${base}_manifests/dt=${partition.dt}/${token}.manifest.json`));
  }
  return { token, rows: sorted.length, fileFormat, tableFormat, uploads };
}

type Target = { url: (key: string) => string; location: (key: string) => string };

function targetOf(c: ObjectStorageSinkConfig): Target {
  switch (c.provider) {
    case "s3": {
      const origin = c.endpoint ? new URL(c.endpoint).origin : undefined;
      return {
        url: (key) => (origin ? `${origin}/${c.bucket}/${encodeKey(key)}` : `https://${c.bucket}.s3.${c.region}.amazonaws.com/${encodeKey(key)}`),
        location: (key) => `s3://${c.bucket}/${key}`,
      };
    }
    case "r2":
      return { url: (key) => `https://${c.accountId}.r2.cloudflarestorage.com/${c.bucket}/${encodeKey(key)}`, location: (key) => `r2://${c.bucket}/${key}` };
    case "gcs":
      return {
        url: (key) => `https://storage.googleapis.com/upload/storage/v1/b/${c.bucket}/o?uploadType=media&name=${encodeURIComponent(key)}`,
        location: (key) => `gs://${c.bucket}/${key}`,
      };
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Send

const GCS_SCOPE = "https://www.googleapis.com/auth/devstorage.read_write";

/** The vendor's error name and nothing else: S3 and R2 answer XML `<Code>`, GCS JSON `error.errors[0].reason`. */
function errorCode(text: string): string | undefined {
  const xml = /<Code>([A-Za-z0-9.]{1,64})<\/Code>/.exec(text)?.[1];
  if (xml) return xml;
  try {
    const reason = (JSON.parse(text) as { error?: { errors?: { reason?: unknown }[] } }).error?.errors?.[0]?.reason;
    return typeof reason === "string" ? reason.slice(0, 64) : undefined;
  } catch {
    return undefined;
  }
}

type Put = (key: string, body: Uint8Array<ArrayBuffer>, contentType: string, summary: Record<string, unknown>) => Promise<HttpResult>;

async function send(items: MappedItem[], ctx: SendContext<ObjectStorageSinkConfig>): Promise<SendResult> {
  if (items.length === 0) return { http: [], outcomes: [] };
  const config = ctx.config;
  if (config.provider === "s3" && config.endpoint) {
    const problem = objectStorageEndpointProblem(config.endpoint);
    if (problem) return { http: [], outcomes: failAll(items.length, { message: problem, code: "url_not_allowed" }) };
  }
  const target = targetOf(config);
  let batch: OpenTableObjectBatch;
  try {
    batch = buildOpenTableObjectBatch(config, items.map((i) => i.item as WarehouseEventRow), target.location);
  } catch {
    // The writer's message can name a column; the value never leaves. A batch that does not encode will not encode on a retry either.
    return { http: [], outcomes: failAll(items.length, { message: `the batch could not be encoded as ${config.fileFormat} / ${config.tableFormat}`, code: "encode_failed" }) };
  }
  const [data, ...artifacts] = batch.uploads as [ObjectUpload, ...ObjectUpload[]];
  const summary = {
    provider: config.provider, bucket: config.bucket, key: data.key, rows: batch.rows, bytes: data.body.byteLength, batch_token: batch.token,
    file_format: batch.fileFormat, table_format: batch.tableFormat,
  };
  if (ctx.testMode) {
    return dryRun(items.length, { method: config.provider === "gcs" ? "POST" : "PUT", url: target.url(data.key), request: { ...summary, artifacts: artifacts.map((a) => ({ role: a.role, key: a.key, bytes: a.body.byteLength })) } });
  }

  let effectiveFetch: typeof fetch & { close?: () => void } = ctx.fetch;
  let ownsPinnedFetch = false;
  if (config.provider === "s3" && config.endpoint && ctx.fetch === globalThis.fetch) {
    const pinned = await resolveObjectStorageEndpointFetch(config.endpoint);
    if (!pinned.ok) return { http: [], outcomes: failAll(items.length, pinned.error) };
    effectiveFetch = pinned.fetch;
    ownsPinnedFetch = true;
  }

  try {
    const http: HttpRecord[] = [];
    const derived: string[] = [];
    let put: Put;
    if (config.provider === "gcs") {
      const auth = await googleAccessToken(ctx, GCS_SCOPE);
      if (auth.record) http.push(auth.record);
      derived.push(auth.token ?? "", auth.assertion ?? "");
      if (!auth.token) return sinkScrubber(ctx.credentials, derived)({ http, outcomes: failAll(items.length, auth.error ?? { message: "no access token", code: "missing_credentials" }) });
      const token = auth.token;
      put = (key, body, contentType, s) => requestBytes({ fetch: effectiveFetch, method: "POST", url: target.url(key), headers: { authorization: `Bearer ${token}`, "content-type": contentType }, body, summary: s, signal: ctx.signal });
    } else {
      const { access_key_id: accessKeyId, secret_access_key: secretAccessKey, session_token: sessionToken } = ctx.credentials;
      if (!accessKeyId || !secretAccessKey) return { http: [], outcomes: failAll(items.length, { message: "set access_key_id and secret_access_key", code: "missing_credentials" }) };
      const region = config.provider === "r2" ? "auto" : config.region;
      put = (key, body, contentType, s) => {
        const url = target.url(key);
        const payloadHash = sha256Hex(body);
        const signed = signV4({ method: "PUT", url, headers: { "content-type": contentType, "x-amz-content-sha256": payloadHash }, payloadHash, accessKeyId, secretAccessKey, sessionToken, region, service: "s3", now: ctx.now });
        derived.push(signed.signature);
        return requestBytes({ fetch: effectiveFetch, method: "PUT", url, headers: signed.headers, body, summary: s, signal: ctx.signal });
      };
    }

    const fail = (res: HttpResult): SendResult => {
      if (res.error) return { http, outcomes: failAll(items.length, res.error) };
      if (res.status !== undefined && res.status >= 300 && res.status < 400) {
        res.record.responseExcerpt = "redirect_refused";
        return { http, outcomes: failAll(items.length, { message: `HTTP ${res.status} redirect refused`, status: res.status, code: "redirect_refused" }) };
      }
      const code = errorCode(res.text);
      res.record.responseExcerpt = code ?? "";
      if (res.status === 401 && config.provider === "gcs") forgetGoogleToken(ctx, GCS_SCOPE);
      const error: DeliveryError = { ...httpError(res, code), message: `HTTP ${res.status}${code ? ` ${code}` : ""}` };
      return { http, outcomes: failAll(items.length, error) };
    };
    const ok = (res: HttpResult) => !res.error && res.status !== undefined && res.status >= 200 && res.status < 300;
    const scrub = (r: SendResult) => sinkScrubber(ctx.credentials, derived)(r);

    // In order: the data object, then the artifact that names it. A failed artifact fails the batch, and the retry writes both again under the same keys.
    for (const up of batch.uploads) {
      const s = up.role === "data" ? summary : { ...summary, key: up.key, ...(up.role === "manifest" ? { manifest: true } : { artifact: up.role }) };
      const res = await put(up.key, up.body, up.contentType, s);
      http.push(res.record);
      if (!ok(res)) return scrub(fail(res));
    }
    return scrub({ http, outcomes: okAll(items.length) });
  } finally {
    if (ownsPinnedFetch) effectiveFetch.close?.();
  }
}

export const objectStorageSinkAdapter: DestinationAdapter<ObjectStorageSinkConfig> = {
  type: "object_storage_sink",
  label: "S3 / R2 / GCS Data Lake & Iceberg Sink",
  category: "analytics",
  limits: { maxBatchSize: 1000, requestsPerSecond: 10 },
  credentialKeys: ["access_key_id", "secret_access_key", "session_token", "client_email", "private_key", "private_key_id", "access_token"],
  configSchema: objectStorageSinkConfig,
  configProblem: (config) => (config.provider === "s3" && config.endpoint ? objectStorageEndpointProblem(config.endpoint) : undefined),
  map: (event, ctx) => mapWarehouseRow(event, ctx.now),
  /** One object per (workspace, day, hour): a batch never spans two partitions. */
  groupKey: (item) => {
    const p = partitionOf(item.item as WarehouseEventRow);
    return `${p.workspace_id}/${p.dt}/${p.hr}`;
  },
  send,
  classify: (error) => (error.code === "encode_failed" ? "drop" : classifyWarehouseError(error)),
};

// ---------------------------------------------------------------------------------------------------------------------------------
// Iceberg DDL

const ICEBERG_TYPES: Record<ColumnKind, string> = { string: "STRING", int64: "BIGINT", timestamp: "TIMESTAMP", string_array: "ARRAY<STRING>", json: "STRING" };
const ICEBERG_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const ICEBERG_LOCATION = /^(?:s3|s3a|gs|r2):\/\/[a-z0-9][a-z0-9._-]{1,62}(?:\/[A-Za-z0-9._=-]+)*\/?$/;

/**
 * An Iceberg v2 table for the events, in Spark SQL (`USING iceberg`), partitioned by workspace and day. Load the NDJSON objects into it with
 * `INSERT INTO ... SELECT ... FROM json.\`<prefix>/workspace_id=.../dt=...\``; Trino, Athena, DuckDB and Snowflake read the table through the catalog.
 */
export function icebergEventsTableDdl(catalog: string, namespace: string, table: string, location: string): string {
  if (!ICEBERG_NAME.test(catalog) || !namespace.split(".").every((n) => ICEBERG_NAME.test(n)) || !ICEBERG_NAME.test(table)) throw new Error("invalid Iceberg catalog, namespace or table name");
  if (!ICEBERG_LOCATION.test(location)) throw new Error("invalid Iceberg table location: use s3://, s3a://, gs:// or r2:// with a bucket and a plain path");
  const columns = WAREHOUSE_COLUMNS.map((c) => `  ${c.name} ${ICEBERG_TYPES[c.kind]}${c.required ? " NOT NULL" : ""}`);
  return [
    `CREATE TABLE IF NOT EXISTS ${catalog}.${namespace}.${table} (`,
    columns.join(",\n"),
    ")",
    "USING iceberg",
    "PARTITIONED BY (workspace_id, days(occurred_at))",
    `LOCATION '${location}'`,
    `TBLPROPERTIES ('format-version' = '2', 'write.format.default' = 'parquet', 'archway.schema_version' = '${WAREHOUSE_SCHEMA_VERSION}')`,
  ].join("\n");
}
