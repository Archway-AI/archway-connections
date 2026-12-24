import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, verify } from "node:crypto";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadCases, runContractCase } from "@archwayai/connections-sdk/testing";
import type { DeliveryError, ItemOutcome, MappedItem } from "@archwayai/connections-sdk";
import { parseEvent } from "@archwayai/connections-spec";
import {
  personKeyHash, snowflakeErasureSql, snowflakeEventsTableDdl, snowflakeMergeSql, snowflakeSinkAdapter, snowflakeSinkConfig, snowflakeStatementsUrl, verifyErasureReceipt, WAREHOUSE_COLUMNS,
} from "./index.ts";

const FIXTURES = fileURLToPath(new URL("../../fixtures/snowflake_sink", import.meta.url));
const WORKSPACE = "0198a000-0000-7000-8000-000000000001";
const NOW = new Date("2026-12-06T12:00:00Z");
const config = snowflakeSinkConfig.parse({ account: "acme-prod", database: "ANALYTICS", schema: "ARCHWAY" });
const PAT = { programmatic_access_token: "pat_unit_0123456789abcdef" };

function itemOf(raw: Record<string, unknown>): MappedItem {
  const r = parseEvent({ event_id: "evt_sf_unit_0001", event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z", identity: { instance_id: "cid_1" }, ...raw }, { consent: { scope: "analytics" }, now: NOW });
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  const m = snowflakeSinkAdapter.map({ ...r.event, tenant_id: WORKSPACE }, { config, testMode: false, now: NOW });
  assert.equal(m.kind, "item");
  if (m.kind !== "item") throw new Error("unreachable");
  return { eventId: r.event.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
}

function errorOf(o: ItemOutcome | undefined): DeliveryError {
  assert.ok(o && !o.ok, "the item failed");
  return o.error;
}

type Call = { url: string; headers: Record<string, string>; body: string };
function scripted(answer: () => Response) {
  const calls: Call[] = [];
  const fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    calls.push({ url: String(input), headers, body: typeof init?.body === "string" ? init.body : "" });
    return answer();
  }) as typeof globalThis.fetch;
  return { fetch, calls };
}
const ok = () => new Response(JSON.stringify({ code: "090001", statementHandle: "h1" }), { status: 200 });

describe("snowflake_sink contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) it(`${file}: ${c.name}`, () => runContractCase(snowflakeSinkAdapter, c));
});

describe("snowflake_sink SQL injection resistance", () => {
  const HOSTILE = ["'); DROP TABLE ANALYTICS.ARCHWAY.EVENTS; --", "$$ ; DELETE FROM EVENTS $$", "? ?", "\\'; SELECT 1; --", "value:evil_path::STRING"];

  it("sends the same statement text whatever the events hold; hostile values travel only inside the bound JSON", async () => {
    const { fetch, calls } = scripted(ok);
    await snowflakeSinkAdapter.send([itemOf({})], { config, credentials: PAT, testMode: false, fetch, now: NOW });
    const hostile = itemOf({ event_id: "evt_sf_unit_0002", event_name: HOSTILE[0], context: { page_path: HOSTILE[1], page_url: `https://x.example/?q=${encodeURIComponent(HOSTILE[2]!)}` }, properties: { note: HOSTILE[3], [HOSTILE[4]!]: HOSTILE[0] } });
    await snowflakeSinkAdapter.send([hostile], { config, credentials: PAT, testMode: false, fetch, now: NOW });
    const [plain, attacked] = calls.map((c) => JSON.parse(c.body) as { statement: string; bindings: Record<string, { type: string; value: string }> });
    assert.equal(attacked!.statement, plain!.statement, "the statement text does not depend on event values");
    assert.equal(attacked!.statement, snowflakeMergeSql("ANALYTICS", "ARCHWAY", "EVENTS"));
    assert.equal((attacked!.statement.match(/\?/g) ?? []).length, 1, "one placeholder, one binding");
    for (const v of HOSTILE) assert.ok(!attacked!.statement.includes(v));
    assert.deepEqual(Object.keys(attacked!.bindings), ["1"]);
    assert.equal(attacked!.bindings["1"]!.type, "TEXT");
    const rows = JSON.parse(attacked!.bindings["1"]!.value) as { event_name: string; page_path: string; properties_json: string }[];
    assert.equal(rows[0]!.page_path, HOSTILE[1]);
    const props = JSON.parse(rows[0]!.properties_json);
    assert.equal(props.note, HOSTILE[3]);
    assert.equal(props[HOSTILE[4]!], HOSTILE[0]);
  });

  it("keeps one row per (workspace_id, event_id) and replaces a stored row only with a higher row_version", () => {
    const sql = snowflakeMergeSql("ANALYTICS", "ARCHWAY", "EVENTS");
    assert.match(sql, /QUALIFY ROW_NUMBER\(\) OVER \(PARTITION BY workspace_id, event_id ORDER BY row_version DESC\) = 1/);
    assert.match(sql, /ON t\.workspace_id = s\.workspace_id AND t\.event_id = s\.event_id/);
    assert.match(sql, /WHEN MATCHED AND s\.row_version > t\.row_version THEN UPDATE SET/);
    for (const c of WAREHOUSE_COLUMNS) assert.ok(sql.includes(` AS ${c.name}`), c.name);
  });

  it("refuses identifiers that would change the statement", () => {
    assert.throws(() => snowflakeMergeSql("ANALYTICS", "ARCHWAY", "EVENTS; DROP TABLE X"));
    assert.equal(snowflakeSinkConfig.safeParse({ account: "acme", database: "A", schema: "B", table: "T--" }).success, false);
    assert.equal(snowflakeSinkConfig.safeParse({ account: "acme", database: "A\"", schema: "B" }).success, false);
  });
});

