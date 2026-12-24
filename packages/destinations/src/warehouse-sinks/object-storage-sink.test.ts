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
import { icebergEventsTableDdl, objectStorageEndpointProblem, objectStorageSinkAdapter, objectStorageSinkConfig, resolveObjectStorageEndpointFetch, signV4, WAREHOUSE_COLUMNS } from "./index.ts";
import type { ObjectStorageSinkConfig, WarehouseEventRow } from "./index.ts";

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
