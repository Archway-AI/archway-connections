import assert from "node:assert/strict";
import { after, describe, it } from "node:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import type { MappedItem } from "@archwayai/connections-sdk";
import { parseEvent } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { applySchema, batchToken, chQuery, chRows, clickhouseAdapter, clickhouseConfig, clickhouseUrlProblem, SCHEMA_DIR, statementsOf } from "./index.ts";
import type { ClickHouseConfig, EventsRow } from "./index.ts";
import { createTestClickHouse, SKIP_MESSAGE } from "./testing.ts";

// A destination's url may only name a server the operator allowed (review 6 Dec 2026, Lows). The fixtures and unit tests below talk to 127.0.0.1:8123 through a fake fetch.
process.env.CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS = "http://127.0.0.1:8123";

const FIXTURES = fileURLToPath(new URL("../../fixtures/clickhouse", import.meta.url));
const WORKSPACE = "0198a000-0000-7000-8000-000000000001";
const now = new Date("2026-12-06T12:00:00Z");
const EMAIL = "sarah.mason@example.com";
const PHONE = "+15005550006";

function event(raw: Record<string, unknown>, scope: "marketing" | "analytics" = "marketing"): ArchwayEvent {
  const r = parseEvent({ event_id: "evt_unit_0001", occurred_at: "2026-12-06T10:00:00Z", ...raw }, { consent: { scope }, now });
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  return { ...r.event, tenant_id: WORKSPACE };
}

function item(raw: Record<string, unknown>, config: Partial<ClickHouseConfig> = {}, at = now): MappedItem {
  const e = event(raw);
  const m = clickhouseAdapter.map(e, { config: clickhouseConfig.parse(config), testMode: false, now: at });
  assert.equal(m.kind, "item");
  if (m.kind !== "item") throw new Error("unreachable");
  return { eventId: e.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
}

const withPii = (over: Record<string, unknown> = {}) => ({
  event_name: "purchase", source: "server", identity: { user_id: "cust_42", instance_id: "cid_1" },
  traits: { email: EMAIL, phone: PHONE, first_name: "Sarah", last_name: "Mason", city: "Springfield", postal_code: "12345" },
  context: { ip: "203.0.113.9", page_url: `https://shop.example.com/thanks?email=${encodeURIComponent(EMAIL)}&utm_source=news`, click_ids: { ga: "GA1.1.1.2" } },
  properties: { order_id: "1234", currency: "USD", value_minor: 2998, email: EMAIL, shipping_address: { city: "Springfield" }, note: EMAIL, items: [{ item_id: "1", name: "Book", price_minor: 2998, quantity: 1, customer_email: EMAIL }] },
  ...over,
});

const RAW_PII = [EMAIL, encodeURIComponent(EMAIL), PHONE, "15005550006", "Sarah", "Mason", "Springfield", "12345", "203.0.113.9"];
const assertNoRawPii = (text: string) => { for (const v of RAW_PII) assert.ok(!text.includes(v), `raw value ${v.slice(0, 4)}... reached the row: ${text}`); };

describe("clickhouse contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) it(`${file}: ${c.name}`, () => runContractCase(clickhouseAdapter, c));
});

