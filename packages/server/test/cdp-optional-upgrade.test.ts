import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { it } from "node:test";
import { CDP_OPTIONAL_SQL } from "@archwayai/connections-cdp";
import { createDb, runCdpMigrations } from "../src/db/client.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { errorFacts } from "../src/safe-error.ts";
import { createTestApp, createTestDb, seedWorkspace } from "./helpers.ts";

it("keeps a fresh grant effective after an invalidated scheduled grant's date", async ctx => {
  let now = new Date("2026-01-01T00:00:00Z");
  const t = await createTestApp({ cdpEnabled: true, now: () => now });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const profile = randomUUID();
  const base = `/admin/v1/workspaces/${w.slug}/cdp/profiles`;
  const path = base + "/" + profile;
  const recipient = async () => {
    const response = await t.call("GET", path + "/recipient", { admin: true });
    assert.equal(response.status, 200);
    return response.json;
  };
  const created = await t.call("POST", base, { admin: true, body: {
    profile_id: profile, email: "scheduled@example.test", instance_id: "shared_device",
    consent: [{ channel: "email", status: "subscribed", effective_at: "2026-02-01T00:00:00Z" }],
  } });
  assert.equal(created.status, 201);
  const split = await t.call("POST", path + "/split", { admin: true, body: {
    id_type: "instance_id", id_value_norm: "shared_device", reason: "Shared device",
  } });
  assert.equal(split.status, 200);
  assert.equal((await recipient()).suppressed, true);
  assert.equal((await t.call("PATCH", path, { admin: true, body: { suppressed: false } })).status, 200);
  assert.equal((await recipient()).has_marketing_consent, false);

  now = new Date("2026-01-15T00:00:00Z");
  const grant = await t.call("POST", path + "/consent", { admin: true, body: { channel: "email", status: "subscribed" } });
  assert.equal(grant.status, 201);
  assert.equal((await recipient()).has_marketing_consent, true);
  now = new Date("2026-02-02T00:00:00Z");
  const later = await recipient();
  assert.equal(later.consent_status, "subscribed");
  assert.equal(later.has_marketing_consent, true);
  const audit = await t.db.$client.query(`SELECT l.status, g.audit_id FROM cdp_consent_ledger l
    JOIN cdp_split_grants g USING (consent_id) WHERE l.profile_id = $1`, [profile]);
  assert.deepEqual(audit.rows, [{ status: "subscribed", audit_id: split.json.audit_id }]);
  const effective = await t.db.$client.query("SELECT status FROM cdp_effective_consent WHERE profile_id = $1", [profile]);
  assert.deepEqual(effective.rows, [{ status: "subscribed" }]);
});

it("adopts an unjournaled CDP install without rerunning the identity backfill on concurrent restarts", async ctx => {
  const t = await createTestDb();
  ctx.after(() => t.drop());
  const pool = t.db.$client;
  await pool.query(CDP_OPTIONAL_SQL);
  await pool.query(readFileSync(new URL("../migrations/cdp/0011_cdp_v1_1a_composable_core.sql", import.meta.url), "utf8"));
  // A statement trigger fires even when the backfill would find only conflicting keys or an empty table.
  await pool.query(`
    CREATE TABLE backfill_attempts (at_time timestamptz DEFAULT now());
    CREATE FUNCTION count_backfills() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      INSERT INTO backfill_attempts DEFAULT VALUES;
      RETURN NULL;
    END $$;
    CREATE TRIGGER count_backfills BEFORE INSERT ON cdp_identity_edges
      FOR EACH STATEMENT EXECUTE FUNCTION count_backfills();
  `);
  await Promise.all([runCdpMigrations(t.db), runCdpMigrations(t.db)]);
  await runCdpMigrations(t.db);
  assert.equal((await pool.query("SELECT * FROM backfill_attempts")).rowCount, 0);
});

