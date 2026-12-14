import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sha256Hex } from "@archwayai/connections-sdk";
import type { DeliveryError, MappedItem } from "@archwayai/connections-sdk";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import { metaAdapter, MetaConfig } from "./index.ts";
import type { MetaServerEvent } from "./index.ts";
import * as norm from "./normalize.ts";

const FIXTURES = new URL("../../fixtures/meta/", import.meta.url).pathname;
const NOW = new Date("2026-12-06T12:00:00Z");
const config = MetaConfig.parse({ pixelId: "1234567890" });

describe("meta contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) it(file, () => runContractCase(metaAdapter, c));
});

function mapOne(raw: Record<string, unknown>, cfg = config, now = NOW) {
  const r = parseEvent({ occurred_at: "2026-12-06T11:59:00Z", ...raw }, { consent: { scope: "marketing" }, now });
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  const m = metaAdapter.map(r.event, { config: cfg, testMode: false, now });
  return { event: r.event, m };
}

// Rules and expected hashes: https://developers.facebook.com/documentation/ads-commerce/conversions-api/parameters/customer-information-parameters (read 2026-12-06).
describe("customer information normalisation (Meta's published examples)", () => {
  const h = (raw: string, f: (v: string) => string | undefined) => norm.hashed(raw, f);
  it("em: trim and lower-case; John_Smith@gmail.com hashes to Meta's 62a14e44...", () => {
    assert.equal(h(" John_Smith@gmail.com ", norm.email), "62a14e44f765419d10fea99367361a727c12365e2520f32218d505ed9aa0f62f");
    assert.equal(norm.email("not-an-email"), undefined);
  });
  it("ph: symbols and letters removed, country code kept; +1 (650) 555-1212 hashes to Meta's e323ec62...", () => {
    assert.equal(h("+1 (650) 555-1212", norm.phone), "e323ec626319ca94ee8bff2e4c87cf613be6ea19919ed1364124e16807ab3176");
    assert.equal(norm.phone("0044 20 7946 0958"), "442079460958");
    // Without a + or 00 the country code comes from the region (the event's country, else the shop's); with none the number is left out, not guessed.
    assert.equal(norm.phone("(650)555-1212", "US"), "16505551212");
    assert.equal(norm.phone("(650)555-1212"), undefined);
    assert.equal(norm.phone("123"), undefined);
  });
  it("ph, review H3: UK (0), Italian 0, a national number that starts with the calling-code digits, US", () => {
    assert.equal(norm.phone("+44 (0)20 7946 0958"), "442079460958");
    assert.equal(norm.phone("020 7946 0958", "GB"), "442079460958");
    assert.equal(norm.phone("06 6988 2209", "IT"), "390669882209");
    assert.equal(norm.phone("393 123 4567", "IT"), "393931234567");
    assert.equal(h("(650)555-1212", (v) => norm.phone(v, "US")), "e323ec626319ca94ee8bff2e4c87cf613be6ea19919ed1364124e16807ab3176");
  });
  it("st, review Lows: a US state is its 2-letter code in lower case, however it is written; elsewhere lower case without punctuation or spaces", () => {
    assert.equal(norm.state("California", "us"), "ca");
    assert.equal(norm.state("CA", "us"), "ca");
    assert.equal(norm.state("N.Y.", "us"), "ny");
    assert.equal(norm.state("New York", "us"), "ny");
    assert.equal(norm.state("District of Columbia", "us"), "dc");
    assert.equal(norm.state("Île-de-France", "fr"), "îledefrance");
    assert.equal(norm.state("Georgia", "ge"), "georgia", "outside the US a full name is not a US code");
    assert.equal(h("California", (v) => norm.state(v, "us")), h("CA", norm.place));
  });
  it("zp, review Lows: a US ZIP+4 keeps five digits however it is written, and the shop's country applies when the event names none", () => {
    assert.equal(norm.zip("94035-1234", "us"), "94035");
    assert.equal(norm.zip("94035 1234", undefined), "94035");
    assert.equal(norm.zip("940351234", "us"), "94035");
    assert.equal(norm.zip("M1 1AE", "gb"), "m11ae");
    assert.equal(norm.zip("75018", "fr"), "75018");
  });
  it("fn/ln: lower-case, no punctuation, UTF-8 kept; Mary, 정 and Valéry match Meta's hashes, also from decomposed input", () => {
    assert.equal(h("Mary", norm.name), "6915771be1c5aa0c886870b6951b03d7eafc121fea0e80a5ea83beb7c449f4ec");
    assert.equal(h("정", norm.name), "8fa8cd9c440be61d0151429310034083132b35975c4bea67fdd74158eb51db14");
    assert.equal(h("Valéry", norm.name), "08e1996b5dd49e62a4b4c010d44e4345592a863bb9f8e3976219bac29417149c");
    assert.equal(h("Valéry", norm.name), "08e1996b5dd49e62a4b4c010d44e4345592a863bb9f8e3976219bac29417149c");
    assert.equal(norm.name("O'Brien."), "obrien");
  });
  it("ct/st: lower-case with no spaces or punctuation (Meta: newyork); a US state code becomes its lower-case form", () => {
    assert.equal(norm.place("New York"), "newyork");
    assert.equal(norm.place(" CA "), "ca");
  });
  it("zp: no spaces or dash, first 5 digits for the US; UK M1 1AE becomes Meta's m11ae", () => {
    assert.equal(norm.zip("M1 1AE", "gb"), "m11ae");
    assert.equal(norm.zip("94035-1234", undefined), "94035");
    assert.equal(norm.zip("940351234", "us"), "94035");
    assert.equal(norm.zip("00-950", "pl"), "00950");
  });
  it("country: ISO alpha-2 lower-case; US hashes to Meta's 79adb2a2...; a country name is left out", () => {
    assert.equal(h("US", norm.country), "79adb2a2fce5c6ba215fe5f27f532d4e7edbac4b6a5e09e1ef3a08084a904621");
    assert.equal(norm.country("United States"), undefined);
  });
  it("db: YYYYMMDD; Meta's 2/16/1997 hashes to 01acdbf6...; impossible dates are left out", () => {
    assert.equal(h("2/16/1997", (v) => norm.birthdate(v, NOW)), "01acdbf6ec7b4f478a225f1a246e5d6767eeab1a7ffa17f025265b5b94f40f0c");
    assert.equal(norm.birthdate("1997-02-16", NOW), "19970216");
    assert.equal(norm.birthdate("1997-13-01", NOW), undefined);
    assert.equal(norm.birthdate("1850-01-01", NOW), undefined);
  });
  it("ge: the initial f or m; anything else is left out", () => {
    assert.equal(norm.gender("Female"), "f");
    assert.equal(norm.gender("M"), "m");
    assert.equal(norm.gender("x"), undefined);
  });
  it("a value that is already a SHA-256 digest is not hashed twice", () => {
    const digest = sha256Hex("john_smith@gmail.com");
    assert.equal(h(digest.toUpperCase(), norm.email), digest);
  });
  it("external_id: hashed user id, else hashed instance id (trim and lower-case, as Meta's Business SDK)", () => {
    const withUser = mapOne({ event_id: "evt_x_000001", event_name: "page_view", identity: { instance_id: "CID_1", user_id: "42" }, context: { page_url: "https://a.example/", user_agent: "ua" } });
    assert.equal(withUser.m.kind, "item");
    assert.deepEqual(((withUser.m as { item: MetaServerEvent }).item).user_data.external_id, [sha256Hex("42")]);
    const anon = mapOne({ event_id: "evt_x_000002", event_name: "page_view", identity: { instance_id: "CID_1" }, context: { page_url: "https://a.example/", user_agent: "ua" } });
    assert.deepEqual(((anon.m as { item: MetaServerEvent }).item).user_data.external_id, [sha256Hex("cid_1")]);
  });
});

