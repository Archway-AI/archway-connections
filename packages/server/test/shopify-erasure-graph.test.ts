// A Shopify customer redaction with the identity graph on, with no ClickHouse: what goes, and what another buyer keeps.
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { it, type TestContext } from "node:test";
import type pg from "pg";
import { insertId as warehouseInsertId, mapClickHouse, mapWarehouseRow, personKeyHash, type EventsRow, type WarehouseEventRow } from "@archwayai/connections-destinations";
import { legacyPhonePersonKeys, type ArchwayEvent } from "@archwayai/connections-spec";
import { createApp } from "../src/app.ts";
import { logConflict } from "../src/cdp/idr.ts";
import { eraseBrowserVisits, eraseOrders, erasePerson, erasureHashOf, profileLockKey } from "../src/lifecycle.ts";
import { unseal } from "../src/secrets.ts";
import { eraseFromClickHouse } from "../src/sinks/clickhouse-log.ts";
import { orderRef } from "../src/sources/shopify-order-refs.ts";
import { runShopifyErasures } from "../src/sources/shopify-shell-erasure.ts";
import { signShopifyShellRequest } from "../src/sources/shopify-shell-bridge.ts";
import { drain } from "../src/worker.ts";
import { createTestApp } from "./helpers.ts";

const SECRET = "shopify-shell-test-secret-0123456789abcdef";
const store = { shopId: "3001", shopDomain: "graph-store.myshopify.com" };
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const emailOf = (customer: number) => `buyer-${customer}@example.com`;
const later = (minutes: number) => () => new Date(Date.now() + minutes * 60_000);

async function setup(ctx: TestContext, cdpEnabled: boolean) {
  const t = await createTestApp({ cdpEnabled });
  ctx.after(() => t.drop());
  const app = createApp({ ...t.deps, shopifyShellSecret: SECRET, shopifyAppProfiles: true });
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
    return (await res.json()) as { pixel: { publishableKey: string } };
  };
  const key = (await post("provision", { ...store, installationGeneration: 1 })).pixel.publishableKey;
  const marketing = { scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" };
  const pixel = async (event: object) => {
    const res = await app.request("/v1/batch", { method: "POST", body: JSON.stringify({ writeKey: key, events: [{ occurred_at: ago(120_000), clientId: "shared_browser", data: {}, consent: marketing, ...event }] }) });
    assert.equal(res.status, 202, await res.clone().text());
  };
  const completed = (order: string, over: object = {}) => pixel({ event_id: `purchase_${order}`, event_name: "checkout_completed", occurred_at: ago(30_000),
    data: { checkout: { token: `tok-${order}`, currencyCode: "USD", totalPrice: { amount: 25, currencyCode: "USD" }, order: { id: order } } }, ...over });
  const paid = (order: string, customer: number, extra: object = {}) => post("order-event", { ...store, installationGeneration: 1, topic: "orders/paid",
    body: JSON.stringify({ id: Number(order), currency: "USD", total_price: "25.00", processed_at: ago(60_000), checkout_token: `tok-${order}`, email: emailOf(customer), customer: { id: customer }, line_items: [], ...extra }) });
  const redact = (customer: number | undefined, orders?: string[], extraCustomer: object = {}) => post("redact-customer", { ...store,
    body: JSON.stringify({ customer: { ...(customer === undefined ? {} : { id: customer }), ...extraCustomer }, ...(orders ? { orders_to_redact: orders.map(Number) } : {}) }) });
  const rows = async (query: string, values: unknown[] = []) => (await t.pool.query(query, values)).rows as Record<string, unknown>[];
  return { t, post, pixel, completed, paid, redact, rows };
}

const runs = [false, true].flatMap((orderFirst) => [false, true].flatMap((listed) =>
  [7001, 7002].map((erased) => ({ orderFirst, listed, erased }))));

for (const { orderFirst, listed, erased } of runs) {
  it(`identity graph: redacting buyer ${erased === 7001 ? "one" : "two"} of a shared browser, ${orderFirst ? "order" : "browser"} first, ${listed ? "with" : "without"} an order list`, async (ctx) => {
    const { t, pixel, completed, paid, redact, rows } = await setup(ctx, true);
    const orders = { 7001: "551", 7002: "772" } as const;
    await pixel({ event_id: "view_0001", event_name: "page_viewed" });
    for (const customer of [7001, 7002] as const) {
      if (orderFirst) await paid(orders[customer], customer);
      await completed(orders[customer]);
      if (!orderFirst) await paid(orders[customer], customer);
    }
    await drain(t.deps);
    const kept = erased === 7001 ? 7002 : 7001;
    const [gone, theirs] = [orders[erased as 7001 | 7002], orders[kept]];
    const emailHash = createHash("sha256").update(emailOf(erased)).digest("hex");
    const snapshot = async () => ({
      events: await rows("select event_id, event_name, properties from cdp_events where event_id = $1", [`purchase_${theirs}`]),
      orders: await rows("select order_id, total_minor, currency, status from commerce_orders where order_id = $1", [theirs]),
      identities: await rows("select id_type, id_value_norm, profile_id from cdp_identities where id_value_norm = $1", [String(kept)]),
      profiles: await rows("select p.profile_id from cdp_profiles p join cdp_identities i using (workspace_id, profile_id) where i.id_value_norm = $1", [String(kept)]),
    });
    const { id: workspaceId } = (await rows("select id from workspaces"))[0]!;
    // As the graph logs a clash: a buyer's value and event, against a profile that is not being erased.
    const otherProfile = randomUUID();
    const clash = (customer: number, order: string) => logConflict(t.deps, workspaceId as string,
      { reason: "strict_auth_collision", idType: "customer_id", idValueNorm: String(customer) }, `purchase_${order}`, otherProfile);
    await clash(erased, gone);
    await clash(kept, theirs);
    const conflicts = async () => (await rows("select count(*)::int as n from cdp_idr_conflicts"))[0]!.n as number;
    const logged = await conflicts();
    const before = await snapshot();
    assert.equal(before.events.length, 1, "the graph holds the other buyer's order");
    assert.equal(before.orders.length, 1);

    await redact(erased, listed ? [gone] : undefined);
    for (const now of [t.deps.now, later(60)]) {
      assert.deepEqual(await runShopifyErasures({ ...t.deps, ...(now ? { now } : {}) }), { done: 1, failed: 0 });
      assert.deepEqual(await snapshot(), before, "the other buyer's rows");
      assert.deepEqual(await rows("select 1 from cdp_events where event_id = any($1)", [[`purchase_${gone}`]]), [], "cdp_events");
      assert.deepEqual(await rows("select 1 from commerce_orders where order_id = $1", [gone]), [], "commerce_orders");
      assert.deepEqual(await rows("select 1 from cdp_identities where id_value_norm = any($1)", [[String(erased), emailHash]]), [], "cdp_identities");
      assert.equal(await conflicts(), logged - 1, "the clash that names the buyer goes, and the other stays");
      // No row left under a profile that is gone, and no profile left with nothing on it.
      const tables = await rows("select table_name from information_schema.columns where table_schema = 'public' and column_name = 'profile_id'");
      for (const { table_name } of tables) {
        assert.deepEqual(await rows(`select 1 from "${table_name}" x where profile_id is not null and not exists (select 1 from cdp_profiles p where p.profile_id = x.profile_id)`), [], `${table_name} points at a removed profile`);
      }
      assert.deepEqual(await rows(`select profile_id from cdp_profiles p where not exists (select 1 from cdp_events c where c.profile_id = p.profile_id)
        and not exists (select 1 from commerce_orders c where c.profile_id = p.profile_id)
        and not exists (select 1 from cdp_identities i where i.profile_id = p.profile_id and i.priority < 40)`), [], "empty profiles");
      // Every table of the workspace, by the forms a random ID cannot match.
      const all = await rows(`select c.table_name from information_schema.columns c join information_schema.tables b using (table_schema, table_name)
        where c.table_schema = 'public' and c.column_name = 'workspace_id' and b.table_type = 'BASE TABLE'`);
      for (const { table_name } of all) {
        const held = JSON.stringify(await rows(`select to_jsonb(x) as row from "${table_name}" x`));
        for (const trace of [emailOf(erased), emailHash, `"${erased}"`, `uid:${erased}"`, `purchase_${gone}`, `refund_${gone}_`, `"${gone}"`, `tok-${gone}`]) {
          assert.ok(!held.includes(trace), `${trace} is still held in ${table_name}`);
        }
      }
    }
  });
}

for (const orderFirst of [false, true]) {
  it(`identity graph: a buyer alone on a browser leaves nothing, ${orderFirst ? "order" : "browser"} first, without an order list`, async (ctx) => {
    const { t, pixel, completed, paid, redact, rows } = await setup(ctx, true);
    await pixel({ event_id: "view_0001", event_name: "page_viewed" });
    if (orderFirst) await paid("551", 7001);
    await completed("551");
    if (!orderFirst) await paid("551", 7001);
    await drain(t.deps);
    const profiles = (await rows("select profile_id from cdp_profiles")).map((r) => erasureHashOf(`profile:${r.profile_id}`));
    assert.ok(profiles.length);
    await redact(7001);
    assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
    const blocked = await rows("select person_key_hash from privacy_erasure_tombstones where person_key_hash = any($1)", [profiles]);
    assert.equal(blocked.length, profiles.length, "nothing can be written under a removed profile");
    for (const table of ["events", "cdp_profiles", "cdp_identities", "cdp_events", "commerce_orders", "cdp_consent_ledger", "cdp_channel_endpoints"]) {
      assert.deepEqual(await rows(`select to_jsonb(x) as row from ${table} x`), [], table);
    }
  });
}

it("identity graph: a named order's refund goes from the graph after retention has dropped the stored events", async (ctx) => {
  const { t, completed, paid, redact, post, rows } = await setup(ctx, true);
  // Order first: the graph never learns whose profile holds it.
  await paid("551", 7001);
  await completed("551");
  await post("order-event", { ...store, installationGeneration: 1, topic: "order_transactions/create",
    body: JSON.stringify({ id: 9551, order_id: 551, kind: "refund", status: "success", amount: "5.00", currency: "USD", processed_at: ago(1000) }) });
  await drain(t.deps);
  assert.equal((await rows("select 1 from cdp_events where event_id = 'refund_551_9551'")).length, 1);
  await rows("delete from events");
  await redact(7001, ["551"]);
  assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
  assert.deepEqual(await rows("select event_id from cdp_events"), []);
  assert.deepEqual(await rows("select order_id from commerce_orders"), []);
});

it("a redaction by customer ID alone removes the pixel's checkout row of an order stored with that ID and no browser", async (ctx) => {
  const { t, completed, paid, redact, rows } = await setup(ctx, false);
  await completed("551", { clientId: undefined });
  await paid("551", 7001);
  await drain(t.deps);
  assert.equal((await rows("select 1 from events")).length, 2);
  await redact(7001);
  assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
  assert.deepEqual(await rows("select event_id, trust from events"), []);
});

it("sweeps what a browser sends late from Postgres when there is no other copy", async (ctx) => {
  const { t, pixel, completed, paid, redact, rows } = await setup(ctx, false);
  await completed("551");
  await paid("551", 7001);
  await drain(t.deps);
  await redact(7001);
  assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
  await pixel({ event_id: "late_view_0001", event_name: "page_viewed" });
  assert.equal((await rows("select 1 from events")).length, 1);
  assert.deepEqual(await runShopifyErasures({ ...t.deps, now: later(60) }), { done: 1, failed: 0 });
  assert.deepEqual(await rows("select event_id from events"), []);
  assert.deepEqual(await rows("select 1 from shopify_erasures"), []);
});

// --- Regression tests for the 3 Shopify CDP redaction / deadlock bugs ---

it("identity graph (Bug 1a): redacting by customer ID alone erases checkout email added when order arrived first", async (ctx) => {
  const { t, completed, paid, redact, rows } = await setup(ctx, true);
  const email = "order-first-checkout@example.com";
  const emailHash = createHash("sha256").update(email).digest("hex");
  // Order arrives first under unknown consent (strips user_id & email, keeps customer_ref + checkout_ref).
  await paid("551", 7001, { email });
  // Browser checkout_completed arrives second with marketing consent and checkout.email (pixel never carries user_id).
  await completed("551", {
    data: { checkout: { token: "tok-551", email, currencyCode: "USD", totalPrice: { amount: 25, currencyCode: "USD" }, order: { id: "551" } } },
  });
  await drain(t.deps);
  assert.equal((await rows("select 1 from cdp_channel_endpoints where address_or_token = $1", [email])).length, 1);
  assert.equal((await rows("select 1 from cdp_identities where id_type = 'email_hash' and id_value_norm = $1", [emailHash])).length, 1);

  // Redact request names ONLY customer.id — no email and no order list.
  await redact(7001);
  assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
  assert.deepEqual(await rows("select address_or_token from cdp_channel_endpoints where address_or_token = $1", [email]), []);
  assert.deepEqual(await rows("select id_value_norm from cdp_identities where id_value_norm = $1", [emailHash]), []);
  assert.deepEqual(await rows("select profile_id from cdp_profiles"), []);
  assert.deepEqual(await rows("select event_id from cdp_events"), []);
  assert.deepEqual(await rows("select order_id from commerce_orders"), []);
});

it("identity graph (Bug 1b): redacting without email erases a separate contact-step email linked by checkout token, keeping other buyers", async (ctx) => {
  const { t, pixel, completed, paid, redact, rows } = await setup(ctx, true);
  const contactEmail = "contact-step-buyer1@example.com";
  const contactHash = createHash("sha256").update(contactEmail).digest("hex");
  const otherEmail = emailOf(7002);
  // Buyer 1 enters a different email on checkout_contact_info_submitted (creates email-only profile/endpoint).
  await pixel({
    event_id: "contact_551",
    event_name: "checkout_contact_info_submitted",
    occurred_at: ago(45_000),
    data: { checkout: { token: "tok-551", email: contactEmail } },
  });
  await completed("551");
  await paid("551", 7001);
  // Buyer 2 checks out on the same shared browser.
  await completed("772");
  await paid("772", 7002);
  await drain(t.deps);

  assert.equal((await rows("select 1 from cdp_channel_endpoints where address_or_token = $1", [contactEmail])).length, 1);
  await redact(7001);
  assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });

  assert.deepEqual(await rows("select address_or_token from cdp_channel_endpoints where address_or_token = $1", [contactEmail]), []);
  assert.deepEqual(await rows("select id_value_norm from cdp_identities where id_value_norm = $1", [contactHash]), []);
  assert.deepEqual(await rows("select event_id from events where event_id = 'contact_551'"), []);
  // Buyer 2 stays completely intact.
  assert.equal((await rows("select 1 from cdp_channel_endpoints where address_or_token = $1", [otherEmail])).length, 1);
  assert.equal((await rows("select 1 from commerce_orders where order_id = '772'")).length, 1);
});

it("identity graph (Bug 1c): redacting without email after retention erases email on a split/separate profile via cdp_events.erasure_hashes", async (ctx) => {
  const { t, pixel, completed, paid, redact, rows } = await setup(ctx, true);
  const email = "split-profile-buyer@example.com";
  const emailHash = createHash("sha256").update(email).digest("hex");
  // Step 1: Email-only profile P_email created from checkout contact step on browser A.
  await pixel({
    event_id: "contact_prior",
    event_name: "checkout_contact_info_submitted",
    clientId: "browser_a",
    occurred_at: ago(120_000),
    data: { checkout: { token: "tok-prior", email } },
  });
  // Step 2: Customer-ID-only profile P_cust created from an analytics-only order on browser B (no email stored).
  const analytics = { scope: "analytics", analytics_storage: "granted", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" };
  await completed("550", { clientId: "browser_b", consent: analytics, occurred_at: ago(90_000) });
  await paid("550", 7001, { email });
  // Step 3: Marketing order 551 carries BOTH customer_id 7001 and email -> attaches to P_cust while email_hash/endpoint stay on P_email.
  await completed("551", { clientId: "browser_b", occurred_at: ago(30_000) });
  await paid("551", 7001, { email });
  await drain(t.deps);

  assert.equal((await rows("select count(*)::int as n from cdp_profiles"))[0]!.n, 2, "separate P_email and P_cust profiles");
  assert.equal((await rows("select 1 from cdp_channel_endpoints where address_or_token = $1", [email])).length, 1);
  // Retention deletes raw events before redaction arrives.
  await rows("delete from events");

  await redact(7001, ["550", "551"]);
  assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
  assert.deepEqual(await rows("select address_or_token from cdp_channel_endpoints where address_or_token = $1", [email]), []);
  assert.deepEqual(await rows("select id_value_norm from cdp_identities where id_value_norm = $1", [emailHash]), []);
  assert.deepEqual(await rows("select profile_id from cdp_profiles"), []);
  assert.deepEqual(await rows("select order_id from commerce_orders"), []);
});

it("identity graph (Bug 1d): redacting a guest order listed in orders_to_redact without customer email erases the guest email from the graph", async (ctx) => {
  const { t, completed, post, redact, rows } = await setup(ctx, true);
  const guestEmail = "guest-only@example.com";
  const guestHash = createHash("sha256").update(guestEmail).digest("hex");
  await completed("551", {
    data: { checkout: { token: "tok-551", email: guestEmail, currencyCode: "USD", totalPrice: { amount: 25, currencyCode: "USD" }, order: { id: "551" } } },
  });
  await post("order-event", {
    ...store,
    installationGeneration: 1,
    topic: "orders/paid",
    body: JSON.stringify({ id: 551, currency: "USD", total_price: "25.00", processed_at: ago(60_000), checkout_token: "tok-551", email: guestEmail, line_items: [] }),
  });
  await drain(t.deps);
  assert.equal((await rows("select 1 from cdp_channel_endpoints where address_or_token = $1", [guestEmail])).length, 1);

  await redact(undefined, ["551"]);
  assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
  assert.deepEqual(await rows("select address_or_token from cdp_channel_endpoints where address_or_token = $1", [guestEmail]), []);
  assert.deepEqual(await rows("select id_value_norm from cdp_identities where id_value_norm = $1", [guestHash]), []);
  assert.deepEqual(await rows("select profile_id from cdp_profiles"), []);
});

it("identity graph (Bug 3): after retention deletes old events, redacting buyer 1 keeps buyer 2's graph order and refund on a shared browser", async (ctx) => {
  const { t, pixel, completed, paid, post, redact, rows } = await setup(ctx, true);
  await pixel({ event_id: "view_0001", event_name: "page_viewed" });
  // Buyer 1 purchases browser-first so P1 owns shared_browser + customer_id 7001.
  await completed("551");
  await paid("551", 7001);
  // Buyer 2 purchases order-first on the SAME shared_browser so purchase_772 and refund_772_9772 land on P1 with only iid:shared_browser.
  await paid("772", 7002);
  await completed("772");
  await post("order-event", {
    ...store,
    installationGeneration: 1,
    topic: "order_transactions/create",
    body: JSON.stringify({ id: 9772, order_id: 772, kind: "refund", status: "success", amount: "5.00", currency: "USD", processed_at: ago(1000) }),
  });
  await drain(t.deps);

  // Confirm both orders sit on P1 before retention deletes raw events.
  const beforeProfiles = await rows("select order_id, profile_id from commerce_orders order by order_id");
  assert.equal(beforeProfiles.length, 2);
  assert.equal(beforeProfiles[0]!.profile_id, beforeProfiles[1]!.profile_id, "buyer 2 order shares buyer 1 profile before redaction");

  // Simulate retention deleting old raw events.
  await rows("delete from events");

  // Redact buyer 1 (7001, order 551).
  await redact(7001, ["551"]);
  for (const now of [t.deps.now, later(60)]) {
    assert.deepEqual(await runShopifyErasures({ ...t.deps, ...(now ? { now } : {}) }), { done: 1, failed: 0 });
  }

  // Buyer 1 must be completely gone (including anonymous page view, order 551, profile P1, email, customer_id 7001).
  const email1Hash = createHash("sha256").update(emailOf(7001)).digest("hex");
  assert.deepEqual(await rows("select event_id from cdp_events where event_id in ('view_0001', 'purchase_551')"), []);
  assert.deepEqual(await rows("select order_id from commerce_orders where order_id = '551'"), []);
  assert.deepEqual(await rows("select id_value_norm from cdp_identities where id_value_norm in ('7001', $1)", [email1Hash]), []);
  assert.deepEqual(await rows("select address_or_token from cdp_channel_endpoints where address_or_token = $1", [emailOf(7001)]), []);

  // Buyer 2's graph order 772 and refund_772_9772 must SURVIVE on a valid profile!
  assert.deepEqual(
    (await rows("select order_id, total_minor::int as total_minor, currency from commerce_orders order by order_id")),
    [{ order_id: "772", total_minor: 2500, currency: "USD" }],
  );
  assert.deepEqual(
    (await rows("select event_id from cdp_events order by event_id")).map((r) => r.event_id),
    ["purchase_772", "refund_772_9772"],
  );
  assert.deepEqual(
    await rows("select 1 from commerce_orders o where not exists (select 1 from cdp_profiles p where p.profile_id = o.profile_id)"),
    [],
    "no dangling commerce_orders.profile_id",
  );
  assert.deepEqual(
    await rows("select 1 from cdp_events e where not exists (select 1 from cdp_profiles p where p.profile_id = e.profile_id)"),
    [],
    "no dangling cdp_events.profile_id",
  );
});

it("identity graph (Bug 2): concurrent redactions and incoming pixel/order events never deadlock (zero 40P01)", async (ctx) => {
  const { t, pixel, completed, paid, redact, rows } = await setup(ctx, true);
  const deadlocks: string[] = [];
  const loggedDeps = {
    ...t.deps,
    log: (line: Record<string, unknown>) => {
      if (line.code === "40P01" || String(line.error ?? "").includes("deadlock")) {
        deadlocks.push(JSON.stringify(line));
      }
    },
  };

  // Seed 6 buyers sharing a browser (interleaving order-first and browser-first) and race erasures against concurrent incoming events.
  for (let round = 0; round < 6; round++) {
    const cust = 8100 + round;
    const ord = String(9100 + round);
    await pixel({ event_id: `pre_view_${round}`, event_name: "page_viewed" });
    await paid(ord, cust);
    await redact(cust, [ord]);

    const results = await Promise.all([
      runShopifyErasures(loggedDeps),
      completed(ord).catch((err) => ({ err })),
      pixel({ event_id: `race_view_${round}`, event_name: "page_viewed" }).catch((err) => ({ err })),
      paid(String(9200 + round), 8200 + round).catch((err) => ({ err })),
      completed(String(9200 + round)).catch((err) => ({ err })),
    ]);

    const erasureRes = results[0] as { done: number; failed: number };
    assert.equal(erasureRes.failed, 0, `redaction failed in round ${round}: ${deadlocks.join("; ")}`);
    for (const r of results.slice(1)) {
      if (r && typeof r === "object" && "err" in r) {
        assert.fail(`incoming event threw during concurrent redaction in round ${round}: ${String(r.err)}`);
      }
    }
  }
  assert.deepEqual(deadlocks, [], `observed deadlocks: ${deadlocks.join("; ")}`);
  // All surviving 820x buyers must still have their orders.
  assert.equal((await rows("select count(*)::int as n from commerce_orders where order_id like '920%'"))[0]!.n, 6);
});

it("identity graph (Bug 2 deterministic): eraseOrders and eraseBrowserVisits lock profiles before events (no AB-BA 40P01 deadlock with incoming events)", async (ctx) => {
  const { t, pixel, completed, paid, rows } = await setup(ctx, true);
  await pixel({ event_id: "view_deadlock_1", event_name: "page_viewed" });
  await completed("551");
  await paid("551", 7001);
  await drain(t.deps);

  const wsId = String((await rows("select id from workspaces"))[0]!.id);
  const profileId = String((await rows("select profile_id from commerce_orders where order_id = '551'"))[0]!.profile_id);
  const pLock = profileLockKey(wsId, profileId);

  const waitForAdvisoryWaiter = async () => {
    for (let i = 0; i < 100; i++) {
      const waiting = await rows(
        "select 1 from pg_locks where locktype = 'advisory' and not granted and pid <> pg_backend_pid()",
      );
      if (waiting.length > 0) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("timed out waiting for redaction transaction to block on profile advisory lock");
  };

  // Case 1: eraseOrders vs incoming event holding profile advisory lock then locking `events` row FOR UPDATE (enrichServerPurchaseFromLateBrowser pattern).
  {
    const holder = await t.pool.connect();
    let orderErasePromise: Promise<number> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [pLock]);
      orderErasePromise = eraseOrders(t.deps, wsId, ["551"]);
      await waitForAdvisoryWaiter();
      // If eraseOrders already deleted/locked `events` before taking `pLock`, this triggers 40P01 immediately!
      await holder.query("SELECT id FROM events WHERE workspace_id = $1 AND event_id = 'purchase_551' FOR UPDATE", [wsId]);
      await holder.query("COMMIT");
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      holder.release();
    }
    await orderErasePromise;
  }

  // Case 2: eraseBrowserVisits vs incoming event holding profile advisory lock then locking anonymous `events` row FOR UPDATE.
  {
    const holder = await t.pool.connect();
    let visitErasePromise: Promise<number> | undefined;
    try {
      await holder.query("BEGIN");
      await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [pLock]);
      visitErasePromise = eraseBrowserVisits(t.deps, wsId, ["iid:shared_browser"]);
      await waitForAdvisoryWaiter();
      // If eraseBrowserVisits already deleted/locked `events` before taking `pLock`, this triggers 40P01 immediately!
      await holder.query("SELECT id FROM events WHERE workspace_id = $1 AND event_id = 'view_deadlock_1' FOR UPDATE", [wsId]);
      await holder.query("COMMIT");
    } finally {
      await holder.query("ROLLBACK").catch(() => {});
      holder.release();
    }
    await visitErasePromise;
  }

  assert.deepEqual(await rows("select event_id from events where event_id in ('purchase_551', 'view_deadlock_1')"), []);
  assert.deepEqual(await rows("select order_id from commerce_orders where order_id = '551'"), []);
});

it("identity graph (post-retention single buyer): redacting by customer ID alone with empty orders_to_redact removes buyer's orders, refunds, and split email profile after events are pruned", async (ctx) => {
  const { t, pixel, completed, paid, post, redact, rows } = await setup(ctx, true);
  const email = "post-retention-solo@example.com";
  const emailHash = createHash("sha256").update(email).digest("hex");
  // Step 1: separate email-only profile P_email created from checkout contact step on browser A.
  await pixel({
    event_id: "contact_solo_prior",
    event_name: "checkout_contact_info_submitted",
    clientId: "browser_solo_a",
    occurred_at: ago(180_000),
    data: { checkout: { token: "tok-solo-prior", email } },
  });
  // Step 2: separate customer-ID-only profile P_cust created from analytics-only order 600 on browser B (no email stored).
  const analytics = { scope: "analytics", analytics_storage: "granted", ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied" };
  await completed("600", { clientId: "browser_solo_b", consent: analytics, occurred_at: ago(120_000) });
  await paid("600", 7001, { email });
  // Step 3: marketing order 601 carries BOTH customer_id 7001 and email -> attaches to P_cust while email_hash/endpoint stay on P_email, plus refund_601_9601.
  await completed("601", { clientId: "browser_solo_b", occurred_at: ago(60_000) });
  await paid("601", 7001, { email });
  await post("order-event", {
    ...store,
    installationGeneration: 1,
    topic: "order_transactions/create",
    body: JSON.stringify({ id: 9601, order_id: 601, kind: "refund", status: "success", amount: "5.00", currency: "USD", processed_at: ago(30_000) }),
  });
  await drain(t.deps);
  assert.equal((await rows("select count(*)::int as n from cdp_profiles"))[0]!.n, 2, "separate P_email and P_cust profiles");

  // Retention prunes raw events before redaction arrives, and Shopify omits orders_to_redact and email.
  await rows("delete from events");
  await redact(7001, []);
  assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });

  assert.deepEqual(await rows("select address_or_token from cdp_channel_endpoints where address_or_token = $1", [email]), []);
  assert.deepEqual(await rows("select id_value_norm from cdp_identities where id_value_norm in ('7001', $1)", [emailHash]), []);
  assert.deepEqual(await rows("select order_id from commerce_orders"), []);
  assert.deepEqual(await rows("select event_id from cdp_events"), []);
  assert.deepEqual(await rows("select profile_id from cdp_profiles"), []);
});

