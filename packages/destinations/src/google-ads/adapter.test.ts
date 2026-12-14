import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { sha256Hex } from "@archwayai/connections-sdk";
import type { DeliveryError, MappedItem } from "@archwayai/connections-sdk";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import { EventEnvelope } from "@archwayai/connections-spec";
import type { ClickConversion } from "./index.ts";
import { conversionDateTime, googleAdsAdapter, normalizeEmail, normalizePhone } from "./index.ts";

const FIXTURES = join(import.meta.dirname, "../../fixtures/google_ads");
const config = googleAdsAdapter.configSchema.parse({ customerId: "1234567890", conversionActions: { lead: "111", purchase: "222" } });
const now = new Date("2026-12-06T12:00:00Z");

function mapOne(raw: Record<string, unknown>, cfg = config) {
  const event = EventEnvelope.parse({ event_id: "evt_00000001", event_name: "lead", occurred_at: "2026-12-06T10:00:00Z", consent: { scope: "marketing" }, ...raw });
  return googleAdsAdapter.map(event, { config: cfg, testMode: false, now });
}
const item = (raw: Record<string, unknown>, cfg = config) => {
  const m = mapOne(raw, cfg);
  assert.equal(m.kind, "item");
  return m as Extract<typeof m, { kind: "item" }>;
};
const conversion = (raw: Record<string, unknown>, cfg = config) => item(raw, cfg).item as ClickConversion;

describe("google_ads contract fixtures", () => {
  const cases = loadCases(FIXTURES);
  it("has the cases the brief asks for", () => assert.ok(cases.length >= 6));
  for (const { file, case: c } of cases) it(`${file}: ${c.name}`, () => runContractCase(googleAdsAdapter, c));
});

describe("identity normalisation (developers.google.com/google-ads/api/docs/conversions/upload-offline#prepare-data)", () => {
  it("trims and lower-cases every email", () => assert.equal(normalizeEmail("  User.Name+NYC@Example.com "), "user.name+nyc@example.com"));
  it("gmail.com: removes periods and the +suffix from the user part", () => assert.equal(normalizeEmail("Jane.Doe+Shop@GMail.com"), "janedoe@gmail.com"));
  it("googlemail.com: same rule as gmail.com (Google's own example)", () => assert.equal(normalizeEmail("Jane.Doe+Shopping@googlemail.com"), "janedoe@googlemail.com"));
  it("other domains keep periods and +suffix", () => assert.equal(normalizeEmail("a.b+c@gmail.co.uk"), "a.b+c@gmail.co.uk"));
  it("rejects a value that is not an email", () => assert.equal(normalizeEmail("not-an-email"), undefined));
  it("passes an already SHA-256 hashed value through, lower-cased", () => assert.equal(normalizeEmail(sha256Hex("x@example.com").toUpperCase()), sha256Hex("x@example.com")));
  it("hashes the normalised email as SHA-256 lower-case hex", () => {
    const c = conversion({ traits: { email: " Jane.Doe+Shop@gmail.com" } });
    assert.deepEqual(c.userIdentifiers, [{ userIdentifierSource: "FIRST_PARTY", hashedEmail: sha256Hex("janedoe@gmail.com") }]);
  });
  it("phone: E.164 from an international number", () => {
    assert.equal(normalizePhone("+1 (650) 555-1234"), "+16505551234");
    assert.equal(normalizePhone("0044 20 7946 0958"), "+442079460958");
  });
  it("phone: a national number has no country code, so it is not hashed (E.164 needs one)", () => assert.equal(normalizePhone("(650) 555-1234"), undefined));
  it("phone: hashed as SHA-256 of the E.164 string", () => {
    const c = conversion({ traits: { phone: "+44 20 7946 0958" } });
    assert.deepEqual(c.userIdentifiers, [{ userIdentifierSource: "FIRST_PARTY", hashedPhoneNumber: sha256Hex("+442079460958") }]);
  });
});