describe("map rules", () => {
  const ua = { page_url: "https://a.example/", user_agent: "ua" };
  it("fbc: an fbclid click id builds fb.1.<occurred_at ms>.<fbclid>; an existing _fbc cookie value wins (fbp-and-fbc page)", () => {
    const built = mapOne({ event_id: "evt_fbc_0001", event_name: "page_view", context: { ...ua, click_ids: { fbclid: "AbC123" } } });
    assert.equal((built.m as { item: MetaServerEvent }).item.user_data.fbc, `fb.1.${Date.parse("2026-12-06T11:59:00Z")}.AbC123`);
    const cookie = mapOne({ event_id: "evt_fbc_0002", event_name: "page_view", context: { ...ua, page_url: "https://a.example/?fbclid=Other", click_ids: { fbc: "fb.1.1554763741205.AbC123" } } });
    assert.equal((cookie.m as { item: MetaServerEvent }).item.user_data.fbc, "fb.1.1554763741205.AbC123");
  });
  it("skips user_data below Meta's baseline for matching (best-practices: subsets of db+client_user_agent, ct+country+st+zp+ge+client_user_agent, fn+ge, ln+ge)", () => {
    for (const traits of [{}, { birthdate: "1997-02-16" }, { city: "Menlo Park", region: "CA", country: "US", gender: "m" }]) {
      const { m } = mapOne({ event_id: "evt_base_001", event_name: "page_view", traits, context: ua });
      assert.equal(m.kind, "skip", JSON.stringify(traits));
      assert.match((m as { reason: string }).reason, /baseline/);
    }
    const lean = mapOne({ event_id: "evt_base_002", event_name: "lead", properties: {}, context: { ...ua, ip: "203.0.113.9" } });
    assert.equal(lean.m.kind, "item");
  });
});