describe("clickhouse destination url is allow-listed", () => {
  const credentials = { user: "connections", password: "pw_unit_0123456789" };
  const withEnv = async (env: Record<string, string | undefined>, fn: () => Promise<void> | void) => {
    const before = { ...process.env };
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    try { await fn(); } finally { for (const k of Object.keys(env)) { if (before[k] === undefined) delete process.env[k]; else process.env[k] = before[k]; } }
  };
  it("allows the origin of CLICKHOUSE_URL, any path, and the origins in CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS", () => {
    const env = { CLICKHOUSE_URL: "http://127.0.0.1:8123/", CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS: "https://ch.internal:8443, http://10.0.0.5:8123" };
    for (const ok of ["http://127.0.0.1:8123", "http://127.0.0.1:8123/some/path", "https://ch.internal:8443/", "http://10.0.0.5:8123"]) assert.equal(clickhouseUrlProblem(ok, env), undefined, ok);
  });
  it("refuses any other host, port or scheme, and a host that only starts like an allowed one", () => {
    const env = { CLICKHOUSE_URL: "http://127.0.0.1:8123", CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS: undefined };
    for (const bad of ["http://169.254.169.254/latest/meta-data", "http://127.0.0.1:9000", "https://127.0.0.1:8123", "http://127.0.0.1:8123@evil.example/", "http://127.0.0.1:8123.evil.example/", "http://localhost:8123"]) {
      assert.match(clickhouseUrlProblem(bad, env) ?? "", /not allowed|not a valid/, bad);
    }
  });
  it("with nothing configured every url is refused", () => assert.match(clickhouseUrlProblem("http://127.0.0.1:8123", {}) ?? "", /not allowed/));
  it("send refuses a url that is not allowed: no request leaves, so no credentials leave", async () => {
    await withEnv({ CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS: "http://127.0.0.1:8123", CLICKHOUSE_URL: undefined }, async () => {
      const rec = recordingFetch([{ status: 200 }]);
      const config = clickhouseConfig.parse({ url: "http://attacker.example:8123" });
      const result = await clickhouseAdapter.send([item(withPii())], { config, credentials, testMode: false, fetch: rec.fetch, now });
      assert.equal(rec.requests.length, 0);
      const o = result.outcomes[0]!;
      assert.ok(!o.ok);
      assert.equal(o.error.code, "url_not_allowed");
      assert.equal(clickhouseAdapter.classify(o.error), "reauth", "parked until an operator fixes the url, never retried or dropped");
    });
  });
  it("send with no url in the config still uses CLICKHOUSE_URL", async () => {
    await withEnv({ CLICKHOUSE_URL: "http://127.0.0.1:8123", CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS: undefined }, async () => {
      const rec = recordingFetch([{ status: 200 }]);
      await clickhouseAdapter.send([item(withPii())], { config: clickhouseConfig.parse({}), credentials, testMode: false, fetch: rec.fetch, now });
      assert.equal(new URL(rec.requests[0]!.url).origin, "http://127.0.0.1:8123");
    });
  });
  it("the adapter reports the problem when a destination is saved", () => {
    assert.match(clickhouseAdapter.configProblem?.(clickhouseConfig.parse({ url: "http://attacker.example:8123" })) ?? "", /not allowed/);
    assert.equal(clickhouseAdapter.configProblem?.(clickhouseConfig.parse({})), undefined);
  });
});

describe("clickhouse map", () => {
  it("never carries raw email, phone, name, address or ip (traits dropped, properties and URL query cleaned)", () => {
    assertNoRawPii(JSON.stringify(item(withPii()).item));
  });
  it("keeps the hashed person keys that erasure matches on", () => {
    const row = item(withPii()).item as EventsRow;
    const keys = row.person_keys as string[];
    assert.ok(keys.some((k) => k.startsWith("em:")) && keys.some((k) => k.startsWith("ph:")) && keys.includes("uid:cust_42") && keys.includes("iid:cid_1"));
  });
  it("version ranks the verified server copy over the browser copy, and a later copy over an earlier one at equal trust", () => {
    const server = item(withPii({ source: "server" })).item as EventsRow;
    const browser = item(withPii({ source: "web" }), {}, new Date("2026-12-07T00:00:00Z")).item as EventsRow;
    assert.ok(server.version > browser.version);
    const later = item(withPii({ source: "web" }), {}, new Date("2026-12-08T00:00:00Z")).item as EventsRow;
    assert.ok(later.version > browser.version);
  });
  it("a page URL or referrer that does not parse keeps no query or fragment, and phone_number, email_address and full_name are cleaned like their short forms", () => {
    const row = item(withPii({ event_name: "page_view", context: { page_url: `/thanks?email=${EMAIL}&x=1#${EMAIL}`, referrer: `not a url?phone=${PHONE}` }, properties: { phone_number: PHONE, email_address: EMAIL, "full-name": "Sarah Mason", order_id: "1" } })).item as EventsRow;
    assert.equal(row.page_url, "/thanks");
    assert.equal(row.referrer, "not a url");
    assertNoRawPii(JSON.stringify(row));
    assert.equal(row.properties_json, '{"order_id":"1"}');
  });
  it("an event with no workspace is skipped", () => {
    const e = { ...event({ event_name: "page_view" }), tenant_id: undefined };
    assert.equal(clickhouseAdapter.map(e, { config: clickhouseConfig.parse({}), testMode: false, now }).kind, "skip");
  });
  it("database and table names are checked before they reach SQL", () => {
    assert.throws(() => clickhouseConfig.parse({ table: "events; DROP TABLE x" }));
    assert.throws(() => clickhouseConfig.parse({ database: "a.b" }));
  });
});