it("identity graph (N1 insertion race): checkout-contact email arriving after initial discovery is captured inside eraseOrders and erased", async (ctx) => {
  const { t, pixel, completed, paid, redact, rows } = await setup(ctx, true);
  const lateEmail = "late-race-contact@example.com";
  const lateEmailHash = createHash("sha256").update(lateEmail).digest("hex");
  const sinkCalls: Array<{ personKeys: string[]; eventIds: string[] }> = [];
  const sinkDeps = {
    ...t.deps,
    erasureSinks: [{
      name: "mock-sink",
      erase: async (input: { personKeys: string[]; eventIds: string[] }) => {
        sinkCalls.push({ personKeys: [...input.personKeys], eventIds: [...input.eventIds] });
      },
    }],
  };

  await completed("551", { clientId: "browser_1" });
  await paid("551", 7001);
  await drain(t.deps);
  await redact(7001, ["551"]);

  // Intercept the initial `keepScope` UPDATE on `shopify_erasures` (right after initial discovery, BEFORE eraseOrders runs)
  // and commit a brand-new checkout-contact event with an omitted email on a separate browser/profile before resuming!
  const reached = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let intercepted = false;
  const appPool = t.deps.db.$client;
  const origConnect = appPool.connect.bind(appPool) as (...args: unknown[]) => Promise<pg.PoolClient>;
  const origPoolQuery = appPool.query.bind(appPool) as (...args: unknown[]) => unknown;
  const wrapQuery = (orig: (...args: unknown[]) => unknown) => (...args: unknown[]) => {
    const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? "";
    if (!intercepted && text.includes('update "shopify_erasures" set "scope_sealed"')) {
      intercepted = true;
      const res = orig(...args);
      reached.resolve();
      return Promise.resolve(res).then((v) => resume.promise.then(() => v));
    }
    return orig(...args);
  };
  (appPool as unknown as { connect: (...args: unknown[]) => Promise<pg.PoolClient> }).connect = async (...args: unknown[]) => {
    const client = await origConnect(...args);
    const cq = client.query.bind(client) as (...a: unknown[]) => unknown;
    (client as unknown as { query: (...a: unknown[]) => unknown }).query = wrapQuery(cq);
    return client;
  };
  (appPool as unknown as { query: (...args: unknown[]) => unknown }).query = wrapQuery(origPoolQuery);

  let runPromise: Promise<{ done: number; failed: number }> | undefined;
  try {
    runPromise = runShopifyErasures(sinkDeps);
    await reached.promise;
    // Restore pool hooks immediately so the racing pixel event executes normally without interception.
    (appPool as unknown as { connect: unknown }).connect = origConnect;
    (appPool as unknown as { query: unknown }).query = origPoolQuery;

    await pixel({
      event_id: "late_contact_551",
      event_name: "checkout_contact_info_submitted",
      clientId: "browser_late_race",
      occurred_at: ago(5_000),
      data: { checkout: { token: "tok-551", email: lateEmail } },
    });
    await pixel({
      event_id: "late_anon_view_551",
      event_name: "page_viewed",
      clientId: "browser_late_race",
      occurred_at: ago(6_000),
    });
    assert.equal((await rows("select 1 from cdp_channel_endpoints where address_or_token = $1", [lateEmail])).length, 1);
    resume.resolve();
    assert.deepEqual(await runPromise, { done: 1, failed: 0 });
  } finally {
    (appPool as unknown as { connect: unknown }).connect = origConnect;
    (appPool as unknown as { query: unknown }).query = origPoolQuery;
    resume.resolve();
  }

  assert.deepEqual(await rows("select event_id from events where event_id in ('late_contact_551', 'late_anon_view_551', 'purchase_551')"), []);
  assert.deepEqual(await rows("select address_or_token from cdp_channel_endpoints where address_or_token = $1", [lateEmail]), []);
  assert.deepEqual(await rows("select id_value_norm from cdp_identities where id_value_norm = $1", [lateEmailHash]), []);
  assert.deepEqual(await rows("select profile_id from cdp_profiles"), []);
  assert.ok(
    sinkCalls.some((c) => c.personKeys.includes(`em:${lateEmailHash}`)),
    `downstream sink must receive late-discovered email key, saw: ${JSON.stringify(sinkCalls)}`,
  );
});

it("identity graph (N1 crash recovery): interrupting after eraseOrders commits still erases newly discovered email profile on retry from scope_sealed", async (ctx) => {
  const { t, pixel, completed, paid, redact, rows } = await setup(ctx, true);
  const crashEmail = "crash-recovery-contact@example.com";
  const crashEmailHash = createHash("sha256").update(crashEmail).digest("hex");

  await completed("551", { clientId: "browser_crash_1" });
  await paid("551", 7001);
  await pixel({
    event_id: "crash_contact_551",
    event_name: "checkout_contact_info_submitted",
    clientId: "browser_crash_2",
    occurred_at: ago(10_000),
    data: { checkout: { token: "tok-551", email: crashEmail } },
  });
  await drain(t.deps);
  assert.equal((await rows("select 1 from cdp_channel_endpoints where address_or_token = $1", [crashEmail])).length, 1);

  await redact(7001, ["551"]);
  // Inject a crash inside `erasePerson` (right after `eraseOrders` has committed and deleted `crash_contact_551` from `events`!).
  await rows("create or replace function fail_person_tombstone() returns trigger language plpgsql as $$ begin raise exception 'simulated crash before erasePerson commits'; end $$");
  await rows("create trigger fail_person_tombstone before insert on privacy_erasure_tombstones for each row execute function fail_person_tombstone()");
  try {
    const failedRun = await runShopifyErasures(t.deps);
    assert.deepEqual(failedRun, { done: 0, failed: 1 });
  } finally {
    await rows("drop trigger fail_person_tombstone on privacy_erasure_tombstones");
  }

  // `crash_contact_551` was already deleted from `events` by `eraseOrders`, while `crashEmail` still sits in the CDP graph!
  assert.deepEqual(await rows("select event_id from events where event_id = 'crash_contact_551'"), []);
  assert.equal((await rows("select 1 from cdp_channel_endpoints where address_or_token = $1", [crashEmail])).length, 1);

  // Resume the job from `scope_sealed` alone (simulating process restart after crash): must still erase `crashEmail` completely!
  await rows("update shopify_erasures set run_after = now() - interval '1 second', leased_until = null");
  assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
  assert.deepEqual(await rows("select address_or_token from cdp_channel_endpoints where address_or_token = $1", [crashEmail]), []);
  assert.deepEqual(await rows("select id_value_norm from cdp_identities where id_value_norm = $1", [crashEmailHash]), []);
  assert.deepEqual(await rows("select profile_id from cdp_profiles"), []);
});

it("identity graph (N2 ownership conflict): untrusted browser event linking buyer A's order ID to buyer B's checkout/email never erases or tombstones buyer B", async (ctx) => {
  const { t, pixel, completed, paid, redact, rows } = await setup(ctx, true);
  const buyerAEmail = "buyer-a-legit@example.com";
  const buyerBEmail = "buyer-b-innocent@example.com";
  const buyerBHash = createHash("sha256").update(buyerBEmail).digest("hex");

  // Buyer A legitimate order 551 with verified checkout tok-551.
  await completed("551", { clientId: "browser_a" });
  await paid("551", 7001, { email: buyerAEmail });

  // Buyer B legitimate visit, checkout tok-772, and order 772.
  await pixel({ event_id: "view_buyer_b", event_name: "page_viewed", clientId: "browser_b", occurred_at: ago(90_000) });
  await pixel({
    event_id: "contact_buyer_b",
    event_name: "checkout_contact_info_submitted",
    clientId: "browser_b",
    occurred_at: ago(70_000),
    data: { checkout: { token: "tok-772", email: buyerBEmail } },
  });
  await completed("772", { clientId: "browser_b" });
  await paid("772", 7002, { email: buyerBEmail });

  // Untrusted browser event on browser_b falsely pairs Buyer A's order ID 551 with Buyer B's checkout token tok-772 and email!
  await pixel({
    event_id: "spoofed_order_551_on_b",
    event_name: "checkout_started",
    clientId: "browser_b",
    occurred_at: ago(20_000),
    data: { checkout: { token: "tok-772", email: buyerBEmail, order: { id: "551" } } },
  });
  await drain(t.deps);

  // Redact Buyer A (7001, order 551) without email.
  await redact(7001, ["551"]);
  assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });

  // Buyer A is completely erased.
  assert.deepEqual(await rows("select address_or_token from cdp_channel_endpoints where address_or_token = $1", [buyerAEmail]), []);
  assert.deepEqual(await rows("select order_id from commerce_orders where order_id = '551'"), []);

  // Buyer B's unrelated history, profile, email endpoint, order 772, and anonymous visit on browser_b must ALL stay intact and un-tombstoned!
  assert.equal((await rows("select 1 from cdp_channel_endpoints where address_or_token = $1", [buyerBEmail])).length, 1);
  assert.equal((await rows("select 1 from cdp_identities where id_value_norm = $1", [buyerBHash])).length, 1);
  assert.equal((await rows("select 1 from commerce_orders where order_id = '772'")).length, 1);
  assert.equal((await rows("select 1 from events where event_id = 'view_buyer_b'")).length, 1);
  assert.deepEqual(
    await rows("select 1 from privacy_erasure_tombstones where person_key_hash = $1", [erasureHashOf(`em:${buyerBHash}`)]),
    [],
    "buyer B email must NOT be tombstoned",
  );
});

it("identity graph (N3 refund lock ordering): late purchase enrichment locks separately resolved refund profiles before row DML (no 40P01 deadlock with erasure)", async (ctx) => {
  const { t, pixel, completed, paid, post, rows } = await setup(ctx, true);
  const refundOwnerEmail = "separate-refund-profile@example.com";
  const refundOwnerHash = createHash("sha256").update(refundOwnerEmail).digest("hex");

  // 1. Seed a separate existing profile P_refund owning refundOwnerEmail.
  await pixel({
    event_id: "seed_refund_owner",
    event_name: "checkout_contact_info_submitted",
    clientId: "browser_refund_owner",
    occurred_at: ago(180_000),
    data: { checkout: { token: "tok-other", email: refundOwnerEmail } },
  });
  await drain(t.deps);
  const wsId = String((await rows("select id from workspaces"))[0]!.id);
  const refundProfileId = String(
    (await rows("select profile_id from cdp_identities where id_type = 'email_hash' and id_value_norm = $1", [refundOwnerHash]))[0]!.profile_id,
  );

  // 2. Seed an unconsented server purchase_551 (order-first -> person_keys = [], checkout_ref = H(tok-551))
  //    AND an existing server refund_551_9551 for order 551 whose person_keys names refundOwnerEmail (P_refund)!
  await paid("551", 7001, { email: "buyer-purchase@example.com" });
  await post("order-event", {
    ...store,
    installationGeneration: 1,
    topic: "order_transactions/create",
    body: JSON.stringify({ id: 9551, order_id: 551, kind: "refund", status: "success", amount: "5.00", currency: "USD", processed_at: ago(30_000) }),
  });
  // Attach refundOwnerEmail's key directly onto the stored refund row (simulating a refund carrying a key absent from purchase_551 and the browser event).
  await rows(
    "update events set person_keys = array_append(person_keys, $1) where workspace_id = $2 and event_id = 'refund_551_9551'",
    [`em:${refundOwnerHash}`, wsId],
  );

  const pLock = profileLockKey(wsId, refundProfileId);
  const waitForAdvisoryWaiter = async () => {
    for (let i = 0; i < 120; i++) {
      const waiting = await rows(
        "select 1 from pg_locks where locktype = 'advisory' and not granted and pid <> pg_backend_pid()",
      );
      if (waiting.length > 0) return;
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("timed out waiting for late purchase enrichment to block on refund profile advisory lock before DML");
  };

  // 3. Hold P_refund advisory lock (exact lock held by concurrent erasePerson), trigger late browser checkout_completed
  //    (which enriches purchase_551 and refund_551_9551), wait for enrichment to block on P_refund, THEN lock refund_551_9551 FOR UPDATE.
  //    If enrichment locked refund_551_9551 before taking P_refund, PostgreSQL immediately aborts with 40P01 deadlock!
  const holder = await t.pool.connect();
  let enrichPromise: Promise<unknown> | undefined;
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [pLock]);
    enrichPromise = completed("551", { clientId: "browser_late_enrich" });
    await waitForAdvisoryWaiter();
    await holder.query("SELECT id FROM events WHERE workspace_id = $1 AND event_id = 'refund_551_9551' FOR UPDATE", [wsId]);
    await holder.query("COMMIT");
  } finally {
    await holder.query("ROLLBACK").catch(() => {});
    holder.release();
  }
  await enrichPromise;
  assert.equal((await rows("select 1 from commerce_orders where order_id = '551'")).length, 1);
  assert.equal((await rows("select 1 from cdp_events where event_id = 'refund_551_9551'")).length, 1);
});

it("identity graph (N5 post-retention legacy hashes): preserves shared-browser other-buyer orders and refunds with NULL or empty erasure_hashes after raw events expire", async (ctx) => {
  const { t, pixel, completed, paid, post, redact, rows } = await setup(ctx, true);
  await pixel({ event_id: "view_legacy_shared", event_name: "page_viewed" });
  // Buyer 1 (browser-first -> P1 owns shared_browser + 7001).
  await completed("551");
  await paid("551", 7001);
  // Buyer 2 (order-first on shared_browser -> lands on P1; will be given NULL erasure_hashes).
  await paid("772", 7002);
  await completed("772");
  await post("order-event", {
    ...store,
    installationGeneration: 1,
    topic: "order_transactions/create",
    body: JSON.stringify({ id: 9772, order_id: 772, kind: "refund", status: "success", amount: "5.00", currency: "USD", processed_at: ago(2_000) }),
  });
  // Buyer 3 (order-first on shared_browser -> lands on P1; will be given empty '{}' erasure_hashes).
  await paid("773", 7003);
  await completed("773");
  await post("order-event", {
    ...store,
    installationGeneration: 1,
    topic: "order_transactions/create",
    body: JSON.stringify({ id: 9773, order_id: 773, kind: "refund", status: "success", amount: "7.00", currency: "USD", processed_at: ago(1_000) }),
  });
  await drain(t.deps);

  // Simulate historical/legacy graph projections with NULL and empty erasure_hashes, then expire all raw events via retention.
  await rows("update cdp_events set erasure_hashes = null where event_id in ('purchase_772', 'refund_772_9772')");
  await rows("update cdp_events set erasure_hashes = '{}'::text[] where event_id in ('purchase_773', 'refund_773_9773')");
  await rows("delete from events");

  // Redact Buyer 1 (7001, order 551).
  await redact(7001, ["551"]);
  assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });

  // Buyer 1's own events, order 551, and identifiers are gone.
  const email1Hash = createHash("sha256").update(emailOf(7001)).digest("hex");
  assert.deepEqual(await rows("select event_id from cdp_events where event_id in ('view_legacy_shared', 'purchase_551')"), []);
  assert.deepEqual(await rows("select order_id from commerce_orders where order_id = '551'"), []);
  assert.deepEqual(await rows("select id_value_norm from cdp_identities where id_value_norm in ('7001', $1)", [email1Hash]), []);

  // Both Buyer 2 (NULL erasure_hashes) and Buyer 3 (empty '{}' erasure_hashes) survive intact on valid profiles!
  assert.deepEqual(
    (await rows("select order_id from commerce_orders order by order_id")).map((r) => r.order_id),
    ["772", "773"],
  );
  assert.deepEqual(
    (await rows("select event_id from cdp_events order by event_id")).map((r) => r.event_id),
    ["purchase_772", "purchase_773", "refund_772_9772", "refund_773_9773"],
  );
  assert.deepEqual(
    await rows("select 1 from commerce_orders o where not exists (select 1 from cdp_profiles p where p.profile_id = o.profile_id)"),
    [],
  );
  assert.deepEqual(
    await rows("select 1 from cdp_events e where not exists (select 1 from cdp_profiles p where p.profile_id = e.profile_id)"),
    [],
  );
});

it("identity graph (N2 anonymous pixel checkout vs unverified spoof): erases pixel-only anonymous visits while blocking unverified cross-buyer email spoofs", async (ctx) => {
  const { t, pixel, redact, rows } = await setup(ctx, true);
  // 1. Legitimate pixel-only anonymous checkout (no server orders/paid webhook, no checkout token, iid-only).
  await pixel({ event_id: "anonymous_view_0001", event_name: "page_viewed", clientId: "buyer_browser" });
  await pixel({ event_id: "other_view_0001", event_name: "page_viewed", clientId: "other_browser" });
  await pixel({
    event_id: "purchase_555",
    event_name: "checkout_completed",
    clientId: "buyer_browser",
    data: { checkout: { currencyCode: "USD", totalPrice: { amount: 25, currencyCode: "USD" }, order: { id: "555" } } },
  });

  // 2. Even with NO server order for 555, an untrusted browser event carrying another buyer's email on order 555 must be quarantined.
  const innocentEmail = "innocent-no-server-order@example.com";
  await pixel({ event_id: "innocent_view_0001", event_name: "page_viewed", clientId: "innocent_browser" });
  await pixel({
    event_id: "spoof_no_server_555",
    event_name: "checkout_started",
    clientId: "innocent_browser",
    data: { checkout: { email: innocentEmail, order: { id: "555" } } },
  });
  await drain(t.deps);

  const sinkErasedEventIds: string[] = [];
  const sinkDeps = {
    ...t.deps,
    erasureSinks: [{
      name: "mock-ch",
      erase: async (input: { eventIds: string[] }) => {
        sinkErasedEventIds.push(...input.eventIds);
      },
    }],
  };

  await redact(8001, ["555"]);
  assert.deepEqual(await runShopifyErasures(sinkDeps), { done: 1, failed: 0 });

  // Buyer's anonymous page view and pixel purchase are gone from PG and sent to sinks.
  assert.deepEqual(await rows("select event_id from events where event_id in ('anonymous_view_0001', 'purchase_555')"), []);
  assert.ok(sinkErasedEventIds.includes("anonymous_view_0001"), `sink must erase anonymous_view_0001: ${JSON.stringify(sinkErasedEventIds)}`);

  // Unrelated browser AND innocent buyer's browser + email identity remain 100% intact.
  assert.deepEqual(
    (await rows("select event_id from events where event_id in ('other_view_0001', 'innocent_view_0001') order by event_id")).map((r) => r.event_id),
    ["innocent_view_0001", "other_view_0001"],
  );
  assert.equal((await rows("select 1 from cdp_channel_endpoints where address_or_token = $1", [innocentEmail])).length, 1);
});

it("identity graph (N1 keyed checkout_ref race + sweep recovery): serializes browser contact arrival on checkout_ref lock and recovers late contacts on Pass 2", async (ctx) => {
  const { t, pixel, paid, redact, rows } = await setup(ctx, true);
  // 1. Store unconsented server order 551 holding ONLY keyed `checkout_ref = orderRef(tok-551)` (no plaintext checkout_id, no browser yet).
  await paid("551", 7001, { checkout_token: "tok-keyed-551" });
  const wsId = String((await rows("select id from workspaces"))[0]!.id);
  const storedRefRow = (await rows("select checkout_ref from events where workspace_id = $1 and event_id = 'purchase_551'", [wsId]))[0]!;
  const checkoutRefHash = String(storedRefRow.checkout_ref);
  assert.equal(checkoutRefHash, orderRef(t.deps.secretKey, wsId, "checkout", "tok-keyed-551"));

  // 2. Prove Level 2 correlation serialization: hold `checkout_ref:<ref>` advisory lock (exact 2-int lock acquired by
  //    acquireCorrelationLocks in eraseOrders before browser-row selection), send browser contact event carrying
  //    plaintext `tok-keyed-551`, and verify ingest blocks on that exact advisory lock!
  const refLockDigest = createHash("sha256").update(`${wsId}|checkout_ref:${checkoutRefHash}`, "utf8").digest();
  const holder = await t.pool.connect();
  const raceEmail = "keyed-race-contact@example.com";
  let contactPromise: Promise<unknown> | undefined;
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock($1::int4, $2::int4)", [refLockDigest.readInt32BE(0), refLockDigest.readInt32BE(4)]);
    contactPromise = pixel({
      event_id: "keyed_race_contact_551",
      event_name: "checkout_contact_info_submitted",
      clientId: "browser_keyed_race",
      occurred_at: ago(25_000),
      data: { checkout: { token: "tok-keyed-551", email: raceEmail } },
    });
    let blocked = false;
    for (let i = 0; i < 80; i++) {
      const waiting = await rows("select 1 from pg_locks where locktype = 'advisory' and not granted and pid <> pg_backend_pid()");
      if (waiting.length > 0) {
        blocked = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(blocked, "browser contact event must block on shared checkout_ref correlation lock");
    await holder.query("COMMIT");
  } finally {
    await holder.query("ROLLBACK").catch(() => {});
    holder.release();
  }
  await contactPromise;
  await drain(t.deps);

  // 3. Redact Buyer 1 (omitting email) -> Pass 1 deletes purchase_551, keyed_race_contact_551, and raceEmail, AND seals checkoutRefs.
  await redact(7001, ["551"]);
  assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });
  assert.deepEqual(await rows("select address_or_token from cdp_channel_endpoints where address_or_token = $1", [raceEmail]), []);

  // 4. Even if another pre-redaction browser contact event with the same checkout token arrives AFTER Pass 1 committed
  //    (when purchase_551 is already gone!), Pass 2 recovers it from sealed `checkoutRefs`, deletes it, and erases its email!
  const lateSweepEmail = "late-sweep-keyed-contact@example.com";
  await pixel({ event_id: "late_sweep_view_551", event_name: "page_viewed", clientId: "browser_late_sweep", occurred_at: ago(40_000) });
  await pixel({
    event_id: "late_sweep_contact_551",
    event_name: "checkout_contact_info_submitted",
    clientId: "browser_late_sweep",
    occurred_at: ago(35_000),
    data: { checkout: { token: "tok-keyed-551", email: lateSweepEmail } },
  });
  await drain(t.deps);
  assert.equal((await rows("select 1 from cdp_channel_endpoints where address_or_token = $1", [lateSweepEmail])).length, 1);

  const sweepDeps = { ...t.deps, now: () => new Date(Date.now() + 45 * 60_000) };
  assert.deepEqual(await runShopifyErasures(sweepDeps), { done: 1, failed: 0 });
  assert.deepEqual(await rows("select event_id from events where event_id in ('late_sweep_view_551', 'late_sweep_contact_551')"), []);
  assert.deepEqual(await rows("select address_or_token from cdp_channel_endpoints where address_or_token = $1", [lateSweepEmail]), []);
  const lateEmailHash = createHash("sha256").update(lateSweepEmail).digest("hex");
  assert.equal(
    (await rows("select 1 from privacy_erasure_tombstones where person_key_hash = $1", [erasureHashOf(`em:${lateEmailHash}`)])).length,
    1,
    "Pass 2 sweep must tombstone newly discovered keyed-checkout contact email",
  );
});

it("identity graph (N2 contradictory order_id on verified checkout + trust-1 cdp_events spoof): never erases or tombstones unrelated buyer emails", async (ctx) => {
  const { t, pixel, completed, paid, redact, rows } = await setup(ctx, true);
  const wsId = String((await rows("select id from workspaces"))[0]!.id);
  const buyerAEmail = "buyer-a-n2@example.com";
  const buyerBEmail = "buyer-b-contradictory-order@example.com";
  const buyerCEmail = "buyer-c-trust1-cdp@example.com";
  const buyerBHash = createHash("sha256").update(buyerBEmail).digest("hex");
  const buyerCHash = createHash("sha256").update(buyerCEmail).digest("hex");

  // Buyer A legitimate order 551 with verified checkout tok-551.
  await completed("551", { clientId: "browser_a_n2" });
  await paid("551", 7001, { email: buyerAEmail });

  // Buyer B legitimate order 772 + separate profile.
  await completed("772", { clientId: "browser_b_n2" });
  await paid("772", 7002, { email: buyerBEmail });

  // Fixture 1: Late browser contact carrying Buyer A's verified checkout token `tok-551` BUT a contradictory order_id `772` and Buyer B's email!
  await pixel({
    event_id: "contradictory_order_contact",
    event_name: "checkout_contact_info_submitted",
    clientId: "browser_b_n2",
    occurred_at: ago(15_000),
    data: { checkout: { token: "tok-551", email: buyerBEmail, order: { id: "772" } } },
  });

  // Fixture 2: Buyer C has a legitimate profile AND an untrusted trust-1 `page_view` row in `cdp_events` that reused `purchase_559` with Buyer C's email hash.
  await pixel({
    event_id: "contact_buyer_c",
    event_name: "checkout_contact_info_submitted",
    clientId: "browser_c_n2",
    occurred_at: ago(50_000),
    data: { checkout: { token: "tok-buyer-c", email: buyerCEmail } },
  });
  await drain(t.deps);
  const buyerCProfileId = String(
    (await rows("select profile_id from cdp_identities where id_type = 'email_hash' and id_value_norm = $1", [buyerCHash]))[0]!.profile_id,
  );
  await rows(
    `insert into cdp_events (workspace_id, event_id, profile_id, event_name, effective_at, properties, erasure_hashes, source_trust)
     values ($1::uuid, 'purchase_559', $2::uuid, 'page_view', now(), '{}'::jsonb, $3::text[], 1)`,
    [wsId, buyerCProfileId, [erasureHashOf(`em:${buyerCHash}`)]],
  );

  // Redact Buyer A (7001, orders 551 and 559) omitting email.
  await redact(7001, ["551", "559"]);
  assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });

  // Buyer A is erased.
  assert.deepEqual(await rows("select address_or_token from cdp_channel_endpoints where address_or_token = $1", [buyerAEmail]), []);

  // Buyer B (contradictory order_id on verified checkout token) and Buyer C (trust-1 page_view in cdp_events) MUST stay intact and untombstoned!
  assert.equal((await rows("select 1 from cdp_channel_endpoints where address_or_token = $1", [buyerBEmail])).length, 1);
  assert.equal((await rows("select 1 from cdp_identities where id_value_norm = $1", [buyerBHash])).length, 1);
  assert.equal((await rows("select 1 from commerce_orders where order_id = '772'")).length, 1);
  assert.deepEqual(
    await rows("select 1 from privacy_erasure_tombstones where person_key_hash = $1", [erasureHashOf(`em:${buyerBHash}`)]),
    [],
    "contradictory order_id must not tombstone Buyer B",
  );
  assert.equal((await rows("select 1 from cdp_channel_endpoints where address_or_token = $1", [buyerCEmail])).length, 1);
  assert.equal((await rows("select 1 from cdp_identities where id_value_norm = $1", [buyerCHash])).length, 1);
  assert.deepEqual(
    await rows("select 1 from privacy_erasure_tombstones where person_key_hash = $1", [erasureHashOf(`em:${buyerCHash}`)]),
    [],
    "trust-1 page_view cdp_events row must not tombstone Buyer C",
  );
});

it("identity graph (N3 legacy phone alias prelock closure): late purchase enrichment prelocks refund profiles reachable only via legacy bare 10-digit phone hash before DML", async (ctx) => {
  const { t, completed, paid, post, rows } = await setup(ctx, true);
  const wsId = String((await rows("select id from workspaces"))[0]!.id);
  const canonicalPhone = "+1-415-555-0199";
  const legacyKeys = legacyPhonePersonKeys(canonicalPhone);
  assert.ok(legacyKeys.length >= 1, "US phone must yield a legacy bare 10-digit phone key");
  const legacyPhoneHash = legacyKeys[0]!.slice("ph:".length);

  // 1. Seed a legacy existing profile reachable ONLY through the bare 10-digit phone hash (not the canonical E.164 hash!).
  const legacyProfileId = randomUUID();
  await rows("insert into cdp_profiles (workspace_id, profile_id) values ($1::uuid, $2::uuid)", [wsId, legacyProfileId]);
  await rows(
    `insert into cdp_identities (workspace_id, profile_id, id_type, id_value_norm, priority)
     values ($1::uuid, $2::uuid, 'phone_hash', $3, 10)`,
    [wsId, legacyProfileId, legacyPhoneHash],
  );

  // 2. Seed unconsented server purchase_551 + server refund_551_9551 whose payload.traits.phone holds canonicalPhone
  //    (with ONLY canonical E.164 hash in events.person_keys — no legacy hash stored on events.person_keys!).
  await paid("551", 7001, { email: "buyer-purchase-phone@example.com" });
  await post("order-event", {
    ...store,
    installationGeneration: 1,
    topic: "order_transactions/create",
    body: JSON.stringify({ id: 9551, order_id: 551, kind: "refund", status: "success", amount: "5.00", currency: "USD", processed_at: ago(30_000) }),
  });
  const canonicalPhoneHash = createHash("sha256").update("14155550199").digest("hex");
  await rows(
    `update events
     set person_keys = array_append(person_keys, $1),
         payload = jsonb_set(payload, '{traits,phone}', to_jsonb($2::text), true)
     where workspace_id = $3 and event_id = 'refund_551_9551'`,
    [`ph:${canonicalPhoneHash}`, canonicalPhone, wsId],
  );

  // 3. Hold the legacy profile's advisory lock, trigger late browser checkout_completed, wait for enrichment to block on
  //    the legacy profile advisory lock BEFORE DML, then take FOR UPDATE on refund_551_9551 (triggers 40P01 immediately if
  //    enrichment took row locks before prelocking the legacy-phone profile!).
  const pLock = profileLockKey(wsId, legacyProfileId);
  const holder = await t.pool.connect();
  let enrichPromise: Promise<unknown> | undefined;
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [pLock]);
    enrichPromise = completed("551", { clientId: "browser_legacy_phone_enrich" });
    let blocked = false;
    for (let i = 0; i < 120; i++) {
      const waiting = await rows("select 1 from pg_locks where locktype = 'advisory' and not granted and pid <> pg_backend_pid()");
      if (waiting.length > 0) {
        blocked = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(blocked, "late purchase enrichment must prelock legacy-phone refund profile before DML");
    await holder.query("SELECT id FROM events WHERE workspace_id = $1 AND event_id = 'refund_551_9551' FOR UPDATE", [wsId]);
    await holder.query("COMMIT");
  } finally {
    await holder.query("ROLLBACK").catch(() => {});
    holder.release();
  }
  await enrichPromise;
  assert.equal((await rows("select 1 from commerce_orders where order_id = '551'")).length, 1);
  assert.equal((await rows("select 1 from cdp_events where event_id = 'refund_551_9551'")).length, 1);
});

