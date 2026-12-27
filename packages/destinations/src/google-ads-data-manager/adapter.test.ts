import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { sha256Hex } from "@archwayai/connections-sdk";
import type { DeliveryError, MappedItem } from "@archwayai/connections-sdk";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import type { RecordedResponse } from "@archwayai/connections-sdk/testing";
import { EventEnvelope } from "@archwayai/connections-spec";
import { classify, googleAdsDataManagerAdapter, normalizeDataManagerEmail } from "./index.ts";
import type { DataManagerItem } from "./index.ts";

const FIXTURES = join(import.meta.dirname, "../../fixtures/google_ads_data_manager");
const config = googleAdsDataManagerAdapter.configSchema.parse({ customerId: "1234567890", conversionActions: { lead: "111", purchase: "222" } });
const now = new Date("2026-12-06T12:00:00Z");
const TOKEN: RecordedResponse = { status: 200, body: { access_token: "ya29.unit-token", expires_in: 3599, token_type: "Bearer" } };
const CREDENTIALS = { client_id: "unit-client-id", client_secret: "unit-client-secret-1", refresh_token: "1//unit-refresh-token" };

function mapOne(raw: Record<string, unknown>, cfg = config) {
  const event = EventEnvelope.parse({ event_id: "evt_00000001", event_name: "lead", occurred_at: "2026-12-06T10:00:00Z", consent: { scope: "marketing" }, ...raw });
  return googleAdsDataManagerAdapter.map(event, { config: cfg, testMode: false, now });
}
const item = (raw: Record<string, unknown>, cfg = config) => {
  const m = mapOne(raw, cfg);
  assert.equal(m.kind, "item", JSON.stringify(m));
  return m as Extract<typeof m, { kind: "item" }>;
};
const dm = (raw: Record<string, unknown>, cfg = config) => item(raw, cfg).item as DataManagerItem;
const mapped = (raw: Record<string, unknown>, eventId = "evt_00000001"): MappedItem => ({ eventId, ...item(raw) });
const ctx = (fetch: typeof globalThis.fetch, testMode = false) => ({ config, credentials: CREDENTIALS, testMode, fetch, now });

describe("google_ads_data_manager contract fixtures", () => {
  const cases = loadCases(FIXTURES);
  it("has the cases the brief asks for", () => assert.ok(cases.length >= 12));
  for (const { file, case: c } of cases) it(`${file}: ${c.name}`, () => runContractCase(googleAdsDataManagerAdapter, c));
});

describe("identifier normalisation (developers.google.com/data-manager/api/devguides/concepts/formatting)", () => {
  it("email: trims all whitespace, lower-cases, and for gmail.com removes dots and the +suffix", () => {
    assert.equal(normalizeDataManagerEmail(" Jane . Doe+Shop@GMail.com "), "janedoe@gmail.com");
    assert.equal(normalizeDataManagerEmail("user.name+NYC@Example.com"), "user.name+nyc@example.com");
  });
  it("hashes are lower-case hex SHA-256 of the normalised value", () => {
    const e = dm({ traits: { email: "A@B.com", phone: "+44 20 7946 0958" } }).event;
    assert.deepEqual(e.userData?.userIdentifiers, [{ emailAddress: sha256Hex("a@b.com") }, { phoneNumber: sha256Hex("+442079460958") }]);
  });
  it("a value that is already a SHA-256 hash passes through lower-cased", () => {
    const upper = sha256Hex("x@example.com").toUpperCase();
    assert.deepEqual(dm({ traits: { email: upper } }).event.userData?.userIdentifiers, [{ emailAddress: sha256Hex("x@example.com") }]);
  });
  it("a national phone number has no country code, so it is not used", () => assert.equal(mapOne({ traits: { phone: "(650) 555-1234" } }).kind, "skip"));
  it("address needs all four of given name, family name, country and postal code; names are hashed lower-case, region and postal code are not", () => {
    const full = dm({ traits: { email: "a@example.com", first_name: " Jane ", last_name: "DOE", country: "us", postal_code: " 94045 " } }).event.userData?.userIdentifiers;
    assert.deepEqual(full?.at(-1), { address: { givenName: sha256Hex("jane"), familyName: sha256Hex("doe"), regionCode: "US", postalCode: "94045" } });
    const partial = dm({ traits: { email: "a@example.com", first_name: "Jane", last_name: "Doe", country: "US" } }).event.userData?.userIdentifiers;
    assert.equal(partial?.length, 1, "no postal code, so no address");
    const badCountry = dm({ traits: { email: "a@example.com", first_name: "Jane", last_name: "Doe", country: "United States", postal_code: "94045" } }).event.userData?.userIdentifiers;
    assert.equal(badCountry?.length, 1, "region code is a 2-letter code");
  });
});

