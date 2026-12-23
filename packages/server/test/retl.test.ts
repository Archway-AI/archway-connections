import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { eq, sql } from "drizzle-orm";
import { defineActionDestination, EnvCredentialSource, classifyByStatus, okAll, validateReadOnlySql } from "@archwayai/connections-sdk";
import { ADAPTERS, verifyWebhookSignature } from "@archwayai/connections-destinations";
import { z } from "zod";
import { deliveries, events, retlSyncState, retlSyncs } from "../src/db/schema.ts";
import { runRetlSync } from "../src/retl/runner.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { countPoolSql, createTestApp, createTestDb, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const WEBHOOK_SECRET = "whsec_retl_signing_secret_0123456789";

describe("Reverse ETL read-only SQL guard", () => {
  it("accepts clean SELECT and CTE WITH queries, comments, and harmless string literals", () => {
    const valid = [
      "SELECT user_id, email FROM customers WHERE active = true;",
      "-- VIP query\nWITH vips AS (SELECT user_id, ltv FROM customers) SELECT * FROM vips WHERE ltv > 100",
      "SELECT user_id, 'DROP TABLE; DELETE' AS note FROM customers",
      'SELECT user_id, "update", "pg_read_file" FROM customers /* block comment */',
      "SELECT user_id FROM customers; -- trailing comment",
      "SELECT user_id FROM customers; /* trailing block comment */",
    ];
    for (const q of valid) {
      const r = validateReadOnlySql(q);
      assert.equal(r.ok, true, `expected valid: ${q} -> ${!r.ok ? r.error : ""}`);
      if (r.ok && !q.includes("'DROP TABLE; DELETE'")) {
        assert.equal(r.sql.includes(";"), false, `trailing semicolon should be stripped: ${r.sql}`);
      }
    }
  });

  it("rejects mutations, DDL, stacked statements, dollar-quoting, SELECT INTO, and admin/file functions (quoted or unquoted)", () => {
    const invalid = [
      "",
      "   ",
      "DELETE FROM customers",
      "UPDATE customers SET active = false",
      "INSERT INTO customers VALUES ('1')",
      "DROP TABLE customers",
      "SELECT 1; DROP TABLE customers",
      "SELECT 1; ;",
      "SELECT * INTO temp_tbl FROM customers",
      "WITH x AS (DELETE FROM customers RETURNING *) SELECT * FROM x",
      "SELECT $$hidden; drop table x$$",
      "SELECT pg_read_file('/etc/passwd')",
      'SELECT "pg_read_file"(\'/etc/passwd\')',
      'SELECT pg_catalog."pg_sleep"(10)',
      'SELECT "PG_READ_FILE"/*comment*/(\'/etc/passwd\')',
      "SELECT pg_sleep(10)",
      "SELECT 'unterminated",
      "SELECT /* unterminated",
    ];
    for (const q of invalid) {
      const r = validateReadOnlySql(q);
      assert.equal(r.ok, false, `expected rejected: ${q}`);
    }
  });
});