it("identity graph (P1-A Pass-2 crash durability + CDP profile prelock): resumes late-discovered email tombstone and sink delivery after erasePerson or sink failure", async (ctx) => {
  const { t, pixel, paid, redact, rows } = await setup(ctx, true);
  const wsId = String((await rows("select id from workspaces"))[0]!.id);
  const lateEmail = "p1a-late-crash@example.com";
  const lateEmailHash = createHash("sha256").update(lateEmail).digest("hex");

  // 1. Pass 1: unconsented order 551 with keyed checkout_ref, redacted omitting email.
  await paid("551", 7001, { checkout_token: "tok-p1a-551" });
  await redact(7001, ["551"]);
  assert.deepEqual(await runShopifyErasures(t.deps), { done: 1, failed: 0 });

  // 2. Late pre-redaction browser contact arrives after Pass 1 and projects into CDP.
  await pixel({
    event_id: "p1a_late_contact_551",
    event_name: "checkout_contact_info_submitted",
    clientId: "browser_p1a_late",
    occurred_at: ago(30_000),
    data: { checkout: { token: "tok-p1a-551", email: lateEmail } },
  });
  await drain(t.deps);
  const lateProfileId = String(
    (await rows("select profile_id from cdp_identities where id_type = 'email_hash' and id_value_norm = $1", [lateEmailHash]))[0]!.profile_id,
  );

  // 3. Prove sweepLateCheckoutEvents acquires the CDP profile advisory lock BEFORE deleting events,
  //    AND inject a failure in erasePerson right after sweepLateCheckoutEvents commits (via a temporary trigger on privacy_erasure_tombstones).
  const pLock = profileLockKey(wsId, lateProfileId);
  await rows(`
    create or replace function fail_p1a_tombstone_once() returns trigger as $$
    begin
      if new.person_key_hash = '${erasureHashOf(`em:${lateEmailHash}`)}' then
        raise exception 'injected_p1a_erase_person_failure';
      end if;
      return new;
    end;
    $$ language plpgsql;
    drop trigger if exists trg_fail_p1a_tombstone on privacy_erasure_tombstones;
    create trigger trg_fail_p1a_tombstone before insert on privacy_erasure_tombstones
      for each row execute function fail_p1a_tombstone_once();
  `);

  const sinkCalls: Array<{ personKeys: string[]; eventIds: string[]; receivedBefore?: Date }> = [];
  let failSinkOnce = true;
  const sweepNow = new Date(Date.now() + 45 * 60_000);
  const sweepDeps = {
    ...t.deps,
    now: () => sweepNow,
    erasureSinks: [{
      name: "p1a-sink",
      erase: async (input: { personKeys: string[]; eventIds: string[]; receivedBefore?: Date }) => {
        if (failSinkOnce && input.eventIds.includes("p1a_late_contact_551")) {
          failSinkOnce = false;
          throw new Error("injected_p1a_final_sink_failure");
        }
        sinkCalls.push({ personKeys: [...input.personKeys], eventIds: [...input.eventIds], receivedBefore: input.receivedBefore });
      },
    }],
  };

  // Hold the late profile advisory lock while Pass 2 begins; verify Pass 2 blocks on the profile lock BEFORE deleting the event row!
  const holder = await t.pool.connect();
  let firstPass2Promise: Promise<{ done: number; failed: number }> | undefined;
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [pLock]);
    firstPass2Promise = runShopifyErasures(sweepDeps);
    let blocked = false;
    for (let i = 0; i < 120; i++) {
      const waiting = await rows("select 1 from pg_locks where locktype = 'advisory' and not granted and pid <> pg_backend_pid()");
      if (waiting.length > 0) {
        blocked = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(blocked, "sweepLateCheckoutEvents must acquire CDP profile advisory lock before event DML");
    // Taking FOR UPDATE on the event row while holding the profile lock proves sweepLateCheckoutEvents did not lock events first!
    await holder.query("SELECT id FROM events WHERE workspace_id = $1 AND event_id = 'p1a_late_contact_551' FOR UPDATE", [wsId]);
    await holder.query("COMMIT");
  } finally {
    await holder.query("ROLLBACK").catch(() => {});
    holder.release();
  }

  // First Pass-2 attempt deletes p1a_late_contact_551 (after sealing durable scope), then fails inside erasePerson!
  assert.deepEqual(await firstPass2Promise, { done: 0, failed: 1 });
  assert.deepEqual(await rows("select 1 from events where event_id = 'p1a_late_contact_551'"), []);

  // Remove the erasePerson failure trigger; second Pass-2 attempt runs erasePerson (writes tombstone!), then fails on final sink call!
  await rows("drop trigger if exists trg_fail_p1a_tombstone on privacy_erasure_tombstones; drop function if exists fail_p1a_tombstone_once();");
  const retry1Deps = { ...sweepDeps, now: () => new Date(sweepNow.getTime() + 5 * 60_000) };
  assert.deepEqual(await runShopifyErasures(retry1Deps), { done: 0, failed: 1 });

  // Third Pass-2 attempt succeeds cleanly and delivers BOTH lateEmail and p1a_late_contact_551 to the sink!
  const retry2Deps = { ...sweepDeps, now: () => new Date(sweepNow.getTime() + 10 * 60_000) };
  assert.deepEqual(await runShopifyErasures(retry2Deps), { done: 1, failed: 0 });

  assert.equal(
    (await rows("select 1 from privacy_erasure_tombstones where person_key_hash = $1", [erasureHashOf(`em:${lateEmailHash}`)])).length,
    1,
    "retry after erasePerson failure must still tombstone late-discovered email from durable scope",
  );
  assert.deepEqual(await rows("select 1 from cdp_channel_endpoints where address_or_token = $1", [lateEmail]), []);
  assert.ok(
    sinkCalls.some((c) => c.eventIds.includes("p1a_late_contact_551") && c.personKeys.includes(`em:${lateEmailHash}`) && c.receivedBefore instanceof Date),
    `retry after final sink failure must resend late contact event and email with cutoff: ${JSON.stringify(sinkCalls)}`,
  );
});

it("identity graph (P1-B empty orderIds email-only redaction): carries discovered server order IDs into Pass 2 and rejects contradictory late order_id", async (ctx) => {
  const { t, pixel, completed, paid, redact, rows } = await setup(ctx, true);
  const buyerAEmail = "buyer-a-p1b@example.com";
  const buyerBEmail = "buyer-b-p1b-innocent@example.com";
  const buyerBHash = createHash("sha256").update(buyerBEmail).digest("hex");

  // Buyer A order 551 with verified checkout tok-551 (redaction will be email-only with EMPTY orderIds!).
  await completed("551", { clientId: "browser_a_p1b" });
  await paid("551", 7001, { email: buyerAEmail });
  // Buyer B order 772.
  await completed("772", { clientId: "browser_b_p1b" });
  await paid("772", 7002, { email: buyerBEmail });
  await drain(t.deps);

  // Email-only redaction with EMPTY orderIds (`orders_to_redact: []`).
  await redact(undefined, [], { email: buyerAEmail });
  const sinkCalls: Array<{ personKeys: string[]; eventIds: string[] }> = [];
  const sinkDeps = {
    ...t.deps,
    erasureSinks: [{
      name: "p1b-sink",
      erase: async (input: { personKeys: string[]; eventIds: string[] }) => {
        sinkCalls.push({ personKeys: [...input.personKeys], eventIds: [...input.eventIds] });
      },
    }],
  };
  assert.deepEqual(await runShopifyErasures(sinkDeps), { done: 1, failed: 0 });

  // Late pre-cutoff browser contact arrives carrying Buyer A's verified checkout token `tok-551` BUT contradictory order `772` and Buyer B's email!
  await pixel({
    event_id: "p1b_contradictory_late_772",
    event_name: "checkout_contact_info_submitted",
    clientId: "browser_b_p1b",
    occurred_at: ago(20_000),
    data: { checkout: { token: "tok-551", email: buyerBEmail, order: { id: "772" } } },
  });
  await drain(t.deps);

  const sweepDeps = { ...sinkDeps, now: () => new Date(Date.now() + 45 * 60_000) };
  assert.deepEqual(await runShopifyErasures(sweepDeps), { done: 1, failed: 0 });

  // Contradictory contact and Buyer B's identity MUST stay intact, untombstoned, and NEVER sent to sinks!
  assert.equal((await rows("select 1 from events where event_id = 'p1b_contradictory_late_772'")).length, 1);
  assert.equal((await rows("select 1 from cdp_channel_endpoints where address_or_token = $1", [buyerBEmail])).length, 1);
  assert.equal((await rows("select 1 from cdp_identities where id_value_norm = $1", [buyerBHash])).length, 1);
  assert.deepEqual(
    await rows("select 1 from privacy_erasure_tombstones where person_key_hash = $1", [erasureHashOf(`em:${buyerBHash}`)]),
    [],
  );
  assert.ok(
    sinkCalls.every((c) => !c.eventIds.includes("p1b_contradictory_late_772") && !c.personKeys.includes(`em:${buyerBHash}`)),
    `sink must never receive Buyer B's event or email: ${JSON.stringify(sinkCalls)}`,
  );
});

it("identity graph (P1-C Pass-2 cutoff preservation): late contact recovery deletes pre-cutoff contact while preserving newer post-cutoff same-email contact and passing cutoff to sinks", async (ctx) => {
  const { t, pixel, paid, redact, rows } = await setup(ctx, true);
  const sharedEmail = "returning-p1c@example.com";
  const sharedEmailHash = createHash("sha256").update(sharedEmail).digest("hex");

  // 1. Pass 1 at t0: unconsented order 551 with keyed checkout_ref, redacted omitting email.
  await paid("551", 7001, { checkout_token: "tok-p1c-551" });
  await redact(7001, ["551"]);
  const t0 = Date.now() + 1_000;
  const pass1Deps = { ...t.deps, now: () => new Date(t0) };
  assert.deepEqual(await runShopifyErasures(pass1Deps), { done: 1, failed: 0 });

  // 2. Late pre-cutoff contact (occurred 30s BEFORE Pass-1 cutoff t0) on checkout tok-p1c-551.
  await pixel({
    event_id: "p1c_late_pre_cutoff",
    event_name: "checkout_contact_info_submitted",
    clientId: "browser_p1c_old",
    occurred_at: new Date(t0 - 30_000).toISOString(),
    data: { checkout: { token: "tok-p1c-551", email: sharedEmail } },
  });
  // 3. Newer post-cutoff contact (occurred 2m AFTER Pass-1 cutoff t0) using the SAME email on a DIFFERENT browser and DIFFERENT checkout!
  await pixel({
    event_id: "p1c_newer_post_cutoff",
    event_name: "checkout_contact_info_submitted",
    clientId: "browser_p1c_new",
    occurred_at: new Date(t0 + 2 * 60_000).toISOString(),
    data: { checkout: { token: "tok-p1c-999", email: sharedEmail } },
  });
  await drain(t.deps);

  const sinkCalls: Array<{ personKeys: string[]; eventIds: string[]; receivedBefore?: Date }> = [];
  const sweepDeps = {
    ...t.deps,
    now: () => new Date(t0 + 45 * 60_000),
    erasureSinks: [{
      name: "p1c-sink",
      erase: async (input: { personKeys: string[]; eventIds: string[]; receivedBefore?: Date }) => {
        sinkCalls.push({ personKeys: [...input.personKeys], eventIds: [...input.eventIds], receivedBefore: input.receivedBefore });
      },
    }],
  };
  assert.deepEqual(await runShopifyErasures(sweepDeps), { done: 1, failed: 0 });

  // Pre-cutoff late contact is deleted from BOTH events and cdp_events.
  assert.deepEqual(await rows("select 1 from events where event_id = 'p1c_late_pre_cutoff'"), []);
  assert.deepEqual(await rows("select 1 from cdp_events where event_id = 'p1c_late_pre_cutoff'"), []);

  // Newer post-cutoff contact MUST survive intact in events, cdp_events, and its returning CDP profile!
  assert.equal((await rows("select 1 from events where event_id = 'p1c_newer_post_cutoff'")).length, 1);
  assert.equal((await rows("select 1 from cdp_events where event_id = 'p1c_newer_post_cutoff'")).length, 1);
  assert.equal((await rows("select 1 from cdp_identities where id_type = 'email_hash' and id_value_norm = $1", [sharedEmailHash])).length, 1);

  // Every Pass-2 sink call MUST carry receivedBefore AND must NEVER include the newer post-cutoff event ID!
  assert.ok(sinkCalls.length >= 1, "Pass 2 must notify sinks");
  assert.ok(
    sinkCalls.every((c) => c.receivedBefore instanceof Date && !c.eventIds.includes("p1c_newer_post_cutoff")),
    `Pass 2 sink calls must all carry receivedBefore and exclude newer event IDs: ${JSON.stringify(sinkCalls)}`,
  );
  assert.ok(
    sinkCalls.some((c) => c.eventIds.includes("p1c_late_pre_cutoff")),
    `Pass 2 sink calls must include pre-cutoff late event ID: ${JSON.stringify(sinkCalls)}`,
  );

  // Also verify deferred_link_intents cutoff protection: a profile holding ONLY a newer post-cutoff deferred-link
  // intent (no newer cdp_events or commerce_orders) must NOT be deleted by Pass-2 cutoff-bounded erasure, while
  // pre-cutoff deferred-link intents on the same profile ARE removed.
  const wsId = String((await rows("select id from workspaces"))[0]!.id);
  const dliEmail = "p1c-deferred-link@example.com";
  const dliEmailHash = createHash("sha256").update(dliEmail).digest("hex");
  const dliProfileId = randomUUID();
  const shortLinkId = randomUUID();
  await rows("insert into cdp_profiles (workspace_id, profile_id) values ($1::uuid, $2::uuid)", [wsId, dliProfileId]);
  await rows(
    "insert into cdp_identities (workspace_id, profile_id, id_type, id_value_norm, priority) values ($1::uuid, $2::uuid, 'email_hash', $3, 10)",
    [wsId, dliProfileId, dliEmailHash],
  );
  await rows(
    "insert into short_links (id, workspace_id, code, target_url) values ($1::uuid, $2::uuid, 'p1c-dli', 'https://example.com/offer')",
    [shortLinkId, wsId],
  );
  await rows(
    `insert into deferred_link_intents (workspace_id, link_id, token_hash, mechanism, profile_id, target_url, expires_at, created_at)
     values
       ($1::uuid, $2::uuid, 'tok-pre-cutoff', 'cdp_identity_stitch', $3::uuid, 'https://example.com/old', $4::timestamptz, $5::timestamptz),
       ($1::uuid, $2::uuid, 'tok-post-cutoff', 'cdp_identity_stitch', $3::uuid, 'https://example.com/new', $4::timestamptz, $6::timestamptz)`,
    [wsId, shortLinkId, dliProfileId, new Date(t0 + 86_400_000).toISOString(), new Date(t0 - 10_000).toISOString(), new Date(t0 + 120_000).toISOString()],
  );
  const { erasePerson } = await import("../src/lifecycle.ts");
  await erasePerson(t.deps, wsId, { email: dliEmail }, "shopify:customers/redact", undefined, { keepOtherPeople: true, before: new Date(t0) });
  assert.deepEqual(
    (await rows("select token_hash from deferred_link_intents where workspace_id = $1::uuid order by token_hash", [wsId])).map((r) => r.token_hash),
    ["tok-post-cutoff"],
    "pre-cutoff deferred-link intent must be removed while post-cutoff intent survives",
  );
  assert.equal(
    (await rows("select 1 from cdp_profiles where workspace_id = $1::uuid and profile_id = $2::uuid", [wsId, dliProfileId])).length,
    1,
    "profile holding a surviving post-cutoff deferred-link intent must not be wiped",
  );
});

it("automatic warehouse erasure (P1-1): Pass 2 forwards provenance-pinned pre-cutoff late insert_ids to BigQuery, Snowflake, and Databricks while keeping cutoff on person-key matching and retrying cleanly", async (ctx) => {
  const { t, pixel, paid, redact, rows } = await setup(ctx, true);
  const wsId = String((await rows("select id from workspaces"))[0]!.id);
  const sharedEmail = "p1-1-warehouse-late@example.com";

  // Seed all three warehouse destinations in this workspace.
  await rows(
    `insert into destinations (workspace_id, type, name, enabled, config)
     values
       ($1::uuid, 'bigquery_sink', 'bq-wh', true, '{"projectId":"acme-analytics","datasetId":"archway","tableId":"events"}'::jsonb),
       ($1::uuid, 'snowflake_sink', 'sf-wh', true, '{"account":"acme-xy12345","database":"ANALYTICS","schema":"ARCHWAY","table":"EVENTS","warehouse":"COMPUTE_WH"}'::jsonb),
       ($1::uuid, 'databricks_sink', 'dbx-wh', true, '{"host":"https://dbc-12345678-9abc.cloud.databricks.com","warehouseId":"1234567890abcdef","catalog":"main","schema":"archway","table":"events"}'::jsonb)`,
    [wsId],
  );

  // 1. Pass 1 at t0: redact unconsented order 551 (keyed checkout_ref, omitting email).
  await paid("551", 7001, { checkout_token: "tok-wh-551" });
  await redact(7001, ["551"]);
  const t0 = Date.now() + 1_000;
  const credentials = {
    get: async (r: { type: string }): Promise<Record<string, string>> => ({
      bigquery_sink: { access_token: "ya29.wh_p11_bq_0123456789" },
      snowflake_sink: { programmatic_access_token: "sf_wh_p11_pat_0123456789" },
      databricks_sink: { personal_access_token: "dapi_wh_p11_0123456789" },
    } as Record<string, Record<string, string>>)[r.type] ?? {},
  };
  const captured: { bq: Record<string, unknown>[]; sf: Record<string, unknown>[]; dbx: Record<string, unknown>[] } = { bq: [], sf: [], dbx: [] };
  let failBqOnceOnPass2 = true;
  let inPass2 = false;
  const whFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (url.startsWith("https://bigquery.googleapis.com/")) {
      if (inPass2) captured.bq.push(body);
      if (inPass2 && failBqOnceOnPass2) {
        failBqOnceOnPass2 = false;
        return new Response(JSON.stringify({ error: { code: 400, message: "would affect rows in the streaming buffer" } }), { status: 400 });
      }
      return new Response(JSON.stringify({ jobComplete: true, jobReference: { jobId: "job_p11" }, numDmlAffectedRows: "1" }), { status: 200 });
    }
    if (url.startsWith("https://acme-xy12345.snowflakecomputing.com/")) {
      if (inPass2) captured.sf.push(body);
      return new Response(JSON.stringify({ statementHandle: "01b2-p11", stats: { numRowsDeleted: 1 } }), { status: 200 });
    }
    if (url.startsWith("https://dbc-12345678-9abc.cloud.databricks.com")) {
      if (inPass2) captured.dbx.push(body);
      return new Response(JSON.stringify({ statement_id: "01ef-p11", status: { state: "SUCCEEDED" }, result: { data_array: [["1"]] } }), { status: 200 });
    }
    throw new Error(`unexpected warehouse url ${url}`);
  }) as typeof globalThis.fetch;

  const baseWhDeps = { ...t.deps, autoWarehouseErasure: true, credentials, fetch: whFetch };
  assert.deepEqual(await runShopifyErasures({ ...baseWhDeps, now: () => new Date(t0) }), { done: 1, failed: 0 });

  // 2. Late pre-cutoff contact (occurred -30s, warehouse received_at +180s) AND newer post-cutoff contact (occurred +120s, received_at +180s).
  await pixel({
    event_id: "p1c_late_pre_cutoff",
    event_name: "checkout_contact_info_submitted",
    clientId: "browser_wh_old",
    occurred_at: new Date(t0 - 30_000).toISOString(),
    data: { checkout: { token: "tok-wh-551", email: sharedEmail } },
  });
  await pixel({
    event_id: "p1c_newer_post_cutoff",
    event_name: "checkout_contact_info_submitted",
    clientId: "browser_wh_new",
    occurred_at: new Date(t0 + 120_000).toISOString(),
    data: { checkout: { token: "tok-wh-999", email: sharedEmail } },
  });
  const storedPre = (await rows("select payload, trust from events where event_id = 'p1c_late_pre_cutoff'"))[0]!;
  const storedNewer = (await rows("select payload, trust from events where event_id = 'p1c_newer_post_cutoff'"))[0]!;
  const latePreInsertId = warehouseInsertId({
    workspace_id: wsId,
    source: String((storedPre.payload as Record<string, unknown>).source),
    event_id: "p1c_late_pre_cutoff",
    trust: Number(storedPre.trust),
  });
  const newerInsertId = warehouseInsertId({
    workspace_id: wsId,
    source: String((storedNewer.payload as Record<string, unknown>).source),
    event_id: "p1c_newer_post_cutoff",
    trust: Number(storedNewer.trust),
  });
  await drain(t.deps);

  // 3. Pass 2 first attempt fails on BigQuery streaming buffer -> retry resumes with sealed lateEventTargets and completes!
  inPass2 = true;
  const pass2At = t0 + 45 * 60_000;
  assert.deepEqual(await runShopifyErasures({ ...baseWhDeps, now: () => new Date(pass2At) }), { done: 0, failed: 1 });
  assert.deepEqual(await runShopifyErasures({ ...baseWhDeps, now: () => new Date(pass2At + 5 * 60_000) }), { done: 1, failed: 0 });

  const lastBq = captured.bq.at(-1)!;
  const lastSf = captured.sf.at(-1)!;
  const lastDbx = captured.dbx.at(-1)!;
  // All 3 warehouse DELETE statements include cutoff on person-key matching AND provenance-pinned insert_id + occurred_at <= cutoff + trust < 2 + ownership subset!
  assert.match(String(lastBq.query), /received_at <= @received_before AND occurred_at <= @received_before/);
  assert.match(String(lastBq.query), /insert_id IN UNNEST\(@insert_ids\) AND occurred_at <= @received_before AND trust < 2 AND NOT EXISTS \(SELECT 1 FROM UNNEST\(person_key_hashes\) AS k WHERE k NOT IN UNNEST\(@allowed_person_key_hashes\)\)/);
  const bqInsertIds = (lastBq.queryParameters as Array<{ name: string; parameterValue: { arrayValues?: Array<{ value: string }> } }>)
    .find((p) => p.name === "insert_ids")?.parameterValue.arrayValues?.map((v) => v.value) ?? [];
  assert.ok(bqInsertIds.includes(latePreInsertId), `BigQuery must explicitly delete p1c_late_pre_cutoff insert_id: ${JSON.stringify(bqInsertIds)}`);
  assert.ok(!bqInsertIds.includes(newerInsertId), "BigQuery must never include newer post-cutoff insert_id");

  assert.match(String(lastSf.statement), /received_at <= TO_TIMESTAMP_TZ\(\?\) AND occurred_at <= TO_TIMESTAMP_TZ\(\?\)/);
  assert.match(String(lastSf.statement), /ARRAY_CONTAINS\(insert_id::VARIANT, PARSE_JSON\(\?\)::ARRAY\) AND occurred_at <= TO_TIMESTAMP_TZ\(\?\) AND trust < 2 AND ARRAY_SIZE\(ARRAY_EXCEPT\(ARRAY_DISTINCT\(COALESCE\(person_key_hashes, ARRAY_CONSTRUCT\(\)\)\), PARSE_JSON\(\?\)::ARRAY\)\) = 0/);
  const sfInsertIds = JSON.parse(String((lastSf.bindings as Record<string, { value: string }>)["5"]?.value ?? "[]")) as string[];
  assert.ok(sfInsertIds.includes(latePreInsertId), `Snowflake must explicitly delete p1c_late_pre_cutoff insert_id: ${JSON.stringify(sfInsertIds)}`);
  assert.ok(!sfInsertIds.includes(newerInsertId), "Snowflake must never include newer post-cutoff insert_id");

  assert.match(String(lastDbx.statement), /received_at <= CAST\(:received_before AS TIMESTAMP\) AND occurred_at <= CAST\(:received_before AS TIMESTAMP\)/);
  assert.match(String(lastDbx.statement), /array_contains\(from_json\(:insert_ids, 'ARRAY<STRING>'\), insert_id\) AND occurred_at <= CAST\(:received_before AS TIMESTAMP\) AND trust < 2 AND size\(array_except\(coalesce\(person_key_hashes, array\(\)\), from_json\(:allowed_person_key_hashes, 'ARRAY<STRING>'\)\)\) = 0/);
  const dbxInsertIds = JSON.parse(
    String((lastDbx.parameters as Array<{ name: string; value: string }>).find((p) => p.name === "insert_ids")?.value ?? "[]"),
  ) as string[];
  assert.ok(dbxInsertIds.includes(latePreInsertId), `Databricks must explicitly delete p1c_late_pre_cutoff insert_id: ${JSON.stringify(dbxInsertIds)}`);
  assert.ok(!dbxInsertIds.includes(newerInsertId), "Databricks must never include newer post-cutoff insert_id");
});