describe("money (custom_data.value is in major units)", () => {
  for (const [currency, minor, major] of [["USD", 12345, 123.45], ["JPY", 1000, 1000], ["KWD", 1234, 1.234]] as const) {
    it(`${minor} ${currency} minor units -> ${major}`, () => {
      const { m } = mapOne({ event_id: `evt_m_${currency}01`, event_name: "lead", context: { page_url: "https://a.example/", user_agent: "ua", ip: "203.0.113.9" }, properties: { currency, value_minor: minor } });
      assert.equal(m.kind, "item");
      assert.equal((m as { item: MetaServerEvent }).item.custom_data?.value, major);
    });
  }
});

describe("classify (Graph and Marketing API error codes)", () => {
  const table: [Partial<DeliveryError>, string][] = [
    [{ code: "190/463", status: 400 }, "reauth"],
    [{ code: "190", status: 401 }, "reauth"],
    [{ code: "102" }, "reauth"],
    [{ code: "10", status: 403 }, "reauth"],
    [{ code: "200" }, "reauth"],
    [{ code: "294" }, "reauth"],
    [{ code: "100/33", status: 400 }, "reauth"],
    [{ code: "OAuthException", status: 400 }, "reauth"],
    [{ code: "100", status: 400 }, "drop"],
    [{ code: "100/2804003", status: 400 }, "drop"],
    [{ code: "1", status: 500 }, "retry"],
    [{ code: "2", status: 500 }, "retry"],
    [{ code: "4", status: 400 }, "retry"],
    [{ code: "17/2446079", status: 400 }, "retry"],
    [{ code: "32" }, "retry"],
    [{ code: "341" }, "retry"],
    [{ code: "368" }, "retry"],
    [{ code: "613/1487742", status: 400 }, "retry"],
    [{ code: "80004", status: 400 }, "retry"],
    [{ code: "test_event_code_missing" }, "drop"],
    [{ code: "event_time_too_old" }, "drop"],
    [{ status: 503 }, "retry"],
    [{ status: 422 }, "drop"],
    [{ network: true }, "retry"],
  ];
  for (const [error, want] of table) it(`${JSON.stringify(error)} -> ${want}`, () => assert.equal(metaAdapter.classify({ message: "x", ...error }), want));
});

