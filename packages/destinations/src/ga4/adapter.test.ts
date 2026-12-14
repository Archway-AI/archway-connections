import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { isSha256Hex, sha256Hex } from "@archwayai/connections-sdk";
import type { DeliveryError, MappedItem } from "@archwayai/connections-sdk";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import type { RecordedResponse } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import { classify, ga4Adapter, ga4ConfigSchema, MAX_BODY_BYTES } from "./index.ts";
import type { Ga4Item } from "./index.ts";
import { buildUserData, normalizeCountry, normalizeEmail, normalizeNamePart, normalizePhone, normalizePostalCode } from "./user-data.ts";

const FIXTURES = fileURLToPath(new URL("../../fixtures/ga4/", import.meta.url));
const NOW = new Date("2026-12-06T12:00:00Z");
const SECRET = "test_secret_abc123";

/** Every mapped test event carries this `_ga` value unless the test passes its own click ids: GA4 skips an event with no `_ga` client id. */
const DEFAULT_GA = "GA1.1.424242.171717";

function mapOne(raw: Record<string, unknown>, config: Record<string, unknown> = {}, defaultGa = true) {
  const context = (raw.context ?? {}) as { click_ids?: Record<string, string> };
  const withGa = defaultGa ? { ...raw, context: { ...context, click_ids: { ga: DEFAULT_GA, ...context.click_ids } } } : raw;
  const parsed = parseEvent({ event_id: "evt_unit_0000001", occurred_at: "2026-12-06T11:59:00Z", ...withGa }, { consent: { scope: "marketing" }, now: NOW });
  assert.ok(parsed.ok, JSON.stringify(!parsed.ok && parsed.issues));
  const cfg = ga4ConfigSchema.parse({ measurementId: "G-TEST123", ...config });
  return { result: ga4Adapter.map(parsed.event, { config: cfg, testMode: false, now: NOW }), config: cfg, eventId: parsed.event.event_id };
}

function mapped(raw: Record<string, unknown>, config: Record<string, unknown> = {}): { item: MappedItem; config: ReturnType<typeof ga4ConfigSchema.parse> } {
  const { result, config: cfg, eventId } = mapOne(raw, config);
  assert.equal(result.kind, "item", JSON.stringify(result));
  if (result.kind !== "item") throw new Error("unreachable");
  return { item: { eventId, item: result.item, matchInputs: result.matchInputs, vendorEventName: result.vendorEventName }, config: cfg };
}

const ga4 = (m: MappedItem) => m.item as Ga4Item;

describe("ga4 contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) it(file, () => runContractCase(ga4Adapter, c));
});

describe("ga4 user_data normalisation (uid-data page)", () => {
  it("email: lower-case and remove spaces; periods before @ go only for gmail.com and googlemail.com", () => {
    assert.equal(normalizeEmail(" A.B@Example.com "), "a.b@example.com");
    assert.equal(normalizeEmail("J.O.E@GoogleMail.com"), "joe@googlemail.com");
    assert.equal(normalizeEmail("jo e@gmail.com"), "joe@gmail.com");
  });
  it("email: no plus-suffix removal (the MP page names none)", () => assert.equal(normalizeEmail("joe+tag@gmail.com"), "joe+tag@gmail.com"));
  it("email: not an address gives nothing", () => {
    assert.equal(normalizeEmail("no-at-sign"), undefined);
    assert.equal(normalizeEmail("@example.com"), undefined);
  });
  it("phone: remove every non-digit and add a + prefix (E.164)", () => {
    assert.equal(normalizePhone("+44 20 7946 0958"), "+442079460958");
    assert.equal(normalizePhone("0044 20 7946 0958"), "+442079460958");
    assert.equal(normalizePhone("(650) 555-1212"), undefined, "a national number with no region is left out, not given a + it does not have");
    assert.equal(normalizePhone("(650) 555-1212", "US"), "+16505551212");
    assert.equal(normalizePhone("(0)20 7946 0958", "GB"), "+442079460958");
    assert.equal(normalizePhone("06 6988 2209", "IT"), "+390669882209");
    assert.equal(normalizePhone("393 123 4567", "IT"), "+393931234567");
    assert.equal(normalizePhone("12-34"), undefined);
  });
  it("first and last name, city, region: remove digits and symbols, lower-case, trim", () => {
    assert.equal(normalizeNamePart("  O'Brien-Smith3 "), "obriensmith");
    assert.equal(normalizeNamePart("José"), "josé");
    assert.equal(normalizeNamePart("San Francisco"), "san francisco");
    assert.equal(normalizeNamePart("123"), undefined);
  });
  it("postal code: remove . and ~, trim", () => assert.equal(normalizePostalCode(" 94.105~ "), "94105"));
  it("country: ISO 3166-1 alpha-2 only", () => {
    assert.equal(normalizeCountry("us"), "US");
    assert.equal(normalizeCountry("United States"), undefined);
  });
  it("hashes are SHA-256 lower-case hex of the normalised value; city and postal code stay unhashed", () => {
    const built = buildUserData({ email: "A@B.com", phone: "+1 555 010 0100", city: "Paris", postal_code: "75001" });
    assert.ok(built);
    assert.deepEqual(built.userData.sha256_email_address, [sha256Hex("a@b.com")]);
    assert.deepEqual(built.userData.sha256_phone_number, [sha256Hex("+15550100100")]);
    assert.ok(isSha256Hex(built.userData.sha256_email_address![0]!) && built.userData.sha256_email_address![0] === built.userData.sha256_email_address![0]!.toLowerCase());
    assert.deepEqual(built.userData.address, [{ city: "paris", postal_code: "75001" }]);
    assert.equal(buildUserData({}), undefined);
  });
});

