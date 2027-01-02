import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { CDP_OPTIONAL_SQL } from "@archwayai/connections-cdp";
import { createServer } from "node:http";
import { it } from "node:test";
import type { TestContext } from "node:test";
import { runDueCohortSyncs, syncReviewLockKey } from "../src/cdp/cohort-sync.ts";
import { materializerLockKey } from "../src/cdp/data-graph.ts";
import { runCdpMigrations } from "../src/db/client.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { countPoolSql, createTestApp, seedWorkspace } from "./helpers.ts";

// The admin API needs proof of an SMS marketing opt-in.
const tcpa_evidence = { opt_in_method: "import", sender_id: "SHOP", disclosure_copy_hash: "d".repeat(64) };

it("gates activation DDL, preserves pending legacy events and serializes optional upgrades", async (ctx) => {
  const t = await createTestApp();
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const pool = t.db.$client;
  assert.equal((await pool.query("SELECT 1 FROM pg_tables WHERE schemaname='public' AND tablename LIKE 'cdp_%'")).rowCount, 0);
  for (const path of ["traits", "audience-syncs", "cohort-outbox"]) {
    assert.equal((await t.call("GET", `/admin/v1/workspaces/${w.slug}/cdp/${path}`, { admin: true })).status, 404);
  }
  await pool.query(CDP_OPTIONAL_SQL);
  const migration = "0011_cdp_v1_1a_composable_core.sql";
  await pool.query(readFileSync(new URL("../migrations/cdp/" + migration, import.meta.url), "utf8"));
  await pool.query("CREATE TABLE cdp_schema_migrations(name text PRIMARY KEY, applied_at timestamptz DEFAULT now())");
  await pool.query("INSERT INTO cdp_schema_migrations(name) VALUES ($1)", [migration]);
  await pool.query("INSERT INTO cdp_cohort_outbox(workspace_id,event_id,payload_json) VALUES ($1,'legacy','{}')", [w.workspaceId]);
  await Promise.all([runCdpMigrations(t.db), runCdpMigrations(t.db)]);
  assert.equal((await pool.query("SELECT * FROM cdp_schema_migrations WHERE name LIKE '0012_%'")).rowCount, 1);
  assert.equal((await pool.query("SELECT * FROM cdp_cohort_outbox WHERE sync_id IS NULL AND delivered_at IS NULL")).rowCount, 1);
  for (const table of ["cdp_audience_syncs", "cdp_computed_traits", "cdp_profile_computed_traits"]) {
    assert.equal((await pool.query("SELECT to_regclass($1) AS name", [table])).rows[0].name, table);
  }
});

async function fixture(ctx: TestContext) {
  let clock = new Date("2026-12-11T18:15:00Z");
  const t = await createTestApp({ cdpEnabled: true, now: () => clock });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { scope: "marketing" });
  const other = await seedWorkspace(t, { slug: "other" });
  const pool = t.db.$client;
  const calls: { body: string; key: string }[] = [];
  let fails = false;
  let response = "{}";
  let pause: (() => Promise<void>) | undefined;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    calls.push({ body, key: String(req.headers["idempotency-key"]) });
    await pause?.();
    res.writeHead(fails ? 503 : 200).end(fails ? "private@example.test provider diagnostic" : response);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  ctx.after(() => {
    server.closeAllConnections();
    server.close();
  });
  const addr = server.address();
  assert.ok(addr && typeof addr !== "string");
  const origin = "http://127.0.0.1:" + addr.port;
  t.deps.cohortLoopbackOrigin = origin;
  const api = (method: string, path: string, body?: unknown, slug = w.slug) =>
    t.call(method, `/admin/v1/workspaces/${slug}/cdp${path}`, { admin: true, body });
  const profile = async (email: string, slug = w.slug) => {
    const r = await api("POST", "/profiles", {
      email,
      attributes: { country: "US" },
      consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }],
    }, slug);
    assert.equal(r.status, 201, r.text);
    return r.json.profile_id as string;
  };
  const audience = await api("POST", "/audiences", {
    name: "US",
    ir: {
      version: "audience-ir/1",
      workspaceId: w.workspaceId,
      parentModel: "customers",
      root: { kind: "property", property: "country", op: "eq", value: "US" },
    },
  });
  assert.equal(audience.status, 201, audience.text);
  const secret = "fixture-signing-key-000000000000000000000";
  const created = await api("POST", "/audience-syncs", {
    audience_id: audience.json.audience_id,
    name: "local",
    destination_type: "signed_webhook",
    config: { url: origin + "/diff" },
    credentials: { secret },
  });
  assert.equal(created.status, 201, created.text);
  const sync = created.json.sync_id as string;
  assert.ok(sync && !created.text.includes(secret));
  const path = "/audience-syncs/" + sync;
  const materialize = async () => {
    const r = await api("POST", "/materialize", { emit_cohort_events: true });
    assert.equal(r.status, 200, r.text);
  };
  const run = async () => {
    const r = await api("POST", path + "/run", {});
    assert.equal(r.status, 200, r.text);
    return r.json;
  };
  const rows = async () =>
    (await pool.query("SELECT * FROM cdp_cohort_outbox WHERE sync_id=$1 ORDER BY generation,profile_id", [sync])).rows;
  return {
    pause: (fn: () => Promise<void>) => {
      pause = fn;
    },
    audience: audience.json.audience_id as string,
    t,
    w,
    other,
    pool,
    calls,
    api,
    profile,
    run,
    rows,
    materialize,
    path,
    secret,
    sync,
    missingContacts: () => {
      response = JSON.stringify({ recordIdsMissing: ["12345"] });
    },
    fail: (state: boolean) => {
      fails = state;
    },
    tick: (minutes = 60) => {
      clock = new Date(clock.getTime() + minutes * 60_000);
    },
  };
}

it("delivers each audience transition once, isolates tenants and drains concurrent runs", async (ctx) => {
  const f = await fixture(ctx);
  const pid = await f.profile("First@Example.test");
  await f.materialize();
  await f.materialize();
  assert.equal((await f.rows()).length, 1);
  assert.equal((await f.api("POST", f.path + "/run", {}, f.other.slug)).status, 404);
  await Promise.all([f.run(), f.run()]);
  assert.equal(f.calls.length, 1);
  assert.match(f.calls[0]!.body, /"add"/);
  assert.ok(f.calls[0]!.body.includes(createHash("sha256").update("first@example.test").digest("hex")));
  assert.ok(!f.calls[0]!.body.includes("@"));
  assert.ok(!f.calls[0]!.body.includes(pid));
  f.tick();
  await f.api("PATCH", "/profiles/" + pid, { ops: [{ op: "set", key: "country", value: "CA" }] });
  await f.materialize();
  await f.run();
  assert.match(f.calls[1]!.body, /"remove"/);
  assert.notEqual(f.calls[1]!.key, f.calls[0]!.key);
  assert.deepEqual((await f.rows()).map((r) => r.status), ["delivered", "delivered"]);
  assert.equal((await f.api("PATCH", f.path, { enabled: false })).status, 200);
  assert.equal((await f.api("DELETE", f.path)).status, 200);
});

it("cancels pending adds on opt-out and erasure, retaining only sealed removal evidence", async (ctx) => {
  const f = await fixture(ctx);
  const a = await f.profile("withdraw@example.test");
  const b = await f.profile("erase@example.test");
  await f.materialize();
  f.tick();
  const denied = await f.api("POST", "/profiles/" + a + "/consent", { channel: "email", status: "unsubscribed" });
  assert.equal(denied.status, 201, denied.text);
  await erasePerson(f.t.deps, f.w.workspaceId, { user_id: b });
  const rows = await f.rows();
  assert.equal(rows.length, 2);
  for (const r of rows) {
    assert.equal(r.action, "remove");
    assert.equal(r.priority, "urgent");
    assert.equal(r.status, "pending");
    assert.ok(!JSON.stringify(r).includes("@example.test"));
  }
  await f.run();
  assert.ok(f.calls.every((c) => c.body.includes('"remove"')));
  assert.ok(f.calls.length > 0);
  await f.materialize();
  assert.equal((await f.rows()).length, 2);
  const status = await f.api("GET", "/cohort-outbox");
  assert.equal(status.json.counts.delivered, 2);
  for (const value of [a, b, f.secret, "@example.test", "sealed_payload"]) assert.ok(!status.text.includes(value));
});

it("retries the same delivery key and dead-letters only the failed batch without reflecting provider data", async (ctx) => {
  const f = await fixture(ctx);
  await f.profile("private@example.test");
  await f.materialize();
  f.fail(true);
  await f.run();
  await f.run();
  assert.equal(f.calls.length, 1);
  for (let i = 1; i < 5; i++) {
    f.tick();
    await f.run();
  }
  assert.equal(f.calls.length, 5);
  assert.equal(new Set(f.calls.map((r) => r.key)).size, 1);
  assert.equal((await f.rows())[0].status, "dead_letter");
  f.fail(false);
  await f.profile("next@example.test");
  await f.materialize();
  await f.run();
  const status = await f.api("GET", "/cohort-outbox");
  assert.equal(status.json.counts.dead_letter, 1);
  assert.equal(status.json.counts.delivered, 1);
  const listing = await f.api("GET", "/audience-syncs");
  const raw = JSON.stringify((await f.pool.query("SELECT * FROM cdp_audience_syncs")).rows);
  for (const s of [status.text, listing.text, raw]) assert.doesNotMatch(s, /private@|fixture-signing|provider diagnostic/);
});

it("withdraws immediately through public consent and suppression, even before the next materialization", async (ctx) => {
  const f = await fixture(ctx);
  const pid = await f.profile("public@example.test");
  const second = await f.profile("suppress@example.test");
  await f.materialize();
  f.tick();
  const withdrawal = await f.t.call("POST", "/v1/consent", {
    key: f.w.writeKey,
    body: {
      event_id: "explicit-denial",
      occurred_at: "2026-12-11T19:15:00Z",
      identity: { user_id: pid },
      consent: { scope: "denied" },
    },
  });
  assert.ok(withdrawal.status < 300, withdrawal.text);
  assert.equal((await f.api("PATCH", "/profiles/" + second, { suppressed: true })).status, 200);
  assert.deepEqual((await f.rows()).map((r) => [r.action, r.priority]), [["remove", "urgent"], ["remove", "urgent"]]);
  await f.materialize();
  assert.equal((await f.rows()).length, 2);
  assert.equal((await f.api("DELETE", "/audiences/" + f.audience)).status, 409);
});

