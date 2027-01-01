import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { runCdpMigrations } from "../src/db/client.ts";
import { createTestDb } from "./helpers.ts";

it("keeps legacy candidate reads stable across a CDP upgrade and limits rebuild checks to prior members", async ctx => {
  const t = await createTestDb();
  ctx.after(() => t.drop());
  await runCdpMigrations(t.db, { through: "0038" });
  const ws = randomUUID(), audience = randomUUID(), sync = randomUUID();
  const prior = randomUUID(), newcomer = randomUUID();
  const pool = t.db.$client;
  await pool.query("INSERT INTO workspaces(id,slug,name) VALUES ($1,'upgrade','Upgrade')", [ws]);
  await pool.query("INSERT INTO cdp_data_graphs(workspace_id,graph_json) VALUES ($1,'{}')", [ws]);
  await pool.query(`INSERT INTO cdp_audiences(workspace_id,audience_id,name,portability_tier,ir_json)
    VALUES ($1,$2,'Customers','archway_cdp','{}')`, [ws, audience]);
  await pool.query(`INSERT INTO cdp_audience_syncs(workspace_id,audience_id,id,destination_type,name,config_json,sealed_credentials)
    VALUES ($1,$2,$3,'hubspot_list','Contacts','{"external_id_field":"profile_id"}','fixture')`, [ws, audience, sync]);
  for (const profile of [prior, newcomer]) {
    await pool.query(`INSERT INTO cdp_profiles(workspace_id,profile_id,audiences_cache)
      VALUES ($1,$2,jsonb_build_object($3::text,true))`, [ws, profile, audience]);
    await pool.query(`INSERT INTO cdp_consent_ledger(consent_id,workspace_id,profile_id,channel,purpose,status,source,effective_at)
      VALUES ($1,$2,$3,'email','marketing','subscribed','admin_api','2026-01-01T00:00:00Z')`, [randomUUID(), ws, profile]);
  }

  const args = [ws, audience, sync];
  const legacy = () => pool.query<{ profile_id: string; digest: string }>(`
    SELECT * FROM cdp_sync_candidates($1,$2,'2026-02-01T00:00:00Z',false,false,'profile_id',$3)
    ORDER BY profile_id`, args);
  const before = (await legacy()).rows;
  assert.deepEqual(before.map(r => r.profile_id), [prior, newcomer].sort());
  const member = before.find(r => r.profile_id === prior)!;
  await pool.query(`INSERT INTO cdp_sync_members(workspace_id,audience_id,sync_id,profile_id,sealed_payload,payload_digest)
    VALUES ($1,$2,$3,$4,'fixture',$5)`, [...args, prior, member.digest]);
  const ready = (value: boolean) => pool.query("UPDATE cdp_data_graphs SET audiences_ready=$2 WHERE workspace_id=$1", [ws, value]);
  await ready(false);
  assert.deepEqual((await legacy()).rows, []);

  for (let pass = 0; pass < 2; pass++) {
    await runCdpMigrations(t.db);
    assert.deepEqual((await legacy()).rows, []);
    const rechecked = await pool.query(`SELECT profile_id,digest FROM
      cdp_sync_candidates($1,$2,'2026-02-01T00:00:00Z',false,false,'profile_id',$3,true)`, args);
    assert.deepEqual(rechecked.rows, [{ profile_id: prior, digest: member.digest }]);
    await ready(true);
    assert.deepEqual((await legacy()).rows, before);
    await ready(false);
  }
});
