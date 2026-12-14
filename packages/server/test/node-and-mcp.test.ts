// Batch 4 live Postgres 18 E2E tests:
//   1. @archwayai/connections-node ConnectionsClient -> live Hono /v1/batch -> worker -> signed Webhook verified by @archwayai/connections-node verifyWebhookSignature.
//   2. @archwayai/connections-mcp ConnectionsMcpServer + CLI -> live Hono /admin/v1/* catalog, health, dry-run test-send, and Decision Card filter update approval flow.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { after, before, describe, it } from "node:test";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { ADAPTERS } from "@archwayai/connections-destinations";
import { ConnectionsClient, verifyWebhookSignature } from "@archwayai/connections-node";
import { ConnectionsAdminClient, ConnectionsMcpServer, runCli } from "@archwayai/connections-mcp";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const WEBHOOK_SECRET = "whsec_batch4_e2e_signing_secret_012345";

describe("Batch 4 E2E: @archwayai/connections-node & @archwayai/connections-mcp against live Postgres 18 server", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  const clock = new Date("2026-12-11T17:00:00Z");
  const outbound: { url: string; headers: Record<string, string>; body: string }[] = [];

  before(async () => {
    const vendorFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => { headers[k.toLowerCase()] = v; });
      outbound.push({ url: String(input), headers, body: typeof init?.body === "string" ? init.body : "" });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    t = await createTestApp({
      adapters: ADAPTERS,
      credentials: new EnvCredentialSource({
        CONNECTIONS_SHOP_WEBHOOK_SIGNING_SECRET: WEBHOOK_SECRET,
      }),
      fetch: vendorFetch,
      now: () => clock,
    });

    w = await seedWorkspace(t, {
      slug: "batch4-shop",
      scope: "unknown",
      destinations: [
        {
          type: "webhook",
          name: "orders-hook",
          credentialRef: "shop",
          filter: { exclude: ["internal_debug"] },
          config: { url: "https://hooks.example.com/orders", mode: "batch", includeTraits: true },
        },
      ],
    });
  });

  after(async () => {
    await t.drop();
  });

  /** In-process fetch adapter routing HTTP calls directly to the real Hono server. */
  const appFetch: typeof fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const req = new Request(String(input), init);
    return t.app.request(req);
  }) as typeof fetch;

  it("ConnectionsClient sends identify + trackOrder to /v1/batch, worker delivers signed Webhook, and verifyWebhookSignature validates it", async () => {
    const sdk = new ConnectionsClient({
      host: "http://connections.local",
      writeKey: w.writeKey,
      environment: "production",
      flushAt: 10,
      flushIntervalMs: 0,
      fetch: appFetch,
      now: () => clock,
    });

    assert.equal(
      sdk.identify({
        userId: "u_b4_1",
        traits: { email: "buyer@example.com", first_name: "Ada" },
        consent: { scope: "marketing" },
      }).queued,
      true,
    );
    const order = sdk.trackOrder({
      orderId: "ord_b4_777",
      currency: "USD",
      total: 129.5,
      userId: "u_b4_1",
      consent: { scope: "marketing" },
      items: [{ item_id: "sku_lamp", quantity: 1, price_minor: 12950, name: "Desk Lamp" }],
    });
    assert.equal(order.queued, true);
    assert.equal(order.eventId, "purchase_ord_b4_777");

    const flushed = await sdk.close();
    assert.equal(flushed.accepted, 2);
    assert.equal(flushed.rejected, 0);

    await runWorkerOnce(t.deps);
    assert.equal(outbound.length, 1);
    const ts = Math.floor(clock.getTime() / 1000);
    assert.deepEqual(
      verifyWebhookSignature(outbound[0]!.body, outbound[0]!.headers["x-archway-signature"], WEBHOOK_SECRET, { nowSec: ts }),
      { ok: true, timestampSec: ts },
    );

    const parsed = JSON.parse(outbound[0]!.body) as { events: { event_id: string; properties: { value_minor?: number } }[] };
    assert.equal(parsed.events.length, 2);
    assert.ok(parsed.events.some((e) => e.event_id === "purchase_ord_b4_777" && e.properties.value_minor === 12950));
  });

  it("ConnectionsMcpServer & CLI inspect live catalog/health/test-send and enforce Decision Card approval before mutating destination filters", async () => {
    const adminClient = new ConnectionsAdminClient({
      baseUrl: "http://connections.local",
      adminKey: t.deps.adminKey,
      fetch: appFetch,
    });
    const destId = w.dests["orders-hook"]!;

    // 1. Read-only MCP server: inspect catalog, health, and dry-run test-send
    const readMcp = new ConnectionsMcpServer({
      ctx: { client: adminClient, allowMutations: false, env: {}, now: () => clock },
    });

    const catReply = await readMcp.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "connections_list_catalog", arguments: {} } });
    const catalog = (catReply!.result as { structuredContent: { destinations: { type: string }[] } }).structuredContent;
    assert.ok(catalog.destinations.some((d) => d.type === "webhook"));

    const healthReply = await readMcp.handleMessage({
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "connections_destination_health", arguments: { workspace: w.slug, destination_id: destId } },
    });
    const health = (healthReply!.result as { structuredContent: { counts: { delivered?: number } } }).structuredContent;
    assert.equal(health.counts.delivered, 2);

    const testReply = await readMcp.handleMessage({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "connections_test_send", arguments: { workspace: w.slug, destination_id: destId } },
    });
    assert.equal((testReply!.result as { structuredContent: { dry_run: boolean } }).structuredContent.dry_run, true);

    // 2. Propose updating destination filter: returns Decision Card without mutating!
    const proposal = await readMcp.handleMessage({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: {
        name: "connections_update_destination_filter",
        arguments: { workspace: w.slug, destination_id: destId, when: "properties.value_minor >= 50000" },
      },
    });
    const propData = (proposal!.result as {
      structuredContent: {
        status: string;
        decision_card: { impact: { canonical_when: string }; preview: { before_filter: { exclude?: string[] }; after_filter: { exclude?: string[]; when?: unknown } } };
      };
    }).structuredContent;
    assert.equal(propData.status, "proposal_required");
    assert.equal(propData.decision_card.impact.canonical_when, "properties.value_minor >= 50000");
    assert.deepEqual(propData.decision_card.preview.before_filter.exclude, ["internal_debug"]);
    assert.deepEqual(propData.decision_card.preview.after_filter.exclude, ["internal_debug"], "partial update must preserve existing exclude restrictions");

    // 3. Approve with confirm=true + allowMutations=true -> applies filter cleanly!
    const writeMcp = new ConnectionsMcpServer({
      ctx: { client: adminClient, allowMutations: true, env: {}, now: () => clock },
    });
    const applied = await writeMcp.handleMessage({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: {
        name: "connections_update_destination_filter",
        arguments: { workspace: w.slug, destination_id: destId, when: "properties.value_minor >= 50000", confirm: true },
      },
    });
    assert.equal((applied!.result as { structuredContent: { status: string } }).structuredContent.status, "executed");

    // Verify new filter actually filters a $10 purchase on the live server!
    const smallTest = await readMcp.handleMessage({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "connections_test_send",
        arguments: {
          workspace: w.slug,
          destination_id: destId,
          event: {
            event_id: "evt_small_1",
            event_name: "purchase",
            occurred_at: clock.toISOString(),
            consent: { scope: "marketing" },
            properties: { order_id: "ord_small", currency: "USD", value_minor: 1000 },
          },
        },
      },
    });
    assert.equal((smallTest!.result as { structuredContent: { decision: { kind: string } } }).structuredContent.decision.kind, "filtered");

    // 4. Live CLI smoke against the real Hono Admin API
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = "";
    stdout.on("data", (d) => { out += String(d); });
    const exitCode = await runCli(["destinations", w.slug], {
      stdin: new PassThrough(),
      stdout,
      stderr,
      env: { CONNECTIONS_URL: "http://connections.local", CONNECTIONS_ADMIN_KEY: t.deps.adminKey },
      fetch: appFetch,
      now: () => clock,
    });
    assert.equal(exitCode, 0);
    const cliDests = JSON.parse(out) as { destinations: { id: string; event_filter: { exclude?: string[]; when: { op: string } } }[] };
    assert.equal(cliDests.destinations[0]?.event_filter.when.op, "gte");
    assert.deepEqual(cliDests.destinations[0]?.event_filter.exclude, ["internal_debug"]);
  });
});