it("keeps phone private for email-only consent and refuses sync-blocked predicates", async (ctx) => {
  const f = await fixture(ctx);
  const pid = await f.profile("onechannel@example.test");
  await f.pool.query(
    `INSERT INTO cdp_channel_endpoints(workspace_id,endpoint_id,profile_id,channel,address_or_token,address_hash,status)
    VALUES ($1,uuidv7(),$2,'sms','1234567890',repeat('1',64),'active')`,
    [f.w.workspaceId, pid],
  );
  await f.materialize();
  await f.run();
  assert.doesNotMatch(f.calls[0]!.body, /phone_hash/);
  const a = await f.api("POST", "/audiences", {
    name: "Internal",
    ir: {
      version: "audience-ir/1",
      workspaceId: f.w.workspaceId,
      parentModel: "customers",
      root: { kind: "trait", trait: "child_birthday_month", op: "eq", value: "04" },
    },
  });
  assert.equal(a.status, 201, a.text);
  const blocked = await f.api("POST", "/audience-syncs", {
    audience_id: a.json.audience_id,
    name: "blocked",
    destination_type: "signed_webhook",
    config: { url: f.t.deps.cohortLoopbackOrigin + "/diff" },
    credentials: { secret: f.secret },
  });
  assert.equal(blocked.status, 400);
});

it("serializes a withdrawal behind an in-flight add and schedules the urgent removal without delay", async (ctx) => {
  const f = await fixture(ctx);
  const pid = await f.profile("race@example.test");
  await f.materialize();
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.pause(async () => {
    started.resolve();
    await release.promise;
  });
  const run = f.run();
  await started.promise;
  f.tick();
  const revoke = f.api("POST", "/profiles/" + pid + "/consent", { channel: "email", status: "unsubscribed" });
  release.resolve();
  await run;
  assert.equal((await revoke).status, 201);
  const cron = "/internal/cron/cohorts";
  assert.equal((await f.t.call("POST", cron)).status, 401);
  const result = await f.t.call("POST", cron, { headers: { authorization: "Bearer " + f.t.deps.cronSecret } });
  assert.equal(result.status, 200, result.text);
  assert.deepEqual(f.calls.map((c) => JSON.parse(c.body).action), ["add", "remove"]);
});

it("rechecks scheduled withdrawals for delivered members without waiting for new deltas", async (ctx) => {
  const f = await fixture(ctx);
  const pid = await f.profile("scheduled@example.test");
  await f.materialize();
  await f.run();
  assert.equal((await f.api("PATCH", f.path, { schedule_minutes: 1440 })).status, 200);
  const response = await f.api("POST", "/profiles/" + pid + "/consent", {
    channel: "email",
    status: "unsubscribed",
    effective_at: "2026-12-11T19:00:00Z",
  });
  assert.equal(response.status, 201);
  const cron = () => f.t.call("POST", "/internal/cron/cohorts", { headers: { authorization: "Bearer " + f.t.deps.cronSecret } });
  await cron();
  assert.equal(f.calls.length, 1);
  f.tick();
  await cron();
  assert.deepEqual(f.calls.map((r) => JSON.parse(r.body).action), ["add", "remove"]);
  assert.equal((await f.rows())[1].priority, "urgent");
});

async function scheduledWithdrawals(ctx: TestContext, syncCount: number) {
  const f = await fixture(ctx);
  const { workspaceId, slug } = f.other;
  const healthy = await f.profile("healthy@example.test");
  await f.materialize();
  await f.run();

  const audience = async (name: string, value: string) => {
    const saved = await f.api("POST", "/audiences", {
      name, ir: {
        version: "audience-ir/1", workspaceId, parentModel: "customers",
        root: { kind: "property", property: "country", op: "eq", value },
      },
    }, slug);
    assert.equal(saved.status, 201, saved.text);
    return saved.json.audience_id as string;
  };
  const active = await audience("US", "US");
  const unused = await audience("Unused", "CA");
  const syncIds: string[] = [];
  for (let i = 0; i < syncCount; i++) {
    const sync = await f.api("POST", "/audience-syncs", {
      audience_id: active, name: "legacy-" + i, destination_type: "signed_webhook",
      config: { url: f.t.deps.cohortLoopbackOrigin + "/diff" }, credentials: { secret: f.secret },
    }, slug);
    assert.equal(sync.status, 201, sync.text);
    syncIds.push(sync.json.sync_id);
  }
  const legacy = await f.profile("legacy@example.test", slug);
  const built = await f.api("POST", "/materialize", {}, slug);
  assert.equal(built.status, 200, built.text);
  const cron = () => runDueCohortSyncs(f.t.deps);
  assert.deepEqual(await cron(), { attempted: syncCount, failed: 0 });
  for (const [id, workspace] of [[healthy, f.w.slug], [legacy, slug]] as const) {
    const consent = await f.api("POST", "/profiles/" + id + "/consent", {
      channel: "email", status: "unsubscribed", effective_at: "2026-12-11T19:00:00Z",
    }, workspace);
    assert.equal(consent.status, 201, consent.text);
  }

  // Before 0027 reserved commerce_products for the catalog, a custom model
  // could use cdp_related.commerce_products. Restore that saved graph here.
  const field = (name: string, valueType = "string") => ({
    name, valueType, sensitivity: "public", allowed_uses: ["segmentation", "personalization", "external_destination"],
  });
  const customers = {
    name: "customers", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
    columns: { profile_id: field("profile_id", "uuid"), country: field("country"), email_hash: field("email_hash") },
  };
  const products = {
    name: "products", kind: "related", tableName: "commerce_products", primaryKey: "product_id",
    columns: { product_id: field("product_id") },
  };
  const restoreGraph = () => f.pool.query("INSERT INTO cdp_data_graphs(workspace_id,graph_json) VALUES ($1,$2)", [
    workspaceId, JSON.stringify({ parentModel: "customers", models: { customers, products } }),
  ]);
  const actions = (email: string) => {
    const hash = createHash("sha256").update(email).digest("hex");
    return f.calls.filter(c => c.body.includes(hash)).map(c => JSON.parse(c.body).action);
  };
  return { f, cron, actions, restoreGraph, syncIds, unused, active, legacy };
}

it("checks two idle workspaces in at most four data queries before consent changes take effect", async ctx => {
  const { f, cron } = await scheduledWithdrawals(ctx, 1);
  const counter = countPoolSql(f.t.runtimePool);
  try {
    assert.deepEqual(await cron(), { attempted: 0, failed: 0 });
    assert.ok(counter.dataCount > 0 && counter.dataCount <= 4, `Saw ${counter.dataCount} data queries`);
    assert.equal(f.calls.length, 2);
  } finally {
    counter.restore();
  }
});

it("shares 25 urgent slots across workspaces before taking a second sync from one", async ctx => {
  const { f, cron, actions, syncIds } = await scheduledWithdrawals(ctx, 25);
  for (const id of syncIds) {
    const disabled = await f.api("PATCH", "/audience-syncs/" + id, { enabled: false }, f.other.slug);
    assert.equal(disabled.status, 200, disabled.text);
  }
  f.tick();
  assert.deepEqual(await cron(), { attempted: 25, failed: 0 });
  assert.deepEqual(actions("healthy@example.test"), ["add", "remove"]);
  assert.deepEqual(actions("legacy@example.test"), [...Array(25).fill("add"), ...Array(24).fill("remove")]);
  assert.deepEqual(await cron(), { attempted: 1, failed: 0 });
  assert.deepEqual(actions("legacy@example.test"), [...Array(25).fill("add"), ...Array(25).fill("remove")]);
  assert.deepEqual(await cron(), { attempted: 0, failed: 0 });
});

it("finishes selected withdrawals before regular additions from the same syncs", async ctx => {
  const { f, cron, actions } = await scheduledWithdrawals(ctx, 2);
  await f.profile("later@example.test", f.other.slug);
  const built = await f.api("POST", "/materialize", {}, f.other.slug);
  assert.equal(built.status, 200, built.text);
  f.tick();
  assert.deepEqual(await cron(), { attempted: 3, failed: 0 });
  assert.deepEqual(actions("legacy@example.test"), ["add", "add", "remove", "remove"]);
  assert.deepEqual(actions("later@example.test"), ["add", "add"]);
  assert.deepEqual(f.calls.slice(3).map(c => JSON.parse(c.body).action), ["remove", "remove", "remove", "add", "add"]);
  assert.deepEqual(await cron(), { attempted: 0, failed: 0 });
});

async function deliveredMember(ctx: TestContext) {
  const f = await fixture(ctx);
  const member = await f.profile("original@example.test");
  await f.materialize();
  assert.equal((await f.run()).delivered, 1);
  const lastSynced = async () => {
    const result = await f.pool.query<{ last_synced_at: Date }>("SELECT last_synced_at FROM cdp_audience_syncs WHERE id=$1", [f.sync]);
    return result.rows[0]!.last_synced_at.getTime();
  };
  const withdraw = async (effective_at?: string) => {
    const consent = await f.api("POST", "/profiles/" + member + "/consent", { channel: "email", status: "unsubscribed", effective_at });
    assert.equal(consent.status, 201, consent.text);
  };
  const actions = () => f.calls.map(call => JSON.parse(call.body).action);
  const cron = () => runDueCohortSyncs(f.t.deps);
  return { f, lastSynced, initial: await lastSynced(), withdraw, actions, cron };
}

it("includes a newly effective withdrawal in the first 25 slots despite earlier removals in 25 other workspaces", ctx =>
  competingWithdrawals(ctx, "separate"));

it("counts a reserved live withdrawal as that workspace's turn when its queued removal can wait", ctx =>
  competingWithdrawals(ctx, "shared"));

it("serves a sibling withdrawal when a workspace's first sync is locked and 24 peers are due", ctx =>
  competingWithdrawals(ctx, "locked"));

