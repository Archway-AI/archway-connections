import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import type { RecordedResponse } from "@archwayai/connections-sdk/testing";
import type { MappedItem } from "@archwayai/connections-sdk";
import { parseEvent } from "@archwayai/connections-spec";
import { klaviyoAdapter, klaviyoConfig, klaviyoPhone } from "./index.ts";
import type { KlaviyoItem } from "./index.ts";

const FIXTURES = fileURLToPath(new URL("../../fixtures/klaviyo", import.meta.url));
const now = new Date("2026-12-06T12:00:00Z");
const credentials = { private_api_key: "pk_unit_0123456789abcdef" };

function event(raw: Record<string, unknown>) {
  const r = parseEvent({ event_id: "evt_unit_0001", occurred_at: "2026-12-06T10:00:00Z", ...raw }, { consent: { scope: "marketing" }, now });
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  return r.event;
}

function mapOne(raw: Record<string, unknown>, config: Record<string, unknown> = {}) {
  const e = event(raw);
  const m = klaviyoAdapter.map(e, { config: klaviyoConfig.parse(config), testMode: false, now });
  return { e, m };
}

function item(raw: Record<string, unknown>, config: Record<string, unknown> = {}): MappedItem {
  const { e, m } = mapOne(raw, config);
  assert.equal(m.kind, "item");
  if (m.kind !== "item") throw new Error("unreachable");
  return { eventId: e.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
}

const profileOf = (i: MappedItem) => {
  const body = (i.item as KlaviyoItem).body.data as { attributes: Record<string, unknown> & { profile?: { data: { attributes: Record<string, unknown> } } } };
  return body.attributes.profile?.data.attributes ?? body.attributes;
};
const attributesOf = (i: MappedItem) => (i.item as KlaviyoItem).body.data.attributes as Record<string, unknown>;

async function sendWith(items: MappedItem[], responses: RecordedResponse[], testMode = false) {
  const rec = recordingFetch(responses);
  const result = await klaviyoAdapter.send(items, { config: klaviyoConfig.parse({}), credentials, testMode, fetch: rec.fetch, now });
  return { result, requests: rec.requests };
}

describe("klaviyo contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) it(`${file}: ${c.name}`, () => runContractCase(klaviyoAdapter, c));
});

describe("klaviyo identifiers (raw, not hashed)", () => {
  it("phone_number must be E.164 (https://developers.klaviyo.com/en/reference/profiles): punctuation is removed", () => {
    assert.equal(klaviyoPhone("+1 (500) 555-0006", undefined), "+15005550006");
    assert.equal(klaviyoPhone("0044 20 7946 0958", undefined), "+442079460958");
  });
  it("E.164 needs a country code: a national number is left out unless config.phoneCountryCode names it", () => {
    assert.equal(klaviyoPhone("500 555 0006", undefined), undefined);
    assert.equal(klaviyoPhone("500 555 0006", "1"), "+15005550006");
    const { m } = mapOne({ event_name: "purchase", traits: { phone: "500 555 0006" }, identity: { user_id: "u1" }, properties: { order_id: "1", currency: "USD", value_minor: 1 } });
    assert.ok(m.kind === "item" && !m.matchInputs.includes("phone_number"));
  });
  it("E.164 allows at most 15 digits", () => assert.equal(klaviyoPhone("+1234567890123456", undefined), undefined));
  it("email is sent raw and trimmed, case kept (Klaviyo takes the address as given)", () => {
    assert.equal(profileOf(item({ event_name: "product_view", traits: { email: "  Sarah.Mason@Klaviyo-Demo.com " } })).email, "Sarah.Mason@Klaviyo-Demo.com");
  });
  it("profile-import: absent traits are omitted, never null (null clears the field, per create_or_update_profile)", () => {
    const attrs = profileOf(item({ type: "identify", traits: { email: "a@example.com", extra: { tier: null, vip: true } } }));
    assert.deepEqual(attrs, { email: "a@example.com", properties: { vip: true } });
  });
  it("customer_created goes to profile-import and never sets a subscription (consent is the subscription endpoints' job)", () => {
    const i = item({ event_name: "customer_created", traits: { email: "a@example.com" }, properties: { accepts_marketing: true } });
    assert.equal((i.item as KlaviyoItem).endpoint, "profile-import");
    assert.ok(!JSON.stringify(i.item).includes("subscri"));
  });
  it("an event with only a kx click id is skipped (UNVERIFIED that _kx alone is enough)", () => {
    const { m } = mapOne({ event_name: "product_view", context: { click_ids: { kx: "kx_1" } } });
    assert.equal(m.kind, "skip");
  });
});

