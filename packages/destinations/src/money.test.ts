import assert from "node:assert/strict";
import { join } from "node:path";
import { describe, it } from "node:test";
import { loadCases, recordingFetch } from "@archwayai/connections-sdk/testing";
import { parseEvent } from "@archwayai/connections-spec";
import { ADAPTERS } from "./index.ts";

const expectedBodies = {
  meta: (value: number) => ({ data: [{ custom_data: { value, currency: "KWD" } }] }),
  ga4: (value: number) => ({ events: [{ params: { value, currency: "KWD" } }] }),
  google_ads: (value: number) => ({ conversions: [{ conversionValue: value, currencyCode: "KWD" }] }),
  google_ads_data_manager: (value: number) => ({ events: [{ conversionValue: value, currency: "KWD" }] }),
  klaviyo: (value: number) => ({ data: { attributes: { value, value_currency: "KWD" } } }),
  slack: (value: number) => ({ blocks: [{ fields: [{ text: `*Value*\nKWD ${value.toFixed(3)}` }] }] }),
  reddit_ads: (value: number) => ({ data: { events: [{ metadata: { value, currency: "KWD" } }] } }),
  x_ads: (value: number) => ({ conversions: [{ value, price_currency: "KWD" }] }),
};

for (const [type, expectedBody] of Object.entries(expectedBodies)) {
  describe(`${type} destination money`, () => {
    const adapter = ADAPTERS[type]!;
    const { case: fixture } = loadCases(join(import.meta.dirname, "../fixtures", type)).find(({ file }) => file.startsWith("01-purchase"))!;
    const now = new Date(fixture.now ?? "2026-12-06T12:00:00Z");
    const parsed = parseEvent(fixture.events[0], { consent: { scope: "marketing" }, now });
    assert.ok(parsed.ok);
    const base = { ...fixture.config };
    if (base.conversionActions) base.conversionActions = { ...base.conversionActions, refund: "333" };

    for (const { event_name, money, amounts, expected } of [
      { event_name: "purchase", money: undefined, amounts: { revenue_minor: 4567, order_total_minor: 7890 }, expected: 1.234 },
      { event_name: "purchase", money: { purchase: "legacy", refund: "legacy" }, amounts: { revenue_minor: 4567 }, expected: 1.234 },
      { event_name: "purchase", money: { purchase: "revenue", refund: "legacy" }, amounts: { revenue_minor: 4567, order_total_minor: 7890 }, expected: 4.567 },
      { event_name: "purchase_observed", money: { purchase: "order_total", refund: "legacy" }, amounts: { revenue_minor: 4567, order_total_minor: 0 }, expected: 0 },
      { event_name: "refund", money: { purchase: "revenue", refund: "refund" }, amounts: { refund_minor: 222, cumulative_refund_minor: 444 }, expected: 0.222 },
    ]) {
      it(`sends ${event_name} using ${event_name === "refund" ? money?.refund : money?.purchase ?? "the default"}`, async () => {
        const event = { ...parsed.event, event_name, properties: { ...parsed.event.properties, currency: "KWD", value_minor: 1234, ...amounts } };
        const config = adapter.configSchema.parse(money ? { ...base, money } : base);
        const ctx = { config, now, testMode: false };
        const mapped = adapter.map(event, ctx);
        assert.equal(mapped.kind, "item");
        assert.equal(event.properties.value_minor, 1234);

        const { fetch, requests } = recordingFetch(fixture.responses ?? []);
        const result = await adapter.send([{ eventId: event.event_id, ...mapped }], { ...ctx, credentials: fixture.credentials, fetch });
        assert.equal(result.outcomes[0]?.ok, true);
        assert.partialDeepStrictEqual(JSON.parse(requests.at(-1)!.bodyText), expectedBody(expected));
      });
    }

    it("skips a missing selected amount even with a legacy value available", () => {
      const config = adapter.configSchema.parse({ ...base, money: { purchase: "revenue", refund: "refund" } });
      const mapped = adapter.map(parsed.event, { config, now, testMode: false });
      assert.equal(mapped.kind, "skip");
      assert.match(mapped.reason, /revenue_minor/);
    });

    it("keeps eventMap exclusions when the selected amount is missing", () => {
      const config = adapter.configSchema.parse({ ...base, eventMap: { purchase: null }, money: { purchase: "revenue", refund: "legacy" } });
      const mapped = adapter.map(parsed.event, { config, now, testMode: false });
      assert.equal(mapped.kind, "skip");
      assert.match(mapped.reason, /eventMap/);
    });
  });
}