async function competingWithdrawals(ctx: TestContext, mode: "separate" | "shared" | "locked") {
  const { f, withdraw, cron } = await deliveredMember(ctx);
  const peers = [];
  for (let i = 1; i <= 25; i++) {
    const shared = mode !== "separate" && i === 2;
    const { slug, workspaceId } = shared ? f.w : await seedWorkspace(f.t, { slug: "market-" + i, scope: "marketing" });
    const country = shared ? "CA" : "US";
    const audience = await f.api("POST", "/audiences", {
      name: country, ir: {
        version: "audience-ir/1", workspaceId, parentModel: "customers",
        root: { kind: "property", property: "country", op: "eq", value: country },
      },
    }, slug);
    assert.equal(audience.status, 201);
    const sync = await f.api("POST", "/audience-syncs", {
      audience_id: audience.json.audience_id, name: "Retail", destination_type: "signed_webhook",
      config: { url: f.t.deps.cohortLoopbackOrigin + "/diff" }, credentials: { secret: f.secret },
    }, slug);
    assert.equal(sync.status, 201);
    const profile = await f.api("POST", "/profiles", {
      email: slug + "@example.test", attributes: { country },
      consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }],
    }, slug);
    assert.equal(profile.status, 201);
    peers.push({ slug, member: profile.json.profile_id });
    assert.equal((await f.api("POST", "/materialize", {}, slug)).status, 200);
  }
  assert.deepEqual(await cron(), { attempted: 25, failed: 0 });
  if (mode === "locked") {
    await withdraw();
  } else {
    await withdraw("2026-12-11T18:19:00Z");
    assert.deepEqual(await cron(), { attempted: 0, failed: 0 });
  }
  const before = f.calls.length;
  assert.equal(before, 26);
  f.tick(1);
  // The shared workspace queues a removal after the oldest peer but before the others.
  for (const [index, { slug, member }] of peers.entries()) {
    if (index === 1 || index === 2) f.tick(1);
    const result = await f.api("POST", "/profiles/" + member + "/consent", { channel: "email", status: "unsubscribed" }, slug);
    assert.equal(result.status, 201);
  }
  const waiting = await f.pool.query("SELECT 1 FROM cdp_cohort_outbox WHERE status='pending' AND action='remove' AND priority='urgent'");
  assert.equal(waiting.rowCount, mode === "locked" ? 26 : 25);

  f.tick(1);
  const lock = mode === "locked" ? await f.pool.connect() : null;
  try {
    if (lock) {
      await lock.query("BEGIN");
      const held = await lock.query("SELECT id FROM cdp_audience_syncs WHERE id=$1 FOR UPDATE", [f.sync]);
      assert.equal(held.rowCount, 1);
    }
    assert.deepEqual(await cron(), { attempted: 25, failed: 0 });
    assert.equal(f.calls.length - before, 25);
  } finally {
    if (lock) {
      await lock.query("ROLLBACK");
      lock.release();
    }
  }
  const original = createHash("sha256").update("original@example.test").digest("hex");
  assert.equal(f.calls.slice(before).some(call => call.body.includes(original)), mode !== "locked");
  const quiet = (await f.rows()).filter(row => row.action === "remove");
  assert.deepEqual(quiet.map(row => [row.priority, row.status]), [["urgent", mode === "locked" ? "pending" : "delivered"]]);
  const served = await f.pool.query("SELECT DISTINCT workspace_id FROM cdp_cohort_outbox WHERE action='remove' AND status='delivered'");
  assert.equal(served.rowCount, 25);
  assert.deepEqual(await cron(), { attempted: 1, failed: 0 });
  assert.deepEqual(await cron(), { attempted: 0, failed: 0 });
  const sent = f.calls.slice(before);
  assert.equal(sent.length, 26);
  assert.ok(sent.some(call => call.body.includes(original)));
  assert.equal(new Set(sent.map(call => call.key)).size, 26);
  assert.ok(sent.every(call => JSON.parse(call.body).action === "remove"));
  for (const { slug } of peers) {
    const hash = createHash("sha256").update(slug + "@example.test").digest("hex");
    assert.ok(sent.some(call => call.body.includes(hash)));
  }
}

it("retries a due removal batch with the original key when only one member becomes urgent", ctx =>
  retryRemovalBatch(ctx, "after"));

it("keeps a due removal batch together when one member becomes urgent before the first send", ctx =>
  retryRemovalBatch(ctx, "before"));

async function retryRemovalBatch(ctx: TestContext, promote: "before" | "after") {
  const f = await fixture(ctx);
  const a = await f.profile("first@example.test");
  const b = await f.profile("second@example.test");
  await f.materialize();
  assert.equal((await f.run()).delivered, 2);
  for (const id of [a, b]) {
    const move = await f.api("PATCH", "/profiles/" + id, {
      ops: [{ op: "set", key: "country", value: "CA" }],
    });
    assert.equal(move.status, 200, move.text);
  }
  await f.materialize();
  const withdraw = async () => {
    const consent = await f.api("POST", "/profiles/" + a + "/consent", { channel: "email", status: "unsubscribed" });
    assert.equal(consent.status, 201, consent.text);
  };
  f.fail(true);
  if (promote === "before") {
    f.tick();
    await withdraw();
    assert.deepEqual(await runDueCohortSyncs(f.t.deps), { attempted: 1, failed: 0 });
  } else {
    await f.run();
  }
  assert.equal(f.calls.length, 2);
  const failed = f.calls[1]!;
  assert.equal(JSON.parse(failed.body).action, "remove");
  f.fail(false);
  f.tick(1);
  if (promote === "after") await withdraw();
  const pending = (await f.rows()).filter(row => row.action === "remove");
  assert.deepEqual(pending.map(row => row.priority).sort(), ["normal", "urgent"]);
  assert.ok(pending.every(row => row.status === "pending" && row.attempts === 1));
  assert.deepEqual(await runDueCohortSyncs(f.t.deps), { attempted: 1, failed: 0 });
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls[2]!.key, failed.key);
  assert.deepEqual(JSON.parse(f.calls[2]!.body), JSON.parse(failed.body));
  assert.deepEqual(await runDueCohortSyncs(f.t.deps), { attempted: 0, failed: 0 });
}

it("keeps the interval available for normal delivery after an urgent withdrawal at the due time", async ctx => {
  const { f, lastSynced, initial, withdraw, actions, cron } = await deliveredMember(ctx);
  f.tick();
  await withdraw();
  assert.deepEqual(await cron(), { attempted: 1, failed: 0 });
  assert.deepEqual(actions(), ["add", "remove"]);
  assert.equal(await lastSynced(), initial);

  await f.profile("second@example.test");
  await f.materialize();
  assert.deepEqual(await cron(), { attempted: 1, failed: 0 });
  assert.deepEqual(actions(), ["add", "remove", "add"]);
  assert.equal(await lastSynced(), initial + 3_600_000);
  assert.deepEqual(await cron(), { attempted: 0, failed: 0 });
});

it("retries an addition with the same key after a withdrawal without sending a new addition early", async ctx => {
  const { f, lastSynced, initial, withdraw, actions, cron } = await deliveredMember(ctx);
  await f.profile("retry@example.test");
  await f.materialize();
  f.fail(true);
  assert.equal((await f.run()).pending, 1);
  f.fail(false);
  const retryKey = f.calls[1]!.key;
  assert.ok(retryKey && retryKey !== "undefined");

  f.tick(1);
  await f.profile("notdue@example.test");
  await f.materialize();
  await withdraw();
  assert.deepEqual(await cron(), { attempted: 1, failed: 0 });
  assert.deepEqual(actions(), ["add", "add", "remove", "add"]);
  assert.equal(f.calls[3]!.key, retryKey);
  assert.equal(await lastSynced(), initial);
  assert.deepEqual(await cron(), { attempted: 0, failed: 0 });

  f.tick(59);
  assert.deepEqual(await cron(), { attempted: 1, failed: 0 });
  assert.deepEqual(actions(), ["add", "add", "remove", "add", "add"]);
  assert.notEqual(f.calls[4]!.key, retryKey);
  assert.deepEqual(await cron(), { attempted: 0, failed: 0 });
});

it("leaves a locked sync unchanged and delivers its withdrawal before its addition after unlock", async ctx => {
  const { f, lastSynced, initial, withdraw, actions, cron } = await deliveredMember(ctx);
  await f.profile("pending@example.test");
  await f.materialize();
  await withdraw();
  f.tick();
  const rows = await f.rows();
  const client = await f.pool.connect();
  try {
    await client.query("BEGIN");
    const held = await client.query("SELECT id FROM cdp_audience_syncs WHERE id=$1 FOR UPDATE", [f.sync]);
    assert.equal(held.rowCount, 1);
    assert.deepEqual(await cron(), { attempted: 1, failed: 0 });
    assert.deepEqual(actions(), ["add"]);
    assert.deepEqual(await f.rows(), rows);
    assert.equal(await lastSynced(), initial);
  } finally {
    await client.query("ROLLBACK");
    client.release();
  }
  assert.deepEqual(await cron(), { attempted: 1, failed: 0 });
  assert.deepEqual(actions(), ["add", "remove", "add"]);
  assert.deepEqual(await cron(), { attempted: 0, failed: 0 });
});

it("does not duplicate a withdrawal or pass it with a normal addition during overlapping scheduler ticks", async ctx => {
  const { f, lastSynced, initial, withdraw, actions, cron } = await deliveredMember(ctx);
  await f.profile("pending@example.test");
  await f.materialize();
  await withdraw();
  f.tick();
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.pause(async () => {
    if (f.calls.length !== 2) return;
    entered.resolve();
    await release.promise;
  });
  const running = cron();
  const timeout = setTimeout(() => entered.reject(new Error("Withdrawal did not reach the receiver")), 5000);
  try {
    await entered.promise;
    const overlapping = await cron();
    assert.equal(overlapping.failed, 0);
    assert.deepEqual(actions(), ["add", "remove"]);
    assert.equal(await lastSynced(), initial);
  } finally {
    clearTimeout(timeout);
    release.resolve();
    await running;
  }
  assert.deepEqual(await running, { attempted: 1, failed: 0 });
  assert.deepEqual(actions(), ["add", "remove", "add"]);
  assert.equal(new Set(f.calls.map(call => call.key)).size, 3);
  assert.equal(await lastSynced(), initial + 3_600_000);
  assert.deepEqual(await cron(), { attempted: 0, failed: 0 });
});

it("keeps one workspace serial while a second delivers past a stalled withdrawal", async ctx => {
  const { f, cron, actions } = await scheduledWithdrawals(ctx, 2);
  f.tick();
  const both = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.pause(async () => {
    if (f.calls.length === 5) both.resolve();
    await release.promise;
  });
  const run = cron();
  const timeout = setTimeout(() => both.reject(new Error("Second workspace did not reach the destination")), 5000);
  try {
    await both.promise;
    assert.deepEqual(actions("healthy@example.test"), ["add", "remove"]);
    assert.deepEqual(actions("legacy@example.test"), ["add", "add", "remove"]);
  } finally {
    clearTimeout(timeout);
    release.resolve();
    await run;
  }
  assert.deepEqual(await run, { attempted: 3, failed: 0 });
  assert.deepEqual(actions("legacy@example.test"), ["add", "add", "remove", "remove"]);
  assert.deepEqual(await cron(), { attempted: 0, failed: 0 });
});

it("leaves 25 normal removals on schedule when a later edit revokes export permission", async ctx => {
  const { f, cron, actions, active, legacy } = await scheduledWithdrawals(ctx, 25);
  const { slug, workspaceId } = f.other;
  const move = await f.api("PATCH", "/profiles/" + legacy, {
    ops: [{ op: "set", key: "country", value: "CA" }],
  }, slug);
  assert.equal(move.status, 200, move.text);
  const built = await f.api("POST", "/materialize", {}, slug);
  assert.equal(built.status, 200, built.text);
  const waiting = await f.pool.query(`SELECT 1 FROM cdp_cohort_outbox WHERE workspace_id=$1
    AND action='remove' AND priority='normal' AND status='pending'`, [workspaceId]);
  assert.equal(waiting.rowCount, 25);
  const current = (await f.api("GET", "/audiences/" + active, undefined, slug)).json;
  const saved = await f.api("POST", "/audiences", {
    audience_id: active, name: current.name,
    ir: { ...current.ir_json, root: { kind: "property", property: "first_name", op: "eq", value: "Ada" } },
  }, slug);
  assert.equal(saved.status, 201, saved.text);
  assert.deepEqual(await cron(), { attempted: 0, failed: 0 });
  assert.deepEqual(actions("legacy@example.test"), Array(25).fill("add"));
  f.tick(1440);
  await cron();
  await cron();
  assert.deepEqual(actions("legacy@example.test"), [...Array(25).fill("add"), ...Array(25).fill("remove")]);
  assert.deepEqual(actions("healthy@example.test"), ["add", "remove"]);
  assert.deepEqual(await cron(), { attempted: 0, failed: 0 });
});