it("shared-browser late browser event warehouse & ClickHouse isolation: deletes pre-cutoff anonymous pixel row while preserving Buyer B's authenticated post-cutoff and pre-cutoff purchases across all 3 warehouses and ClickHouse", async (ctx) => {
  const { t, completed, paid, redact, rows } = await setup(ctx, true);
  const wsId = String((await rows("select id from workspaces"))[0]!.id);
  const buyerBEmail = "buyer-b-shared@example.com";

  await rows(
    `insert into destinations (workspace_id, type, name, enabled, config)
     values
       ($1::uuid, 'bigquery_sink', 'bq-col', true, '{"projectId":"acme-analytics","datasetId":"archway","tableId":"events"}'::jsonb),
       ($1::uuid, 'snowflake_sink', 'sf-col', true, '{"account":"acme-xy12345","database":"ANALYTICS","schema":"ARCHWAY","table":"EVENTS","warehouse":"COMPUTE_WH"}'::jsonb),
       ($1::uuid, 'databricks_sink', 'dbx-col', true, '{"host":"https://dbc-12345678-9abc.cloud.databricks.com","warehouseId":"1234567890abcdef","catalog":"main","schema":"archway","table":"events"}'::jsonb)`,
    [wsId],
  );

  // Buyer A buys order 551 on shared_browser; Pass 1 redacts Buyer A at t0.
  await completed("551", { clientId: "shared_browser", occurred_at: ago(40_000) });
  await paid("551", 7001, { checkout_token: "tok-551" });
  await drain(t.deps);
  await redact(7001, ["551"]);

  const t0 = Date.now() + 1_000;
  const credentials = {
    get: async (r: { type: string }): Promise<Record<string, string>> => ({
      bigquery_sink: { access_token: "ya29.col_bq_0123456789" },
      snowflake_sink: { programmatic_access_token: "sf_col_pat_0123456789" },
      databricks_sink: { personal_access_token: "dapi_col_0123456789" },
    } as Record<string, Record<string, string>>)[r.type] ?? {},
  };
  const whCaptured: { bq: Record<string, unknown>[]; sf: Record<string, unknown>[]; dbx: Record<string, unknown>[] } = { bq: [], sf: [], dbx: [] };
  const chDeletes: string[] = [];
  let inPass2 = false;
  let failBqOnce = true;
  const whFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (url.startsWith("https://bigquery.googleapis.com/")) {
      if (inPass2) whCaptured.bq.push(body);
      if (inPass2 && failBqOnce) {
        failBqOnce = false;
        return new Response(JSON.stringify({ error: { code: 400, message: "would affect rows in the streaming buffer" } }), { status: 400 });
      }
      return new Response(JSON.stringify({ jobComplete: true, jobReference: { jobId: "job_col" }, numDmlAffectedRows: "1" }), { status: 200 });
    }
    if (url.startsWith("https://acme-xy12345.snowflakecomputing.com/")) {
      if (inPass2) whCaptured.sf.push(body);
      return new Response(JSON.stringify({ statementHandle: "01b2-col", stats: { numRowsDeleted: 1 } }), { status: 200 });
    }
    if (url.startsWith("https://dbc-12345678-9abc.cloud.databricks.com")) {
      if (inPass2) whCaptured.dbx.push(body);
      return new Response(JSON.stringify({ statement_id: "01ef-col", status: { state: "SUCCEEDED" }, result: { data_array: [["1"]] } }), { status: 200 });
    }
    throw new Error(`unexpected warehouse url ${url}`);
  }) as typeof globalThis.fetch;
  const chFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const q = String(init?.body ?? "");
    if (q.startsWith("SELECT count()")) return new Response("0\n", { status: 200 });
    if (inPass2 && q.startsWith("DELETE FROM events")) chDeletes.push(q);
    return new Response("", { status: 200 });
  }) as typeof globalThis.fetch;

  const deps = {
    ...t.deps,
    autoWarehouseErasure: true,
    credentials,
    fetch: whFetch,
    erasureSinks: [{
      name: "clickhouse",
      erase: async (input: Parameters<typeof eraseFromClickHouse>[1]) => {
        await eraseFromClickHouse({ url: "http://127.0.0.1:8123", database: "connections", fetch: chFetch }, { ...input, purge: false });
      },
    }],
  };
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0) }), { done: 1, failed: 0 });

  // After Pass 1: Buyer B's anonymous purchase_observed (event_id = purchase_772, trust = 1, occurred_at = cutoff - 5s)
  // arrives on shared_browser, AND Buyer B's authenticated server purchase (event_id = purchase_772, trust = 2,
  // occurred_at = cutoff + 20s) also arrives.
  await completed("772", { clientId: "shared_browser", occurred_at: new Date(t0 - 5_000).toISOString() });
  await paid("772", 7002, {
    checkout_token: "tok-772",
    email: buyerBEmail,
    processed_at: new Date(t0 + 20_000).toISOString(),
  });
  const storedPixel772 = (await rows("select payload from events where event_id = 'purchase_772' and trust = 1"))[0]!.payload as ArchwayEvent;
  const storedServer772 = (await rows("select payload from events where event_id = 'purchase_772' and trust = 2"))[0]!.payload as ArchwayEvent;

  // Map real warehouse rows using mapWarehouseRow for EVERY collision variant!
  const mapRow = (event: ArchwayEvent, receivedAtMs: number): WarehouseEventRow => {
    const mapped = mapWarehouseRow(event, new Date(receivedAtMs));
    assert.equal(mapped.kind, "item");
    return mapped.item as WarehouseEventRow;
  };
  const rowLateAnonB = mapRow(storedPixel772, t0 + 180_000);
  const rowAuthPostCutoffB = mapRow(storedServer772, t0 + 30_000);
  const rowAuthPreCutoffB = mapRow({ ...storedServer772, occurred_at: new Date(t0 - 4_000).toISOString() }, t0 + 30_000);
  // Extreme guest server purchase colliding pre-cutoff with ONLY shared_browser (no email/uid):
  const rowAuthGuestPreCutoffB = mapRow({
    ...storedServer772,
    occurred_at: new Date(t0 - 4_000).toISOString(),
    identity: { instance_id: "shared_browser", session_id: null, user_id: null },
    traits: {},
  }, t0 + 30_000);
  // Identified trust-1 pixel row belonging to Buyer B sharing event_id = purchase_772 pre-cutoff:
  const rowIdentifiedBrowserB = mapRow({
    ...storedPixel772,
    occurred_at: new Date(t0 - 4_000).toISOString(),
    traits: { email: buyerBEmail },
  }, t0 + 30_000);
  // Buyer A's post-cutoff returning-customer event:
  const rowPostCutoffReturningA = mapRow({
    ...storedPixel772,
    event_id: "returning_a_post_cutoff",
    event_name: "page_view",
    occurred_at: new Date(t0 + 120_000).toISOString(),
    identity: { instance_id: "new_browser_a", session_id: null, user_id: "7001" },
    traits: { email: emailOf(7001) },
  }, t0 + 180_000);

  // Execute Pass 2 with BigQuery HTTP 400 retry!
  inPass2 = true;
  const pass2At = t0 + 45 * 60_000;
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(pass2At) }), { done: 0, failed: 1 });
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(pass2At + 5 * 60_000) }), { done: 1, failed: 0 });
  assert.ok(whCaptured.bq.length >= 2, "BigQuery must run initial attempt and retry");
  assert.ok(whCaptured.sf.length >= 1 && whCaptured.dbx.length >= 1);

  // Exact predicate evaluator for all captured BigQuery, Snowflake, and Databricks DELETE statements!
  type ExtractedDelete = {
    sql: string;
    workspaceId: string;
    personKeyHashes: Set<string>;
    insertIds: Set<string>;
    serverInsertIds: Set<string>;
    eventIds: Set<string>;
    allowedHashes: Set<string>;
    cutoffMs?: number;
    hasBrowserTrustGuard: boolean;
    hasServerTrustGuard: boolean;
    hasOccurredOnBrowserInsert: boolean;
    hasOccurredOnServerInsert: boolean;
    hasOwnershipGuard: boolean;
  };
  const extractBq = (body: Record<string, unknown>): ExtractedDelete => {
    const sqlText = String(body.query);
    const params = body.queryParameters as Array<{ name: string; parameterValue: { value?: string; arrayValues?: Array<{ value: string }> } }>;
    const arr = (n: string) => new Set(params.find((p) => p.name === n)?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    const val = (n: string) => params.find((p) => p.name === n)?.parameterValue.value;
    return {
      sql: sqlText,
      workspaceId: val("workspace_id")!,
      personKeyHashes: arr("person_key_hashes"),
      insertIds: arr("insert_ids"),
      serverInsertIds: arr("server_insert_ids"),
      eventIds: arr("event_ids"),
      allowedHashes: arr("allowed_person_key_hashes"),
      cutoffMs: val("received_before") ? Date.parse(val("received_before")!) : undefined,
      hasBrowserTrustGuard: /insert_id IN UNNEST\(@insert_ids\) AND occurred_at <= @received_before AND trust < 2/.test(sqlText),
      hasServerTrustGuard: !sqlText.includes("@server_insert_ids") || /insert_id IN UNNEST\(@server_insert_ids\) AND occurred_at <= @received_before AND trust >= 2/.test(sqlText),
      hasOccurredOnBrowserInsert: /insert_id IN UNNEST\(@insert_ids\) AND occurred_at <= @received_before/.test(sqlText),
      hasOccurredOnServerInsert: !sqlText.includes("@server_insert_ids") || /insert_id IN UNNEST\(@server_insert_ids\) AND occurred_at <= @received_before/.test(sqlText),
      hasOwnershipGuard: sqlText.includes("WHERE k NOT IN UNNEST(@allowed_person_key_hashes)"),
    };
  };
  const extractSf = (body: Record<string, unknown>): ExtractedDelete => {
    const sqlText = String(body.statement);
    const b = body.bindings as Record<string, { value: string }>;
    const parseArr = (idx: string) => new Set<string>(JSON.parse(b[idx]!.value) as string[]);
    const hasServer = sqlText.includes("trust >= 2");
    // Positional order: 1=ws, 2=person_key_hashes, 3=recv_before, 4=occ_before, 5=insert_ids, 6=occ_before, 7=allowed_hashes, [8=server_insert_ids, 9=occ_before, 10=allowed_hashes]
    return {
      sql: sqlText,
      workspaceId: b["1"]!.value,
      personKeyHashes: parseArr("2"),
      insertIds: parseArr("5"),
      serverInsertIds: hasServer ? parseArr("8") : new Set<string>(),
      eventIds: new Set<string>(),
      allowedHashes: parseArr("7"),
      cutoffMs: Date.parse(b["3"]!.value),
      hasBrowserTrustGuard: /ARRAY_CONTAINS\(insert_id::VARIANT, PARSE_JSON\(\?\)::ARRAY\) AND occurred_at <= TO_TIMESTAMP_TZ\(\?\) AND trust < 2/.test(sqlText),
      hasServerTrustGuard: !hasServer || /ARRAY_CONTAINS\(insert_id::VARIANT, PARSE_JSON\(\?\)::ARRAY\) AND occurred_at <= TO_TIMESTAMP_TZ\(\?\) AND trust >= 2/.test(sqlText),
      hasOccurredOnBrowserInsert: /ARRAY_CONTAINS\(insert_id::VARIANT, PARSE_JSON\(\?\)::ARRAY\) AND occurred_at <= TO_TIMESTAMP_TZ\(\?\)/.test(sqlText),
      hasOccurredOnServerInsert: !hasServer || /ARRAY_CONTAINS\(insert_id::VARIANT, PARSE_JSON\(\?\)::ARRAY\) AND occurred_at <= TO_TIMESTAMP_TZ\(\?\) AND trust >= 2/.test(sqlText),
      hasOwnershipGuard: sqlText.includes("ARRAY_SIZE(ARRAY_EXCEPT(ARRAY_DISTINCT(COALESCE(person_key_hashes, ARRAY_CONSTRUCT())), PARSE_JSON(?)::ARRAY)) = 0"),
    };
  };
  const extractDbx = (body: Record<string, unknown>): ExtractedDelete => {
    const sqlText = String(body.statement);
    const params = body.parameters as Array<{ name: string; value: string }>;
    const val = (n: string) => params.find((p) => p.name === n)?.value;
    const arr = (n: string) => new Set<string>(val(n) ? (JSON.parse(val(n)!) as string[]) : []);
    return {
      sql: sqlText,
      workspaceId: val("workspace_id")!,
      personKeyHashes: arr("person_key_hashes"),
      insertIds: arr("insert_ids"),
      serverInsertIds: arr("server_insert_ids"),
      eventIds: arr("event_ids"),
      allowedHashes: arr("allowed_person_key_hashes"),
      cutoffMs: val("received_before") ? Date.parse(val("received_before")!) : undefined,
      hasBrowserTrustGuard: /array_contains\(from_json\(:insert_ids, 'ARRAY<STRING>'\), insert_id\) AND occurred_at <= CAST\(:received_before AS TIMESTAMP\) AND trust < 2/.test(sqlText),
      hasServerTrustGuard: !sqlText.includes(":server_insert_ids") || /array_contains\(from_json\(:server_insert_ids, 'ARRAY<STRING>'\), insert_id\) AND occurred_at <= CAST\(:received_before AS TIMESTAMP\) AND trust >= 2/.test(sqlText),
      hasOccurredOnBrowserInsert: /array_contains\(from_json\(:insert_ids, 'ARRAY<STRING>'\), insert_id\) AND occurred_at <= CAST\(:received_before AS TIMESTAMP\)/.test(sqlText),
      hasOccurredOnServerInsert: !sqlText.includes(":server_insert_ids") || /array_contains\(from_json\(:server_insert_ids, 'ARRAY<STRING>'\), insert_id\) AND occurred_at <= CAST\(:received_before AS TIMESTAMP\)/.test(sqlText),
      hasOwnershipGuard: sqlText.includes("size(array_except(coalesce(person_key_hashes, array()), from_json(:allowed_person_key_hashes, 'ARRAY<STRING>'))) = 0"),
    };
  };
  const matchesDelete = (d: ExtractedDelete, row: WarehouseEventRow): boolean => {
    if (row.workspace_id !== d.workspaceId) return false;
    const occMs = Date.parse(row.occurred_at);
    const recvMs = Date.parse(row.received_at);
    const hashMatch =
      row.person_key_hashes.some((h) => d.personKeyHashes.has(h)) &&
      (d.cutoffMs === undefined || (recvMs <= d.cutoffMs && occMs <= d.cutoffMs));
    const ownershipOk = !d.hasOwnershipGuard || row.person_key_hashes.every((h) => d.allowedHashes.has(h));
    const occOk = d.cutoffMs === undefined || occMs <= d.cutoffMs;
    const browserInsertMatch = d.insertIds.has(row.insert_id) && occOk && (!d.hasBrowserTrustGuard || row.trust < 2) && ownershipOk;
    const serverInsertMatch = d.serverInsertIds.has(row.insert_id) && occOk && (!d.hasServerTrustGuard || row.trust >= 2) && ownershipOk;
    const eventMatch = d.eventIds.has(row.event_id) && occOk && (!d.hasBrowserTrustGuard || row.trust < 2) && ownershipOk;
    return hashMatch || browserInsertMatch || serverInsertMatch || eventMatch;
  };

  for (const [label, list] of [
    ["BigQuery", whCaptured.bq.map(extractBq)],
    ["Snowflake", whCaptured.sf.map(extractSf)],
    ["Databricks", whCaptured.dbx.map(extractDbx)],
  ] as const) {
    for (const d of list) {
      assert.equal(d.hasBrowserTrustGuard, true, `${label} must enforce trust < 2 on browser insert_ids: ${d.sql}`);
      assert.equal(d.hasServerTrustGuard, true, `${label} must enforce trust >= 2 on server_insert_ids: ${d.sql}`);
      assert.equal(d.hasOccurredOnBrowserInsert, true, `${label} must enforce occurred_at <= cutoff on browser insert_id: ${d.sql}`);
      assert.equal(d.hasOccurredOnServerInsert, true, `${label} must enforce occurred_at <= cutoff on server insert_id: ${d.sql}`);
      assert.equal(d.hasOwnershipGuard, true, `${label} must enforce allowed_person_key_hashes subset: ${d.sql}`);
      assert.equal(d.eventIds.size, 0, `${label} must not emit bare event_ids when provenance insert_ids are present: ${d.sql}`);
      assert.equal(matchesDelete(d, rowLateAnonB), true, `${label} must delete Buyer B's pre-cutoff late anonymous purchase_observed on shared_browser`);
      assert.equal(matchesDelete(d, rowAuthPostCutoffB), false, `${label} must preserve Buyer B's authenticated post-cutoff purchase_772`);
      assert.equal(matchesDelete(d, rowAuthPreCutoffB), false, `${label} must preserve Buyer B's authenticated pre-cutoff purchase_772`);
      assert.equal(matchesDelete(d, rowAuthGuestPreCutoffB), false, `${label} must preserve Buyer B's guest pre-cutoff server purchase_772`);
      assert.equal(matchesDelete(d, rowIdentifiedBrowserB), false, `${label} must preserve Buyer B's identified trust-1 pixel purchase_772`);
      assert.equal(matchesDelete(d, rowPostCutoffReturningA), false, `${label} must preserve Buyer A's post-cutoff returning-customer event`);
    }
  }

  // ClickHouse: every generated Pass-2 DELETE for event_id IN (...purchase_772...) must guard BOTH `namesNobody` (excluding trust >= 2 purchase_772 and Buyer B's email) AND `occurred_at <= cutoff`!
  const chPurchase772Deletes = chDeletes.filter((q) => q.includes("purchase_772"));
  assert.ok(chPurchase772Deletes.length > 0, `expected ClickHouse Pass-2 DELETE for anonymous purchase_772 in ${JSON.stringify(chDeletes)}`);
  for (const q of chPurchase772Deletes) {
    assert.match(q, /NOT \(trust >= 2 AND \(startsWith\(event_id, 'purchase_'\) OR startsWith\(event_id, 'refund_'\)\)\)/);
    assert.match(q, /NOT arrayExists\(pk -> NOT startsWith\(pk, 'iid:'\), person_keys\)/);
    assert.match(q, /occurred_at <= '/);
  }
  // Postgres also preserves Buyer B's authenticated server purchase_772!
  assert.equal((await rows("select 1 from events where event_id = 'purchase_772' and trust = 2")).length, 1);
  assert.equal((await rows("select 1 from events where event_id = 'purchase_772' and trust = 1")).length, 0);
});

it("order-only redaction without person tombstones durably persists and drains privacy_erasure_pending_sinks across BigQuery retry", async (ctx) => {
  const { t, post, pixel, completed, redact, rows } = await setup(ctx, false);
  const wsId = String((await rows("select id from workspaces"))[0]!.id);
  await rows(
    `insert into destinations (workspace_id, type, name, enabled, config)
     values
       ($1::uuid, 'bigquery_sink', 'bq-oo', true, '{"projectId":"acme-analytics","datasetId":"archway","tableId":"events"}'::jsonb),
       ($1::uuid, 'snowflake_sink', 'sf-oo', true, '{"account":"acme-xy12345","database":"ANALYTICS","schema":"ARCHWAY","table":"EVENTS","warehouse":"COMPUTE_WH"}'::jsonb),
       ($1::uuid, 'databricks_sink', 'dbx-oo', true, '{"host":"https://dbc-12345678-9abc.cloud.databricks.com","warehouseId":"1234567890abcdef","catalog":"main","schema":"archway","table":"events"}'::jsonb)`,
    [wsId],
  );

  // Guest order 551 with ZERO email/phone/customer_id — only browser checkout + server order carrying no buyer PII.
  await completed("551", { clientId: "shared_guest_browser", occurred_at: ago(40_000) });
  await post("order-event", {
    ...store,
    installationGeneration: 1,
    topic: "orders/paid",
    body: JSON.stringify({ id: 551, currency: "USD", total_price: "25.00", processed_at: ago(35_000), checkout_token: "tok-551", line_items: [] }),
  });
  await drain(t.deps);

  // Order-only redaction (empty customer, orders_to_redact: [551]) -> zero person tombstones!
  await redact(undefined, ["551"]);
  const t0 = Date.now() + 1_000;
  const credentials = {
    get: async (r: { type: string }): Promise<Record<string, string>> => ({
      bigquery_sink: { access_token: "ya29.oo_bq_0123456789" },
      snowflake_sink: { programmatic_access_token: "sf_oo_pat_0123456789" },
      databricks_sink: { personal_access_token: "dapi_oo_0123456789" },
    } as Record<string, Record<string, string>>)[r.type] ?? {},
  };
  let failBqOnce = true;
  let inPass2 = false;
  const whCalls: string[] = [];
  const whFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (url.startsWith("https://bigquery.googleapis.com/")) {
      if (inPass2) whCalls.push(String(body.query));
      if (inPass2 && failBqOnce) {
        failBqOnce = false;
        return new Response(JSON.stringify({ error: { code: 400, message: "would affect rows in the streaming buffer" } }), { status: 400 });
      }
      return new Response(JSON.stringify({ jobComplete: true, jobReference: { jobId: "job_oo" }, numDmlAffectedRows: "1" }), { status: 200 });
    }
    if (url.startsWith("https://acme-xy12345.snowflakecomputing.com/")) {
      if (inPass2) whCalls.push(String(body.statement));
      return new Response(JSON.stringify({ statementHandle: "01b2-oo", stats: { numRowsDeleted: 1 } }), { status: 200 });
    }
    if (url.startsWith("https://dbc-12345678-9abc.cloud.databricks.com")) {
      if (inPass2) whCalls.push(String(body.statement));
      return new Response(JSON.stringify({ statement_id: "01ef-oo", status: { state: "SUCCEEDED" }, result: { data_array: [["1"]] } }), { status: 200 });
    }
    throw new Error(`unexpected warehouse url ${url}`);
  }) as typeof globalThis.fetch;

  const deps = { ...t.deps, autoWarehouseErasure: true, credentials, fetch: whFetch };
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0) }), { done: 1, failed: 0 });

  // Late pre-cutoff anonymous visit on shared_guest_browser arrives after Pass 1.
  await pixel({
    event_id: "late_guest_anon_visit",
    event_name: "page_viewed",
    clientId: "shared_guest_browser",
    occurred_at: new Date(t0 - 5_000).toISOString(),
  });
  await drain(t.deps);

  // Pass 2 attempt 1 fails on BigQuery streaming buffer: must create durable encrypted privacy_erasure_pending_sinks row WITHOUT creating fake person tombstones!
  inPass2 = true;
  const pass2At = t0 + 45 * 60_000;
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(pass2At) }), { done: 0, failed: 1 });
  assert.equal((await rows("select 1 from privacy_erasure_tombstones where workspace_id = $1::uuid", [wsId])).length, 0, "order-only redaction must not write fake person tombstones");
  const pendingRows = await rows("select key_hash, encrypted_payload from privacy_erasure_pending_sinks where workspace_id = $1::uuid", [wsId]);
  assert.equal(pendingRows.length, 1, "order-only redaction with warehouse work must durably persist a privacy_erasure_pending_sinks row");
  assert.ok(!String(pendingRows[0]!.key_hash).includes("late_guest_anon_visit") && !String(pendingRows[0]!.key_hash).includes("shared_guest_browser"), "pending key_hash must be a digest with zero PII");
  assert.ok(!String(pendingRows[0]!.encrypted_payload).includes("late_guest_anon_visit"), "pending payload must be encrypted");

  // Retry succeeds across all 3 warehouses and drains privacy_erasure_pending_sinks cleanly!
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(pass2At + 5 * 60_000) }), { done: 1, failed: 0 });
  assert.equal((await rows("select 1 from privacy_erasure_pending_sinks where workspace_id = $1::uuid", [wsId])).length, 0, "pending row must drain once all warehouses succeed");
  assert.ok(whCalls.some((q) => q.includes("insert_id IN UNNEST(@insert_ids)") && q.includes("trust < 2") && q.includes("occurred_at <= @received_before")));
  assert.ok(personKeyHash(wsId, "iid:shared_guest_browser").length === 64);
});

