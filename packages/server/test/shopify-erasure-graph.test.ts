// A Shopify customer redaction with the identity graph on, with no ClickHouse: what goes, and what another buyer keeps.
import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { it, type TestContext } from "node:test";
import { createApp } from "../src/app.ts";
import { logConflict } from "../src/cdp/idr.ts";
import { eraseBrowserVisits, eraseOrders, erasureHashOf, profileLockKey } from "../src/lifecycle.ts";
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