it("delivers scheduled withdrawals past a full batch on an invalid ready graph", async ctx => {
  const { f, cron, actions, restoreGraph } = await scheduledWithdrawals(ctx, 25);
  // Older adds give these 25 urgent rechecks precedence over the healthy
  // workspace regardless of UUID order. Neither withdrawal is queued yet.
  await f.profile("pending@example.test", f.other.slug);
  const built = await f.api("POST", "/materialize", {}, f.other.slug);
  assert.equal(built.status, 200, built.text);
  await restoreGraph();
  f.tick();
  assert.deepEqual(await cron(), { attempted: 1, failed: 0, invalid_graph_workspaces: 1 });
  assert.deepEqual(await cron(), { attempted: 0, failed: 0, invalid_graph_workspaces: 1 });
  assert.deepEqual(actions("healthy@example.test"), ["add", "remove"]);
  assert.deepEqual(actions("legacy@example.test"), Array(25).fill("add"));
  assert.deepEqual(actions("pending@example.test"), []);
});

it("delivers scheduled withdrawals in healthy workspaces while a legacy graph awaits repair", async ctx => {
  const { f, cron, actions, restoreGraph, syncIds, unused } = await scheduledWithdrawals(ctx, 1);
  const { workspaceId, slug } = f.other;
  await restoreGraph();
  const deleted = await f.api("DELETE", "/audiences/" + unused, undefined, slug);
  assert.equal(deleted.status, 200, deleted.text);
  f.tick();
  assert.deepEqual(await cron(), { attempted: 1, failed: 0, invalid_graph_workspaces: 1 });
  assert.deepEqual(actions("healthy@example.test"), ["add", "remove"]);
  assert.deepEqual(actions("legacy@example.test"), ["add"]);
  assert.equal((await f.rows())[1].priority, "urgent");

  // Disabling clears the final member and leaves an urgent outbox entry.
  // A failed claim here must not keep taking a scheduler slot on every tick.
  const paused = await f.api("PATCH", "/audience-syncs/" + syncIds[0], { enabled: false }, slug);
  assert.equal(paused.status, 200, paused.text);
  const warnings: unknown[] = [];
  const held = await runDueCohortSyncs({ ...f.t.deps, log: record => warnings.push(record) });
  assert.deepEqual(held, { attempted: 0, failed: 0, invalid_graph_workspaces: 1 });
  assert.deepEqual(warnings, [{ level: "warn", msg: "cohort sync held for invalid data graph", invalid_graph_workspaces: 1 }]);
  assert.deepEqual(actions("legacy@example.test"), ["add"]);

  await f.pool.query("UPDATE cdp_data_graphs SET graph_json=graph_json #- '{models,products}' WHERE workspace_id=$1", [workspaceId]);
  assert.deepEqual(await cron(), { attempted: 1, failed: 0 });
  assert.deepEqual(await cron(), { attempted: 0, failed: 0 });
  assert.deepEqual(actions("legacy@example.test"), ["add", "remove"]);
  assert.deepEqual(actions("healthy@example.test"), ["add", "remove"]);
});

it("blocks transitive exports and cancels a pending add when the sync is disabled", async (ctx) => {
  const f = await fixture(ctx);
  const createAudience = (name: string, root: unknown) =>
    f.api("POST", "/audiences", {
      name,
      ir: { version: "audience-ir/1", workspaceId: f.w.workspaceId, parentModel: "customers", root },
    });
  const a = await createAudience("Blocked", { kind: "property", property: "first_name", op: "eq", value: "Example" });
  assert.equal(a.status, 201);
  const b = await createAudience("Reference", { kind: "audience_ref", audienceId: a.json.audience_id, member: true });
  assert.equal(b.status, 201);
  const sync = await f.api("POST", "/audience-syncs", {
    audience_id: b.json.audience_id,
    name: "transitive",
    destination_type: "signed_webhook",
    config: { url: f.t.deps.cohortLoopbackOrigin + "/diff" },
    credentials: { secret: f.secret },
  });
  assert.equal(sync.status, 400, sync.text);
  await f.profile("paused@example.test");
  await f.materialize();
  assert.equal((await f.api("DELETE", f.path)).status, 409);
  assert.equal((await f.api("PATCH", f.path, { enabled: false })).status, 200);
  assert.deepEqual((await f.rows()).map((r) => [r.action, r.priority]), [["remove", "urgent"]]);
  await f.run();
  assert.equal((await f.api("DELETE", f.path)).status, 200);
});

it("never queues a pause or removal behind a reviewed edit", async (ctx) => {
  const f = await fixture(ctx);
  const gate = await f.t.pool.connect();
  try {
    await gate.query("BEGIN");
    await gate.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [syncReviewLockKey(f.w.workspaceId)]);
    for (const method of ["PATCH", "DELETE"]) {
      const response = await f.api(method, f.path, method === "PATCH" ? { enabled: false } : undefined);
      assert.equal(response.status, 409, response.text);
      assert.equal(response.json.error, "audiences_busy");
    }
  } finally {
    await gate.query("ROLLBACK");
    gate.release();
  }
  const syncs = await f.api("GET", "/audience-syncs");
  assert.equal(syncs.json.length, 1);
  assert.equal(syncs.json[0].enabled, true);
  assert.equal((await f.api("PATCH", f.path, { enabled: false })).status, 200);
  assert.equal((await f.api("DELETE", f.path)).status, 200);
});

it("allows a pause during unrelated graph planning without a reviewed edit", async (ctx) => {
  const f = await fixture(ctx);
  const gate = await f.t.pool.connect();
  try {
    await gate.query("BEGIN");
    await gate.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [materializerLockKey(f.w.workspaceId)]);
    const paused = await f.api("PATCH", f.path, { enabled: false });
    assert.equal(paused.status, 200, paused.text);
    assert.equal(paused.json.enabled, false);
    const resume = await f.api("PATCH", f.path, { enabled: true });
    assert.equal(resume.status, 409, resume.text);
    assert.equal(resume.json.error, "audiences_busy");
  } finally {
    await gate.query("ROLLBACK");
    gate.release();
  }
  const syncs = await f.api("GET", "/audience-syncs");
  assert.equal(syncs.json[0].enabled, false);
  assert.equal((await f.api("PATCH", f.path, { enabled: true })).status, 200);
});

for (const order of ["save first", "delivery first"]) {
  it("delivers both generations while a reviewed save is in progress: " + order, async (ctx) => {
    const f = await fixture(ctx);
    for (const email of ["first@example.test", "next@example.test"]) {
      await f.profile(email);
      await f.materialize();
    }
    const path = "/audiences/" + f.audience;
    const current = (await f.api("GET", path)).json;
    const proposal = { action: "preview", expected_revision: current.revision, name: "Domestic", ir: current.ir_json };
    const preview = await f.api("PATCH", path, proposal);
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.json.active_syncs, 1);

    // Hold only the final audience UPDATE. The sync runner must remain free to
    // acquire its own locks, even after committing the first delivery batch.
    const gate = await f.t.pool.connect();
    const first = Promise.withResolvers<void>();
    const proceed = Promise.withResolvers<void>();
    f.pause(() => { first.resolve(); return proceed.promise; });
    try {
      await gate.query("BEGIN");
      await gate.query("LOCK TABLE cdp_audiences IN SHARE MODE");
      const running = order === "delivery first" ? f.run() : null;
      if (running) await Promise.race([first.promise, running.then(() => assert.fail("first batch never sent"))]);
      const saving = f.api("PATCH", path, { ...proposal, action: "apply", preview_id: preview.json.preview_id });
      const deadline = Date.now() + 2000;
      for (;;) {
        const waiting = await gate.query(`SELECT 1 FROM pg_locks WHERE relation='cdp_audiences'::regclass
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
          AND mode='RowExclusiveLock' AND NOT granted`);
        if (waiting.rowCount) break;
        assert.ok(Date.now() < deadline, "save did not reach its final update");
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      proceed.resolve();
      const summary = await (running ?? f.run());
      await gate.query("COMMIT");
      const saved = await saving;
      assert.equal(saved.status, 200, saved.text);
      assert.deepEqual(summary, { delivered: 2, pending: 0, dead_letter: 0 });
      assert.equal(f.calls.length, 2);
      assert.equal(new Set(f.calls.map(call => call.key)).size, 2);
      assert.deepEqual((await f.rows()).map(row => row.status), ["delivered", "delivered"]);
    } finally {
      proceed.resolve();
      await gate.query("ROLLBACK");
      gate.release();
    }
  });
}

it("rechecks export permission when resuming a sync after a paused audience edit", async (ctx) => {
  const f = await fixture(ctx);
  const path = "/audiences/" + f.audience;
  const original = (await f.api("GET", path)).json;
  const revise = async (root: unknown) => {
    const current = (await f.api("GET", path)).json;
    const proposal = {
      action: "preview", expected_revision: current.revision, name: current.name,
      ir: { ...current.ir_json, root },
    };
    const preview = await f.api("PATCH", path, proposal);
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.json.active_syncs, 0);
    const applied = await f.api("PATCH", path, { ...proposal, action: "apply", preview_id: preview.json.preview_id });
    assert.equal(applied.status, 200, applied.text);
  };
  const paused = await f.api("PATCH", f.path, { enabled: false });
  assert.equal(paused.status, 200, paused.text);
  // Simulate a legacy writer that does not use the reviewed editor.
  const replaced = await f.api("POST", "/audiences", {
    audience_id: f.audience, name: original.name,
    ir: { ...original.ir_json, root: { kind: "property", property: "first_name", op: "eq", value: "Ada" } },
  });
  assert.equal(replaced.status, 201, replaced.text);
  const refused = await f.api("PATCH", f.path, { enabled: true, name: "Must not change" });
  assert.equal(refused.status, 400, refused.text);
  assert.equal(refused.json.error, "audience_disallowed");
  assert.deepEqual((await f.api("GET", "/audience-syncs")).json, [paused.json]);
  await revise(original.ir_json.root);
  const resumed = await f.api("PATCH", f.path, { enabled: true });
  assert.equal(resumed.status, 200, resumed.text);
  assert.deepEqual(resumed.json, { ...paused.json, enabled: true });
  assert.deepEqual(f.calls, []);
});