it("order-only redaction with zero late arrivals erases already-delivered first-pass anonymous page view and checkout across BigQuery, Snowflake, and Databricks while preserving Buyer B rows", async (ctx) => {
  const { t, post, pixel, completed, paid, redact, rows } = await setup(ctx, false);
  const wsId = String((await rows("select id from workspaces"))[0]!.id);
  await rows(
    `insert into destinations (workspace_id, type, name, enabled, config)
     values
       ($1::uuid, 'bigquery_sink', 'bq-oo-p1', true, '{"projectId":"acme-analytics","datasetId":"archway","tableId":"events"}'::jsonb),
       ($1::uuid, 'snowflake_sink', 'sf-oo-p1', true, '{"account":"acme-xy12345","database":"ANALYTICS","schema":"ARCHWAY","table":"EVENTS","warehouse":"COMPUTE_WH"}'::jsonb),
       ($1::uuid, 'databricks_sink', 'dbx-oo-p1', true, '{"host":"https://dbc-12345678-9abc.cloud.databricks.com","warehouseId":"1234567890abcdef","catalog":"main","schema":"archway","table":"events"}'::jsonb)`,
    [wsId],
  );

  // 1. Consented anonymous page view + checkout for order 551 on shared_browser, plus Buyer B's consented order 772 on the SAME browser!
  await pixel({ event_id: "anon_pv_551", event_name: "page_viewed", clientId: "shared_browser", occurred_at: ago(50_000) });
  await completed("551", { clientId: "shared_browser", occurred_at: ago(40_000) });
  await post("order-event", {
    ...store,
    installationGeneration: 1,
    topic: "orders/paid",
    body: JSON.stringify({ id: 551, currency: "USD", total_price: "25.00", processed_at: ago(35_000), checkout_token: "tok-551", line_items: [] }),
  });
  await completed("772", { clientId: "shared_browser", occurred_at: ago(32_000) });
  await paid("772", 7002, { checkout_token: "tok-772", email: "buyer-b-oo@example.com", processed_at: ago(30_000) });

  const storedPv = (await rows("select payload from events where event_id = 'anon_pv_551'"))[0]!.payload as ArchwayEvent;
  const storedPix551 = (await rows("select payload from events where event_id = 'purchase_551' and trust = 1"))[0]!.payload as ArchwayEvent;
  const storedSrv772 = (await rows("select payload from events where event_id = 'purchase_772' and trust = 2"))[0]!.payload as ArchwayEvent;
  const mapRow = (event: ArchwayEvent, atMs: number): WarehouseEventRow => {
    const m = mapWarehouseRow(event, new Date(atMs));
    assert.equal(m.kind, "item");
    return m.item as WarehouseEventRow;
  };
  const nowMs = Date.now();
  const rowAnonPv = mapRow(storedPv, nowMs - 45_000);
  const rowPix551 = mapRow(storedPix551, nowMs - 38_000);
  const rowBuyerBSrv772 = mapRow(storedSrv772, nowMs - 28_000);
  const rowBuyerBGuestSrv772 = mapRow({
    ...storedSrv772,
    identity: { instance_id: "shared_browser", session_id: null, user_id: null },
    traits: {},
  }, nowMs - 28_000);
  const rowBuyerBIdentifiedPixel = mapRow({
    ...storedPv,
    event_id: "buyer_b_identified_pv",
    traits: { email: "buyer-b-oo@example.com" },
  }, nowMs - 25_000);

  // 2. Order-only redaction (empty customer identity, orders_to_redact: [551]), with ZERO late arrivals!
  const storedSrv551 = (await rows("select payload from events where event_id = 'purchase_551' and trust = 2"))[0]!.payload as ArchwayEvent;
  const rowSrv551 = mapRow(storedSrv551, nowMs - 30_000);

  await redact(undefined, ["551"]);
  const t0 = nowMs + 1_000;
  const credentials = {
    get: async (r: { type: string }): Promise<Record<string, string>> => ({
      bigquery_sink: { access_token: "ya29.oop1_bq_0123456789" },
      snowflake_sink: { programmatic_access_token: "sf_oop1_pat_0123456789" },
      databricks_sink: { personal_access_token: "dapi_oop1_0123456789" },
    } as Record<string, Record<string, string>>)[r.type] ?? {},
  };
  type PhaseCalls = { bq: Record<string, unknown>[]; sf: Record<string, unknown>[]; dbx: Record<string, unknown>[] };
  const phases: Record<"pass1Attempt1" | "pass1Retry" | "pass2", PhaseCalls> = {
    pass1Attempt1: { bq: [], sf: [], dbx: [] },
    pass1Retry: { bq: [], sf: [], dbx: [] },
    pass2: { bq: [], sf: [], dbx: [] },
  };
  let currentPhase: keyof typeof phases = "pass1Attempt1";
  let failBqOnceOnPass1 = true;
  const whFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (url.startsWith("https://bigquery.googleapis.com/")) {
      phases[currentPhase].bq.push(body);
      if (failBqOnceOnPass1) {
        failBqOnceOnPass1 = false;
        return new Response(JSON.stringify({ error: { code: 400, message: "would affect rows in the streaming buffer" } }), { status: 400 });
      }
      return new Response(JSON.stringify({ jobComplete: true, jobReference: { jobId: `job_oop1_${phases[currentPhase].bq.length}` }, numDmlAffectedRows: "3" }), { status: 200 });
    }
    if (url.startsWith("https://acme-xy12345.snowflakecomputing.com/")) {
      phases[currentPhase].sf.push(body);
      return new Response(JSON.stringify({ statementHandle: `01b2-oop1-${phases[currentPhase].sf.length}`, stats: { numRowsDeleted: 3 } }), { status: 200 });
    }
    if (url.startsWith("https://dbc-12345678-9abc.cloud.databricks.com")) {
      phases[currentPhase].dbx.push(body);
      return new Response(JSON.stringify({ statement_id: `01ef-oop1-${phases[currentPhase].dbx.length}`, status: { state: "SUCCEEDED" }, result: { data_array: [["3"]] } }), { status: 200 });
    }
    throw new Error(`unexpected warehouse url ${url}`);
  }) as typeof globalThis.fetch;

  const deps = { ...t.deps, autoWarehouseErasure: true, credentials, fetch: whFetch };
  // Pass 1 attempt 1 hits BigQuery 400 -> must leave 1 durable pending row and 0 fake tombstones!
  currentPhase = "pass1Attempt1";
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0) }), { done: 0, failed: 1 });
  assert.equal((await rows("select 1 from privacy_erasure_tombstones where workspace_id = $1::uuid", [wsId])).length, 0);
  assert.equal((await rows("select 1 from privacy_erasure_pending_sinks where workspace_id = $1::uuid", [wsId])).length, 1);

  // Pass 1 retry succeeds across all 3 warehouses and drains pending row!
  currentPhase = "pass1Retry";
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0 + 5 * 60_000) }), { done: 1, failed: 0 });
  assert.equal((await rows("select 1 from privacy_erasure_pending_sinks where workspace_id = $1::uuid", [wsId])).length, 0);

  // Zero late arrivals! Pass 2 completes and removes the erasure job cleanly.
  currentPhase = "pass2";
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0 + 45 * 60_000) }), { done: 1, failed: 0 });
  assert.equal((await rows("select 1 from shopify_erasures")).length, 0);
  assert.equal((await rows("select 1 from privacy_erasure_pending_sinks where workspace_id = $1::uuid", [wsId])).length, 0);

  // Independent predicate assertions for EVERY SINGLE ATTEMPT (Pass 1 Attempt 1, Pass 1 Retry, AND Pass 2)!
  const assertStrictAttempt = (phaseName: string, calls: PhaseCalls) => {
    assert.equal(calls.bq.length, 1, `${phaseName}: expected exactly 1 BigQuery DELETE`);
    assert.equal(calls.sf.length, 1, `${phaseName}: expected exactly 1 Snowflake DELETE`);
    assert.equal(calls.dbx.length, 1, `${phaseName}: expected exactly 1 Databricks DELETE`);

    const bq = calls.bq[0]!;
    const bqSql = String(bq.query);
    assert.match(bqSql, /insert_id IN UNNEST\(@insert_ids\) AND occurred_at <= @received_before AND trust < 2 AND NOT EXISTS \(SELECT 1 FROM UNNEST\(person_key_hashes\) AS k WHERE k NOT IN UNNEST\(@allowed_person_key_hashes\)\)/, `${phaseName} BigQuery browser guard`);
    assert.match(bqSql, /insert_id IN UNNEST\(@server_insert_ids\) AND occurred_at <= @received_before AND trust >= 2 AND NOT EXISTS \(SELECT 1 FROM UNNEST\(person_key_hashes\) AS k WHERE k NOT IN UNNEST\(@allowed_person_key_hashes\)\)/, `${phaseName} BigQuery server guard`);
    const bqParams = bq.queryParameters as Array<{ name: string; parameterValue: { value?: string; arrayValues?: Array<{ value: string }> } }>;
    const bqBrowserIds = new Set(bqParams.find((p) => p.name === "insert_ids")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    const bqServerIds = new Set(bqParams.find((p) => p.name === "server_insert_ids")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    const bqAllowed = new Set(bqParams.find((p) => p.name === "allowed_person_key_hashes")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    const bqCutoff = bqParams.find((p) => p.name === "received_before")?.parameterValue.value;
    assert.equal(bqCutoff, new Date(t0).toISOString(), `${phaseName} BigQuery must pin exact original cutoff`);
    const evalBq = (row: WarehouseEventRow) =>
      row.workspace_id === wsId &&
      Date.parse(row.occurred_at) <= Date.parse(bqCutoff!) &&
      row.person_key_hashes.every((h) => bqAllowed.has(h)) &&
      ((bqBrowserIds.has(row.insert_id) && row.trust < 2) || (bqServerIds.has(row.insert_id) && row.trust >= 2));

    const sf = calls.sf[0]!;
    const sfSql = String(sf.statement);
    assert.match(sfSql, /ARRAY_CONTAINS\(insert_id::VARIANT, PARSE_JSON\(\?\)::ARRAY\) AND occurred_at <= TO_TIMESTAMP_TZ\(\?\) AND trust < 2 AND ARRAY_SIZE\(ARRAY_EXCEPT\(ARRAY_DISTINCT\(COALESCE\(person_key_hashes, ARRAY_CONSTRUCT\(\)\)\), PARSE_JSON\(\?\)::ARRAY\)\) = 0/, `${phaseName} Snowflake browser guard`);
    assert.match(sfSql, /ARRAY_CONTAINS\(insert_id::VARIANT, PARSE_JSON\(\?\)::ARRAY\) AND occurred_at <= TO_TIMESTAMP_TZ\(\?\) AND trust >= 2 AND ARRAY_SIZE\(ARRAY_EXCEPT\(ARRAY_DISTINCT\(COALESCE\(person_key_hashes, ARRAY_CONSTRUCT\(\)\)\), PARSE_JSON\(\?\)::ARRAY\)\) = 0/, `${phaseName} Snowflake server guard`);
    const sfB = sf.bindings as Record<string, { value: string }>;
    // Positional order (no person_key_hashes): 1=ws, 2=browser_insert_ids, 3=cutoff, 4=allowed, 5=server_insert_ids, 6=cutoff, 7=allowed
    const sfBrowserIds = new Set<string>(JSON.parse(sfB["2"]!.value) as string[]);
    const sfCutoff = sfB["3"]!.value;
    const sfAllowed = new Set<string>(JSON.parse(sfB["4"]!.value) as string[]);
    const sfServerIds = new Set<string>(JSON.parse(sfB["5"]!.value) as string[]);
    assert.equal(sfCutoff, new Date(t0).toISOString(), `${phaseName} Snowflake must pin exact original cutoff`);
    assert.equal(sfB["6"]!.value, new Date(t0).toISOString(), `${phaseName} Snowflake server clause must pin exact original cutoff`);
    const evalSf = (row: WarehouseEventRow) =>
      row.workspace_id === wsId &&
      Date.parse(row.occurred_at) <= Date.parse(sfCutoff) &&
      row.person_key_hashes.every((h) => sfAllowed.has(h)) &&
      ((sfBrowserIds.has(row.insert_id) && row.trust < 2) || (sfServerIds.has(row.insert_id) && row.trust >= 2));

    const dbx = calls.dbx[0]!;
    const dbxSql = String(dbx.statement);
    assert.match(dbxSql, /array_contains\(from_json\(:insert_ids, 'ARRAY<STRING>'\), insert_id\) AND occurred_at <= CAST\(:received_before AS TIMESTAMP\) AND trust < 2 AND size\(array_except\(coalesce\(person_key_hashes, array\(\)\), from_json\(:allowed_person_key_hashes, 'ARRAY<STRING>'\)\)\) = 0/, `${phaseName} Databricks browser guard`);
    assert.match(dbxSql, /array_contains\(from_json\(:server_insert_ids, 'ARRAY<STRING>'\), insert_id\) AND occurred_at <= CAST\(:received_before AS TIMESTAMP\) AND trust >= 2 AND size\(array_except\(coalesce\(person_key_hashes, array\(\)\), from_json\(:allowed_person_key_hashes, 'ARRAY<STRING>'\)\)\) = 0/, `${phaseName} Databricks server guard`);
    const dbxParams = dbx.parameters as Array<{ name: string; value: string }>;
    const dbxVal = (n: string) => dbxParams.find((p) => p.name === n)?.value;
    const dbxBrowserIds = new Set<string>(JSON.parse(dbxVal("insert_ids")!) as string[]);
    const dbxServerIds = new Set<string>(JSON.parse(dbxVal("server_insert_ids")!) as string[]);
    const dbxAllowed = new Set<string>(JSON.parse(dbxVal("allowed_person_key_hashes")!) as string[]);
    const dbxCutoff = dbxVal("received_before");
    assert.equal(dbxCutoff, new Date(t0).toISOString(), `${phaseName} Databricks must pin exact original cutoff`);
    const evalDbx = (row: WarehouseEventRow) =>
      row.workspace_id === wsId &&
      Date.parse(row.occurred_at) <= Date.parse(dbxCutoff!) &&
      row.person_key_hashes.every((h) => dbxAllowed.has(h)) &&
      ((dbxBrowserIds.has(row.insert_id) && row.trust < 2) || (dbxServerIds.has(row.insert_id) && row.trust >= 2));

    for (const [whLabel, evalFn] of [["BigQuery", evalBq], ["Snowflake", evalSf], ["Databricks", evalDbx]] as const) {
      assert.equal(evalFn(rowAnonPv), true, `${phaseName} ${whLabel} must delete anon_pv_551`);
      assert.equal(evalFn(rowPix551), true, `${phaseName} ${whLabel} must delete pixel purchase_551`);
      assert.equal(evalFn(rowSrv551), true, `${phaseName} ${whLabel} must delete server purchase_551`);
      assert.equal(evalFn(rowBuyerBSrv772), false, `${phaseName} ${whLabel} must preserve Buyer B authenticated purchase_772`);
      assert.equal(evalFn(rowBuyerBGuestSrv772), false, `${phaseName} ${whLabel} must preserve Buyer B guest purchase_772`);
      assert.equal(evalFn(rowBuyerBIdentifiedPixel), false, `${phaseName} ${whLabel} must preserve Buyer B identified pixel`);
    }
  };
  assertStrictAttempt("Pass 1 Attempt 1", phases.pass1Attempt1);
  assertStrictAttempt("Pass 1 Retry", phases.pass1Retry);
  assertStrictAttempt("Pass 2", phases.pass2);
  assert.equal((await rows("select 1 from events where event_id = 'purchase_772' and trust = 2")).length, 1, "Postgres must preserve Buyer B's order 772");
});

it("first-pass retry enforces original sealed cutoff and trust-separated warehouse predicates so a post-cutoff shared-browser visit survives in Postgres, BigQuery, Snowflake, and Databricks", async (ctx) => {
  const { t, post, pixel, completed, redact, rows } = await setup(ctx, false);
  const wsId = String((await rows("select id from workspaces"))[0]!.id);
  await rows(
    `insert into destinations (workspace_id, type, name, enabled, config)
     values
       ($1::uuid, 'bigquery_sink', 'bq-cut', true, '{"projectId":"acme-analytics","datasetId":"archway","tableId":"events"}'::jsonb),
       ($1::uuid, 'snowflake_sink', 'sf-cut', true, '{"account":"acme-xy12345","database":"ANALYTICS","schema":"ARCHWAY","table":"EVENTS","warehouse":"COMPUTE_WH"}'::jsonb),
       ($1::uuid, 'databricks_sink', 'dbx-cut', true, '{"host":"https://dbc-12345678-9abc.cloud.databricks.com","warehouseId":"1234567890abcdef","catalog":"main","schema":"archway","table":"events"}'::jsonb)`,
    [wsId],
  );

  const nowMs = Date.now();
  const mapRow = (event: ArchwayEvent, receivedAtMs: number): WarehouseEventRow => {
    const mapped = mapWarehouseRow(event, new Date(receivedAtMs));
    assert.equal(mapped.kind, "item");
    return mapped.item as WarehouseEventRow;
  };

  // 1. Pre-cutoff anonymous page view + checkout + guest server order 551 on shared_browser.
  await pixel({ event_id: "pre_cutoff_pv_551", event_name: "page_viewed", clientId: "shared_retry_browser", occurred_at: new Date(nowMs - 50_000).toISOString() });
  await completed("551", { clientId: "shared_retry_browser", occurred_at: new Date(nowMs - 40_000).toISOString() });
  await post("order-event", {
    ...store,
    installationGeneration: 1,
    topic: "orders/paid",
    body: JSON.stringify({ id: 551, currency: "USD", total_price: "25.00", processed_at: new Date(nowMs - 35_000).toISOString(), checkout_token: "tok-551", line_items: [] }),
  });
  const rowPrePv = mapRow((await rows("select payload from events where event_id = 'pre_cutoff_pv_551'"))[0]!.payload as ArchwayEvent, nowMs - 45_000);
  const rowPrePix = mapRow((await rows("select payload from events where event_id = 'purchase_551' and trust = 1"))[0]!.payload as ArchwayEvent, nowMs - 35_000);
  const rowPreSrv = mapRow((await rows("select payload from events where event_id = 'purchase_551' and trust = 2"))[0]!.payload as ArchwayEvent, nowMs - 30_000);

  // 2. Order-only redaction arrives with empty customer identity.
  await redact(undefined, ["551"]);
  const t0 = nowMs + 1_000;
  const credentials = {
    get: async (r: { type: string }): Promise<Record<string, string>> => ({
      bigquery_sink: { access_token: "ya29.cut_bq_0123456789" },
      snowflake_sink: { programmatic_access_token: "sf_cut_pat_0123456789" },
      databricks_sink: { personal_access_token: "dapi_cut_0123456789" },
    } as Record<string, Record<string, string>>)[r.type] ?? {},
  };
  type PhaseCalls = { bq: Record<string, unknown>[]; sf: Record<string, unknown>[]; dbx: Record<string, unknown>[] };
  const phases: Record<"pass1Attempt1" | "pass1Retry" | "pass2", PhaseCalls> = {
    pass1Attempt1: { bq: [], sf: [], dbx: [] },
    pass1Retry: { bq: [], sf: [], dbx: [] },
    pass2: { bq: [], sf: [], dbx: [] },
  };
  let phase: keyof typeof phases = "pass1Attempt1";
  let failBqOnce = true;
  const whFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (url.startsWith("https://bigquery.googleapis.com/")) {
      phases[phase].bq.push(body);
      if (failBqOnce) {
        failBqOnce = false;
        return new Response(JSON.stringify({ error: { code: 400, message: "would affect rows in the streaming buffer" } }), { status: 400 });
      }
      return new Response(JSON.stringify({ jobComplete: true, jobReference: { jobId: "job_cut_retry" }, numDmlAffectedRows: "3" }), { status: 200 });
    }
    if (url.startsWith("https://acme-xy12345.snowflakecomputing.com/")) {
      phases[phase].sf.push(body);
      return new Response(JSON.stringify({ statementHandle: "01b2-cut-retry", stats: { numRowsDeleted: 3 } }), { status: 200 });
    }
    if (url.startsWith("https://dbc-12345678-9abc.cloud.databricks.com")) {
      phases[phase].dbx.push(body);
      return new Response(JSON.stringify({ statement_id: "01ef-cut-retry", status: { state: "SUCCEEDED" }, result: { data_array: [["3"]] } }), { status: 200 });
    }
    throw new Error(`unexpected warehouse url ${url}`);
  }) as typeof globalThis.fetch;

  const deps = { ...t.deps, autoWarehouseErasure: true, credentials, fetch: whFetch };

  // 3. Pass 1 Attempt 1 fails on BigQuery HTTP 400 and seals original cutoff t0.
  phase = "pass1Attempt1";
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0) }), { done: 0, failed: 1 });
  assert.equal((await rows("select 1 from privacy_erasure_pending_sinks where workspace_id = $1::uuid", [wsId])).length, 1);

  // 4. AFTER sealed cutoff t0 (before Pass 1 retries), a brand-new consented anonymous page view arrives on the SAME browser!
  await pixel({
    event_id: "post_cutoff_new_visit",
    event_name: "page_viewed",
    clientId: "shared_retry_browser",
    occurred_at: new Date(t0 + 2 * 60_000).toISOString(),
  });
  const rowPostCutoffVisit = mapRow(
    (await rows("select payload from events where event_id = 'post_cutoff_new_visit'"))[0]!.payload as ArchwayEvent,
    t0 + 2 * 60_000 + 1_000,
  );

  // 5. Pass 1 Retry succeeds at t0 + 5m, and Pass 2 succeeds at t0 + 45m.
  phase = "pass1Retry";
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0 + 5 * 60_000) }), { done: 1, failed: 0 });
  assert.equal((await rows("select 1 from privacy_erasure_pending_sinks where workspace_id = $1::uuid", [wsId])).length, 0);
  assert.equal((await rows("select 1 from events where event_id = 'post_cutoff_new_visit'")).length, 1, "post-cutoff visit MUST survive Pass-1 retry in Postgres");

  phase = "pass2";
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0 + 45 * 60_000) }), { done: 1, failed: 0 });
  assert.equal((await rows("select 1 from shopify_erasures")).length, 0);
  assert.equal((await rows("select 1 from events where event_id = 'post_cutoff_new_visit'")).length, 1, "post-cutoff visit MUST survive Pass 2 in Postgres");

  // Every attempt independently deletes the pre-cutoff rows and preserves the post-cutoff visit across all 3 warehouses!
  for (const [phaseName, calls] of Object.entries(phases) as Array<[string, PhaseCalls]>) {
    const bq = calls.bq[0]!;
    const bqParams = bq.queryParameters as Array<{ name: string; parameterValue: { value?: string; arrayValues?: Array<{ value: string }> } }>;
    const bqBrowserIds = new Set(bqParams.find((p) => p.name === "insert_ids")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    const bqServerIds = new Set(bqParams.find((p) => p.name === "server_insert_ids")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    const bqAllowed = new Set(bqParams.find((p) => p.name === "allowed_person_key_hashes")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    const bqCutoff = bqParams.find((p) => p.name === "received_before")?.parameterValue.value ?? "";
    assert.equal(bqCutoff, new Date(t0).toISOString(), `${phaseName} BigQuery cutoff`);
    assert.ok(!bqBrowserIds.has(rowPostCutoffVisit.insert_id), `${phaseName} BigQuery must never target post-cutoff insert_id`);
    assert.match(String(bq.query), /insert_id IN UNNEST\(@insert_ids\) AND occurred_at <= @received_before AND trust < 2/);
    assert.match(String(bq.query), /insert_id IN UNNEST\(@server_insert_ids\) AND occurred_at <= @received_before AND trust >= 2/);
    const matchBq = (row: WarehouseEventRow) =>
      Date.parse(row.occurred_at) <= Date.parse(bqCutoff) &&
      row.person_key_hashes.every((h) => bqAllowed.has(h)) &&
      ((bqBrowserIds.has(row.insert_id) && row.trust < 2) || (bqServerIds.has(row.insert_id) && row.trust >= 2));

    const sf = calls.sf[0]!;
    const sfB = sf.bindings as Record<string, { value: string }>;
    const sfBrowserIds = new Set<string>(JSON.parse(sfB["2"]!.value) as string[]);
    const sfCutoff = sfB["3"]!.value;
    const sfAllowed = new Set<string>(JSON.parse(sfB["4"]!.value) as string[]);
    const sfServerIds = new Set<string>(JSON.parse(sfB["5"]!.value) as string[]);
    assert.equal(sfCutoff, new Date(t0).toISOString(), `${phaseName} Snowflake cutoff`);
    assert.ok(!sfBrowserIds.has(rowPostCutoffVisit.insert_id), `${phaseName} Snowflake must never target post-cutoff insert_id`);
    assert.match(String(sf.statement), /occurred_at <= TO_TIMESTAMP_TZ\(\?\) AND trust < 2/);
    assert.match(String(sf.statement), /occurred_at <= TO_TIMESTAMP_TZ\(\?\) AND trust >= 2/);
    const matchSf = (row: WarehouseEventRow) =>
      Date.parse(row.occurred_at) <= Date.parse(sfCutoff) &&
      row.person_key_hashes.every((h) => sfAllowed.has(h)) &&
      ((sfBrowserIds.has(row.insert_id) && row.trust < 2) || (sfServerIds.has(row.insert_id) && row.trust >= 2));

    const dbx = calls.dbx[0]!;
    const dbxParams = dbx.parameters as Array<{ name: string; value: string }>;
    const dbxVal = (n: string) => dbxParams.find((p) => p.name === n)?.value;
    const dbxBrowserIds = new Set<string>(JSON.parse(dbxVal("insert_ids")!) as string[]);
    const dbxServerIds = new Set<string>(JSON.parse(dbxVal("server_insert_ids")!) as string[]);
    const dbxAllowed = new Set<string>(JSON.parse(dbxVal("allowed_person_key_hashes")!) as string[]);
    const dbxCutoff = dbxVal("received_before")!;
    assert.equal(dbxCutoff, new Date(t0).toISOString(), `${phaseName} Databricks cutoff`);
    assert.ok(!dbxBrowserIds.has(rowPostCutoffVisit.insert_id), `${phaseName} Databricks must never target post-cutoff insert_id`);
    assert.match(String(dbx.statement), /occurred_at <= CAST\(:received_before AS TIMESTAMP\) AND trust < 2/);
    assert.match(String(dbx.statement), /occurred_at <= CAST\(:received_before AS TIMESTAMP\) AND trust >= 2/);
    const matchDbx = (row: WarehouseEventRow) =>
      Date.parse(row.occurred_at) <= Date.parse(dbxCutoff) &&
      row.person_key_hashes.every((h) => dbxAllowed.has(h)) &&
      ((dbxBrowserIds.has(row.insert_id) && row.trust < 2) || (dbxServerIds.has(row.insert_id) && row.trust >= 2));

    for (const [whLabel, matchFn] of [["BigQuery", matchBq], ["Snowflake", matchSf], ["Databricks", matchDbx]] as const) {
      assert.equal(matchFn(rowPrePv), true, `${phaseName} ${whLabel} must delete pre_cutoff_pv_551`);
      assert.equal(matchFn(rowPrePix), true, `${phaseName} ${whLabel} must delete pre-cutoff pixel purchase_551`);
      assert.equal(matchFn(rowPreSrv), true, `${phaseName} ${whLabel} must delete pre-cutoff server purchase_551`);
      assert.equal(matchFn(rowPostCutoffVisit), false, `${phaseName} ${whLabel} must preserve post-cutoff visit`);
    }
  }
});

it("order-only retry acquiring a verified checkout email merges prior targets and reconciles both scope-keyed and person-keyed privacy_erasure_pending_sinks rows", async (ctx) => {
  const { t, post, pixel, completed, redact, rows } = await setup(ctx, false);
  const wsId = String((await rows("select id from workspaces"))[0]!.id);
  const discoveredEmail = "late-discovered-p2@example.com";
  const discoveredEmailHash = createHash("sha256").update(discoveredEmail).digest("hex");

  await rows(
    `insert into destinations (workspace_id, type, name, enabled, config)
     values
       ($1::uuid, 'bigquery_sink', 'bq-p2', true, '{"projectId":"acme-analytics","datasetId":"archway","tableId":"events"}'::jsonb),
       ($1::uuid, 'snowflake_sink', 'sf-p2', true, '{"account":"acme-xy12345","database":"ANALYTICS","schema":"ARCHWAY","table":"EVENTS","warehouse":"COMPUTE_WH"}'::jsonb),
       ($1::uuid, 'databricks_sink', 'dbx-p2', true, '{"host":"https://dbc-12345678-9abc.cloud.databricks.com","warehouseId":"1234567890abcdef","catalog":"main","schema":"archway","table":"events"}'::jsonb)`,
    [wsId],
  );

  // 1. Order-only redaction with anonymous page view + guest order 551.
  await pixel({ event_id: "p2_anon_pv", event_name: "page_viewed", clientId: "shared_p2_browser", occurred_at: ago(50_000) });
  await completed("551", { clientId: "shared_p2_browser", occurred_at: ago(40_000) });
  await post("order-event", {
    ...store,
    installationGeneration: 1,
    topic: "orders/paid",
    body: JSON.stringify({ id: 551, currency: "USD", total_price: "25.00", processed_at: ago(35_000), checkout_token: "tok-551", line_items: [] }),
  });
  const storedPv = (await rows("select payload, trust from events where event_id = 'p2_anon_pv'"))[0]!;
  const pvInsertId = warehouseInsertId({
    workspace_id: wsId,
    source: String((storedPv.payload as Record<string, unknown>).source),
    event_id: "p2_anon_pv",
    trust: Number(storedPv.trust),
  });

  await redact(undefined, ["551"]);
  const t0 = Date.now() + 1_000;
  const credentials = {
    get: async (r: { type: string }): Promise<Record<string, string>> => ({
      bigquery_sink: { access_token: "ya29.p2_bq_0123456789" },
      snowflake_sink: { programmatic_access_token: "sf_p2_pat_0123456789" },
      databricks_sink: { personal_access_token: "dapi_p2_0123456789" },
    } as Record<string, Record<string, string>>)[r.type] ?? {},
  };
  let failBqOnce = true;
  const bqRetryBodies: Record<string, unknown>[] = [];
  const whFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (url.startsWith("https://bigquery.googleapis.com/")) {
      if (failBqOnce) {
        failBqOnce = false;
        return new Response(JSON.stringify({ error: { code: 400, message: "would affect rows in the streaming buffer" } }), { status: 400 });
      }
      bqRetryBodies.push(body);
      return new Response(JSON.stringify({ jobComplete: true, jobReference: { jobId: "job_p2" }, numDmlAffectedRows: "2" }), { status: 200 });
    }
    if (url.startsWith("https://acme-xy12345.snowflakecomputing.com/")) {
      return new Response(JSON.stringify({ statementHandle: "01b2-p2", stats: { numRowsDeleted: 2 } }), { status: 200 });
    }
    if (url.startsWith("https://dbc-12345678-9abc.cloud.databricks.com")) {
      return new Response(JSON.stringify({ statement_id: "01ef-p2", status: { state: "SUCCEEDED" }, result: { data_array: [["2"]] } }), { status: 200 });
    }
    throw new Error(`unexpected warehouse url ${url}`);
  }) as typeof globalThis.fetch;

  const deps = { ...t.deps, autoWarehouseErasure: true, credentials, fetch: whFetch };
  // Attempt 1 (order-only): hits BigQuery 400 and persists scope-keyed pending row with 0 person tombstones.
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0) }), { done: 0, failed: 1 });
  assert.equal((await rows("select 1 from privacy_erasure_tombstones where workspace_id = $1::uuid", [wsId])).length, 0);
  const scopePendingBefore = await rows("select key_hash from privacy_erasure_pending_sinks where workspace_id = $1::uuid", [wsId]);
  assert.equal(scopePendingBefore.length, 1, "Attempt 1 must persist the scope-keyed pending row");

  // Before retry, a verified checkout contact event on tok-551 arrives carrying the shopper's email!
  await pixel({
    event_id: "p2_late_checkout_email",
    event_name: "checkout_contact_info_submitted",
    clientId: "shared_p2_browser",
    occurred_at: new Date(t0 - 10_000).toISOString(),
    data: { checkout: { token: "tok-551", email: discoveredEmail } },
  });

  // Attempt 2 (retry): discovers the email, merges prior pvInsertId + new email key, completes all 3 warehouses,
  // writes the person tombstone, AND reconciles BOTH the scope-keyed AND person-keyed pending rows -> 0 rows left!
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0 + 5 * 60_000) }), { done: 1, failed: 0 });
  assert.equal(
    (await rows("select 1 from privacy_erasure_tombstones where workspace_id = $1::uuid and person_key_hash = $2", [wsId, erasureHashOf(`em:${discoveredEmailHash}`)])).length,
    1,
    "retry must tombstone the newly discovered checkout email",
  );
  assert.equal(
    (await rows("select 1 from privacy_erasure_pending_sinks where workspace_id = $1::uuid", [wsId])).length,
    0,
    "retry must delete BOTH the person-keyed row AND the original scope-keyed pending row (zero stranded rows)",
  );
  assert.ok(bqRetryBodies.length >= 1);
  const retryParams = bqRetryBodies[0]!.queryParameters as Array<{ name: string; parameterValue: { arrayValues?: Array<{ value: string }> } }>;
  const retryInsertIds = retryParams.find((p) => p.name === "insert_ids")?.parameterValue.arrayValues?.map((v) => v.value) ?? [];
  const retryPersonHashes = retryParams.find((p) => p.name === "person_key_hashes")?.parameterValue.arrayValues?.map((v) => v.value) ?? [];
  assert.ok(retryInsertIds.includes(pvInsertId), "retry must retain merged prior anonymous page view insert_id");
  assert.ok(retryPersonHashes.includes(personKeyHash(wsId, `em:${discoveredEmailHash}`)), "retry must include newly discovered email hash");
});

it("first-pass eraseOrders ClickHouse isolation (P1-2): never emits unguarded event_id DELETE that deletes another buyer's colliding trust-1 pixel purchase_observed row", async (ctx) => {
  const { t, pixel, paid, redact, rows } = await setup(ctx, true);
  const buyerBEmail = "p1-2-other-buyer@example.com";

  // 1. Another buyer's trust-1 pixel `purchase_observed` row sharing `event_id = 'purchase_551'` while carrying Buyer B's email + order 772 + tok-772.
  await pixel({
    event_id: "purchase_551",
    event_name: "checkout_completed",
    clientId: "browser_p12_other",
    occurred_at: ago(20_000),
    data: { checkout: { token: "tok-772", email: buyerBEmail, currencyCode: "USD", totalPrice: { amount: 40, currencyCode: "USD" }, order: { id: "772" } } },
  });
  // 2. Buyer A's authenticated server order 551 with checkout tok-551.
  await paid("551", 7001, { checkout_token: "tok-551" });
  await drain(t.deps);

  // Capture EVERY ClickHouse query generated across Pass 1 and Pass 2 of runShopifyErasures using the real eraseFromClickHouse implementation!
  const chDeletes: string[] = [];
  const chFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const q = String(init?.body ?? "");
    if (q.startsWith("DELETE FROM events")) chDeletes.push(q);
    return new Response("", { status: 200 });
  }) as typeof globalThis.fetch;
  const sinkDeps = {
    ...t.deps,
    erasureSinks: [{
      name: "clickhouse",
      erase: async (input: Parameters<typeof eraseFromClickHouse>[1]) => {
        await eraseFromClickHouse({ url: "http://127.0.0.1:8123", database: "connections", fetch: chFetch }, { ...input, purge: false });
      },
    }],
  };

  await redact(7001, ["551"]);
  assert.deepEqual(await runShopifyErasures(sinkDeps), { done: 1, failed: 0 });
  assert.deepEqual(await runShopifyErasures({ ...sinkDeps, now: () => new Date(Date.now() + 45 * 60_000) }), { done: 1, failed: 0 });

  // Postgres preserves Buyer B's colliding trust-1 pixel row.
  assert.equal((await rows("select 1 from events where event_id = 'purchase_551' and trust = 1")).length, 1);

  // ClickHouse MUST have emitted the trust-gated exact server order DELETE for order 551...
  assert.ok(
    chDeletes.some((q) => q.includes("trust >= 2 AND event_name IN ('purchase', 'refund')") && q.includes("trimBoth(coalesce(order_id, '')) IN ('551')") && q.includes("event_id IN ('purchase_551')")),
    `expected trust-gated orderIds DELETE in ${JSON.stringify(chDeletes)}`,
  );
  // ...and MUST NEVER have emitted an unguarded `event_id IN ('purchase_551')` DELETE outside the trust-gated clause!
  for (const q of chDeletes) {
    if (q.includes("trust >= 2 AND event_name IN ('purchase', 'refund')")) continue;
    assert.ok(
      !q.includes("event_id IN ('purchase_551')"),
      `first/second pass must never emit bare event_id IN ('purchase_551') when only server order 551 matched: ${q}`,
    );
  }
});

