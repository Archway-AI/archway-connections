import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { parseEvent } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import {
  batchToken, cleanUrl, erasureHashes, erasureReceipt, insertId, mapWarehouseRow, personKeyHash, rowVersion, scopedHash, sinkScrubber, verifyErasureReceipt, WAREHOUSE_COLUMNS,
} from "./common.ts";
import type { WarehouseEventRow } from "./common.ts";

const WORKSPACE = "0198a000-0000-7000-8000-000000000001";
const NOW = new Date("2026-12-06T12:00:00.000Z");
const EMAIL = "sarah.mason@example.com";
const PHONE = "+15005550006";

function event(raw: Record<string, unknown>, scope: "marketing" | "analytics" | "unknown" | "denied" = "marketing", tenant: string | null = WORKSPACE): ArchwayEvent {
  const r = parseEvent({ event_id: "evt_unit_0001", occurred_at: "2026-12-06T10:00:00Z", ...raw }, { consent: { scope }, now: NOW });
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  return tenant ? { ...r.event, tenant_id: tenant } : r.event;
}

const withPii = (over: Record<string, unknown> = {}) => ({
  event_name: "purchase", source: "server", identity: { user_id: "cust_42", instance_id: "cid_1", session_id: "sess_9" },
  traits: { email: EMAIL, phone: PHONE, first_name: "Sarah", last_name: "Mason", city: "Springfield", postal_code: "12345" },
  context: {
    ip: "203.0.113.9", user_agent: "Mozilla/5.0 (UniqueAgent 77)",
    page_url: `https://shop.example.com/thanks?email=${encodeURIComponent(EMAIL)}&utm_source=news&gclid=abc123&contact=${encodeURIComponent(EMAIL)}#access_token=tok_frag_123`,
    click_ids: { ga: "GA1.1.1.2", gclid: "gclid_secret_1" },
  },
  properties: {
    order_id: "1234", currency: "USD", value_minor: 2998, email: EMAIL, shipping_address: { city: "Springfield" }, note: EMAIL, browser: { user_agent: "Mozilla/5.0 (UniqueAgent 77)" },
    nested: { deep: [{ phone_number: PHONE, contact: EMAIL }] },
    items: [{ item_id: "1", name: "Book", price_minor: 2998, quantity: 1, customer_email: EMAIL }],
  },
  ...over,
});

const RAW_PII = [EMAIL, encodeURIComponent(EMAIL), PHONE, "15005550006", "Sarah", "Mason", "Springfield", "12345", "203.0.113.9", "UniqueAgent", "cust_42", "cid_1", "sess_9", "gclid_secret_1", "tok_frag_123", "GA1.1.1.2"];
const assertNoRawPii = (text: string) => {
  for (const v of RAW_PII) assert.ok(!text.includes(v), `raw value ${v.slice(0, 4)}... reached the row`);
};

function rowOf(e: ArchwayEvent, now = NOW): WarehouseEventRow {
  const m = mapWarehouseRow(e, now);
  assert.equal(m.kind, "item", m.kind === "skip" ? m.reason : "");
  if (m.kind !== "item") throw new Error("unreachable");
  return m.item as WarehouseEventRow;
}

const sha = (s: string) => createHash("sha256").update(s).digest("hex");

describe("warehouse row: privacy", () => {
  it("holds no raw identity data at any depth: no traits, ip, user agent, email, phone, name, address, user/instance/session id or click id value", () => {
    const row = rowOf(event(withPii()));
    assertNoRawPii(JSON.stringify(row));
    const props = JSON.parse(row.properties_json) as Record<string, unknown>;
    assert.equal(props.email, undefined);
    assert.equal(props.shipping_address, undefined);
    assert.equal(props.note, "[email]");
    assert.deepEqual(props.browser, {});
    assert.deepEqual(props.nested, { deep: [{ contact: "[email]" }] });
    assert.deepEqual(JSON.parse(row.items_json), [{ item_id: "1", name: "Book", price_minor: 2998, quantity: 1 }]);
    assert.equal(row.page_url, "https://shop.example.com/thanks?utm_source=news");
    assert.deepEqual(row.click_id_types, ["ga", "gclid"]);
  });

  it("hashes user, instance and session ids and person keys, scoped to the workspace", () => {
    const row = rowOf(event(withPii()));
    assert.equal(row.user_hash, sha(`archway.warehouse.v1:${WORKSPACE}:uid:cust_42`));
    assert.equal(row.instance_hash, scopedHash(WORKSPACE, "iid", "cid_1"));
    assert.equal(row.session_hash, scopedHash(WORKSPACE, "sid", "sess_9"));
    assert.ok(row.person_key_hashes.includes(personKeyHash(WORKSPACE, `em:${sha(EMAIL)}`)));
    assert.ok(row.person_key_hashes.includes(personKeyHash(WORKSPACE, "uid:cust_42")));
    const other = rowOf(event(withPii(), "marketing", "0198a000-0000-7000-8000-000000000002"));
    assert.notEqual(other.user_hash, row.user_hash, "the same user hashes differently in another workspace");
    assert.equal(other.person_key_hashes.filter((h) => row.person_key_hashes.includes(h)).length, 0);
  });

  it("cleans URLs that do not parse down to their path", () => {
    assert.equal(cleanUrl("/thanks?email=a@b.co#x"), "/thanks");
    assert.equal(cleanUrl(null), null);
    assert.equal(cleanUrl("https://u:p@shop.example.com/?ok=1"), "https://shop.example.com/?ok=1");
  });
});