it("withdraws cached audience references when a derived trait is deleted and preserves unrelated memberships", async (ctx) => {
  const f = await fixture(ctx);
  const pid = await f.profile("computed@example.test");
  const saved = await f.api("POST", "/traits", {
    key: "purchase_count",
    name: "Purchases",
    source_kind: "events",
    event_name: "purchase",
    aggregation: "count",
    window: "lifetime",
  });
  assert.equal(saved.status, 200, saved.text);
  assert.equal((await f.api("POST", "/traits/compute", {})).status, 200);
  const segment = async (name: string, root: unknown) => {
    const a = await f.api("POST", "/audiences", {
      name,
      ir: { version: "audience-ir/1", parentModel: "customers", workspaceId: f.w.workspaceId, root },
    });
    assert.equal(a.status, 201, a.text);
    return a.json.audience_id as string;
  };
  const direct = await segment("Zero purchases", { kind: "trait", trait: "purchase_count", op: "eq", value: 0 });
  const indirect = await segment("Buyers by reference", { kind: "audience_ref", audienceId: direct, member: true });
  const cache = async () =>
    (await f.pool.query("SELECT audiences_cache FROM cdp_profiles WHERE profile_id=$1 AND workspace_id=$2", [pid, f.w.workspaceId])).rows[0]
      .audiences_cache;
  await f.materialize();
  assert.equal((await cache())[indirect], true);
  assert.equal((await f.api("DELETE", "/traits/purchase_count")).status, 200);
  const after = await cache();
  assert.ok(!after[direct] && !after[indirect]);
  assert.equal(after[f.audience], true);
  await f.materialize();
  assert.ok(!(await cache())[indirect]);
});

it("revokes pending adds from profile upserts and revoked contact endpoints", async (ctx) => {
  const f = await fixture(ctx);
  const a = await f.profile("upsert@example.test");
  const b = await f.profile("revoked@example.test");
  await f.materialize();
  f.tick();
  const upsert = await f.api("POST", "/profiles", { profile_id: a, consent: [{ channel: "email", status: "unsubscribed" }] });
  assert.equal(upsert.status, 201, upsert.text);
  const ep = await f.api("POST", "/profiles/" + b + "/endpoints", {
    channel: "email",
    address_or_token: "revoked@example.test",
    status: "revoked",
  });
  assert.ok(ep.status < 300, ep.text);
  assert.deepEqual((await f.rows()).map((x) => [x.action, x.priority]), [["remove", "urgent"], ["remove", "urgent"]]);
});

it("keeps a scheduled opt-out urgent when materialization runs before cron", async (ctx) => {
  const f = await fixture(ctx);
  const id = await f.profile("beforecron@example.test");
  await f.materialize();
  await f.run();
  const denied = await f.api("POST", "/profiles/" + id + "/consent", {
    channel: "email",
    status: "unsubscribed",
    effective_at: "2026-12-11T19:00:00Z",
  });
  assert.equal(denied.status, 201);
  f.tick();
  await f.materialize();
  const rows = await f.rows();
  assert.equal(rows[1].action, "remove");
  assert.equal(rows[1].priority, "urgent");
});

it("processes scheduled router withdrawals even on drained syncs", async (ctx) => {
  const f = await fixture(ctx);
  const pid = await f.profile("analytics@example.test");
  await f.materialize();
  await f.run();
  const track = await f.t.call("POST", "/v1/track", {
    key: f.w.writeKey,
    body: {
      event_id: "visitor-analytics-scheduled",
      event_name: "page_view",
      occurred_at: "2026-12-11T18:17:00Z",
      identity: { user_id: pid.toUpperCase() },
      consent: { scope: "analytics" },
    },
  });
  assert.ok(track.status < 300, track.text);
  assert.equal((await f.rows()).length, 1);
  f.tick();
  const cron = await f.t.call("POST", "/internal/cron/cohorts", { headers: { authorization: "Bearer " + f.t.deps.cronSecret } });
  assert.equal(cron.status, 200, cron.text);
  assert.deepEqual(f.calls.map((r) => JSON.parse(r.body).action), ["add", "remove"]);
  await f.materialize();
  assert.equal((await f.rows()).length, 2);
});

it("isolates malformed CRM identifiers from valid neighbors in one generation", async (ctx) => {
  const f = await fixture(ctx);
  for (const [i, record] of ["12345", "bad record"].entries()) {
    const id = await f.profile("contact" + i + "@example.test");
    const edit = await f.api("PATCH", "/profiles/" + id, { ops: [{ op: "set", key: "tier", value: record }] });
    assert.equal(edit.status, 200, edit.text);
  }
  const created = await f.api("POST", "/audience-syncs", {
    audience_id: f.audience,
    name: "CRM",
    destination_type: "hubspot_list",
    config: { external_id_field: "tier", list_id: "125" },
    credentials: { token: "fixture-only" },
  });
  assert.equal(created.status, 201, created.text);
  await f.materialize();
  const path = "/audience-syncs/" + created.json.sync_id + "/run";
  const run = await f.api("POST", path, {});
  assert.equal(run.json.delivered, 1, run.text);
  assert.deepEqual(f.calls.map((c) => JSON.parse(c.body)), [["12345"]]);
  assert.equal(run.json.pending, 1);
  for (let i = 1; i < 5; i++) {
    f.tick();
    await f.api("POST", path, {});
  }
  assert.equal(f.calls.length, 1);
  const status = await f.api("GET", "/cohort-outbox");
  assert.equal(status.json.counts.dead_letter, 1);
  assert.ok(!status.text.includes("bad record"));
});

it("keeps healthy syncs and privacy removals running when one credential cannot be opened", async (ctx) => {
  const f = await fixture(ctx);
  const second = await f.api("POST", "/audience-syncs", {
    audience_id: f.audience,
    name: "second",
    destination_type: "signed_webhook",
    config: { url: f.t.deps.cohortLoopbackOrigin + "/other" },
    credentials: { secret: f.secret },
  });
  assert.equal(second.status, 201, second.text);
  const id = second.json.sync_id;
  // The envelope from another sync cannot be opened under this sync's authenticated data.
  await f.pool.query(
    "UPDATE cdp_audience_syncs SET sealed_credentials=(SELECT sealed_credentials FROM cdp_audience_syncs WHERE id=$1) WHERE id=$2",
    [f.sync, id],
  );
  const pid = await f.profile("rotation@example.test");
  await f.materialize();
  const secondRun = await f.api("POST", "/audience-syncs/" + id + "/run", {});
  assert.equal(secondRun.status, 200, secondRun.text);
  assert.deepEqual(secondRun.json, { delivered: 0, pending: 1, dead_letter: 0 });
  assert.equal(f.calls.length, 0);
  assert.equal((await f.run()).delivered, 1);
  f.tick();
  await erasePerson({ ...f.t.deps, cdpEnabled: false }, f.w.workspaceId, { user_id: pid });
  const out = await f.pool.query("SELECT action,priority FROM cdp_cohort_outbox WHERE sync_id=$1", [id]);
  assert.deepEqual(out.rows, [{ action: "remove", priority: "urgent" }]);
  assert.equal((await f.run()).delivered, 1);
  assert.deepEqual(f.calls.map((c) => JSON.parse(c.body).action), ["add", "remove"]);
});

it("reactivates only a newly granted channel after a router withdrawal", async (ctx) => {
  const f = await fixture(ctx);
  const profile = await f.api("POST", "/profiles", {
    attributes: { country: "US" },
    email: "again@example.test",
    phone: "+15551234567",
    consent: [{ channel: "email", status: "subscribed" }, { channel: "sms", status: "subscribed", tcpa_evidence }],
  });
  assert.equal(profile.status, 201, profile.text);
  const id = profile.json.profile_id;
  await f.materialize();
  await f.run();
  assert.match(f.calls[0]!.body, /phone_hash/);
  f.tick();
  const denied = await f.t.call("POST", "/v1/track", {
    key: f.w.writeKey,
    body: {
      event_name: "page_view",
      event_id: "withdraw-all",
      occurred_at: "2026-12-11T19:15:00Z",
      identity: { user_id: id },
      consent: { scope: "analytics" },
    },
  });
  assert.ok(denied.status < 300, denied.text);
  await f.run();
  f.tick();
  const grant = await f.api("POST", "/profiles/" + id + "/consent", { channel: "email", status: "subscribed" });
  assert.equal(grant.status, 201, grant.text);
  await f.materialize();
  await f.run();
  assert.deepEqual(f.calls.map((c) => JSON.parse(c.body).action), ["add", "remove", "add"]);
  assert.match(f.calls[2]!.body, /email_hash/);
  assert.doesNotMatch(f.calls[2]!.body, /phone_hash/);
});

async function editSeparateGroup(ctx: TestContext) {
  const f = await fixture(ctx);
  const field = (name: string, valueType = "string") => ({
    name, valueType, sensitivity: "public", allowed_uses: ["segmentation", "personalization", "external_destination"],
  });
  const configured = await f.api("PUT", "/data-graph", {
    graph: { parentModel: "customers", models: { customers: {
      name: "customers", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
      columns: { profile_id: field("profile_id", "uuid"), country: field("country"), email_hash: field("email_hash"),
        first_name: { ...field("first_name"), allowed_uses: ["segmentation", "personalization"] } },
    } } },
  });
  assert.equal(configured.status, 200, configured.text);
  const keep = await f.profile("keep@example.test");
  const withdraw = await f.profile("withdraw@example.test");
  const suppress = await f.profile("suppress@example.test");
  const rule = (value: string) => ({
    version: "audience-ir/1", workspaceId: f.w.workspaceId, parentModel: "customers",
    root: { kind: "group", op: "and", children: [{ kind: "property", property: "country", op: "eq", value }] },
  });
  const saved = await f.api("POST", "/audiences", { name: "Separate", ir: rule("CA") });
  assert.equal(saved.status, 201, saved.text);
  await f.materialize();
  assert.equal((await f.run()).delivered, 3);
  const pending = await f.profile("pending@example.test");
  await f.materialize();
  const path = "/audiences/" + saved.json.audience_id;
  const current = (await f.api("GET", path)).json;
  const edit = { editor: "single_rule", expected_revision: current.revision, name: current.name, ir: rule("AU") };
  const preview = await f.api("PATCH", path, { ...edit, action: "preview" });
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.json.active_syncs, 0);
  const applied = await f.api("PATCH", path, { ...edit, action: "apply", preview_id: preview.json.preview_id });
  assert.equal(applied.status, 200, applied.text);
  assert.equal(preview.json.rebuild_syncs, 1);
  assert.equal(applied.json.rebuild_syncs, 1);
  return { f, keep, withdraw, suppress, pending };
}

