import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import { computeScores } from "../src/cdp/scores.ts";
import { sources } from "../src/db/schema.ts";
import { ingestRaw } from "../src/ingest.ts";
import { pruneOnce } from "../src/lifecycle.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";

test("scores only the selected workspace and derives local-time affinity from human engagement", async () => {
  const t = await createTestApp({ cdpEnabled: true });
  try {
    const w = await seedWorkspace(t, { slug: "scoring", scope: "marketing" });
    const other = await seedWorkspace(t, { slug: "other-scoring", scope: "marketing" });
    const [human, proxy, foreign] = [randomUUID(), randomUUID(), randomUUID()];
    const asOf = "2026-06-26T00:00:00Z";
    await t.db.execute(sql`
      INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, created_at) VALUES
        (${w.workspaceId}::uuid, ${human}::uuid, '{"timezone":"America/Los_Angeles"}', '2026-01-01'),
        (${w.workspaceId}::uuid, ${proxy}::uuid, '{}', '2026-01-01'),
        (${other.workspaceId}::uuid, ${foreign}::uuid, '{}', '2026-01-01')
    `);
    await t.db.execute(sql`
      INSERT INTO commerce_orders (workspace_id, profile_id, order_id, status, currency, total_minor, created_at) VALUES
        (${w.workspaceId}::uuid, ${human}::uuid, 'order-a', 'paid', 'USD', 1000, '2026-01-02T14:00:00Z'),
        (${w.workspaceId}::uuid, ${human}::uuid, 'order-b', 'paid', 'USD', 2000, '2026-06-25T14:00:00Z'),
        (${w.workspaceId}::uuid, ${proxy}::uuid, 'order-future', 'paid', 'USD', 5000, '2026-07-01T14:00:00Z'),
        (${other.workspaceId}::uuid, ${foreign}::uuid, 'order-c', 'paid', 'EUR', 1000, '2026-06-25T14:00:00Z')
    `);
    await t.db.execute(sql`
      INSERT INTO cdp_events (workspace_id, profile_id, event_id, event_name, effective_at, properties, source_trust)
      SELECT ${w.workspaceId}::uuid, ${human}::uuid, 'human_' || n,
        'message_opened', '2026-06-25T22:00:00Z'::timestamptz, '{"channel":"email","verified_human":true}'::jsonb, 2
      FROM generate_series(1, 15) n
      UNION ALL
      SELECT ${w.workspaceId}::uuid, ${proxy}::uuid, 'proxy_' || n,
        'message_opened', '2026-06-25T18:00:00Z'::timestamptz, '{"channel":"email","verified_human":true,"apple_mpp":true}'::jsonb, 2
      FROM generate_series(1, 15) n
    `);
    const path = `/admin/v1/workspaces/${w.slug}/cdp`;
    assert.equal((await t.call("POST", path + "/scores/compute", { body: { asOf } })).status, 401);
    const response = await t.call("POST", path + "/scores/compute", { admin: true, body: { asOf } });
    assert.equal(response.status, 200, response.text);
    const result = response.json;
    assert.equal(result.scanned, 2);
    assert.equal(result.engine, "wasm");
    const saved = async () => (await t.db.execute<{ profile_id: string; score: Record<string, unknown> }>(sql`
      SELECT profile_id, jsonb_object_agg(trait_key, value_json) AS score
      FROM cdp_profile_computed_traits GROUP BY profile_id ORDER BY profile_id
    `)).rows;
    const scores = await saved();
    assert.equal(result.persisted, scores.reduce((count, row) => count + Object.keys(row.score).length, 0));
    assert.equal(scores.length, 2);
    const scoredHuman = scores.find((row) => row.profile_id === human)!.score;
    const scoredProxy = scores.find((row) => row.profile_id === proxy)!.score;
    assert.equal(scoredHuman.best_send_hour, 15);
    assert.equal(scoredHuman.engagement_status, "active");
    assert.ok(Number(scoredHuman.predicted_clv_365d) > 0);
    assert.equal(scoredProxy.engagement_status, "sunset_candidate");
    assert.equal(scoredProxy.predicted_clv_365d, null);
    assert.ok(Number(scoredHuman.predicted_aov) > 0);
    assert.equal(scoredProxy.predicted_aov, null);
    const cached = await t.db.execute<{ traits_cache: Record<string, unknown> }>(sql`
      SELECT traits_cache FROM cdp_profiles WHERE workspace_id = ${w.workspaceId}::uuid AND profile_id = ${human}::uuid
    `);
    assert.equal(cached.rows[0]!.traits_cache.engagement_status, "active");

    const inspected = await t.call("GET", path + `/profiles/${human}`, { admin: true });
    assert.equal(inspected.status, 200, inspected.text);
    assert.equal(inspected.json.traits.engagement_status, "active");
    assert.equal(inspected.json.trait_computed_at.engagement_status, response.json.computedAt);
    assert.deepEqual(Object.keys(inspected.json.trait_computed_at).sort(), Object.keys(inspected.json.traits).sort());
    const resolveActive = () => t.call("POST", path + "/audiences/resolve", {
      admin: true,
      body: { context: "analytics", ir: {
        version: "audience-ir/1", workspaceId: w.workspaceId, parentModel: "customers",
        root: { kind: "trait", trait: "engagement_status", op: "eq", value: "active" },
      } },
    });
    const resolved = await resolveActive();
    assert.equal(resolved.status, 200, resolved.text);
    assert.deepEqual(resolved.json.profile_ids, [human]);
    await computeScores(t.deps, w.workspaceId, { asOf });
    assert.deepEqual(await saved(), scores);
    const bad = await t.call("POST", path + "/scores/compute", { admin: true, body: { timezone: "UTC'); SELECT 1; --" } });
    assert.equal(bad.status, 400, bad.text);
    assert.deepEqual(await saved(), scores);

    // The request zone is the fallback for a missing or unrecognized profile zone.
    for (const [profileZone, hour] of [[null, 18], ["Etc/NoSuchZone", 18], ["UTC", 22], ["America/New_York", 18]] as const) {
      await t.db.execute(sql`
        UPDATE cdp_profiles SET attributes = ${JSON.stringify(profileZone ? { timezone: profileZone } : {})}::jsonb
        WHERE workspace_id = ${w.workspaceId}::uuid AND profile_id = ${human}::uuid
      `);
      await computeScores(t.deps, w.workspaceId, { asOf, timezone: "America/New_York", chunkSize: 1 });
      assert.equal((await saved()).find(row => row.profile_id === human)!.score.best_send_hour, hour);
    }

    await t.db.execute(sql`UPDATE cdp_profiles SET suppressed_at = now() WHERE profile_id = ${human}::uuid`);
    await computeScores(t.deps, w.workspaceId, { asOf });
    assert.deepEqual((await saved()).map((row) => row.profile_id), [proxy]);
    assert.deepEqual((await resolveActive()).json.profile_ids, []);
  } finally {
    await t.drop();
  }
});

