import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { sha256Hex } from "@archwayai/connections-sdk";
import type { DeliveryError, MappedItem } from "@archwayai/connections-sdk";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import { normalizeRedditEmail, normalizeRedditPhone, redditAdsAdapter, RedditAdsConfig } from "./index.ts";
import type { RedditConversionEvent } from "./index.ts";

const FIXTURES = new URL("../../fixtures/reddit_ads/", import.meta.url).pathname;
const NOW = new Date("2026-12-06T12:00:00Z");
const config = RedditAdsConfig.parse({ pixelId: "a2_archway123" });

describe("reddit_ads contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) it(file, () => runContractCase(redditAdsAdapter, c));
});

function mapOne(raw: Record<string, unknown>, cfg = config, now = NOW) {
  const r = parseEvent({ occurred_at: "2026-12-06T11:59:00Z", ...raw }, { consent: { scope: "marketing" }, now });
  assert.ok(r.ok, JSON.stringify(!r.ok && r.issues));
  const m = redditAdsAdapter.map(r.event, { config: cfg, testMode: false, now });
  return { event: r.event, m };
}

describe("Reddit normalization (official published examples)", () => {
  it("email: lowercases, removes +alias and dots from local part on all domains (Al.ice$+Apple@Example.Com -> 798730f4...)", () => {
    assert.equal(normalizeRedditEmail(" Al.ice$+Apple@Example.Com "), "alice$@example.com");
    assert.equal(sha256Hex(normalizeRedditEmail("Al.ice$+Apple@Example.Com")!), "798730f4ebe7e5e3faadc1745101ebc181574ef65ae5127213a617d8ca209fa1");
    assert.equal(normalizeRedditEmail("not-an-email"), undefined);
    assert.equal(normalizeRedditEmail("..+tag@example.com"), undefined);
  });

  it("phone: E.164 with leading + (+1 (555) 444-1234 -> e5b124c5...)", () => {
    assert.equal(normalizeRedditPhone("+1 (555) 444-1234"), "+15554441234");
    assert.equal(sha256Hex(normalizeRedditPhone("+1 (555) 444-1234")!), "e5b124c58580eb16bd959b8d0cac12b12c952e2ceae0203d416cff94f10b994a");
    assert.equal(normalizeRedditPhone("(555) 444-1234", "US"), "+15554441234");
    assert.equal(normalizeRedditPhone("(555) 444-1234"), undefined);
  });
});

describe("reddit_ads map rules", () => {
  it("maps standard events, custom eventMap overrides, and null skips", () => {
    const lead = mapOne({ event_id: "evt_rdt_0001", event_name: "lead", context: { ip: "192.0.2.1" } });
    assert.equal(lead.m.kind, "item");
    if (lead.m.kind === "item") {
      assert.equal(lead.m.vendorEventName, "LEAD");
      assert.deepEqual((lead.m.item as RedditConversionEvent).type, { tracking_type: "LEAD" });
    }

    const customCfg = RedditAdsConfig.parse({
      pixelId: "a2_archway123",
      eventMap: { page_view: null, waitlist_joined: "EarlyAccessSignup", promo_click: "CUSTOM:PromoClick" },
    });
    const skipped = mapOne({ event_id: "evt_rdt_0002", event_name: "page_view", context: { ip: "192.0.2.1" } }, customCfg);
    assert.equal(skipped.m.kind, "skip");

    const custom1 = mapOne({ event_id: "evt_rdt_0003", event_name: "waitlist_joined", context: { ip: "192.0.2.1" } }, customCfg);
    assert.equal(custom1.m.kind, "item");
    if (custom1.m.kind === "item") {
      assert.equal(custom1.m.vendorEventName, "CUSTOM:EarlyAccessSignup");
      assert.deepEqual((custom1.m.item as RedditConversionEvent).type, { tracking_type: "CUSTOM", custom_event_name: "EarlyAccessSignup" });
    }

    const custom2 = mapOne({ event_id: "evt_rdt_0004", event_name: "promo_click", context: { ip: "192.0.2.1" } }, customCfg);
    assert.equal(custom2.m.kind, "item");
    if (custom2.m.kind === "item") {
      assert.deepEqual((custom2.m.item as RedditConversionEvent).type, { tracking_type: "CUSTOM", custom_event_name: "PromoClick" });
    }
  });

  it("skips when no match signal is present (user_agent alone is insufficient)", () => {
    const { m } = mapOne({ event_id: "evt_rdt_0005", event_name: "lead", context: { page_url: "https://a.example/", user_agent: "Mozilla/5.0" } });
    assert.equal(m.kind, "skip");
    if (m.kind === "skip") assert.match(m.reason, /match/i);
  });

  it("omits hashed PII when consent.ad_user_data is denied but still sends click_id", () => {
    const r = parseEvent(
      {
        event_id: "evt_rdt_0006",
        event_name: "lead",
        occurred_at: "2026-12-06T11:59:00Z",
        traits: { email: "alice@example.com", phone: "+15554441234" },
        context: { page_url: "https://a.example/?rdt_cid=abc123", ip: "192.0.2.1", click_ids: { rdt_cid: "abc123" } },
        consent: { scope: "marketing", ad_user_data: "denied", ad_personalization: "denied" },
      },
      { now: NOW },
    );
    assert.ok(r.ok);
    const m = redditAdsAdapter.map(r.event, { config, testMode: false, now: NOW });
    assert.equal(m.kind, "item");
    if (m.kind === "item") {
      const ev = m.item as RedditConversionEvent;
      assert.equal(ev.click_id, "abc123");
      assert.equal(ev.user?.email, undefined);
      assert.equal(ev.user?.phone_number, undefined);
    }
  });
});