it("Pass 2 preserves verified first-pass guest email ownership across BigQuery, Snowflake, and Databricks for an in-flight server purchase", async (ctx) => {
  const { t, post, pixel, completed, paid, redact, rows } = await setup(ctx, false);
  const wsId = String((await rows("select id from workspaces"))[0]!.id);
  const guestEmail = "inflight-guest-p1a@example.com";
  const guestEmailHash = createHash("sha256").update(guestEmail).digest("hex");
  const guestWarehouseKeyHash = personKeyHash(wsId, `em:${guestEmailHash}`);

  await rows(
    `insert into destinations (workspace_id, type, name, enabled, config)
     values
       ($1::uuid, 'bigquery_sink', 'bq-p1a-wh', true, '{"projectId":"acme-analytics","datasetId":"archway","tableId":"events"}'::jsonb),
       ($1::uuid, 'snowflake_sink', 'sf-p1a-wh', true, '{"account":"acme-xy12345","database":"ANALYTICS","schema":"ARCHWAY","table":"EVENTS","warehouse":"COMPUTE_WH"}'::jsonb),
       ($1::uuid, 'databricks_sink', 'dbx-p1a-wh', true, '{"host":"https://dbc-12345678-9abc.cloud.databricks.com","warehouseId":"1234567890abcdef","catalog":"main","schema":"archway","table":"events"}'::jsonb)`,
    [wsId],
  );

  const nowMs = Date.now();
  const t0 = nowMs + 1_000;
  const mapRow = (event: ArchwayEvent, receivedAtMs: number): WarehouseEventRow => {
    const mapped = mapWarehouseRow(event, new Date(receivedAtMs));
    assert.equal(mapped.kind, "item");
    return mapped.item as WarehouseEventRow;
  };

  // Consented guest order 551 carrying a verified email on shared_p1a_browser (marketing consent so email is kept on the order).
  await pixel({ event_id: "p1a_anon_pv", event_name: "page_viewed", clientId: "shared_p1a_browser", occurred_at: new Date(nowMs - 50_000).toISOString() });
  await completed("551", {
    clientId: "shared_p1a_browser",
    occurred_at: new Date(nowMs - 40_000).toISOString(),
    consent: { scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" },
  });
  await post("order-event", {
    ...store,
    installationGeneration: 1,
    topic: "orders/paid",
    body: JSON.stringify({
      id: 551,
      email: guestEmail,
      currency: "USD",
      total_price: "25.00",
      processed_at: new Date(nowMs - 35_000).toISOString(),
      checkout_token: "tok-551",
      line_items: [],
    }),
  });
  // Buyer B on the same shared browser.
  await completed("772", { clientId: "shared_p1a_browser", occurred_at: new Date(nowMs - 20_000).toISOString() });
  await paid("772", 7002, { email: "buyer-b-p1a@example.com", checkout_token: "tok-772" });

  const storedSrv551 = (await rows("select payload from events where event_id = 'purchase_551' and trust = 2"))[0]!.payload as ArchwayEvent;
  const storedSrv772 = (await rows("select payload from events where event_id = 'purchase_772' and trust = 2"))[0]!.payload as ArchwayEvent;
  // Simulate worker holding the warehouse insert of purchase_551 in flight until AFTER Pass 1 (received_at = t0 + 2m > t0, occurred_at <= t0)!
  const rowInflightSrv551 = mapRow(storedSrv551, t0 + 2 * 60_000);
  assert.ok(rowInflightSrv551.person_key_hashes.includes(guestWarehouseKeyHash), "mapped server purchase_551 must include verified guest email hash");
  const rowBuyerBSrv772 = mapRow(storedSrv772, nowMs - 10_000);
  const rowReturningGuestPostCutoff = mapRow({
    ...storedSrv551,
    event_id: "purchase_999",
    occurred_at: new Date(t0 + 2 * 60_000).toISOString(),
    properties: { ...(storedSrv551.properties ?? {}), order_id: "999" },
  }, t0 + 2 * 60_000 + 1_000);

  // Order-only redaction (empty customer identity, orders_to_redact: ["551"]).
  await redact(undefined, ["551"]);
  const credentials = {
    get: async (r: { type: string }): Promise<Record<string, string>> => ({
      bigquery_sink: { access_token: "ya29.p1a_wh_bq_0123456789" },
      snowflake_sink: { programmatic_access_token: "sf_p1a_wh_pat_0123456789" },
      databricks_sink: { personal_access_token: "dapi_p1a_wh_0123456789" },
    } as Record<string, Record<string, string>>)[r.type] ?? {},
  };
  type Calls = { bq: Record<string, unknown>[]; sf: Record<string, unknown>[]; dbx: Record<string, unknown>[] };
  const captured: Record<"pass1" | "pass2", Calls> = {
    pass1: { bq: [], sf: [], dbx: [] },
    pass2: { bq: [], sf: [], dbx: [] },
  };
  let phase: "pass1" | "pass2" = "pass1";
  const whFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (url.startsWith("https://bigquery.googleapis.com/")) {
      captured[phase].bq.push(body);
      return new Response(JSON.stringify({ jobComplete: true, jobReference: { jobId: `job_p1a_${phase}` }, numDmlAffectedRows: "1" }), { status: 200 });
    }
    if (url.startsWith("https://acme-xy12345.snowflakecomputing.com/")) {
      captured[phase].sf.push(body);
      return new Response(JSON.stringify({ statementHandle: `01b2-p1a-${phase}`, stats: { numRowsDeleted: 1 } }), { status: 200 });
    }
    if (url.startsWith("https://dbc-12345678-9abc.cloud.databricks.com")) {
      captured[phase].dbx.push(body);
      return new Response(JSON.stringify({ statement_id: `01ef-p1a-${phase}`, status: { state: "SUCCEEDED" }, result: { data_array: [["1"]] } }), { status: 200 });
    }
    throw new Error(`unexpected warehouse url ${url}`);
  }) as typeof globalThis.fetch;

  const deps = { ...t.deps, autoWarehouseErasure: true, credentials, fetch: whFetch };
  phase = "pass1";
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0) }), { done: 1, failed: 0 });
  phase = "pass2";
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0 + 45 * 60_000) }), { done: 1, failed: 0 });
  assert.equal((await rows("select 1 from shopify_erasures")).length, 0);

  // Verify BOTH Pass 1 and Pass 2 include 0 missing owner hashes and Pass 2 deletes the in-flight server purchase_551 across all 3 warehouses!
  for (const phaseName of ["pass1", "pass2"] as const) {
    const calls = captured[phaseName];
    assert.equal(calls.bq.length, 1);
    assert.equal(calls.sf.length, 1);
    assert.equal(calls.dbx.length, 1);

    const bq = calls.bq[0]!;
    const bqParams = bq.queryParameters as Array<{ name: string; parameterValue: { value?: string; arrayValues?: Array<{ value: string }> } }>;
    const bqPerson = new Set(bqParams.find((p) => p.name === "person_key_hashes")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    const bqBrowserIds = new Set(bqParams.find((p) => p.name === "insert_ids")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    const bqServerIds = new Set(bqParams.find((p) => p.name === "server_insert_ids")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    const bqAllowed = new Set(bqParams.find((p) => p.name === "allowed_person_key_hashes")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    const bqCutoff = bqParams.find((p) => p.name === "received_before")?.parameterValue.value ?? "";
    assert.equal(bqCutoff, new Date(t0).toISOString());
    assert.deepEqual(rowInflightSrv551.person_key_hashes.filter((h) => !bqAllowed.has(h)), [], `${phaseName} BigQuery must have 0 missing owner hashes`);
    assert.match(String(bq.query), /insert_id IN UNNEST\(@insert_ids\) AND occurred_at <= @received_before AND trust < 2/);
    assert.match(String(bq.query), /insert_id IN UNNEST\(@server_insert_ids\) AND occurred_at <= @received_before AND trust >= 2/);
    const matchBq = (row: WarehouseEventRow) => {
      const occOk = Date.parse(row.occurred_at) <= Date.parse(bqCutoff);
      const recvOk = Date.parse(row.received_at) <= Date.parse(bqCutoff);
      const ownOk = row.person_key_hashes.every((h) => bqAllowed.has(h));
      return (row.person_key_hashes.some((h) => bqPerson.has(h)) && occOk && recvOk)
        || (bqBrowserIds.has(row.insert_id) && occOk && row.trust < 2 && ownOk)
        || (bqServerIds.has(row.insert_id) && occOk && row.trust >= 2 && ownOk);
    };

    const sf = calls.sf[0]!;
    const sfB = sf.bindings as Record<string, { value: string }>;
    // Positional order with person_key_hashes + browser + server:
    // 1=ws, 2=person_hashes, 3=recv_cutoff, 4=occ_cutoff, 5=browser_ids, 6=occ_cutoff, 7=allowed, 8=server_ids, 9=occ_cutoff, 10=allowed
    const sfPerson = new Set<string>(JSON.parse(sfB["2"]!.value) as string[]);
    const sfCutoff = sfB["3"]!.value;
    const sfBrowserIds = new Set<string>(JSON.parse(sfB["5"]!.value) as string[]);
    const sfAllowed = new Set<string>(JSON.parse(sfB["7"]!.value) as string[]);
    const sfServerIds = new Set<string>(JSON.parse(sfB["8"]!.value) as string[]);
    const sfServerAllowed = new Set<string>(JSON.parse(sfB["10"]!.value) as string[]);
    assert.equal(sfCutoff, new Date(t0).toISOString());
    assert.deepEqual(rowInflightSrv551.person_key_hashes.filter((h) => !sfServerAllowed.has(h)), [], `${phaseName} Snowflake must have 0 missing owner hashes`);
    assert.match(String(sf.statement), /occurred_at <= TO_TIMESTAMP_TZ\(\?\) AND trust < 2/);
    assert.match(String(sf.statement), /occurred_at <= TO_TIMESTAMP_TZ\(\?\) AND trust >= 2/);
    const matchSf = (row: WarehouseEventRow) => {
      const occOk = Date.parse(row.occurred_at) <= Date.parse(sfCutoff);
      const recvOk = Date.parse(row.received_at) <= Date.parse(sfCutoff);
      return (row.person_key_hashes.some((h) => sfPerson.has(h)) && occOk && recvOk)
        || (sfBrowserIds.has(row.insert_id) && occOk && row.trust < 2 && row.person_key_hashes.every((h) => sfAllowed.has(h)))
        || (sfServerIds.has(row.insert_id) && occOk && row.trust >= 2 && row.person_key_hashes.every((h) => sfServerAllowed.has(h)));
    };

    const dbx = calls.dbx[0]!;
    const dbxParams = dbx.parameters as Array<{ name: string; value: string }>;
    const dbxVal = (n: string) => dbxParams.find((p) => p.name === n)?.value;
    const dbxPerson = new Set<string>(JSON.parse(dbxVal("person_key_hashes")!) as string[]);
    const dbxBrowserIds = new Set<string>(JSON.parse(dbxVal("insert_ids")!) as string[]);
    const dbxServerIds = new Set<string>(JSON.parse(dbxVal("server_insert_ids")!) as string[]);
    const dbxAllowed = new Set<string>(JSON.parse(dbxVal("allowed_person_key_hashes")!) as string[]);
    const dbxCutoff = dbxVal("received_before")!;
    assert.equal(dbxCutoff, new Date(t0).toISOString());
    assert.deepEqual(rowInflightSrv551.person_key_hashes.filter((h) => !dbxAllowed.has(h)), [], `${phaseName} Databricks must have 0 missing owner hashes`);
    assert.match(String(dbx.statement), /occurred_at <= CAST\(:received_before AS TIMESTAMP\) AND trust < 2/);
    assert.match(String(dbx.statement), /occurred_at <= CAST\(:received_before AS TIMESTAMP\) AND trust >= 2/);
    const matchDbx = (row: WarehouseEventRow) => {
      const occOk = Date.parse(row.occurred_at) <= Date.parse(dbxCutoff);
      const recvOk = Date.parse(row.received_at) <= Date.parse(dbxCutoff);
      const ownOk = row.person_key_hashes.every((h) => dbxAllowed.has(h));
      return (row.person_key_hashes.some((h) => dbxPerson.has(h)) && occOk && recvOk)
        || (dbxBrowserIds.has(row.insert_id) && occOk && row.trust < 2 && ownOk)
        || (dbxServerIds.has(row.insert_id) && occOk && row.trust >= 2 && ownOk);
    };

    for (const [whLabel, matchFn] of [["BigQuery", matchBq], ["Snowflake", matchSf], ["Databricks", matchDbx]] as const) {
      assert.equal(matchFn(rowInflightSrv551), true, `${phaseName} ${whLabel} must delete in-flight identified purchase_551`);
      assert.equal(matchFn(rowBuyerBSrv772), false, `${phaseName} ${whLabel} must preserve Buyer B's purchase_772`);
      assert.equal(matchFn(rowReturningGuestPostCutoff), false, `${phaseName} ${whLabel} must preserve returning guest post-cutoff order`);
    }
  }
});

it("transient DB error during initial Pass-1 discovery keeps original cutoff pinned at t0 so an intervening shared-browser visit survives retry across Postgres and all 3 warehouses", async (ctx) => {
  const { t, post, pixel, completed, redact, rows } = await setup(ctx, false);
  const wsId = String((await rows("select id from workspaces"))[0]!.id);
  await rows(
    `insert into destinations (workspace_id, type, name, enabled, config)
     values
       ($1::uuid, 'bigquery_sink', 'bq-p1b-disc', true, '{"projectId":"acme-analytics","datasetId":"archway","tableId":"events"}'::jsonb),
       ($1::uuid, 'snowflake_sink', 'sf-p1b-disc', true, '{"account":"acme-xy12345","database":"ANALYTICS","schema":"ARCHWAY","table":"EVENTS","warehouse":"COMPUTE_WH"}'::jsonb),
       ($1::uuid, 'databricks_sink', 'dbx-p1b-disc', true, '{"host":"https://dbc-12345678-9abc.cloud.databricks.com","warehouseId":"1234567890abcdef","catalog":"main","schema":"archway","table":"events"}'::jsonb)`,
    [wsId],
  );

  const nowMs = Date.now();
  const mapRow = (event: ArchwayEvent, receivedAtMs: number): WarehouseEventRow => {
    const mapped = mapWarehouseRow(event, new Date(receivedAtMs));
    assert.equal(mapped.kind, "item");
    return mapped.item as WarehouseEventRow;
  };

  await pixel({ event_id: "p1b_disc_pre_pv", event_name: "page_viewed", clientId: "shared_p1b_disc_browser", occurred_at: new Date(nowMs - 50_000).toISOString() });
  await completed("551", { clientId: "shared_p1b_disc_browser", occurred_at: new Date(nowMs - 40_000).toISOString() });
  await post("order-event", {
    ...store,
    installationGeneration: 1,
    topic: "orders/paid",
    body: JSON.stringify({ id: 551, currency: "USD", total_price: "25.00", processed_at: new Date(nowMs - 35_000).toISOString(), checkout_token: "tok-551", line_items: [] }),
  });
  const rowPrePv = mapRow((await rows("select payload from events where event_id = 'p1b_disc_pre_pv'"))[0]!.payload as ArchwayEvent, nowMs - 45_000);
  const rowPrePix = mapRow((await rows("select payload from events where event_id = 'purchase_551' and trust = 1"))[0]!.payload as ArchwayEvent, nowMs - 35_000);
  const rowPreSrv = mapRow((await rows("select payload from events where event_id = 'purchase_551' and trust = 2"))[0]!.payload as ArchwayEvent, nowMs - 30_000);

  await redact(undefined, ["551"]);
  const t0 = nowMs + 1_000;
  const credentials = {
    get: async (r: { type: string }): Promise<Record<string, string>> => ({
      bigquery_sink: { access_token: "ya29.p1b_disc_bq_0123456789" },
      snowflake_sink: { programmatic_access_token: "sf_p1b_disc_pat_0123456789" },
      databricks_sink: { personal_access_token: "dapi_p1b_disc_0123456789" },
    } as Record<string, Record<string, string>>)[r.type] ?? {},
  };
  const bqCalls: Record<string, unknown>[] = [];
  const sfCalls: Record<string, unknown>[] = [];
  const dbxCalls: Record<string, unknown>[] = [];
  const whFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (url.startsWith("https://bigquery.googleapis.com/")) {
      bqCalls.push(body);
      return new Response(JSON.stringify({ jobComplete: true, jobReference: { jobId: "job_p1b_disc" }, numDmlAffectedRows: "3" }), { status: 200 });
    }
    if (url.startsWith("https://acme-xy12345.snowflakecomputing.com/")) {
      sfCalls.push(body);
      return new Response(JSON.stringify({ statementHandle: "01b2-p1b-disc", stats: { numRowsDeleted: 3 } }), { status: 200 });
    }
    if (url.startsWith("https://dbc-12345678-9abc.cloud.databricks.com")) {
      dbxCalls.push(body);
      return new Response(JSON.stringify({ statement_id: "01ef-p1b-disc", status: { state: "SUCCEEDED" }, result: { data_array: [["3"]] } }), { status: 200 });
    }
    throw new Error(`unexpected warehouse url ${url}`);
  }) as typeof globalThis.fetch;

  // Inject a transient DB error on the initial order-discovery SELECT (the 2nd db.select after shopifyShops lookup).
  let selectCalls = 0;
  let injectedDiscoveryFailure = false;
  const failingDb = new Proxy(t.deps.db, {
    get(target, prop, receiver) {
      if (prop === "select") {
        return (...args: unknown[]) => {
          selectCalls++;
          if (selectCalls === 2 && !injectedDiscoveryFailure) {
            injectedDiscoveryFailure = true;
            throw new Error("simulated transient DB error during initial order discovery");
          }
          return (target.select as (...a: unknown[]) => unknown)(...args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });

  // Attempt 1 at t0: claim() atomically pins scope_sealed.before = t0 BEFORE discovery throws!
  assert.deepEqual(
    await runShopifyErasures({ ...t.deps, db: failingDb, autoWarehouseErasure: true, credentials, fetch: whFetch, now: () => new Date(t0) }),
    { done: 0, failed: 1 },
  );
  assert.equal(injectedDiscoveryFailure, true, "simulated discovery failure must have fired");
  const sealedAfterFail = await rows("select scope_sealed from shopify_erasures");
  assert.equal(sealedAfterFail.length, 1);
  assert.ok(sealedAfterFail[0]!.scope_sealed !== null, "scope_sealed must already be durably persisted before discovery runs");

  // Fresh shared-browser visit arrives at t0 + 2m (AFTER original cutoff t0, BEFORE retry at t0 + 5m)!
  await pixel({
    event_id: "p1b_disc_post_pv",
    event_name: "page_viewed",
    clientId: "shared_p1b_disc_browser",
    occurred_at: new Date(t0 + 2 * 60_000).toISOString(),
  });
  const rowPostPv = mapRow(
    (await rows("select payload from events where event_id = 'p1b_disc_post_pv'"))[0]!.payload as ArchwayEvent,
    t0 + 2 * 60_000 + 1_000,
  );

  // Retry at t0 + 5m and Pass 2 at t0 + 45m must BOTH keep cutoff pinned at t0 (NOT t0 + 5m)!
  const deps = { ...t.deps, autoWarehouseErasure: true, credentials, fetch: whFetch };
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0 + 5 * 60_000) }), { done: 1, failed: 0 });
  assert.equal((await rows("select 1 from events where event_id = 'p1b_disc_post_pv'")).length, 1, "intervening visit at t0 + 2m MUST survive Pass-1 retry in Postgres");
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0 + 45 * 60_000) }), { done: 1, failed: 0 });
  assert.equal((await rows("select 1 from shopify_erasures")).length, 0);
  assert.equal((await rows("select 1 from events where event_id = 'p1b_disc_post_pv'")).length, 1, "intervening visit at t0 + 2m MUST survive Pass 2 in Postgres");
  assert.equal((await rows("select 1 from events where event_id = 'p1b_disc_pre_pv'")).length, 0);

  // Every warehouse DELETE on Pass-1 retry AND Pass 2 pins cutoff = t0, deletes pre-cutoff rows, and preserves p1b_disc_post_pv!
  assert.equal(bqCalls.length, 2);
  assert.equal(sfCalls.length, 2);
  assert.equal(dbxCalls.length, 2);
  for (let i = 0; i < 2; i++) {
    const bq = bqCalls[i]!;
    const bqParams = bq.queryParameters as Array<{ name: string; parameterValue: { value?: string; arrayValues?: Array<{ value: string }> } }>;
    const bqCutoff = bqParams.find((p) => p.name === "received_before")?.parameterValue.value ?? "";
    const bqBrowserIds = new Set(bqParams.find((p) => p.name === "insert_ids")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    const bqServerIds = new Set(bqParams.find((p) => p.name === "server_insert_ids")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    assert.equal(bqCutoff, new Date(t0).toISOString(), `BigQuery pass ${i + 1} must keep original cutoff t0`);
    assert.ok(bqBrowserIds.has(rowPrePv.insert_id) && bqBrowserIds.has(rowPrePix.insert_id) && bqServerIds.has(rowPreSrv.insert_id));
    assert.ok(!bqBrowserIds.has(rowPostPv.insert_id), `BigQuery pass ${i + 1} must never target intervening post-cutoff visit`);

    const sf = sfCalls[i]!;
    const sfB = sf.bindings as Record<string, { value: string }>;
    const sfBrowserIds = new Set<string>(JSON.parse(sfB["2"]!.value) as string[]);
    const sfServerIds = new Set<string>(JSON.parse(sfB["5"]!.value) as string[]);
    assert.equal(sfB["3"]!.value, new Date(t0).toISOString(), `Snowflake pass ${i + 1} must keep original cutoff t0`);
    assert.ok(sfBrowserIds.has(rowPrePv.insert_id) && sfBrowserIds.has(rowPrePix.insert_id) && sfServerIds.has(rowPreSrv.insert_id));
    assert.ok(!sfBrowserIds.has(rowPostPv.insert_id), `Snowflake pass ${i + 1} must never target intervening post-cutoff visit`);

    const dbx = dbxCalls[i]!;
    const dbxParams = dbx.parameters as Array<{ name: string; value: string }>;
    const dbxVal = (n: string) => dbxParams.find((p) => p.name === n)?.value;
    const dbxBrowserIds = new Set<string>(JSON.parse(dbxVal("insert_ids")!) as string[]);
    const dbxServerIds = new Set<string>(JSON.parse(dbxVal("server_insert_ids")!) as string[]);
    assert.equal(dbxVal("received_before"), new Date(t0).toISOString(), `Databricks pass ${i + 1} must keep original cutoff t0`);
    assert.ok(dbxBrowserIds.has(rowPrePv.insert_id) && dbxBrowserIds.has(rowPrePix.insert_id) && dbxServerIds.has(rowPreSrv.insert_id));
    assert.ok(!dbxBrowserIds.has(rowPostPv.insert_id), `Databricks pass ${i + 1} must never target intervening post-cutoff visit`);
  }
});

