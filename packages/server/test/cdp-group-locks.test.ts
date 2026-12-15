import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createTestApp, evt, seedWorkspace } from "./helpers.ts";

for (const shared of ["account", "household"]) {
  it(`serializes group batches touching the same ${shared}s in opposite orders`, async ctx => {
    const t = await createTestApp({ cdpEnabled: true });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { scope: "marketing" });
    const pool = t.db.$client;
    await pool.query("INSERT INTO cdp_idr_policies (workspace_id, enable_household_graph) VALUES ($1, true)", [w.workspaceId]);

    // Pause each transaction after its first pair of upserts. With ordered locks the
    // second batch waits before its first upsert. Without them each already owns a
    // different entity and the second pair of upserts deadlocks on release.
    await pool.query(`
      CREATE FUNCTION pause_membership() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock_shared(701, 1);
        RETURN NEW;
      END $$;
      CREATE TRIGGER pause_group AFTER INSERT ON cdp_household_memberships
        FOR EACH ROW EXECUTE FUNCTION pause_membership();
    `);
    const send = (person: string, order: string[]) => {
      const events = order.map(id => evt({
        type: "group", event_name: "group", identity: { user_id: person },
        properties: {
          account_id: shared === "account" ? id : person + id,
          household_id: shared === "household" ? id : person + id,
        },
      }));
      return t.call("POST", "/v1/batch", { key: w.writeKey, body: { events } });
    };
    const gate = await pool.connect();
    await gate.query("SELECT pg_advisory_lock(701, 1)");
    const pending = Promise.all([send(randomUUID(), ["alpha", "beta"]), send(randomUUID(), [" beta ", " alpha "])]);
    let waiters = 0;
    try {
      const deadline = Date.now() + 5000;
      while (waiters < 2 && Date.now() < deadline) {
        await delay(10);
        const { rows } = await gate.query(`
          SELECT count(*)::int AS n FROM pg_locks WHERE locktype='advisory' AND NOT granted
            AND database=(SELECT oid FROM pg_database WHERE datname=current_database())
        `);
        waiters = rows[0].n;
      }
    } finally {
      await gate.query("SELECT pg_advisory_unlock(701, 1)");
      gate.release();
    }
    const responses = await pending;
    assert.equal(waiters, 2, "both batches should be in flight before the gate opens");
    for (const r of responses) {
      assert.equal(r.status, 202, r.text);
      assert.equal(r.json.accepted, 2);
    }
    const { rows } = await pool.query(`
      SELECT (SELECT count(*)::int FROM cdp_accounts) AS accounts,
             (SELECT count(*)::int FROM cdp_households) AS households,
             (SELECT count(*)::int FROM cdp_account_memberships) AS account_links,
             (SELECT count(*)::int FROM cdp_household_memberships) AS household_links
    `);
    assert.deepEqual(rows[0], {
      accounts: shared === "account" ? 2 : 4, households: shared === "household" ? 2 : 4,
      account_links: 4, household_links: 4,
    });
  });
}
