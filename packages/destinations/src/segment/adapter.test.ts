import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import { ADAPTERS, segmentAdapter as adapter } from "../index.ts";

const fixtures = fileURLToPath(new URL("../../fixtures/segment", import.meta.url));

const now = new Date("2026-12-16T02:00:00Z");

describe("Segment HTTP API forwarding", () => {
  it("is available as a marketing destination", () => {
    assert.equal(ADAPTERS.segment, adapter);
    assert.equal(adapter.type, "segment");
    assert.equal(adapter.category, "marketing");
    assert.deepEqual(adapter.credentialKeys, ["write_key"]);
  });

  for (const { case: c } of loadCases(fixtures)) {
    it(c.name, () => runContractCase(adapter, c));
  }

  const options = { targets: ["Amplitude", "Klaviyo"] };
  const base = {
    messageId: "fixture_msg_1", userId: "user1", anonymousId: "device1", type: "track",
    event: "test_message", consent: { scope: "marketing" },
  };
  it("never turns a category veto or denied purpose into a Segment grant", () => {
    const categoryPreferences = { Advertising: true, Analytics: true };
    for (const consent of [
      { categoryPreferences: { ...categoryPreferences, Performance: false } },
      { categoryPreferences: { ...categoryPreferences, Marketing: true, Advertising: false } },
      { categoryPreferences: { ...categoryPreferences, C0004: false } },
      { categoryPreferences: { analytics: false, ...categoryPreferences } },
      { categoryPreferences, ad_personalization: "denied" },
      { categoryPreferences, analytics_storage: "denied" },
      { categoryPreferences, ad_storage: "unknown" },
      { categoryPreferences, ad_user_data: "denied" },
      { analytics: true, marketing: true, ad_personalization: "denied" },
      { analytics: true, marketing: true, analytics_storage: "denied" },
      { scope: "marketing", sale_of_data: false },
      { consent_scope: "marketing", sale_of_data: "denied" },
    ]) {
      assert.equal(map({ ...base, consent: undefined, context: { consent } }).kind, "skip", JSON.stringify(consent));
    }
  });

  function map(raw: object, config = options) {
    const r = parseEvent(raw, { now });
    assert.ok(r.ok);
    return adapter.map(r.event, { config: adapter.configSchema.parse(config), now, testMode: false });
  }
  function message(raw: object, config = options) {
    const result = map(raw, config);
    assert.equal(result.kind, "item");
    return JSON.parse(JSON.stringify(result.item));
  }

  it("uses explicit Track names for Klaviyo Actions while preserving unmapped messages", () => {
    const config = {
      targets: ["Klaviyo (Actions)"],
      eventMap: { product_view: "Product Viewed", product_added: "Product Added", identify: "Never a metric" },
    };
    for (const [event, expected] of [["product_view", "Product Viewed"], ["product_added", "Product Added"]] as const) {
      const input = { ...base, event };
      assert.equal(message(input).event, event);
      const mapped = message(input, config);
      assert.equal(mapped.event, expected);
      assert.deepEqual(mapped.integrations, { All: false, "Klaviyo (Actions)": true });
    }
    assert.equal(message({ ...base, event: "Other Event" }, config).event, "Other Event");
    assert.equal(message({ ...base, event: "constructor" }, config).event, "constructor");
    const identify = message({ ...base, type: "identify", event: undefined }, config);
    assert.equal(identify.type, "identify");
    assert.equal(identify.event, undefined);
  });

  it("requires a nonempty set of known, distinct canonical targets, with no custom endpoint", () => {
    for (const config of [
      {}, { targets: [] }, { targets: ["All"] }, { targets: ["segment"] }, { targets: ["constructor"] },
      { targets: ["Amplitude", "Actions Amplitude"] }, { targets: ["Klaviyo", "Klaviyo"] },
      { ...options, region: "unsupported" }, { ...options, host: "https://example.test" },
      { ...options, eventMap: { product_view: "  " } }, { ...options, eventMap: { "Product Viewed": "Viewed" } },
    ]) {
      assert.equal(adapter.configSchema.safeParse(config).success, false);
    }
    assert.deepEqual(adapter.configSchema.parse(options), { ...options, region: "us" });
  });

  it("only forwards to the permitted subset and refuses ambiguous inputs", () => {
    const out = message({ ...base, integrations: { "Klaviyo (Actions)": false, Slack: true } });
    assert.deepEqual(out.integrations, { All: false, Amplitude: true });
    for (const override of [
      { integrations: { All: false } }, { integrations: { "Segment.io": false } },
      { integrations: { Klaviyo: false, Amplitude: false } }, { integrations: { Mystery: false } },
      { consent: { scope: "analytics" } }, { consent: { scope: "unknown" } }, { consent: { scope: "denied" } },
      { consent: { scope: "marketing", gpc: true } },
      { consent: { scope: "marketing", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "denied" } },
      { userId: undefined, anonymousId: undefined }, { messageId: "m".repeat(101) },
      { properties: { large: "💟".repeat(8193) } },
    ]) assert.equal(map({ ...base, ...override }).kind, "skip");
    for (const type of ["alias", "group", "consent"]) {
      assert.equal(map({ type, userId: "person", messageId: base.messageId, consent: base.consent }).kind, "skip");
    }
  });

  it("selects cloud targets per message and keeps the message ID, clocks and retry bytes stable", async () => {
    const config = adapter.configSchema.parse({ targets: ["PostHog", "HubSpot"] });
    const { fetch, requests } = recordingFetch([{ status: 503 }, { status: 200 }]);
    const items = ["HubSpot", "PostHog"].map((name, i) => {
      const eventId = "delivery_" + i;
      const parsed = parseEvent({
        ...base, messageId: eventId, timestamp: "2026-12-15T12:00:00Z", sentAt: "2026-12-15T12:01:00Z",
        integrations: { All: false, "Segment.io": true, [name]: true },
      });
      assert.ok(parsed.ok);
      const mapped = adapter.map(parsed.event, { config, now, testMode: false });
      assert.equal(mapped.kind, "item");
      return { eventId, ...mapped };
    });
    const ctx = { config, credentials: { write_key: "fixture" }, fetch, testMode: false };
    for (const time of [now, new Date(now.getTime() + 60000)]) {
      const result = await adapter.send(items, { ...ctx, now: time });
      assert.deepEqual(result.outcomes.map(outcome => outcome.ok), time === now ? [false, false] : [true, true]);
    }
    assert.equal(requests.length, 2);
    assert.equal(requests[0]!.bodyText, requests[1]!.bodyText);
    const { batch } = JSON.parse(requests[0]!.bodyText);
    assert.deepEqual(batch[0].integrations, { All: false, HubSpot: true });
    assert.deepEqual(batch[1].integrations, { All: false, PostHog: true });
    assert.equal(batch[1].messageId, "delivery_1");
    assert.equal(batch[1].timestamp, "2026-12-15T12:00:00Z");
    assert.equal(batch[1].sentAt, "2026-12-15T12:01:00Z");
  });

  it("maps typed messages and gated context without projecting device tokens or write keys", () => {
    const common = { messageId: base.messageId, userId: "u", consent: base.consent };
    const identify = message({
      ...common, type: "identify", traits: { firstName: "Jane", plan: "annual" }, writeKey: "not-for-forwarding",
      context: { page: { url: "https://example.test/cart" }, device: { id: "device", token: "push-token" } },
    });
    assert.deepEqual(identify.traits, { firstName: "Jane", plan: "annual" });
    assert.equal(identify.context.page.url, "https://example.test/cart");
    assert.equal(identify.context.device.id, "device");
    assert.doesNotMatch(JSON.stringify(identify), /push-token|not-for-forwarding/);
    for (const type of ["page", "screen"]) {
      const page = message({ ...common, type, name: "Home", category: "Browse", properties: { tab: 2 } });
      assert.equal(page.type, type);
      assert.equal(page.name, "Home");
      assert.equal(page.category, "Browse");
      assert.equal(page.properties.tab, 2);
    }
    const group = message({ ...common, type: "group", groupId: "org1", traits: { plan: "monthly" } });
    assert.equal(group.groupId, "org1");
    assert.equal(group.traits.plan, "monthly");
    const alias = message({ ...common, type: "alias", previousId: "anon1" });
    assert.equal(alias.previousId, "anon1");
    assert.equal(alias.userId, "u");
  });

  it("sends no data in test mode and never includes vendor response text in delivery records", async () => {
    const { fetch, requests } = recordingFetch([
      { status: 429, headers: { "Retry-After": "7" }, body: "private@example.com" },
      { status: 200 }, { status: 401 }, { status: 400 }, { status: 503 }, { status: 302 },
    ]);
    const config = adapter.configSchema.parse({ ...options, region: "eu" });
    const opts = { config, fetch, now, credentials: { write_key: "fixture-segment" }, testMode: false };
    const mapped = map({ ...base, properties: { note: "private@example.com" } });
    assert.equal(mapped.kind, "item");
    const items = [{ eventId: base.messageId, ...mapped }];
    const dry = await adapter.send(items, { ...opts, testMode: true });
    assert.equal(dry.dryRun, true);
    assert.equal(requests.length, 0);
    for (const [i, expected] of ["retry", "ok", "reauth", "drop", "retry", "drop"].entries()) {
      const result = await adapter.send(items, opts);
      const outcome = result.outcomes[0]!;
      assert.equal(outcome.ok ? "ok" : adapter.classify(outcome.error), expected);
      assert.doesNotMatch(JSON.stringify(result), /private@example.com|fixture-segment|Zml4dHVyZS1zZWdtZW50Og==/);
      if (i === 0 && !outcome.ok) assert.equal(outcome.error.retryAfterMs, 7_000);
      assert.equal(requests[i]!.url, "https://eu1.api.segmentapis.com/v1/batch");
      assert.equal(requests[i]!.bodyText, requests[0]!.bodyText);
    }
  });
});