it("Pass 2 replays additional same-owner purchases discovered in erasePerson (two in-flight guest purchases across two browsers) on BigQuery, Snowflake, Databricks, and ClickHouse", async (ctx) => {
  const { t, post, pixel, completed, paid, redact, rows } = await setup(ctx, false);
  const wsId = String((await rows("select id from workspaces"))[0]!.id);
  const guestEmail = "two-orders-guest@example.com";
  const marketing = { scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" };

  await rows(
    `insert into destinations (workspace_id, type, name, enabled, config)
     values
       ($1::uuid, 'bigquery_sink', 'bq-2ord', true, '{"projectId":"acme-analytics","datasetId":"archway","tableId":"events"}'::jsonb),
       ($1::uuid, 'snowflake_sink', 'sf-2ord', true, '{"account":"acme-xy12345","database":"ANALYTICS","schema":"ARCHWAY","table":"EVENTS","warehouse":"COMPUTE_WH"}'::jsonb),
       ($1::uuid, 'databricks_sink', 'dbx-2ord', true, '{"host":"https://dbc-12345678-9abc.cloud.databricks.com","warehouseId":"1234567890abcdef","catalog":"main","schema":"archway","table":"events"}'::jsonb)`,
    [wsId],
  );

  const nowMs = Date.now();
  const t0 = nowMs + 1_000;
  const mapRow = (event: ArchwayEvent, receivedAtMs: number): WarehouseEventRow => {
    const mapped = mapWarehouseRow(event, new Date(receivedAtMs));
    assert.equal(mapped.kind, "item");
    return mapped.item as WarehouseEventRow;
  };

  // Order 551 (listed in orders_to_redact) on browser_two_1 carrying verified guest email.
  await pixel({ event_id: "two_pv_551", event_name: "page_viewed", clientId: "browser_two_1", occurred_at: new Date(nowMs - 60_000).toISOString() });
  await completed("551", { clientId: "browser_two_1", occurred_at: new Date(nowMs - 50_000).toISOString(), consent: marketing });
  await post("order-event", {
    ...store,
    installationGeneration: 1,
    topic: "orders/paid",
    body: JSON.stringify({
      id: 551,
      email: guestEmail,
      currency: "USD",
      total_price: "25.00",
      processed_at: new Date(nowMs - 45_000).toISOString(),
      checkout_token: "tok-551",
      line_items: [],
    }),
  });

  // Order 552 (NOT listed in orders_to_redact!) on a SECOND browser (browser_two_2) carrying the SAME verified guest email!
  await completed("552", { clientId: "browser_two_2", occurred_at: new Date(nowMs - 35_000).toISOString(), consent: marketing });
  await post("order-event", {
    ...store,
    installationGeneration: 1,
    topic: "orders/paid",
    body: JSON.stringify({
      id: 552,
      email: guestEmail,
      currency: "USD",
      total_price: "40.00",
      processed_at: new Date(nowMs - 30_000).toISOString(),
      checkout_token: "tok-552",
      line_items: [],
    }),
  });

  // Buyer B control on browser_two_1.
  await completed("772", { clientId: "browser_two_1", occurred_at: new Date(nowMs - 20_000).toISOString() });
  await paid("772", 7002, { email: "buyer-b-two-orders@example.com", checkout_token: "tok-772" });

  const storedSrv551 = (await rows("select payload from events where event_id = 'purchase_551' and trust = 2"))[0]!.payload as ArchwayEvent;
  const storedSrv552 = (await rows("select payload from events where event_id = 'purchase_552' and trust = 2"))[0]!.payload as ArchwayEvent;
  const storedSrv772 = (await rows("select payload from events where event_id = 'purchase_772' and trust = 2"))[0]!.payload as ArchwayEvent;

  // Simulate worker holding BOTH warehouse inserts in flight until AFTER Pass 1 (received_at = t0 + 2m > t0, occurred_at <= t0)!
  const rowInflight551 = mapRow(storedSrv551, t0 + 2 * 60_000);
  const rowInflight552 = mapRow(storedSrv552, t0 + 2 * 60_000);
  const rowBuyerB772 = mapRow(storedSrv772, nowMs - 10_000);
  const rowReturningGuest999 = mapRow({
    ...storedSrv552,
    event_id: "purchase_999",
    occurred_at: new Date(t0 + 2 * 60_000).toISOString(),
    properties: { ...(storedSrv552.properties ?? {}), order_id: "999" },
  }, t0 + 2 * 60_000 + 1_000);

  // Order-only redaction listing ONLY order 551 (empty customer identity, orders_to_redact: ["551"]).
  await redact(undefined, ["551"]);
  const credentials = {
    get: async (r: { type: string }): Promise<Record<string, string>> => ({
      bigquery_sink: { access_token: "ya29.2ord_bq_0123456789" },
      snowflake_sink: { programmatic_access_token: "sf_2ord_pat_0123456789" },
      databricks_sink: { personal_access_token: "dapi_2ord_0123456789" },
    } as Record<string, Record<string, string>>)[r.type] ?? {},
  };
  type Calls = { bq: Record<string, unknown>[]; sf: Record<string, unknown>[]; dbx: Record<string, unknown>[]; chOrders: string[][] };
  const captured: Record<"pass1" | "pass2", Calls> = {
    pass1: { bq: [], sf: [], dbx: [], chOrders: [] },
    pass2: { bq: [], sf: [], dbx: [], chOrders: [] },
  };
  let phase: "pass1" | "pass2" = "pass1";
  const whFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (url.startsWith("https://bigquery.googleapis.com/")) {
      captured[phase].bq.push(body);
      return new Response(JSON.stringify({ jobComplete: true, jobReference: { jobId: `job_2ord_${phase}` }, numDmlAffectedRows: "2" }), { status: 200 });
    }
    if (url.startsWith("https://acme-xy12345.snowflakecomputing.com/")) {
      captured[phase].sf.push(body);
      return new Response(JSON.stringify({ statementHandle: `01b2-2ord-${phase}`, stats: { numRowsDeleted: 2 } }), { status: 200 });
    }
    if (url.startsWith("https://dbc-12345678-9abc.cloud.databricks.com")) {
      captured[phase].dbx.push(body);
      return new Response(JSON.stringify({ statement_id: `01ef-2ord-${phase}`, status: { state: "SUCCEEDED" }, result: { data_array: [["2"]] } }), { status: 200 });
    }
    throw new Error(`unexpected warehouse url ${url}`);
  }) as typeof globalThis.fetch;

  const deps = {
    ...t.deps,
    autoWarehouseErasure: true,
    credentials,
    fetch: whFetch,
    erasureSinks: [{
      name: "clickhouse-capture",
      erase: async (input: { orderIds?: readonly string[] }) => {
        if (input.orderIds?.length) captured[phase].chOrders.push([...input.orderIds]);
      },
    }],
  };

  phase = "pass1";
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0) }), { done: 1, failed: 0 });
  assert.equal((await rows("select 1 from events where event_id in ('purchase_551', 'purchase_552') and trust = 2")).length, 0);

  phase = "pass2";
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0 + 45 * 60_000) }), { done: 1, failed: 0 });
  assert.equal((await rows("select 1 from shopify_erasures")).length, 0);
  assert.equal((await rows("select 1 from privacy_erasure_pending_sinks where workspace_id = $1::uuid", [wsId])).length, 0);

  // ClickHouse Pass 2 must receive BOTH order 551 AND order 552!
  assert.ok(
    captured.pass2.chOrders.some((ids) => ids.includes("551") && ids.includes("552")),
    `Pass 2 ClickHouse sink must receive both 551 and 552 in orderIds: ${JSON.stringify(captured.pass2.chOrders)}`,
  );

  // BOTH Pass 1 AND Pass 2 independently delete BOTH in-flight purchases (551 AND 552) across BigQuery, Snowflake, and Databricks
  // while preserving Buyer B's order 772 and the post-cutoff returning guest order 999!
  for (const phaseName of ["pass1", "pass2"] as const) {
    const calls = captured[phaseName];
    assert.equal(calls.bq.length, 1);
    assert.equal(calls.sf.length, 1);
    assert.equal(calls.dbx.length, 1);

    const bq = calls.bq[0]!;
    const bqParams = bq.queryParameters as Array<{ name: string; parameterValue: { value?: string; arrayValues?: Array<{ value: string }> } }>;
    const bqPerson = new Set(bqParams.find((p) => p.name === "person_key_hashes")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    const bqBrowserIds = new Set(bqParams.find((p) => p.name === "insert_ids")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    const bqServerIds = new Set(bqParams.find((p) => p.name === "server_insert_ids")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    const bqAllowed = new Set(bqParams.find((p) => p.name === "allowed_person_key_hashes")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    const bqCutoff = bqParams.find((p) => p.name === "received_before")?.parameterValue.value ?? "";
    assert.equal(bqCutoff, new Date(t0).toISOString());
    assert.ok(bqServerIds.has(rowInflight551.insert_id) && bqServerIds.has(rowInflight552.insert_id), `${phaseName} BigQuery must target both 551 and 552`);
    assert.deepEqual(rowInflight552.person_key_hashes.filter((h) => !bqAllowed.has(h)), [], `${phaseName} BigQuery must have 0 missing owner hashes for 552`);
    assert.match(String(bq.query), /insert_id IN UNNEST\(@insert_ids\) AND occurred_at <= @received_before AND trust < 2/);
    assert.match(String(bq.query), /insert_id IN UNNEST\(@server_insert_ids\) AND occurred_at <= @received_before AND trust >= 2/);
    const matchBq = (row: WarehouseEventRow) => {
      const occOk = Date.parse(row.occurred_at) <= Date.parse(bqCutoff);
      const recvOk = Date.parse(row.received_at) <= Date.parse(bqCutoff);
      const ownOk = row.person_key_hashes.every((h) => bqAllowed.has(h));
      return (row.person_key_hashes.some((h) => bqPerson.has(h)) && occOk && recvOk)
        || (bqBrowserIds.has(row.insert_id) && occOk && row.trust < 2 && ownOk)
        || (bqServerIds.has(row.insert_id) && occOk && row.trust >= 2 && ownOk);
    };

    const sf = calls.sf[0]!;
    const sfB = sf.bindings as Record<string, { value: string }>;
    const sfPerson = new Set<string>(JSON.parse(sfB["2"]!.value) as string[]);
    const sfCutoff = sfB["3"]!.value;
    const sfBrowserIds = new Set<string>(JSON.parse(sfB["5"]!.value) as string[]);
    const sfAllowed = new Set<string>(JSON.parse(sfB["7"]!.value) as string[]);
    const sfServerIds = new Set<string>(JSON.parse(sfB["8"]!.value) as string[]);
    const sfServerAllowed = new Set<string>(JSON.parse(sfB["10"]!.value) as string[]);
    assert.equal(sfCutoff, new Date(t0).toISOString());
    assert.ok(sfServerIds.has(rowInflight551.insert_id) && sfServerIds.has(rowInflight552.insert_id), `${phaseName} Snowflake must target both 551 and 552`);
    assert.deepEqual(rowInflight552.person_key_hashes.filter((h) => !sfServerAllowed.has(h)), [], `${phaseName} Snowflake must have 0 missing owner hashes for 552`);
    assert.match(String(sf.statement), /occurred_at <= TO_TIMESTAMP_TZ\(\?\) AND trust < 2/);
    assert.match(String(sf.statement), /occurred_at <= TO_TIMESTAMP_TZ\(\?\) AND trust >= 2/);
    const matchSf = (row: WarehouseEventRow) => {
      const occOk = Date.parse(row.occurred_at) <= Date.parse(sfCutoff);
      const recvOk = Date.parse(row.received_at) <= Date.parse(sfCutoff);
      return (row.person_key_hashes.some((h) => sfPerson.has(h)) && occOk && recvOk)
        || (sfBrowserIds.has(row.insert_id) && occOk && row.trust < 2 && row.person_key_hashes.every((h) => sfAllowed.has(h)))
        || (sfServerIds.has(row.insert_id) && occOk && row.trust >= 2 && row.person_key_hashes.every((h) => sfServerAllowed.has(h)));
    };

    const dbx = calls.dbx[0]!;
    const dbxParams = dbx.parameters as Array<{ name: string; value: string }>;
    const dbxVal = (n: string) => dbxParams.find((p) => p.name === n)?.value;
    const dbxPerson = new Set<string>(JSON.parse(dbxVal("person_key_hashes")!) as string[]);
    const dbxBrowserIds = new Set<string>(JSON.parse(dbxVal("insert_ids")!) as string[]);
    const dbxServerIds = new Set<string>(JSON.parse(dbxVal("server_insert_ids")!) as string[]);
    const dbxAllowed = new Set<string>(JSON.parse(dbxVal("allowed_person_key_hashes")!) as string[]);
    const dbxCutoff = dbxVal("received_before")!;
    assert.equal(dbxCutoff, new Date(t0).toISOString());
    assert.ok(dbxServerIds.has(rowInflight551.insert_id) && dbxServerIds.has(rowInflight552.insert_id), `${phaseName} Databricks must target both 551 and 552`);
    assert.deepEqual(rowInflight552.person_key_hashes.filter((h) => !dbxAllowed.has(h)), [], `${phaseName} Databricks must have 0 missing owner hashes for 552`);
    assert.match(String(dbx.statement), /occurred_at <= CAST\(:received_before AS TIMESTAMP\) AND trust < 2/);
    assert.match(String(dbx.statement), /occurred_at <= CAST\(:received_before AS TIMESTAMP\) AND trust >= 2/);
    const matchDbx = (row: WarehouseEventRow) => {
      const occOk = Date.parse(row.occurred_at) <= Date.parse(dbxCutoff);
      const recvOk = Date.parse(row.received_at) <= Date.parse(dbxCutoff);
      const ownOk = row.person_key_hashes.every((h) => dbxAllowed.has(h));
      return (row.person_key_hashes.some((h) => dbxPerson.has(h)) && occOk && recvOk)
        || (dbxBrowserIds.has(row.insert_id) && occOk && row.trust < 2 && ownOk)
        || (dbxServerIds.has(row.insert_id) && occOk && row.trust >= 2 && ownOk);
    };

    for (const [whLabel, matchFn] of [["BigQuery", matchBq], ["Snowflake", matchSf], ["Databricks", matchDbx]] as const) {
      assert.equal(matchFn(rowInflight551), true, `${phaseName} ${whLabel} must delete in-flight purchase_551`);
      assert.equal(matchFn(rowInflight552), true, `${phaseName} ${whLabel} must delete in-flight purchase_552`);
      assert.equal(matchFn(rowBuyerB772), false, `${phaseName} ${whLabel} must preserve Buyer B's purchase_772`);
      assert.equal(matchFn(rowReturningGuest999), false, `${phaseName} ${whLabel} must preserve returning guest post-cutoff order 999`);
    }
  }
  assert.equal((await rows("select 1 from events where event_id = 'purchase_772' and trust = 2")).length, 1);
});

/** Strict ClickHouse `DELETE FROM events WHERE ...` SQL evaluator matching `eraseFromClickHouse` semantics directly against `EventsRow`. */
function evalChDelete(sqlText: string, row: EventsRow): boolean {
  const prefix = "DELETE FROM events WHERE ";
  assert.ok(sqlText.startsWith(prefix), `unexpected ClickHouse statement: ${sqlText}`);
  const expr = sqlText.slice(prefix.length).trim();
  let pos = 0;
  const skipWs = () => { while (pos < expr.length && /\s/.test(expr[pos]!)) pos++; };
  const peek = (s: string) => expr.startsWith(s, pos);
  const consume = (s: string) => {
    skipWs();
    if (!expr.startsWith(s, pos)) throw new Error(`expected ${s} at ${pos} in ${expr}`);
    pos += s.length;
  };
  const parseString = (): string => {
    skipWs();
    if (expr[pos] !== "'") throw new Error(`expected string literal at ${pos} in ${expr}`);
    pos++;
    let out = "";
    while (pos < expr.length) {
      const ch = expr[pos++]!;
      if (ch === "\\") { out += expr[pos++] ?? ""; continue; }
      if (ch === "'") return out;
      out += ch;
    }
    throw new Error(`unterminated string literal in ${expr}`);
  };
  const parseStringList = (open: "(" | "[", close: ")" | "]"): string[] => {
    consume(open);
    const vals: string[] = [];
    skipWs();
    while (pos < expr.length && expr[pos] !== close) {
      vals.push(parseString());
      skipWs();
      if (expr[pos] === ",") { pos++; skipWs(); }
    }
    consume(close);
    return vals;
  };
  const rowEventId = String(row.event_id);
  const rowEventName = String(row.event_name);
  const rowTrust = Number(row.trust);
  const rowKeys = (row.person_keys as string[]) ?? [];
  const rowOccurred = String(row.occurred_at);
  const rowReceived = String(row.received_at);
  const rowOrderId = typeof row.order_id === "string" ? row.order_id.trim() : "";
  const rowProps = (() => {
    try { return JSON.parse(String(row.properties_json ?? "{}")) as Record<string, unknown>; } catch { return {}; }
  })();
  const rowRefundId = typeof rowProps.refund_id === "string" ? rowProps.refund_id.trim() : "";
  const parseOr = (): boolean => {
    let acc = parseAnd();
    while (true) {
      skipWs();
      if (/^OR\b/.test(expr.slice(pos))) { pos += 2; acc = parseAnd() || acc; }
      else break;
    }
    return acc;
  };
  const parseAnd = (): boolean => {
    let acc = parseNot();
    while (true) {
      skipWs();
      if (/^AND\b/.test(expr.slice(pos))) { pos += 3; acc = parseNot() && acc; }
      else break;
    }
    return acc;
  };
  const parseNot = (): boolean => {
    skipWs();
    if (/^NOT\b/.test(expr.slice(pos))) { pos += 3; return !parseNot(); }
    return parseAtom();
  };
  const parseAtom = (): boolean => {
    skipWs();
    if (peek("(")) { consume("("); const v = parseOr(); consume(")"); return v; }
    if (peek("workspace_id = ")) { consume("workspace_id = "); return String(row.workspace_id) === parseString(); }
    if (peek("trust >= ")) {
      consume("trust >= ");
      skipWs();
      const m = /^\d+/.exec(expr.slice(pos));
      if (!m) throw new Error(`expected int at ${pos} in ${expr}`);
      pos += m[0].length;
      return rowTrust >= Number(m[0]);
    }
    if (peek("event_name IN ")) { consume("event_name IN "); return parseStringList("(", ")").includes(rowEventName); }
    if (peek("event_id IN ")) { consume("event_id IN "); return parseStringList("(", ")").includes(rowEventId); }
    if (peek("startsWith(event_id, ")) { consume("startsWith(event_id, "); const p = parseString(); consume(")"); return rowEventId.startsWith(p); }
    if (peek("trimBoth(coalesce(order_id, '')) != ''")) { consume("trimBoth(coalesce(order_id, '')) != ''"); return rowOrderId !== ""; }
    if (peek("trimBoth(coalesce(order_id, '')) = ''")) { consume("trimBoth(coalesce(order_id, '')) = ''"); return rowOrderId === ""; }
    if (peek("trimBoth(coalesce(order_id, '')) IN ")) { consume("trimBoth(coalesce(order_id, '')) IN "); return parseStringList("(", ")").includes(rowOrderId); }
    if (peek("notEmpty(trimBoth(JSONExtractString(properties_json, 'refund_id')))")) {
      consume("notEmpty(trimBoth(JSONExtractString(properties_json, 'refund_id')))");
      return rowRefundId.length > 0;
    }
    if (peek("empty(trimBoth(JSONExtractString(properties_json, 'refund_id')))")) {
      consume("empty(trimBoth(JSONExtractString(properties_json, 'refund_id')))");
      return rowRefundId.length === 0;
    }
    if (peek("endsWith(event_id, concat('_', trimBoth(JSONExtractString(properties_json, 'refund_id'))))")) {
      consume("endsWith(event_id, concat('_', trimBoth(JSONExtractString(properties_json, 'refund_id'))))");
      return rowEventId.endsWith(`_${rowRefundId}`);
    }
    if (peek("length(event_id) > 8 + length(trimBoth(JSONExtractString(properties_json, 'refund_id')))")) {
      consume("length(event_id) > 8 + length(trimBoth(JSONExtractString(properties_json, 'refund_id')))");
      return Buffer.byteLength(rowEventId, "utf8") > 8 + Buffer.byteLength(rowRefundId, "utf8");
    }
    if (peek("substring(event_id, 8, greatest(toInt64(length(event_id)) - 8 - toInt64(length(trimBoth(JSONExtractString(properties_json, 'refund_id')))), 0)) IN ")) {
      consume("substring(event_id, 8, greatest(toInt64(length(event_id)) - 8 - toInt64(length(trimBoth(JSONExtractString(properties_json, 'refund_id')))), 0)) IN ");
      const targets = parseStringList("(", ")");
      const eventBuf = Buffer.from(rowEventId, "utf8");
      const len = Math.max(eventBuf.length - 8 - Buffer.byteLength(rowRefundId, "utf8"), 0);
      const extracted = eventBuf.subarray(7, 7 + len).toString("utf8");
      return targets.includes(extracted);
    }
    if (peek("arrayStringConcat(arrayPopBack(arrayPopFront(splitByChar('_', event_id))), '_') IN ")) {
      consume("arrayStringConcat(arrayPopBack(arrayPopFront(splitByChar('_', event_id))), '_') IN ");
      const parts = rowEventId.split("_");
      const middle = parts.length > 2 ? parts.slice(1, -1).join("_") : "";
      return parseStringList("(", ")").includes(middle);
    }
    if (peek("hasAny(person_keys, ")) {
      consume("hasAny(person_keys, ");
      const targets = new Set(parseStringList("[", "]"));
      consume(")");
      return rowKeys.some((k) => targets.has(k));
    }
    if (peek("arrayExists(pk -> NOT startsWith(pk, 'iid:'), person_keys)")) {
      consume("arrayExists(pk -> NOT startsWith(pk, 'iid:'), person_keys)");
      return rowKeys.some((k) => !k.startsWith("iid:"));
    }
    if (peek("arrayExists(pk -> startsWith(pk, 'uid:') AND trimBoth(substring(pk, 5)) IN ")) {
      consume("arrayExists(pk -> startsWith(pk, 'uid:') AND trimBoth(substring(pk, 5)) IN ");
      const targets = new Set(parseStringList("[", "]"));
      consume(", person_keys)");
      return rowKeys.some((k) => k.startsWith("uid:") && targets.has(k.slice(4).trim()));
    }
    if (peek("arrayExists(pk -> startsWith(pk, 'uid:') AND lower(trimBoth(substring(pk, 5))) IN ")) {
      consume("arrayExists(pk -> startsWith(pk, 'uid:') AND lower(trimBoth(substring(pk, 5))) IN ");
      const targets = new Set(parseStringList("[", "]"));
      consume(", person_keys)");
      return rowKeys.some((k) => k.startsWith("uid:") && targets.has(k.slice(4).trim().toLowerCase()));
    }
    if (peek("arrayExists(pk -> startsWith(pk, 'iid:') AND trimBoth(substring(pk, 5)) IN ")) {
      consume("arrayExists(pk -> startsWith(pk, 'iid:') AND trimBoth(substring(pk, 5)) IN ");
      const targets = new Set(parseStringList("[", "]"));
      consume(", person_keys)");
      return rowKeys.some((k) => k.startsWith("iid:") && targets.has(k.slice(4).trim()));
    }
    if (peek("occurred_at <= ")) { consume("occurred_at <= "); return rowOccurred <= parseString(); }
    if (peek("received_at <= ")) { consume("received_at <= "); return rowReceived <= parseString(); }
    throw new Error(`unrecognized ClickHouse predicate at ${pos}: ${expr.slice(pos)}`);
  };
  const result = parseOr();
  skipWs();
  assert.equal(pos, expr.length, `unparsed trailing SQL: ${expr.slice(pos)}`);
  return result;
}

it("ClickHouse Pass 1 and Pass 2 DELETE statements erase delayed in-flight server purchases with independent checkout event IDs while preserving colliding Buyer B pixels and post-cutoff returning orders", async (ctx) => {
  const { t, post, pixel, completed, paid, redact, rows } = await setup(ctx, false);
  const wsId = String((await rows("select id from workspaces"))[0]!.id);
  const guestEmail = "ch-inflight-guest@example.com";
  const buyerBEmail = "ch-buyer-b@example.com";
  const marketing = { scope: "marketing", analytics_storage: "granted", ad_storage: "granted", ad_user_data: "granted", ad_personalization: "granted" };

  await rows(
    `insert into destinations (workspace_id, type, name, enabled, config)
     values
       ($1::uuid, 'bigquery_sink', 'bq-ch2', true, '{"projectId":"acme-analytics","datasetId":"archway","tableId":"events"}'::jsonb),
       ($1::uuid, 'snowflake_sink', 'sf-ch2', true, '{"account":"acme-xy12345","database":"ANALYTICS","schema":"ARCHWAY","table":"EVENTS","warehouse":"COMPUTE_WH"}'::jsonb),
       ($1::uuid, 'databricks_sink', 'dbx-ch2', true, '{"host":"https://dbc-12345678-9abc.cloud.databricks.com","warehouseId":"1234567890abcdef","catalog":"main","schema":"archway","table":"events"}'::jsonb)`,
    [wsId],
  );

  const nowMs = Date.now();
  const t0 = nowMs + 1_000;

  // Order 551 (listed in orders_to_redact) on browser_ch_1 carrying verified guest email.
  await pixel({ event_id: "ch_pv_551", event_name: "page_viewed", clientId: "browser_ch_1", occurred_at: new Date(nowMs - 60_000).toISOString() });
  await completed("551", { clientId: "browser_ch_1", occurred_at: new Date(nowMs - 50_000).toISOString(), consent: marketing });
  await post("order-event", {
    ...store,
    installationGeneration: 1,
    topic: "orders/paid",
    body: JSON.stringify({
      id: 551,
      email: guestEmail,
      currency: "USD",
      total_price: "25.00",
      processed_at: new Date(nowMs - 45_000).toISOString(),
      checkout_token: "tok-551",
      line_items: [],
    }),
  });

  // Order 552 (NOT listed in orders_to_redact) on a SECOND browser using an INDEPENDENT checkout event ID (`checkout_started_552`,
  // NOT `purchase_552`) carrying the matching checkout token so the server purchase retains marketing consent and verified guest email!
  await pixel({
    event_id: "checkout_started_552",
    event_name: "checkout_started",
    clientId: "browser_ch_2",
    occurred_at: new Date(nowMs - 35_000).toISOString(),
    consent: marketing,
    data: { checkout: { token: "tok-ch-552", currencyCode: "USD", totalPrice: { amount: 40, currencyCode: "USD" } } },
  });
  await post("order-event", {
    ...store,
    installationGeneration: 1,
    topic: "orders/paid",
    body: JSON.stringify({
      id: 552,
      email: guestEmail,
      currency: "USD",
      total_price: "40.00",
      processed_at: new Date(nowMs - 30_000).toISOString(),
      checkout_token: "tok-ch-552",
      line_items: [],
    }),
  });

  // Buyer B colliding trust-1 pixel `purchase_observed` sharing `event_id = 'purchase_552'` on another browser!
  await pixel({
    event_id: "purchase_552",
    event_name: "checkout_completed",
    clientId: "browser_ch_other",
    occurred_at: new Date(nowMs - 25_000).toISOString(),
    data: { checkout: { token: "tok-772", email: buyerBEmail, currencyCode: "USD", totalPrice: { amount: 90, currencyCode: "USD" }, order: { id: "772" } } },
  });
  // Buyer B authenticated server order 772 on browser_ch_1.
  await completed("772", { clientId: "browser_ch_1", occurred_at: new Date(nowMs - 20_000).toISOString() });
  await paid("772", 7002, { email: buyerBEmail, checkout_token: "tok-772" });

  const storedSrv551 = (await rows("select payload from events where event_id = 'purchase_551' and trust = 2"))[0]!.payload as ArchwayEvent;
  const storedSrv552 = (await rows("select payload from events where event_id = 'purchase_552' and trust = 2"))[0]!.payload as ArchwayEvent;
  const storedCheckout552 = (await rows("select payload from events where event_id = 'checkout_started_552' and trust = 1"))[0]!.payload as ArchwayEvent;
  const storedBuyerBCollidingPixel552 = (await rows("select payload from events where event_id = 'purchase_552' and trust = 1"))[0]!.payload as ArchwayEvent;
  const storedBuyerB772 = (await rows("select payload from events where event_id = 'purchase_772' and trust = 2"))[0]!.payload as ArchwayEvent;

  // Map ClickHouse rows using the real `mapClickHouse` mapper with worker delivery time = cutoff + 1 second (simulating held in-flight deliveries)!
  const mapCh = (event: ArchwayEvent, workerNowMs: number): EventsRow => {
    const res = mapClickHouse(event, {
      config: { database: "connections", table: "events" },
      testMode: false,
      now: new Date(workerNowMs),
    });
    assert.equal(res.kind, "item");
    return res.item as EventsRow;
  };
  const chSrv551 = mapCh(storedSrv551, t0 + 1_000);
  const chSrv552 = mapCh(storedSrv552, t0 + 1_000);
  const chCheckout552 = mapCh(storedCheckout552, t0 + 1_000);
  const chBuyerBColliding552 = mapCh(storedBuyerBCollidingPixel552, nowMs - 20_000);
  const chBuyerB772 = mapCh(storedBuyerB772, nowMs - 10_000);
  const chReturning999 = mapCh({
    ...storedSrv552,
    event_id: "purchase_999",
    occurred_at: new Date(t0 + 2 * 60_000).toISOString(),
    properties: { ...(storedSrv552.properties ?? {}), order_id: "999" },
  }, t0 + 2 * 60_000 + 1_000);

  const mapWh = (event: ArchwayEvent, receivedAtMs: number): WarehouseEventRow => {
    const mapped = mapWarehouseRow(event, new Date(receivedAtMs));
    assert.equal(mapped.kind, "item");
    return mapped.item as WarehouseEventRow;
  };
  const whSrv551 = mapWh(storedSrv551, t0 + 1_000);
  const whSrv552 = mapWh(storedSrv552, t0 + 1_000);
  const whBuyerB772 = mapWh(storedBuyerB772, nowMs - 10_000);
  const whReturning999 = mapWh({
    ...storedSrv552,
    event_id: "purchase_999",
    occurred_at: new Date(t0 + 2 * 60_000).toISOString(),
    properties: { ...(storedSrv552.properties ?? {}), order_id: "999" },
  }, t0 + 2 * 60_000 + 1_000);

  // Order-only redaction listing ONLY order 551 (empty customer identity, orders_to_redact: ["551"]).
  await redact(undefined, ["551"]);
  const credentials = {
    get: async (r: { type: string }): Promise<Record<string, string>> => ({
      bigquery_sink: { access_token: "ya29.ch2_bq_0123456789" },
      snowflake_sink: { programmatic_access_token: "sf_ch2_pat_0123456789" },
      databricks_sink: { personal_access_token: "dapi_ch2_0123456789" },
    } as Record<string, Record<string, string>>)[r.type] ?? {},
  };
  type PhaseCapture = { chDeletes: string[]; chOrderInputs: string[][]; bq: Record<string, unknown>[]; sf: Record<string, unknown>[]; dbx: Record<string, unknown>[] };
  const captured: Record<"pass1" | "pass2", PhaseCapture> = {
    pass1: { chDeletes: [], chOrderInputs: [], bq: [], sf: [], dbx: [] },
    pass2: { chDeletes: [], chOrderInputs: [], bq: [], sf: [], dbx: [] },
  };
  let phase: "pass1" | "pass2" = "pass1";
  const chFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
    const q = String(init?.body ?? "");
    if (q.startsWith("DELETE FROM events")) captured[phase].chDeletes.push(q);
    if (q.startsWith("SELECT count()")) return new Response("0\n", { status: 200 });
    return new Response("", { status: 200 });
  }) as typeof globalThis.fetch;
  const whFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (url.startsWith("https://bigquery.googleapis.com/")) {
      captured[phase].bq.push(body);
      return new Response(JSON.stringify({ jobComplete: true, jobReference: { jobId: `job_ch2_${phase}` }, numDmlAffectedRows: "2" }), { status: 200 });
    }
    if (url.startsWith("https://acme-xy12345.snowflakecomputing.com/")) {
      captured[phase].sf.push(body);
      return new Response(JSON.stringify({ statementHandle: `01b2-ch2-${phase}`, stats: { numRowsDeleted: 2 } }), { status: 200 });
    }
    if (url.startsWith("https://dbc-12345678-9abc.cloud.databricks.com")) {
      captured[phase].dbx.push(body);
      return new Response(JSON.stringify({ statement_id: `01ef-ch2-${phase}`, status: { state: "SUCCEEDED" }, result: { data_array: [["2"]] } }), { status: 200 });
    }
    throw new Error(`unexpected warehouse url ${url}`);
  }) as typeof globalThis.fetch;

  const deps = {
    ...t.deps,
    autoWarehouseErasure: true,
    credentials,
    fetch: whFetch,
    erasureSinks: [{
      name: "clickhouse",
      erase: async (input: Parameters<typeof eraseFromClickHouse>[1]) => {
        if (input.orderIds?.length) captured[phase].chOrderInputs.push([...input.orderIds]);
        await eraseFromClickHouse({ url: "http://127.0.0.1:8123", database: "connections", fetch: chFetch }, { ...input, purge: false });
      },
    }],
  };

  phase = "pass1";
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0) }), { done: 1, failed: 0 });
  phase = "pass2";
  assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0 + 45 * 60_000) }), { done: 1, failed: 0 });
  assert.equal((await rows("select 1 from shopify_erasures")).length, 0);
  assert.equal((await rows("select 1 from privacy_erasure_pending_sinks where workspace_id = $1::uuid", [wsId])).length, 0);

  // Postgres deleted purchase_551, purchase_552, and checkout_started_552 while keeping Buyer B's colliding trust-1 pixel and order 772.
  assert.equal((await rows("select 1 from events where event_id in ('purchase_551', 'purchase_552') and trust = 2")).length, 0);
  assert.equal((await rows("select 1 from events where event_id = 'checkout_started_552'")).length, 0);
  assert.equal((await rows("select 1 from events where event_id = 'purchase_552' and trust = 1")).length, 1);
  assert.equal((await rows("select 1 from events where event_id = 'purchase_772' and trust = 2")).length, 1);

  // Pass 1 MUST already forward both 551 (via eraseOrders) AND 552 (via erasePerson) in ClickHouse orderIds!
  const pass1Orders = new Set(captured.pass1.chOrderInputs.flat());
  assert.ok(pass1Orders.has("551") && pass1Orders.has("552"), `Pass 1 must forward both 551 and 552 to ClickHouse: ${JSON.stringify(captured.pass1.chOrderInputs)}`);
  // Pass 2 MUST forward both 551 AND 552 in ClickHouse orderIds!
  assert.ok(captured.pass2.chOrderInputs.some((ids) => ids.includes("551") && ids.includes("552")));

  // Evaluate EVERY generated Pass 1 AND Pass 2 ClickHouse DELETE statement directly against the real mapped ClickHouse rows!
  for (const phaseName of ["pass1", "pass2"] as const) {
    const chDeletes = captured[phaseName].chDeletes;
    assert.ok(chDeletes.length > 0, `expected ClickHouse DELETE statements in ${phaseName}`);
    const chDeleted = (row: EventsRow) => chDeletes.some((stmt) => evalChDelete(stmt, row));
    assert.equal(chDeleted(chSrv551), true, `${phaseName} ClickHouse must delete delayed in-flight purchase_551 (received_at = cutoff + 1s)`);
    assert.equal(chDeleted(chSrv552), true, `${phaseName} ClickHouse must delete delayed in-flight purchase_552 (received_at = cutoff + 1s)`);
    assert.equal(chDeleted(chBuyerBColliding552), false, `${phaseName} ClickHouse must preserve Buyer B's colliding trust-1 pixel purchase_observed sharing event_id=purchase_552`);
    assert.equal(chDeleted(chBuyerB772), false, `${phaseName} ClickHouse must preserve Buyer B's order 772`);
    assert.equal(chDeleted(chReturning999), false, `${phaseName} ClickHouse must preserve returning guest post-cutoff order 999`);

    // Warehouse replay parity: BigQuery, Snowflake, and Databricks also delete both delayed purchases while preserving Buyer B and order 999!
    const bq = captured[phaseName].bq[0]!;
    const bqParams = bq.queryParameters as Array<{ name: string; parameterValue: { value?: string; arrayValues?: Array<{ value: string }> } }>;
    const bqServerIds = new Set(bqParams.find((p) => p.name === "server_insert_ids")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    const bqAllowed = new Set(bqParams.find((p) => p.name === "allowed_person_key_hashes")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
    assert.ok(bqServerIds.has(whSrv551.insert_id) && bqServerIds.has(whSrv552.insert_id));
    assert.deepEqual(whSrv552.person_key_hashes.filter((h) => !bqAllowed.has(h)), []);
    assert.ok(!bqServerIds.has(whBuyerB772.insert_id) && !bqServerIds.has(whReturning999.insert_id));

    const sf = captured[phaseName].sf[0]!;
    const sfB = sf.bindings as Record<string, { value: string }>;
    const sfServerIds = new Set<string>(JSON.parse(sfB["8"]!.value) as string[]);
    const sfServerAllowed = new Set<string>(JSON.parse(sfB["10"]!.value) as string[]);
    assert.ok(sfServerIds.has(whSrv551.insert_id) && sfServerIds.has(whSrv552.insert_id));
    assert.deepEqual(whSrv552.person_key_hashes.filter((h) => !sfServerAllowed.has(h)), []);
    assert.ok(!sfServerIds.has(whBuyerB772.insert_id) && !sfServerIds.has(whReturning999.insert_id));

    const dbx = captured[phaseName].dbx[0]!;
    const dbxParams = dbx.parameters as Array<{ name: string; value: string }>;
    const dbxServerIds = new Set<string>(JSON.parse(dbxParams.find((p) => p.name === "server_insert_ids")!.value) as string[]);
    const dbxAllowed = new Set<string>(JSON.parse(dbxParams.find((p) => p.name === "allowed_person_key_hashes")!.value) as string[]);
    assert.ok(dbxServerIds.has(whSrv551.insert_id) && dbxServerIds.has(whSrv552.insert_id));
    assert.deepEqual(whSrv552.person_key_hashes.filter((h) => !dbxAllowed.has(h)), []);
    assert.ok(!dbxServerIds.has(whBuyerB772.insert_id) && !dbxServerIds.has(whReturning999.insert_id));
  }
  // Pass 2 ClickHouse must also delete the delayed anonymous independent checkout_started_552 event on browser_ch_2!
  assert.equal(
    captured.pass2.chDeletes.some((stmt) => evalChDelete(stmt, chCheckout552)),
    true,
    "Pass 2 ClickHouse must delete delayed independent checkout_started_552 on browser_ch_2",
  );
});