describe("ga4 map", () => {
  it("client_id: the _ga cookie GA1.1.<a>.<b> becomes <a>.<b>, the recommended format (reference, client_id)", () => {
    const { item } = mapped({ event_name: "page_view", identity: { instance_id: "inst" }, context: { click_ids: { ga: "GA1.1.123.456" } } });
    assert.equal(ga4(item).request.client_id, "123.456");
    assert.deepEqual(item.matchInputs, ["ga"]);
  });
  it("client_id: a bare <a>.<b> is used as is", () => {
    assert.equal(ga4(mapped({ event_name: "page_view", context: { click_ids: { ga: "123.456" } } }).item).request.client_id, "123.456");
  });
  it("client_id: no _ga value skips with the reason 'no ga client id', and the instance id is never sent in its place", () => {
    for (const raw of [
      { event_name: "page_view" },
      { event_name: "page_view", identity: { instance_id: "inst" } },
      { event_name: "page_view", identity: { instance_id: "inst" }, context: { click_ids: { ga: "GA1.2.abc" } } },
      { event_name: "purchase", identity: { instance_id: "inst" }, context: { click_ids: { gclid: "g1" } }, properties: { order_id: "1", currency: "USD", value_minor: 100 } },
    ]) {
      const { result } = mapOne(raw, {}, false);
      assert.equal(result.kind, "skip", JSON.stringify(raw));
      assert.match(result.kind === "skip" ? result.reason : "", /^no ga client id/);
      assert.ok(!(result.kind === "skip" && result.reason.includes("inst\b")));
    }
  });
  it("client_id: an ad click id is not a client id, and the _ga value is used when both are present", () => {
    const m = mapped({ event_name: "page_view", context: { click_ids: { gclid: "g1", ga: "GA1.1.9.8" } } }, {});
    assert.equal(ga4(m.item).request.client_id, "9.8");
    assert.deepEqual(m.item.matchInputs, ["ga"]);
  });
  it("session_id: only a numeric session id is sent (reference, session_id)", () => {
    assert.equal(ga4(mapped({ event_name: "page_view", identity: { instance_id: "i", session_id: "s_1" } }).item).event.params.session_id, undefined);
    assert.equal(ga4(mapped({ event_name: "page_view", identity: { instance_id: "i", session_id: "1796558000" } }).item).event.params.session_id, "1796558000");
  });
  it("money: minor units become major units per currency exponent (value, price in major units)", () => {
    const jpy = ga4(mapped({ event_name: "product_view", identity: { instance_id: "i" }, properties: { currency: "JPY", value_minor: 1000, items: [{ item_id: "a", price_minor: 1000 }] } }).item);
    assert.equal(jpy.event.params.value, 1000);
    assert.equal((jpy.event.params.items as { price: number }[])[0]!.price, 1000);
    const kwd = ga4(mapped({ event_name: "product_view", identity: { instance_id: "i" }, properties: { currency: "KWD", value_minor: 1234 } }).item);
    assert.equal(kwd.event.params.value, 1.234);
    const noCurrency = ga4(mapped({ event_name: "product_view", identity: { instance_id: "i" }, properties: { value_minor: 1234, items: [{ item_id: "a", price_minor: 5 }] } }).item);
    assert.equal(noCurrency.event.params.value, undefined, "value needs currency");
    assert.equal((noCurrency.event.params.items as { price?: number }[])[0]!.price, undefined);
  });
  it("timestamp_micros sits beside name (sending-events, override timestamp) and is microseconds", () => {
    const e = ga4(mapped({ event_name: "page_view", identity: { instance_id: "i" } }).item).event;
    assert.equal(e.timestamp_micros, Date.parse("2026-12-06T11:59:00Z") * 1000);
    assert.equal(e.params.timestamp_micros, undefined);
  });
  it("a purchase renamed into by eventMap still needs transaction_id, value and currency (events reference, purchase)", () => {
    const { result } = mapOne({ event_name: "lead", identity: { instance_id: "i" } }, { eventMap: { lead: "purchase" } });
    assert.equal(result.kind, "skip");
    assert.match(result.kind === "skip" ? result.reason : "", /needs transaction_id, value, currency/);
  });
  it("an event name over 40 characters is skipped (sending-events, limitations)", () => {
    const { result } = mapOne({ event_name: "lead", identity: { instance_id: "i" } }, { eventMap: { lead: "a".repeat(41) } });
    assert.equal(result.kind, "skip");
  });
});