for (const trigger of ["manual", "scheduled"]) {
  it(`rechecks consent and holds new adds during a separate group rebuild (${trigger})`, async (ctx) => {
    const { f, keep, withdraw, suppress, pending } = await editSeparateGroup(ctx);
    const drain = async () => {
      if (trigger === "manual") return f.run();
      const result = await f.t.call("POST", "/internal/cron/cohorts", {
        headers: { authorization: "Bearer " + f.t.deps.cronSecret },
      });
      assert.equal(result.status, 200, result.text);
    };
    const history = async (id: string) => (await f.rows()).filter(r => r.profile_id === id)
      .map(r => [r.action, r.status, r.priority]);
    const added = [["add", "delivered", "normal"]];
    const removed = [...added, ["remove", "delivered", "urgent"]];
    const consent = await f.api("POST", "/profiles/" + withdraw + "/consent", {
      channel: "email", status: "unsubscribed", effective_at: "2026-12-11T19:00:00Z",
    });
    assert.equal(consent.status, 201, consent.text);
    assert.equal((await f.api("PATCH", "/profiles/" + suppress, { suppressed: true })).status, 200);
    f.tick(1440);
    await drain();
    await drain();
    assert.deepEqual(await history(keep), added);
    assert.deepEqual(await history(withdraw), removed);
    assert.deepEqual(await history(suppress), removed);
    assert.deepEqual(await history(pending), [["add", "pending", "normal"]]);
    const seen = (name: string) => {
      const hash = createHash("sha256").update(name + "@example.test").digest("hex");
      return f.calls.filter(c => c.body.includes(hash)).map(c => JSON.parse(c.body).action);
    };
    assert.deepEqual(seen("pending"), []);
    assert.deepEqual(seen("keep"), ["add"]);
    await f.materialize();
    await drain();
    await drain();
    assert.deepEqual(await history(pending), added);
    assert.deepEqual(seen("pending"), ["add"]);
    assert.deepEqual(seen("keep"), ["add"]);
    assert.deepEqual(seen("withdraw"), ["add", "remove"]);
    assert.deepEqual(seen("suppress"), ["add", "remove"]);
  });
}

for (const mode of ["default", "newly saved"]) {
  it(`withdraws on the ${mode} graph when a replacement rule prohibits external sync`, async ctx => {
    const f = await fixture(ctx);
    await f.profile("default@example.test");
    const current = (await f.api("GET", "/audiences/" + f.audience)).json;
    const replace = async (root: unknown) => {
      const saved = await f.api("POST", "/audiences", {
        audience_id: f.audience, name: current.name, ir: { ...current.ir_json, root },
      });
      assert.equal(saved.status, 201, saved.text);
    };
    await replace({ kind: "consent", channel: "email", purpose: "marketing", status: "subscribed" });
    await f.materialize();
    assert.equal((await f.run()).delivered, 1);
    assert.equal((await f.pool.query("SELECT 1 FROM cdp_data_graphs WHERE workspace_id=$1", [f.w.workspaceId])).rowCount, 0);
    f.tick();
    const tick = () => runDueCohortSyncs(f.t.deps);
    assert.equal((await tick()).attempted, 0);
    await replace({ kind: "property", property: "first_name", op: "eq", value: "Ada" });
    if (mode === "newly saved") {
      const currentGraph = await f.api("GET", "/data-graph");
      assert.equal(currentGraph.status, 200, currentGraph.text);
      const saved = await f.api("PUT", "/data-graph", { graph: currentGraph.json.graph });
      assert.equal(saved.status, 200, saved.text);
      const row = await f.pool.query("SELECT audiences_ready FROM cdp_data_graphs WHERE workspace_id=$1", [f.w.workspaceId]);
      assert.equal(row.rows[0]?.audiences_ready, true);
    }
    assert.equal((await tick()).attempted, 1);
    assert.equal((await tick()).attempted, 0);
    assert.deepEqual(f.calls.map(c => JSON.parse(c.body).action), ["add", "remove"]);
  });
}

it("wakes an idle sync only when a rule loses export permission during rebuild", async ctx => {
  const { f } = await editSeparateGroup(ctx);
  const cron = async () => {
    const result = await f.t.call("POST", "/internal/cron/cohorts", {
      headers: { authorization: "Bearer " + f.t.deps.cronSecret },
    });
    assert.equal(result.status, 200, result.text);
    assert.equal(result.json.failed, 0);
    return result.json.attempted;
  };
  // A held addition must not take a scheduler slot. No withdrawal or
  // materialization will wake the sync after this legacy definition change.
  f.tick(1440);
  assert.equal(await cron(), 0);
  const current = (await f.api("GET", "/audiences/" + f.audience)).json;
  const saved = await f.api("POST", "/audiences", {
    audience_id: f.audience, name: current.name,
    ir: { ...current.ir_json, root: { kind: "property", property: "first_name", op: "eq", value: "Ada" } },
  });
  assert.equal(saved.status, 201, saved.text);
  assert.equal(await cron(), 1);
  const removed = (await f.rows()).filter(r => r.action === "remove");
  assert.equal(removed.length, 4);
  assert.ok(removed.every(r => r.status === "delivered" && r.priority === "urgent"));
  assert.equal(await cron(), 0);
});

for (const trigger of ["manual", "direct"]) {
  it(`keeps the published consent inputs when a new clause is already satisfied (${trigger})`, async ctx => {
    const f = await fixture(ctx);
    const id = await f.profile("eligible@example.test");
    await f.materialize();
    assert.equal((await f.run()).delivered, 1);
    const current = (await f.api("GET", "/audiences/" + f.audience)).json;
    const saved = await f.api("POST", "/audiences", {
      audience_id: f.audience, name: current.name,
      ir: { ...current.ir_json, root: { kind: "group", op: "and", children: [
        current.ir_json.root, { kind: "consent", channel: "email", purpose: "marketing", status: "subscribed" },
      ] } },
    });
    assert.equal(saved.status, 201, saved.text);
    f.tick();
    if (trigger === "direct") {
      await f.pool.query("SELECT cdp_recheck_member($1,$2,$3)", [f.w.workspaceId, id, "2026-12-11T19:15:00Z"]);
    } else {
      await f.run();
    }
    assert.deepEqual((await f.rows()).map(r => [r.action, r.status]), [["add", "delivered"]]);
  });
}

it("honors withdrawn consent inputs from a reference until its replacement publishes", async ctx => {
  const f = await fixture(ctx);
  const id = await f.profile("referenced@example.test");
  const consent = async (status: string) => {
    const result = await f.api("POST", "/profiles/" + id + "/consent", { channel: "in_app", purpose: "marketing", status });
    assert.equal(result.status, 201, result.text);
  };
  await consent("subscribed");
  const current = (await f.api("GET", "/audiences/" + f.audience)).json;
  const save = async (audience_id: string | undefined, name: string, root: unknown) => {
    const result = await f.api("POST", "/audiences", { audience_id, name, ir: { ...current.ir_json, root } });
    assert.equal(result.status, 201, result.text);
    return result.json.audience_id;
  };
  const source = await save(undefined, "Subscribers", {
    kind: "consent", channel: "in_app", purpose: "marketing", status: "subscribed",
  });
  await save(f.audience, current.name, { kind: "audience_ref", audienceId: source, member: true });
  await f.materialize();
  assert.equal((await f.run()).delivered, 1);
  await save(source, "Subscribers", current.ir_json.root);
  f.tick();
  const actions = () => f.calls.map(c => JSON.parse(c.body).action);
  await f.run();
  assert.deepEqual(actions(), ["add"]);
  // The email address and its grant are unchanged. Only the prior rule required in-app consent.
  await consent("unsubscribed");
  await f.run();
  assert.deepEqual(actions(), ["add", "remove"]);
  await f.materialize();
  await f.run();
  assert.deepEqual(actions(), ["add", "remove", "add"]);
});

it("retains valid members on a consent recheck without publishing stale candidates", async (ctx) => {
  const { f, keep } = await editSeparateGroup(ctx);
  const args = [f.w.workspaceId, f.audience, "2026-12-11T19:15:00Z", f.sync];
  const published = await f.pool.query("SELECT * FROM cdp_sync_candidates($1,$2,$3,true,false,NULL,$4)", args);
  assert.equal(published.rowCount, 0);
  await f.pool.query("SELECT cdp_recheck_member($1,$2,$3)", [f.w.workspaceId, keep, args[2]]);
  assert.deepEqual((await f.rows()).filter(r => r.profile_id === keep).map(r => r.action), ["add"]);
});

it("never sends a held add for someone who leaves during a rebuild", async (ctx) => {
  const { f, keep, pending } = await editSeparateGroup(ctx);
  for (const id of [keep, pending]) {
    const changed = await f.api("PATCH", "/profiles/" + id, { ops: [{ op: "set", key: "country", value: "CA" }] });
    assert.equal(changed.status, 200, changed.text);
  }
  await f.run();
  assert.equal(f.calls.length, 1);
  await f.materialize();
  await f.run();
  await f.materialize();
  await f.run();
  const sent = (email: string) => f.calls.filter(c =>
    c.body.includes(createHash("sha256").update(email).digest("hex"))).map(c => JSON.parse(c.body).action);
  assert.deepEqual(sent("keep@example.test"), ["add", "remove"]);
  assert.ok(!sent("pending@example.test").includes("add"));
});

it("holds failed adds through a legacy edit and retries the same delivery once after rebuild", async (ctx) => {
  const { f, pending } = await editSeparateGroup(ctx);
  await f.materialize();
  f.fail(true);
  assert.equal((await f.run()).pending, 1);
  const failed = f.calls.at(-1)!;
  const current = (await f.api("GET", "/audiences/" + f.audience)).json;
  const saved = await f.api("POST", "/audiences", {
    audience_id: f.audience, name: current.name, ir: current.ir_json,
  });
  assert.equal(saved.status, 201, saved.text);
  f.fail(false);
  f.tick(1440);
  await f.run();
  const retry = (await f.rows()).find(r => r.profile_id === pending);
  assert.equal(retry.attempts, 1);
  assert.equal(f.calls.length, 2);
  await f.materialize();
  await f.run();
  await f.run();
  assert.equal(f.calls.length, 3);
  assert.equal(f.calls.at(-1)!.key, failed.key);
});

it("runs only pause removals during a rebuild and resumes from verified membership", async (ctx) => {
  const { f } = await editSeparateGroup(ctx);
  const paused = await f.api("PATCH", f.path, { enabled: false });
  assert.equal(paused.status, 200, paused.text);
  f.tick();
  const receipt = await f.api("POST", f.path + "/run-removals", {});
  assert.equal(receipt.status, 200, receipt.text);
  assert.deepEqual(receipt.json, { delivered: 4, pending: 0, dead_letter: 0 });
  assert.equal((await f.api("GET", "/audience-syncs")).json[0].last_synced_at, paused.json.last_synced_at);
  const removed = (await f.rows()).filter(r => r.action === "remove");
  assert.equal(removed.length, 4);
  assert.ok(removed.every(r => r.status === "delivered" && r.priority === "urgent"));
  assert.equal((await f.api("PATCH", f.path, { enabled: true })).status, 200);
  await f.run();
  assert.equal(f.calls.filter(c => JSON.parse(c.body).action === "add").length, 1);
  await f.materialize();
  assert.equal((await f.run()).delivered, 4);
  assert.equal((await f.run()).delivered, 0);
});

