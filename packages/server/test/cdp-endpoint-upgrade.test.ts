import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { runCdpMigrations } from "../src/db/client.ts";
import { createTestDb } from "./helpers.ts";

it("preserves endpoint choices and sync digests across an upgrade and honors a new withdrawal", async ctx => {
  const t = await createTestDb();
  ctx.after(() => t.drop());
  await runCdpMigrations(t.db, { through: "0051" });
  const pool = t.db.$client;
  const ws = randomUUID(), audience = randomUUID(), sync = randomUUID(), profile = randomUUID();
  await pool.query("INSERT INTO workspaces(id,slug,name) VALUES ($1,'endpoints','Endpoints')", [ws]);
  await pool.query(`INSERT INTO cdp_audiences(workspace_id,audience_id,name,portability_tier,ir_json)
    VALUES ($1,$2,'Customers','archway_cdp','{}')`, [ws, audience]);
  await pool.query(`INSERT INTO cdp_audience_syncs(workspace_id,audience_id,id,destination_type,name,config_json,sealed_credentials)
    VALUES ($1,$2,$3,'signed_webhook','Contacts','{"allow_email":true,"allow_phone":true}','fixture')`, [ws, audience, sync]);
  await pool.query(`INSERT INTO cdp_profiles(workspace_id,profile_id,audiences_cache)
    VALUES ($1,$2,jsonb_build_object($3::text,true))`, [ws, profile, audience]);

  const endpoint = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
  const email = "b".repeat(64), phone = "f".repeat(64);
  // The smaller ID wins the email tie. The larger SMS ID wins on recency.
  for (const [id, channel, status, day, hash] of [
    [1, "email", "active", "01", "a".repeat(64)],
    [3, "email", "active", "02", "0".repeat(64)],
    [2, "email", "active", "02", email],
    [4, "email", "suppressed", "03", "d".repeat(64)],
    [5, "sms", "active", "01", "e".repeat(64)],
    [6, "sms", "active", "04", phone],
  ] as const) {
    await pool.query(`INSERT INTO cdp_channel_endpoints
      (workspace_id,profile_id,endpoint_id,channel,status,last_seen_at,address_or_token,address_hash)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
      [ws, profile, endpoint(id), channel, status, `2026-01-${day}T00:00:00Z`, `fixture-${id}`, hash]);
  }
  const consent = (id: number, channel: string, status: string, day: string) => pool.query(`
    INSERT INTO cdp_consent_ledger(consent_id,workspace_id,profile_id,endpoint_id,channel,purpose,status,source,effective_at)
    VALUES ($1,$2,$3,$4,$5,'marketing',$6,'admin_api',$7)`,
    [randomUUID(), ws, profile, endpoint(id), channel, status, `2026-01-${day}T00:00:00Z`]);
  await consent(2, "email", "subscribed", "05");
  await consent(6, "sms", "subscribed", "05");

  const args = [ws, audience, sync];
  type Candidate = { profile_id: string; member: { email_hash?: string; phone_hash?: string }; digest: string; in_audience: boolean };
  const legacy = async () => (await pool.query<Candidate>(`
    SELECT * FROM cdp_sync_candidates($1,$2,'2026-02-01T00:00:00Z',true,true,NULL,$3)`, args)).rows;
  const recheck = async () => (await pool.query<Candidate>(`
    SELECT * FROM cdp_sync_candidates($1,$2,'2026-02-01T00:00:00Z',true,true,NULL,$3,true)`, args)).rows;
  const before = await legacy();
  assert.equal(before.length, 1);
  const digest = before[0]!.digest;
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.deepEqual(before, [{ profile_id: profile, member: { email_hash: email, phone_hash: phone }, digest, in_audience: true }]);
  await pool.query(`INSERT INTO cdp_sync_members(workspace_id,audience_id,sync_id,profile_id,sealed_payload,payload_digest)
    VALUES ($1,$2,$3,$4,'fixture',$5)`, [...args, profile, digest]);
  assert.deepEqual(await recheck(), before);

  const upgrade = () => pool.query("SELECT name FROM cdp_schema_migrations WHERE name='0052_cdp_sync_endpoints.sql'");
  assert.equal((await upgrade()).rowCount, 0);
  for (let pass = 0; pass < 2; pass++) {
    await runCdpMigrations(t.db, { through: "0052" });
    assert.equal((await upgrade()).rowCount, 1);
    assert.deepEqual(await legacy(), before);
    assert.deepEqual(await recheck(), before);
  }

  await consent(2, "email", "unsubscribed", "06");
  const narrowed = await legacy();
  assert.equal(narrowed.length, 1);
  assert.deepEqual(narrowed[0]!.member, { phone_hash: phone });
  assert.notEqual(narrowed[0]!.digest, digest);
  assert.deepEqual(await recheck(), narrowed);
  await consent(6, "sms", "unsubscribed", "07");
  assert.deepEqual(await legacy(), []);
  assert.deepEqual(await recheck(), []);
});