describe("ga4 groupKey", () => {
  it("same browser, user, consent and user_data share a key; it holds no readable id", () => {
    const a = mapped({ event_name: "page_view", identity: { instance_id: "inst_g", user_id: "u1" } }).item;
    const b = mapped({ event_name: "sign_up", identity: { instance_id: "inst_g", user_id: "u1" } }).item;
    assert.equal(ga4Adapter.groupKey!(a), ga4Adapter.groupKey!(b));
    assert.ok(isSha256Hex(ga4Adapter.groupKey!(a)) && !ga4Adapter.groupKey!(a).includes("inst_g"));
  });
  it("a different user, or different consent, gets a different key (consent and user_id are request-level)", () => {
    const base = mapped({ event_name: "page_view", identity: { instance_id: "inst_g", user_id: "u1" } }).item;
    const otherUser = mapped({ event_name: "page_view", identity: { instance_id: "inst_g", user_id: "u2" } }).item;
    const denied = mapped({ event_name: "page_view", identity: { instance_id: "inst_g", user_id: "u1" }, consent: { scope: "analytics", ad_user_data: "denied" } }).item;
    assert.notEqual(ga4Adapter.groupKey!(base), ga4Adapter.groupKey!(otherUser));
    assert.notEqual(ga4Adapter.groupKey!(base), ga4Adapter.groupKey!(denied));
  });
});

describe("ga4 send", () => {
  const ctx = (fetch: typeof globalThis.fetch, config: ReturnType<typeof ga4ConfigSchema.parse>, testMode = false) => ({ config, credentials: { api_secret: SECRET }, testMode, fetch, now: NOW });

  it("a body of 130kB or more makes no request and drops (sending-events: post body must be smaller than 130kB)", async () => {
    const { item, config } = mapped({ event_name: "page_view", identity: { instance_id: "i" } });
    const big: MappedItem = { ...item, item: { ...ga4(item), event: { ...ga4(item).event, params: { blob: "x".repeat(MAX_BODY_BYTES) } } } };
    const { fetch, requests } = recordingFetch([]);
    const result = await ga4Adapter.send([big], ctx(fetch, config));
    assert.equal(requests.length, 0);
    assert.equal(result.outcomes[0]!.ok, false);
    assert.equal(!result.outcomes[0]!.ok && ga4Adapter.classify(result.outcomes[0]!.error), "drop");
  });
  it("an oversize batch sends the events that fit, holds the rest for retry and drops only an event too large alone", async () => {
    const { item, config } = mapped({ event_name: "page_view", identity: { instance_id: "i" } });
    const sized = (eventId: string, chars: number): MappedItem => ({ ...item, eventId, item: { ...ga4(item), event: { ...ga4(item).event, params: { blob: "x".repeat(chars) } } } });
    const batch = [sized("evt_a", 50_000), sized("evt_huge", MAX_BODY_BYTES), sized("evt_b", 50_000), sized("evt_c", 50_000)];
    const { fetch, requests } = recordingFetch([{ status: 200 }]);
    const result = await ga4Adapter.send(batch, ctx(fetch, config));
    assert.equal(requests.length, 1);
    assert.ok(Buffer.byteLength(requests[0]!.bodyText) < MAX_BODY_BYTES);
    assert.equal((JSON.parse(requests[0]!.bodyText) as { events: unknown[] }).events.length, 2);
    assert.deepEqual(result.http[0]!.request.eventIds, ["evt_a", "evt_b"]);
    const classes = result.outcomes.map((o) => (o.ok ? "ok" : ga4Adapter.classify(o.error)));
    assert.deepEqual(classes, ["ok", "drop", "ok", "retry"]);
  });
  it("a network failure retries", async () => {
    const { item, config } = mapped({ event_name: "page_view", identity: { instance_id: "i" } });
    const failing = (async () => { throw new TypeError("fetch failed"); }) as typeof fetch;
    const result = await ga4Adapter.send([item], ctx(failing, config));
    assert.equal(!result.outcomes[0]!.ok && ga4Adapter.classify(result.outcomes[0]!.error), "retry");
  });
  it("a debug answer without validationMessages retries", async () => {
    const { item, config } = mapped({ event_name: "page_view", identity: { instance_id: "i" } });
    const { fetch } = recordingFetch([{ status: 200, body: "<html>oops</html>" }]);
    const result = await ga4Adapter.send([item], ctx(fetch, config, true));
    assert.equal(!result.outcomes[0]!.ok && ga4Adapter.classify(result.outcomes[0]!.error), "retry");
  });

  it("no raw email or phone, no secret and no user id in the request log or errors of a failed send", async () => {
    const email = "Jane.Private@example.com";
    const phone = "+1 415 555 0199";
    const { item, config } = mapped({
      event_name: "purchase", identity: { instance_id: "inst_pii", user_id: "cust-jane-0001" }, traits: { email, phone },
      properties: { order_id: "9", currency: "USD", value_minor: 100, email, phone },
    }, { includeUserData: true });
    const responses: RecordedResponse[][] = [
      [{ status: 400, body: { error: "bad" } }],
      [{ status: 200, body: { validationMessages: [{ fieldPath: "user_id", description: "user_id [cust-jane-0001] is invalid", validationCode: "VALUE_INVALID" }] } }],
    ];
    for (const [i, r] of responses.entries()) {
      const { fetch, requests } = recordingFetch(r);
      const result = await ga4Adapter.send([item], ctx(fetch, config, i === 1));
      assert.equal(result.outcomes[0]!.ok, false);
      const bodySent = requests[0]!.bodyText;
      const logged = JSON.stringify(result);
      for (const raw of [email, email.toLowerCase(), phone, "+14155550199"]) {
        assert.ok(!bodySent.includes(raw), `raw ${raw} reached the vendor body`);
        assert.ok(!logged.includes(raw), `raw ${raw} reached the log or an error`);
      }
      assert.ok(!logged.includes(SECRET), "secret in the log");
      assert.ok(!logged.includes("cust-jane-0001"), "user id echoed by the vendor reached the log");
    }
  });
});