describe("Event fields", () => {
  it("eventTimestamp is RFC 3339 in Z, any offset in", () => assert.equal(dm({ occurred_at: "2026-12-05T14:30:00-05:00", traits: { email: "a@example.com" } }).event.eventTimestamp, "2026-12-05T19:30:00.000Z"));
  it("eventSource is required: WEB by default, the config value otherwise", () => {
    assert.equal(dm({ traits: { email: "a@example.com" } }).event.eventSource, "WEB");
    const phone = googleAdsDataManagerAdapter.configSchema.parse({ customerId: "1", conversionActions: { lead: "1" }, eventSource: "PHONE" });
    assert.equal(dm({ traits: { email: "a@example.com" } }, phone).event.eventSource, "PHONE");
  });
  it("one click id per event, in the order gclid, wbraid, gbraid", () => {
    assert.deepEqual(dm({ context: { click_ids: { gclid: "g", wbraid: "w", gbraid: "b" } } }).event.adIdentifiers, { gclid: "g" });
    assert.deepEqual(dm({ context: { click_ids: { wbraid: "w", gbraid: "b" } } }).event.adIdentifiers, { wbraid: "w" });
    assert.deepEqual(dm({ context: { click_ids: { gbraid: "b" } } }).event.adIdentifiers, { gbraid: "b" });
  });
  it("transactionId is the order id, else the event id", () => {
    assert.equal(dm({ event_name: "purchase", context: { click_ids: { gclid: "g" } }, properties: { order_id: "1001", currency: "USD", value_minor: 1 } }).event.transactionId, "1001");
    assert.equal(dm({ context: { click_ids: { gclid: "g" } } }).event.transactionId, "evt_00000001");
  });
  it("value is in major units per currency exponent; defaultCurrency fills a missing currency; no value means no conversionValue", () => {
    const jpy = dm({ context: { click_ids: { gclid: "g" } }, properties: { currency: "JPY", value_minor: 1000 } }).event;
    assert.deepEqual([jpy.conversionValue, jpy.currency], [1000, "JPY"]);
    const cfg = googleAdsDataManagerAdapter.configSchema.parse({ customerId: "1", conversionActions: { lead: "1" }, defaultCurrency: "EUR" });
    const eur = dm({ context: { click_ids: { gclid: "g" } }, properties: { value_minor: 1234 } }, cfg).event;
    assert.deepEqual([eur.conversionValue, eur.currency], [12.34, "EUR"]);
    assert.equal(dm({ context: { click_ids: { gclid: "g" } } }).event.conversionValue, undefined);
  });
  it("consent: states map to CONSENT_GRANTED and CONSENT_DENIED, and an unstated one is left out", () => {
    const c = (consent: Record<string, string>) => dm({ context: { click_ids: { gclid: "g" } }, consent: { scope: "marketing", ...consent } }).event.consent;
    assert.deepEqual(c({ ad_user_data: "granted", ad_personalization: "denied" }), { adUserData: "CONSENT_GRANTED", adPersonalization: "CONSENT_DENIED" });
    assert.deepEqual(c({ ad_user_data: "granted" }), { adUserData: "CONSENT_GRANTED" });
    assert.equal(c({}), undefined);
  });
  it("ad_user_data denied: no user data is sent, the click id and the denial are", () => {
    const e = dm({ context: { click_ids: { gclid: "g" } }, traits: { email: "a@example.com", phone: "+16505551234" }, consent: { scope: "marketing", ad_user_data: "denied" } });
    assert.equal(e.event.userData, undefined);
    assert.deepEqual(e.event.consent, { adUserData: "CONSENT_DENIED" });
    assert.deepEqual(item({ context: { click_ids: { gclid: "g" } }, traits: { email: "a@example.com" }, consent: { scope: "marketing", ad_user_data: "denied" } }).matchInputs, ["gclid"]);
  });
  it("destination: customer, login account only when configured, and the numeric conversion action id from either form", () => {
    const withLogin = googleAdsDataManagerAdapter.configSchema.parse({ customerId: "1234567890", loginCustomerId: "42", conversionActions: { lead: "customers/1234567890/conversionActions/555" } });
    assert.deepEqual(dm({ traits: { email: "a@example.com" } }, withLogin).destination, { operatingAccount: { accountType: "GOOGLE_ADS", accountId: "1234567890" }, loginAccount: { accountType: "GOOGLE_ADS", accountId: "42" }, productDestinationId: "555" });
    assert.equal(dm({ traits: { email: "a@example.com" } }).destination.loginAccount, undefined);
  });
  it("config: a customer id with dashes is refused", () => assert.throws(() => googleAdsDataManagerAdapter.configSchema.parse({ customerId: "123-456-7890", conversionActions: {} })));
});

