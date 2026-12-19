import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sha256Hex } from "@archwayai/connections-sdk";
import type { DeliveryError, MappedItem } from "@archwayai/connections-sdk";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import { normalizeXEmail, normalizeXPhone, xAdsAdapter, XAdsConfig } from "./index.ts";
import type { XConversion } from "./index.ts";

const FIXTURES = new URL("../../fixtures/x_ads/", import.meta.url).pathname;
const NOW = new Date("2026-12-06T12:00:00Z");
const config = XAdsConfig.parse({
  pixelId: "o72ky",
  eventIds: {
    purchase: "tw-o72ky-purch",
    purchase_observed: "tw-o72ky-purch",
    lead: "tw-o72ky-lead",
    sign_up: "tw-o72ky-signup",
    refund: "tw-o72ky-refund",
  },
});

describe("x_ads contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) it(file, () => runContractCase(xAdsAdapter, c));
});

function mapOne(raw: Record<string, unknown>, cfg = config, now = NOW) {
  const r = parseEvent({ occurred_at: "2026-12-06T11:59:00Z", ...raw }, { consent: { scope: "marketing" }, now });
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  const m = xAdsAdapter.map(r.event, { config: cfg, testMode: false, now });
  return { event: r.event, m };
}

describe("X Ads normalization (official docs.x.com vectors)", () => {
  it("email: trim and lowercase; test@x.com hashes cleanly (SHA-256)", () => {
    assert.equal(normalizeXEmail(" Test@X.com "), "test@x.com");
    assert.equal(sha256Hex(normalizeXEmail("test@x.com")!), "5806dc6b2f04fb728708a8f7b81c14edcd4fba36f77914cf0c9368d9a3a25f76");
    assert.equal(normalizeXEmail("not-an-email"), undefined);
  });

  it("phone: E.164 with +; +11234567890 hashes to X's published 1fa6b8d9...", () => {
    assert.equal(normalizeXPhone("+11234567890"), "+11234567890");
    assert.equal(sha256Hex(normalizeXPhone("+11234567890")!), "1fa6b8d986d9b9cd01bf36951815158bbde9f520c0567c835dfe34783d0a4231");
    assert.equal(normalizeXPhone("(650) 555-1212", "US"), "+16505551212");
    assert.equal(normalizeXPhone("(650) 555-1212"), undefined);
  });
});

describe("x_ads map rules", () => {
  it("extracts twclid from page_url when click_ids.twclid is absent", () => {
    const { m } = mapOne({
      event_id: "evt_x_0001",
      event_name: "lead",
      context: { page_url: "https://www.archwayai.com/early-access?twclid=tw_from_url_123" },
    });
    assert.equal(m.kind, "item");
    if (m.kind === "item") {
      const conv = m.item as XConversion;
      assert.equal(conv.event_id, "tw-o72ky-lead");
      assert.equal(conv.conversion_id, "evt_x_0001");
      assert.deepEqual(conv.identifiers, [{ twclid: "tw_from_url_123" }]);
    }
  });

  it("skips IP-only or user_agent-only events (X requires a second identifier), accepts IP + user_agent together", () => {
    const ipOnly = mapOne({ event_id: "evt_x_0002", event_name: "lead", context: { ip: "203.0.113.7" } });
    assert.equal(ipOnly.m.kind, "skip");

    const uaOnly = mapOne({ event_id: "evt_x_0003", event_name: "lead", context: { user_agent: "Mozilla/5.0" } });
    assert.equal(uaOnly.m.kind, "skip");

    const both = mapOne({ event_id: "evt_x_0004", event_name: "lead", context: { ip: "203.0.113.7", user_agent: "Mozilla/5.0" } });
    assert.equal(both.m.kind, "item");
    if (both.m.kind === "item") {
      assert.deepEqual((both.m.item as XConversion).identifiers, [{ ip_address: "203.0.113.7", user_agent: "Mozilla/5.0" }]);
    }
  });

  it("respects eventMap null skips and skips unconfigured events", () => {
    const cfg = XAdsConfig.parse({
      pixelId: "o72ky",
      eventIds: { lead: "tw-o72ky-lead" },
      eventMap: { lead: null },
    });
    const skipped = mapOne({ event_id: "evt_x_0005", event_name: "lead", context: { click_ids: { twclid: "abc" } } }, cfg);
    assert.equal(skipped.m.kind, "skip");

    const unmapped = mapOne({ event_id: "evt_x_0006", event_name: "page_view", context: { click_ids: { twclid: "abc" } } }, config);
    assert.equal(unmapped.m.kind, "skip");
  });

  it("omits hashed PII when consent.ad_user_data is denied, keeping twclid", () => {
    const r = parseEvent(
      {
        event_id: "evt_x_0007",
        event_name: "lead",
        occurred_at: "2026-12-06T11:59:00Z",
        traits: { email: "test@x.com", phone: "+11234567890" },
        context: { click_ids: { twclid: "tw_cons_1" } },
        consent: { scope: "marketing", ad_user_data: "denied", ad_personalization: "denied" },
      },
      { now: NOW },
    );
    assert.ok(r.ok);
    const m = xAdsAdapter.map(r.event, { config, testMode: false, now: NOW });
    assert.equal(m.kind, "item");
    if (m.kind === "item") {
      assert.deepEqual((m.item as XConversion).identifiers, [{ twclid: "tw_cons_1" }]);
    }
  });
});