describe("snowflake_sink account and host", () => {
  it("builds https://{account}.snowflakecomputing.com only, from a checked stem", () => {
    assert.equal(snowflakeStatementsUrl("acme-prod"), "https://acme-prod.snowflakecomputing.com/api/v2/statements");
    assert.equal(snowflakeStatementsUrl("xy12345.us-east-2.aws"), "https://xy12345.us-east-2.aws.snowflakecomputing.com/api/v2/statements");
    for (const account of ["evil.example/x", "acme@evil.example", "acme.snowflakecomputing.com", "acme:443", "ACME", "a", "-acme", "acme..x", "acme.evil.example#", "acme/..", "acme?x=1", "", "acme prod"]) {
      assert.equal(snowflakeSinkConfig.safeParse({ account, database: "A", schema: "B" }).success, false, account);
      assert.throws(() => snowflakeStatementsUrl(account), account);
    }
  });

  it("a stored config with a bad account fails as a settings problem and sends nothing", async () => {
    const { fetch, calls } = scripted(ok);
    const res = await snowflakeSinkAdapter.send([itemOf({})], { config: { ...config, account: "evil.example/x" }, credentials: PAT, testMode: false, fetch, now: NOW });
    assert.equal(calls.length, 0);
    assert.equal(snowflakeSinkAdapter.classify(errorOf(res.outcomes[0])), "reauth");
    assert.equal(snowflakeSinkAdapter.configProblem!({ ...config, account: "evil.example/x" }), "invalid Snowflake account");
  });
});

describe("snowflake_sink auth", () => {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });

  it("signs a key-pair JWT: iss ACCOUNT.USER.SHA256:<fingerprint>, sub ACCOUNT.USER, under an hour", async () => {
    const pem = privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "pass-phrase-1" }).toString();
    const { fetch, calls } = scripted(ok);
    const res = await snowflakeSinkAdapter.send([itemOf({})], {
      config: { ...config, account: "xy12345.us-east-2.aws" }, credentials: { user: "loader", private_key: pem, private_key_passphrase: "pass-phrase-1" }, testMode: false, fetch, now: NOW,
    });
    assert.deepEqual(res.outcomes, [{ ok: true }]);
    assert.equal(calls[0]!.headers["x-snowflake-authorization-token-type"], "KEYPAIR_JWT");
    const jwt = calls[0]!.headers.authorization!.replace(/^Bearer /, "");
    const [h, p, s] = jwt.split(".");
    assert.ok(verify("RSA-SHA256", Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s!, "base64url")));
    const claims = JSON.parse(Buffer.from(p!, "base64url").toString());
    const fingerprint = createHash("sha256").update(publicKey.export({ type: "spki", format: "der" })).digest("base64");
    assert.equal(claims.sub, "XY12345.LOADER");
    assert.equal(claims.iss, `XY12345.LOADER.SHA256:${fingerprint}`);
    assert.ok(claims.exp - claims.iat <= 3600);
    assert.ok(!JSON.stringify(res).includes(jwt));
  });

  it("uses OAuth and programmatic access tokens with their token types", async () => {
    for (const [credentials, type] of [[{ oauth_token: "oauth_unit_0123456789" }, "OAUTH"], [PAT, "PROGRAMMATIC_ACCESS_TOKEN"]] as const) {
      const { fetch, calls } = scripted(ok);
      await snowflakeSinkAdapter.send([itemOf({})], { config, credentials, testMode: false, fetch, now: NOW });
      assert.equal(calls[0]!.headers["x-snowflake-authorization-token-type"], type);
      assert.equal(calls[0]!.headers.authorization, `Bearer ${Object.values(credentials)[0]}`);
    }
  });

  it("missing credentials or a bad key park the destination and send nothing", async () => {
    const refused: Record<string, string>[] = [
      {}, { user: "loader", private_key: "not a pem" },
      { user: "loader", private_key: privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "right" }).toString(), private_key_passphrase: "wrong" },
    ];
    for (const credentials of refused) {
      const { fetch, calls } = scripted(ok);
      const res = await snowflakeSinkAdapter.send([itemOf({})], { config, credentials, testMode: false, fetch, now: NOW });
      assert.equal(calls.length, 0);
      assert.equal(snowflakeSinkAdapter.classify(errorOf(res.outcomes[0])), "reauth");
    }
  });

  it("keeps an echoed token out of the record: only the error code is logged", async () => {
    const { fetch } = scripted(() => new Response(JSON.stringify({ code: "390303", message: `Invalid token ${PAT.programmatic_access_token}` }), { status: 401 }));
    const res = await snowflakeSinkAdapter.send([itemOf({})], { config, credentials: PAT, testMode: false, fetch, now: NOW });
    assert.ok(!JSON.stringify(res).includes(PAT.programmatic_access_token));
    assert.equal(res.http[0]!.responseExcerpt, "390303");
  });
});