test("requires mixed-currency workspaces to choose a currency and refuses unclassified graphs", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { slug: "score-policies" });
  const profileId = randomUUID();
  const asOf = "2026-06-26T00:00:00Z";
  await t.db.execute(sql`
    INSERT INTO cdp_profiles(workspace_id, profile_id, created_at)
    VALUES (${w.workspaceId}::uuid, ${profileId}::uuid, '2026-01-01')
  `);
  await t.db.execute(sql`
    INSERT INTO commerce_orders(workspace_id, profile_id, order_id, status, currency, total_minor, created_at)
    VALUES (${w.workspaceId}::uuid, ${profileId}::uuid, 'usd-order', 'paid', 'USD', 400, '2026-02-01'),
      (${w.workspaceId}::uuid, ${profileId}::uuid, 'eur-order', 'paid', 'EUR', 200, '2026-02-01')
  `);
  const path = `/admin/v1/workspaces/${w.slug}/cdp`;
  const request = (body?: unknown) => t.call("POST", path + "/scores/compute", { admin: true, body });
  const invalid = await request({ asOf, timezone: "Etc/NoSuchZone" });
  assert.equal(invalid.status, 400, invalid.text);
  assert.equal(invalid.json.error, "unknown_timezone");
  const mixed = await request({ asOf });
  assert.equal(mixed.status, 400, mixed.text);
  assert.equal(mixed.json.error, "ambiguous_currency");
  assert.equal((await t.db.execute(sql`SELECT 1 FROM cdp_profile_computed_traits`)).rowCount, 0);

  const paid = await request({ asOf, currency: "USD" });
  assert.equal(paid.status, 200, paid.text);
  assert.equal(paid.json.currency, "USD");
  assert.equal(paid.json.calibration.gamma, 200);
  const custom = await t.call("PUT", path + "/data-graph", { admin: true, body: { graph: {
    parentModel: "person",
    traits: { visible_count: { name: "visible_count", valueType: "integer", sensitivity: "public", allowed_uses: ["personalization"] } },
    models: { person: {
      name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
      columns: { profile_id: { name: "profile_id", valueType: "uuid", sensitivity: "public", allowed_uses: ["segmentation"] } },
    } },
  } } });
  assert.equal(custom.status, 200, custom.text);
  // A graph replacement normally invalidates these rows. Simulate pre-existing
  // data so the GET must enforce both permissions and the value match itself.
  await t.pool.query("UPDATE cdp_profiles SET traits_cache = $1 WHERE profile_id = $2",
    [{ hidden_rank: 7, visible_count: 2 }, profileId]);
  await t.pool.query(`INSERT INTO cdp_profile_computed_traits(workspace_id,profile_id,trait_key,value_json,computed_at)
    VALUES ($1,$2,'hidden_rank','7',now()), ($1,$2,'visible_count','1',now())`, [w.workspaceId, profileId]);
  const restricted = await t.call("GET", path + "/profiles/" + profileId, { admin: true });
  assert.equal(restricted.status, 200);
  assert.deepEqual(restricted.json.traits, { visible_count: 2 });
  assert.deepEqual(restricted.json.trait_computed_at, {});
  const refused = await request({ asOf, currency: "USD" });
  assert.equal(refused.status, 400, refused.text);
  assert.equal(refused.json.error, "unsupported_scoring_graph");
});

