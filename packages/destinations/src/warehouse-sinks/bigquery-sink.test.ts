import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadCases, runContractCase } from "@archwayai/connections-sdk/testing";
import type { DeliveryError, ItemOutcome, MappedItem } from "@archwayai/connections-sdk";
import { parseEvent } from "@archwayai/connections-spec";
import { bigQueryErasureSql, bigQueryEventsTableDdl, bigQuerySinkAdapter, bigQuerySinkConfig, personKeyHash, verifyErasureReceipt, WAREHOUSE_COLUMNS } from "./index.ts";

const FIXTURES = fileURLToPath(new URL("../../fixtures/bigquery_sink", import.meta.url));
const WORKSPACE = "0198a000-0000-7000-8000-000000000001";
const NOW = new Date("2026-12-06T12:00:00Z");
const config = bigQuerySinkConfig.parse({ projectId: "acme-analytics", datasetId: "archway" });
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const PEM = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const SA = { client_email: "sink@acme-analytics.iam.gserviceaccount.com", private_key: PEM, private_key_id: "kid_0123456789" };

function items(n: number): MappedItem[] {
  return Array.from({ length: n }, (_, i) => {
    const r = parseEvent({ event_id: `evt_bq_unit_${String(i).padStart(4, "0")}`, event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z", identity: { instance_id: `cid_${i}` } }, { consent: { scope: "analytics" }, now: NOW });
    assert.ok(r.ok);
    const m = bigQuerySinkAdapter.map({ ...r.event, tenant_id: WORKSPACE }, { config, testMode: false, now: NOW });
    assert.equal(m.kind, "item");
    if (m.kind !== "item") throw new Error("unreachable");
    return { eventId: r.event.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
  });
}

function errorOf(o: ItemOutcome | undefined): DeliveryError {
  assert.ok(o && !o.ok, "the item failed");
  return o.error;
}

type Call = { url: string; headers: Record<string, string>; body: string };
function scripted(answer: (call: Call, n: number) => Response) {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const call = { url: String(input), headers, body: typeof init?.body === "string" ? init.body : "" };
    calls.push(call);
    return answer(call, calls.length);
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const tokenThenInsert = (token = "ya29.minted_token_abcdef0123") => (call: Call) =>
  call.url.startsWith("https://oauth2.googleapis.com/token") ? json(200, { access_token: token, expires_in: 3599, token_type: "Bearer" }) : json(200, {});

describe("bigquery_sink contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) it(`${file}: ${c.name}`, () => runContractCase(bigQuerySinkAdapter, c));
});

describe("bigquery_sink service-account auth", () => {
  it("signs an RS256 JWT for the token endpoint, uses the minted token, and keeps both out of the record", async () => {
    const { fetch, calls } = scripted(tokenThenInsert());
    const res = await bigQuerySinkAdapter.send(items(2), { config, credentials: SA, testMode: false, fetch, now: NOW });
    assert.deepEqual(res.outcomes, [{ ok: true }, { ok: true }]);
    assert.equal(calls.length, 2);
    const form = new URLSearchParams(calls[0]!.body);
    assert.equal(form.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
    const [h, p, s] = form.get("assertion")!.split(".");
    assert.ok(verify("RSA-SHA256", Buffer.from(`${h}.${p}`), publicKey,Buffer.from(s!, "base64url")), "the JWT verifies with the service account's public key");
    assert.deepEqual(JSON.parse(Buffer.from(h!, "base64url").toString()), { alg: "RS256", typ: "JWT", kid: "kid_0123456789" });
    const claims = JSON.parse(Buffer.from(p!, "base64url").toString());
    assert.equal(claims.iss, SA.client_email);
    assert.equal(claims.aud, "https://oauth2.googleapis.com/token");
    assert.equal(claims.scope, "https://www.googleapis.com/auth/bigquery.insertdata");
    assert.equal(claims.exp - claims.iat, 3600);
    assert.equal(calls[1]!.headers.authorization, "Bearer ya29.minted_token_abcdef0123");
    const logged = JSON.stringify(res);
    for (const secret of ["ya29.minted_token_abcdef0123", form.get("assertion")!, PEM.split("\n")[1]!]) assert.ok(!logged.includes(secret));
  });

  it("caches the token per credential: a second batch makes one request, another key mints its own, an expiring token is refreshed", async () => {
    const { fetch, calls } = scripted((call) => (call.url.includes("oauth2") ? json(200, { access_token: `tok_${calls.length}_abcdefgh`, expires_in: 3599 }) : json(200, {})));
    await bigQuerySinkAdapter.send(items(1), { config, credentials: SA, testMode: false, fetch, now: NOW });
    await bigQuerySinkAdapter.send(items(1), { config, credentials: SA, testMode: false, fetch, now: new Date(NOW.getTime() + 60_000) });
    assert.equal(calls.filter((c) => c.url.includes("oauth2")).length, 1);
    await bigQuerySinkAdapter.send(items(1), { config, credentials: { ...SA, client_email: "other@acme-analytics.iam.gserviceaccount.com" }, testMode: false, fetch, now: NOW });
    assert.equal(calls.filter((c) => c.url.includes("oauth2")).length, 2);
    // Expired: refreshed a minute before Google's expiry.
    await bigQuerySinkAdapter.send(items(1), { config, credentials: SA, testMode: false, fetch, now: new Date(NOW.getTime() + 3_545_000) });
    assert.equal(calls.filter((c) => c.url.includes("oauth2")).length, 3);
  });

  it("drops a cached token after a 401 so the next send mints a new one", async () => {
    let refuse = true;
    const { fetch, calls } = scripted((call) => {
      if (call.url.includes("oauth2")) return json(200, { access_token: "ya29.cached_then_refused_0001", expires_in: 3599 });
      if (refuse) { refuse = false; return json(401, { error: { code: 401, errors: [{ reason: "authError" }] } }); }
      return json(200, {});
    });
    const first = await bigQuerySinkAdapter.send(items(1), { config, credentials: SA, testMode: false, fetch, now: NOW });
    assert.equal(first.outcomes[0]!.ok, false);
    assert.equal(bigQuerySinkAdapter.classify(errorOf(first.outcomes[0])), "reauth");
    await bigQuerySinkAdapter.send(items(1), { config, credentials: SA, testMode: false, fetch, now: NOW });
    assert.equal(calls.filter((c) => c.url.includes("oauth2")).length, 2);
  });

  it("a bad key, missing credentials or a revoked grant park the destination (reauth) and send nothing to BigQuery", async () => {
    const refused: Record<string, string>[] = [{ client_email: SA.client_email, private_key: "-----BEGIN PRIVATE KEY-----\nnot a key\n-----END PRIVATE KEY-----" }, {}];
    for (const credentials of refused) {
      const { fetch, calls } = scripted(() => json(200, {}));
      const res = await bigQuerySinkAdapter.send(items(1), { config, credentials, testMode: false, fetch, now: NOW });
      assert.equal(calls.length, 0);
      assert.equal(bigQuerySinkAdapter.classify(errorOf(res.outcomes[0])), "reauth");
    }
    const { fetch, calls } = scripted(() => json(400, { error: "invalid_grant", error_description: "Invalid JWT Signature." }));
    const res = await bigQuerySinkAdapter.send(items(1), { config, credentials: { ...SA, client_email: "revoked@acme-analytics.iam.gserviceaccount.com" }, testMode: false, fetch, now: NOW });
    assert.equal(calls.length, 1);
    assert.equal(bigQuerySinkAdapter.classify(errorOf(res.outcomes[0])), "reauth");
  });
});

describe("bigquery_sink per-row outcomes", () => {
  it("only rows named in insertErrors fail: invalid drops, stopped retries, accepted rows stay ok", async () => {
    const { fetch } = scripted(() => json(200, { insertErrors: [
      { index: 1, errors: [{ reason: "invalid", location: "page_path", message: "too long" }] },
      { index: 3, errors: [{ reason: "stopped", message: "" }] },
      { index: 99, errors: [{ reason: "invalid" }] },
    ] }));
    const res = await bigQuerySinkAdapter.send(items(4), { config, credentials: { access_token: "ya29.row_test_0123456789" }, testMode: false, fetch, now: NOW });
    assert.deepEqual(res.outcomes.map((o) => (o.ok ? "ok" : bigQuerySinkAdapter.classify(o.error))), ["ok", "drop", "ok", "retry"]);
    assert.equal(res.http[0]!.responseExcerpt, "insertErrors: 3");
  });

  it("sends insertId per row, skipInvalidRows and no unknown values", async () => {
    const { fetch, calls } = scripted(() => json(200, {}));
    const sent = items(2);
    await bigQuerySinkAdapter.send(sent, { config, credentials: { access_token: "ya29.row_test_0123456789" }, testMode: false, fetch, now: NOW });
    const body = JSON.parse(calls[0]!.body);
    assert.equal(body.skipInvalidRows, true);
    assert.equal(body.ignoreUnknownValues, false);
    assert.deepEqual(body.rows.map((r: { insertId: string }) => r.insertId), sent.map((i) => (i.item as { insert_id: string }).insert_id));
  });
});

describe("bigquery_sink classification", () => {
  it("401/403 reauth, 429/5xx/network retry, 400 drop, rate-limit 403 retry", () => {
    const c = bigQuerySinkAdapter.classify;
    assert.equal(c({ message: "", status: 401 }), "reauth");
    assert.equal(c({ message: "", status: 403, code: "accessDenied" }), "reauth");
    assert.equal(c({ message: "", status: 403, code: "rateLimitExceeded" }), "retry");
    assert.equal(c({ message: "", status: 429 }), "retry");
    assert.equal(c({ message: "", status: 500 }), "retry");
    assert.equal(c({ message: "", status: 503, code: "backendError" }), "retry");
    assert.equal(c({ message: "", status: 400, code: "invalid" }), "drop");
    assert.equal(c({ message: "", network: true }), "retry");
  });

  it("test mode makes no network call at all", async () => {
    const fetch = (async () => { throw new Error("network call in test mode"); }) as typeof globalThis.fetch;
    const res = await bigQuerySinkAdapter.send(items(3), { config, credentials: SA, testMode: true, fetch, now: NOW });
    assert.equal(res.dryRun, true);
    assert.deepEqual(res.outcomes, [{ ok: true }, { ok: true }, { ok: true }]);
    assert.equal(res.http[0]!.request.rows, 3);
  });
});

describe("bigquery_sink DDL and erasure", () => {
  it("creates a table partitioned by day of occurred_at and clustered by workspace and event name, with every column", () => {
    const ddl = bigQueryEventsTableDdl("acme-analytics", "archway", "events");
    assert.match(ddl, /^CREATE TABLE IF NOT EXISTS `acme-analytics\.archway\.events` \(/);
    assert.match(ddl, /\nPARTITION BY DATE\(occurred_at\)\nCLUSTER BY workspace_id, event_name\n/);
    for (const c of WAREHOUSE_COLUMNS) assert.match(ddl, new RegExp(`\\n  ${c.name} `));
    assert.match(ddl, /person_key_hashes ARRAY<STRING>,/);
    assert.match(ddl, /occurred_at TIMESTAMP NOT NULL/);
    assert.throws(() => bigQueryEventsTableDdl("acme-analytics", "archway", "events`; DROP TABLE x; --"));
    assert.throws(() => bigQueryEventsTableDdl("Bad_Project", "archway", "events"));
  });

  it("builds a parameterized DELETE with the person's key hashes and a receipt that verifies", () => {
    const keys = ["uid:cust_42", "em:ab12"];
    const e = bigQueryErasureSql("acme-analytics", "archway", "events", WORKSPACE, keys, NOW);
    assert.equal(e.sql, "DELETE FROM `acme-analytics.archway.events` WHERE workspace_id = @workspace_id AND EXISTS (SELECT 1 FROM UNNEST(person_key_hashes) AS k WHERE k IN UNNEST(@person_key_hashes))");
    assert.ok(!e.sql.includes(WORKSPACE) && !e.sql.includes("cust_42"));
    const hashes = e.params.find((p) => p.name === "person_key_hashes")!.parameterValue as { arrayValues: { value: string }[] };
    assert.deepEqual(hashes.arrayValues.map((v) => v.value), keys.map((k) => personKeyHash(WORKSPACE, k)).sort());
    assert.equal(e.receipt.sink, "bigquery_sink");
    assert.equal(e.receipt.target, "acme-analytics.archway.events");
    assert.ok(verifyErasureReceipt(e.receipt));
    assert.ok(!JSON.stringify(e.receipt).includes("cust_42"));
    assert.throws(() => bigQueryErasureSql("acme-analytics", "archway", "events", WORKSPACE, []));
  });
});
