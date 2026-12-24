import assert from "node:assert/strict";
import { createHash, generateKeyPairSync } from "node:crypto";
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { loadCases, runContractCase } from "@archwayai/connections-sdk/testing";
import type { DeliveryError, ItemOutcome, MappedItem } from "@archwayai/connections-sdk";
import { parseEvent } from "@archwayai/connections-spec";
import {
  icebergEventsTableDdl, inspectParquetFooter, objectStorageEndpointProblem, objectStorageSinkAdapter, objectStorageSinkConfig, resolveObjectStorageEndpointFetch, signV4,
  verifyDeltaCommitLog, verifyIcebergCommit, WAREHOUSE_COLUMNS,
} from "./index.ts";
import type { IcebergSnapshotCommit, ObjectStorageSinkConfig, ParquetFooter, WarehouseEventRow } from "./index.ts";

const FIXTURES = fileURLToPath(new URL("../../fixtures/object_storage_sink", import.meta.url));
const WORKSPACE = "0198a000-0000-7000-8000-000000000001";
const NOW = new Date("2026-12-06T12:00:00Z");
const S3 = objectStorageSinkConfig.parse({ provider: "s3", bucket: "acme-lake", region: "eu-west-1" });
const KEYS = { access_key_id: "AKIAUNIT0123456789AB", secret_access_key: "unitSecretAccessKey0123456789abcdefghijk", session_token: "unitSessionToken0123456789" };
const sha = (b: string | Uint8Array) => createHash("sha256").update(b).digest("hex");