test("scores every profile of a workspace larger than the chunk size exactly as one chunk", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { slug: "scoring-large" });
  const asOf = "2026-06-26T00:00:00Z";
  const ids = Array.from({ length: 10 }, () => randomUUID());
  await t.db.execute(sql`
    INSERT INTO cdp_profiles (workspace_id, profile_id, created_at)
    VALUES ${sql.join(ids.map((id) => sql`(${w.workspaceId}::uuid, ${id}::uuid, '2026-01-01')`), sql`, `)}
  `);
  // Profile i spends 1000 on its first order and 1000 * (i + 1) on its second, so its mean repeat spend is 1000 * (i + 1).
  await t.db.execute(sql`
    INSERT INTO commerce_orders (workspace_id, profile_id, order_id, status, currency, total_minor, created_at)
    VALUES ${sql.join(ids.flatMap((id, i) => [
      sql`(${w.workspaceId}::uuid, ${id}::uuid, ${`first-${i}`}, 'paid', 'USD', 1000, '2026-01-02')`,
      sql`(${w.workspaceId}::uuid, ${id}::uuid, ${`second-${i}`}, 'paid', 'USD', ${1000 * (i + 1)}, '2026-03-01')`,
    ]), sql`, `)}
  `);
  const stored = async () => (await t.db.execute<{ profile_id: string; trait_key: string; value_json: unknown }>(sql`
    SELECT profile_id, trait_key, value_json FROM cdp_profile_computed_traits
    WHERE workspace_id = ${w.workspaceId}::uuid ORDER BY profile_id, trait_key
  `)).rows;
  const run = (chunkSize?: number) => computeScores(t.deps, w.workspaceId, { asOf, ...(chunkSize ? { chunkSize } : {}) });

  await t.pool.query("UPDATE cdp_profiles SET traits_cache = $1 WHERE workspace_id = $2",
    [{ loyalty: "gold", predicted_aov: -1 }, w.workspaceId]);
  await t.pool.query(`INSERT INTO cdp_profile_computed_traits (workspace_id, profile_id, trait_key, value_json)
    VALUES ($1, $2, 'predicted_aov', '-1')`, [w.workspaceId, ids[0]]);
  const streamed = await run(3);
  assert.equal(streamed.scanned, 10);
  assert.equal(streamed.scored, 10);
  assert.equal(streamed.chunks, 4);
  const rows = await stored();
  assert.equal(streamed.persisted, rows.length);
  assert.equal(new Set(rows.map((row) => row.profile_id)).size, 10);
  assert.equal(rows.filter((row) => row.trait_key === "predicted_aov" && Number(row.value_json) > 0).length, 10);
  async function verifyCache() {
    const cached = await t.pool.query(`
      SELECT p.traits_cache, jsonb_object_agg(t.trait_key,t.value_json) AS scores
      FROM cdp_profiles p JOIN cdp_profile_computed_traits t USING (workspace_id,profile_id)
      WHERE p.workspace_id = $1 GROUP BY p.profile_id, p.traits_cache`, [w.workspaceId]);
    assert.equal(cached.rowCount, ids.length);
    for (const row of cached.rows) assert.deepEqual(row.traits_cache, { loyalty: "gold", ...row.scores });
  }
  await verifyCache();

  // An extra hour still contains all expected JSON values but must be repaired.
  await t.pool.query(`UPDATE cdp_profiles SET traits_cache = jsonb_set(traits_cache, '{send_time_distribution,24}', '0')
    WHERE workspace_id = $1 AND profile_id = $2`, [w.workspaceId, ids[0]]);
  const otherVersions = async () => (await t.pool.query(`
    SELECT profile_id, xmin::text FROM cdp_profiles
    WHERE workspace_id = $1 AND profile_id <> $2 ORDER BY profile_id`, [w.workspaceId, ids[0]])).rows;
  const unchanged = await otherVersions();

  // Chunks are ranked and calibrated against the whole cohort, so the chunk size does not change a score.
  for (const chunkSize of [4, 100, undefined]) {
    const again = await run(chunkSize);
    assert.equal(again.persisted, rows.length);
    const fresh = await t.pool.query(`SELECT 1 FROM cdp_profile_computed_traits
      WHERE workspace_id = $1 AND computed_at = $2`, [w.workspaceId, again.computedAt]);
    assert.equal(fresh.rowCount, rows.length);
    assert.deepEqual(again.calibration, streamed.calibration);
    assert.deepEqual(await stored(), rows);
    await verifyCache();
    assert.deepEqual(await otherVersions(), unchanged);
  }

  await assert.rejects(run(-1), { code: "invalid_score_options" });
  await assert.rejects(computeScores(t.deps, w.workspaceId, { asOf, chunkSize: 20_001 }), { code: "invalid_score_options" });
});

