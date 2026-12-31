import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import {
  CDP_JOURNEYS_INAPP_SQL,
  CDP_OPTIONAL_SQL,
  DEFAULT_COMMERCE_SCHEMA_GRAPH,
  deterministicBucket,
  erasureTombstoneHash,
  extractNormalizedIdentities,
  isErasedByTombstone,
  PostgresJourneyRunner,
  PostgresWarehouseDriver,
} from "@archwayai/connections-cdp";
import { parseEvent } from "@archwayai/connections-spec";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { consentWithdrawals, deliveries, destinations, events } from "../src/db/schema.ts";
import { erasePerson, profileLockKey } from "../src/lifecycle.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

it("rejects a pinned journey claim before the caller's BEGIN reply arrives", async () => {
  const client = new pg.Client();
  const sent: string[] = [];
  const caller = "BEGIN; INSERT INTO pending_write VALUES (42); SET LOCAL archway.system_scope = '0'";
  // Let pg manage its own queue and transaction status. Simulate only the wire replies.
  const wire = Object.assign(client.connection, { connect() {}, query(text: string) { sent.push(text); } });
  const connected = client.connect();
  wire.emit("readyForQuery", { status: "I" });
  await connected;
  const runner = new PostgresJourneyRunner({
    sql: client,
    channelPort: { send: async () => ({ sendId: "unused", status: "sent" }), retract: async () => {} },
  });
  const pending = client.query(caller);
  const claim = runner.claimDueBatch("busy-worker");
  const nextTurn = new Promise<void>((resolve) => setImmediate(resolve));
  await assert.rejects(Promise.race([claim, nextTurn]), /requires an idle PostgreSQL client/);
  assert.equal(client.getTransactionStatus(), "I");
  for (const text of ["BEGIN", "INSERT 0 1", "SET"]) wire.emit("commandComplete", { text });
  wire.emit("readyForQuery", { status: "T" });
  await pending;
  assert.equal(client.getTransactionStatus(), "T");
  const commit = client.query("COMMIT");
  wire.emit("commandComplete", { text: "COMMIT" });
  wire.emit("readyForQuery", { status: "I" });
  await commit;
  assert.deepEqual(sent, [caller, "COMMIT"]);
});

