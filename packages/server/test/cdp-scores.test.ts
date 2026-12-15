import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { sql } from "drizzle-orm";
import { computeScores } from "../src/cdp/scores.ts";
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
      INSERT INTO cdp_events (workspace_id, profile_id, event_id, event_name, effective_at, properties)
      SELECT ${w.workspaceId}::uuid, ${human}::uuid, 'human_' || n,
        'message_opened', '2026-06-25T22:00:00Z'::timestamptz, '{"channel":"email","verified_human":true}'::jsonb
      FROM generate_series(1, 15) n
      UNION ALL
      SELECT ${w.workspaceId}::uuid, ${proxy}::uuid, 'proxy_' || n,
        'message_opened', '2026-06-25T18:00:00Z'::timestamptz, '{"channel":"email","verified_human":true,"apple_mpp":true}'::jsonb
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
    const cached = await t.db.execute<{ traits_cache: Record<string, unknown> }>(sql`
      SELECT traits_cache FROM cdp_profiles WHERE workspace_id = ${w.workspaceId}::uuid AND profile_id = ${human}::uuid
    `);
    assert.equal(cached.rows[0]!.traits_cache.engagement_status, "active");

    const inspected = await t.call("GET", path + `/profiles/${human}`, { admin: true });
    assert.equal(inspected.status, 200, inspected.text);
    assert.equal(inspected.json.traits.engagement_status, "active");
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
  const props = '{"order_id":"usd-order","refund_id":"refund-a","value_minor":200,"currency":"USD"}';
  await t.db.execute(sql`
    INSERT INTO cdp_events(workspace_id, profile_id, event_id, event_name, effective_at, properties)
    VALUES (${w.workspaceId}::uuid, ${profileId}::uuid, 'refund_score_a', 'refund', '2026-02-02', ${props}::jsonb)
  `);
  const forgedRefund = await request({ asOf, currency: "USD" });
  assert.equal(forgedRefund.json.calibration.gamma, 200);
  await t.db.execute(sql`
    INSERT INTO events(workspace_id, source_id, event_id, event_name, type, occurred_at, trust, consent_scope, payload)
    VALUES (${w.workspaceId}::uuid, ${w.engineSourceId}::uuid, 'refund_score_a', 'refund', 'track', '2026-02-02',
      2, 'analytics', jsonb_build_object('properties', ${props}::jsonb))
  `);
  const verifiedRefund = await request({ asOf, currency: "USD" });
  assert.equal(verifiedRefund.status, 200, verifiedRefund.text);
  assert.equal(verifiedRefund.json.calibration.gamma, 100);

  const custom = await t.call("PUT", path + "/data-graph", { admin: true, body: { graph: {
    parentModel: "person",
    models: { person: {
      name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
      columns: { profile_id: { name: "profile_id", valueType: "uuid", sensitivity: "public", allowed_uses: ["segmentation"] } },
    } },
  } } });
  assert.equal(custom.status, 200, custom.text);
  const refused = await request({ asOf, currency: "USD" });
  assert.equal(refused.status, 400, refused.text);
  assert.equal(refused.json.error, "unsupported_scoring_graph");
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