describe("ClickConversion fields", () => {
  it("conversion_date_time is 'yyyy-mm-dd HH:mm:ss+|-HH:mm' (UTC offset is valid, any zone is)", () => {
    assert.equal(conversionDateTime("2026-12-05T14:30:00-05:00"), "2026-12-05 19:30:00+00:00");
    assert.equal(conversionDateTime("2026-12-06T00:15:09.999+01:00"), "2026-12-05 23:15:09+00:00");
  });
  it("sends exactly one click id, gclid before wbraid before gbraid (gbraid with wbraid is GBRAID_WBRAID_BOTH_SET)", () => {
    const all = conversion({ context: { click_ids: { gclid: "g", wbraid: "w", gbraid: "b" } } });
    assert.deepEqual([all.gclid, all.wbraid, all.gbraid], ["g", undefined, undefined]);
    const braids = conversion({ context: { click_ids: { wbraid: "w", gbraid: "b" } } });
    assert.deepEqual([braids.gclid, braids.wbraid, braids.gbraid], [undefined, "w", undefined]);
  });
  it("wbraid or gbraid without gclid sends no user identifiers (Google ignores them)", () => {
    const m = item({ traits: { email: "a@example.com" }, context: { click_ids: { gbraid: "b" } } });
    assert.deepEqual(m.matchInputs, ["gbraid"]);
    assert.equal((m.item as ClickConversion).userIdentifiers, undefined);
  });
  it("never lists address_info: UploadClickConversions does not support it", () => {
    const m = item({ traits: { email: "a@example.com", first_name: "A", last_name: "B", postal_code: "94043", country: "US" }, context: { click_ids: { gclid: "g" } } });
    assert.deepEqual(m.matchInputs, ["gclid", "hashed_email"]);
  });
  it("conversion action id becomes a resource name; a resource name is kept", () => {
    assert.equal(conversion({ context: { click_ids: { gclid: "g" } } }).conversionAction, "customers/1234567890/conversionActions/111");
    const cfg = googleAdsAdapter.configSchema.parse({ customerId: "1", conversionActions: { lead: "customers/2/conversionActions/3" } });
    assert.equal(conversion({ context: { click_ids: { gclid: "g" } } }, cfg).conversionAction, "customers/2/conversionActions/3");
  });
  it("order_id comes from properties.order_id, else the event id", () => {
    assert.equal(conversion({ event_name: "purchase", context: { click_ids: { gclid: "g" } }, properties: { order_id: "1001", currency: "USD", value_minor: 1 } }).orderId, "1001");
    assert.equal(conversion({ context: { click_ids: { gclid: "g" } } }).orderId, "evt_00000001");
  });
  it("consent.adUserData only when the event states ad_user_data", () => {
    assert.deepEqual(conversion({ context: { click_ids: { gclid: "g" } }, consent: { scope: "marketing", ad_user_data: "granted", ad_storage: "granted" } }).consent, { adUserData: "GRANTED" });
    assert.equal(conversion({ context: { click_ids: { gclid: "g" } } }).consent, undefined);
  });
  it("rejects a customer id with dashes", () => assert.throws(() => googleAdsAdapter.configSchema.parse({ customerId: "123-456-7890", conversionActions: {} })));
  it("defaults the API version to v26", () => assert.equal(config.apiVersion, "v26"));
});

describe("partial failure outcomes", () => {
  it("a success code (CLICK_NOT_FOUND) listed before a real error for the same conversion does not hide the error", async () => {
    const m = item({ context: { click_ids: { gclid: "g" } } });
    const err = (code: string) => ({ errorCode: { conversionUploadError: code }, message: code, location: { fieldPathElements: [{ fieldName: "conversions", index: 0 }] } });
    const { fetch } = recordingFetch([
      { status: 200, body: { access_token: "t", expires_in: 3599, token_type: "Bearer" } },
      { status: 200, body: { results: [{}], partialFailureError: { code: 3, message: "x", details: [{ errors: [err("CLICK_NOT_FOUND"), err("EXPIRED_EVENT")] }] } } },
    ]);
    const result = await googleAdsAdapter.send([{ eventId: "evt_00000001", ...m }], { config, credentials: {}, testMode: false, fetch, now });
    const outcome = result.outcomes[0]!;
    assert.equal(outcome.ok, false);
    assert.equal(!outcome.ok && outcome.error.code, "EXPIRED_EVENT");
  });
});

describe("money", () => {
  const value = (properties: Record<string, unknown>, cfg = config) => {
    const c = conversion({ context: { click_ids: { gclid: "g" } }, properties }, cfg);
    return [c.conversionValue, c.currencyCode];
  };
  it("minor units to a decimal with the currency's exponent", () => {
    assert.deepEqual(value({ value_minor: 12550, currency: "USD" }), [125.5, "USD"]);
    assert.deepEqual(value({ value_minor: 1000, currency: "JPY" }), [1000, "JPY"]);
    assert.deepEqual(value({ value_minor: 1234, currency: "KWD" }), [1.234, "KWD"]);
  });
  it("uses defaultCurrency when the event has none, and sends no value when neither exists", () => {
    const cfg = googleAdsAdapter.configSchema.parse({ customerId: "1", conversionActions: { lead: "2" }, defaultCurrency: "EUR" });
    assert.deepEqual(value({ value_minor: 500 }, cfg), [5, "EUR"]);
    assert.deepEqual(value({ value_minor: 500 }), [undefined, undefined]);
  });
});

