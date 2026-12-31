// Run on a disposable PostgreSQL cluster with three trusted, dependency-ready source trees.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { ADAPTERS } from "@archwayai/connections-destinations";

const admin = URL.parse(process.env.TEST_DATABASE_ADMIN_URL);
assert.ok(admin?.hostname === "127.0.0.1" && !admin.password && !admin.search && admin.pathname === "/postgres" && !process.env.TEST_DB_PREFIX,
  "Use a disposable local PostgreSQL test cluster with no password");
const roots = process.argv.slice(2);
assert.equal(roots.length, 3, "Pass the private, upstream and proposed checkouts, in that order.");
const [previous, upstream, next] = roots.map(root => file => import(resolve(root, "packages/server", file)));
const { createTestApp, createTestDb } = await next("test/helpers.ts");
const { createApp } = await next("src/app.ts");
const { createDb, runCdpMigrations, runStartupMigrations } = await next("src/db/client.ts");
const command = promisify(execFile);
const folder = resolve(roots[2], "packages/server/migrations");
const journal = JSON.parse(await readFile(resolve(folder, "meta/_journal.json"), "utf8"));
const attribution = journal.entries.find(entry => entry.tag === "0031_attribution_links_key");
assert.ok(attribution, "The target must include the upstream attribution migration.");
const stop = journal.entries.find(entry => entry.tag === "0041_retl_warehouse_stop");
assert.ok(stop, "The target must store warehouse cancellation receipts.");
const mappings = journal.entries.find(entry => entry.tag === "0042_retl_profile_mapping_drafts");
assert.ok(mappings, "The target must support reviewed profile mappings.");
const withdrawal = journal.entries.find(entry => entry.tag === "0043_retl_draft_withdrawal");
assert.ok(withdrawal, "The target must distinguish withdrawn drafts from reviewer decisions.");
const queries = journal.entries.find(entry => entry.tag === "0044_retl_query_drafts");
assert.ok(queries, "The target must support reviewed model SQL.");
const sourceJournal = JSON.parse(await readFile(resolve(roots[0], "packages/server/migrations/meta/_journal.json"), "utf8"));
const hasReceipts = sourceJournal.entries.some(entry => entry.tag === stop.tag);
const hasMappings = sourceJournal.entries.some(entry => entry.tag === mappings.tag);
const hasWithdrawal = sourceJournal.entries.some(entry => entry.tag === withdrawal.tag);
const hasQueries = sourceJournal.entries.some(entry => entry.tag === queries.tag);
const expected = await Promise.all(journal.entries.map(async entry => ({
  created_at: String(entry.when),
  hash: createHash("sha256").update(await readFile(resolve(folder, entry.tag + ".sql"))).digest("hex"),
})));
const history = async pool => (await pool.query("select created_at, hash from drizzle.__drizzle_migrations order by id")).rows;

async function state(pool) {
  const { rows } = await pool.query(`
    SELECT quote_ident(relname) AS name FROM pg_class
    WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p')
      AND NOT relispartition AND relname <> 'cdp_schema_migrations'
    ORDER BY relname`);
  const result = {};
  for (const { name } of rows) {
    // Supply only missing columns on legacy rows. A restored value always takes precedence.
    let row = "to_jsonb(t)";
    if (name === "retl_sync_runs") row = `'{"warehouse_stop":null}'::jsonb || to_jsonb(t)`;
    if (name === "retl_sync_drafts") {
      row = `'{"mapping_field":null,"before_column":null,"proposed_column":null,
        "before_query_sql":null,"proposed_query_sql":null,"query_digest":null,"query_rows":null,"query_changed":null,"query_held":null}'::jsonb || to_jsonb(t)`;
    }
    const records = await pool.query(`SELECT (${row})::text AS record FROM public.${name} t ORDER BY (${row})::text COLLATE "C"`);
    const hash = createHash("sha256");
    for (const { record } of records.rows) hash.update(record + "\n");
    result[name] = { rows: records.rowCount, digest: hash.digest("hex") };
  }
  return result;
}

