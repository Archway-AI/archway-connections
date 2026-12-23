import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createTestApp, evt, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

describe("CDP parity with Campaigns (Live Postgres 18)", () => {
  const now = new Date("2026-12-15T12:00:00Z");
  let t: TestApp;
  let slugs = 0;

  before(async () => {
    t = await createTestApp({ cdpEnabled: true, now: () => now });
  });
  after(async () => {
    await t.drop();
  });

  const workspace = (scope: "marketing" | "analytics" = "marketing") => seedWorkspace(t, { slug: `parity-${++slugs}`, scope });
  const ingest = async (writeKey: string, events: Record<string, unknown>[]) => {
    const r = await t.call("POST", "/v1/batch", { key: writeKey, body: { events } });
    assert.equal(r.status, 202, r.text);
    assert.equal(r.json.accepted, events.length, r.text);
  };
  const query = <T extends Record<string, unknown>>(text: string, values: unknown[]) => t.db.$client.query<T>(text, values);
  const profileOfCustomer = async (workspaceId: string, customerId: string) => {
    const r = await query<{ profile_id: string }>(
      "SELECT profile_id FROM cdp_identities WHERE workspace_id = $1 AND id_type = 'customer_id' AND id_value_norm = $2",
      [workspaceId, customerId],
    );
    assert.equal(r.rowCount, 1, `one profile owns ${customerId}`);
    return r.rows[0]!.profile_id;
  };

  it("keeps birthdate, gender, timezone and locale on the profile", async () => {
    const w = await workspace();
    await ingest(w.writeKey, [evt({
      type: "identify", event_name: "identify", occurred_at: now.toISOString(),
      identity: { user_id: "cust_attrs", instance_id: "cid_attrs" },
      traits: { email: "attrs@example.test", first_name: "Ada", birthdate: "1990-04-02", gender: "female" },
      context: { timezone: "America/Chicago", locale: "en-US" },
    })]);
    const pid = await profileOfCustomer(w.workspaceId, "cust_attrs");
    const r = await query<{ attributes: Record<string, unknown> }>("SELECT attributes FROM cdp_profiles WHERE profile_id = $1", [pid]);
    assert.deepEqual(r.rows[0]!.attributes, {
      first_name: "Ada", birthdate: "1990-04-02", gender: "female", timezone: "America/Chicago", locale: "en-US",
    });
  });
});