describe("classify", () => {
  const table: [Partial<DeliveryError>, string][] = [
    [{ code: "invalid_grant", status: 400 }, "reauth"],
    [{ code: "OAUTH_TOKEN_INVALID", status: 401 }, "reauth"],
    [{ code: "USER_PERMISSION_DENIED", status: 403 }, "reauth"],
    [{ code: "CUSTOMER_NOT_ALLOWLISTED_FOR_THIS_FEATURE", status: 403 }, "reauth"],
    [{ code: "RESOURCE_EXHAUSTED", status: 429 }, "retry"],
    [{ code: "INTERNAL_ERROR", status: 500 }, "retry"],
    [{ code: "TRANSIENT_ERROR", status: 503 }, "retry"],
    [{ code: "TOO_RECENT_EVENT", status: 200 }, "retry"],
    [{ code: "DUPLICATE_ORDER_ID", status: 200 }, "retry"],
    [{ code: "EXPIRED_EVENT", status: 200 }, "drop"],
    [{ code: "UNPARSEABLE_GCLID", status: 200 }, "drop"],
    [{ code: "NO_CONVERSION_ACTION_FOUND", status: 200 }, "drop"],
    [{ code: "INVALID_INPUT", status: 400 }, "drop"],
    [{ status: 401 }, "reauth"],
    [{ status: 502 }, "retry"],
    [{ network: true }, "retry"],
  ];
  for (const [error, want] of table) it(`${JSON.stringify(error)} -> ${want}`, () => assert.equal(googleAdsAdapter.classify({ message: "x", ...error }), want));
});

describe("no personal data or secrets in logs or errors", () => {
  const raw = { email: "Private.Person@example.com", phone: "+1 650 555 0199" };
  const m = item({ event_name: "purchase", traits: raw, context: { click_ids: { gclid: "EAIaIQobChMI-secret-click" } }, properties: { order_id: "ord-77", currency: "USD", value_minor: 100 } });
  const items: MappedItem[] = [{ eventId: "evt_00000001", ...m }];
  const c = m.item as ClickConversion;
  const hashes = (c.userIdentifiers ?? []).map((u) => ("hashedEmail" in u ? u.hashedEmail : u.hashedPhoneNumber));
  const credentials = { client_id: "client-id-value", client_secret: "client-secret-value", refresh_token: "refresh-token-value" };
  const token = { status: 200, body: { access_token: "ya29.secret-access-token", expires_in: 3599, token_type: "Bearer" } };
  // Google can only echo what was sent (click id, hashes, order id); `trigger` carries a raw value to prove it is never read.
  const echo = `bad value ${c.gclid} ${hashes.join(" ")} ord-77`;
  const forbidden = [raw.email, raw.email.toLowerCase(), "+16505550199", c.gclid!, ...hashes, "ya29.secret-access-token", ...Object.values(credentials)];

  for (const [label, response] of [
    ["whole-request 400", { status: 400, body: { error: { code: 400, status: "INVALID_ARGUMENT", message: echo, details: [{ errors: [{ errorCode: { requestError: "INVALID_INPUT" }, message: echo, trigger: { stringValue: raw.email } }] }] } } }],
    ["partial failure", { status: 200, body: { results: [{ gclid: c.gclid, userIdentifiers: c.userIdentifiers }], partialFailureError: { code: 3, message: echo, details: [{ errors: [{ errorCode: { conversionUploadError: "INVALID_USER_IDENTIFIER" }, message: echo, trigger: { stringValue: raw.email }, location: { fieldPathElements: [{ fieldName: "conversions", index: 0 }] } }] }] } } }],
  ] as const) {
    it(`${label}: raw email/phone, click id, hashes and tokens stay out of http[] and the error`, async () => {
      const { fetch, requests } = recordingFetch([token, response]);
      const result = await googleAdsAdapter.send(items, { config, credentials, testMode: false, fetch, now });
      for (const value of [raw.email, raw.phone, "+16505550199"]) assert.ok(!requests[1]!.bodyText.includes(value), "raw identity never leaves the process");
      const outcome = result.outcomes[0]!;
      assert.equal(outcome.ok, false);
      const logged = JSON.stringify(result.http) + (outcome.ok ? "" : JSON.stringify(outcome.error));
      for (const value of forbidden) assert.ok(!logged.includes(value), `leaked ${value}`);
    });
  }
});