describe("reddit_ads send & classify", () => {
  const sampleItem = (): MappedItem => ({
    eventId: "evt_rdt_send_1",
    vendorEventName: "LEAD",
    matchInputs: ["click_id"],
    item: {
      click_id: "3184742045291813272",
      event_at: Date.parse("2026-12-06T11:59:00Z"),
      action_source: "WEBSITE",
      type: { tracking_type: "LEAD" },
      metadata: { conversion_id: "evt_rdt_send_1" },
    } satisfies RedditConversionEvent,
  });

  it("fails with test_id_missing (drop) when testMode is enabled without config.testId", async () => {
    const rec = recordingFetch([]);
    const res = await redditAdsAdapter.send([sampleItem()], {
      config,
      credentials: { access_token: "rdt_secret_123" },
      testMode: true,
      fetch: rec.fetch,
      now: NOW,
    });
    assert.equal(rec.requests.length, 0);
    assert.equal(res.outcomes[0]?.ok, false);
    if (!res.outcomes[0]?.ok) {
      assert.equal(res.outcomes[0]!.error.code, "test_id_missing");
      assert.equal(redditAdsAdapter.classify(res.outcomes[0]!.error), "drop");
    }
  });

  it("scrubs token, click_id, ip, and user_agent from error logs and classifies HTTP statuses", async () => {
    const token = "rdt_super_secret_token_999";
    const clickId = "3184742045291813272";
    const ip = "198.51.100.42";
    const ua = "Mozilla/5.0 LeakTest";
    const rec = recordingFetch([
      { status: 400, body: { error: { code: 400, message: `Bad click ${clickId} ip ${ip} ua ${ua} token ${token}` } } },
    ]);
    const item: MappedItem = {
      eventId: "evt_rdt_leak_1",
      vendorEventName: "LEAD",
      matchInputs: ["click_id", "ip_address", "user_agent"],
      item: {
        click_id: clickId,
        event_at: Date.parse("2026-12-06T11:59:00Z"),
        action_source: "WEBSITE",
        type: { tracking_type: "LEAD" },
        metadata: { conversion_id: "evt_rdt_leak_1" },
        user: { ip_address: ip, user_agent: ua },
      } satisfies RedditConversionEvent,
    };
    const res = await redditAdsAdapter.send([item], {
      config,
      credentials: { access_token: token },
      testMode: false,
      fetch: rec.fetch,
      now: NOW,
    });
    const dumped = JSON.stringify(res.http) + JSON.stringify(res.outcomes);
    for (const secret of [token, clickId, ip, ua]) {
      assert.ok(!dumped.includes(secret), `${secret} leaked into logs or outcomes`);
    }
    assert.equal(!res.outcomes[0]?.ok && redditAdsAdapter.classify(res.outcomes[0]!.error), "drop");
  });

  const classifyTable: [Partial<DeliveryError>, string][] = [
    [{ status: 401 }, "reauth"],
    [{ status: 403 }, "reauth"],
    [{ status: 429 }, "retry"],
    [{ status: 500 }, "retry"],
    [{ status: 503 }, "retry"],
    [{ status: 400 }, "drop"],
    [{ status: 404 }, "drop"],
    [{ code: "test_id_missing" }, "drop"],
    [{ network: true }, "retry"],
  ];
  for (const [error, want] of classifyTable) {
    it(`classify ${JSON.stringify(error)} -> ${want}`, () => {
      assert.equal(redditAdsAdapter.classify({ message: "x", ...error }), want);
    });
  }
});