it("rolls back a failed migration claim and retries the legacy identity backfill", async ctx => {
  const t = await createTestDb();
  ctx.after(() => t.drop());
  const pool = t.db.$client;
  await pool.query(CDP_OPTIONAL_SQL);
  // Legacy identities lack the workspace foreign key that the new graph enforces.
  const workspace = randomUUID();
  const profile = randomUUID();
  await pool.query(`INSERT INTO cdp_identities(workspace_id,profile_id,id_type,id_value_norm,priority)
    VALUES ($1,$2,'instance_id','legacy',40)`, [workspace, profile]);
  await assert.rejects(runCdpMigrations(t.db), err => errorFacts(err).cause_code === "23503");
  assert.equal((await pool.query("SELECT to_regclass('cdp_identity_edges') AS edges")).rows[0].edges, null);
  await pool.query("INSERT INTO workspaces(id,slug,name) VALUES ($1,'legacy','Legacy')", [workspace]);
  await Promise.all([runCdpMigrations(t.db), runCdpMigrations(t.db)]);
  assert.deepEqual((await pool.query("SELECT profile_id FROM cdp_identity_edges")).rows, [{ profile_id: profile }]);
  assert.deepEqual((await pool.query("SELECT left(name,4) AS version FROM cdp_schema_migrations ORDER BY name")).rows,
    [{ version: "0011" }, { version: "0012" }, { version: "0013" }, { version: "0014" }, { version: "0027" }, { version: "0028" }, { version: "0029" }, { version: "0031" }, { version: "0038" }, { version: "0051" }, { version: "0052" }]);
});

it("skips baseline index and companion table DDL on restart with concurrent traffic", async ctx => {
  const t = await createTestDb({ cdpEnabled: true });
  ctx.after(() => t.drop());
  const reader = await t.db.$client.connect();
  const restart = createDb(t.url, { max: 1 });
  try {
    await reader.query("BEGIN");
    // Block a repeated baseline CREATE INDEX as well as companion ALTER TABLE statements.
    await reader.query("LOCK TABLE cdp_identities IN ROW EXCLUSIVE MODE");
    await reader.query("SELECT 1 FROM cdp_profiles LIMIT 1");
    await restart.pool.query("SET lock_timeout = '500ms'");
    await runCdpMigrations(restart.db);
  } finally {
    await reader.query("ROLLBACK");
    reader.release();
    await restart.pool.end();
  }
});

it("does not reuse a split's invalidated raw grant for inbox telemetry after clearing suppression", async ctx => {
  let now = new Date("2026-01-01T00:00:00Z");
  const t = await createTestApp({ cdpEnabled: true, now: () => now });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const profile = randomUUID();
  const base = `/admin/v1/workspaces/${w.slug}/cdp`;
  const grant = async (identity: Record<string, string>) => {
    const r = await t.call("POST", "/v1/consent", {
      key: w.writeKey,
      body: { event_id: randomUUID(), identity, occurred_at: now.toISOString(), consent: { scope: "marketing" } },
    });
    assert.equal(r.status, 202, r.text);
  };
  await grant({ user_id: profile, instance_id: "tablet" });
  await grant({ instance_id: "tablet" });
  const split = await t.call("POST", base + "/profiles/" + profile + "/split", { admin: true, body: {
    id_type: "instance_id", id_value_norm: "tablet", reason: "shared device",
  } });
  assert.equal(split.status, 200, split.text);
  const deliver = async (id: string) => {
    const r = await t.call("POST", base + "/in-app/messages", { admin: true, body: {
      profile_id: id, source_module: "campaigns", payload: { title: "Hello" },
    } });
    assert.equal(r.status, 201, r.text);
    const result = await t.db.$client.query("SELECT payload->'identity'->>'user_id' AS uid FROM events WHERE event_id=$1",
      ["inapp_message_delivered_" + r.json.message_id]);
    assert.equal(result.rowCount, 1);
    return result.rows[0].uid;
  };
  for (const id of [profile, split.json.split_profile_id]) {
    assert.equal((await t.call("PATCH", base + "/profiles/" + id, { admin: true, body: { suppressed: false } })).status, 200);
    assert.equal(await deliver(id), null);
  }
  now = new Date(now.getTime() + 60_000);
  await grant({ user_id: profile });
  assert.equal(await deliver(profile), profile);
  assert.equal(await deliver(split.json.split_profile_id), null);

  // The tablet-only raw grant outlives the original owner's ledger.
  await erasePerson(t.deps, w.workspaceId, { user_id: profile });
  assert.equal((await t.db.$client.query("SELECT 1 FROM events WHERE event_name='consent_updated'")).rowCount, 1);
  assert.equal(await deliver(split.json.split_profile_id), null);
});