describe("klaviyo money: value is major units, value_currency ISO 4217", () => {
  for (const [currency, minor, major] of [["USD", 2998, 29.98], ["JPY", 1000, 1000], ["KWD", 1234, 1.234]] as const) {
    it(`${minor} ${currency} minor -> ${major}`, () => {
      const a = attributesOf(item({ event_name: "purchase", traits: { email: "a@example.com" }, properties: { order_id: "1", currency, value_minor: minor } }));
      assert.equal(a.value, major);
      assert.equal(a.value_currency, currency);
    });
  }
  it("an item without quantity counts as 1 (the envelope validates properties but keeps the raw object, so the schema default never lands)", () => {
    const a = attributesOf(item({ event_name: "purchase", traits: { email: "a@example.com" }, properties: { order_id: "1", currency: "USD", value_minor: 300, items: [{ item_id: "x", price_minor: 300 }] } }));
    assert.deepEqual((a.properties as { Items: unknown[] }).Items[0], { ProductID: "x", Quantity: 1, ItemPrice: 3, RowTotal: 3 });
  });
  it("a custom event's unchecked money is sent only when it is valid", () => {
    for (const properties of [{ currency: 5, value_minor: 100 }, { currency: "USD", value_minor: 1.5 }, { currency: "usd", value_minor: 100 }]) {
      const a = attributesOf(item({ event_name: "quiz_finished", traits: { email: "a@example.com" }, properties }, { eventMap: { quiz_finished: "Quiz Finished" } }));
      assert.equal(a.value, undefined);
      assert.equal(a.value_currency, undefined);
    }
  });
  it("item prices and row totals convert too", () => {
    const a = attributesOf(item({ event_name: "purchase", traits: { email: "a@example.com" }, properties: { order_id: "1", currency: "USD", value_minor: 600, items: [{ item_id: "x", price_minor: 300, quantity: 2 }] } }));
    assert.deepEqual((a.properties as { Items: unknown[] }).Items[0], { ProductID: "x", Quantity: 2, ItemPrice: 3, RowTotal: 6 });
  });
});

describe("klaviyo classify", () => {
  const table: [string, Parameters<typeof klaviyoAdapter.classify>[0], string][] = [
    ["401 bad key", { message: "x", status: 401 }, "reauth"],
    ["403 missing scope", { message: "x", status: 403 }, "reauth"],
    ["no private_api_key", { message: "x", code: "missing_credentials" }, "reauth"],
    ["429 rate limit", { message: "x", status: 429, retryAfterMs: 12_000 }, "retry"],
    ["500", { message: "x", status: 500 }, "retry"],
    ["503", { message: "x", status: 503 }, "retry"],
    ["network", { message: "x", network: true }, "retry"],
    ["400 invalid", { message: "x", status: 400 }, "drop"],
    ["409 conflict (Create Profile only)", { message: "x", status: 409 }, "drop"],
    ["415 content type", { message: "x", status: 415 }, "drop"],
  ];
  for (const [label, error, want] of table) it(`${label} -> ${want}`, () => assert.equal(klaviyoAdapter.classify(error), want));
  it("429 passes Retry-After seconds on as retryAfterMs", async () => {
    const { result } = await sendWith([item({ event_name: "purchase", traits: { email: "a@example.com" }, properties: { order_id: "1", currency: "USD", value_minor: 1 } })], [{ status: 429, headers: { "retry-after": "12" }, body: { errors: [] } }]);
    const o = result.outcomes[0]!;
    assert.ok(!o.ok && o.error.retryAfterMs === 12_000);
  });
});