describe("clickhouse batchToken", () => {
  const a = { workspace_id: WORKSPACE, event_id: "evt_a", trust: 1 }, b = { workspace_id: WORKSPACE, event_id: "evt_b", trust: 1 };
  it("is the same for the same events in any order", () => assert.equal(batchToken([a, b]), batchToken([b, a])));
  it("differs for another set of events", () => assert.notEqual(batchToken([a, b]), batchToken([a])));
  it("differs when another workspace sends the same event id (two shops can both have purchase_1001)", () => assert.notEqual(batchToken([a]), batchToken([{ ...a, workspace_id: "0198a000-0000-7000-8000-000000000002" }])));
  it("differs when the same event arrives at a higher trust (the server copy must not be dropped as a repeat)", () => assert.notEqual(batchToken([a]), batchToken([{ ...a, trust: 2 }])));
});

describe("clickhouse send", () => {
  const credentials = { user: "connections", password: "pw_unit_0123456789" };
  const config = clickhouseConfig.parse({ url: "http://127.0.0.1:8123" });
  it("makes exactly one request with the insert statement, async settings and the dedup token", async () => {
    const rec = recordingFetch([{ status: 200, body: "" }]);
    const items = [item(withPii()), item({ event_name: "page_view", event_id: "evt_unit_0002" })];
    const result = await clickhouseAdapter.send(items, { config, credentials, testMode: false, fetch: rec.fetch, now });
    assert.equal(rec.requests.length, 1);
    const url = new URL(rec.requests[0]!.url);
    assert.equal(url.searchParams.get("query"), "INSERT INTO connections.events FORMAT JSONEachRow");
    for (const k of ["async_insert", "wait_for_async_insert", "async_insert_deduplicate"]) assert.equal(url.searchParams.get(k), "1");
    assert.equal(url.searchParams.get("insert_deduplication_token"), batchToken(items.map((i) => i.item as EventsRow)));
    assert.equal(rec.requests[0]!.bodyText.split("\n").length, 2);
    assert.ok(result.outcomes.every((o) => o.ok));
    assert.ok(!JSON.stringify(result.http).includes(credentials.password));
  });
  it("credentials travel in headers, never in the URL", async () => {
    const rec = recordingFetch([{ status: 200 }]);
    await clickhouseAdapter.send([item(withPii())], { config, credentials, testMode: false, fetch: rec.fetch, now });
    assert.equal(rec.requests[0]!.headers["x-clickhouse-key"], credentials.password);
    assert.ok(!rec.requests[0]!.url.includes(credentials.password));
  });
  it("a local server with no credentials gets no auth headers", async () => {
    const rec = recordingFetch([{ status: 200 }]);
    await clickhouseAdapter.send([item(withPii())], { config, credentials: {}, testMode: false, fetch: rec.fetch, now });
    assert.equal(rec.requests[0]!.headers["x-clickhouse-user"], undefined);
  });
  it("an error answer that quotes the row leaves the quote out of the error and the log", async () => {
    const rec = recordingFetch([{ status: 400, body: `Code: 117. DB::Exception: Cannot parse row {"user_id":"${EMAIL}"}. (INCORRECT_DATA) (version 26.3)` }]);
    const result = await clickhouseAdapter.send([item(withPii())], { config, credentials, testMode: false, fetch: rec.fetch, now });
    const o = result.outcomes[0]!;
    assert.ok(!o.ok);
    assert.equal(o.error.message, "HTTP 400 INCORRECT_DATA");
    assert.ok(!JSON.stringify(result).includes(EMAIL));
  });
  it("falls back to CLICKHOUSE_URL, and parks the destination (reauth) when there is no url at all", async () => {
    const saved = process.env.CLICKHOUSE_URL;
    try {
      delete process.env.CLICKHOUSE_URL;
      const none = await clickhouseAdapter.send([item(withPii())], { config: clickhouseConfig.parse({}), credentials, testMode: false, fetch: recordingFetch([]).fetch, now });
      const o = none.outcomes[0]!;
      assert.ok(!o.ok && o.error.code === "missing_url" && clickhouseAdapter.classify(o.error) === "reauth");
      process.env.CLICKHOUSE_URL = "http://10.0.0.5:8123";
      const rec = recordingFetch([{ status: 200 }]);
      await clickhouseAdapter.send([item(withPii())], { config: clickhouseConfig.parse({}), credentials, testMode: false, fetch: rec.fetch, now });
      assert.ok(rec.requests[0]!.url.startsWith("http://10.0.0.5:8123/"));
    } finally {
      if (saved === undefined) delete process.env.CLICKHOUSE_URL; else process.env.CLICKHOUSE_URL = saved;
    }
  });
  it("test mode is a dry run with no request", async () => {
    const rec = recordingFetch([]);
    const result = await clickhouseAdapter.send([item(withPii())], { config, credentials, testMode: true, fetch: rec.fetch, now });
    assert.equal(rec.requests.length, 0);
    assert.equal(result.dryRun, true);
  });
  it("a network failure retries", async () => {
    const failing = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    const result = await clickhouseAdapter.send([item(withPii())], { config, credentials, testMode: false, fetch: failing, now });
    const o = result.outcomes[0]!;
    assert.ok(!o.ok && clickhouseAdapter.classify(o.error) === "retry");
  });
});

