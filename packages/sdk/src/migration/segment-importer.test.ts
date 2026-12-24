import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { importSegmentPlan } from "./index.ts";
import { assertSealed, segmentCatalog, segmentTrackingPlan, WORKSPACE_ID } from "./fixtures.test.ts";

const run = () => assertSealed(importSegmentPlan({ tracking_plan: segmentTrackingPlan, catalog: segmentCatalog, workspace_id: WORKSPACE_ID }));

describe("importSegmentPlan", () => {
  it("round-trips into a valid config with a stable digest, whatever the export order", () => {
    const first = run();
    assert.deepEqual(run(), first);
    const shuffled = {
      sources: [...segmentCatalog.sources].reverse(),
      destinations: [...segmentCatalog.destinations].reverse(),
    };
    const plan = { data: { ...segmentTrackingPlan.data, rules: [...segmentTrackingPlan.data.rules].reverse() } };
    const reordered = assertSealed(importSegmentPlan({ tracking_plan: plan, catalog: shuffled, workspace_id: WORKSPACE_ID }));
    assert.equal(reordered.content_sha256, first.content_sha256);
  });

  it("creates collector sources and reports sources Archway cannot collect", () => {
    const result = run();
    assert.deepEqual(result.config.resources.sources?.map((s) => [s.name, s.kind, s.defaultConsentScope]), [
      ["Acme Server", "http", "unknown"],
      ["Acme Web", "pixel", "unknown"],
    ]);
    assert.ok(result.gaps.some((g) => g.kind === "source" && g.incumbent_name === "Salesforce" && g.recommendation === "keep_incumbent"));
    assert.ok(result.stripped_secrets.includes("catalog.sources[0].writeKeys"));
  });

  it("relays Segment-served targets and switches the direct ones by handoff", () => {
    const result = run();
    const relays = result.config.resources.destinations?.filter((d) => d.type === "segment") ?? [];
    assert.deepEqual(relays.map((r) => [r.name, r.eventFilter.sourceNames, r.config]), [
      ["Segment relay Acme Server", ["Acme Server"], { region: "us", targets: ["HubSpot", "Webhooks"] }],
      ["Segment relay Acme Web", ["Acme Web"], { region: "us", targets: ["Actions Amplitude", "Facebook Conversions API (Actions)", "Google Analytics 4", "Klaviyo"] }],
    ]);
    const relay = relays[1];

    const byName = Object.fromEntries(result.cutover_targets.map((t) => [t.incumbent_destination, t]));
    assert.equal(byName["Meta CAPI"]?.mode, "segment_handoff");
    assert.equal(byName["Meta CAPI"]?.relay_destination, relay?.name);
    assert.equal(byName.Amplitude?.mode, "relay_only");
    assert.equal(byName.Mixpanel?.mode, "keep_incumbent");
    assert.equal(byName.HubSpot?.mode, "segment_handoff");
    assert.equal(byName.HubSpot?.relay_destination, "Segment relay Acme Server");
    assert.equal(byName["Old Pixel"], undefined);

    assert.ok(result.gaps.some((g) => g.incumbent_name === "Amplitude" && g.recommendation === "segment_relay" && g.segment_target === "Actions Amplitude"));
    assert.ok(result.gaps.some((g) => g.incumbent_name === "Mixpanel" && g.recommendation === "keep_incumbent"));
    // The webhook URL carries a credential in its query, so it is refused rather than copied; the relay still carries it.
    assert.ok(result.gaps.some((g) => g.incumbent_name === "Order Hook" && g.reason === "missing_setting:url"));
    assert.equal(byName["Order Hook"]?.mode, "relay_only");
  });

  it("emits money rules from the incumbent mapping and $secretRef placeholders with exact env names", () => {
    const result = run();
    const meta = result.config.resources.destinations?.find((d) => d.name === "Meta CAPI");
    assert.deepEqual(meta?.config, { money: { purchase: "order_total", refund: "refund" }, pixelId: "123456789012345" });
    assert.deepEqual(result.money_rules.find((m) => m.destination === "Meta CAPI"), {
      destination: "Meta CAPI", money: { purchase: "order_total", refund: "refund" }, basis: "incumbent_setting",
    });
    assert.equal(result.money_rules.find((m) => m.destination === "GA4")?.basis, "default");
    assert.equal(result.config.resources.destinations?.find((d) => d.name === "GA4")?.config.measurementId, "G-ABC123");

    const metaSecret = result.required_secrets.find((s) => s.destination === "Meta CAPI");
    assert.deepEqual(metaSecret, {
      destination: "Meta CAPI", type: "meta", key: "access_token", secret_ref: "env:segment_meta_capi",
      env_var: "CONNECTIONS_WS_6F1C2B3A_4D5E_4F60_8A7B_9C0D1E2F3A4B_SEGMENT_META_CAPI_META_ACCESS_TOKEN",
    });
    assert.ok(result.required_secrets.some((s) => s.type === "segment" && s.key === "write_key"));
    for (const path of [
      "catalog.destinations[0].settings.token", "catalog.destinations[1].settings.apiSecret", "catalog.destinations[2].settings.apiKey",
      "catalog.destinations[3].settings.apiKey", "catalog.destinations[3].settings.secretKey", "catalog.destinations[5].settings.sharedSecret",
      "catalog.destinations[5].settings.hooks[0].hook",
    ]) {
      assert.ok(result.stripped_secrets.includes(path), path);
    }
  });

  it("keeps a <WORKSPACE_ID> slot in env names when the workspace is unknown", () => {
    const result = assertSealed(importSegmentPlan({ catalog: segmentCatalog }));
    assert.ok(result.required_secrets.every((s) => s.env_var.startsWith("CONNECTIONS_WS_<WORKSPACE_ID>_")));
  });

  it("builds an observe-only tracking plan with canonical names", () => {
    const result = run();
    const plan = result.config.resources.trackingPlans?.[0];
    assert.equal(plan?.name, "Acme Web Server Live");
    assert.equal(plan?.status, "draft");
    assert.equal(plan?.enforcementMode, "observe");
    assert.equal(plan?.rules.allow_unlisted_events, true);
    assert.deepEqual(Object.keys(plan?.rules.events ?? {}).sort(), ["page_view", "product_view", "purchase", "purchase_observed", "wishlist_shared"]);
    assert.deepEqual(plan?.rules.events.purchase?.properties, {
      currency: { type: "string", required: true, enum: ["USD", "EUR"] },
      order_id: { type: "string", required: true },
      revenue: { type: "number", required: true },
    });
    assert.deepEqual(plan?.rules.events.product_view?.properties.product_id, { type: "string", required: false });
    assert.deepEqual(result.event_map.find((e) => e.incumbent === "Order Completed"), { incumbent: "Order Completed", archway: "purchase_observed" });
    assert.ok(result.warnings.some((w) => w.includes("coupon code")));
  });

  it("rejects an empty or malformed export without throwing", () => {
    assert.equal(importSegmentPlan({}).ok, false);
    const bad = importSegmentPlan({ catalog: { sources: [{ name: 42 }] } });
    assert.equal(bad.ok, false);
    assert.ok(!bad.ok && bad.issues[0]?.path.startsWith("catalog.sources"));
  });
});