describe("snowflake_sink classification and test mode", () => {
  it("401/403 reauth, 429/5xx/202 retry, 400/422 drop", () => {
    const c = snowflakeSinkAdapter.classify;
    assert.equal(c({ message: "", status: 401 }), "reauth");
    assert.equal(c({ message: "", status: 403 }), "reauth");
    assert.equal(c({ message: "", status: 429 }), "retry");
    assert.equal(c({ message: "", status: 503 }), "retry");
    assert.equal(c({ message: "", code: "statement_pending" }), "retry");
    assert.equal(c({ message: "", status: 400 }), "drop");
    assert.equal(c({ message: "", status: 422 }), "drop");
  });

  it("test mode makes no network call", async () => {
    const fetch = (async () => { throw new Error("network call in test mode"); }) as typeof globalThis.fetch;
    const res = await snowflakeSinkAdapter.send([itemOf({})], { config, credentials: {}, testMode: true, fetch, now: NOW });
    assert.equal(res.dryRun, true);
    assert.deepEqual(res.outcomes, [{ ok: true }]);
  });
});

describe("snowflake_sink DDL and erasure", () => {
  it("creates the events table with every column, clustered by workspace and day", () => {
    const ddl = snowflakeEventsTableDdl("ANALYTICS", "ARCHWAY", "EVENTS");
    assert.match(ddl, /^CREATE TABLE IF NOT EXISTS ANALYTICS\.ARCHWAY\.EVENTS \(/);
    assert.match(ddl, /CLUSTER BY \(workspace_id, TO_DATE\(occurred_at\)\)$/);
    assert.match(ddl, /occurred_at TIMESTAMP_TZ NOT NULL/);
    assert.match(ddl, /properties_json VARIANT NOT NULL/);
    assert.match(ddl, /person_key_hashes ARRAY,/);
    for (const c of WAREHOUSE_COLUMNS) assert.match(ddl, new RegExp(`\\n  ${c.name} `));
    assert.throws(() => snowflakeEventsTableDdl("ANALYTICS", "ARCHWAY", "EVENTS (x INT); DROP TABLE Y"));
  });

  it("builds a DELETE with bindings only, and a receipt that verifies", () => {
    const e = snowflakeErasureSql("ANALYTICS", "ARCHWAY", "EVENTS", WORKSPACE, ["uid:cust_42"], NOW);
    assert.equal(e.sql, "DELETE FROM ANALYTICS.ARCHWAY.EVENTS WHERE workspace_id = ? AND ARRAYS_OVERLAP(person_key_hashes, PARSE_JSON(?)::ARRAY)");
    assert.deepEqual(e.params, { 1: { type: "TEXT", value: WORKSPACE }, 2: { type: "TEXT", value: JSON.stringify([personKeyHash(WORKSPACE, "uid:cust_42")]) } });
    assert.equal(e.receipt.sink, "snowflake_sink");
    assert.ok(verifyErasureReceipt(e.receipt));
  });
});