test("picks one currency for the whole workspace even when each chunk holds a single currency", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { slug: "scoring-chunk-currency" });
  const [eur, usd] = [randomUUID(), randomUUID()];
  const asOf = "2026-06-26T00:00:00Z";
  await t.db.execute(sql`
    INSERT INTO cdp_profiles (workspace_id, profile_id, created_at) VALUES
      (${w.workspaceId}::uuid, ${usd}::uuid, '2026-01-01'), (${w.workspaceId}::uuid, ${eur}::uuid, '2026-01-01')
  `);
  await t.db.execute(sql`
    INSERT INTO commerce_orders (workspace_id, profile_id, order_id, status, currency, total_minor, created_at) VALUES
      (${w.workspaceId}::uuid, ${usd}::uuid, 'usd-order', 'paid', 'USD', 400, '2026-02-01'),
      (${w.workspaceId}::uuid, ${eur}::uuid, 'eur-order', 'paid', 'EUR', 200, '2026-02-01')
  `);
  await assert.rejects(computeScores(t.deps, w.workspaceId, { asOf, chunkSize: 1 }), { code: "ambiguous_currency" });
  assert.equal((await t.db.execute(sql`SELECT 1 FROM cdp_profile_computed_traits`)).rowCount, 0);
  const result = await computeScores(t.deps, w.workspaceId, { asOf, currency: "EUR", chunkSize: 1 });
  assert.equal(result.scanned, 2);
  assert.equal(result.currency, "EUR");
  const aov = (await t.db.execute<{ profile_id: string; value_json: number | null }>(sql`
    SELECT profile_id, value_json FROM cdp_profile_computed_traits WHERE trait_key = 'predicted_aov'
  `)).rows;
  assert.equal(aov.find((row) => row.profile_id === usd)!.value_json, null);
  assert.ok(Number(aov.find((row) => row.profile_id === eur)!.value_json) > 0);
});