it("keeps the first removal receipt when a resume queues behind delivery", async (ctx) => {
  const f = await fixture(ctx);
  await f.profile("concurrent@example.test");
  await f.materialize();
  assert.equal((await f.run()).delivered, 1);
  assert.equal((await f.api("PATCH", f.path, { enabled: false })).status, 200);
  const sending = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  f.pause(() => { sending.resolve(); return release.promise; });
  const running = f.api("POST", f.path + "/run-removals", {});
  await Promise.race([sending.promise, running.then(() => assert.fail("withdrawal never sent"))]);
  const resume = f.api("PATCH", f.path, { enabled: true });
  try {
    const deadline = Date.now() + 2000;
    while (!(await f.t.pool.query(`SELECT 1 FROM pg_locks l JOIN pg_stat_activity a USING(pid)
      WHERE a.datname=current_database() AND l.locktype='transactionid' AND NOT l.granted`)).rowCount) {
      assert.ok(Date.now() < deadline, "resume did not reach the locked sync");
      await new Promise(resolve => setTimeout(resolve, 10));
    }
  } finally {
    release.resolve();
  }
  const receipt = await running;
  assert.equal(receipt.status, 200, receipt.text);
  assert.deepEqual(receipt.json, { delivered: 1, pending: 0, dead_letter: 0 });
  assert.equal((await resume).status, 200);
  assert.deepEqual(f.calls.map(call => JSON.parse(call.body).action), ["add", "remove"]);
});

it("reports a busy paused sync when run-removals cannot lock its first batch", async (ctx) => {
  const f = await fixture(ctx);
  assert.equal((await f.api("PATCH", f.path, { enabled: false })).status, 200);
  const gate = await f.t.pool.connect();
  try {
    await gate.query("BEGIN");
    const locked = await gate.query("SELECT 1 FROM cdp_audience_syncs WHERE id=$1 FOR UPDATE", [f.sync]);
    assert.equal(locked.rowCount, 1);
    const busy = await f.api("POST", f.path + "/run-removals", {});
    assert.equal(busy.status, 409, busy.text);
    assert.deepEqual(busy.json, { error: "sync_busy" });
  } finally {
    await gate.query("ROLLBACK");
    gate.release();
  }
});

it("refuses a stale run-removals request after resume with additions waiting", async (ctx) => {
  const f = await fixture(ctx);
  await f.profile("resumed@example.test");
  assert.equal((await f.api("PATCH", f.path, { enabled: false })).status, 200);
  assert.equal((await f.api("PATCH", f.path, { enabled: true })).status, 200);
  await f.materialize();
  const refused = await f.api("POST", f.path + "/run-removals", {});
  assert.equal(refused.status, 409, refused.text);
  assert.deepEqual(refused.json, { error: "sync_not_paused" });
  assert.equal(f.calls.length, 0);
  assert.equal((await f.run()).delivered, 1);
  assert.equal(JSON.parse(f.calls[0]!.body).action, "add");
});

it("reconciles a changed destination rule once after overlapping drains", async (ctx) => {
  const { f, pending } = await editSeparateGroup(ctx);
  const path = "/audiences/" + f.audience;
  const current = (await f.api("GET", path)).json;
  const proposal = {
    expected_revision: current.revision, name: current.name,
    ir: { ...current.ir_json, root: { ...current.ir_json.root, value: "CA" } },
  };
  const preview = await f.api("PATCH", path, { ...proposal, action: "preview" });
  assert.equal(preview.status, 200, preview.text);
  assert.equal(preview.json.active_syncs, 1);
  const changed = await f.api("PATCH", path, { ...proposal, action: "apply", preview_id: preview.json.preview_id });
  assert.equal(changed.status, 200, changed.text);
  await Promise.all([f.run(), f.run()]);
  assert.equal(f.calls.length, 1);
  await f.materialize();
  await Promise.all([f.run(), f.run()]);
  await f.materialize();
  await f.run();
  const rows = await f.rows();
  assert.ok(!rows.some(r => r.profile_id === pending && r.action === "add"));
  assert.equal(rows.filter(r => r.action === "remove" && r.status === "delivered").length, 4);
  assert.equal(f.calls.filter(c => JSON.parse(c.body).action === "add").length, 1);
});

it("honors the schedule after the Data Graph narrows sync identifiers", async (ctx) => {
  const f = await fixture(ctx);
  const profile = await f.api("POST", "/profiles", {
    attributes: { country: "US" },
    email: "narrow@example.test",
    phone: "+15551234567",
    consent: [{ channel: "email", status: "subscribed" }, { channel: "sms", status: "subscribed", tcpa_evidence }],
  });
  assert.equal(profile.status, 201, profile.text);
  await f.materialize();
  await f.run();
  assert.match(f.calls[0]!.body, /phone_hash/);
  const field = (name: string, valueType = "string") => ({
    name,
    valueType,
    sensitivity: "public",
    allowed_uses: ["segmentation", "personalization", "external_destination"],
  });
  const changed = await f.api("PUT", "/data-graph", {
    graph: {
      parentModel: "customers",
      models: {
        customers: {
          name: "customers",
          kind: "parent",
          tableName: "cdp_profiles",
          primaryKey: "profile_id",
          columns: { profile_id: field("profile_id", "uuid"), country: field("country"), email_hash: field("email_hash") },
        },
      },
    },
  });
  assert.equal(changed.status, 200, changed.text);
  await f.materialize();
  await f.run();
  assert.equal(f.calls.length, 3);
  assert.match(f.calls[2]!.body, /email_hash/);
  assert.doesNotMatch(f.calls[2]!.body, /phone_hash/);
  const cron = await f.t.call("POST", "/internal/cron/cohorts", { headers: { authorization: "Bearer " + f.t.deps.cronSecret } });
  assert.equal(cron.status, 200, cron.text);
  assert.equal(cron.json.attempted, 0);
});

it("drains urgent withdrawals without advancing normal additions before their scheduled run", async (ctx) => {
  const f = await fixture(ctx);
  const initial = await f.profile("initial@example.test");
  await f.materialize();
  await f.run();
  await f.profile("later@example.test");
  await f.materialize();
  const withdrawal = await f.api("POST", "/profiles/" + initial + "/consent", { channel: "email", status: "unsubscribed" });
  assert.equal(withdrawal.status, 201, withdrawal.text);
  const cron = () => f.t.call("POST", "/internal/cron/cohorts", { headers: { authorization: "Bearer " + f.t.deps.cronSecret } });
  await cron();
  assert.deepEqual(f.calls.map((r) => JSON.parse(r.body).action), ["add", "remove"]);
  f.tick();
  await cron();
  assert.deepEqual(f.calls.map((r) => JSON.parse(r.body).action), ["add", "remove", "add"]);
});

it("keeps email-only membership after an SMS unsubscribe and never re-exports the denied phone", async (ctx) => {
  const f = await fixture(ctx);
  const profile = await f.api("POST", "/profiles", {
    email: "allowed@example.test",
    phone: "+15551234567",
    attributes: { country: "US" },
    consent: [{ channel: "email", status: "subscribed" }, { channel: "sms", status: "subscribed", tcpa_evidence }],
  });
  assert.equal(profile.status, 201, profile.text);
  const path = "/profiles/" + profile.json.profile_id + "/consent";
  await f.materialize();
  await f.run();
  assert.match(f.calls[0]!.body, /phone_hash/);
  f.tick();
  const sms = await f.api("POST", path, { channel: "sms", status: "unsubscribed" });
  assert.equal(sms.status, 201, sms.text);
  assert.equal((await f.rows())[1].priority, "urgent");
  await f.materialize();
  await f.run();
  assert.deepEqual(f.calls.map((call) => JSON.parse(call.body).action), ["add", "remove", "add"]);
  const emailOnly = JSON.parse(f.calls[2]!.body).members[0];
  assert.equal(emailOnly.email_hash, createHash("sha256").update("allowed@example.test").digest("hex"));
  assert.equal(emailOnly.phone_hash, undefined);
  f.tick();
  assert.equal((await f.api("POST", path, { channel: "sms", status: "unsubscribed" })).status, 201);
  assert.equal((await f.rows()).length, 3);
  await f.materialize();
  assert.equal((await f.run()).delivered, 0);
});

it("keeps an unchanged add when a different endpoint or channel opts out", async (ctx) => {
  const f = await fixture(ctx);
  const pid = await f.profile("former@example.test");
  const previous = await f.pool.query("SELECT endpoint_id FROM cdp_channel_endpoints WHERE profile_id=$1", [pid]);
  f.tick();
  const current = await f.api("POST", "/profiles/" + pid + "/endpoints", {
    channel: "email", address_or_token: "current@example.test",
  });
  assert.equal(current.status, 201, current.text);
  await f.materialize();
  const initial = (await f.rows())[0].id;
  f.tick();
  const denied = await f.api("POST", "/profiles/" + pid + "/consent", {
    channel: "email", endpoint_id: previous.rows[0].endpoint_id, status: "unsubscribed",
  });
  assert.equal(denied.status, 201, denied.text);
  const upsert = await f.api("POST", "/profiles", { profile_id: pid, consent: [{ channel: "sms", status: "unsubscribed" }] });
  assert.equal(upsert.status, 201, upsert.text);
  assert.deepEqual((await f.rows()).map((row) => row.id), [initial]);
  await f.materialize();
  await f.run();
  assert.equal(JSON.parse(f.calls[0]!.body).members[0].email_hash, createHash("sha256").update("current@example.test").digest("hex"));
  const revoked = await f.api("POST", "/profiles/" + pid + "/consent", {
    channel: "email", endpoint_id: current.json.endpoint_id, status: "unsubscribed",
  });
  assert.equal(revoked.status, 201, revoked.text);
  assert.equal((await f.rows())[1].priority, "urgent");
  await f.materialize();
  await f.run();
  assert.deepEqual(f.calls.map((c) => JSON.parse(c.body).action), ["add", "remove"]);
});

it("keeps effective tracking withdrawals separate from scheduled withdrawals in either arrival order", async (ctx) => {
  const f = await fixture(ctx);
  const ids = [await f.profile("first@example.test"), await f.profile("second@example.test")];
  await f.materialize();
  await f.run();
  f.tick();
  for (const [i, pid] of ids.entries()) {
    for (const minute of i === 0 ? ["14", "17"] : ["17", "14"]) {
      const track = await f.t.call("POST", "/v1/track", {
        key: f.w.writeKey,
        body: {
          event_id: "overlap-" + i + "-" + minute,
          event_name: "page_view",
          occurred_at: "2026-12-11T19:" + minute + ":00Z",
          identity: { user_id: pid },
          consent: { scope: "analytics" },
        },
      });
      assert.ok(track.status < 300, track.text);
    }
  }
  await f.run();
  assert.equal((await f.rows()).filter((row) => row.action === "remove" && row.status === "delivered").length, 2);
  // Withdrawal evidence must survive raw event retention.
  await f.pool.query("DELETE FROM events WHERE workspace_id=$1 AND event_id LIKE 'overlap-%'", [f.w.workspaceId]);
  await f.materialize();
  assert.deepEqual((await f.rows()).filter((row) => row.status === "pending").map((row) => row.action), []);
  assert.equal((await f.run()).delivered, 0);
  const regrant = await f.api("POST", "/profiles/" + ids[0] + "/consent", { channel: "email", status: "subscribed" });
  assert.equal(regrant.status, 201, regrant.text);
  await f.materialize();
  assert.equal((await f.run()).delivered, 1);
  f.tick();
  assert.equal((await f.run()).delivered, 1);
  assert.equal(JSON.parse(f.calls.at(-1)!.body).action, "remove");
});

