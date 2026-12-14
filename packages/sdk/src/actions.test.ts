import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEvent } from "@archwayai/connections-spec";
import { z } from "zod";
import { defineActionDestination, describeAdapter } from "./actions.ts";
import { classifyByStatus, okAll } from "./http.ts";
import { recordingFetch } from "./testing.ts";

const NOW = new Date("2026-12-11T12:00:00Z");

describe("declarative Action Kit & DestinationManifest", () => {
  const crmAdapter = defineActionDestination({
    type: "demo_crm",
    label: "Demo CRM",
    category: "analytics",
    limits: { maxBatchSize: 50, requestsPerSecond: 10 },
    credentialKeys: ["api_key"],
    configSchema: z.object({ listId: z.string().min(1) }),
    classify: classifyByStatus,
    actions: {
      upsert_contact: {
        key: "upsert_contact",
        name: "Upsert Contact",
        description: "Creates or updates a CRM contact on identify events.",
        defaultTrigger: 'type == "identify"',
        fieldsSchema: z.object({ email: z.string().email(), listId: z.string() }),
        dynamicFields: {
          listId: async ({ credentials }) => [{ label: `VIP (${credentials.api_key?.slice(0, 3)})`, value: "list_vip" }],
        },
        map(event, { config }) {
          if (!event.traits.email) return { kind: "skip", reason: "no email" };
          return { kind: "item", vendorEventName: "UpsertContact", matchInputs: ["em"], payload: { email: event.traits.email, listId: config.listId } };
        },
        async perform(items, ctx) {
          const res = await ctx.fetch("https://crm.example.com/contacts", { method: "POST", body: JSON.stringify(items.map((i) => i.payload)) });
          return { http: [{ method: "POST", url: "https://crm.example.com/contacts", status: res.status, durationMs: 1, request: { count: items.length } }], outcomes: okAll(items.length) };
        },
      },
      track_vip_purchase: {
        key: "track_vip_purchase",
        name: "Track VIP Purchase",
        description: "Sends high-value purchases to ad audience.",
        category: "marketing",
        defaultTrigger: 'event_name == "purchase" && properties.value_minor >= 10000',
        fieldsSchema: z.object({ orderId: z.string(), valueMinor: z.number().int() }),
        map(event) {
          return {
            kind: "item",
            vendorEventName: "VipPurchase",
            matchInputs: ["uid"],
            payload: { orderId: String(event.properties.order_id), valueMinor: Number(event.properties.value_minor) },
          };
        },
        async perform(items, ctx) {
          const res = await ctx.fetch("https://crm.example.com/vip-orders", { method: "POST", body: JSON.stringify(items.map((i) => i.payload)) });
          return { http: [{ method: "POST", url: "https://crm.example.com/vip-orders", status: res.status, durationMs: 1, request: { count: items.length } }], outcomes: okAll(items.length) };
        },
      },
    },
  });

  it("emits machine-readable DestinationManifest with JSON Schemas and dynamicFields", () => {
    const manifest = describeAdapter(crmAdapter);
    assert.equal(manifest.type, "demo_crm");
    assert.equal(manifest.actions.length, 2);
    assert.equal(manifest.actions[0]?.key, "upsert_contact");
    assert.deepEqual(manifest.actions[0]?.dynamic_fields, ["listId"]);
    assert.equal(manifest.actions[1]?.category, "marketing");
    assert.ok(manifest.config_schema && typeof manifest.config_schema === "object");
  });

  it("routes by action defaultTrigger, enforces action-level stricter consent, and dispatches per action", async () => {
    const idParsed = parseEvent({ event_id: "evt_act_1", type: "identify", event_name: "identify", traits: { email: "vip@example.com" }, consent: { scope: "analytics" } });
    assert.equal(idParsed.ok, true);
    const m1 = crmAdapter.map(idParsed.event, { config: { listId: "list_vip" }, testMode: false, now: NOW });
    assert.equal(m1.kind, "item");
    assert.equal(m1.vendorEventName, "UpsertContact");

    // Action-level category "marketing" blocks analytics-only event even though destination base category is "analytics".
    const analyticsOrder = parseEvent({
      event_id: "evt_act_2", event_name: "purchase", source: "server", consent: { scope: "analytics" },
      properties: { order_id: "ord_big", currency: "USD", value_minor: 25000 },
    });
    assert.equal(analyticsOrder.ok, true);
    const mBlocked = crmAdapter.map(analyticsOrder.event, { config: { listId: "list_vip" }, testMode: false, now: NOW });
    assert.equal(mBlocked.kind, "skip");
    if (mBlocked.kind === "skip") assert.match(mBlocked.reason, /requires marketing consent/);

    // Marketing-consented high-value purchase matches track_vip_purchase.
    const marketingOrder = parseEvent({
      event_id: "evt_act_3", event_name: "purchase", source: "server", consent: { scope: "marketing" },
      properties: { order_id: "ord_big", currency: "USD", value_minor: 25000 },
    });
    assert.equal(marketingOrder.ok, true);
    const m2 = crmAdapter.map(marketingOrder.event, { config: { listId: "list_vip" }, testMode: false, now: NOW });
    assert.equal(m2.kind, "item");
    assert.equal(m2.vendorEventName, "VipPurchase");

    // Even if mixed action items are passed directly to send(), each action receives only its own items and outcomes keep original order.
    const { fetch: fake, requests } = recordingFetch([{ status: 200 }, { status: 200 }]);
    const sent = await crmAdapter.send(
      [
        { eventId: "evt_act_1", item: m1.item, matchInputs: m1.matchInputs, vendorEventName: m1.vendorEventName },
        { eventId: "evt_act_3", item: m2.item, matchInputs: m2.matchInputs, vendorEventName: m2.vendorEventName },
      ],
      { config: { listId: "list_vip" }, credentials: { api_key: "key_123" }, testMode: false, fetch: fake, now: NOW },
    );
    assert.equal(requests.length, 2);
    assert.equal(requests[0]?.url, "https://crm.example.com/contacts");
    assert.equal(requests[1]?.url, "https://crm.example.com/vip-orders");
    assert.deepEqual(sent.outcomes, [{ ok: true }, { ok: true }]);

    // Dynamic fields lookup
    const choices = await crmAdapter.resolveDynamicField!("upsert_contact", "listId", {
      config: { listId: "list_vip" },
      credentials: { api_key: "key_123" },
      fetch: fake,
    });
    assert.deepEqual(choices, [{ label: "VIP (key)", value: "list_vip" }]);

    // Prototype/inherited property names must never resolve as dynamic field handlers (prevents Object.prototype.constructor leaking ctx/credentials).
    for (const [act, fld] of [
      ["upsert_contact", "constructor"],
      ["upsert_contact", "toString"],
      ["upsert_contact", "__proto__"],
      ["constructor", "listId"],
      ["toString", "toString"],
    ] as const) {
      await assert.rejects(
        () => crmAdapter.resolveDynamicField!(act, fld, { config: { listId: "list_vip" }, credentials: { api_key: "secret_never_leak" }, fetch: fake }),
        /unknown dynamic field/,
      );
    }
  });
});