describe("groupKey", () => {
  it("events for one conversion action share a key; another action gets another (destinations are request-level)", () => {
    const a = mapped({ event_name: "lead", traits: { email: "a@example.com" } });
    const b = mapped({ event_name: "lead", traits: { email: "b@example.com" } }, "evt_2");
    const c = mapped({ event_name: "purchase", traits: { email: "a@example.com" }, properties: { order_id: "9", currency: "USD", value_minor: 1 } }, "evt_3");
    assert.equal(googleAdsDataManagerAdapter.groupKey!(a), googleAdsDataManagerAdapter.groupKey!(b));
    assert.notEqual(googleAdsDataManagerAdapter.groupKey!(a), googleAdsDataManagerAdapter.groupKey!(c));
  });
});

describe("send", () => {
  const lead = (email: string, id: string) => mapped({ traits: { email }, properties: { order_id: id } }, `evt_${id}`);

  it("the request is one POST to events:ingest with a bearer token, HEX encoding and no developer-token or login-customer-id header", async () => {
    const { fetch, requests } = recordingFetch([TOKEN, { status: 200, body: { requestId: "r-1" } }]);
    await googleAdsDataManagerAdapter.send([lead("a@example.com", "1")], ctx(fetch));
    assert.equal(requests.length, 2);
    const ingest = requests[1]!;
    assert.equal(ingest.url, "https://datamanager.googleapis.com/v1/events:ingest");
    assert.equal(ingest.headers.authorization, "Bearer ya29.unit-token");
    assert.equal(ingest.headers["developer-token"], undefined);
    assert.equal(ingest.headers["login-customer-id"], undefined);
    assert.equal((JSON.parse(ingest.bodyText) as { encoding: string }).encoding, "HEX");
  });
  it("a violation on a merged event drops every item that shares its transactionId, and retries the others", async () => {
    const batch = [lead("a@example.com", "dup"), lead("b@example.com", "dup"), lead("c@example.com", "other")].map((m, i) => ({ ...m, eventId: `evt_${i}` }));
    const { fetch, requests } = recordingFetch([TOKEN, { status: 400, body: { error: { code: 400, status: "INVALID_ARGUMENT", details: [{ "@type": "type.googleapis.com/google.rpc.BadRequest", fieldViolations: [{ field: "events[0].user_data", reason: "INVALID_HEX_ENCODING" }] }] } } }]);
    const result = await googleAdsDataManagerAdapter.send(batch, ctx(fetch));
    assert.equal((JSON.parse(requests[1]!.bodyText) as { events: unknown[] }).events.length, 2, "same transactionId, one event");
    assert.deepEqual(result.outcomes.map((o) => (o.ok ? "ok" : classify(o.error))), ["drop", "drop", "retry"]);
  });
  it("a violation index past the last event is ignored and the whole request fails alike", async () => {
    const { fetch } = recordingFetch([TOKEN, { status: 400, body: { error: { code: 400, status: "INVALID_ARGUMENT", details: [{ "@type": "type.googleapis.com/google.rpc.BadRequest", fieldViolations: [{ field: "events.events[9]", reason: "INVALID_EVENT" }] }] } } }]);
    const result = await googleAdsDataManagerAdapter.send([lead("a@example.com", "1"), lead("b@example.com", "2")], ctx(fetch));
    assert.deepEqual(result.outcomes.map((o) => (o.ok ? "ok" : classify(o.error))), ["drop", "drop"]);
  });
  it("a network failure at the ingest call retries", async () => {
    let calls = 0;
    const flaky = (async (input: string | URL | Request, init?: RequestInit) => {
      if (calls++ === 0) return new Response(JSON.stringify(TOKEN.body), { status: 200 });
      void input; void init;
      throw new TypeError("fetch failed");
    }) as typeof fetch;
    const result = await googleAdsDataManagerAdapter.send([lead("a@example.com", "1")], ctx(flaky));
    assert.equal(!result.outcomes[0]!.ok && classify(result.outcomes[0]!.error), "retry");
  });
  it("retryAfterMs: a daily quota and a new conversion action wait long, a per-minute quota and a Retry-After header follow the vendor", async () => {
    const run = async (status: number, body: unknown, headers?: Record<string, string>) => {
      const { fetch } = recordingFetch([TOKEN, { status, body, headers }]);
      const r = await googleAdsDataManagerAdapter.send([lead("a@example.com", "1")], ctx(fetch));
      return !r.outcomes[0]!.ok ? r.outcomes[0]!.error.retryAfterMs : undefined;
    };
    const quota = (limit: string) => ({ error: { code: 429, status: "RESOURCE_EXHAUSTED", details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "RATE_LIMIT_EXCEEDED", metadata: { quota_limit: limit } }] } });
    assert.equal(await run(429, quota("IngestionMutateRequestsPerDayPerProject")), 6 * 3_600_000);
    assert.equal(await run(429, quota("IngestionMutateRequestsPerMinutePerProject")), undefined);
    assert.equal(await run(429, quota("IngestionMutateRequestsPerMinutePerProject"), { "retry-after": "30" }), 30_000);
    assert.equal(await run(400, { error: { code: 400, status: "INVALID_ARGUMENT", details: [{ "@type": "type.googleapis.com/google.rpc.BadRequest", fieldViolations: [{ field: "destinations[0]", reason: "CONVERSION_ACTION_TOO_RECENTLY_CREATED" }] }] } }), 3 * 3_600_000);
  });
  it("a 2xx with no body at all is accepted", async () => {
    const { fetch } = recordingFetch([TOKEN, { status: 200 }]);
    const result = await googleAdsDataManagerAdapter.send([lead("a@example.com", "1")], ctx(fetch));
    assert.equal(result.outcomes[0]!.ok, true);
  });
});