describe("x_ads send & classify", () => {
  const sampleItem = (): MappedItem => ({
    eventId: "evt_x_send_1",
    vendorEventName: "tw-o72ky-lead",
    matchInputs: ["twclid"],
    item: {
      event_id: "tw-o72ky-lead",
      conversion_time: "2026-12-06T11:59:00.000Z",
      conversion_id: "evt_x_send_1",
      identifiers: [{ twclid: "tw_click_999" }],
    } satisfies XConversion,
  });

  it("dry-runs in testMode without sending HTTP traffic (X has no test_event_code)", async () => {
    const rec = recordingFetch([]);
    const res = await xAdsAdapter.send([sampleItem()], {
      config,
      credentials: { access_token: "x_tok_123" },
      testMode: true,
      fetch: rec.fetch,
      now: NOW,
    });
    assert.equal(rec.requests.length, 0);
    assert.equal(res.dryRun, true);
    assert.deepEqual(res.outcomes, [{ ok: true }]);
  });

  it("scrubs pixel token, twclid, ip, and user_agent from error responses and parses X errors[]", async () => {
    const token = "x_super_secret_token_999";
    const twclid = "tw_click_leak_888";
    const ip = "198.51.100.77";
    const ua = "Mozilla/5.0 XLeakTest";
    const rec = recordingFetch([
      {
        status: 400,
        body: {
          errors: [{ code: "INVALID_PARAMETER", message: `Invalid twclid ${twclid} ip ${ip} ua ${ua} token ${token}`, parameter: "conversions" }],
        },
      },
    ]);
    const item: MappedItem = {
      eventId: "evt_x_leak_1",
      vendorEventName: "tw-o72ky-lead",
      matchInputs: ["twclid", "ip_address", "user_agent"],
      item: {
        event_id: "tw-o72ky-lead",
        conversion_time: "2026-12-06T11:59:00.000Z",
        conversion_id: "evt_x_leak_1",
        identifiers: [{ twclid }, { ip_address: ip, user_agent: ua }],
      } satisfies XConversion,
    };
    const res = await xAdsAdapter.send([item], {
      config,
      credentials: { access_token: token },
      testMode: false,
      fetch: rec.fetch,
      now: NOW,
    });
    const dumped = JSON.stringify(res.http) + JSON.stringify(res.outcomes);
    for (const secret of [token, twclid, ip, ua]) {
      assert.ok(!dumped.includes(secret), `${secret} leaked into logs or outcomes`);
    }
    assert.equal(!res.outcomes[0]?.ok && xAdsAdapter.classify(res.outcomes[0]!.error), "drop");
  });

  const classifyTable: [Partial<DeliveryError>, string][] = [
    [{ status: 401 }, "reauth"],
    [{ status: 403 }, "reauth"],
    [{ code: "UNAUTHORIZED_ACCESS", status: 400 }, "reauth"],
    [{ code: "INVALID_TOKEN", status: 400 }, "reauth"],
    [{ code: "EXPIRED_TOKEN", status: 400 }, "reauth"],
    [{ status: 429 }, "retry"],
    [{ code: "RATE_LIMIT_EXCEEDED", status: 429 }, "retry"],
    [{ code: "SERVICE_UNAVAILABLE", status: 503 }, "retry"],
    [{ status: 500 }, "retry"],
    [{ code: "INVALID_PARAMETER", status: 400 }, "drop"],
    [{ status: 400 }, "drop"],
    [{ status: 404 }, "drop"],
    [{ network: true }, "retry"],
  ];
  for (const [error, want] of classifyTable) {
    it(`classify ${JSON.stringify(error)} -> ${want}`, () => {
      assert.equal(xAdsAdapter.classify({ message: "x", ...error }), want);
    });
  }
});
