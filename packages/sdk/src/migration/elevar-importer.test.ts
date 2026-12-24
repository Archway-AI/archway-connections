import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { importElevarConfig } from "./index.ts";
import { assertSealed, elevarContainer, WORKSPACE_ID } from "./fixtures.test.ts";

const run = () => assertSealed(importElevarConfig({ container: elevarContainer, workspace_id: WORKSPACE_ID }));

describe("importElevarConfig", () => {
  it("round-trips into a valid config with a stable digest", () => {
    const first = run();
    assert.deepEqual(run(), first);
    const reordered = { ...elevarContainer, destinations: [...elevarContainer.destinations].reverse() };
    assert.equal(assertSealed(importElevarConfig({ container: reordered, workspace_id: WORKSPACE_ID })).content_sha256, first.content_sha256);
  });

  it("pairs a trust=1 browser pixel with a trust=2 Shopify engine source", () => {
    const result = run();
    assert.deepEqual(result.config.resources.sources?.map((s) => [s.name, s.kind, s.defaultConsentScope]), [
      ["Acme Goods orders", "engine", "unknown"],
      ["Acme Goods storefront", "pixel", "unknown"],
    ]);
    for (const dest of result.config.resources.destinations ?? []) {
      assert.deepEqual(dest.eventFilter.sourceNames, ["Acme Goods orders", "Acme Goods storefront"]);
    }
    assert.ok(result.checklist.some((c) => c.id === "paired_shop:engine" && c.title.includes("trust=2")));
  });

  it("maps Meta, GA4, Google Ads and Klaviyo money and keeps TikTok's money rule in the gap", () => {
    const result = run();
    const dest = Object.fromEntries((result.config.resources.destinations ?? []).map((d) => [d.name, d]));
    assert.deepEqual(dest.Meta?.config, { money: { purchase: "revenue", refund: "refund" }, pixelId: "555666777888" });
    assert.deepEqual(dest.Meta?.eventFilter.include, ["product_added", "product_view", "purchase", "refund"]);
    assert.deepEqual(dest.GA4?.config, { measurementId: "G-ELEVAR01", money: { purchase: "order_total", refund: "refund" } });
    assert.deepEqual(dest["Google Ads"]?.config, {
      conversionActions: { purchase: "987654321" }, customerId: "1234567890", money: { purchase: "revenue", refund: "refund" },
    });
    assert.deepEqual(dest.Klaviyo?.config, { money: { purchase: "revenue", refund: "refund" } });
    assert.deepEqual(result.money_rules.map((m) => [m.destination, m.money.purchase, m.basis]), [
      ["GA4", "order_total", "incumbent_setting"],
      ["Google Ads", "revenue", "default"],
      ["Klaviyo", "revenue", "default"],
      ["Meta", "revenue", "incumbent_setting"],
    ]);
    const tiktok = result.gaps.find((g) => g.incumbent_name === "TikTok");
    assert.equal(tiktok?.recommendation, "keep_incumbent");
    assert.deepEqual(tiktok?.money, { purchase: "order_total", refund: "refund" });
    assert.equal(result.cutover_targets.find((t) => t.incumbent_destination === "TikTok")?.mode, "keep_incumbent");
    assert.equal(result.cutover_targets.find((t) => t.incumbent_destination === "Pinterest"), undefined);
  });

  it("lists exact env vars and drops every secret in the container", () => {
    const result = run();
    assert.deepEqual(result.required_secrets.filter((s) => s.destination === "Google Ads").map((s) => s.env_var), [
      "CONNECTIONS_WS_6F1C2B3A_4D5E_4F60_8A7B_9C0D1E2F3A4B_ELEVAR_GOOGLE_ADS_GOOGLE_ADS_CLIENT_ID",
      "CONNECTIONS_WS_6F1C2B3A_4D5E_4F60_8A7B_9C0D1E2F3A4B_ELEVAR_GOOGLE_ADS_GOOGLE_ADS_CLIENT_SECRET",
      "CONNECTIONS_WS_6F1C2B3A_4D5E_4F60_8A7B_9C0D1E2F3A4B_ELEVAR_GOOGLE_ADS_GOOGLE_ADS_REFRESH_TOKEN",
    ]);
    for (const path of ["container.destinations[0].settings.access_token", "container.destinations[3].settings.access_token", "container.destinations[4].settings.private_api_key"]) {
      assert.ok(result.stripped_secrets.includes(path), path);
    }
  });

  it("rejects a missing or malformed container", () => {
    assert.equal(importElevarConfig({}).ok, false);
    assert.equal(importElevarConfig({ container: { destinations: [{ name: "x" }] } }).ok, false);
  });
});