describe("ga4 classify", () => {
  const table: [DeliveryError, string][] = [
    [{ message: "x", network: true }, "retry"],
    [{ message: "x", status: 429 }, "retry"],
    [{ message: "x", status: 408 }, "retry"],
    [{ message: "x", status: 500 }, "retry"],
    [{ message: "x", status: 503 }, "retry"],
    [{ message: "x", status: 400 }, "drop"],
    [{ message: "x", status: 401 }, "drop"],
    [{ message: "x", status: 403 }, "drop"],
    [{ message: "x", status: 413 }, "drop"],
    [{ message: "x", status: 200, code: "GA4_VALIDATION:NAME_INVALID" }, "drop"],
    [{ message: "x", code: "PAYLOAD_TOO_LARGE" }, "drop"],
    [{ message: "x", code: "BATCH_FULL" }, "retry"],
    [{ message: "x", code: "MISSING_API_SECRET" }, "reauth"],
    [{ message: "x", status: 200, code: "DEBUG_RESPONSE_UNREADABLE" }, "retry"],
  ];
  for (const [error, want] of table) it(`${error.code ?? error.status ?? "network"} -> ${want}`, () => assert.equal(classify(error), want));
});

// Review 6 Dec 2026, M4. GA4 has no event-level dedup key: only a purchase carries a transaction_id GA4 dedups on ("deduplicates purchase events with the same transaction_id").
// After a lost answer the worker resends only what the vendor can dedupe; everything else is recorded maybe_delivered and left for an operator.
describe("ga4 idempotency (which events may be resent after a lost answer)", () => {
  const idem = (raw: Record<string, unknown>) => {
    const { result } = mapOne(raw);
    assert.equal(result.kind, "item", JSON.stringify(result));
    return ga4Adapter.idempotent?.({ ...result, eventId: "evt_unit_0000001" } as MappedItem);
  };
  const order = { order_id: "1001", currency: "USD", value_minor: 1000 };
  it("a purchase with a transaction_id is idempotent", () => assert.equal(idem({ event_name: "purchase", properties: order }), true));
  it("a purchase_observed is the same GA4 purchase, so it is idempotent too", () => assert.equal(idem({ event_name: "purchase_observed", properties: order }), true));
  it("a page_view, a product_added and a lead are not", () => {
    assert.equal(idem({ event_name: "page_view" }), false);
    assert.equal(idem({ event_name: "product_added", properties: { currency: "USD", value_minor: 100, items: [{ item_id: "sku1", quantity: 1, price_minor: 100 }] } }), false);
    assert.equal(idem({ event_name: "lead" }), false);
  });
  it("a refund is not: GA4 documents no dedup for it, so a resend could count the refund twice", () => assert.equal(idem({ event_name: "refund", properties: order }), false));
});