test("keeps scoring unavailable in router-only mode", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: false });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { slug: "scoring-disabled" });
  const response = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/scores/compute`, { admin: true });
  assert.equal(response.status, 404, response.text);
  const relation = await t.db.execute<{ name: string | null }>(sql`SELECT to_regclass('cdp_profile_computed_traits') AS name`);
  assert.equal(relation.rows[0]!.name, null);
});

test("engine refund credit survives raw retention without inheriting a colliding projection's profile", async (ctx) => {
  let clock = new Date();
  const t = await createTestApp({ cdpEnabled: true, now: () => clock });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { slug: "retained-refunds", scope: "marketing" });
  const at = (minutes: number) => new Date(clock.getTime() + minutes * 60_000).toISOString();
  const cutoff = at(1);
  const requestScores = () => t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/scores/compute`, {
    admin: true, body: { asOf: cutoff, currency: "USD" },
  });
  const signed = (topic: string, payload: Record<string, unknown>) => {
    const raw = JSON.stringify({ ...payload, archway: { consent_scope: "marketing" } });
    return t.call("POST", "/v1/sources/engine", { raw, headers: {
      "x-shopify-topic": topic,
      "x-shopify-shop-domain": "retained-refunds.example.com",
      "x-shopify-hmac-sha256": signShopifyBody(raw, w.engineSecret),
    } });
  };
  const paid = await signed("orders/paid", {
    id: "retained-order", currency: "USD", totalMinor: "400", processed_at: at(-60), customer: { id: "safe-buyer" },
  });
  assert.equal(paid.status, 202, paid.text);
  const before = await requestScores();
  assert.equal(before.status, 200, before.text);
  assert.equal(before.json.calibration.gamma, 200);

  const collisionId = "refund_retained-order_collision";
  const publicRefund = await t.call("POST", "/v1/track", { key: w.writeKey, body: {
    event_id: collisionId, event_name: "refund", source: "web", occurred_at: at(-30),
    identity: { user_id: "safe-buyer" }, consent: { scope: "marketing" },
    properties: { order_id: "retained-order", refund_id: "collision", currency: "USD", value_minor: 100 },
  } });
  assert.equal(publicRefund.status, 202, publicRefund.text);
  assert.equal((await requestScores()).json.calibration.gamma, 200);

  const mismatched = await signed("refunds/create", {
    order_id: "retained-order", refund_id: "collision", amountMinor: "100", currency: "USD",
    processed_at: at(-30), customer: { id: "different-shopper" },
  });
  assert.equal(mismatched.status, 202, mismatched.text);
  const matchesInRaw = await t.db.execute(sql`SELECT 1 FROM events WHERE workspace_id = ${w.workspaceId}::uuid AND event_id = ${collisionId}`);
  assert.equal(matchesInRaw.rowCount, 2);
  assert.equal((await requestScores()).json.calibration.gamma, 200);
  const projectedCollision = await t.db.execute<{ source_trust: number; belongs_to_buyer: boolean }>(sql`
    SELECT p.source_trust, p.profile_id = o.profile_id AS belongs_to_buyer FROM cdp_events p
    JOIN commerce_orders o ON o.workspace_id = p.workspace_id AND o.order_id = 'retained-order'
    WHERE p.workspace_id = ${w.workspaceId}::uuid AND p.event_id = ${collisionId}
  `);
  assert.deepEqual(projectedCollision.rows, [{ source_trust: 2, belongs_to_buyer: false }]);

  const valid = await signed("refunds/create", {
    order_id: "retained-order", refund_id: "correct", amountMinor: "200", currency: "USD", processed_at: at(-20),
  });
  assert.equal(valid.status, 202, valid.text);
  const credited = await requestScores();
  assert.equal(credited.status, 200, credited.text);
  assert.equal(credited.json.calibration.gamma, 100);
  const values = async () => (await t.db.execute(sql`
    SELECT profile_id, value_json FROM cdp_profile_computed_traits
    WHERE workspace_id = ${w.workspaceId}::uuid AND trait_key = 'predicted_clv_365d'
    ORDER BY profile_id
  `)).rows;
  const ordinaryId = "refund_retained-order_unrelated";
  const viewed = await t.call("POST", "/v1/track", { key: w.writeKey, body: {
    event_id: ordinaryId, event_name: "page_view", occurred_at: at(-15),
    identity: { user_id: "other-visitor" }, consent: { scope: "marketing" },
  } });
  assert.equal(viewed.status, 202, viewed.text);
  const collidingTopic = await signed("refunds/create", {
    order_id: "retained-order", refund_id: "unrelated", amountMinor: "100", currency: "USD", processed_at: at(-15),
  });
  assert.equal(collidingTopic.status, 202, collidingTopic.text);
  const unrelated = await t.db.execute<{ event_name: string; source_trust: number }>(sql`
    SELECT event_name, source_trust FROM cdp_events WHERE workspace_id = ${w.workspaceId}::uuid AND event_id = ${ordinaryId}
  `);
  assert.deepEqual(unrelated.rows, [{ event_name: "page_view", source_trust: 1 }]);
  const beforePrune = await requestScores();
  assert.equal(beforePrune.status, 200, beforePrune.text);
  assert.equal(beforePrune.json.calibration.gamma, 100);
  const creditedValues = await values();


  clock = new Date(clock.getTime() + 3 * 86400_000);
  const pruned = await pruneOnce(t.deps, { eventsDays: 1, deliveriesDays: 1, logDays: 1 });
  assert.equal(pruned.events, 6);
  const retained = await requestScores();
  assert.equal(retained.status, 200, retained.text);
  assert.equal(retained.json.calibration.gamma, 100);
  assert.deepEqual(await values(), creditedValues);
});