function itemOf(i: number, occurredAt = "2026-12-06T10:00:00Z"): MappedItem {
  const r = parseEvent({ event_id: `evt_os_unit_${String(i).padStart(4, "0")}`, event_name: "page_view", occurred_at: occurredAt, identity: { instance_id: `cid_${i}` }, traits: { email: "lake.person@example.com" } }, { consent: { scope: "analytics" }, now: NOW });
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  const m = objectStorageSinkAdapter.map({ ...r.event, tenant_id: WORKSPACE }, { config: S3, testMode: false, now: NOW });
  assert.equal(m.kind, "item");
  if (m.kind !== "item") throw new Error("unreachable");
  return { eventId: r.event.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
}

function errorOf(o: ItemOutcome | undefined): DeliveryError {
  assert.ok(o && !o.ok, "the item failed");
  return o.error;
}

type Call = { method: string; url: string; headers: Record<string, string>; bytes: Buffer; text: string };
function scripted(answer: (call: Call) => Response = () => new Response(null, { status: 200 })) {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const body = init?.body;
    const bytes = typeof body === "string" ? Buffer.from(body) : body instanceof Uint8Array ? Buffer.from(body) : Buffer.alloc(0);
    const call = { method: init?.method ?? "GET", url: String(input), headers, bytes, text: typeof body === "string" ? body : "" };
    calls.push(call);
    return answer(call);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}
const send = (items: MappedItem[], config: ObjectStorageSinkConfig, credentials: Record<string, string>, fetch: typeof globalThis.fetch, testMode = false) =>
  objectStorageSinkAdapter.send(items, { config, credentials, testMode, fetch, now: NOW });
const ndjsonRows = (gz: Buffer): WarehouseEventRow[] => gunzipSync(gz).toString("utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as WarehouseEventRow);

describe("object_storage_sink contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) it(`${file}: ${c.name}`, () => runContractCase(objectStorageSinkAdapter, c));
});

describe("AWS Signature Version 4", () => {
  const empty = sha("");
  it("matches the aws-sig-v4-test-suite get-vanilla vector", () => {
    const s = signV4({ method: "GET", url: "https://example.amazonaws.com/", headers: {}, payloadHash: empty, accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY", region: "us-east-1", service: "service", now: new Date("2015-08-30T12:36:00Z") });
    assert.equal(s.signature, "5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
    assert.equal(s.headers.authorization, "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31");
  });

  it("matches the S3 documentation's GET and PUT object examples", () => {
    const base = { accessKeyId: "AKIAIOSFODNN7EXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY", region: "us-east-1", service: "s3", now: new Date("2013-05-24T00:00:00Z") };
    const get = signV4({ ...base, method: "GET", url: "https://examplebucket.s3.amazonaws.com/test.txt", headers: { range: "bytes=0-9", "x-amz-content-sha256": empty }, payloadHash: empty });
    assert.equal(get.signature, "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
    const h = sha("Welcome to Amazon S3.");
    const put = signV4({ ...base, method: "PUT", url: "https://examplebucket.s3.amazonaws.com/test%24file.text", headers: { date: "Fri, 24 May 2013 00:00:00 GMT", "x-amz-storage-class": "REDUCED_REDUNDANCY", "x-amz-content-sha256": h }, payloadHash: h });
    assert.equal(put.signature, "98ad721746da40c64f1a55b78f14c238d841ea1380cd77a1b5971af0ece108bd");
  });
});

describe("object_storage_sink S3 and R2", () => {
  it("PUTs one gzip NDJSON object that round-trips to the mapped rows, signed over its exact bytes, then a manifest that describes it", async () => {
    const items = [itemOf(2), itemOf(1), itemOf(3)];
    const { fetch, calls } = scripted();
    const res = await send(items, S3, KEYS, fetch);
    assert.deepEqual(res.outcomes, [{ ok: true }, { ok: true }, { ok: true }]);
    assert.equal(calls.length, 2);
    const [data, manifestCall] = calls;
    const rows = ndjsonRows(data!.bytes);
    const want = items.map((i) => i.item as WarehouseEventRow).sort((a, b) => (a.insert_id < b.insert_id ? -1 : 1));
    assert.deepEqual(rows, want);
    assert.ok(!gunzipSync(data!.bytes).toString().includes("lake.person@example.com"));
    assert.match(data!.url, /^https:\/\/acme-lake\.s3\.eu-west-1\.amazonaws\.com\/archway\/events\/workspace_id%3D0198a000-0000-7000-8000-000000000001\/dt%3D2026-12-06\/hr%3D10\/[a-f0-9]{64}\.ndjson\.gz$/);
    assert.equal(data!.headers["content-type"], "application/gzip");
    assert.equal(data!.headers["x-amz-content-sha256"], sha(data!.bytes));
    assert.equal(data!.headers["x-amz-security-token"], KEYS.session_token);
    const resigned = signV4({ method: "PUT", url: data!.url, headers: { "content-type": "application/gzip", "x-amz-content-sha256": sha(data!.bytes) }, payloadHash: sha(data!.bytes), accessKeyId: KEYS.access_key_id, secretAccessKey: KEYS.secret_access_key, sessionToken: KEYS.session_token, region: "eu-west-1", service: "s3", now: NOW });
    assert.equal(data!.headers.authorization, resigned.headers.authorization);
    assert.match(data!.headers.authorization!, /SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date;x-amz-security-token,/);

    const manifest = JSON.parse(manifestCall!.bytes.toString("utf8"));
    const token = /\/([a-f0-9]{64})\.ndjson\.gz$/.exec(data!.url)![1];
    assert.equal(manifestCall!.url, `https://acme-lake.s3.eu-west-1.amazonaws.com/archway/events/_manifests/dt%3D2026-12-06/${token}.manifest.json`);
    assert.equal(manifest.batch_token, token);
    assert.equal(manifest.data_file.content_sha256, sha(data!.bytes));
    assert.equal(manifest.data_file.file_size_in_bytes, data!.bytes.byteLength);
    assert.equal(manifest.data_file.record_count, 3);
    assert.equal(manifest.data_file.location, `s3://acme-lake/archway/events/workspace_id=${WORKSPACE}/dt=2026-12-06/hr=10/${token}.ndjson.gz`);
    assert.deepEqual(manifest.partition, { workspace_id: WORKSPACE, dt: "2026-12-06", hr: "10" });
    assert.equal(manifest.min_occurred_at, "2026-12-06T10:00:00.000Z");
    assert.deepEqual(manifest.partition_spec.map((p: { transform: string }) => p.transform), ["identity", "day", "hour"]);

    const logged = JSON.stringify(res);
    for (const secret of [KEYS.secret_access_key, KEYS.session_token, resigned.signature]) assert.ok(!logged.includes(secret));
  });

  it("writes the same key and bytes for the same events in any order, so a retry overwrites rather than duplicates", async () => {
    const a = scripted();
    const b = scripted();
    await send([itemOf(1), itemOf(2)], S3, KEYS, a.fetch);
    await send([itemOf(2), itemOf(1)], S3, KEYS, b.fetch);
    assert.equal(a.calls[0]!.url, b.calls[0]!.url);
    assert.ok(a.calls[0]!.bytes.equals(b.calls[0]!.bytes));
    assert.ok(a.calls[1]!.bytes.equals(b.calls[1]!.bytes), "the manifest is deterministic too");
  });

  it("R2 goes to {account}.r2.cloudflarestorage.com/{bucket}, signed for region auto", async () => {
    const config = objectStorageSinkConfig.parse({ provider: "r2", accountId: "0123456789abcdef0123456789abcdef", bucket: "acme-lake", writeManifest: false });
    const { fetch, calls } = scripted();
    await send([itemOf(1)], config, KEYS, fetch);
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.url, /^https:\/\/0123456789abcdef0123456789abcdef\.r2\.cloudflarestorage\.com\/acme-lake\/archway\/events\/workspace_id%3D/);
    assert.match(calls[0]!.headers.authorization!, /Credential=AKIAUNIT0123456789AB\/20261206\/auto\/s3\/aws4_request/);
    assert.equal(ndjsonRows(calls[0]!.bytes).length, 1);
  });

  it("a failed manifest write fails the batch as a retry after the data object was written", async () => {
    const { fetch, calls } = scripted((c) => new Response(c.url.includes("_manifests") ? "<Error><Code>SlowDown</Code></Error>" : null, { status: c.url.includes("_manifests") ? 503 : 200 }));
    const res = await send([itemOf(1)], S3, KEYS, fetch);
    assert.equal(calls.length, 2);
    assert.equal(res.outcomes[0]!.ok, false);
    assert.equal(objectStorageSinkAdapter.classify(errorOf(res.outcomes[0])), "retry");
    assert.equal(res.http[1]!.responseExcerpt, "SlowDown");
  });

  it("missing keys park the destination and send nothing", async () => {
    const { fetch, calls } = scripted();
    const res = await send([itemOf(1)], S3, { access_key_id: "AKIAUNIT0123456789AB" }, fetch);
    assert.equal(calls.length, 0);
    assert.equal(objectStorageSinkAdapter.classify(errorOf(res.outcomes[0])), "reauth");
  });
});

describe("object_storage_sink GCS", () => {
  const GCS = objectStorageSinkConfig.parse({ provider: "gcs", bucket: "acme.lake_eu", prefix: "lake/events" });

  it("uploads gzip NDJSON with a bearer token to the media upload endpoint; the object round-trips", async () => {
    const { fetch, calls } = scripted(() => new Response(JSON.stringify({ kind: "storage#object" }), { status: 200 }));
    const res = await send([itemOf(1), itemOf(2)], GCS, { access_token: "ya29.gcs_unit_token_0123456789" }, fetch);
    assert.deepEqual(res.outcomes, [{ ok: true }, { ok: true }]);
    assert.equal(calls.length, 2);
    const u = new URL(calls[0]!.url);
    assert.equal(u.origin + u.pathname, "https://storage.googleapis.com/upload/storage/v1/b/acme.lake_eu/o");
    assert.equal(u.searchParams.get("uploadType"), "media");
    assert.match(u.searchParams.get("name")!, /^lake\/events\/workspace_id=0198a000-0000-7000-8000-000000000001\/dt=2026-12-06\/hr=10\/[a-f0-9]{64}\.ndjson\.gz$/);
    assert.equal(calls[0]!.headers.authorization, "Bearer ya29.gcs_unit_token_0123456789");
    assert.equal(ndjsonRows(calls[0]!.bytes).length, 2);
    assert.match(new URL(calls[1]!.url).searchParams.get("name")!, /^lake\/events\/_manifests\/dt=2026-12-06\/[a-f0-9]{64}\.manifest\.json$/);
    assert.equal(JSON.parse(calls[1]!.bytes.toString()).data_file.location.startsWith("gs://acme.lake_eu/lake/events/workspace_id="), true);
    assert.ok(!JSON.stringify(res).includes("ya29.gcs_unit_token_0123456789"));
  });

  it("exchanges a service-account JWT for a storage token first", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const credentials = { client_email: "lake@acme.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString() };
    const { fetch, calls } = scripted((c) => new Response(JSON.stringify(c.url.includes("oauth2") ? { access_token: "ya29.gcs_minted_0123456789", expires_in: 3599 } : {}), { status: 200 }));
    const res = await send([itemOf(1)], { ...GCS, writeManifest: false }, credentials, fetch);
    assert.deepEqual(res.outcomes, [{ ok: true }]);
    assert.equal(calls[0]!.url, "https://oauth2.googleapis.com/token");
    const claims = JSON.parse(Buffer.from(new URLSearchParams(calls[0]!.text).get("assertion")!.split(".")[1]!, "base64url").toString());
    assert.equal(claims.scope, "https://www.googleapis.com/auth/devstorage.read_write");
    assert.equal(calls[1]!.headers.authorization, "Bearer ya29.gcs_minted_0123456789");
    assert.ok(!JSON.stringify(res).includes("ya29.gcs_minted_0123456789"));
  });

  it("classifies GCS answers: 401 reauth, 429 retry, 400 drop", async () => {
    for (const [status, want] of [[401, "reauth"], [403, "reauth"], [429, "retry"], [500, "retry"], [400, "drop"]] as const) {
      const { fetch } = scripted(() => new Response(JSON.stringify({ error: { code: status, errors: [{ reason: "x" }] } }), { status }));
      const res = await send([itemOf(1)], GCS, { access_token: "ya29.gcs_unit_token_0123456789" }, fetch);
      assert.equal(objectStorageSinkAdapter.classify(errorOf(res.outcomes[0])), want, String(status));
    }
  });
});

describe("object_storage_sink endpoints and config", () => {
  const env = { CONNECTIONS_OBJECT_STORAGE_ALLOWED_ORIGINS: "https://minio.example.com, https://s3.storage.example.net:9443" };

  it("allows only listed public https origins for a custom S3 endpoint", () => {
    assert.equal(objectStorageEndpointProblem("https://minio.example.com", env), undefined);
    assert.equal(objectStorageEndpointProblem("https://s3.storage.example.net:9443/", env), undefined);
    for (const bad of [
      "http://minio.example.com", "https://user:pw@minio.example.com", "https://minio.example.com/path", "https://minio.example.com/?x=1", "https://minio.example.com.evil.example",
      "https://evil.example", "https://127.0.0.1", "https://10.0.0.5", "https://169.254.169.254", "https://[::1]", "https://localhost", "https://metadata.google.internal", "not a url", "file:///etc/passwd",
    ]) assert.ok(objectStorageEndpointProblem(bad, { CONNECTIONS_OBJECT_STORAGE_ALLOWED_ORIGINS: `${env.CONNECTIONS_OBJECT_STORAGE_ALLOWED_ORIGINS}, https://127.0.0.1, https://169.254.169.254, https://localhost` }), bad);
  });

  it("a stored endpoint that is no longer allowed fails as a settings problem and sends nothing", async () => {
    const { fetch, calls } = scripted();
    const config = objectStorageSinkConfig.parse({ provider: "s3", bucket: "acme-lake", region: "us-east-1", endpoint: "https://evil.example" });
    const res = await send([itemOf(1)], config, KEYS, fetch);
    assert.equal(calls.length, 0);
    assert.equal(objectStorageSinkAdapter.classify(errorOf(res.outcomes[0])), "reauth");
    assert.ok(objectStorageSinkAdapter.configProblem!(config));
  });

  it("an allowed custom endpoint is addressed path-style", async () => {
    const before = process.env.CONNECTIONS_OBJECT_STORAGE_ALLOWED_ORIGINS;
    process.env.CONNECTIONS_OBJECT_STORAGE_ALLOWED_ORIGINS = "https://minio.example.com";
    try {
      const { fetch, calls } = scripted();
      await send([itemOf(1)], objectStorageSinkConfig.parse({ provider: "s3", bucket: "acme-lake", region: "us-east-1", endpoint: "https://minio.example.com", writeManifest: false }), KEYS, fetch);
      assert.match(calls[0]!.url, /^https:\/\/minio\.example\.com\/acme-lake\/archway\/events\/workspace_id%3D/);
    } finally {
      if (before === undefined) delete process.env.CONNECTIONS_OBJECT_STORAGE_ALLOWED_ORIGINS; else process.env.CONNECTIONS_OBJECT_STORAGE_ALLOWED_ORIGINS = before;
    }
  });

  it("pins custom S3 endpoints to validated public DNS addresses and refuses private IP rebinding or redirects", async () => {
    // Private / metadata DNS answers fail closed as url_not_allowed (classified as reauth).
    for (const addr of [
      { address: "10.0.0.8", family: 4 },
      { address: "169.254.169.254", family: 4 },
      { address: "127.0.0.1", family: 4 },
      { address: "::ffff:127.0.0.1", family: 6 },
    ]) {
      const blocked = await resolveObjectStorageEndpointFetch("https://minio.example.com", async () => [addr]);
      assert.equal(blocked.ok, false, addr.address);
      if (!blocked.ok) {
        assert.equal(blocked.error.code, "url_not_allowed");
        assert.equal(objectStorageSinkAdapter.classify(blocked.error), "reauth");
      }
    }

    // Transient DNS lookup failure retries without tripping reauth.
    const transient = await resolveObjectStorageEndpointFetch("https://minio.example.com", async () => {
      throw new Error("EAI_AGAIN");
    });
    assert.equal(transient.ok, false);
    if (!transient.ok) {
      assert.equal(transient.error.network, true);
      assert.equal(transient.error.ambiguous, false);
      assert.equal(objectStorageSinkAdapter.classify(transient.error), "retry");
    }

    // Valid public IP returns a pinned fetch bound strictly to the endpoint hostname.
    const resolved = await resolveObjectStorageEndpointFetch("https://minio.example.com", async () => [{ address: "93.184.216.34", family: 4 }]);
    assert.equal(resolved.ok, true);
    if (resolved.ok) {
      await assert.rejects(resolved.fetch("https://evil.example/bucket/obj"), /mismatched hostname/);
    }

    // HTTP 3xx redirects are explicitly refused without following.
    const { fetch: redirFetch } = scripted(() => new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest/meta-data" } }));
    const res = await send([itemOf(1)], { ...S3, writeManifest: false }, KEYS, redirFetch);
    assert.equal(res.outcomes[0]!.ok, false);
    assert.equal(errorOf(res.outcomes[0]).code, "redirect_refused");
    assert.equal(res.http[0]!.responseExcerpt, "redirect_refused");
  });

  it("send() enforces DNS rebinding refusal end-to-end on globalThis.fetch for allowlisted custom S3 endpoints", async (ctx) => {
    const before = process.env.CONNECTIONS_OBJECT_STORAGE_ALLOWED_ORIGINS;
    process.env.CONNECTIONS_OBJECT_STORAGE_ALLOWED_ORIGINS = "https://minio-rebind.example.com";
    const dnsMock = ctx.mock.method(dns, "lookup", async () => [{ address: "10.0.0.8", family: 4 }]);
    syncBuiltinESMExports();
    ctx.after(() => {
      dnsMock.mock.restore();
      syncBuiltinESMExports();
      if (before === undefined) delete process.env.CONNECTIONS_OBJECT_STORAGE_ALLOWED_ORIGINS;
      else process.env.CONNECTIONS_OBJECT_STORAGE_ALLOWED_ORIGINS = before;
    });
    const config = objectStorageSinkConfig.parse({ provider: "s3", bucket: "acme-lake", region: "us-east-1", endpoint: "https://minio-rebind.example.com", writeManifest: false });
    const res = await send([itemOf(1)], config, KEYS, globalThis.fetch);
    assert.equal(res.http.length, 0);
    assert.equal(res.outcomes[0]!.ok, false);
    assert.equal(errorOf(res.outcomes[0]).code, "url_not_allowed");
    assert.equal(objectStorageSinkAdapter.classify(errorOf(res.outcomes[0])), "reauth");
  });

  it("rejects prefixes, buckets, regions and account ids that could escape their place in a key or host", () => {
    const bad = [
      { provider: "s3", bucket: "acme-lake", region: "us-east-1", prefix: "../other" },
      { provider: "s3", bucket: "acme-lake", region: "us-east-1", prefix: "/abs" },
      { provider: "s3", bucket: "acme-lake", region: "us-east-1", prefix: "a//b" },
      { provider: "s3", bucket: "acme-lake", region: "us-east-1", prefix: "a/./b" },
      { provider: "s3", bucket: "Acme_Lake", region: "us-east-1" },
      { provider: "s3", bucket: "acme.lake", region: "us-east-1" },
      { provider: "s3", bucket: "acme-lake", region: "evil.example/x" },
      { provider: "r2", accountId: "evil.example", bucket: "acme-lake" },
      { provider: "gcs", bucket: "acme-lake/../x" },
      { provider: "azure", bucket: "acme-lake" },
    ];
    for (const c of bad) assert.equal(objectStorageSinkConfig.safeParse(c).success, false, JSON.stringify(c));
  });

  it("groups a batch by workspace, day and hour, so one object never spans two partitions", () => {
    const g = objectStorageSinkAdapter.groupKey!;
    assert.equal(g(itemOf(1, "2026-12-06T10:00:00Z")), g(itemOf(2, "2026-12-06T10:59:59Z")));
    assert.notEqual(g(itemOf(1, "2026-12-06T10:00:00Z")), g(itemOf(2, "2026-12-06T11:00:00Z")));
    assert.equal(g(itemOf(1, "2026-12-06T10:00:00Z")), `${WORKSPACE}/2026-12-06/10`);
  });

  it("test mode makes no network call", async () => {
    const fetch = (async () => { throw new Error("network call in test mode"); }) as typeof globalThis.fetch;
    const res = await send([itemOf(1)], S3, KEYS, fetch, true);
    assert.equal(res.dryRun, true);
    assert.deepEqual(res.outcomes, [{ ok: true }]);
  });
});

describe("Iceberg DDL", () => {
  it("creates an Iceberg v2 table with every column, partitioned by workspace and day", () => {
    const ddl = icebergEventsTableDdl("lake", "archway.prod", "events", "s3://acme-lake/iceberg/events");
    assert.match(ddl, /^CREATE TABLE IF NOT EXISTS lake\.archway\.prod\.events \(/);
    assert.match(ddl, /\nUSING iceberg\nPARTITIONED BY \(workspace_id, days\(occurred_at\)\)\nLOCATION 's3:\/\/acme-lake\/iceberg\/events'\n/);
    assert.match(ddl, /'format-version' = '2'/);
    assert.match(ddl, /person_key_hashes ARRAY<STRING>,/);
    for (const c of WAREHOUSE_COLUMNS) assert.match(ddl, new RegExp(`\\n  ${c.name} `));
  });

  it("refuses names and locations that would change the statement", () => {
    assert.throws(() => icebergEventsTableDdl("lake", "archway", "events", "s3://acme-lake/x'; DROP TABLE y; --"));
    assert.throws(() => icebergEventsTableDdl("lake", "archway", "events", "file:///etc"));
    assert.throws(() => icebergEventsTableDdl("lake", "archway; DROP", "events", "s3://acme-lake/x"));
    assert.throws(() => icebergEventsTableDdl("lake", "archway", "ev`ents", "s3://acme-lake/x"));
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Parquet, Iceberg v2 and Delta. A small reader for the uploaded bytes: page headers (Thrift compact, i32 and struct fields), RLE/bit-packed levels, PLAIN values.

function readPageHeader(buf: Buffer, start: number): { end: number; fields: Map<number, number | Map<number, number>> } {
  let pos = start;
  const varint = () => {
    let r = 0n;
    for (let s = 0n; ; s += 7n) {
      const b = buf[pos++]!;
      r |= BigInt(b & 0x7f) << s;
      if (!(b & 0x80)) return r;
    }
  };
  const zz = () => { const v = varint(); return Number((v & 1n) === 0n ? v >> 1n : -((v + 1n) >> 1n)); };
  const struct = (): Map<number, number | Map<number, number>> => {
    const out = new Map<number, number | Map<number, number>>();
    let last = 0;
    for (;;) {
      const head = buf[pos++]!;
      if (head === 0) return out;
      const id = head >> 4 ? last + (head >> 4) : zz();
      last = id;
      if ((head & 0x0f) === 5) out.set(id, zz());
      else if ((head & 0x0f) === 12) out.set(id, struct() as Map<number, number>);
      else throw new Error(`unexpected page header field type ${head & 0x0f}`);
    }
  };
  const fields = struct();
  return { end: pos, fields };
}

function decodeLevels(buf: Buffer, bitWidth: number, count: number): number[] {
  const out: number[] = [];
  let pos = 0;
  while (out.length < count) {
    let header = 0n;
    for (let s = 0n; ; s += 7n) { const b = buf[pos++]!; header |= BigInt(b & 0x7f) << s; if (!(b & 0x80)) break; }
    if ((header & 1n) === 0n) {
      const run = Number(header >> 1n);
      let v = 0;
      for (let b = 0; b < Math.ceil(bitWidth / 8); b++) v |= buf[pos++]! << (8 * b);
      for (let k = 0; k < run; k++) out.push(v);
    } else {
      const n = Number(header >> 1n) * 8;
      for (let k = 0; k < n; k++) {
        let v = 0;
        for (let bit = 0; bit < bitWidth; bit++) { const at = k * bitWidth + bit; if ((buf[pos + (at >> 3)]! >> (at & 7)) & 1) v |= 1 << bit; }
        out.push(v);
      }
      pos += Number(header >> 1n) * bitWidth;
    }
  }
  return out.slice(0, count);
}

function readColumn(bytes: Buffer, footer: ParquetFooter, name: string): unknown[] {
  const schema = footer.columns.find((c) => c.name === name)!;
  const isList = schema.convertedType === 3;
  const maxRep = isList ? 1 : 0;
  const maxDef = (schema.repetition === "OPTIONAL" ? 1 : 0) + (isList ? 1 : 0);
  const out: unknown[] = [];
  for (const group of footer.rowGroups) {
    const chunk = group.columns.find((c) => c.path[0] === name)!;
    const { end, fields } = readPageHeader(bytes, chunk.dataPageOffset);
    const compressed = bytes.subarray(end, end + (fields.get(3) as number));
    const body = chunk.codec === "GZIP" ? gunzipSync(compressed) : compressed;
    const numValues = (fields.get(5) as Map<number, number>).get(1)!;
    let pos = 0;
    const levels = (max: number) => {
      if (max === 0) return Array<number>(numValues).fill(0);
      const len = body.readUInt32LE(pos);
      const v = decodeLevels(body.subarray(pos + 4, pos + 4 + len), 32 - Math.clz32(max), numValues);
      pos += 4 + len;
      return v;
    };
    const reps = levels(maxRep);
    const defs = levels(maxDef);
    const value = () => {
      if (chunk.physicalType === "INT64") {
        const raw = body.readBigInt64LE(pos);
        pos += 8;
        if (schema.logicalType === "TIMESTAMP") return new Date(schema.timestamp?.unit === "MICROS" ? Number(raw / 1000n) : Number(raw)).toISOString();
        return Number(raw);
      }
      const len = body.readUInt32LE(pos);
      const v = body.subarray(pos + 4, pos + 4 + len).toString("utf8");
      pos += 4 + len;
      return v;
    };
    for (let i = 0; i < numValues; i++) {
      if (!isList) { out.push(defs[i] === maxDef ? value() : null); continue; }
      if (reps[i] === 0) out.push(defs[i] === 0 && maxDef === 2 ? null : []);
      if (defs[i] === maxDef) (out.at(-1) as unknown[]).push(value());
    }
    assert.equal(pos, body.byteLength, `every byte of the ${name} page is read`);
  }
  return out;
}

/** Every row of an uploaded Parquet object, decoded column by column from its data pages. */
function decodeParquetRows(bytes: Buffer): WarehouseEventRow[] {
  const footer = inspectParquetFooter(bytes);
  const columns = WAREHOUSE_COLUMNS.map((c) => [c.name, readColumn(bytes, footer, c.name)] as const);
  return Array.from({ length: footer.numRows }, (_, i) => Object.fromEntries(columns.map(([name, values]) => [name, values[i]])) as WarehouseEventRow);
}

const RAW_URL = "https://shop.example.com/checkout/thanks";
function richItemOf(i: number): MappedItem {
  const r = parseEvent({
    event_id: `evt_os_pq_${String(i).padStart(4, "0")}`, event_name: "purchase", source: "server", occurred_at: `2026-12-06T10:${String(10 + i).padStart(2, "0")}:00Z`,
    identity: { user_id: `cust_pq_${i}`, instance_id: `cid_${i}` }, traits: { email: "lake.person@example.com" },
    context: { page_url: `${RAW_URL}?utm_source=newsletter_q4&utm_campaign=winter_launch_${i}`, referrer: "https://ref.example.org/landing" },
    properties: { order_id: `order_pq_${1000 + i}`, currency: "USD", value_minor: 1999 + i },
  }, { consent: { scope: "analytics" }, now: NOW });
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  const m = objectStorageSinkAdapter.map({ ...r.event, tenant_id: WORKSPACE }, { config: S3, testMode: false, now: NOW });
  assert.equal(m.kind, "item");
  if (m.kind !== "item") throw new Error("unreachable");
  return { eventId: r.event.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
}
const sortedRows = (items: MappedItem[]) => items.map((i) => i.item as WarehouseEventRow).sort((a, b) => (a.insert_id < b.insert_id ? -1 : 1));
const pq = (extra: Record<string, unknown>) => objectStorageSinkConfig.parse({ provider: "s3", bucket: "acme-lake", region: "eu-west-1", fileFormat: "parquet", ...extra });
const GCS_TOKEN = { access_token: "ya29.gcs_parquet_token_0123456789" };

describe("object_storage_sink Parquet data objects", () => {
  const providers = [
    { name: "S3", config: { provider: "s3", bucket: "acme-lake", region: "eu-west-1" }, credentials: KEYS, objectKey: (c: Call) => decodeURIComponent(new URL(c.url).pathname.replace(/^\/(?:acme-lake\/)?/, "")), location: "s3://acme-lake/" },
    { name: "R2", config: { provider: "r2", accountId: "0123456789abcdef0123456789abcdef", bucket: "acme-lake" }, credentials: KEYS, objectKey: (c: Call) => decodeURIComponent(new URL(c.url).pathname.replace(/^\/acme-lake\//, "")), location: "r2://acme-lake/" },
    { name: "GCS", config: { provider: "gcs", bucket: "acme.lake_eu" }, credentials: GCS_TOKEN, objectKey: (c: Call) => new URL(c.url).searchParams.get("name")!, location: "gs://acme.lake_eu/" },
  ] as const;

  for (const p of providers) {
    it(`${p.name}: uploads one GZIP Parquet object whose decoded rows equal the batch, then a PARQUET manifest that describes it`, async () => {
      const items = [richItemOf(2), richItemOf(1), richItemOf(3)];
      const { fetch, calls } = scripted(() => new Response("{}", { status: 200 }));
      const res = await send(items, objectStorageSinkConfig.parse({ ...p.config, fileFormat: "parquet" }), p.credentials, fetch);
      assert.deepEqual(res.outcomes, [{ ok: true }, { ok: true }, { ok: true }]);
      assert.equal(calls.length, 2);
      const [data, manifestCall] = calls;
      const key = p.objectKey(data!);
      assert.match(key, /^archway\/events\/workspace_id=0198a000-0000-7000-8000-000000000001\/dt=2026-12-06\/hr=10\/[a-f0-9]{64}\.parquet$/);
      assert.equal(data!.headers["content-type"], "application/vnd.apache.parquet");

      assert.deepEqual(decodeParquetRows(data!.bytes), sortedRows(items));
      const footer = inspectParquetFooter(data!.bytes);
      for (const c of footer.rowGroups[0]!.columns) assert.equal(c.codec, "GZIP", c.path.join("."));
      assert.deepEqual(footer.columns.find((c) => c.name === "occurred_at")!.timestamp, { isAdjustedToUTC: true, unit: "MICROS" });
      assert.equal(footer.columns.find((c) => c.name === "occurred_at")!.convertedType, 10, "TIMESTAMP_MICROS");
      assert.ok(!data!.bytes.includes(Buffer.from("lake.person@example.com")));

      const token = /([a-f0-9]{64})\.parquet$/.exec(key)![1]!;
      assert.equal(p.objectKey(manifestCall!), `archway/events/_manifests/dt=2026-12-06/${token}.manifest.json`);
      assert.equal(manifestCall!.headers["content-type"], "application/json");
      const manifest = JSON.parse(manifestCall!.bytes.toString("utf8"));
      assert.deepEqual(manifest.data_file, {
        location: `${p.location}${key}`, file_format: "PARQUET", compression: "gzip", record_count: 3, file_size_in_bytes: data!.bytes.byteLength, content_sha256: sha(data!.bytes),
      });
      assert.equal(manifest.batch_token, token);
      assert.equal(manifest.min_occurred_at, "2026-12-06T10:11:00.000Z");
      assert.equal(manifest.max_occurred_at, "2026-12-06T10:13:00.000Z");
      const logged = JSON.stringify(res);
      for (const secret of Object.values(p.credentials)) assert.ok(!logged.includes(secret), "credentials are scrubbed");
    });
  }

  it("writes the same key and bytes for the same events in any order and at any send time", async () => {
    const a = scripted();
    const b = scripted();
    await send([richItemOf(1), richItemOf(2)], pq({}), KEYS, a.fetch);
    await objectStorageSinkAdapter.send([richItemOf(2), richItemOf(1)], { config: pq({}), credentials: KEYS, testMode: false, fetch: b.fetch, now: new Date("2026-12-07T03:00:00Z") });
    assert.equal(a.calls[0]!.url, b.calls[0]!.url);
    assert.ok(a.calls[0]!.bytes.equals(b.calls[0]!.bytes));
    assert.ok(a.calls[1]!.bytes.equals(b.calls[1]!.bytes));
  });

  it("writeManifest false uploads the Parquet object alone", async () => {
    const { fetch, calls } = scripted();
    await send([richItemOf(1)], pq({ writeManifest: false }), KEYS, fetch);
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.url, /\.parquet$/);
  });
});

describe("object_storage_sink Iceberg v2 commits", () => {
  it("uploads the Parquet object, then a verified Iceberg v2 snapshot commit that names it, read from the real footer", async () => {
    const items = [richItemOf(1), richItemOf(2), richItemOf(3)];
    const { fetch, calls } = scripted();
    const res = await send(items, pq({ tableFormat: "iceberg_v2" }), KEYS, fetch);
    assert.deepEqual(res.outcomes, [{ ok: true }, { ok: true }, { ok: true }]);
    assert.equal(calls.length, 2, "data, then commit: no manifest");
    const [data, commitCall] = calls;
    const token = /([a-f0-9]{64})\.parquet$/.exec(data!.url)![1]!;
    assert.equal(commitCall!.url, `https://acme-lake.s3.eu-west-1.amazonaws.com/archway/events/_iceberg_commits/dt%3D2026-12-06/${token}.iceberg.json`);
    assert.equal(commitCall!.headers["content-type"], "application/json");

    const commit = JSON.parse(commitCall!.bytes.toString("utf8")) as IcebergSnapshotCommit;
    assert.deepEqual(verifyIcebergCommit(commit), { ok: true, problems: [] });
    assert.equal(commit.kind, "archway.iceberg_commit.v1");
    assert.equal(commit.metadata["format-version"], 2);
    assert.equal(commit.metadata.location, "s3://acme-lake/archway/events");
    assert.equal(commit.already_committed, false);
    const [file] = commit.data_files;
    assert.equal(file!["file-path"], `s3://acme-lake/archway/events/workspace_id=${WORKSPACE}/dt=2026-12-06/hr=10/${token}.parquet`);
    assert.equal(file!["file-format"], "PARQUET");
    assert.equal(file!["record-count"], 3);
    assert.equal(file!["file-size-in-bytes"], data!.bytes.byteLength);
    assert.equal(file!["archway.batch_token"], token);
    const hour = Math.floor(Date.parse("2026-12-06T10:00:00Z") / 3_600_000);
    assert.deepEqual(file!.partition, { workspace_id: WORKSPACE, dt: Math.floor(hour / 24), hr: hour }, "partition values come from the TIMESTAMP_MICROS footer bounds");
    assert.equal(commit.snapshot.summary["added-records"], "3");

    // The data file maps to the table by Iceberg field id, and its footer keeps no raw URL, order or UTM bounds.
    const footer = inspectParquetFooter(data!.bytes);
    const ids = Object.fromEntries(commit.metadata.schemas[0]!.fields.map((f) => [f.name, f.id]));
    assert.equal(footer.columns.find((c) => c.name === "insert_id")!.fieldId, ids.insert_id);
    for (const name of ["page_url", "page_path", "referrer", "order_id", "utm_source", "utm_campaign"]) {
      const chunk = footer.rowGroups[0]!.columns.find((c) => c.path[0] === name)!;
      assert.equal(chunk.min, undefined, `${name} min`);
      assert.equal(chunk.max, undefined, `${name} max`);
    }
    const text = commitCall!.bytes.toString("utf8");
    for (const raw of ["shop.example.com", "order_pq_", "newsletter_q4", "winter_launch", "ref.example.org"]) assert.ok(!text.includes(raw), `${raw} is not in the commit`);
  });

  it("a retry builds the same commit bytes, whatever the send time", async () => {
    const a = scripted();
    const b = scripted();
    await send([richItemOf(1), richItemOf(2)], pq({ tableFormat: "iceberg_v2" }), KEYS, a.fetch);
    await objectStorageSinkAdapter.send([richItemOf(2), richItemOf(1)], { config: pq({ tableFormat: "iceberg_v2" }), credentials: KEYS, testMode: false, fetch: b.fetch, now: new Date("2027-01-01T00:00:00Z") });
    assert.equal(a.calls[1]!.url, b.calls[1]!.url);
    assert.ok(a.calls[0]!.bytes.equals(b.calls[0]!.bytes));
    assert.ok(a.calls[1]!.bytes.equals(b.calls[1]!.bytes));
  });

  it("a failed commit upload fails the batch as a retry, and the retry uploads both objects again under the same keys", async () => {
    const failing = scripted((c) => new Response(c.url.includes("_iceberg_commits") ? "<Error><Code>SlowDown</Code></Error>" : null, { status: c.url.includes("_iceberg_commits") ? 503 : 200 }));
    const res = await send([richItemOf(1)], pq({ tableFormat: "iceberg_v2" }), KEYS, failing.fetch);
    assert.equal(failing.calls.length, 2);
    assert.equal(objectStorageSinkAdapter.classify(errorOf(res.outcomes[0])), "retry");
    assert.equal(res.http[1]!.responseExcerpt, "SlowDown");
    const retry = scripted();
    const again = await send([richItemOf(1)], pq({ tableFormat: "iceberg_v2" }), KEYS, retry.fetch);
    assert.deepEqual(again.outcomes, [{ ok: true }]);
    assert.deepEqual(retry.calls.map((c) => c.url), failing.calls.map((c) => c.url));
    assert.ok(retry.calls[1]!.bytes.equals(failing.calls[1]!.bytes));
  });
});

describe("object_storage_sink Delta commits", () => {
  it("uploads the Parquet object, then protocol, metaData and add actions whose path is the data key under the prefix", async () => {
    const items = [richItemOf(1), richItemOf(2)];
    const GCS = objectStorageSinkConfig.parse({ provider: "gcs", bucket: "acme.lake_eu", prefix: "lake/events", fileFormat: "parquet", tableFormat: "delta" });
    const { fetch, calls } = scripted(() => new Response("{}", { status: 200 }));
    const res = await send(items, GCS, GCS_TOKEN, fetch);
    assert.deepEqual(res.outcomes, [{ ok: true }, { ok: true }]);
    assert.equal(calls.length, 2);
    const dataKey = new URL(calls[0]!.url).searchParams.get("name")!;
    const token = /([a-f0-9]{64})\.parquet$/.exec(dataKey)![1]!;
    assert.equal(new URL(calls[1]!.url).searchParams.get("name"), `lake/events/_delta_commits/dt=2026-12-06/${token}.delta.json`);
    assert.equal(calls[1]!.headers["content-type"], "application/x-ndjson");
    assert.deepEqual(decodeParquetRows(calls[0]!.bytes), sortedRows(items));

    const text = calls[1]!.bytes.toString("utf8");
    assert.deepEqual(verifyDeltaCommitLog(text, { version: 0 }), { ok: true, problems: [] });
    const actions = text.trimEnd().split("\n").map((l) => JSON.parse(l) as Record<string, Record<string, unknown>>);
    assert.deepEqual(actions.map((a) => Object.keys(a)[0]), ["commitInfo", "protocol", "metaData", "add"]);
    const add = actions[3]!.add!;
    assert.equal(`lake/events/${String(add.path)}`, dataKey);
    assert.deepEqual(add.partitionValues, { workspace_id: WORKSPACE, dt: "2026-12-06", hr: "10" });
    assert.equal(add.size, calls[0]!.bytes.byteLength);
    assert.equal(JSON.parse(String(add.stats)).numRecords, 2);
    for (const raw of ["shop.example.com", "order_pq_", "newsletter_q4"]) assert.ok(!text.includes(raw), `${raw} is not in the commit`);
    assert.ok(!JSON.stringify(res).includes(GCS_TOKEN.access_token));
  });

  it("a retry builds the same Delta actions, whatever the send time", async () => {
    const a = scripted();
    const b = scripted();
    await send([richItemOf(1)], pq({ tableFormat: "delta" }), KEYS, a.fetch);
    await objectStorageSinkAdapter.send([richItemOf(1)], { config: pq({ tableFormat: "delta" }), credentials: KEYS, testMode: false, fetch: b.fetch, now: new Date("2027-01-01T00:00:00Z") });
    assert.ok(a.calls[1]!.bytes.equals(b.calls[1]!.bytes));
  });

  it("a failed commit upload fails the batch as a retry", async () => {
    const { fetch, calls } = scripted((c) => new Response(null, { status: c.url.includes("_delta_commits") ? 500 : 200 }));
    const res = await send([richItemOf(1)], pq({ tableFormat: "delta" }), KEYS, fetch);
    assert.equal(calls.length, 2);
    assert.equal(objectStorageSinkAdapter.classify(errorOf(res.outcomes[0])), "retry");
  });
});

describe("object_storage_sink file and table format config", () => {
  it("defaults to ndjson_gz and manifest_only, so stored configs keep their behavior", () => {
    for (const c of [{ provider: "s3", bucket: "acme-lake", region: "us-east-1" }, { provider: "r2", accountId: "0123456789abcdef0123456789abcdef", bucket: "acme-lake" }, { provider: "gcs", bucket: "acme-lake" }]) {
      const parsed = objectStorageSinkConfig.parse(c);
      assert.equal(parsed.fileFormat, "ndjson_gz");
      assert.equal(parsed.tableFormat, "manifest_only");
    }
  });

  it("refuses iceberg_v2 or delta without parquet, with a clear message", () => {
    for (const provider of [{ provider: "s3", bucket: "acme-lake", region: "us-east-1" }, { provider: "r2", accountId: "0123456789abcdef0123456789abcdef", bucket: "acme-lake" }, { provider: "gcs", bucket: "acme-lake" }]) {
      for (const tableFormat of ["iceberg_v2", "delta"]) {
        for (const fileFormat of [undefined, "ndjson_gz"]) {
          const r = objectStorageSinkConfig.safeParse({ ...provider, tableFormat, ...(fileFormat ? { fileFormat } : {}) });
          assert.equal(r.success, false, `${provider.provider} ${tableFormat} ${fileFormat}`);
          assert.match(r.error!.issues[0]!.message, /iceberg_v2 and delta table formats require fileFormat 'parquet'/);
        }
        assert.equal(objectStorageSinkConfig.safeParse({ ...provider, fileFormat: "parquet", tableFormat }).success, true);
      }
    }
    assert.equal(objectStorageSinkConfig.safeParse({ provider: "s3", bucket: "acme-lake", region: "us-east-1", fileFormat: "orc" }).success, false);
    assert.equal(objectStorageSinkConfig.safeParse({ provider: "s3", bucket: "acme-lake", region: "us-east-1", fileFormat: "parquet", tableFormat: "hudi" }).success, false);
  });

  it("test mode reports the Parquet key, rows, bytes, batch token and commit artifact with no request", async () => {
    for (const tableFormat of ["manifest_only", "iceberg_v2", "delta"] as const) {
      const fetch = (async () => { throw new Error("network call in test mode"); }) as typeof globalThis.fetch;
      const res = await send([richItemOf(1), richItemOf(2)], pq({ tableFormat }), KEYS, fetch, true);
      assert.equal(res.dryRun, true);
      assert.deepEqual(res.outcomes, [{ ok: true }, { ok: true }]);
      const request = res.http[0]!.request as Record<string, unknown> & { artifacts: { role: string; key: string; bytes: number }[] };
      assert.equal(request.file_format, "parquet");
      assert.equal(request.table_format, tableFormat);
      assert.equal(request.rows, 2);
      assert.match(String(request.batch_token), /^[a-f0-9]{64}$/);
      assert.equal(request.key, `archway/events/workspace_id=${WORKSPACE}/dt=2026-12-06/hr=10/${String(request.batch_token)}.parquet`);
      assert.ok(Number(request.bytes) > 0);
      const role = { manifest_only: "manifest", iceberg_v2: "iceberg_commit", delta: "delta_commit" }[tableFormat];
      assert.deepEqual(request.artifacts.map((a) => a.role), [role]);
      assert.ok(!JSON.stringify(res).includes(KEYS.secret_access_key));
    }
  });

  it("test mode for NDJSON reports its formats too", async () => {
    const fetch = (async () => { throw new Error("network call in test mode"); }) as typeof globalThis.fetch;
    const res = await send([itemOf(1)], S3, KEYS, fetch, true);
    const request = res.http[0]!.request as Record<string, unknown>;
    assert.equal(request.file_format, "ndjson_gz");
    assert.equal(request.table_format, "manifest_only");
    assert.match(String(request.key), /\.ndjson\.gz$/);
  });
});