describe("clickhouse classify", () => {
  const table: [string, Parameters<typeof clickhouseAdapter.classify>[0], string][] = [
    ["401", { message: "x", status: 401 }, "reauth"], ["403", { message: "x", status: 403 }, "reauth"], ["429", { message: "x", status: 429 }, "retry"],
    ["500", { message: "x", status: 500 }, "retry"], ["503", { message: "x", status: 503 }, "retry"], ["network", { message: "x", network: true }, "retry"],
    ["400", { message: "x", status: 400 }, "drop"], ["404", { message: "x", status: 404 }, "drop"], ["no url configured", { message: "x", code: "missing_url" }, "reauth"],
  ];
  for (const [label, error, want] of table) it(`${label} -> ${want}`, () => assert.equal(clickhouseAdapter.classify(error), want));
});

describe("clickhouse schema files", () => {
  it("split into statements without their comments", () => {
    assert.deepEqual(statementsOf("-- c; not a statement\nCREATE TABLE a (x Int8);\nCREATE TABLE b (y Int8);\n"), ["CREATE TABLE a (x Int8)", "CREATE TABLE b (y Int8)"]);
  });
  const RETENTION: [string, string][] = [["events", "TTL toDateTime(occurred_at) + INTERVAL 13 MONTH DELETE"], ["delivery_log", "TTL toDateTime(created_at) + INTERVAL 13 MONTH DELETE"]];
  for (const [table, ttl] of RETENTION) {
    it(`${table}.sql creates the table with a 13 month TTL`, () => {
      const [create, ...rest] = statementsOf(readFileSync(join(SCHEMA_DIR, `${table}.sql`), "utf8"));
      assert.equal(rest.length, 0);
      assert.match(create!, new RegExp(`^CREATE TABLE IF NOT EXISTS ${table}\\b`));
      assert.ok(create!.includes(`\n${ttl}\n`), create);
    });
  }
  it("the retention migration gives existing tables the same TTL", () => {
    const migration = statementsOf(readFileSync(fileURLToPath(new URL("../../../../clickhouse/migrations/0001_retention_ttl.sql", import.meta.url)), "utf8"));
    assert.deepEqual(migration, RETENTION.map(([table, ttl]) => `ALTER TABLE ${table} MODIFY ${ttl}`));
  });
});