test("converts a refund paid in the buyer's currency at the order's own totals, and counts the ones it cannot", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { slug: "buyer-currency-refunds", scope: "marketing" });
  const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
  const signed = async (topic: string, payload: Record<string, unknown>) => {
    const raw = JSON.stringify({ ...payload, archway: { consent_scope: "marketing" } });
    const response = await t.call("POST", "/v1/sources/engine", { raw, headers: {
      "x-shopify-topic": topic,
      "x-shopify-shop-domain": "buyer-currency-refunds.example.com",
      "x-shopify-hmac-sha256": signShopifyBody(raw, w.engineSecret),
    } });
    assert.equal(response.status, 202, response.text);
  };
  const scores = async () => (await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/scores/compute`, {
    admin: true, body: { asOf: at(1), currency: "USD" },
  })).json;
  await signed("orders/paid", {
    id: "abroad", currency: "USD", total_price: "4.00", processed_at: at(-60), customer: { id: "buyer" },
    total_price_set: {
      shop_money: { amount: "4.00", currency_code: "USD" }, presentment_money: { amount: "3.00", currency_code: "EUR" },
    },
  });
  const refund = (id: string, amount: string, currency: string) => signed("refunds/create", {
    id, order_id: "abroad", processed_at: at(-20), transactions: [{ kind: "refund", status: "success", amount, currency }],
  });
  assert.equal((await scores()).calibration.gamma, 200);
  await refund("half", "1.50", "EUR");
  const half = await scores();
  assert.deepEqual([half.calibration.gamma, half.unconvertedRefunds], [100, 0]);
  await refund("elsewhere", "1.00", "CHF");
  const other = await scores();
  assert.deepEqual([other.calibration.gamma, other.unconvertedRefunds], [100, 1]);
});

test("converts refunds using only the latest trusted purchase terms effective at the score cutoff", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { slug: "refund-cutoff", scope: "marketing" });
  const buyer = randomUUID();
  await t.db.execute(sql`
    INSERT INTO cdp_profiles (workspace_id, profile_id, created_at)
    VALUES (${w.workspaceId}::uuid, ${buyer}::uuid, '2026-01-01T00:00:00Z')
  `);
  await t.db.execute(sql`
    INSERT INTO commerce_orders (workspace_id, profile_id, order_id, status, currency, total_minor, created_at)
    VALUES (${w.workspaceId}::uuid, ${buyer}::uuid, 'order', 'paid', 'USD', 400, '2026-01-02T00:00:00Z')
  `);
  await t.db.execute(sql`
    INSERT INTO cdp_events (workspace_id, profile_id, event_id, event_name, effective_at, properties, source_trust)
    SELECT ${w.workspaceId}::uuid, ${buyer}::uuid, id, name, at_time::timestamptz, props::jsonb, trust FROM (VALUES
      ('credit', 'refund', '2026-01-03T00:00:00Z', '{"order_id":"order","currency":"EUR","value_minor":150}', 2),
      ('first', 'purchase', '2026-01-04T00:00:00Z', '{"order_id":"order","presentment_currency":"EUR","presentment_total_minor":300}', 2),
      ('public', 'purchase', '2026-01-05T00:00:00Z', '{"order_id":"order","presentment_currency":"EUR","presentment_total_minor":200}', 1),
      ('revised', 'purchase', '2026-01-06T00:00:00Z', '{"order_id":"order","presentment_currency":"EUR","presentment_total_minor":600}', 2)
    ) AS evidence(id, name, at_time, props, trust)
  `);
  const score = async (asOf: string) => {
    const response = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/scores/compute`, {
      admin: true, body: { asOf, currency: "USD" },
    });
    assert.equal(response.status, 200, response.text);
    return [response.json.calibration.gamma, response.json.unconvertedRefunds];
  };
  assert.deepEqual(await score("2026-01-03T00:00:00Z"), [200, 1]);
  assert.deepEqual(await score("2026-01-05T00:00:00Z"), [100, 0]);
  assert.deepEqual(await score("2026-01-06T00:00:00Z"), [150, 0]);
});

