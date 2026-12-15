import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { CDP_OPTIONAL_SQL } from "@archwayai/connections-cdp";
import { createServer } from "node:http";
import { it } from "node:test";
import type { TestContext } from "node:test";
import { runCdpMigrations } from "../src/db/client.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";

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
  await pool.query(readFileSync(new URL("../migrations/" + migration, import.meta.url), "utf8"));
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
  let pause: (() => Promise<void>) | undefined;
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const part of req) body += part;
    calls.push({ body, key: String(req.headers["idempotency-key"]) });
    await pause?.();
    res.writeHead(fails ? 503 : 200).end(fails ? "private@example.test provider diagnostic" : "{}");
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
  const profile = async (email: string) => {
    const r = await api("POST", "/profiles", {
      email,
      attributes: { country: "US" },
      consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }],
    });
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
    fail: (state: boolean) => {
      fails = state;
    },
    tick: () => {
      clock = new Date(clock.getTime() + 3600_000);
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
    consent: [{ channel: "email", status: "subscribed" }, { channel: "sms", status: "subscribed" }],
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

it("honors the schedule after the Data Graph narrows sync identifiers", async (ctx) => {
  const f = await fixture(ctx);
  const profile = await f.api("POST", "/profiles", {
    attributes: { country: "US" },
    email: "narrow@example.test",
    phone: "+15551234567",
    consent: [{ channel: "email", status: "subscribed" }, { channel: "sms", status: "subscribed" }],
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
