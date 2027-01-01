import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { runCdpMigrations } from "../src/db/client.ts";
import { createTestDb } from "./helpers.ts";

it("upgrades only published consent inputs and keeps their rechecks stable through draft edits and restarts", async ctx => {
  const t = await createTestDb();
  ctx.after(() => t.drop());
  await runCdpMigrations(t.db, { through: "0052" });
  const pool = t.db.$client;
  const country = { kind: "property", property: "country", op: "eq", value: "US" };
  const subscribed = { kind: "group", op: "and", children: [
    { kind: "trait", trait: "email_subscribed", op: "eq", value: true },
    { kind: "consent", channel: "in_app", purpose: "marketing", status: "subscribed" },
  ] };
  const config = { external_id_field: "profile_id" };
  const seed = async (slug: string, root: unknown, defaultGraph = false) => {
    const ws = randomUUID(), source = randomUUID(), audience = randomUUID(), sync = randomUUID(), profile = randomUUID();
    const args = [ws, audience, sync];
    await pool.query("INSERT INTO workspaces(id,slug,name) VALUES ($1,$2,$2)", [ws, slug]);
    if (!defaultGraph) await pool.query("INSERT INTO cdp_data_graphs(workspace_id,graph_json) VALUES ($1,'{}')", [ws]);
    await pool.query(`INSERT INTO cdp_audiences(workspace_id,audience_id,name,portability_tier,ir_json)
      VALUES ($1,$2,'Source','archway_cdp',$3), ($1,$4,'Customers','archway_cdp',$5)`,
      [ws, source, { root }, audience, { root: { kind: "audience_ref", audienceId: source, member: true } }]);
    await pool.query(`INSERT INTO cdp_audience_syncs(workspace_id,audience_id,id,destination_type,name,config_json,sealed_credentials)
      VALUES ($1,$2,$3,'hubspot_list','Contacts',$4,'fixture')`, [...args, config]);
    await pool.query(`INSERT INTO cdp_profiles(workspace_id,profile_id,attributes,audiences_cache)
      VALUES ($1,$2,'{"country":"US"}',$3)`, [ws, profile, { [audience]: true, [source]: true }]);
    const consent = (channel: string, status: string, day: string) => pool.query(`
      INSERT INTO cdp_consent_ledger(consent_id,workspace_id,profile_id,channel,purpose,status,source,effective_at)
      VALUES ($1,$2,$3,$4,'marketing',$5,'admin_api',$6)`, [randomUUID(), ws, profile, channel, status, day]);
    await consent("email", "subscribed", "2026-01-01");
    await consent("in_app", "subscribed", "2026-01-01");
    const candidates = async (recheck: boolean) => (await pool.query<{ digest: string }>(`
      SELECT digest FROM cdp_sync_candidates($1,$2,'2026-02-01',false,false,'profile_id',$3,$4)`, [...args, recheck])).rows;
    const before = await candidates(false);
    assert.equal(before.length, 1);
    await pool.query(`INSERT INTO cdp_sync_members(workspace_id,audience_id,sync_id,profile_id,sealed_payload,payload_digest)
      VALUES ($1,$2,$3,$4,'fixture',$5)`, [...args, profile, before[0]!.digest]);
    return {
      before,
      candidates,
      settings: async () => (await pool.query("SELECT config_json FROM cdp_audience_syncs WHERE id=$1", [sync])).rows[0].config_json,
      draft: async (next: unknown) => {
        await pool.query("UPDATE cdp_data_graphs SET audiences_ready=false WHERE workspace_id=$1", [ws]);
        await pool.query("UPDATE cdp_audiences SET ir_json=$3 WHERE workspace_id=$1 AND audience_id=$2", [ws, source, { root: next }]);
      },
      withdraw: () => consent("in_app", "unsubscribed", "2026-01-03"),
    };
  };

  const published = await seed("published", subscribed);
  const standard = await seed("standard", subscribed, true);
  const empty = await seed("empty", country);
  const rebuilding = await seed("rebuilding", country);
  await rebuilding.draft(subscribed);
  const fallback = await rebuilding.candidates(true);
  assert.notDeepEqual(fallback, rebuilding.before);
  for (let pass = 0; pass < 2; pass++) {
    await runCdpMigrations(t.db, { through: "0053" });
    assert.deepEqual(await published.settings(), { ...config, verified_consent_inputs: [
      { channel: "email", purpose: "marketing" }, { channel: "in_app", purpose: "marketing" },
    ] });
    assert.deepEqual(await standard.settings(), await published.settings());
    assert.deepEqual(await empty.settings(), { ...config, verified_consent_inputs: [] });
    assert.deepEqual(await rebuilding.settings(), config);
    assert.deepEqual(await rebuilding.candidates(true), fallback);
    assert.deepEqual(await published.candidates(true), published.before);
    assert.deepEqual(await empty.candidates(true), empty.before);
    if (pass === 0) {
      await published.draft(country);
      await empty.draft(subscribed);
    }
  }
  assert.deepEqual(await published.candidates(false), []);
  assert.deepEqual(await empty.candidates(false), []);
  await published.withdraw();
  await empty.withdraw();
  assert.notDeepEqual(await published.candidates(true), published.before);
  assert.deepEqual(await empty.candidates(true), empty.before);
});
