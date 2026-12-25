// With the CDP on, the public Shopify app's stores build no profiles. Their events are still stored, and other workspaces are not affected.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { it, type TestContext } from "node:test";
import { createApp } from "../src/app.ts";
import { depsFromEnv } from "../src/config.ts";
import { signShopifyShellRequest } from "../src/sources/shopify-shell-bridge.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";

const SECRET = "shopify-shell-test-secret-0123456789abcdef";
const store = { shopId: "4001", shopDomain: "no-profiles.myshopify.com", installationGeneration: 1 };
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const marketing = { scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" };
const denied = { scope: "denied", analytics_storage: "denied", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" };

async function run(ctx: TestContext, shopifyAppProfiles?: boolean) {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const app = createApp({ ...t.deps, shopifyShellSecret: SECRET, ...(shopifyAppProfiles === undefined ? {} : { shopifyAppProfiles }) });
  const post = async (action: string, body: object) => {
    const path = `/v1/host/shopify/shell/${action}`;
    const raw = JSON.stringify(body);
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = randomBytes(16).toString("hex");
    const res = await app.request(path, { method: "POST", body: raw, headers: {
      "content-type": "application/json", "x-archway-timestamp": timestamp, "x-archway-nonce": nonce,
      "x-archway-signature": signShopifyShellRequest(SECRET, { path, timestamp, nonce, body: raw }),
    } });
    assert.equal(res.status, 200, await res.clone().text());
    return (await res.json()) as { workspaceId: string; pixel: { publishableKey: string } };
  };
  const { workspaceId, pixel } = await post("provision", store);
  const batch = async (events: object[]) => {
    const res = await app.request("/v1/batch", { method: "POST", body: JSON.stringify({ writeKey: pixel.publishableKey,
      events: events.map((event) => ({ occurred_at: ago(120_000), clientId: "browser_one", data: {}, consent: marketing, ...event })) }) });
    assert.equal(res.status, 202, await res.clone().text());
  };
  const checkout = { token: "tok-901", currencyCode: "USD", totalPrice: { amount: 25, currencyCode: "USD" }, order: { id: "901" } };
  await batch([
    { event_id: "view_0001", event_name: "page_viewed" },
    { event_id: "purchase_901", event_name: "checkout_completed", occurred_at: ago(30_000), data: { checkout } },
  ]);
  await post("order-event", { ...store, topic: "orders/paid", body: JSON.stringify({ id: 901, currency: "USD", total_price: "25.00",
    processed_at: ago(60_000), checkout_token: "tok-901", email: "buyer@example.com", customer: { id: 7001 }, line_items: [] }) });
  await batch([{ event_id: "consent_0001", event_name: "consent_updated", occurred_at: ago(10_000), consent: denied }]);

  // The other workspace uses the same server and the ordinary web route.
  const other = await seedWorkspace(t, { slug: "other", scope: "marketing" });
  const web = await app.request("/v1/batch", { method: "POST", body: JSON.stringify({ writeKey: other.writeKey, events: [
    { event_id: "other_view_1", event_name: "page_viewed", occurred_at: ago(60_000), source: "web", identity: { instance_id: "browser_two" }, consent: marketing },
  ] }) });
  assert.equal(web.status, 202, await web.clone().text());

  const count = async (table: string, workspace: string) =>
    (await t.pool.query(`select count(*)::int as n from "${table}" where workspace_id = $1`, [workspace])).rows[0].n as number;
  const tables = (await t.pool.query(`select c.table_name from information_schema.columns c join information_schema.tables b using (table_schema, table_name)
    where c.table_schema = 'public' and c.column_name = 'workspace_id' and b.table_type = 'BASE TABLE' and (c.table_name like 'cdp\\_%' or c.table_name = 'commerce_orders')`)).rows
    .map((row) => row.table_name as string);
  assert.ok(tables.includes("cdp_profiles") && tables.includes("cdp_identities") && tables.includes("commerce_orders"));
  const filled: string[] = [];
  for (const table of tables) if (await count(table, workspaceId) > 0) filled.push(table);
  return { events: await count("events", workspaceId), filled, otherProfiles: await count("cdp_profiles", other.workspaceId) };
}

it("builds no profile, identity or graph order from an app store, and still stores its events", async (ctx) => {
  const { events, filled, otherProfiles } = await run(ctx);
  assert.deepEqual(filled, []);
  assert.equal(events, 4, "the visit, the browser checkout, the paid order and the consent change");
  assert.equal(otherProfiles, 1, "another workspace keeps its profiles");
});

it("builds them when the server's dependencies ask for it", async (ctx) => {
  const { events, filled, otherProfiles } = await run(ctx, true);
  assert.ok(filled.includes("cdp_profiles") && filled.includes("cdp_identities") && filled.includes("commerce_orders"), filled.join());
  assert.equal(events, 4);
  assert.equal(otherProfiles, 1);
});

it("wires CONNECTIONS_SHOPIFY_APP_PROFILES opt-in only when CONNECTIONS_CDP_ENABLED is on", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const baseEnv = {
    DATABASE_URL: t.url,
    CONNECTIONS_ADMIN_KEY: "test-admin-key-0123456789",
    CONNECTIONS_SECRET_KEY: randomBytes(32).toString("base64"),
    CONNECTIONS_MIGRATE: "0",
  };
  const off = await depsFromEnv({ ...baseEnv, CONNECTIONS_CDP_ENABLED: "1" });
  ctx.after(() => off.close());
  assert.equal(off.deps.shopifyAppProfiles, undefined);

  const withoutCdp = await depsFromEnv({ ...baseEnv, CONNECTIONS_CDP_ENABLED: "0", CONNECTIONS_SHOPIFY_APP_PROFILES: "1" });
  ctx.after(() => withoutCdp.close());
  assert.equal(withoutCdp.deps.shopifyAppProfiles, undefined);

  const on = await depsFromEnv({ ...baseEnv, CONNECTIONS_CDP_ENABLED: "1", CONNECTIONS_SHOPIFY_APP_PROFILES: "1" });
  ctx.after(() => on.close());
  assert.equal(on.deps.shopifyAppProfiles, true);
});
