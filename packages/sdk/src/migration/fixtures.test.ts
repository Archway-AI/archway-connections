// Shared fixtures for the migration tests. Every secret below is fake; the tests assert none of them leaks.
import assert from "node:assert/strict";
import { ADAPTERS } from "@archwayai/connections-destinations";
import { it } from "node:test";
import { validateConnectionsConfigV1 } from "../config-v1.ts";
import type { MigrationImportResult, MigrationImportSuccess } from "./index.ts";

export const WORKSPACE_ID = "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b";

export const SECRETS = [
  "SEGWRITEKEYwebAAAA1111",
  "SEGWRITEKEYsrvBBBB2222",
  "EAABfakeMetaToken0123456789abcdef",
  "ga4FakeApiSecret_ZZZ999",
  "pk_live_fakeKlaviyoPrivateKey123",
  "hubspotFakeTokenpat-na1-0000",
  "whsec_fakeSigningSecret0000001",
  "query-token-should-not-leak-77",
  "rsWriteKeyFake2QWERTYUIOP",
  "rsTransformSecret_sk_live_abcdefghijklmnop",
  "elevarFakeTikTokAccessToken42",
  "elevarFakeGa4Secret_KJH",
] as const;

export const segmentTrackingPlan = {
  data: {
    trackingPlan: { id: "tp_1", name: "Acme Web & Server (Live)", type: "LIVE" },
    rules: [
      {
        type: "TRACK",
        key: "Order Completed",
        version: 1,
        jsonSchema: {
          properties: {
            properties: {
              type: "object",
              required: ["orderId", "revenue", "currency"],
              properties: {
                orderId: { type: "string" },
                revenue: { type: "number" },
                currency: { type: "string", enum: ["USD", "EUR"] },
                "coupon code": { type: "string" },
              },
            },
          },
        },
      },
      {
        type: "TRACK",
        key: "Product Viewed",
        version: 1,
        jsonSchema: { properties: { properties: { properties: { product_id: { type: ["string", "null"] } } } } },
      },
      { type: "TRACK", key: "Wishlist Shared", version: 1, jsonSchema: {} },
      { type: "IDENTIFY", key: null, version: 1, jsonSchema: {} },
      { type: "PAGE", key: null, version: 1, jsonSchema: {} },
    ],
  },
};

export const segmentCatalog = {
  sources: [
    { id: "src_web", name: "Acme Web", slug: "acme-web", enabled: true, metadata: { slug: "javascript", name: "Javascript" }, writeKeys: [SECRETS[0]] },
    { id: "src_srv", name: "Acme Server", slug: "acme-server", enabled: true, metadata: { slug: "node", name: "Node.js" }, writeKeys: [SECRETS[1]] },
    { id: "src_sf", name: "Salesforce", metadata: { slug: "salesforce", name: "Salesforce" } },
  ],
  destinations: [
    {
      id: "d_fb", name: "Meta CAPI", enabled: true, sourceId: "src_web",
      metadata: { name: "Facebook Conversions API (Actions)", slug: "actions-facebook-conversions-api" },
      settings: { pixelId: "123456789012345", token: SECRETS[2] },
      subscriptions: [{ partnerAction: "purchase", mapping: { value: { "@path": "$.properties.total" } } }],
    },
    {
      id: "d_ga4", name: "GA4", enabled: true, sourceId: "src_web",
      metadata: { name: "Google Analytics 4" }, settings: { measurementId: "g-abc123", apiSecret: SECRETS[3] },
    },
    {
      id: "d_kl", name: "Klaviyo", enabled: true, sourceId: "src_web",
      metadata: { name: "Klaviyo" }, settings: { apiKey: SECRETS[4], publicKey: "Pk1234" },
    },
    { id: "d_amp", name: "Amplitude", enabled: true, sourceId: "src_web", metadata: { name: "Actions Amplitude" }, settings: { apiKey: "ampkey", secretKey: "ampsecret" } },
    { id: "d_mix", name: "Mixpanel", enabled: true, sourceId: "src_web", metadata: { name: "Mixpanel" }, settings: { token: "mixtoken" } },
    {
      id: "d_hook", name: "Order Hook", enabled: true, sourceId: "src_srv", metadata: { name: "Webhooks" },
      settings: { hooks: [{ hook: `https://hooks.example.com/in?token=${SECRETS[7]}` }], sharedSecret: SECRETS[6] },
    },
    { id: "d_hs", name: "HubSpot", enabled: true, sourceId: "src_srv", metadata: { name: "HubSpot" }, settings: { accessToken: SECRETS[5] } },
    { id: "d_off", name: "Old Pixel", enabled: false, sourceId: "src_web", metadata: { name: "Facebook Pixel" }, settings: { pixelId: "1" } },
  ],
};