describe("send", () => {
  const ctx = (fetch: typeof globalThis.fetch, now = NOW) => ({ config, credentials: { access_token: "EAAsecretToken123" }, testMode: false, fetch, now });
  const item = (eventTime: number, actionSource: MetaServerEvent["action_source"] = "website"): MappedItem => ({
    eventId: `evt_${eventTime}`,
    vendorEventName: "PageView",
    matchInputs: [],
    item: { event_name: "PageView", event_time: eventTime, event_id: `evt_${eventTime}`, action_source: actionSource, event_source_url: "https://a.example/", user_data: { client_user_agent: "ua" } } satisfies MetaServerEvent,
  });

  it("fails an item that aged past 7 days in the queue and sends the rest (one stale event_time fails the whole request)", async () => {
    const nowS = NOW.getTime() / 1000;
    const rec = recordingFetch([{ status: 200, body: { events_received: 1, messages: [], fbtrace_id: "x" } }]);
    const r = await metaAdapter.send([item(nowS - 8 * 86400), item(nowS - 60)], ctx(rec.fetch));
    assert.equal(rec.requests.length, 1);
    assert.equal((JSON.parse(rec.requests[0]!.bodyText) as { data: unknown[] }).data.length, 1);
    assert.equal(r.outcomes[0]!.ok, false);
    assert.equal(!r.outcomes[0]!.ok && metaAdapter.classify(r.outcomes[0]!.error), "drop");
    assert.deepEqual(r.outcomes[1], { ok: true });
  });

  it("allows physical_store events up to 62 days old", async () => {
    const nowS = NOW.getTime() / 1000;
    const rec = recordingFetch([{ status: 200, body: { events_received: 1 } }]);
    const r = await metaAdapter.send([item(nowS - 30 * 86400, "physical_store")], ctx(rec.fetch));
    assert.equal(rec.requests.length, 1);
    assert.deepEqual(r.outcomes, [{ ok: true }]);
  });

  it("a request that never answers fails every item as retry, without the token in the message", async () => {
    const failing = (async () => { throw new TypeError("fetch failed for https://graph.facebook.com/?access_token=EAAsecretToken123"); }) as typeof fetch;
    const r = await metaAdapter.send([item(NOW.getTime() / 1000 - 60)], ctx(failing));
    assert.equal(r.outcomes[0]!.ok, false);
    const err = !r.outcomes[0]!.ok ? r.outcomes[0]!.error : undefined;
    assert.equal(metaAdapter.classify(err!), "retry");
    assert.ok(!err!.message.includes("EAAsecretToken123"));
  });
});

describe("no raw personal data or token in logs or errors", () => {
  it("a failed send keeps email, phone, ip, user agent and token out of http[] and error messages", async () => {
    const email = "Jane.Doe@Example.com";
    const phone = "+44 20 7946 0958";
    const ip = "198.51.100.23";
    const ua = "Mozilla/5.0 LeakCheck/1.0";
    const token = "EAAleakCheckToken987";
    const { event, m } = mapOne({ event_id: "evt_leak_0001", event_name: "lead", traits: { email, phone, first_name: "Jane" }, context: { page_url: "https://a.example/form", user_agent: ua, ip } });
    assert.equal(m.kind, "item");
    if (m.kind !== "item") return;
    const body = JSON.stringify(m.item);
    for (const raw of [email, email.toLowerCase(), phone, "442079460958"]) assert.ok(!body.includes(raw), `raw ${raw} must not reach the request body`);
    // Meta's error text echoes values it rejects; the adapter must not pass them on.
    const echo = { error: { message: `Invalid parameter: client_ip_address ${ip}, client_user_agent ${ua}, token ${token}`, type: "OAuthException", code: 100, error_user_title: `Bad IP ${ip}`, fbtrace_id: "AbC" } };
    const rec = recordingFetch([{ status: 400, body: echo }]);
    const r = await metaAdapter.send([{ eventId: event.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName }], { config, credentials: { access_token: token }, testMode: false, fetch: rec.fetch, now: NOW });
    const logged = JSON.stringify(r.http) + JSON.stringify(r.outcomes);
    for (const secret of [email, email.toLowerCase(), phone, "442079460958", ip, ua, token]) assert.ok(!logged.includes(secret), `${secret} leaked into the log or an error`);
    assert.equal(!r.outcomes[0]!.ok && metaAdapter.classify(r.outcomes[0]!.error), "drop");
  });
});