describe("no personal data or secrets in logs or errors", () => {
  const email = "Jane.Private@example.com";
  const gclid = "EAIaIQobChMI-secret-click-77";
  const phone = "+1 415 555 0199";
  const echo = (text: string) => ({ error: { code: 400, status: "INVALID_ARGUMENT", message: text, details: [{ "@type": "type.googleapis.com/google.rpc.BadRequest", fieldViolations: [{ field: "events.events[0].user_data", reason: "INVALID_HEX_ENCODING", description: text }] }] } });
  for (const [label, responses] of [
    ["a violation that echoes the click id, order id and hashes", (text: string): RecordedResponse[] => [TOKEN, { status: 400, body: echo(text) }]],
    ["a token endpoint echo in the error code", (): RecordedResponse[] => [{ status: 400, body: { error: CREDENTIALS.refresh_token } }]],
    ["a token in a warning", (): RecordedResponse[] => [TOKEN, { status: 200, body: { fieldWarnings: [{ reason: "ya29.unit-token" }] } }]],
    ["a token in an RPC status", (): RecordedResponse[] => [TOKEN, { status: 403, body: { error: { status: "ya29.unit-token" } } }]],
    ["a token endpoint failure", (): RecordedResponse[] => [{ status: 400, body: { error: "invalid_grant", error_description: `bad ${CREDENTIALS.refresh_token}` } }]],
  ] as const) {
    it(label, async () => {
      const m = mapped({ event_name: "purchase", traits: { email, phone, first_name: "Jane", last_name: "Private", country: "US", postal_code: "94045" }, context: { click_ids: { gclid } }, properties: { order_id: "ord-secret-9", currency: "USD", value_minor: 100 } });
      const d = (m.item as DataManagerItem).event;
      const hashes = d.userData!.userIdentifiers.flatMap((u) => ("address" in u ? [u.address.givenName] : Object.values(u)));
      const { fetch } = recordingFetch(responses(`${gclid} ord-secret-9 ${hashes.join(" ")} ya29.unit-token`));
      const result = await googleAdsDataManagerAdapter.send([m], ctx(fetch));
      const logged = JSON.stringify(result);
      for (const secret of [gclid, "ord-secret-9", ...hashes, email, email.toLowerCase(), phone, "+14155550199", "ya29.unit-token", ...Object.values(CREDENTIALS)]) assert.ok(!logged.includes(secret), `"${secret}" reached the log or an error`);
    });
  }
});