export const rudderWorkspaceConfig = {
  sources: [
    {
      id: "rs_web", name: "Storefront JS", writeKey: SECRETS[8], enabled: true,
      sourceDefinition: { name: "Javascript" },
      destinations: [
        {
          id: "rd_fb", name: "FB Conversions", enabled: true,
          destinationDefinition: { name: "FACEBOOK_CONVERSIONS", displayName: "Facebook Conversions" },
          config: { datasetId: "998877665544", accessToken: SECRETS[2] },
          transformations: [{ id: "tr_1", name: "Drop bots and hash email", language: "javascript", code: "export function transformEvent(event) { if (event.context.userAgent.includes('bot')) return null; event.context.traits.email = sha256(event.context.traits.email); return event; }" }],
        },
        {
          id: "rd_ga4", name: "GA4 Web", enabled: true,
          destinationDefinition: { name: "GA4" },
          config: { measurementId: "G-RS1234", apiSecret: SECRETS[11], typesOfClient: "gtag" },
          transformations: [{ id: "tr_2", name: "Enrich with CRM", language: "pythonfaas", code: `import requests\ndef transformEvent(event, metadata):\n    key = "${SECRETS[9]}"\n    requests.get("https://crm.example.com")\n    return event` }],
        },
        {
          id: "rd_tt", name: "TikTok", enabled: true,
          destinationDefinition: { name: "TIKTOK_ADS" }, config: { accessToken: "tt" },
        },
      ],
    },
    {
      id: "rs_node", name: "Backend", writeKey: "rsBackendKey", enabled: true,
      sourceDefinition: { name: "Node" }, destinations: [],
    },
  ],
};

export const rudderEventsYaml = `version: "rudder/v0.1"
kind: events
metadata:
  name: app_events
spec:
  events:
    - id: order_completed
      name: Order Completed
      event_type: track
      description: "Order placed: paid"   # comment
    - id: page
      event_type: page
`;

export const rudderPropertiesYaml = `version: "rudder/v0.1"
kind: properties
metadata:
  name: app_props
spec:
  properties:
    - id: order_id
      name: order_id
      type: string
    - id: total
      name: total
      type: "number,null"
    - id: currency
      name: currency
      type: string
      propConfig:
        enum: [USD, 'EUR']
`;

export const rudderPlanYaml = `version: rudder/v0.1
kind: tp
metadata:
  name: web_tp
spec:
  id: web_tp
  display_name: Web Tracking Plan
  rules:
    - type: event_rule
      id: order_rule
      event:
        $ref: "#/events/app_events/order_completed"
        allow_unplanned: false
      properties:
        - $ref: "#/properties/app_props/order_id"
          required: true
        - $ref: "#/properties/app_props/total"
        - $ref: "#/properties/app_props/currency"
          required: true
    - type: event_rule
      id: page_rule
      event:
        $ref: "#/events/app_events/page"
`;

export const elevarContainer = {
  shop: { domain: "acme-goods.myshopify.com", name: "Acme Goods", currency: "USD" },
  consent: { enabled: true },
  destinations: [
    {
      type: "facebook", name: "Meta", enabled: true,
      settings: { pixel_id: "555666777888", access_token: SECRETS[2], conversion_value: "subtotal", events: { purchase: true, add_to_cart: true, dl_view_item: true, refund: true } },
    },
    {
      type: "ga4", name: "GA4", enabled: true,
      settings: { measurement_id: "G-ELEVAR01", api_secret: SECRETS[11], conversion_value: "order_total", events: ["purchase", "begin_checkout"] },
    },
    {
      type: "google_ads", name: "Google Ads", enabled: true,
      settings: { customer_id: "123-456-7890", conversion_actions: { purchase: "987654321", lead: "not-an-id" }, events: { purchase: true } },
    },
    {
      type: "tiktok", name: "TikTok", enabled: true,
      settings: { pixel_code: "C123", access_token: SECRETS[10], conversion_value: "total" },
    },
    { type: "klaviyo", name: "Klaviyo", enabled: true, settings: { private_api_key: SECRETS[4], public_api_key: "XyZ12" } },
    { type: "pinterest", name: "Pinterest", enabled: false, settings: {} },
  ],
};

/** Asserts the result succeeded, re-validates its config and proves no fixture secret leaked into the output. */
export function assertSealed(result: MigrationImportResult): MigrationImportSuccess {
  assert.equal(result.ok, true, JSON.stringify(!result.ok && result.issues));
  if (!result.ok) throw new Error("unreachable");
  const again = validateConnectionsConfigV1(result.config);
  assert.equal(again.valid, true, JSON.stringify(again.issues));
  assert.equal(again.content_sha256, result.content_sha256);
  assert.equal(result.config.content_sha256, result.content_sha256);
  assert.equal(result.revision, `sha256:${result.content_sha256}`);
  const text = JSON.stringify(result);
  for (const secret of SECRETS) assert.equal(text.includes(secret), false, `secret leaked: ${secret.slice(0, 6)}…`);
  for (const dest of result.config.resources.destinations ?? []) {
    assert.equal(dest.enabled, false, `${dest.name} must start disabled`);
    assert.equal(dest.testMode, true, `${dest.name} must start in test mode`);
    assert.match(dest.credentialRef?.$secretRef ?? "", /^env:[A-Za-z0-9_]+$/);
    const adapter = ADAPTERS[dest.type];
    assert.ok(adapter, `no adapter for ${dest.type}`);
    const parsed = adapter.configSchema.safeParse(dest.config);
    assert.equal(parsed.success, true, `${dest.name}: ${JSON.stringify(!parsed.success && parsed.error.issues)}`);
    for (const key of adapter.credentialKeys) {
      assert.ok(result.required_secrets.some((s) => s.destination === dest.name && s.key === key), `${dest.name} is missing ${key}`);
    }
  }
  return result;
}

it("fixtures carry every secret at least once", () => {
  const text = JSON.stringify([segmentCatalog, rudderWorkspaceConfig, elevarContainer]);
  for (const secret of SECRETS) assert.ok(text.includes(secret), secret.slice(0, 6));
});