const ch = await createTestClickHouse();
describe("clickhouse against a real server", { skip: ch ? false : SKIP_MESSAGE }, () => {
  after(() => ch?.drop());
  const target = ch!.target;
  const credentials = { user: target.user!, password: target.password! };
  const config = clickhouseConfig.parse({ url: target.url, database: ch!.database });
  const send = (items: MappedItem[]) => clickhouseAdapter.send(items, { config, credentials, testMode: false, fetch, now });
  const count = async (sql: string) => Number((await chRows(target, sql))[0]![0]);
  const withId = (id: string, over: Record<string, unknown> = {}) => withPii({ event_id: id, ...over });

  it("applying the schema twice is harmless", async () => {
    await applySchema(target);
    await applySchema(target);
    const tables = (await chRows(target, `SELECT name FROM system.tables WHERE database = '${ch!.database}' ORDER BY name`)).map((r) => r[0]);
    assert.deepEqual(tables, ["delivery_log", "events"]);
  });

  it("both tables carry the retention TTL, and the migration applies cleanly to them", async () => {
    const ttlOf = async () => (await chRows(target, `SELECT name, engine_full FROM system.tables WHERE database = '${ch!.database}' ORDER BY name`)).map(([name, engine]) => [name, /TTL toDateTime\((\w+)\) \+ toIntervalMonth\(13\)/.exec(engine!)?.[1]]);
    assert.deepEqual(await ttlOf(), [["delivery_log", "created_at"], ["events", "occurred_at"]]);
    const migration = readFileSync(fileURLToPath(new URL("../../../../clickhouse/migrations/0001_retention_ttl.sql", import.meta.url)), "utf8");
    for (const statement of statementsOf(migration)) await chQuery(target, statement);
    assert.deepEqual(await ttlOf(), [["delivery_log", "created_at"], ["events", "occurred_at"]]);
  });

  it("send inserts the rows, and nothing raw about the person is stored", async () => {
    const result = await send([item(withId("evt_ch_0001")), item(withId("evt_ch_0002"))]);
    assert.ok(result.outcomes.every((o) => o.ok), JSON.stringify(result.outcomes));
    assert.equal(await count("SELECT count() FROM events"), 2);
    const stored = await chQuery(target, "SELECT * FROM events WHERE event_id = 'evt_ch_0001' FORMAT JSONEachRow");
    assertNoRawPii(stored);
    const row = JSON.parse(stored) as Record<string, unknown>;
    assert.equal(row.workspace_id, WORKSPACE);
    assert.equal(row.order_id, "1234");
    assert.equal(row.ga, "GA1.1.1.2");
    assert.equal(row.currency, "USD");
    assert.equal(row.item_count, 1);
    assert.equal((row.person_keys as string[]).length, 4);
    // Every column of the table, in one text, holds nothing raw either.
    assertNoRawPii(await chQuery(target, "SELECT * FROM events FORMAT TSVRaw"));
  });

  it("a retried identical batch is dropped by the deduplication token, and FINAL shows one row per event", async () => {
    const items = [item(withId("evt_ch_0010")), item(withId("evt_ch_0011"))];
    const before = await count("SELECT count() FROM events");
    assert.ok((await send(items)).outcomes.every((o) => o.ok));
    assert.ok((await send(items)).outcomes.every((o) => o.ok));
    assert.equal(await count("SELECT count() FROM events") - before, 2, "the second insert was deduplicated before any merge");
    assert.equal(await count("SELECT count() FROM events FINAL WHERE event_id IN ('evt_ch_0010', 'evt_ch_0011')"), 2);
  });

  it("the server copy of an order beats the browser copy whichever arrives first; a repeat at equal trust is dropped; OPTIMIZE leaves one row", async () => {
    const browser = item(withId("purchase_9999", { source: "web" }), {}, new Date("2026-12-06T12:00:00Z"));
    const server = item(withId("purchase_9999", { source: "server" }), {}, new Date("2026-12-06T12:00:05Z"));
    const laterBrowser = item(withId("purchase_9999", { source: "web" }), {}, new Date("2026-12-06T12:09:00Z"));
    for (const i of [server, browser, laterBrowser]) assert.ok((await send([i])).outcomes[0]!.ok);
    assert.equal(await count("SELECT count() FROM events WHERE event_id = 'purchase_9999'"), 2, "the server copy has its own token; the later browser copy repeats the browser token");
    assert.deepEqual(await chRows(target, "SELECT trust FROM events FINAL WHERE event_id = 'purchase_9999'"), [["2"]]);
    await chQuery(target, "OPTIMIZE TABLE events FINAL");
    assert.equal(await count("SELECT count() FROM events WHERE event_id = 'purchase_9999'"), 1);
  });

  it("two workspaces that send the same event id are both stored (the token covers the workspace)", async () => {
    const other = "0198a000-0000-7000-8000-000000000002";
    const mine = item(withId("purchase_1001", { source: "server" }));
    const theirs = { ...mine, item: { ...(mine.item as EventsRow), workspace_id: other } };
    assert.ok((await send([mine])).outcomes[0]!.ok);
    assert.ok((await send([theirs])).outcomes[0]!.ok);
    assert.equal(await count("SELECT count() FROM events WHERE event_id = 'purchase_1001'"), 2);
  });

  it("an unknown table is a 404 that classifies as drop; a wrong password classifies as reauth", async () => {
    const missing = await clickhouseAdapter.send([item(withId("evt_ch_0020"))], { config: clickhouseConfig.parse({ url: target.url, database: ch!.database, table: "nope" }), credentials, testMode: false, fetch, now });
    const o = missing.outcomes[0]!;
    assert.ok(!o.ok && o.error.status === 404 && clickhouseAdapter.classify(o.error) === "drop", JSON.stringify(o));
    const denied = await clickhouseAdapter.send([item(withId("evt_ch_0021"))], { config, credentials: { user: credentials.user, password: "wrong" }, testMode: false, fetch, now });
    const d = denied.outcomes[0]!;
    assert.ok(!d.ok && ["reauth"].includes(clickhouseAdapter.classify(d.error)), JSON.stringify(d));
  });
});