describe("warehouse row: gates", () => {
  it("needs analytics consent: unknown and denied skip, analytics and marketing pass", () => {
    for (const scope of ["unknown", "denied"] as const) {
      const m = mapWarehouseRow(event({ event_name: "page_view" }, scope), NOW);
      assert.equal(m.kind, "skip");
      assert.match(m.kind === "skip" ? m.reason : "", /consent/);
    }
    for (const scope of ["analytics", "marketing"] as const) assert.equal(mapWarehouseRow(event({ event_name: "page_view" }, scope), NOW).kind, "item");
  });

  it("skips Reverse ETL output so a warehouse never receives its own sync back", () => {
    const m = mapWarehouseRow(event({ event_name: "identify_sync", properties: { retl_sync: "sync_1" } }), NOW);
    assert.equal(m.kind, "skip");
    assert.match(m.kind === "skip" ? m.reason : "", /Reverse ETL/);
  });

  it("skips an event with no workspace", () => {
    assert.equal(mapWarehouseRow(event({ event_name: "page_view" }, "marketing", null), NOW).kind, "skip");
  });
});

describe("warehouse row: dedup and trust", () => {
  it("insert_id = sha256(workspace_id:source:event_id:trust), row_version = trust * 1e13 + received_at_ms", () => {
    const row = rowOf(event(withPii()));
    assert.equal(row.insert_id, sha(`${WORKSPACE}:server:evt_unit_0001:2`));
    assert.equal(row.insert_id, insertId(row));
    assert.equal(row.row_version, 2 * 1e13 + NOW.getTime());
    assert.equal(rowVersion(1, NOW) < rowVersion(2, new Date(0)), true, "a server copy outranks any browser copy");
    const web = rowOf(event({ ...withPii(), source: "web" }));
    assert.notEqual(web.insert_id, row.insert_id, "browser and server copies of one order are not duplicates of each other");
  });

  it("batch token is the same for the same events in any order, and differs for another set", () => {
    const a = rowOf(event({ event_name: "a", event_id: "evt_batch_0001" }));
    const b = rowOf(event({ event_name: "b", event_id: "evt_batch_0002" }));
    assert.equal(batchToken([a, b]), batchToken([b, a]));
    assert.notEqual(batchToken([a]), batchToken([a, b]));
  });

  it("the column registry lists every row field in order", () => {
    assert.deepEqual(WAREHOUSE_COLUMNS.map((c) => c.name), Object.keys(rowOf(event(withPii()))));
  });
});

describe("erasure receipts", () => {
  it("hash person keys the way rows store them, and detect a tampered receipt", () => {
    const hashes = erasureHashes(WORKSPACE, ["uid:cust_42", "uid:cust_42", `em:${sha(EMAIL)}`]);
    assert.equal(hashes.length, 2);
    const row = rowOf(event(withPii()));
    assert.ok(hashes.every((h) => row.person_key_hashes.includes(h)));
    const r = erasureReceipt({ sink: "bigquery_sink", workspaceId: WORKSPACE, target: "p.d.t", personKeyHashes: hashes, sql: "DELETE ...", requestedAt: NOW });
    assert.equal(verifyErasureReceipt(r), true);
    assert.equal(verifyErasureReceipt({ ...r, workspace_id: "other" }), false);
    assertNoRawPii(JSON.stringify(r));
  });

  it("refuses an erasure with no person key or no workspace", () => {
    assert.throws(() => erasureHashes(WORKSPACE, []));
    assert.throws(() => erasureHashes("", ["uid:x"]));
  });
});

describe("sink scrubber", () => {
  it("removes credential values, each PEM line and derived tokens from records and errors", () => {
    const pem = `-----BEGIN PRIVATE KEY-----\n${"A".repeat(20)}LINEONE\n${"B".repeat(20)}LINETWO\n-----END PRIVATE KEY-----`;
    const scrub = sinkScrubber({ secret: "s3cr3t-value", private_key: pem }, ["derived-token-xyz"]);
    const out = scrub({
      http: [{ method: "POST", url: "https://x/", durationMs: 0, request: { a: "s3cr3t-value", b: `${"B".repeat(20)}LINETWO` }, responseExcerpt: "derived-token-xyz" }],
      outcomes: [{ ok: false, error: { message: "bad derived-token-xyz" } }],
    });
    const text = JSON.stringify(out);
    for (const v of ["s3cr3t-value", "LINETWO", "derived-token-xyz"]) assert.ok(!text.includes(v));
  });
});