describe("klaviyo send", () => {
  const EMAIL = "sarah.mason@klaviyo-demo.com";
  const PHONE = "+15005550006";
  const withPii = () => item({ event_name: "purchase", identity: { user_id: "cust_42" }, traits: { email: EMAIL, phone: PHONE, first_name: "Sarah" }, properties: { order_id: "1", currency: "USD", value_minor: 1 } });
  const assertNoPii = (text: string) => {
    for (const v of [EMAIL, PHONE, "15005550006", "Sarah", credentials.private_api_key]) assert.ok(!text.includes(v), `leaked ${v.slice(0, 3)}...: ${text}`);
  };

  it("PII leak: a 400 whose error echoes the email and phone leaves them out of http[] and the error message", async () => {
    const body = { errors: [{ id: "e1", status: 400, code: "invalid", title: `Invalid phone ${PHONE} for ${EMAIL}`, detail: `${EMAIL} / ${PHONE}`, source: { pointer: "/data/attributes/profile/data/attributes/phone_number" } }] };
    const { result } = await sendWith([withPii()], [{ status: 400, body }]);
    const o = result.outcomes[0]!;
    assert.ok(!o.ok);
    assert.match(o.error.message, /HTTP 400 invalid .* at \/data\/attributes\/profile\/data\/attributes\/phone_number/);
    assertNoPii(JSON.stringify(result.http));
    assertNoPii(o.error.message);
    assert.equal(klaviyoAdapter.classify(o.error), "drop");
  });
  it("PII leak: profile-import's 201 echoes the profile; the log keeps only its id", async () => {
    const i = item({ type: "identify", traits: { email: EMAIL, phone: PHONE, first_name: "Sarah" } });
    const { result } = await sendWith([i], [{ status: 201, body: { data: { type: "profile", id: "01GDDKASAP8TKDDA2GRZDSVP4H", attributes: { email: EMAIL, phone_number: PHONE, first_name: "Sarah" } } } }]);
    assert.ok(result.outcomes[0]!.ok);
    assert.equal(result.http[0]!.responseExcerpt, '{"data":{"type":"profile","id":"01GDDKASAP8TKDDA2GRZDSVP4H"}}');
    assertNoPii(JSON.stringify(result.http));
  });
  it("PII leak: the dry-run record is the summary only", async () => {
    const { result, requests } = await sendWith([withPii()], [], true);
    assert.equal(requests.length, 0);
    assert.equal(result.dryRun, true);
    assert.deepEqual(result.http[0]!.request, { endpoint: "events", metric: "Placed Order", eventId: "evt_unit_0001", revision: "2026-10-15", matchInputs: ["email", "phone_number", "external_id"] });
    assertNoPii(JSON.stringify(result.http));
  });
  it("sends one content-type (JSON:API), not application/json as well", async () => {
    const { requests } = await sendWith([withPii()], [{ status: 202 }]);
    assert.equal(requests[0]!.headers["content-type"], "application/vnd.api+json");
  });
  it("a missing key fails the item as reauth without a request", async () => {
    const rec = recordingFetch([]);
    const result = await klaviyoAdapter.send([withPii()], { config: klaviyoConfig.parse({}), credentials: {}, testMode: false, fetch: rec.fetch, now });
    assert.equal(rec.requests.length, 0);
    const o = result.outcomes[0]!;
    assert.ok(!o.ok && klaviyoAdapter.classify(o.error) === "reauth");
  });
  it("a network failure retries", async () => {
    const failing = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    const result = await klaviyoAdapter.send([withPii()], { config: klaviyoConfig.parse({}), credentials, testMode: false, fetch: failing, now });
    const o = result.outcomes[0]!;
    assert.ok(!o.ok && klaviyoAdapter.classify(o.error) === "retry");
  });
  it("refuses more than one item (maxBatchSize 1: one event per request)", async () => {
    await assert.rejects(sendWith([withPii(), withPii()], [{ status: 202 }, { status: 202 }]), /one event per request/);
  });
});