test("scores verified human email activity from a trusted batch and rejects public and proxy signals", async (ctx) => {
  const clock = new Date();
  const t = await createTestApp({ cdpEnabled: true, now: () => clock });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { slug: "scoring-public-signals", scope: "marketing" });
  const signal = (number: number, eventName: string) => ({
    event_id: `scoring_public_${number}`, event_name: eventName, source: "server",
    occurred_at: clock.toISOString(), identity: { instance_id: "untrusted-device" },
    consent: { scope: "marketing" }, properties: { channel: "email", verified_human: true, apple_mpp: false, is_bot: false },
  });
  const one = await t.call("POST", "/v1/track", { key: w.writeKey, body: signal(0, "message_opened") });
  assert.equal(one.status, 202, one.text);
  const batch = await t.call("POST", "/v1/batch", { key: w.writeKey, body: {
    batch: Array.from({ length: 12 }, (_, i) => signal(i + 1, "message_clicked")),
  } });
  assert.equal(batch.status, 202, batch.text);
  const projections = await t.db.execute<{ source_trust: number }>(sql`
    SELECT source_trust FROM cdp_events WHERE workspace_id = ${w.workspaceId}::uuid
  `);
  assert.deepEqual(projections.rows.map((row) => row.source_trust), Array(13).fill(1));
  const [provider] = await t.db.insert(sources).values({
    kind: "reverse_etl", name: "scoring-import", workspaceId: w.workspaceId, defaultConsentScope: "marketing",
  }).returning();
  const trusted = await ingestRaw(t.deps, provider!, Array.from({ length: 24 }, (_, i) => {
    const row = signal(i + 30, i < 12 ? "message_clicked" : "message_opened");
    const proxy = i >= 12;
    return {
      ...row,
      identity: { instance_id: proxy ? "trusted-proxy" : "trusted-human" },
      properties: { ...row.properties, apple_mpp: proxy },
    };
  }), {});
  assert.ok(trusted.every((result) => result.status === "accepted"));
  const trustedRows = await t.db.execute(sql`
    SELECT event_id FROM cdp_events WHERE workspace_id = ${w.workspaceId}::uuid AND source_trust = 2
  `);
  assert.equal(trustedRows.rowCount, 24);
  await computeScores(t.deps, w.workspaceId, { asOf: new Date(clock.getTime() + 60_000).toISOString() });
  const values = (await t.db.execute<{ id_value_norm: string; value_json: string }>(sql`
    SELECT i.id_value_norm, t.value_json FROM cdp_profile_computed_traits t
    JOIN cdp_identities i USING (workspace_id, profile_id)
    WHERE t.workspace_id = ${w.workspaceId}::uuid AND t.trait_key = 'engagement_status'
    ORDER BY i.id_value_norm
  `)).rows;
  assert.deepEqual(values, [
    { id_value_norm: "trusted-human", value_json: "active" },
    { id_value_norm: "trusted-proxy", value_json: "sunset_candidate" },
    { id_value_norm: "untrusted-device", value_json: "sunset_candidate" },
  ]);
});