it("retries missing HubSpot adds with ciphertext intact and accepts already absent removals", async (ctx) => {
  const f = await fixture(ctx);
  const pid = await f.profile("crm@example.test");
  const edit = await f.api("PATCH", "/profiles/" + pid, { ops: [{ op: "set", key: "tier", value: "12345" }] });
  assert.equal(edit.status, 200, edit.text);
  const created = await f.api("POST", "/audience-syncs", {
    audience_id: f.audience,
    name: "CRM",
    destination_type: "hubspot_list",
    config: { external_id_field: "tier", list_id: "125" },
    credentials: { token: "fixture-only" },
  });
  assert.equal(created.status, 201, created.text);
  const sync = created.json.sync_id;
  const run = () => f.api("POST", "/audience-syncs/" + sync + "/run", {});
  const latest = async () => (await f.pool.query(
    "SELECT * FROM cdp_cohort_outbox WHERE sync_id=$1 ORDER BY generation DESC LIMIT 1", [sync],
  )).rows[0];
  await f.materialize();
  const original = await latest();
  assert.ok(original.sealed_payload);
  f.missingContacts();
  for (let attempts = 1; attempts <= 5; attempts++) {
    const response = await run();
    assert.equal(response.status, 200, response.text);
    assert.equal(response.json.delivered, 0);
    const row = await latest();
    assert.equal(row.attempts, attempts);
    assert.equal(row.status, attempts === 5 ? "dead_letter" : "pending");
    assert.equal(row.sealed_payload, original.sealed_payload);
    assert.equal(row.last_error, "delivery_failed");
    assert.equal(row.delivered_at, null);
    f.tick();
  }
  assert.equal(new Set(f.calls.map((c) => c.key)).size, 1);
  const denied = await f.api("POST", "/profiles/" + pid + "/consent", { channel: "email", status: "unsubscribed" });
  assert.equal(denied.status, 201, denied.text);
  assert.equal((await run()).json.delivered, 1);
  const removed = await latest();
  assert.equal(removed.action, "remove");
  assert.equal(removed.status, "delivered");
  assert.equal(removed.sealed_payload, null);
});

it("applies the first of two scheduled downgrades to audiences and recipients even after raw retention", async (ctx) => {
  const f = await fixture(ctx);
  const pid = await f.profile("twice@example.test");
  assert.equal((await f.api("POST", "/profiles/" + pid + "/consent", { channel: "in_app", status: "subscribed" })).status, 201);
  const recipientConsent = async (channel: string) => {
    const recipient = await f.api("GET", "/profiles/" + pid + "/recipient?purpose=marketing&channel=" + channel);
    assert.equal(recipient.status, 200, recipient.text);
    return recipient.json.has_marketing_consent;
  };
  // [email audience, email recipient, in_app recipient, email trait]. An explicit email opt-in stands through a cookie
  // downgrade in the audience, the recipient lookup and traits_cache alike; only the cookie-governed in_app channel ends.
  const state = async () => {
    await f.materialize();
    const audience = await f.api("POST", "/audiences/resolve", {
      ir: {
        version: "audience-ir/1", workspaceId: f.w.workspaceId, parentModel: "customers",
        root: { kind: "consent", channel: "email", purpose: "marketing", status: "subscribed" },
      },
    });
    assert.equal(audience.status, 200, audience.text);
    const profile = await f.pool.query("SELECT traits_cache FROM cdp_profiles WHERE profile_id=$1", [pid]);
    return [audience.json.profile_ids.includes(pid), await recipientConsent("email"), await recipientConsent("in_app"),
      profile.rows[0].traits_cache.email_subscribed];
  };
  for (const minute of ["19", "17"]) {
    const track = await f.t.call("POST", "/v1/track", {
      key: f.w.writeKey,
      body: {
        event_id: "twice-" + minute, event_name: "page_view", occurred_at: "2026-12-11T18:" + minute + ":00Z",
        identity: { user_id: pid }, consent: { scope: "analytics" },
      },
    });
    assert.ok(track.status < 300, track.text);
  }
  await f.pool.query("DELETE FROM events WHERE workspace_id=$1 AND event_id LIKE 'twice-%'", [f.w.workspaceId]);
  assert.deepEqual(await state(), [true, true, true, true]);
  f.tick(2);
  assert.deepEqual(await state(), [true, true, false, true]);
  f.tick(1);
  assert.equal((await f.api("POST", "/profiles/" + pid + "/consent", { channel: "email", status: "subscribed" })).status, 201);
  assert.deepEqual(await state(), [true, true, false, true]);
  f.tick(1);
  assert.deepEqual(await state(), [true, true, false, true]);
});

it("rechecks a CRM audience's email requirement even when the contact ID and SMS grant are unchanged", async (ctx) => {
  const f = await fixture(ctx);
  const profile = await f.api("POST", "/profiles", {
    email: "crm-consent@example.test", phone: "+15551234567", attributes: { country: "US", tier: "12345" },
    consent: [{ channel: "email", status: "subscribed" }, { channel: "sms", status: "subscribed", tcpa_evidence }],
  });
  assert.equal(profile.status, 201, profile.text);
  const audience = await f.api("POST", "/audiences", {
    name: "Email subscribers",
    ir: {
      version: "audience-ir/1", workspaceId: f.w.workspaceId, parentModel: "customers",
      root: { kind: "consent", channel: "email", purpose: "marketing", status: "subscribed" },
    },
  });
  assert.equal(audience.status, 201, audience.text);
  const create = async (audience_id: string, name: string) => {
    const created = await f.api("POST", "/audience-syncs", {
      audience_id, name, destination_type: "hubspot_list",
      config: { external_id_field: "tier", list_id: "125" }, credentials: { token: "fixture-only" },
    });
    assert.equal(created.status, 201, created.text);
    return created.json.sync_id;
  };
  const restricted = await create(audience.json.audience_id, "Email only");
  const general = await create(f.audience, "Country only");
  const actions = async (id: string) => (await f.pool.query(
    "SELECT action,priority FROM cdp_cohort_outbox WHERE sync_id=$1 AND status='pending' ORDER BY generation", [id],
  )).rows;
  await f.materialize();
  assert.deepEqual(await actions(restricted), [{ action: "add", priority: "normal" }]);
  f.tick();
  const consent = async (status: string, effective_at?: string) => {
    const result = await f.api("POST", "/profiles/" + profile.json.profile_id + "/consent", { channel: "email", status, effective_at });
    assert.equal(result.status, 201, result.text);
  };
  await consent("unsubscribed");
  assert.deepEqual(await actions(restricted), [{ action: "remove", priority: "urgent" }]);
  assert.deepEqual(await actions(general), [{ action: "add", priority: "normal" }]);
  const run = () => f.api("POST", "/audience-syncs/" + restricted + "/run", {});
  assert.equal((await run()).json.delivered, 1);
  f.tick();
  await consent("subscribed");
  await f.materialize();
  assert.equal((await run()).json.delivered, 1);
  await consent("unsubscribed", "2026-12-11T20:17:00Z");
  assert.equal((await run()).json.delivered, 0);
  f.tick(2);
  assert.equal((await run()).json.delivered, 1);
  const latest = await f.pool.query("SELECT action,status FROM cdp_cohort_outbox WHERE sync_id=$1 ORDER BY generation DESC LIMIT 1", [restricted]);
  assert.deepEqual(latest.rows, [{ action: "remove", status: "delivered" }]);

  // Both decisions become effective before the next worker run. The
  // analytics-only cookie scope does not end the explicit email opt-in,
  // so the run recheck keeps the contact in the email audience.
  f.tick(1);
  await consent("subscribed");
  await f.materialize();
  assert.deepEqual(await actions(restricted), [{ action: "add", priority: "normal" }]);
  const tracked = await f.t.call("POST", "/v1/track", {
    key: f.w.writeKey,
    body: {
      event_id: "crm-scheduled", event_name: "page_view", occurred_at: "2026-12-11T20:19:00Z",
      identity: { user_id: profile.json.profile_id }, consent: { scope: "analytics" },
    },
  });
  assert.ok(tracked.status < 300, tracked.text);
  const sms = await f.api("POST", "/profiles/" + profile.json.profile_id + "/consent", {
    channel: "sms", status: "subscribed", effective_at: "2026-12-11T20:20:00Z", tcpa_evidence,
  });
  assert.equal(sms.status, 201, sms.text);
  f.tick(3);
  assert.equal((await run()).json.delivered, 1);
  const afterWithdrawal = await f.pool.query("SELECT action,status FROM cdp_cohort_outbox WHERE sync_id=$1 ORDER BY generation DESC LIMIT 1", [restricted]);
  assert.deepEqual(afterWithdrawal.rows, [{ action: "add", status: "delivered" }]);
});

it("preserves actual analytics scopes across scheduled decisions in either arrival order", async (ctx) => {
  const f = await fixture(ctx);
  const ids: string[] = [];
  for (const [index, order] of [["17", "19"], ["19", "17"]].entries()) {
    const instance_id = "decisions_" + index;
    const profile = await f.api("POST", "/profiles", {
      instance_id, email: "order" + index + "@example.test",
      consent: [{ channel: "analytics", purpose: "analytics", status: "subscribed", effective_at: "2026-12-11T18:14:00Z" }],
    });
    assert.equal(profile.status, 201, profile.text);
    ids.push(profile.json.profile_id);
    for (const minute of ["13", ...order]) {
      const track = await f.t.call("POST", "/v1/track", {
        key: f.w.writeKey,
        body: {
          event_id: "mixed-" + index + "-" + minute, event_name: "page_view", occurred_at: "2026-12-11T18:" + minute + ":00Z",
          identity: { instance_id }, consent: { scope: minute === "13" ? "denied" : "analytics" },
        },
      });
      assert.ok(track.status < 300, track.text);
    }
  }
  const permitted = async () => {
    const result = await f.api("POST", "/audiences/resolve", {
      ir: {
        version: "audience-ir/1", workspaceId: f.w.workspaceId, parentModel: "customers",
        root: { kind: "consent", channel: "analytics", purpose: "analytics", status: "subscribed" },
      },
    });
    assert.equal(result.status, 200, result.text);
    return result.json.profile_ids.sort();
  };
  assert.deepEqual(await permitted(), ids.sort());
  f.tick(3);
  assert.deepEqual(await permitted(), ids);
  f.tick(2);
  assert.deepEqual(await permitted(), ids);
});