describe("classify", () => {
  const table: [DeliveryError, string][] = [
    [{ message: "x", network: true }, "retry"],
    [{ message: "x", status: 401 }, "reauth"],
    [{ message: "x", status: 403 }, "reauth"],
    [{ message: "x", status: 429 }, "retry"],
    [{ message: "x", status: 503 }, "retry"],
    [{ message: "x", status: 400 }, "drop"],
    [{ message: "x", status: 400, code: "INVALID_SHA256_FORMAT" }, "drop"],
    [{ message: "x", status: 400, code: "EVENT_TIME_INVALID" }, "drop"],
    [{ message: "x", status: 400, code: "INVALID_AD_IDENTIFIER_FOR_ACCOUNT" }, "drop"],
    [{ message: "x", status: 400, code: "NOT_ALLOWLISTED" }, "reauth"],
    [{ message: "x", status: 403, code: "SERVICE_DISABLED" }, "reauth"],
    [{ message: "x", status: 403, code: "PERMISSION_DENIED" }, "reauth"],
    [{ message: "x", status: 400, code: "INVALID_DESTINATION" }, "reauth"],
    [{ message: "x", status: 400, code: "INVALID_CONVERSION_ACTION_TYPE" }, "reauth"],
    [{ message: "x", status: 400, code: "TERMS_AND_CONDITIONS_NOT_SIGNED" }, "reauth"],
    [{ message: "x", status: 429, code: "RATE_LIMIT_EXCEEDED" }, "retry"],
    [{ message: "x", status: 429, code: "RESOURCE_EXHAUSTED" }, "retry"],
    [{ message: "x", status: 503, code: "UNAVAILABLE" }, "retry"],
    [{ message: "x", status: 400, code: "CONVERSION_ACTION_TOO_RECENTLY_CREATED" }, "retry"],
    [{ message: "x", status: 400, code: "BATCH_REJECTED" }, "retry"],
    [{ message: "x", status: 400, code: "invalid_grant" }, "reauth"],
  ];
  for (const [error, want] of table) it(`${error.code ?? error.status ?? "network"} -> ${want}`, () => assert.equal(classify(error), want));
});