async function copyBusinessData(source, target) {
  assert.notEqual(source.url, target.url);
  const { stdout } = await command("pg_dump", [
    "--format=custom", "--no-password", "--data-only", "--schema=public", "--exclude-table=public.cdp_schema_migrations",
    "--no-owner", "--no-acl", source.url,
  ], { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 });
  const restore = command("pg_restore", ["--no-password", "--single-transaction", "--exit-on-error", "--dbname", target.url]);
  restore.child.stdin.end(stdout);
  await restore;
}

async function scopeDefinitions(pool) {
  const { rows } = await pool.query(`
    SELECT proname, pg_get_functiondef(oid) AS definition FROM pg_proc
    WHERE pronamespace = 'public'::regnamespace AND (proname LIKE 'archway_lookup_%'
      OR proname IN ('archway_workspace_id','archway_is_system_scope','archway_list_workspaces','archway_create_workspace'))
    ORDER BY proname
  `);
  assert.equal(rows.length, 11);
  return rows;
}

const reference = await createTestDb();
let expectedDefinitions;
try {
  expectedDefinitions = await scopeDefinitions(reference.pool);
} finally {
  await reference.drop();
}

async function verify(pool, cdp) {
  assert.deepEqual(await history(pool), expected);
  assert.deepEqual(await scopeDefinitions(pool), expectedDefinitions);
  const index = await pool.query(`
    SELECT indisvalid, indisready, pg_get_indexdef(indexrelid) AS definition
    FROM pg_index WHERE indexrelid = 'public.attribution_links_key_ix'::regclass
      AND indrelid = 'public.attribution_links'::regclass`);
  assert.equal(index.rowCount, 1);
  assert.ok(index.rows[0].indisvalid && index.rows[0].indisready);
  assert.match(index.rows[0].definition, /USING btree \(workspace_id, key_hash\)$/);
  const bindings = await pool.query(`
    SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace
      AND relname IN ('retl_sync_retirements', 'cdp_klaviyo_test_jobs') AND relrowsecurity AND relforcerowsecurity`);
  assert.equal(bindings.rowCount, cdp ? 2 : 1);
  const optional = await pool.query("SELECT to_regclass('public.cdp_custom_object_types') IS NOT NULL AS enabled");
  assert.equal(optional.rows[0].enabled, cdp);
  if (cdp) {
    const steps = await pool.query(`SELECT name FROM cdp_schema_migrations
      WHERE name IN ('0031_cdp_object_feeds.sql', '0038_cdp_klaviyo_test_jobs.sql') ORDER BY name`);
    assert.deepEqual(steps.rows.map(row => row.name), ["0031_cdp_object_feeds.sql", "0038_cdp_klaviyo_test_jobs.sql"]);
  }
}

async function restart(url, cdp) {
  const client = createDb(url);
  try {
    const roles = await client.pool.query("SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user");
    assert.deepEqual(roles.rows, [{ rolsuper: false, rolbypassrls: false }]);
    await runStartupMigrations(client.db, cdp);
    await verify(client.pool, cdp);
  } finally {
    await client.pool.end();
  }
}