it("ClickHouse and Postgres exact order-ID matching handles underscore order IDs without over-deleting another buyer (552 vs 552_ext) or missing delayed 552_ext erasures", async (ctx) => {
  const { t, rows } = await setup(ctx, true);
  const shopDomain = "underscore-engine.myshopify.com";
  const wsRes = await t.call("POST", "/admin/v1/workspaces", {
    admin: true,
    body: { slug: "underscore-engine", name: "Underscore Engine", shop_domain: shopDomain },
  });
  assert.equal(wsRes.status, 201, wsRes.text);
  const wsId = String((wsRes.json as { id: string }).id);
  const slug = "underscore-engine";
  const hmacSecret = "engine-underscore-order-secret-0123456789";

  // Configure an engine source + BigQuery, Snowflake, Databricks destinations on the workspace.
  const srcRes = await t.call("POST", `/admin/v1/workspaces/${slug}/sources`, {
    admin: true,
    body: { kind: "engine", name: "engine-underscore", hmac_secret: hmacSecret },
  });
  assert.equal(srcRes.status, 201, srcRes.text);
  await rows(
    `insert into destinations (workspace_id, type, name, enabled, config)
     values
       ($1::uuid, 'bigquery_sink', 'bq-us', true, '{"projectId":"acme-analytics","datasetId":"archway","tableId":"events"}'::jsonb),
       ($1::uuid, 'snowflake_sink', 'sf-us', true, '{"account":"acme-xy12345","database":"ANALYTICS","schema":"ARCHWAY","table":"EVENTS","warehouse":"COMPUTE_WH"}'::jsonb),
       ($1::uuid, 'databricks_sink', 'dbx-us', true, '{"host":"https://dbc-12345678-9abc.cloud.databricks.com","warehouseId":"1234567890abcdef","catalog":"main","schema":"archway","table":"events"}'::jsonb)`,
    [wsId],
  );

  const sendEngine = async (topic: string, bodyObj: Record<string, unknown>) => {
    const raw = JSON.stringify(bodyObj);
    const sig = createHmac("sha256", hmacSecret).update(raw, "utf8").digest("base64");
    const res = await t.app.request("/v1/sources/engine", {
      method: "POST",
      body: raw,
      headers: {
        "content-type": "application/json",
        "x-shopify-topic": topic,
        "x-shopify-shop-domain": shopDomain,
        "x-shopify-hmac-sha256": sig,
      },
    });
    assert.equal(res.status, 202, await res.clone().text());
  };

  const nowMs = Date.now();
  const t0 = nowMs + 1_000;
  const processedAt = new Date(nowMs - 30_000).toISOString();
  const refundAt = new Date(nowMs - 20_000).toISOString();
  const consentedBlock = { consent_scope: "marketing" };

  // Three independent buyers via real signed engine ingestion:
  // Buyer A: order "552" (purchase_552 + refund_552_901)
  await sendEngine("orders/paid", {
    id: "552",
    email: "underscore-buyer-a@example.com",
    currency: "USD",
    total_price: "25.00",
    processed_at: processedAt,
    customer: { id: "cust_a_552" },
    line_items: [],
    archway: consentedBlock,
  });
  await sendEngine("refunds/create", {
    order_id: "552",
    refund_id: "901",
    currency: "USD",
    amountMinor: 500,
    processed_at: refundAt,
    customer: { id: "cust_a_552" },
    archway: consentedBlock,
  });

  // Buyer B (UNRELATED): underscore order "552_ext" (purchase_552_ext + refund_552_ext_902 + underscore refund_id re_902)
  await sendEngine("orders/paid", {
    id: "552_ext",
    email: "underscore-buyer-b@example.com",
    currency: "USD",
    total_price: "40.00",
    processed_at: processedAt,
    customer: { id: "cust_b_552_ext" },
    line_items: [],
    archway: consentedBlock,
  });
  await sendEngine("refunds/create", {
    order_id: "552_ext",
    refund_id: "902",
    currency: "USD",
    amountMinor: 700,
    processed_at: refundAt,
    customer: { id: "cust_b_552_ext" },
    archway: consentedBlock,
  });
  await sendEngine("refunds/create", {
    order_id: "552_ext",
    refund_id: "re_902",
    currency: "USD",
    amountMinor: 300,
    processed_at: refundAt,
    customer: { id: "cust_b_552_ext" },
    archway: consentedBlock,
  });

  // Buyer C (control): order "772"
  await sendEngine("orders/paid", {
    id: "772",
    email: "underscore-buyer-c@example.com",
    currency: "USD",
    total_price: "60.00",
    processed_at: processedAt,
    customer: { id: "cust_c_772" },
    line_items: [],
    archway: consentedBlock,
  });

  const payloadOf = async (eventId: string) =>
    (await rows("select payload from events where workspace_id = $1::uuid and event_id = $2", [wsId, eventId]))[0]!.payload as ArchwayEvent;

  const mapCh = (event: ArchwayEvent, workerNowMs: number): EventsRow => {
    const res = mapClickHouse(event, { config: { database: "connections", table: "events" }, testMode: false, now: new Date(workerNowMs) });
    assert.equal(res.kind, "item");
    return res.item as EventsRow;
  };
  const mapWh = (event: ArchwayEvent, receivedAtMs: number): WarehouseEventRow => {
    const res = mapWarehouseRow(event, new Date(receivedAtMs));
    assert.equal(res.kind, "item");
    return res.item as WarehouseEventRow;
  };

  const evA552 = await payloadOf("purchase_552");
  const evARefund552 = await payloadOf("refund_552_901");
  const evB552Ext = await payloadOf("purchase_552_ext");
  const evBRefund552Ext = await payloadOf("refund_552_ext_902");
  const evBRefund552ExtUnderscore = await payloadOf("refund_552_ext_re_902");
  const evC772 = await payloadOf("purchase_772");

  // Map ClickHouse rows (both normal mapped rows with `order_id` populated AND legacy/consent-stripped rows with `order_id = null`!).
  const chA552 = mapCh(evA552, t0 + 1_000);
  const chA552Legacy: EventsRow = { ...chA552, order_id: null, person_keys: [] };
  const chARefund552 = mapCh(evARefund552, t0 + 1_000);
  const chARefund552Legacy: EventsRow = { ...chARefund552, order_id: null, person_keys: [], properties_json: "{}" };

  const chB552Ext = mapCh(evB552Ext, t0 + 1_000);
  const chB552ExtLegacy: EventsRow = { ...chB552Ext, order_id: null, person_keys: [] };
  const chBRefund552Ext = mapCh(evBRefund552Ext, t0 + 1_000);
  const chBRefund552ExtLegacy: EventsRow = { ...chBRefund552Ext, order_id: null, person_keys: [], properties_json: "{}" };
  const chBRefund552ExtRe = mapCh(evBRefund552ExtUnderscore, t0 + 1_000);
  const chBRefund552ExtReLegacyWithProp: EventsRow = { ...chBRefund552ExtRe, order_id: null, person_keys: [] };

  const chC772 = mapCh(evC772, nowMs - 10_000);
  const chReturningPostCutoff = mapCh({
    ...evB552Ext,
    event_id: "purchase_999_ext",
    occurred_at: new Date(t0 + 2 * 60_000).toISOString(),
    properties: { ...(evB552Ext.properties ?? {}), order_id: "999_ext" },
  }, t0 + 2 * 60_000 + 1_000);

  const whB552Ext = mapWh(evB552Ext, t0 + 1_000);
  const whBRefund552Ext = mapWh(evBRefund552Ext, t0 + 1_000);
  const whC772 = mapWh(evC772, nowMs - 10_000);

  const credentials = {
    get: async (r: { type: string }): Promise<Record<string, string>> => ({
      bigquery_sink: { access_token: "ya29.us_bq_0123456789" },
      snowflake_sink: { programmatic_access_token: "sf_us_pat_0123456789" },
      databricks_sink: { personal_access_token: "dapi_us_0123456789" },
    } as Record<string, Record<string, string>>)[r.type] ?? {},
  };

  // --- (a) OVER-DELETION CHECK: Erase Buyer A ("552") via admin erasure endpoint ---
  const chDeletesA: string[] = [];
  const chFetchA = (async (_input: string | URL | Request, init?: RequestInit) => {
    const q = String(init?.body ?? "");
    if (q.startsWith("DELETE FROM events")) chDeletesA.push(q);
    if (q.startsWith("SELECT count()")) return new Response("0\n", { status: 200 });
    return new Response("", { status: 200 });
  }) as typeof globalThis.fetch;
  const whFetchNoop = (async (input: string | URL | Request) => {
    const url = String(input);
    if (url.startsWith("https://bigquery.googleapis.com/")) return new Response(JSON.stringify({ jobComplete: true, jobReference: { jobId: "job_us_a" }, numDmlAffectedRows: "2" }), { status: 200 });
    if (url.startsWith("https://acme-xy12345.snowflakecomputing.com/")) return new Response(JSON.stringify({ statementHandle: "01b2-us-a", stats: { numRowsDeleted: 2 } }), { status: 200 });
    if (url.startsWith("https://dbc-12345678-9abc.cloud.databricks.com")) return new Response(JSON.stringify({ statement_id: "01ef-us-a", status: { state: "SUCCEEDED" }, result: { data_array: [["2"]] } }), { status: 200 });
    throw new Error(`unexpected ${url}`);
  }) as typeof globalThis.fetch;

  const adminApp = createApp({
    ...t.deps,
    autoWarehouseErasure: true,
    credentials,
    fetch: whFetchNoop,
    now: () => new Date(t0),
    erasureSinks: [{
      name: "clickhouse",
      erase: async (input: Parameters<typeof eraseFromClickHouse>[1]) => {
        await eraseFromClickHouse({ url: "http://127.0.0.1:8123", database: "connections", fetch: chFetchA }, { ...input, purge: false });
      },
    }],
  });
  const eraseARes = await adminApp.request(`/admin/v1/workspaces/${slug}/erasures`, {
    method: "POST",
    body: JSON.stringify({ email: "underscore-buyer-a@example.com" }),
    headers: { "content-type": "application/json", authorization: `Bearer ${t.deps.adminKey}` },
  });
  assert.equal(eraseARes.status, 200, await eraseARes.clone().text());
  assert.equal(((await eraseARes.json()) as { status: string }).status, "completed");

  // Postgres deleted Buyer A (552) and preserved ALL of Buyer B (552_ext) and Buyer C (772)!
  assert.equal((await rows("select 1 from events where workspace_id = $1::uuid and event_id in ('purchase_552', 'refund_552_901')", [wsId])).length, 0);
  assert.equal((await rows("select 1 from events where workspace_id = $1::uuid and event_id in ('purchase_552_ext', 'refund_552_ext_902', 'refund_552_ext_re_902')", [wsId])).length, 3);
  assert.equal((await rows("select 1 from events where workspace_id = $1::uuid and event_id = 'purchase_772'", [wsId])).length, 1);

  const deletedByA = (row: EventsRow) => chDeletesA.some((stmt) => evalChDelete(stmt, row));
  assert.equal(deletedByA(chA552), true, "erasing Buyer A must delete mapped purchase_552 in ClickHouse");
  assert.equal(deletedByA(chA552Legacy), true, "erasing Buyer A must delete legacy null-order_id purchase_552 in ClickHouse");
  assert.equal(deletedByA(chARefund552), true, "erasing Buyer A must delete mapped refund_552_901 in ClickHouse");
  assert.equal(deletedByA(chARefund552Legacy), true, "erasing Buyer A must delete legacy null-order_id refund_552_901 in ClickHouse");

  assert.equal(deletedByA(chB552Ext), false, "erasing Buyer A (552) MUST NOT delete unrelated Buyer B mapped purchase_552_ext");
  assert.equal(deletedByA(chB552ExtLegacy), false, "erasing Buyer A (552) MUST NOT delete unrelated Buyer B legacy purchase_552_ext");
  assert.equal(deletedByA(chBRefund552Ext), false, "erasing Buyer A (552) MUST NOT delete unrelated Buyer B mapped refund_552_ext_902");
  assert.equal(deletedByA(chBRefund552ExtLegacy), false, "erasing Buyer A (552) MUST NOT delete unrelated Buyer B legacy refund_552_ext_902");
  assert.equal(deletedByA(chBRefund552ExtRe), false, "erasing Buyer A (552) MUST NOT delete unrelated Buyer B mapped refund_552_ext_re_902");
  assert.equal(deletedByA(chBRefund552ExtReLegacyWithProp), false, "erasing Buyer A (552) MUST NOT delete unrelated Buyer B legacy refund_552_ext_re_902");
  assert.equal(deletedByA(chC772), false, "erasing Buyer A (552) MUST NOT delete control Buyer C purchase_772");

  // --- (b) UNDER-DELETION CHECK: Erase Buyer B ("552_ext") with cutoff = t0 while ClickHouse rows have received_at = t0 + 1s ---
  const chDeletesB: string[] = [];
  const whCallsB: { bq: Record<string, unknown>[]; sf: Record<string, unknown>[]; dbx: Record<string, unknown>[] } = { bq: [], sf: [], dbx: [] };
  const chFetchB = (async (_input: string | URL | Request, init?: RequestInit) => {
    const q = String(init?.body ?? "");
    if (q.startsWith("DELETE FROM events")) chDeletesB.push(q);
    if (q.startsWith("SELECT count()")) return new Response("0\n", { status: 200 });
    return new Response("", { status: 200 });
  }) as typeof globalThis.fetch;
  const whFetchB = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    if (url.startsWith("https://bigquery.googleapis.com/")) { whCallsB.bq.push(body); return new Response(JSON.stringify({ jobComplete: true, jobReference: { jobId: "job_us_b" }, numDmlAffectedRows: "3" }), { status: 200 }); }
    if (url.startsWith("https://acme-xy12345.snowflakecomputing.com/")) { whCallsB.sf.push(body); return new Response(JSON.stringify({ statementHandle: "01b2-us-b", stats: { numRowsDeleted: 3 } }), { status: 200 }); }
    if (url.startsWith("https://dbc-12345678-9abc.cloud.databricks.com")) { whCallsB.dbx.push(body); return new Response(JSON.stringify({ statement_id: "01ef-us-b", status: { state: "SUCCEEDED" }, result: { data_array: [["3"]] } }), { status: 200 }); }
    throw new Error(`unexpected ${url}`);
  }) as typeof globalThis.fetch;

  const eraseBResult = await erasePerson(
    {
      ...t.deps,
      autoWarehouseErasure: true,
      credentials,
      fetch: whFetchB,
      now: () => new Date(t0),
      erasureSinks: [{
        name: "clickhouse",
        erase: async (input: Parameters<typeof eraseFromClickHouse>[1]) => {
          await eraseFromClickHouse({ url: "http://127.0.0.1:8123", database: "connections", fetch: chFetchB }, { ...input, purge: false });
        },
      }],
    },
    wsId,
    { email: "underscore-buyer-b@example.com" },
    "underscore-under-deletion-test",
    undefined,
    { keepOtherPeople: true, before: new Date(t0) },
  );
  assert.equal(eraseBResult.status, "completed");

  const deletedByB = (row: EventsRow) => chDeletesB.some((stmt) => evalChDelete(stmt, row));
  assert.equal(deletedByB(chB552Ext), true, "erasing delayed 552_ext MUST delete mapped purchase_552_ext in ClickHouse");
  assert.equal(deletedByB(chB552ExtLegacy), true, "erasing delayed 552_ext MUST delete legacy null-order_id purchase_552_ext in ClickHouse");
  assert.equal(deletedByB(chBRefund552Ext), true, "erasing delayed 552_ext MUST delete mapped refund_552_ext_902 in ClickHouse");
  assert.equal(deletedByB(chBRefund552ExtLegacy), true, "erasing delayed 552_ext MUST delete legacy null-order_id refund_552_ext_902 in ClickHouse");
  assert.equal(deletedByB(chBRefund552ExtRe), true, "erasing delayed 552_ext MUST delete mapped refund_552_ext_re_902 in ClickHouse");
  assert.equal(deletedByB(chBRefund552ExtReLegacyWithProp), true, "erasing delayed 552_ext MUST delete legacy refund_552_ext_re_902 (with refund_id prop) in ClickHouse");
  assert.equal(deletedByB(chA552), false, "erasing 552_ext MUST NOT match order 552");
  assert.equal(deletedByB(chA552Legacy), false, "erasing 552_ext MUST NOT match legacy order 552");
  assert.equal(deletedByB(chC772), false, "erasing 552_ext MUST NOT match order 772");
  assert.equal(deletedByB(chReturningPostCutoff), false, "erasing 552_ext MUST preserve post-cutoff returning order 999_ext");

  // BigQuery, Snowflake, and Databricks ALSO target both delayed 552_ext purchase and refund while preserving 772!
  const bqBParams = whCallsB.bq[0]!.queryParameters as Array<{ name: string; parameterValue: { arrayValues?: Array<{ value: string }> } }>;
  const bqBServerIds = new Set(bqBParams.find((p) => p.name === "server_insert_ids")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
  assert.ok(bqBServerIds.has(whB552Ext.insert_id) && bqBServerIds.has(whBRefund552Ext.insert_id) && !bqBServerIds.has(whC772.insert_id));
  const sfB = whCallsB.sf[0]!.bindings as Record<string, { value: string }>;
  const sfBServerIds = new Set<string>(JSON.parse(sfB["5"]!.value) as string[]);
  assert.ok(sfBServerIds.has(whB552Ext.insert_id) && sfBServerIds.has(whBRefund552Ext.insert_id) && !sfBServerIds.has(whC772.insert_id));
  const dbxBParams = whCallsB.dbx[0]!.parameters as Array<{ name: string; value: string }>;
  const dbxBServerIds = new Set<string>(JSON.parse(dbxBParams.find((p) => p.name === "server_insert_ids")!.value) as string[]);
  assert.ok(dbxBServerIds.has(whB552Ext.insert_id) && dbxBServerIds.has(whBRefund552Ext.insert_id) && !dbxBServerIds.has(whC772.insert_id));

  // Postgres deleted Buyer B's 552_ext events and kept Buyer C's 772.
  assert.equal((await rows("select 1 from events where workspace_id = $1::uuid and event_id in ('purchase_552_ext', 'refund_552_ext_902', 'refund_552_ext_re_902')", [wsId])).length, 0);
  assert.equal((await rows("select 1 from events where workspace_id = $1::uuid and event_id = 'purchase_772'", [wsId])).length, 1);
});

for (const direction of ["erase-552", "erase-552_ext"] as const) {
  it(`consent-stripped refund with underscore refund_id (refund_552_ext_901 / refund_id=ext_901) agrees across TypeScript, Postgres, ClickHouse, and all 3 warehouses across both passes (${direction})`, async (ctx) => {
    const { t, post, rows } = await setup(ctx, true);
    const wsRow = (await rows("select id, shop_domain from workspaces"))[0]!;
    const wsId = String(wsRow.id);
    const shopDomain = String(wsRow.shop_domain);
    const srcRow = (await rows("select hmac_secret_sealed from sources where workspace_id = $1::uuid and kind = 'engine' limit 1", [wsId]))[0]!;
    const hmacSecret = unseal(String(srcRow.hmac_secret_sealed), t.deps.secretKey);
    await rows(
      `insert into destinations (workspace_id, type, name, enabled, config)
       values
         ($1::uuid, 'bigquery_sink', 'bq-rf', true, '{"projectId":"acme-analytics","datasetId":"archway","tableId":"events"}'::jsonb),
         ($1::uuid, 'snowflake_sink', 'sf-rf', true, '{"account":"acme-xy12345","database":"ANALYTICS","schema":"ARCHWAY","table":"EVENTS","warehouse":"COMPUTE_WH"}'::jsonb),
         ($1::uuid, 'databricks_sink', 'dbx-rf', true, '{"host":"https://dbc-12345678-9abc.cloud.databricks.com","warehouseId":"1234567890abcdef","catalog":"main","schema":"archway","table":"events"}'::jsonb)`,
      [wsId],
    );

    const sendEngine = async (topic: string, bodyObj: Record<string, unknown>) => {
      const raw = JSON.stringify(bodyObj);
      const sig = createHmac("sha256", hmacSecret).update(raw, "utf8").digest("base64");
      const res = await t.app.request("/v1/sources/engine", {
        method: "POST",
        body: raw,
        headers: {
          "content-type": "application/json",
          "x-shopify-topic": topic,
          "x-shopify-shop-domain": shopDomain,
          "x-shopify-hmac-sha256": sig,
        },
      });
      assert.equal(res.status, 202, await res.clone().text());
    };

    const nowMs = Date.now();
    const t0 = nowMs + 1_000;
    const processedAt = new Date(nowMs - 40_000).toISOString();
    const refundAt = new Date(nowMs - 30_000).toISOString();
    const consented = { consent_scope: "marketing" };

    // Buyer A: consented purchase_552 + unconsented signed refund_552_ext_901 whose order_id is stripped by
    // applyConsentGate while explicit properties.refund_id = "ext_901" stays intact!
    await sendEngine("orders/paid", {
      id: "552",
      email: "rf-buyer-a@example.com",
      currency: "USD",
      total_price: "25.00",
      processed_at: processedAt,
      customer: { id: "rf_cust_a" },
      line_items: [],
      archway: consented,
    });
    await sendEngine("refunds/create", {
      order_id: "552",
      refund_id: "ext_901",
      currency: "USD",
      amountMinor: 500,
      processed_at: refundAt,
      customer: { id: "rf_cust_a" },
      archway: { consent_scope: "denied" },
    });

    // Buyer B (UNRELATED): order "552_ext" (purchase_552_ext, refund_552_ext_902, refund_552_ext_re_902).
    await sendEngine("orders/paid", {
      id: "552_ext",
      email: "rf-buyer-b@example.com",
      currency: "USD",
      total_price: "40.00",
      processed_at: processedAt,
      customer: { id: "rf_cust_b" },
      line_items: [],
      archway: consented,
    });
    await sendEngine("refunds/create", {
      order_id: "552_ext",
      refund_id: "902",
      currency: "USD",
      amountMinor: 700,
      processed_at: refundAt,
      customer: { id: "rf_cust_b" },
      archway: consented,
    });
    await sendEngine("refunds/create", {
      order_id: "552_ext",
      refund_id: "re_902",
      currency: "USD",
      amountMinor: 300,
      processed_at: refundAt,
      customer: { id: "rf_cust_b" },
      archway: consented,
    });

    // Buyer C (control): order "772".
    await sendEngine("orders/paid", {
      id: "772",
      email: "rf-buyer-c@example.com",
      currency: "USD",
      total_price: "60.00",
      processed_at: processedAt,
      customer: { id: "rf_cust_c" },
      line_items: [],
      archway: consented,
    });

    const payloadOf = async (eventId: string) =>
      (await rows("select payload from events where workspace_id = $1::uuid and event_id = $2", [wsId, eventId]))[0]!.payload as ArchwayEvent;

    const evA552 = await payloadOf("purchase_552");
    const evARefundStripped = await payloadOf("refund_552_ext_901");
    const evB552Ext = await payloadOf("purchase_552_ext");
    const evBRefund902 = await payloadOf("refund_552_ext_902");
    const evBRefundRe902 = await payloadOf("refund_552_ext_re_902");
    const evC772 = await payloadOf("purchase_772");

    // Verify applyConsentGate genuinely stripped order_id while keeping refund_id = "ext_901" on Buyer A's refund!
    assert.equal((evARefundStripped.properties as Record<string, unknown>).order_id, undefined);
    assert.equal((evARefundStripped.properties as Record<string, unknown>).refund_id, "ext_901");

    const mapCh = (event: ArchwayEvent, workerNowMs: number): EventsRow => {
      const res = mapClickHouse(event, { config: { database: "connections", table: "events" }, testMode: false, now: new Date(workerNowMs) });
      assert.equal(res.kind, "item");
      return res.item as EventsRow;
    };
    const mapWh = (event: ArchwayEvent, receivedAtMs: number): WarehouseEventRow => {
      const res = mapWarehouseRow(event, new Date(receivedAtMs));
      assert.equal(res.kind, "item");
      return res.item as WarehouseEventRow;
    };

    const chA552 = mapCh(evA552, t0 + 1_000);
    const chARefundStripped = mapCh(evARefundStripped, t0 + 1_000);
    assert.equal(chARefundStripped.order_id, null);
    const chB552Ext = mapCh(evB552Ext, t0 + 1_000);
    const chBRefund902 = mapCh(evBRefund902, t0 + 1_000);
    const chBRefundRe902 = mapCh(evBRefundRe902, t0 + 1_000);
    const chC772 = mapCh(evC772, nowMs - 10_000);

    const whA552 = mapWh(evA552, t0 + 1_000);
    const whARefundInsertId = warehouseInsertId({
      workspace_id: wsId,
      source: evARefundStripped.source,
      event_id: evARefundStripped.event_id,
      trust: 2,
    });
    const whB552Ext = mapWh(evB552Ext, t0 + 1_000);
    const whBRefund902 = mapWh(evBRefund902, t0 + 1_000);
    const whBRefundRe902 = mapWh(evBRefundRe902, t0 + 1_000);
    const whC772 = mapWh(evC772, nowMs - 10_000);

    // Enqueue order-only Shopify redaction for EITHER "552" (Direction 1) OR "552_ext" (Direction 2)!
    const targetOrder = direction === "erase-552" ? "552" : "552_ext";
    const unrelatedOrder = direction === "erase-552" ? "552_ext" : "552";
    await post("redact-customer", { ...store, body: JSON.stringify({ customer: {}, orders_to_redact: [targetOrder] }) });

    const credentials = {
      get: async (r: { type: string }): Promise<Record<string, string>> => ({
        bigquery_sink: { access_token: "ya29.rf_bq_0123456789" },
        snowflake_sink: { programmatic_access_token: "sf_rf_pat_0123456789" },
        databricks_sink: { personal_access_token: "dapi_rf_0123456789" },
      } as Record<string, Record<string, string>>)[r.type] ?? {},
    };
    type PhaseCap = { chDeletes: string[]; chOrderInputs: string[][]; bq: Record<string, unknown>[]; sf: Record<string, unknown>[]; dbx: Record<string, unknown>[] };
    const captured: Record<"pass1" | "pass2", PhaseCap> = {
      pass1: { chDeletes: [], chOrderInputs: [], bq: [], sf: [], dbx: [] },
      pass2: { chDeletes: [], chOrderInputs: [], bq: [], sf: [], dbx: [] },
    };
    let phase: "pass1" | "pass2" = "pass1";
    const chFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const q = String(init?.body ?? "");
      if (q.startsWith("DELETE FROM events")) captured[phase].chDeletes.push(q);
      if (q.startsWith("SELECT count()")) return new Response("0\n", { status: 200 });
      return new Response("", { status: 200 });
    }) as typeof globalThis.fetch;
    const whFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      if (url.startsWith("https://bigquery.googleapis.com/")) { captured[phase].bq.push(body); return new Response(JSON.stringify({ jobComplete: true, jobReference: { jobId: `job_rf_${phase}` }, numDmlAffectedRows: "2" }), { status: 200 }); }
      if (url.startsWith("https://acme-xy12345.snowflakecomputing.com/")) { captured[phase].sf.push(body); return new Response(JSON.stringify({ statementHandle: `01b2-rf-${phase}`, stats: { numRowsDeleted: 2 } }), { status: 200 }); }
      if (url.startsWith("https://dbc-12345678-9abc.cloud.databricks.com")) { captured[phase].dbx.push(body); return new Response(JSON.stringify({ statement_id: `01ef-rf-${phase}`, status: { state: "SUCCEEDED" }, result: { data_array: [["2"]] } }), { status: 200 }); }
      throw new Error(`unexpected ${url}`);
    }) as typeof globalThis.fetch;

    const deps = {
      ...t.deps,
      autoWarehouseErasure: true,
      credentials,
      fetch: whFetch,
      erasureSinks: [{
        name: "clickhouse",
        erase: async (input: Parameters<typeof eraseFromClickHouse>[1]) => {
          if (input.orderIds?.length) captured[phase].chOrderInputs.push([...input.orderIds]);
          await eraseFromClickHouse({ url: "http://127.0.0.1:8123", database: "connections", fetch: chFetch }, { ...input, purge: false });
        },
      }],
    };

    // Pass 1 at t0
    phase = "pass1";
    assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0) }), { done: 1, failed: 0 });

    // Inspect durable scope_sealed BEFORE Pass 2: unrelated order ID MUST NEVER enter sealed scope!
    const jobRow = (await rows("select scope_sealed from shopify_erasures where shop_workspace_id = $1::uuid", [wsId]))[0]!;
    const sealedScope = JSON.parse(unseal(String(jobRow.scope_sealed), t.deps.secretKey)) as { orderIds?: string[] };
    assert.deepEqual(sealedScope.orderIds ?? [], [targetOrder], `sealed scope orderIds must contain ONLY [${targetOrder}] and never ${unrelatedOrder}: ${JSON.stringify(sealedScope)}`);

    // Pass 2 at t0 + 45m
    phase = "pass2";
    assert.deepEqual(await runShopifyErasures({ ...deps, now: () => new Date(t0 + 45 * 60_000) }), { done: 1, failed: 0 });
    assert.equal((await rows("select 1 from shopify_erasures where shop_workspace_id = $1::uuid", [wsId])).length, 0);
    assert.equal((await rows("select 1 from privacy_erasure_pending_sinks where workspace_id = $1::uuid", [wsId])).length, 0);

    // Check PostgreSQL final state + ClickHouse + BigQuery + Snowflake + Databricks across BOTH passes!
    const expectADeleted = direction === "erase-552";
    const expectBDeleted = direction === "erase-552_ext";

    assert.equal((await rows("select 1 from events where workspace_id = $1::uuid and event_id = 'purchase_552'", [wsId])).length, expectADeleted ? 0 : 1);
    assert.equal((await rows("select 1 from events where workspace_id = $1::uuid and event_id = 'refund_552_ext_901'", [wsId])).length, expectADeleted ? 0 : 1);
    assert.equal((await rows("select 1 from events where workspace_id = $1::uuid and event_id = 'purchase_552_ext'", [wsId])).length, expectBDeleted ? 0 : 1);
    assert.equal((await rows("select 1 from events where workspace_id = $1::uuid and event_id = 'refund_552_ext_902'", [wsId])).length, expectBDeleted ? 0 : 1);
    assert.equal((await rows("select 1 from events where workspace_id = $1::uuid and event_id = 'refund_552_ext_re_902'", [wsId])).length, expectBDeleted ? 0 : 1);
    assert.equal((await rows("select 1 from events where workspace_id = $1::uuid and event_id = 'purchase_772'", [wsId])).length, 1);

    for (const phaseName of ["pass1", "pass2"] as const) {
      const cap = captured[phaseName];
      const allForwardedOrders = new Set(cap.chOrderInputs.flat());
      assert.deepEqual([...allForwardedOrders], [targetOrder], `${phaseName} forwarded ClickHouse orderIds must be strictly [${targetOrder}]`);

      const chDeleted = (row: EventsRow) => cap.chDeletes.some((stmt) => evalChDelete(stmt, row));
      assert.equal(chDeleted(chA552), expectADeleted, `${phaseName} ClickHouse purchase_552`);
      assert.equal(chDeleted(chARefundStripped), expectADeleted, `${phaseName} ClickHouse consent-stripped refund_552_ext_901`);
      assert.equal(chDeleted(chB552Ext), expectBDeleted, `${phaseName} ClickHouse purchase_552_ext`);
      assert.equal(chDeleted(chBRefund902), expectBDeleted, `${phaseName} ClickHouse refund_552_ext_902`);
      assert.equal(chDeleted(chBRefundRe902), expectBDeleted, `${phaseName} ClickHouse refund_552_ext_re_902`);
      assert.equal(chDeleted(chC772), false, `${phaseName} ClickHouse control purchase_772`);

      const bqParams = cap.bq[0]!.queryParameters as Array<{ name: string; parameterValue: { arrayValues?: Array<{ value: string }> } }>;
      const bqServerIds = new Set(bqParams.find((p) => p.name === "server_insert_ids")?.parameterValue.arrayValues?.map((v) => v.value) ?? []);
      const sfB = cap.sf[0]!.bindings as Record<string, { value: string }>;
      const sfServerIds = new Set<string>(JSON.parse(sfB["5"]!.value) as string[]);
      const dbxParams = cap.dbx[0]!.parameters as Array<{ name: string; value: string }>;
      const dbxServerIds = new Set<string>(JSON.parse(dbxParams.find((p) => p.name === "server_insert_ids")!.value) as string[]);

      for (const [whName, serverIds] of [["BigQuery", bqServerIds], ["Snowflake", sfServerIds], ["Databricks", dbxServerIds]] as const) {
        assert.equal(serverIds.has(whA552.insert_id), expectADeleted, `${phaseName} ${whName} purchase_552`);
        assert.equal(serverIds.has(whARefundInsertId), expectADeleted, `${phaseName} ${whName} refund_552_ext_901`);
        assert.equal(serverIds.has(whB552Ext.insert_id), expectBDeleted, `${phaseName} ${whName} purchase_552_ext`);
        assert.equal(serverIds.has(whBRefund902.insert_id), expectBDeleted, `${phaseName} ${whName} refund_552_ext_902`);
        assert.equal(serverIds.has(whBRefundRe902.insert_id), expectBDeleted, `${phaseName} ${whName} refund_552_ext_re_902`);
        assert.equal(serverIds.has(whC772.insert_id), false, `${phaseName} ${whName} control purchase_772`);
      }
    }
  });
}