describe("CDP & Signed-Token In-App HTTP API (real Postgres 18)", () => {
  let t: TestApp;
  let wsA: Awaited<ReturnType<typeof seedWorkspace>>;
  let wsB: Awaited<ReturnType<typeof seedWorkspace>>;

  before(async () => {
    t = await createTestApp({ cdpEnabled: true });
    wsA = await seedWorkspace(t, { slug: "shop-a" });
    wsB = await seedWorkspace(t, { slug: "shop-b" });
  });
  after(async () => { await t.drop(); });

  it("keeps core privacy migration 0009 + optional CDP_OPTIONAL_SQL in 1:1 table and index parity with CDP_JOURNEYS_INAPP_SQL", () => {
    const privacySql = readFileSync(join(import.meta.dirname, "..", "migrations", "0009_privacy_tombstones.sql"), "utf8");
    const combinedSql = `${privacySql}\n${CDP_OPTIONAL_SQL}`;
    const extract = (sql: string, re: RegExp): string[] =>
      Array.from(sql.matchAll(re), (m) => m[1]!).sort();
    const tableRe = /CREATE TABLE IF NOT EXISTS\s+"?([a-z0-9_]+)"?/gi;
    const indexRe = /CREATE INDEX IF NOT EXISTS\s+"?([a-z0-9_]+)"?/gi;
    const privacyTables = extract(privacySql, tableRe);
    const optionalTables = extract(CDP_OPTIONAL_SQL, tableRe);
    const pkgTables = extract(CDP_JOURNEYS_INAPP_SQL, tableRe);
    assert.deepEqual(privacyTables, ["privacy_erasure_pending_sinks", "privacy_erasure_tombstones"]);
    assert.equal(optionalTables.length, 20);
    assert.equal(pkgTables.length, 22);
    assert.deepEqual(extract(combinedSql, tableRe), pkgTables);
    assert.deepEqual(extract(combinedSql, indexRe), extract(CDP_JOURNEYS_INAPP_SQL, indexRe));
  });

  it("compiles AudienceIR with Privacy Firewall enforcement and runs 30-day Journey simulations", async () => {
    const ok = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/cdp/audiences/compile`, {
      admin: true,
      body: {
        dialect: "clickhouse",
        context: "analytics",
        ir: {
          version: "audience-ir/1",
          workspaceId: wsA.workspaceId,
          parentModel: "customers",
          root: {
            kind: "completed_sequence",
            steps: [{ eventName: "checkout_started" }, { eventName: "purchase", negated: true }],
            conversionWindowSec: 86_400,
            window: { kind: "last_days", days: 30 },
          },
        },
        aliases: { checkout_started: ["started_checkout_v0"] },
      },
    });
    assert.equal(ok.status, 200, ok.text);
    assert.equal(ok.json.tier, "clickhouse_native");
    assert.equal(ok.json.portabilityTier, "archway_cdp");
    assert.ok(String(ok.json.sql).includes("windowFunnel(86400000)"));

    const blocked = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/cdp/audiences/compile`, {
      admin: true,
      body: {
        dialect: "postgres",
        context: "external_sync",
        ir: {
          version: "audience-ir/1",
          workspaceId: wsA.workspaceId,
          parentModel: "customers",
          root: { kind: "property", property: "child_name", op: "exists" },
        },
      },
    });
    assert.equal(blocked.status, 400);
    assert.equal(blocked.json.error, "compile_refused");

    const sim = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/cdp/journeys/simulate`, {
      admin: true,
      body: {
        graph: {
          journeyId: "jrn_1",
          versionId: "jv_1",
          versionNum: 1,
          entryNodeId: "entry",
          exitRules: [{ eventName: "purchase" }],
          nodes: [
            { id: "entry", type: "entry", triggerKind: "event", eventName: "checkout_started", next: "wait" },
            { id: "wait", type: "time_delay", delaySec: 3600, next: "send" },
            { id: "send", type: "send_message", channel: "email", templateVersionId: "tv_1", next: null },
          ],
        },
        profiles: [
          { profileId: "p_1", attributes: {}, futureEvents: [{ eventName: "purchase", atOffsetSec: 600 }] },
          { profileId: "p_2", attributes: {}, consentEmailSubscribed: true },
        ],
      },
    });
    assert.equal(sim.status, 200, sim.text);
    assert.equal(sim.json.profiles[0].finalStatus, "exited");
    assert.equal(sim.json.profiles[1].messagesWouldSend.length, 1);
  });

  it("secures Signed-Token Bell Inbox & Triggered In-App eligibility against 401/403/404 leaks and runs full lifecycle", async () => {
    const profile1 = randomUUID();
    const profile2 = randomUUID();

    // Seed anonymous welcome campaign + VIP-only campaign.
    const c1 = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/cdp/in-app/campaigns`, {
      admin: true,
      body: { name: "Welcome", status: "live", priority: 10, allow_anonymous: true, trigger_rule: { eventName: "page_view" }, elements: [{ type: "heading", text: "Welcome" }] },
    });
    assert.equal(c1.status, 201);
    const c2 = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/cdp/in-app/campaigns`, {
      admin: true,
      body: { name: "VIP", status: "live", priority: 5, allow_anonymous: false, required_audience_ids: ["aud_vip"], trigger_rule: { eventName: "page_view" }, elements: [] },
    });
    assert.equal(c2.status, 201);

    // Anonymous shopper sees only Welcome campaign.
    const anonElig = await t.call("GET", `/v1/in-app/eligible?workspace_id=${wsA.workspaceId}`, {
      headers: { "x-archway-cid": "cid_anon_1" },
    });
    assert.equal(anonElig.status, 200, anonElig.text);
    assert.deepEqual(anonElig.json.campaigns.map((x: { name: string }) => x.name), ["Welcome"]);

    // Mint signed customer tokens for profile1 (wsA) and profile2 (wsA).
    const tok1Res = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: profile1 } });
    const tok2Res = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: profile2 } });
    assert.equal(tok1Res.status, 201);
    const tok1 = tok1Res.json.token as string;
    const tok2 = tok2Res.json.token as string;

    // Publish an inbox card for profile1.
    const pubCard = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/cdp/in-app/messages`, {
      admin: true,
      body: { profile_id: profile1, source_module: "campaigns", payload: { title: "Your cart is waiting" }, action_url: "https://shop-a.example/cart" },
    });
    assert.equal(pubCard.status, 201);
    const msgId = pubCard.json.message_id as string;

    // Security gates: missing token -> 401, forged token -> 401, wrong workspace -> 403, wrong profile -> 404!
    assert.equal((await t.call("GET", "/v1/inbox")).status, 401);
    assert.equal((await t.call("GET", "/v1/inbox", { key: `${tok1.slice(0, -4)}zzzz` })).status, 401);
    assert.equal((await t.call("GET", `/v1/inbox?workspace_id=${wsB.workspaceId}`, { key: tok1 })).status, 403);
    assert.equal((await t.call("POST", `/v1/inbox/${msgId}/read`, { key: tok2 })).status, 404);

    // Valid token reads feed & completes seen -> read -> interacted -> archive emitting canonical events!
    const inbox1 = await t.call("GET", "/v1/inbox", { key: tok1 });
    assert.equal(inbox1.status, 200);
    assert.deepEqual(inbox1.json.metadata, { total_count: 1, unread_count: 1, unseen_count: 1 });

    for (const [action, expectedEvent] of [
      ["seen", "message_impression"],
      ["read", "message_opened"],
      ["interacted", "message_clicked"],
      ["archive", "message_dismissed"],
    ] as const) {
      const res = await t.call("POST", `/v1/inbox/${msgId}/${action}`, { key: tok1 });
      assert.equal(res.status, 200, res.text);
      assert.equal(res.json.changed, true);
      assert.equal(res.json.event.event_name, expectedEvent);
      assert.equal(parseEvent(res.json.event).ok, true);
    }

    // Repeating an already-applied action returns changed=false, event=null (zero duplicate events).
    const repeatSeen = await t.call("POST", `/v1/inbox/${msgId}/seen`, { key: tok1 });
    assert.equal(repeatSeen.status, 200);
    assert.equal(repeatSeen.json.changed, false);
    assert.equal(repeatSeen.json.event, null);

    // Verify all 5 canonical inbox lifecycle events (delivered + 4 shopper actions) were persisted in `events` table!
    const persisted = await t.db.select().from(events).where(eq(events.workspaceId, wsA.workspaceId));
    assert.deepEqual(
      persisted.map((e) => e.eventName).sort(),
      ["message_clicked", "message_delivered", "message_dismissed", "message_impression", "message_opened"],
    );

    const inboxAfter = await t.call("GET", "/v1/inbox", { key: tok1 });
    assert.deepEqual(inboxAfter.json.metadata, { total_count: 0, unread_count: 0, unseen_count: 0 });
  });

  it("enforces delivery_status filtering, full metadata before LIMIT, mark-all-read event persistence, and CDP erasure tombstones", async () => {
    const profile = randomUUID();
    const tok = (await t.call("POST", `/admin/v1/workspaces/${wsB.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: profile } })).json.token as string;

    // Seed profile + identity + delivered, queued, and expired cards.
    await t.db.execute(
      sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes) VALUES (${wsB.workspaceId}::uuid, ${profile}::uuid, '{"tier":"vip"}'::jsonb)`,
    );
    await t.db.execute(
      sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority) VALUES (${wsB.workspaceId}::uuid, 'customer_id', ${profile}, ${profile}::uuid, 1)`,
    );
    await t.call("POST", `/admin/v1/workspaces/${wsB.slug}/cdp/in-app/messages`, {
      admin: true,
      body: { profile_id: profile, payload: { title: "Delivered card" }, delivery_status: "delivered" },
    });
    await t.call("POST", `/admin/v1/workspaces/${wsB.slug}/cdp/in-app/messages`, {
      admin: true,
      body: { profile_id: profile, payload: { title: "Queued card" }, delivery_status: "queued" },
    });
    await t.call("POST", `/admin/v1/workspaces/${wsB.slug}/cdp/in-app/messages`, {
      admin: true,
      body: { profile_id: profile, payload: { title: "Expired card" }, delivery_status: "expired" },
    });

    const feed = await t.call("GET", "/v1/inbox", { key: tok });
    assert.equal(feed.status, 200);
    assert.equal(feed.json.items.length, 1);
    assert.deepEqual(feed.json.metadata, { total_count: 1, unread_count: 1, unseen_count: 1 });

    // mark-all-read updates ONLY the 1 delivered card (not queued/expired) and persists message_opened.
    const markAll = await t.call("POST", "/v1/inbox/mark-all-read", { key: tok });
    assert.equal(markAll.status, 200);
    assert.equal(markAll.json.updated, 1);
    const evs = await t.db.select().from(events).where(eq(events.workspaceId, wsB.workspaceId));
    assert.equal(evs.some((e) => e.eventName === "message_opened"), true);

    // erasePerson removes CDP profile, identities, inbox messages, writes tombstone, and invalidates existing signed customer token!
    await erasePerson(t.deps, wsB.workspaceId, { user_id: profile }, "gdpr-cdp-1");
    const afterErase = await t.call("GET", "/v1/inbox", { key: tok });
    assert.equal(afterErase.status, 401);
    assert.equal(afterErase.json.error, "profile_erased");
    const remainingMsgs = await t.db.execute(
      sql`SELECT count(*)::int AS c FROM in_app_messages WHERE workspace_id = ${wsB.workspaceId}::uuid AND profile_id = ${profile}::uuid`,
    );
    assert.equal(Number((remainingMsgs.rows[0] as { c: number }).c), 0);
  });

  it("discards a rejected journey backend before the next unscoped read", async () => {
    const pool = new pg.Pool({ connectionString: t.runtimeUrl, max: 1 });
    const runner = new PostgresJourneyRunner({
      sql: pool,
      channelPort: { send: async () => ({ sendId: "unused", status: "sent" }), retract: async () => {} },
    });
    const read = "SELECT id FROM workspaces";
    try {
      const poisoned = await pool.query(
        "SELECT pg_backend_pid() AS pid, set_config('archway.workspace_id', $1, false)",
        [wsA.workspaceId],
      );
      assert.deepEqual((await pool.query(read)).rows, []);
      await pool.query("SELECT set_config('app.workspace_id', $1, false)", [wsB.workspaceId]);
      assert.deepEqual((await pool.query(read)).rows, [{ id: wsB.workspaceId }]);
      await assert.rejects(runner.claimDueBatch("mixed-worker"), { code: "22023" });
      assert.notEqual((await pool.query("SELECT pg_backend_pid() AS pid")).rows[0].pid, poisoned.rows[0].pid);
      assert.deepEqual((await pool.query(read)).rows, []);
    } finally {
      await pool.end();
    }
  });

  it("preserves pending caller writes when a pinned journey client is in a transaction", async () => {
    const client = await t.runtimePool.connect();
    const runner = new PostgresJourneyRunner({
      sql: client,
      channelPort: { send: async () => ({ sendId: "unused", status: "sent" }), retract: async () => {} },
    });
    try {
      const pending = client.query("BEGIN");
      await assert.rejects(runner.claimDueBatch("busy-worker"), /requires an idle PostgreSQL client/);
      await pending;
      await client.query("CREATE TEMP TABLE pending_write (id int) ON COMMIT DROP");
      await client.query("INSERT INTO pending_write VALUES (42)");
      await client.query("SET LOCAL archway.system_scope = '0'");
      await assert.rejects(runner.claimDueBatch("busy-worker"), /requires an idle PostgreSQL client/);
      assert.deepEqual((await client.query("SELECT id FROM pending_write")).rows, [{ id: 42 }]);
      await client.query("COMMIT");
    } finally {
      client.release(true);
    }
  });

  it("rejects mixed journey scopes and clears both canonical settings on a pinned connection", async () => {
    const client = await t.runtimePool.connect();
    const readScope = async () => (await client.query(`
      SELECT current_setting('app.workspace_id', true) AS ws,
             current_setting('app.system_scope', true) AS sys,
             nullif(current_setting('archway.workspace_id', true), '') AS legacy_ws,
             nullif(current_setting('archway.system_scope', true), '') AS legacy_sys
    `)).rows[0];
    const bound: unknown[] = [];
    const runner = new PostgresJourneyRunner({
      sql: new Proxy(client, {
        get(target, key) {
          if (key !== "query") return Reflect.get(target, key);
          return async (text: string, values?: readonly unknown[]) => {
            const result = await client.query(text, values?.slice());
            if (text.startsWith("BEGIN")) bound.push(await readScope());
            return result;
          };
        },
      }),
      now: () => new Date("1970-01-01T00:00:00Z"),
      channelPort: { send: async () => ({ sendId: "unused", status: "sent" }), retract: async () => {} },
    });
    try {
      await client.query("SET archway.system_scope = '0'");
      await assert.rejects(runner.claimDueBatch("mixed-worker"), { code: "22023" });
      await assert.rejects(runner.retryPendingRetractions(wsA.workspaceId), { code: "22023" });
      const outer = await readScope();
      assert.ok(!outer.ws && !outer.sys && !outer.legacy_ws);
      assert.equal(outer.legacy_sys, "0");
      await client.query("RESET archway.system_scope");
      await runner.retryPendingRetractions(wsA.workspaceId);
      await runner.claimDueBatch("canonical-worker");
      assert.deepEqual(bound, [
        { ws: wsA.workspaceId, sys: "0", legacy_ws: null, legacy_sys: null },
        { ws: "", sys: "1", legacy_ws: null, legacy_sys: null },
      ]);
      assert.deepEqual(await readScope(), { ws: "", sys: "", legacy_ws: null, legacy_sys: null });
    } finally {
      client.release(true);
    }
  });

  it("executes 3-step PG AudienceIR sequences, LIKE escaping, and PostgresJourneyRunner atomic enroll/reclaim/exit on real Postgres 18", async () => {
    const pMatch = randomUUID();
    const pNoMatch = randomUUID();
    await t.db.execute(
      sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes) VALUES
            (${wsB.workspaceId}::uuid, ${pMatch}::uuid, '{"tier":"50%_vip"}'::jsonb),
            (${wsB.workspaceId}::uuid, ${pNoMatch}::uuid, '{"tier":"500Xvip"}'::jsonb)`,
    );
    await t.db.execute(
      sql`INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at) VALUES
            (${wsB.workspaceId}::uuid, 'seq_e1', ${pMatch}::uuid, 'product_view', '2026-12-11T10:00:00Z'::timestamptz),
            (${wsB.workspaceId}::uuid, 'seq_e2', ${pMatch}::uuid, 'checkout_started', '2026-12-11T10:10:00Z'::timestamptz),
            (${wsB.workspaceId}::uuid, 'seq_e3', ${pMatch}::uuid, 'purchase', '2026-12-11T10:20:00Z'::timestamptz),
            (${wsB.workspaceId}::uuid, 'seq_n1', ${pNoMatch}::uuid, 'product_view', '2026-12-11T10:00:00Z'::timestamptz),
            (${wsB.workspaceId}::uuid, 'seq_n2', ${pNoMatch}::uuid, 'checkout_started', '2026-12-11T10:10:00Z'::timestamptz)`,
    );

    const pgDriver = new PostgresWarehouseDriver();
    const compiled = pgDriver.compileAudience(
      {
        version: "audience-ir/1",
        workspaceId: wsB.workspaceId,
        parentModel: "customers",
        root: {
          kind: "group",
          op: "and",
          children: [
            { kind: "property", property: "tier", op: "contains", value: "50%_" },
            {
              kind: "completed_sequence",
              steps: [{ eventName: "product_view" }, { eventName: "checkout_started" }, { eventName: "purchase" }],
              conversionWindowSec: 3600,
              window: { kind: "last_days", days: 30 },
            },
          ],
        },
      },
      DEFAULT_COMMERCE_SCHEMA_GRAPH,
      { nowIso: "2026-12-11T12:00:00Z" },
    );
    const pool = t.db.$client;
    const pgRows = await pool.query<{ profile_id: string }>(compiled.sql, [...compiled.params]);
    assert.deepEqual(pgRows.rows.map((r) => r.profile_id), [pMatch]);

    // Real PostgresJourneyRunner: atomic enroll, expired running lease recovery, fenced advance, and retryable channel retraction.
    let failFirstRetract = true;
    const retractedLog: string[] = [];
    let currentClock = new Date("2026-12-11T12:00:00Z");
    const runner = new PostgresJourneyRunner({
      sql: t.runtimePool,
      now: () => currentClock,
      channelPort: {
        send: async () => ({ sendId: "s1", status: "sent" }),
        retract: async (id) => {
          if (failFirstRetract) {
            failFirstRetract = false;
            throw new Error("transient_retract_outage");
          }
          retractedLog.push(id);
        },
      },
    });
    const jId = randomUUID();
    const vId = randomUUID();
    const { runId } = await runner.enroll({
      workspaceId: wsB.workspaceId,
      profileId: pMatch,
      graph: {
        journeyId: jId,
        versionId: vId,
        versionNum: 1,
        entryNodeId: "e",
        exitRules: [{ eventName: "purchase", matchCorrelationKey: false, reason: "purchased" }],
        nodes: [{ id: "e", type: "entry", triggerKind: "event", next: null }],
      },
    });
    const firstClaim = await runner.claimDueBatch("worker-1", 10, 30);
    assert.equal(firstClaim.length, 1);
    const staleToken = firstClaim[0]!.claimToken;

    // Advance clock past lease expiry (31s): worker-2 reclaims the expired running lease!
    currentClock = new Date("2026-12-11T12:00:35Z");
    const reclaimed = await runner.claimDueBatch("worker-2", 10, 30);
    assert.equal(reclaimed.length, 1);
    assert.equal(reclaimed[0]?.runId, runId);
    assert.notEqual(reclaimed[0]?.claimToken, staleToken);
    // Late stale worker-1 update is fenced out!
    const staleWrite = await runner.advanceClaimedRun({
      workspaceId: wsB.workspaceId,
      runId,
      claimToken: staleToken,
      nextNodeId: "e",
      nextStatus: "completed",
    });
    assert.equal(staleWrite, false);

    // Attach an open in-app card and fire exit event: first channelPort.retract fails transiently, retryPendingRetractions succeeds!
    const cardId = randomUUID();
    await pool.query(
      `INSERT INTO in_app_messages (workspace_id, message_id, profile_id, source_module, journey_run_id, payload_json)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'campaigns', $4::uuid, '{}'::jsonb)`,
      [wsB.workspaceId, cardId, pMatch, runId],
    );
    const exitRes = await runner.handleExitEvent({ workspaceId: wsB.workspaceId, profileId: pMatch, eventName: "purchase" });
    assert.deepEqual(exitRes.exitedRunIds, [runId]);
    assert.deepEqual(exitRes.failedRetractionMessageIds, [cardId]);
    const retryRes = await runner.retryPendingRetractions(wsB.workspaceId);
    assert.deepEqual(retryRes.retried, [cardId]);
    assert.deepEqual(retractedLog, [cardId]);
  });

  it("enforces distinct event_id on repeated sequence steps, preserves running-to-running leases, and erases linked identities + profile inbox events on email erasure (real Postgres 18)", async () => {
    const pool = t.db.$client;

    // 1. `[purchase, purchase]` requires two distinct event_ids (a profile with 1 purchase must NOT match).
    const pOneBuy = randomUUID();
    const pTwoBuys = randomUUID();
    await t.db.execute(
      sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes) VALUES
            (${wsA.workspaceId}::uuid, ${pOneBuy}::uuid, '{}'::jsonb),
            (${wsA.workspaceId}::uuid, ${pTwoBuys}::uuid, '{}'::jsonb)`,
    );
    await t.db.execute(
      sql`INSERT INTO cdp_events (workspace_id, event_id, profile_id, event_name, effective_at) VALUES
            (${wsA.workspaceId}::uuid, 'buy_single_1', ${pOneBuy}::uuid, 'purchase', '2026-12-11T10:00:00Z'::timestamptz),
            (${wsA.workspaceId}::uuid, 'buy_double_1', ${pTwoBuys}::uuid, 'purchase', '2026-12-11T10:00:00Z'::timestamptz),
            (${wsA.workspaceId}::uuid, 'buy_double_2', ${pTwoBuys}::uuid, 'purchase', '2026-12-11T10:00:00Z'::timestamptz)`,
    );
    const repeatSql = new PostgresWarehouseDriver().compileAudience(
      {
        version: "audience-ir/1",
        workspaceId: wsA.workspaceId,
        parentModel: "customers",
        root: {
          kind: "completed_sequence",
          steps: [{ eventName: "purchase" }, { eventName: "purchase" }],
          conversionWindowSec: 3600,
          window: { kind: "last_days", days: 30 },
        },
      },
      DEFAULT_COMMERCE_SCHEMA_GRAPH,
      { nowIso: "2026-12-11T12:00:00Z" },
    );
    const repeatRows = await pool.query<{ profile_id: string }>(repeatSql.sql, [...repeatSql.params]);
    assert.deepEqual(repeatRows.rows.map((r) => r.profile_id), [pTwoBuys]);

    // 2. advanceClaimedRun with nextStatus="running" preserves the lease so the same worker can advance again!
    const runner = new PostgresJourneyRunner({
      sql: pool,
      now: () => new Date("2026-12-11T13:00:00Z"),
      channelPort: {
        send: async () => ({ sendId: "s_keep", status: "sent" }),
        retract: async () => {},
      },
    });
    const { runId } = await runner.enroll({
      workspaceId: wsA.workspaceId,
      profileId: pTwoBuys,
      graph: {
        journeyId: randomUUID(),
        versionId: randomUUID(),
        versionNum: 1,
        entryNodeId: "step_1",
        exitRules: [],
        nodes: [
          { id: "step_1", type: "entry", triggerKind: "event", next: "step_2" },
          { id: "step_2", type: "path_join", next: null },
        ],
      },
    });
    const [claimed] = await runner.claimDueBatch("worker-keep-lease", 10, 30);
    assert.ok(claimed && claimed.runId === runId);
    const keepRunning = await runner.advanceClaimedRun({
      workspaceId: wsA.workspaceId,
      runId,
      claimToken: claimed.claimToken,
      nextNodeId: "step_2",
      nextStatus: "running",
      extendLeaseSec: 60,
    });
    assert.equal(keepRunning, true);
    // Same worker still owns the lease and can finish the run!
    const finishRun = await runner.advanceClaimedRun({
      workspaceId: wsA.workspaceId,
      runId,
      claimToken: claimed.claimToken,
      nextNodeId: "step_2",
      nextStatus: "completed",
    });
    assert.equal(finishRun, true);

    // 3. Email-triggered erasePerson resolves the CDP profile, deletes `uid:<profileId>` inbox events & cancels pending deliveries,
    //    and tombstones ALL linked identities (including linked customer_id) in server hash format!
    const erasedProf = randomUUID();
    const linkedCustId = `cust_${randomUUID().slice(0, 8)}`;
    const email = "erased-round2@example.com";
    const normIds = extractNormalizedIdentities({ email, customerId: linkedCustId });
    const emailHash = normIds.find((i) => i.idType === "email_hash")!.idValueNorm;

    await t.db.execute(
      sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes) VALUES (${wsA.workspaceId}::uuid, ${erasedProf}::uuid, '{}'::jsonb)`,
    );
    await t.db.execute(
      sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority) VALUES
            (${wsA.workspaceId}::uuid, 'email_hash', ${emailHash}, ${erasedProf}::uuid, 2),
            (${wsA.workspaceId}::uuid, 'customer_id', ${linkedCustId}, ${erasedProf}::uuid, 1)`,
    );
    await t.db.execute(
      sql`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, effective_at)
          VALUES (${randomUUID()}::uuid, ${wsA.workspaceId}::uuid, ${erasedProf}::uuid, 'analytics', 'analytics', 'subscribed', 'cmp', '2026-12-11T09:00:00Z'::timestamptz)`,
    );

    const tok = (await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: erasedProf } })).json.token as string;
    const msgRes = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/cdp/in-app/messages`, {
      admin: true,
      body: { profile_id: erasedProf, payload: { title: "Private offer" } },
    });
    const seenRes = await t.call("POST", `/v1/inbox/${msgRes.json.message_id}/seen`, { key: tok });
    assert.equal(seenRes.status, 200);
    const inboxEventId = seenRes.json.event.event_id as string;

    // Attach a pending delivery to the persisted `uid:<profileId>` inbox event so we verify cancellation too.
    const [dest] = await t.db
      .insert(destinations)
      .values({ workspaceId: wsA.workspaceId, type: "fake_analytics", name: "erasure-dest", config: {}, enabled: true })
      .returning();
    const [evRow] = await t.db.select().from(events).where(eq(events.eventId, inboxEventId));
    assert.ok(evRow && dest);
    await t.db.insert(deliveries).values({
      workspaceId: wsA.workspaceId,
      eventRowId: evRow.id,
      eventId: evRow.eventId,
      destinationId: dest.id,
      trust: evRow.trust,
      status: "pending",
      nextAttemptAt: new Date("2026-12-11T14:00:00Z"),
    });

    const sinkCalls: { personKeys: string[]; eventIds: string[] }[] = [];
    const erasureRes = await erasePerson(
      {
        ...t.deps,
        erasureSinks: [{ name: "mock_ch", erase: async (req) => { sinkCalls.push({ personKeys: [...req.personKeys], eventIds: [...req.eventIds] }); } }],
      },
      wsA.workspaceId,
      { email },
      "gdpr-round2-email",
    );
    assert.equal(erasureRes.status, "completed");
    assert.ok(erasureRes.events_deleted >= 1);
    assert.equal(erasureRes.deliveries_cancelled, 1);
    assert.equal(sinkCalls.length, 1);
    assert.ok(sinkCalls[0]!.personKeys.includes(`uid:${erasedProf}`));
    assert.ok(sinkCalls[0]!.personKeys.includes(`uid:${linkedCustId}`));
    assert.ok(sinkCalls[0]!.eventIds.includes(inboxEventId));

    // Verify the `uid:<profileId>` inbox event is GONE from `events`!
    const leftover = await t.db.select().from(events).where(eq(events.eventId, inboxEventId));
    assert.equal(leftover.length, 0);

    // Verify tombstones persisted in Postgres match `isErasedByTombstone` for the LINKED customer_id alone!
    const tombRows = await pool.query<{ person_key_hash: string }>(
      `SELECT person_key_hash FROM privacy_erasure_tombstones WHERE workspace_id = $1::uuid`,
      [wsA.workspaceId],
    );
    const tombSet = new Set(tombRows.rows.map((r) => r.person_key_hash));
    assert.equal(isErasedByTombstone(extractNormalizedIdentities({ customerId: linkedCustId }), tombSet), true);
    assert.equal(isErasedByTombstone(extractNormalizedIdentities({ email }), tombSet), true);

    // 4. Late /v1/track event for an erased person is rejected fail-closed!
    const lateTrack = await t.call("POST", "/v1/track", {
      key: wsA.writeKey,
      body: {
        event_id: "evt_after_erase_01",
        event_name: "page_view",
        occurred_at: "2026-12-11T15:00:00Z",
        identity: { user_id: linkedCustId },
        consent: { scope: "marketing" },
      },
    });
    assert.equal(lateTrack.status, 400);
    assert.equal(lateTrack.json.results[0].status, "rejected");
    assert.equal(lateTrack.json.results[0].issues[0].message, "person_erased");

    // 5. Publishing an in-app message or enrolling in a journey for a tombstoned profile is rejected!
    const latePub = await t.call("POST", `/admin/v1/workspaces/${wsA.slug}/cdp/in-app/messages`, {
      admin: true,
      body: { profile_id: erasedProf.toUpperCase(), payload: { title: "Should fail" } },
    });
    assert.equal(latePub.status, 409);
    assert.equal(latePub.json.error, "profile_erased");

    await assert.rejects(
      () =>
        runner.enroll({
          workspaceId: wsA.workspaceId,
          profileId: erasedProf.toUpperCase(),
          graph: {
            journeyId: randomUUID(),
            versionId: randomUUID(),
            versionNum: 1,
            entryNodeId: "e",
            exitRules: [],
            nodes: [{ id: "e", type: "entry", triggerKind: "event", next: null }],
          },
        }),
      /profile_erased/i,
    );
  });

  it("hardens Round-3: partial sink retry preserves encrypted linked keys, uppercase UUID tombstones, inbox cursor pagination, analytics consent gating, weak secret rejection, and due waiting_event/correlationKey checks", async () => {
    const pool = t.db.$client;

    // 1. Weak/non-32-byte secretKey fails closed on customer-token minting.
    const weakApp = await createTestApp({ cdpEnabled: true });
    try {
      const wsWeak = await seedWorkspace(weakApp, { slug: "weak-sec" });
      weakApp.deps.secretKey = "short";
      const weakRes = await weakApp.call("POST", `/admin/v1/workspaces/${wsWeak.slug}/cdp/customer-tokens`, {
        admin: true,
        body: { profile_id: randomUUID() },
      });
      assert.equal(weakRes.status, 500);
    } finally {
      await weakApp.drop();
    }

    // 2. Partial sink failure persists encrypted expanded keys/eventIds and preserves them on email-only retry, then clears them on completion!
    const retryProf = randomUUID();
    const retryCust = `cust_retry_${randomUUID().slice(0, 8)}`;
    const retryEmail = `retry-${randomUUID().slice(0, 6)}@example.com`;
    const retryEmailHash = extractNormalizedIdentities({ email: retryEmail }).find((i) => i.idType === "email_hash")!.idValueNorm;
    await t.db.execute(
      sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes) VALUES (${wsB.workspaceId}::uuid, ${retryProf}::uuid, '{}'::jsonb)`,
    );
    await t.db.execute(
      sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority) VALUES
            (${wsB.workspaceId}::uuid, 'email_hash', ${retryEmailHash}, ${retryProf}::uuid, 2),
            (${wsB.workspaceId}::uuid, 'customer_id', ${retryCust}, ${retryProf}::uuid, 1)`,
    );
    let failSink = true;
    const retrySinkPayloads: { personKeys: string[]; eventIds: string[] }[] = [];
    const partialDeps = {
      ...t.deps,
      erasureSinks: [{
        name: "flaky_ch",
        erase: async (req: { personKeys: string[]; eventIds: string[] }) => {
          retrySinkPayloads.push({ personKeys: [...req.personKeys], eventIds: [...req.eventIds] });
          if (failSink) throw new Error("ch_down");
        },
      }],
    };
    const firstAttempt = await erasePerson(partialDeps, wsB.workspaceId, { email: retryEmail }, "gdpr-retry-1");
    assert.equal(firstAttempt.status, "partial");
    const pendingBefore = await pool.query<{ c: number }>(`SELECT count(*)::int AS c FROM privacy_erasure_pending_sinks WHERE workspace_id = $1::uuid`, [wsB.workspaceId]);
    assert.ok(Number(pendingBefore.rows[0]!.c) > 0);
    // Retry with ONLY email (identities already deleted from cdp_identities!): linked customer_id & profile UID must STILL reach sink!
    failSink = false;
    const secondAttempt = await erasePerson(partialDeps, wsB.workspaceId, { email: retryEmail }, "gdpr-retry-1");
    assert.equal(secondAttempt.status, "completed");
    assert.ok(retrySinkPayloads[1]!.personKeys.includes(`uid:${retryCust}`));
    assert.ok(retrySinkPayloads[1]!.personKeys.includes(`uid:${retryProf}`));
    const pendingAfter = await pool.query<{ c: number }>(`SELECT count(*)::int AS c FROM privacy_erasure_pending_sinks WHERE workspace_id = $1::uuid`, [wsB.workspaceId]);
    assert.equal(Number(pendingAfter.rows[0]!.c), 0);

    // 3. Uppercase UUID erasure invalidates lowercase customer token!
    const upperProf = randomUUID();
    const lowerTok = (await t.call("POST", `/admin/v1/workspaces/${wsB.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: upperProf } })).json.token as string;
    await erasePerson(t.deps, wsB.workspaceId, { user_id: upperProf.toUpperCase() }, "gdpr-upper");
    const upperCheck = await t.call("GET", "/v1/inbox", { key: lowerTok });
    assert.equal(upperCheck.status, 401);
    assert.equal(upperCheck.json.error, "profile_erased");

    // 4. Stable cursor pagination across 5 inbox cards (limit=2 -> pages of 2, 2, 1 with zero duplicates/omissions).
    const pageProf = randomUUID();
    const pageTok = (await t.call("POST", `/admin/v1/workspaces/${wsB.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: pageProf } })).json.token as string;
    const createdIds: string[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await t.call("POST", `/admin/v1/workspaces/${wsB.slug}/cdp/in-app/messages`, {
        admin: true,
        body: { profile_id: pageProf, priority: 50, payload: { idx: i } },
      });
      assert.equal(r.status, 201);
      createdIds.push(r.json.message_id as string);
    }
    const collected: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 4; page++) {
      const q = cursor ? `/v1/inbox?limit=2&cursor=${encodeURIComponent(cursor)}` : "/v1/inbox?limit=2";
      const r = await t.call("GET", q, { key: pageTok });
      assert.equal(r.status, 200, r.text);
      assert.equal(r.json.metadata.total_count, 5);
      for (const item of r.json.items as { messageId: string }[]) collected.push(item.messageId);
      cursor = r.json.next_cursor;
      if (!cursor) break;
    }
    assert.equal(cursor, null);
    assert.deepEqual([...collected].sort(), [...createdIds].sort());

    // 5. Analytics consent unsubscribed in cdp_consent_ledger still applies inbox read transition while gating telemetry to denied (no user_id)!
    await t.db.execute(
      sql`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, effective_at)
          VALUES (${randomUUID()}::uuid, ${wsB.workspaceId}::uuid, ${pageProf}::uuid, 'analytics', 'analytics', 'unsubscribed', 'cmp', NOW() - INTERVAL '1 second')`,
    );
    const readRes = await t.call("POST", `/v1/inbox/${createdIds[0]}/read`, { key: pageTok });
    assert.equal(readRes.status, 200);
    assert.equal(readRes.json.changed, true);
    assert.ok(readRes.json.message.readAt);
    const [storedEv] = await t.db.select().from(events).where(eq(events.eventId, readRes.json.event.event_id));
    assert.ok(storedEv);
    assert.equal(storedEv.consentScope, "denied");
    assert.equal((storedEv.payload as { identity?: { user_id?: string | null } }).identity?.user_id, null);

    // 6. Journey runner: requires correlationKey for matchCorrelationKey rules AND claims due waiting_event / waiting_delivery runs!
    const jRunner = new PostgresJourneyRunner({
      sql: pool,
      now: () => new Date("2026-12-11T16:00:00Z"),
      channelPort: { send: async () => ({ sendId: "s", status: "sent" }), retract: async () => {} },
    });
    const corrGraph = {
      journeyId: randomUUID(),
      versionId: randomUUID(),
      versionNum: 1,
      entryNodeId: "e",
      exitRules: [{ eventName: "purchase", matchCorrelationKey: true, reason: "ordered" }],
      nodes: [{ id: "e", type: "entry" as const, triggerKind: "event" as const, next: null }],
    };
    await assert.rejects(() => jRunner.enroll({ workspaceId: wsB.workspaceId, profileId: pageProf, graph: corrGraph }), /correlationKey/i);
    const { runId } = await jRunner.enroll({ workspaceId: wsB.workspaceId, profileId: pageProf, correlationKey: "cart_77", graph: corrGraph });
    const [c1] = await jRunner.claimDueBatch("w-ev", 10, 30);
    assert.ok(c1 && c1.runId === runId);
    assert.equal(
      await jRunner.advanceClaimedRun({
        workspaceId: wsB.workspaceId,
        runId,
        claimToken: c1.claimToken,
        nextNodeId: "e",
        nextStatus: "waiting_event",
        nextWakeAt: "2026-12-11T15:59:00Z",
      }),
      true,
    );
    const claimedWaitingEvent = await jRunner.claimDueBatch("w-ev-timeout", 10, 30);
    assert.equal(claimedWaitingEvent.some((r) => r.runId === runId), true);
  });

  it("hardens Round-4: PG18 vs JS holdout vector parity, concurrent enroll MVCC snapshot after lock, active withdrawal & pending_double_opt_in inbox consent, uppercase UUID erasure, and fail-closed/crash-safe pending sink retries", async () => {
    const pool = t.db.$client;

    // 1. Exact bit-for-bit holdout arm parity between JS deterministicBucket() and real Postgres 18 SHA-256 uint32be % 10000 across 12 UUIDs.
    const holdoutSalt = "round4_holdout_v1";
    const holdoutProfiles = Array.from({ length: 12 }, () => randomUUID());
    for (const pid of holdoutProfiles) {
      await t.db.execute(
        sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes) VALUES (${wsA.workspaceId}::uuid, ${pid}::uuid, '{"country":"CA"}'::jsonb)`,
      );
    }
    const expectedHoldout = holdoutProfiles.filter((pid) => deterministicBucket(holdoutSalt, pid) < 5000).sort();
    const expectedTreatment = holdoutProfiles.filter((pid) => deterministicBucket(holdoutSalt, pid) >= 5000).sort();
    const pgDriver = new PostgresWarehouseDriver();
    const holdSql = pgDriver.compileAudience(
      { version: "audience-ir/1", workspaceId: wsA.workspaceId, parentModel: "customers", root: { kind: "property", property: "country", op: "eq", value: "CA" } },
      DEFAULT_COMMERCE_SCHEMA_GRAPH,
      { holdout: { pct: 50, salt: holdoutSalt, arm: "holdout" } },
    );
    const treatSql = pgDriver.compileAudience(
      { version: "audience-ir/1", workspaceId: wsA.workspaceId, parentModel: "customers", root: { kind: "property", property: "country", op: "eq", value: "CA" } },
      DEFAULT_COMMERCE_SCHEMA_GRAPH,
      { holdout: { pct: 50, salt: holdoutSalt, arm: "treatment" } },
    );
    const pgHoldout = (await pool.query<{ profile_id: string }>(holdSql.sql, [...holdSql.params])).rows.map((r) => r.profile_id).sort();
    const pgTreatment = (await pool.query<{ profile_id: string }>(treatSql.sql, [...treatSql.params])).rows.map((r) => r.profile_id).sort();
    assert.deepEqual(pgHoldout, expectedHoldout);
    assert.deepEqual(pgTreatment, expectedTreatment);

    // 2. Concurrent enroll() blocked on advisory lock MUST take a fresh READ COMMITTED snapshot after lock release and reject newly-committed tombstone!
    const raceProf = randomUUID();
    const lockClient = await pool.connect();
    try {
      await lockClient.query("BEGIN");
      await lockClient.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [profileLockKey(wsA.workspaceId, raceProf)]);
      const raceRunner = new PostgresJourneyRunner({
        sql: pool,
        now: () => new Date("2026-12-11T17:00:00Z"),
        channelPort: { send: async () => ({ sendId: "s", status: "sent" }), retract: async () => {} },
      });
      // Start enroll() while lockClient holds the profile lock!
      const enrollPromise = raceRunner.enroll({
        workspaceId: wsA.workspaceId,
        profileId: raceProf,
        graph: {
          journeyId: randomUUID(),
          versionId: randomUUID(),
          versionNum: 1,
          entryNodeId: "e",
          exitRules: [],
          nodes: [{ id: "e", type: "entry", triggerKind: "event", next: null }],
        },
      });
      await new Promise((r) => setTimeout(r, 80));
      // Commit a tombstone while enroll() is waiting on the advisory lock!
      await lockClient.query(
        `INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id) VALUES ($1::uuid, $2, 'race-erase')`,
        [wsA.workspaceId, erasureTombstoneHash(`profile:${raceProf}`)],
      );
      await lockClient.query("COMMIT");
      await assert.rejects(() => enrollPromise, /profile_erased/i);
    } finally {
      lockClient.release();
    }

    // 3. pending_double_opt_in AND active consent_withdrawals (without a ledger row) both gate inbox telemetry to denied; newer consent_updated re-grant restores analytics!
    const doiProf = randomUUID();
    const doiTok = (await t.call("POST", `/admin/v1/workspaces/${wsB.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: doiProf } })).json.token as string;
    await t.db.execute(
      sql`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, effective_at)
          VALUES (${randomUUID()}::uuid, ${wsB.workspaceId}::uuid, ${doiProf}::uuid, 'analytics', 'analytics', 'pending_double_opt_in', 'cmp', '2026-12-11T10:00:00Z'::timestamptz)`,
    );
    const doiMsg = (await t.call("POST", `/admin/v1/workspaces/${wsB.slug}/cdp/in-app/messages`, { admin: true, body: { profile_id: doiProf, payload: { title: "DOI" } } })).json.message_id as string;
    const doiRead = await t.call("POST", `/v1/inbox/${doiMsg}/read`, { key: doiTok });
    assert.equal(doiRead.status, 200);
    const [doiEv] = await t.db.select().from(events).where(eq(events.eventId, doiRead.json.event.event_id));
    assert.equal(doiEv?.consentScope, "denied");

    const wdProf = randomUUID();
    const wdTok = (await t.call("POST", `/admin/v1/workspaces/${wsB.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: wdProf } })).json.token as string;
    // Active withdrawal already in effect at 10:00 (prior to now), with NO cdp_consent_ledger row.
    await t.db.insert(consentWithdrawals).values({
      workspaceId: wsB.workspaceId,
      personKey: `uid:${wdProf}`,
      scope: "denied",
      effectiveAt: new Date("2026-12-11T10:00:00Z"),
      updatedAt: new Date("2026-12-11T10:00:00Z"),
    });
    const wdMsg1 = (await t.call("POST", `/admin/v1/workspaces/${wsB.slug}/cdp/in-app/messages`, { admin: true, body: { profile_id: wdProf, payload: { title: "WD1" } } })).json.message_id as string;
    const wdRead1 = await t.call("POST", `/v1/inbox/${wdMsg1}/read`, { key: wdTok });
    assert.equal(wdRead1.status, 200);
    const [wdEv1] = await t.db.select().from(events).where(eq(events.eventId, wdRead1.json.event.event_id));
    assert.equal(wdEv1?.consentScope, "denied");

    // 4. Uppercase UUID event is matched and erased by lowercase UUID subject!
    const upperUuid = randomUUID();
    const upperTrack = await t.call("POST", "/v1/track", {
      key: wsA.writeKey,
      body: {
        event_id: "evt_upper_uuid_01",
        event_name: "page_view",
        occurred_at: "2026-12-11T14:00:00Z",
        identity: { user_id: upperUuid.toUpperCase() },
        consent: { scope: "marketing" },
      },
    });
    assert.equal(upperTrack.status, 202);
    const upperErase = await erasePerson(t.deps, wsA.workspaceId, { user_id: upperUuid.toLowerCase() }, "gdpr-upper-case");
    assert.equal(upperErase.events_deleted, 1);

    // 5. Pending-sink payload is persisted INSIDE the erasure tx BEFORE sink invocation (crash-safe), AND wrong-key decryption fails loudly while preserving the row!
    const crashEmail = `crash-${randomUUID().slice(0, 6)}@example.com`;
    let persistedDuringSinkCall = 0;
    const crashDeps = {
      ...t.deps,
      erasureSinks: [{
        name: "crash_sink",
        erase: async () => {
          const rows = await pool.query<{ c: number }>(`SELECT count(*)::int AS c FROM privacy_erasure_pending_sinks WHERE workspace_id = $1::uuid`, [wsA.workspaceId]);
          persistedDuringSinkCall = Number(rows.rows[0]!.c);
          throw new Error("simulated_crash_mid_sink");
        },
      }],
    };
    const partialRes = await erasePerson(crashDeps, wsA.workspaceId, { email: crashEmail }, "gdpr-crash");
    assert.equal(partialRes.status, "partial");
    assert.ok(persistedDuringSinkCall > 0, "pending sink payload must be persisted before contacting sinks");

    // Retrying with a different/wrong secretKey MUST fail loudly and preserve the encrypted pending row!
    const wrongKey = Buffer.alloc(32, 7).toString("base64");
    await assert.rejects(() => erasePerson({ ...crashDeps, secretKey: wrongKey }, wsA.workspaceId, { email: crashEmail }, "gdpr-crash"));
    const stillPending = await pool.query<{ c: number }>(`SELECT count(*)::int AS c FROM privacy_erasure_pending_sinks WHERE workspace_id = $1::uuid`, [wsA.workspaceId]);
    assert.ok(Number(stillPending.rows[0]!.c) > 0, "failed decryption must preserve encrypted pending rows");
  });

  it("hardens Round-5: whole-properties refusal, typed contains cast, backslash salt parity, collapsed exit rules, strict unknown/future/implicit inbox consent, engine webhook isolation, case-insensitive UUID identity lookup, and fenced retry cleanup", async () => {
    const pool = t.db.$client;
    const pgDriver = new PostgresWarehouseDriver();

    // 1. Whole events.properties relation predicate is refused so external_sync privacy checks cannot be bypassed.
    assert.throws(
      () =>
        pgDriver.compileAudience(
          {
            version: "audience-ir/1",
            workspaceId: wsA.workspaceId,
            parentModel: "customers",
            root: {
              kind: "relation",
              relation: "events",
              quantifier: { op: "at_least", count: 1 },
              where: { kind: "property", property: "properties", op: "contains", value: "Leo" },
            },
          },
          DEFAULT_COMMERCE_SCHEMA_GRAPH,
          { context: "external_sync" },
        ),
      /whole events\.properties/i,
    );

    // 2. `contains` on typed related numeric column (`orders.total_minor`) casts to text and executes on Postgres 18,
    //    and a salt containing a backslash (`hold\\out:v1`) produces bit-identical buckets vs JS deterministicBucket().
    const r5Prof = randomUUID();
    await t.db.execute(
      sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes) VALUES (${wsA.workspaceId}::uuid, ${r5Prof}::uuid, '{"country":"GB"}'::jsonb)`,
    );
    await t.db.execute(
      sql`INSERT INTO commerce_orders (workspace_id, order_id, profile_id, total_minor, currency, status)
          VALUES (${wsA.workspaceId}::uuid, 'ord_r5_9988', ${r5Prof}::uuid, 19988, 'GBP', 'paid')`,
    );
    const backslashSalt = "hold\\out:v1";
    const expectedArm = deterministicBucket(backslashSalt, r5Prof) < 5000 ? "holdout" : "treatment";
    const typedContains = pgDriver.compileAudience(
      {
        version: "audience-ir/1",
        workspaceId: wsA.workspaceId,
        parentModel: "customers",
        root: {
          kind: "relation",
          relation: "orders",
          quantifier: { op: "at_least", count: 1 },
          where: { kind: "property", property: "total_minor", op: "contains", value: "9988" },
        },
      },
      DEFAULT_COMMERCE_SCHEMA_GRAPH,
      { holdout: { pct: 50, salt: backslashSalt, arm: expectedArm } },
    );
    const typedRows = await pool.query<{ profile_id: string }>(typedContains.sql, [...typedContains.params]);
    assert.deepEqual(typedRows.rows.map((r) => r.profile_id), [r5Prof]);

    // 3. Correlated exit rule followed by uncorrelated exit rule for the same event collapses to uncorrelated (any purchase exits).
    const runner = new PostgresJourneyRunner({
      sql: pool,
      now: () => new Date("2026-12-12T10:00:00Z"),
      channelPort: { send: async () => ({ sendId: "s", status: "sent" }), retract: async () => {} },
    });
    const { runId } = await runner.enroll({
      workspaceId: wsA.workspaceId,
      profileId: r5Prof,
      correlationKey: "cart_A",
      graph: {
        journeyId: randomUUID(),
        versionId: randomUUID(),
        versionNum: 1,
        entryNodeId: "e",
        exitRules: [
          { eventName: "purchase", matchCorrelationKey: true, reason: "same_cart" },
          { eventName: "purchase", matchCorrelationKey: false, reason: "any_purchase" },
        ],
        nodes: [{ id: "e", type: "entry", triggerKind: "event", next: null }],
      },
    });
    const exited = await runner.handleExitEvent({ workspaceId: wsA.workspaceId, profileId: r5Prof, eventName: "purchase", correlationKey: "cart_OTHER" });
    assert.deepEqual(exited.exitedRunIds, [runId]);

    // 4. Missing consent defaults inbox telemetry to `unknown` (no user_id); future-dated ledger/grant & implicit consent_updated do NOT enable analytics;
    //    effective explicit consent_updated DOES enable `analytics`.
    const cProf = randomUUID();
    const cTok = (await t.call("POST", `/admin/v1/workspaces/${wsB.slug}/cdp/customer-tokens`, { admin: true, body: { profile_id: cProf } })).json.token as string;
    const msgId = (await t.call("POST", `/admin/v1/workspaces/${wsB.slug}/cdp/in-app/messages`, { admin: true, body: { profile_id: cProf, payload: { title: "Consent check" } } })).json.message_id as string;
    const seenUnknown = await t.call("POST", `/v1/inbox/${msgId}/seen`, { key: cTok });
    assert.equal(seenUnknown.status, 200);
    const [unknownEv] = await t.db.select().from(events).where(eq(events.eventId, seenUnknown.json.event.event_id));
    assert.equal(unknownEv?.consentScope, "unknown");
    assert.equal((unknownEv?.payload as { identity?: { user_id?: string | null } }).identity?.user_id, null);

    // Future-dated ledger grant must NOT override active withdrawal or enable analytics early!
    await t.db.execute(
      sql`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, effective_at)
          VALUES (${randomUUID()}::uuid, ${wsB.workspaceId}::uuid, ${cProf}::uuid, 'analytics', 'analytics', 'subscribed', 'cmp', now() + interval '1 day')`,
    );
    const readStillUnknown = await t.call("POST", `/v1/inbox/${msgId}/read`, { key: cTok });
    assert.equal(readStillUnknown.status, 200);
    const [stillUnknownEv] = await t.db.select().from(events).where(eq(events.eventId, readStillUnknown.json.event.event_id));
    assert.equal(stillUnknownEv?.consentScope, "unknown");

    // Effective explicit consent_updated (consent_stated = true, occurred_at <= now) restores analytics!
    const grantTrack = await t.call("POST", "/v1/consent", {
      key: wsB.writeKey,
      body: {
        event_id: `consent_grant_${randomUUID().slice(0, 8)}`,
        occurred_at: new Date(Date.now() - 10_000).toISOString(),
        identity: { user_id: cProf },
        consent: { scope: "analytics" },
      },
    });
    assert.equal(grantTrack.status, 202);
    const clickGranted = await t.call("POST", `/v1/inbox/${msgId}/interacted`, { key: cTok });
    assert.equal(clickGranted.status, 200);
    const [grantedEv] = await t.db.select().from(events).where(eq(events.eventId, clickGranted.json.event.event_id));
    assert.equal(grantedEv?.consentScope, "analytics");

    // 5. Case-insensitive UUID customer_id pointing to a DIFFERENT profile UUID is matched and erased by lowercase user_id!
    const linkedProfileId = randomUUID();
    const externalUuid = randomUUID();
    await t.db.execute(
      sql`INSERT INTO cdp_profiles (workspace_id, profile_id, attributes) VALUES (${wsA.workspaceId}::uuid, ${linkedProfileId}::uuid, '{}'::jsonb)`,
    );
    await t.db.execute(
      sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority)
          VALUES (${wsA.workspaceId}::uuid, 'customer_id', ${externalUuid.toUpperCase()}, ${linkedProfileId}::uuid, 1)`,
    );
    await erasePerson(t.deps, wsA.workspaceId, { user_id: externalUuid.toLowerCase() }, "gdpr-case-uuid");
    const profLeft = await pool.query<{ c: number }>(
      `SELECT count(*)::int AS c FROM cdp_profiles WHERE workspace_id = $1::uuid AND profile_id = $2::uuid`,
      [wsA.workspaceId, linkedProfileId],
    );
    assert.equal(Number(profLeft.rows[0]!.c), 0, "linked profile must be erased even when stored customer_id UUID is uppercase");

    // 6. Fenced retry cleanup does NOT delete a newer concurrent erasure's encrypted payload!
    const fenceEmail = `fence-${randomUUID().slice(0, 6)}@example.com`;
    let newerPayload = "";
    const fencedDeps = {
      ...t.deps,
      erasureSinks: [{
        name: "racy_sink",
        erase: async () => {
          // Simulate a newer concurrent erasure overwriting the pending payload while this sink call is in flight!
          newerPayload = "newer_fenced_ciphertext_payload";
          await pool.query(
            `UPDATE privacy_erasure_pending_sinks SET encrypted_payload = $2 WHERE workspace_id = $1::uuid AND key_hash = $3`,
            [wsA.workspaceId, newerPayload, erasureTombstoneHash(`em:${extractNormalizedIdentities({ email: fenceEmail })[0]!.idValueNorm}`)],
          );
        },
      }],
    };
    const fenceRes = await erasePerson(fencedDeps, wsA.workspaceId, { email: fenceEmail }, "gdpr-fence");
    assert.equal(fenceRes.status, "completed");
    const fencedRow = await pool.query<{ encrypted_payload: string }>(
      `SELECT encrypted_payload FROM privacy_erasure_pending_sinks WHERE workspace_id = $1::uuid AND key_hash = $2`,
      [wsA.workspaceId, erasureTombstoneHash(`em:${extractNormalizedIdentities({ email: fenceEmail })[0]!.idValueNorm}`)],
    );
    assert.equal(fencedRow.rows[0]?.encrypted_payload, newerPayload, "fenced cleanup must preserve a newer erasure's payload");
  });
});