for (const cdp of [false, true]) {
  const mode = cdp ? "CDP" : "core";
  test(mode + " starts empty and upgrades an upstream workspace twice", async ctx => {
    const fresh = await createTestApp({ cdpEnabled: cdp });
    ctx.after(() => fresh.drop());
    await verify(fresh.pool, cdp);
    const earlier = await upstream("test/helpers.ts");
    const app = await earlier.createTestApp({ cdpEnabled: cdp });
    ctx.after(() => app.drop());
    const { workspaceId } = await earlier.seedWorkspace(app);
    await restart(app.runtimeUrl, cdp);
    const first = await state(app.pool);
    await restart(app.runtimeUrl, cdp);
    assert.deepEqual(await state(app.pool), first);
    assert.deepEqual((await app.pool.query("select id from workspaces")).rows, [{ id: workspaceId }]);
  });

  test(mode + " restores a private workspace to a fresh target without importing its migration history", async ctx => {
    const { setup } = await previous("test/retl-studio-fixture.ts");
    const { t: source, id, workspaceId, call, sync, server, base, seed } = await setup(ctx);
    const paused = await call("author", "/klaviyo", { action: "pause", id, revision: (await sync()).klaviyo_test_revision });
    assert.equal(paused.status, 200);
    const path = "/syncs/" + id + "/retirement";
    const review = await call("author", path);
    assert.equal(review.status, 200);
    const deleted = await server().request(base + path, {
      method: "DELETE", headers: { authorization: "Bearer author", "content-type": "application/json" },
      body: JSON.stringify({ revision: review.json.revision, confirm: true }),
    });
    assert.equal(deleted.status, 200);
    const receipt = await deleted.json();
    const replacement = await seed("First");
    if (hasMappings) {
      await source.pool.query(`UPDATE retl_syncs SET query_sql = 'SELECT id, email, scope, given_name FROM private_profiles',
        column_mapping = column_mapping || '{"first_name":"given_name"}'::jsonb WHERE id = $1`, [replacement]);
    }
    const drafts = "/syncs/" + replacement + "/drafts";
    const [current] = (await call("author", "/syncs")).json;
    const revisedSql = "SELECT id, email, scope, nickname AS given_name FROM private_profiles";
    const proposal = hasQueries ? { query_sql: revisedSql }
      : hasMappings ? { mapping_change: { field: "first_name", column: null } } : { schedule_minutes: 60 };
    let instance;
    if (hasQueries) {
      const { createTestDb } = await previous("test/helpers.ts");
      const warehouse = await createTestDb();
      ctx.after(() => warehouse.drop());
      await warehouse.runtimePool.query(`CREATE TABLE private_profiles (id text, email text, scope text, given_name text, nickname text);
        INSERT INTO private_profiles VALUES ('private_customer', 'a@example.test', 'marketing', 'Ada', 'A')`);
      const key = "CONNECTIONS_WS_" + workspaceId.toUpperCase().replaceAll("-", "_") + "_TEST_WAREHOUSE_RETL_POSTGRES_URL";
      instance = server(false, { ...source.deps, credentials: new EnvCredentialSource({ [key]: warehouse.runtimeUrl }) });
    }
    let withdrawnDraft;
    if (hasWithdrawal) {
      const prior = await call("author", drafts, { revision: current.klaviyo_test_revision, schedule_minutes: 30 });
      assert.equal(prior.status, 200);
      assert.equal(prior.json.can_withdraw, true);
      const path = drafts + "/" + prior.json.id;
      const { draft_version, resource_version } = prior.json;
      const closed = await call("author", path + "/withdraw", { draft_version, resource_version });
      assert.equal(closed.status, 200);
      assert.equal(closed.json.status, "withdrawn");
      const read = await call("viewer", path);
      assert.equal(read.status, 200);
      withdrawnDraft = { path, record: read.json };
    }
    const submitted = await call("author", drafts, { revision: current.klaviyo_test_revision, ...proposal }, instance);
    assert.equal(submitted.status, 200);
    const detail = drafts + "/" + submitted.json.id;
    const originalDraft = await call("viewer", detail);
    assert.equal(originalDraft.status, 200);
    assert.equal(originalDraft.json.status, "pending");
    assert.equal(originalDraft.json.stale, false);
    const runId = randomUUID();
    await source.pool.query(`insert into retl_sync_runs
      (id, workspace_id, sync_id, lease_token, status, trigger, started_at, finished_at)
      values ($1, $2, $3, $4, 'cancelled', 'manual', now(), now())`, [runId, workspaceId, replacement, randomUUID()]);
    if (hasReceipts) {
      await source.pool.query("update retl_sync_runs set warehouse_stop = 'stopped' where id = $1", [runId]);
    }
    const { recordWithdrawal } = await previous("src/consent-withdrawal.ts");
    const { inTransaction } = await previous("src/deps.ts");
    const { erasePerson } = await previous("src/lifecycle.ts");
    const withdrawn = ["uid:withdrawn"];
    const effective = new Date("2026-10-12T12:00:00Z");
    const oldDb = await previous("src/db/client.ts");
    await oldDb.runWithWorkspaceScope(workspaceId, () => inTransaction(source.deps,
      tx => recordWithdrawal(tx, workspaceId, withdrawn, "denied", effective, [])));
    await erasePerson(source.deps, workspaceId, { user_id: "erased" });
    const target = await createTestApp({ adapters: ADAPTERS });
    ctx.after(() => target.drop());
    assert.deepEqual(await scopeDefinitions(target.pool), expectedDefinitions);
    if (cdp) {
      const sourceClient = createDb(source.runtimeUrl);
      try {
        await runCdpMigrations(sourceClient.db, { through: "0029" });
      } finally {
        await sourceClient.pool.end();
      }
      // Recreate the pre-feed shape with the target runner. An old runner
      // could reinstall its core scope functions on the upgraded target.
      await runCdpMigrations(target.runtimeDb, { through: "0029" });
      const person = randomUUID();
      await source.pool.query("insert into cdp_profiles(workspace_id,profile_id) values ($1,$2)", [workspaceId, person]);
      await source.pool.query("insert into cdp_custom_object_types(workspace_id,slug,name) values ($1,'visits','Visits'), ($1,'times','Times')", [workspaceId]);
      await source.pool.query(`insert into cdp_custom_object_records (workspace_id,object_type_id,record_id,profile_id)
        select workspace_id,object_type_id,slug,case when slug='visits' then $2::uuid end
        from cdp_custom_object_types where workspace_id=$1 and slug in ('visits','times')`, [workspaceId, person]);
    }
    const original = await history(source.pool);
    assert.deepEqual(await scopeDefinitions(target.pool), expectedDefinitions);
    const canonical = await history(target.pool);
    assert.deepEqual(canonical, expected);
    // Check each source claim against the target's immutable SQL, including
    // builds that already installed the attribution index or the dual readers.
    const sourceVersions = sourceJournal.entries.map(entry => String(entry.when));
    assert.deepEqual(original, canonical.filter(row => sourceVersions.includes(row.created_at)));
    assert.equal(original.length, sourceVersions.length);
    const before = await state(source.pool);
    await copyBusinessData(source, target);
    assert.deepEqual(await scopeDefinitions(target.pool), expectedDefinitions);
    assert.deepEqual(await state(target.pool), before);
    await restart(target.runtimeUrl, cdp);
    const restored = await state(target.pool);
    for (const [table, fingerprint] of Object.entries(before)) {
      if (cdp && table === "cdp_custom_object_types") continue;
      assert.deepEqual(restored[table], fingerprint, table);
    }
    await restart(target.runtimeUrl, cdp);
    assert.deepEqual(await state(target.pool), restored);
    assert.deepEqual(await history(target.pool), canonical);
    assert.deepEqual(await history(source.pool), original);
    assert.deepEqual(await state(source.pool), before);
    if (cdp) {
      const types = await target.pool.query(`select t.slug, t.has_profile_link, r.profile_id is not null as linked
        from cdp_custom_object_types t join cdp_custom_object_records r using (workspace_id, object_type_id) order by t.slug`);
      assert.deepEqual(types.rows, [
        { slug: "times", has_profile_link: false, linked: false },
        { slug: "visits", has_profile_link: true, linked: true },
      ]);
      ctx.diagnostic("Both optional migrations recorded. The linked and unlinked rows retained distinct visibility.");
    }
    const { withdrawalFor } = await next("src/consent-withdrawal.ts");
    const { hasAnyErasureTombstone, erasureGuardsForKeys } = await next("src/lifecycle.ts");
    const earlier = new Date(effective.getTime() - 1);
    assert.equal(await withdrawalFor(target.deps, workspaceId, withdrawn, earlier), "denied");
    assert.equal(await withdrawalFor(target.deps, workspaceId, ["uid:allowed"], earlier), undefined);
    for (const [key, blocked] of [["uid:erased", true], ["uid:allowed", false]]) {
      const { tombstoneHashes } = erasureGuardsForKeys(workspaceId, [key]);
      assert.equal(await hasAnyErasureTombstone(target.runtimeDb, workspaceId, tombstoneHashes), blocked);
    }
    const retained = await target.pool.query(`
      SELECT r.sync_id, r.revision, d.enabled, s.disabled_at IS NOT NULL AS disabled
      FROM retl_sync_retirements r JOIN destinations d ON d.id=r.destination_id JOIN sources s ON s.id=r.source_id`);
    assert.deepEqual(retained.rows, [{ sync_id: id, revision: receipt.revision, enabled: false, disabled: true }]);
    const listing = await target.call("GET", base + "/syncs", { admin: true });
    assert.equal(listing.status, 200);
    assert.deepEqual(listing.json.map(row => row.id), [replacement]);
    const unbound = createApp({ ...target.deps, adapters: {} });
    const unavailable = await unbound.request(base + detail, {
      headers: { authorization: "Bearer " + target.deps.adminKey },
    });
    assert.equal(unavailable.status, 200);
    const stale = await unavailable.json();
    assert.equal(stale.stale, true);
    assert.equal(stale.draft_version, originalDraft.json.draft_version);
    assert.notEqual(stale.resource_version, originalDraft.json.resource_version);
    ctx.diagnostic("Missing the Klaviyo adapter invalidated the resource version without rewriting the draft.");
    const restoredDraft = await target.call("GET", base + detail, { admin: true });
    assert.equal(restoredDraft.status, 200);
    assert.deepEqual(restoredDraft.json, originalDraft.json);
    if (hasQueries) {
      const change = restoredDraft.json.query_change;
      assert.deepEqual([change.rows, change.changed, change.held], [1, 1, 0]);
      assert.equal(change.after_sha256, createHash("sha256").update(revisedSql).digest("hex"));
      assert.equal(change.before_sha256, createHash("sha256").update(current.query_sql).digest("hex"));
      assert.ok(!JSON.stringify(restoredDraft.json).includes("private_profiles"));
      const saved = await target.pool.query(
        "SELECT before_query_sql, proposed_query_sql FROM retl_sync_drafts WHERE id=$1", [restoredDraft.json.id]);
      assert.deepEqual(saved.rows, [{ before_query_sql: current.query_sql, proposed_query_sql: revisedSql }]);
      assert.equal(listing.json[0].query_sql, current.query_sql);
    }
    if (withdrawnDraft) {
      const restored = await target.call("GET", base + withdrawnDraft.path, { admin: true });
      assert.equal(restored.status, 200);
      assert.deepEqual(restored.json, withdrawnDraft.record);
      assert.equal(restored.json.status, "withdrawn");
      const row = await target.pool.query("SELECT reviewer_hash, reviewed_version, decided_at FROM retl_sync_drafts WHERE id=$1", [restored.json.id]);
      assert.equal(row.rows[0].reviewer_hash, null);
      assert.equal(row.rows[0].reviewed_version, withdrawnDraft.record.resource_version);
      assert.equal(row.rows[0].decided_at.toISOString(), withdrawnDraft.record.decided_at);
      ctx.diagnostic("Author withdrawal retained its decision time and version without a reviewer.");
    }
    ctx.diagnostic("Pending " + (hasQueries ? "model SQL" : hasMappings ? "mapping" : "schedule") + " draft and both review versions survived two restarts.");
    const run = await target.call("GET", base + "/syncs/" + replacement + "/runs/" + runId, { admin: true });
    assert.equal(run.status, 200);
    assert.equal(run.json.status, "cancelled");
    assert.equal(run.json.warehouse_stop, hasReceipts ? "stopped" : "unconfirmed");
    ctx.diagnostic("Restored cancellation evidence after two restarts: " + run.json.warehouse_stop);
    assert.equal((await target.pool.query("select count(*)::int as n from retl_sync_state where sync_id=$1", [replacement])).rows[0].n, 1);
    assert.deepEqual((await call("author", "/syncs")).json.map(row => row.id), [replacement]);
    ctx.diagnostic("Consent withdrawal and erasure still enforced. Unrelated identity unaffected. Both APIs agree.");
    ctx.diagnostic(Object.keys(before).length + " tables matched before upgrade. Source unchanged. One receipt and one replacement, no reactivation.");
  });
}