describe("Batch 3: Reverse ETL SQL diff, Filter AST, and Action Catalog", () => {
  const env: Record<string, string> = {};
  let whDb: Awaited<ReturnType<typeof createTestDb>>;
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  const clock = new Date("2026-12-11T14:00:00Z");
  const outbound: { url: string; headers: Record<string, string>; body: string }[] = [];

  const demoActionAdapter = defineActionDestination({
    type: "demo_action",
    label: "Demo Action",
    category: "analytics",
    limits: { maxBatchSize: 10, requestsPerSecond: 10 },
    credentialKeys: ["api_key"],
    configSchema: z.object({ channel: z.string().min(1) }),
    classify: classifyByStatus,
    actions: {
      notify: {
        key: "notify",
        name: "Notify Channel",
        description: "Posts event notifications.",
        defaultTrigger: 'event_name == "vip_status"',
        fieldsSchema: z.object({ text: z.string() }),
        dynamicFields: {
          channel: async ({ credentials }) => [{ label: `#growth (${credentials.api_key?.slice(0, 3)})`, value: "C_GROWTH" }],
          leaky: async ({ credentials }) => [
            { label: `bad ${credentials.api_key}`, value: `val_${credentials.api_key}`, description: `desc ${credentials.api_key}` },
          ],
        },
        map(event) {
          return { kind: "item", vendorEventName: "Notify", matchInputs: ["uid"], payload: { text: event.event_name } };
        },
        async perform(items) {
          return { http: [], outcomes: okAll(items.length), dryRun: true };
        },
      },
    },
  });

  before(async () => {
    whDb = await createTestDb();
    await whDb.db.execute(sql`
      create table warehouse_customers (
        customer_id text primary key,
        email text not null,
        ltv_cents integer not null,
        tier text not null,
        consent_scope text not null
      )
    `);
    await whDb.db.execute(sql`
      insert into warehouse_customers (customer_id, email, ltv_cents, tier, consent_scope) values
        ('cust_vip_1', 'vip1@example.com', 25000, 'vip', 'marketing'),
        ('cust_std_2', 'std2@example.com', 2000, 'standard', 'analytics'),
        ('cust_den_3', 'denied3@example.com', 50000, 'vip', 'denied')
    `);

    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      new Headers(init?.headers).forEach((v, k) => { headers[k.toLowerCase()] = v; });
      outbound.push({ url: String(input), headers, body: typeof init?.body === "string" ? init.body : "" });
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    // Keep a legacy key present to catch any fallback from an unrelated workspace.
    env.CONNECTIONS_WH_RETL_POSTGRES_URL = whDb.url;
    t = await createTestApp({
      adapters: { ...ADAPTERS, demo_action: demoActionAdapter },
      credentials: new EnvCredentialSource(env, { requireRef: true }),
      fetch: fetchImpl,
      now: () => clock,
    });

    w = await seedWorkspace(t, {
      slug: "retl-shop",
      scope: "unknown",
      destinations: [
        {
          type: "webhook",
          name: "vip-webhook",
          credentialRef: "shop",
          config: { url: "https://hooks.example.com/vip", mode: "batch", includeTraits: true },
        },
        {
          type: "demo_action",
          name: "action-dest",
          credentialRef: "shop",
          config: { channel: "C_GROWTH" },
        },
      ],
    });

    const prefix = `CONNECTIONS_WS_${w.workspaceId.toUpperCase().replaceAll("-", "_")}`;
    for (const [key, value] of Object.entries({ URL: "https://warehouse.example", USER: "fixture", PASSWORD: "fixture" })) {
      env[`CONNECTIONS_WH_RETL_CLICKHOUSE_${key}`] = value;
      env[`${prefix}_WH_RETL_CLICKHOUSE_${key}`] = value;
    }
    env[`${prefix}_SHOP_WEBHOOK_SIGNING_SECRET`] = WEBHOOK_SECRET;
    env[`${prefix}_WH_RETL_POSTGRES_URL`] = whDb.url;
    env[`${prefix}_SHOP_DEMO_ACTION_API_KEY`] = "tok_secret_dyn_999";

    const patchDest = await t.call("PATCH", `/admin/v1/workspaces/${w.slug}/destinations/${w.dests["vip-webhook"]!}`, {
      admin: true,
      body: { event_filter: { when: 'properties.ltv_cents >= 10000 || event_name == "audience_exited"' } },
    });
    assert.equal(patchDest.status, 200, patchDest.text);
    assert.equal(patchDest.json.event_filter.when.op, "or");
  });

  after(async () => {
    await t.drop();
    await whDb.drop();
  });

  for (const driver of ["postgres", "clickhouse"]) it(`isolates RETL previews by workspace for ${driver} with the same ref`, async () => {
    const sent = outbound.length;
    const other = await seedWorkspace(t, { slug: `other-retl-${driver}` });
    const path = `/admin/v1/workspaces/${other.slug}/retl/syncs`;
    const created = await t.call("POST", path, { admin: true, body: {
      name: "preview", driver, connection_ref: "wh",
      query_sql: "SELECT customer_id FROM warehouse_customers", primary_key_column: "customer_id",
      column_mapping: { user_id: "customer_id" },
    } });
    assert.equal(created.status, 201, created.text);
    const preview = await t.call("POST", `${path}/${created.json.id}/run`, {
      admin: true, body: { dry_run: true, workspace_id: w.workspaceId },
    });
    assert.equal(outbound.length, sent);
    assert.equal(preview.status, 424);
    assert.equal(preview.json.error, "missing_credentials");
    assert.equal(preview.json.sample_changes, undefined);
  });

  it("exposes Action manifests on /destinations/catalog and resolves /dynamic-fields safely", async () => {
    const cat = await t.call("GET", "/admin/v1/destinations/catalog", { admin: true });
    assert.equal(cat.status, 200);
    const list = cat.json.destinations as { type: string; actions: { key: string; dynamic_fields: string[] }[] }[];
    const hook = list.find((d) => d.type === "webhook");
    assert.ok(hook && hook.actions.length === 1 && hook.actions[0]?.key === "deliver_events");
    const demo = list.find((d) => d.type === "demo_action");
    assert.ok(demo && demo.actions[0]?.dynamic_fields.includes("channel"));

    const dyn = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations/${w.dests["action-dest"]!}/dynamic-fields/notify/channel`, { admin: true });
    assert.equal(dyn.status, 200, dyn.text);
    assert.deepEqual(dyn.json.choices, [{ label: "#growth (tok)", value: "C_GROWTH" }]);
    assert.equal(dyn.text.includes("tok_secret_dyn_999"), false);

    const protoDyn = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations/${w.dests["action-dest"]!}/dynamic-fields/notify/constructor`, { admin: true });
    assert.equal(protoDyn.status, 400);
    assert.equal(protoDyn.text.includes("tok_secret_dyn_999"), false);

    const leakyDyn = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations/${w.dests["action-dest"]!}/dynamic-fields/notify/leaky`, { admin: true });
    assert.equal(leakyDyn.status, 200, leakyDyn.text);
    assert.equal(leakyDyn.text.includes("tok_secret_dyn_999"), false);
    assert.match(leakyDyn.json.choices[0].label, /\[redacted\]/);
    assert.match(leakyDyn.json.choices[0].value, /\[redacted\]/);
    assert.match(leakyDyn.json.choices[0].description, /\[redacted\]/);
  });

  it("runs dry_run preview, live Postgres SQL diff, update, exit tombstone, re-entry monotonic version, Filter AST, and consent gating", async () => {
    const badCreate = await t.call("POST", `/admin/v1/workspaces/${w.slug}/retl/syncs`, {
      admin: true,
      body: {
        name: "bad-sync",
        driver: "postgres",
        connection_ref: "wh",
        query_sql: "DELETE FROM warehouse_customers",
        primary_key_column: "customer_id",
      },
    });
    assert.equal(badCreate.status, 400);

    const created = await t.call("POST", `/admin/v1/workspaces/${w.slug}/retl/syncs`, {
      admin: true,
      body: {
        name: "vip-customers",
        enabled: true,
        driver: "postgres",
        connection_ref: "wh",
        query_sql: "SELECT customer_id, email, ltv_cents, tier, consent_scope FROM warehouse_customers ORDER BY customer_id; -- trailing SQL comment",
        primary_key_column: "customer_id",
        event_name: "identify",
        event_type: "identify",
        sync_mode: "diff",
        removed_event_name: "audience_exited",
        default_consent_scope: "analytics",
        column_mapping: {
          user_id: "customer_id",
          email: "email",
          consent_scope: "consent_scope",
          traits: { tier: "tier" },
          properties: { ltv_cents: "ltv_cents", tier: "tier" },
        },
      },
    });
    assert.equal(created.status, 201, created.text);
    const syncId = created.json.id as string;

    const preview = await t.call("POST", `/admin/v1/workspaces/${w.slug}/retl/syncs/${syncId}/run`, { admin: true, body: { dry_run: true } });
    assert.equal(preview.status, 200, preview.text);
    assert.equal(preview.json.dry_run, true);
    assert.equal(preview.json.added, 3);
    assert.equal(preview.json.events_emitted, 3);
    assert.equal(preview.json.sample_changes.length, 3);
    assert.equal((await t.deps.db.select().from(retlSyncState)).length, 0);
    assert.equal((await t.deps.db.select().from(events)).length, 0);

    const run1 = await t.call("POST", `/admin/v1/workspaces/${w.slug}/retl/syncs/${syncId}/run`, { admin: true, body: {} });
    assert.equal(run1.status, 200, run1.text);
    assert.equal(run1.json.added, 3);
    assert.equal(run1.json.events_accepted, 3);
    const stateRows = await t.deps.db.select().from(retlSyncState);
    assert.equal(stateRows.length, 3);
    assert.equal(JSON.stringify(stateRows).includes("vip1@example.com"), false, "retl_sync_state must never store raw PII");

    await runWorkerOnce(t.deps);
    assert.equal(outbound.length, 1);
    const ts = Math.floor(clock.getTime() / 1000);
    assert.deepEqual(verifyWebhookSignature(outbound[0]!.body, outbound[0]!.headers["x-archway-signature"], WEBHOOK_SECRET, { nowSec: ts }), { ok: true, timestampSec: ts });
    const batch1 = JSON.parse(outbound[0]!.body) as { events: { identity: { user_id: string }; traits?: { email?: string }; properties: { ltv_cents: number } }[] };
    assert.equal(batch1.events.length, 1);
    assert.equal(batch1.events[0]?.identity.user_id, "cust_vip_1");
    assert.equal(batch1.events[0]?.traits?.email, "vip1@example.com");

    outbound.length = 0;
    const run2 = await t.call("POST", `/admin/v1/workspaces/${w.slug}/retl/syncs/${syncId}/run`, { admin: true, body: {} });
    assert.equal(run2.status, 200);
    assert.equal(run2.json.unchanged, 3);
    assert.equal(run2.json.events_emitted, 0);

    await whDb.db.execute(sql`update warehouse_customers set ltv_cents = 35000 where customer_id = 'cust_vip_1'`);
    await whDb.db.execute(sql`delete from warehouse_customers where customer_id = 'cust_std_2'`);
    const run3 = await t.call("POST", `/admin/v1/workspaces/${w.slug}/retl/syncs/${syncId}/run`, { admin: true, body: {} });
    assert.equal(run3.status, 200, run3.text);
    assert.equal(run3.json.updated, 1);
    assert.equal(run3.json.removed, 1);
    assert.equal(run3.json.unchanged, 1);
    assert.equal(run3.json.events_accepted, 2);

    await runWorkerOnce(t.deps);
    assert.equal(outbound.length, 1);
    const batch3 = JSON.parse(outbound[0]!.body) as { events: { event_name: string; identity: { user_id: string }; properties: { retl_change?: string; ltv_cents?: number } }[] };
    assert.equal(batch3.events.length, 2);
    assert.ok(batch3.events.some((e) => e.identity.user_id === "cust_vip_1" && e.properties.ltv_cents === 35000 && e.properties.retl_change === "updated"));
    assert.ok(batch3.events.some((e) => e.event_name === "audience_exited" && e.identity.user_id === "cust_std_2" && e.properties.retl_change === "removed"));

    outbound.length = 0;
    await whDb.db.execute(sql`insert into warehouse_customers values ('cust_std_2', 'std2@example.com', 15000, 'vip', 'analytics')`);
    const run4 = await t.call("POST", `/admin/v1/workspaces/${w.slug}/retl/syncs/${syncId}/run`, { admin: true, body: {} });
    assert.equal(run4.status, 200, run4.text);
    assert.equal(run4.json.added, 1);
    assert.equal(run4.json.events_accepted, 1);

    await runWorkerOnce(t.deps);
    assert.equal(outbound.length, 1);
    const batch4 = JSON.parse(outbound[0]!.body) as { events: { event_id: string; identity: { user_id: string } }[] };
    assert.equal(batch4.events.length, 1);
    assert.ok(batch4.events[0]!.event_id.startsWith(`retl_${syncId}_`), `event_id must embed full sync UUID: ${batch4.events[0]!.event_id}`);
    assert.match(batch4.events[0]!.event_id, /_v3$/);
    assert.equal(batch4.events[0]!.identity.user_id, "cust_std_2");

    outbound.length = 0;
    await whDb.db.execute(sql`delete from warehouse_customers where customer_id = 'cust_den_3'`);
    const run5 = await t.call("POST", `/admin/v1/workspaces/${w.slug}/retl/syncs/${syncId}/run`, { admin: true, body: {} });
    assert.equal(run5.status, 200, run5.text);
    assert.equal(run5.json.removed, 1);
    assert.equal(run5.json.events_accepted, 1);
    await runWorkerOnce(t.deps);
    assert.equal(outbound.length, 0, "removal event for a denied row must remain consent-blocked and never inherit default_consent_scope");
    const deniedExitEvents = (await t.deps.db.select().from(events)).filter((e) => e.eventName === "audience_exited" && e.consentScope === "denied");
    assert.equal(deniedExitEvents.length, 1);

    const patched = await t.call("PATCH", `/admin/v1/workspaces/${w.slug}/retl/syncs/${syncId}`, { admin: true, body: { schedule_minutes: 15 } });
    assert.equal(patched.status, 200, patched.text);
    assert.equal(patched.json.schedule_minutes, 15);

    const eventsBeforeDelete = (await t.deps.db.select().from(events)).length;
    const del = await t.call("DELETE", `/admin/v1/workspaces/${w.slug}/retl/syncs/${syncId}`, { admin: true });
    assert.equal(del.status, 200, del.text);
    assert.equal((await t.deps.db.select().from(events)).length, eventsBeforeDelete, "deleting a sync must preserve historical event audit trail");
  });

  it("Filter AST never sees unconsented traits because applyConsentGate runs before wantsEvent", async () => {
    const dest = await t.call("POST", `/admin/v1/workspaces/${w.slug}/destinations`, {
      admin: true,
      body: {
        type: "webhook",
        name: "email-filter-hook",
        enabled: true,
        credential_ref: "shop",
        config: { url: "https://hooks.example.com/email-filter" },
        event_filter: { when: 'traits.email contains "@example.com"' },
      },
    });
    assert.equal(dest.status, 201, dest.text);

    // The answer is the same whether the email would match or not, so it says nothing about the email.
    for (const [i, email] of ["secret@example.com", "secret@example.org"].entries()) {
      const r = await t.call("POST", "/v1/track", {
        key: w.writeKey,
        body: {
          event_id: `evt_unconsented_filter_${i + 1}`,
          event_name: "page_view",
          occurred_at: clock.toISOString(),
          identity: { instance_id: "cid_f1" },
          traits: { email },
          consent: { scope: "denied" },
        },
      });
      assert.equal(r.status, 202, r.text);
      assert.equal(r.json.results[0].routed[dest.json.id], "blocked_consent");
    }
  });

  it("withdraws a paused collector delivery when the warehouse supplies an explicit denial", async () => {
    const workspace = await seedWorkspace(t, { slug: "retl-paused" });
    env[`CONNECTIONS_WS_${workspace.workspaceId.toUpperCase().replaceAll("-", "_")}_WH_RETL_POSTGRES_URL`] = whDb.url;
    const admin = `/admin/v1/workspaces/${workspace.slug}`;
    const destination = await t.call("POST", admin + "/destinations", { admin: true, body: {
      type: "segment", name: "paused", enabled: true, credential_ref: "test",
      event_filter: { source_ids: [workspace.httpSourceId] }, config: { targets: ["Klaviyo"] },
    } });
    assert.equal(destination.status, 201, destination.text);
    const sent = await t.call("POST", "/v1/t", { key: workspace.writeKey, body: {
      messageId: "warehouse_prior", event: "Started", userId: "retl_user", consent: { scope: "marketing" },
      timestamp: new Date(clock.getTime() - 60_000).toISOString(),
    } });
    assert.equal(sent.json.results[0].routed[destination.json.id], "pending");
    assert.equal((await t.call("PATCH", admin + "/destinations/" + destination.json.id,
      { admin: true, body: { enabled: false } })).status, 200);
    const sync = await t.call("POST", admin + "/retl/syncs", { admin: true, body: {
      name: "withdrawals", driver: "postgres", connection_ref: "wh",
      query_sql: "SELECT 'retl_user' AS customer_id, 'denied' AS consent_scope",
      primary_key_column: "customer_id", event_name: "withdrawn", event_type: "track",
      column_mapping: { user_id: "customer_id", consent_scope: "consent_scope" },
    } });
    assert.equal(sync.status, 201, sync.text);
    const run = await t.call("POST", admin + "/retl/syncs/" + sync.json.id + "/run", { admin: true, body: {} });
    assert.equal(run.json.events_accepted, 1, run.text);
    const [row] = await t.db.select().from(deliveries).where(eq(deliveries.destinationId, destination.json.id));
    assert.equal(row?.status, "blocked_consent");
  });

  it("enforces the workspace plan on real Postgres syncs and retries contract-blocked changes", async () => {
    const workspace = await seedWorkspace(t, { slug: "retl-contracts", scope: "marketing" });
    env[`CONNECTIONS_WS_${workspace.workspaceId.toUpperCase().replaceAll("-", "_")}_WH_RETL_POSTGRES_URL`] = whDb.url;
    const admin = `/admin/v1/workspaces/${workspace.slug}`;
    const plan = {
      name: "warehouse-contract",
      enforcement_mode: "quarantine",
      rules: { allow_unlisted_events: false, events: { custom_warehouse_change: {
        strip_unknown_properties: true,
        properties: { tier: { type: "string", required: true, enum: ["vip"] } },
      } } },
    };
    assert.equal((await t.call("PUT", admin + "/tracking-plans", { admin: true, body: plan })).status, 200);
    const created = await t.call("POST", admin + "/retl/syncs", { admin: true, body: {
      name: "contract-sync",
      driver: "postgres",
      connection_ref: "wh",
      query_sql: "SELECT customer_id, CASE WHEN customer_id = 'cust_vip_1' THEN 'vip' ELSE 'standard' END AS tier, email FROM warehouse_customers WHERE customer_id IN ('cust_vip_1', 'cust_std_2')",
      primary_key_column: "customer_id",
      event_name: "custom_warehouse_change",
      event_type: "track",
      default_consent_scope: "marketing",
      column_mapping: { user_id: "customer_id", properties: { tier: "tier", private_hint: "email" } },
    } });
    assert.equal(created.status, 201, created.text);
    const syncId = created.json.id as string;
    const [sync] = await t.db.select().from(retlSyncs).where(eq(retlSyncs.id, syncId));
    assert.ok(sync);
    const run = async () => t.call("POST", admin + `/retl/syncs/${syncId}/run`, { admin: true, body: {} });
    const first = await run();
    assert.equal(first.status, 200, first.text);
    assert.equal(first.json.events_emitted, 2);
    assert.equal(first.json.events_accepted, 1);
    assert.equal(first.json.events_rejected, 1);
    const stored = await t.db.select().from(events).where(eq(events.sourceId, sync.sourceId));
    assert.deepEqual(stored.map((row) => row.payload.properties), [{ tier: "vip" }]);
    const states = await t.db.select().from(retlSyncState).where(eq(retlSyncState.syncId, syncId));
    assert.deepEqual(states.map((state) => state.rowKey), ["cust_vip_1"]);
    const telemetry = await t.call("GET", admin + "/tracking-plans/violations", { admin: true });
    assert.equal(telemetry.json.violations.filter((row: { action_taken: string }) => row.action_taken === "quarantined").length, 2);

    assert.equal((await t.call("PUT", admin + "/tracking-plans", { admin: true, body: { ...plan, status: "disabled" } })).status, 200);
    const second = await run();
    assert.equal(second.status, 200, second.text);
    assert.equal(second.json.events_accepted, 1);
    assert.equal(second.json.events_rejected, 0);
    assert.equal(second.json.unchanged, 1);
  });

  it("preserves configured user_id, instance_id, and group_id mappings on track-sync removals without storing PII", async () => {
    await whDb.db.execute(sql`
      create table warehouse_memberships (
        row_pk text primary key,
        ext_user_id text not null,
        anon_id text not null,
        org_id text not null,
        email text not null,
        consent_scope text not null
      )
    `);
    await whDb.db.execute(sql`
      insert into warehouse_memberships values
        ('row_1', 'ext_u_1', 'cid_anon_1', 'org_acme', 'alice@example.com', 'marketing'),
        ('row_2', 'ext_u_2', 'cid_anon_2', 'org_beta', 'bob@example.com', 'denied')
    `);

    const created = await t.call("POST", `/admin/v1/workspaces/${w.slug}/retl/syncs`, {
      admin: true,
      body: {
        name: "membership-diff",
        enabled: true,
        driver: "postgres",
        connection_ref: "wh",
        query_sql: "SELECT row_pk, ext_user_id, anon_id, org_id, email, consent_scope FROM warehouse_memberships",
        primary_key_column: "row_pk",
        event_name: "segment_entered",
        event_type: "track",
        sync_mode: "diff",
        removed_event_name: "segment_exited",
        default_consent_scope: "unknown",
        column_mapping: {
          user_id: "ext_user_id",
          instance_id: "anon_id",
          group_id: "org_id",
          email: "email",
          consent_scope: "consent_scope",
        },
      },
    });
    assert.equal(created.status, 201, created.text);
    const syncId = created.json.id as string;

    const r1 = await t.call("POST", `/admin/v1/workspaces/${w.slug}/retl/syncs/${syncId}/run`, { admin: true, body: {} });
    assert.equal(r1.status, 200, r1.text);

    const states = await t.deps.db.select().from(retlSyncState).where(eq(retlSyncState.syncId, syncId));
    assert.equal(JSON.stringify(states).includes("alice@example.com"), false);
    assert.equal(JSON.stringify(states).includes("bob@example.com"), false);
    const deniedState = states.find((s) => s.rowKey === "row_2");
    assert.deepEqual(deniedState?.lastIdentity, {});

    await whDb.db.execute(sql`delete from warehouse_memberships`);
    const r2 = await t.call("POST", `/admin/v1/workspaces/${w.slug}/retl/syncs/${syncId}/run`, { admin: true, body: {} });
    assert.equal(r2.status, 200, r2.text);
    assert.equal(r2.json.removed, 2);

    const exitEvents = (await t.deps.db.select().from(events)).filter((e) => e.eventName === "segment_exited");
    assert.equal(exitEvents.length, 2);
    const marketingExit = exitEvents.find((e) => e.consentScope === "marketing");
    assert.ok(marketingExit);
    const payload = marketingExit.payload as { identity: { user_id?: string; instance_id?: string }; properties: { group_id?: string } };
    assert.equal(payload.identity.user_id, "ext_u_1");
    assert.equal(payload.identity.instance_id, "cid_anon_1");
    assert.equal(payload.properties.group_id, "org_acme");

    const deniedExit = exitEvents.find((e) => e.consentScope === "denied");
    assert.ok(deniedExit);
    const deniedPayload = deniedExit.payload as { identity: { user_id?: string | null; instance_id?: string | null }; properties: { group_id?: string } };
    assert.equal(deniedPayload.identity.user_id, null);
    assert.equal(deniedPayload.identity.instance_id, null);
    assert.equal(deniedPayload.properties.group_id, undefined);
  });

  it("aborts cleanly when a sync lease is superseded mid-run and keeps chunk events and diff state atomic", async () => {
    const created = await t.call("POST", `/admin/v1/workspaces/${w.slug}/retl/syncs`, {
      admin: true,
      body: {
        name: "lease-guard-sync",
        enabled: true,
        driver: "postgres",
        connection_ref: "wh",
        query_sql: "SELECT 1 AS customer_id",
        primary_key_column: "customer_id",
        event_name: "identify",
        event_type: "identify",
        sync_mode: "upsert",
        default_consent_scope: "analytics",
      },
    });
    assert.equal(created.status, 201, created.text);
    const syncId = created.json.id as string;
    const [syncRow] = await t.deps.db.select().from(retlSyncs).where(eq(retlSyncs.id, syncId));
    assert.ok(syncRow);

    const newerToken = "00000000-0000-4000-8000-000000000099";
    await assert.rejects(
      () =>
        runRetlSync(t.deps, syncId, {
          driver: {
            async query() {
              await t.deps.db
                .update(retlSyncs)
                .set({ runningToken: newerToken, runningUntil: new Date(clock.getTime() + 600_000) })
                .where(eq(retlSyncs.id, syncId));
              return [{ customer_id: "stale_cust_1" }];
            },
          },
        }),
      /lease expired/,
    );

    const staleEvents = await t.deps.db.select().from(events).where(eq(events.sourceId, syncRow.sourceId));
    const staleState = await t.deps.db.select().from(retlSyncState).where(eq(retlSyncState.syncId, syncId));
    assert.equal(staleEvents.length, 0, "stale runner must commit zero events");
    assert.equal(staleState.length, 0, "stale runner must commit zero diff state rows");
    const [afterSync] = await t.deps.db.select().from(retlSyncs).where(eq(retlSyncs.id, syncId));
    assert.equal(afterSync?.runningToken, newerToken, "stale runner must not clobber newer claimant's lease token");

    await t.deps.db.update(retlSyncs).set({ runningToken: null, runningUntil: null }).where(eq(retlSyncs.id, syncId));
    const bulkRows = Array.from({ length: 125 }, (_, i) => ({ customer_id: `bulk_u_${i}` }));
    const okRun = await runRetlSync(t.deps, syncId, { driver: { async query() { return bulkRows; } } });
    assert.equal(okRun.added, 125);
    assert.equal(okRun.events_accepted, 125);
    const bulkEvents = await t.deps.db.select().from(events).where(eq(events.sourceId, syncRow.sourceId));
    const bulkState = await t.deps.db.select().from(retlSyncState).where(eq(retlSyncState.syncId, syncId));
    assert.equal(bulkEvents.length, 125);
    assert.equal(bulkState.length, 125);
  });

  it("batches Reverse ETL sync chunks with CDP enabled to project profiles, identities, endpoints, and state in bounded SQL", async () => {
    const cdpApp = await createTestApp({ cdpEnabled: true, now: () => clock });
    try {
      const cdpWs = await seedWorkspace(cdpApp, { slug: "retl-cdp-batch", scope: "marketing" });
      const created = await cdpApp.call("POST", `/admin/v1/workspaces/${cdpWs.slug}/retl/syncs`, {
        admin: true,
        body: {
          name: "cdp-200-batch",
          enabled: true,
          driver: "postgres",
          connection_ref: "wh",
          query_sql: "SELECT 1 AS customer_id",
          primary_key_column: "customer_id",
          event_name: "identify",
          event_type: "identify",
          sync_mode: "upsert",
          default_consent_scope: "marketing",
          column_mapping: {
            user_id: "customer_id",
            email: "email",
            phone: "phone",
            first_name: "first_name",
            traits: { tier: "tier" },
          },
        },
      });
      assert.equal(created.status, 201, created.text);
      const syncId = created.json.id as string;

      const rows200 = Array.from({ length: 200 }, (_, i) => ({
        customer_id: `retl_u_${i}`,
        email: `retl${i}@example.test`,
        phone: `+1555111${String(i).padStart(4, "0")}`,
        first_name: `First${i}`,
        tier: i % 2 === 0 ? "vip" : "member",
      }));

      const counter = countPoolSql(cdpApp.db.$client);
      try {
        const res1 = await runRetlSync(cdpApp.deps, syncId, { driver: { async query() { return rows200; } } });
        assert.equal(res1.added, 200);
        assert.equal(res1.events_accepted, 200);
        assert.equal(res1.events_rejected, 0);
        assert.ok(counter.count <= 60, `200-row CDP rETL sync expected <=60 SQL queries across 2 chunks, got ${counter.count}`);

        const counts = await cdpApp.db.execute<{ profiles: number; identities: number; endpoints: number; cdp_events: number; sync_state: number }>(sql`
          SELECT
            (SELECT count(*)::int FROM cdp_profiles WHERE workspace_id = ${cdpWs.workspaceId}::uuid) AS profiles,
            (SELECT count(*)::int FROM cdp_identities WHERE workspace_id = ${cdpWs.workspaceId}::uuid) AS identities,
            (SELECT count(*)::int FROM cdp_channel_endpoints WHERE workspace_id = ${cdpWs.workspaceId}::uuid) AS endpoints,
            (SELECT count(*)::int FROM cdp_events WHERE workspace_id = ${cdpWs.workspaceId}::uuid) AS cdp_events,
            (SELECT count(*)::int FROM retl_sync_state WHERE sync_id = ${syncId}::uuid) AS sync_state`);
        assert.deepEqual(counts.rows[0], { profiles: 200, identities: 600, endpoints: 400, cdp_events: 200, sync_state: 200 });

        const updatedRows = rows200.map((r, i) => (i < 100 ? { ...r, first_name: `Updated${i}` } : r));
        counter.reset();
        const res2 = await runRetlSync(cdpApp.deps, syncId, { driver: { async query() { return updatedRows; } } });
        assert.equal(res2.updated, 100);
        assert.equal(res2.unchanged, 100);
        assert.equal(res2.events_accepted, 100);
        assert.ok(counter.count <= 40, `100-row update CDP rETL sync expected <=40 SQL queries, got ${counter.count}`);

        const sampleAttr = await cdpApp.db.execute<{ attributes: Record<string, unknown> }>(sql`
          SELECT p.attributes FROM cdp_profiles p JOIN cdp_identities i USING (workspace_id, profile_id)
          WHERE i.workspace_id = ${cdpWs.workspaceId}::uuid AND i.id_type = 'customer_id' AND i.id_value_norm = 'retl_u_0'`);
        assert.deepEqual(sampleAttr.rows[0]?.attributes, { first_name: "Updated0", tier: "vip" });
      } finally {
        counter.restore();
      }
    } finally {
      await cdpApp.drop();
    }
  });
});
