import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { it } from "node:test";
import { sql } from "drizzle-orm";
import { erasureHashOf } from "../src/lifecycle.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";

it("resolves ordered recipients with GET privacy and consent, scoped to one workspace", async (ctx) => {
  const t = await createTestApp({ cdpEnabled: true, now: () => new Date("2026-12-05T12:00:00Z") });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const other = await seedWorkspace(t, { slug: "second" });
  const base = `/admin/v1/workspaces/${w.slug}/cdp/profiles`;
  const create = async (slug: string, email?: string) => {
    const r = await t.call("POST", `/admin/v1/workspaces/${slug}/cdp/profiles`, {
      admin: true, body: { email, attributes: { country: "US" }, consent: [{ channel: "email", purpose: "marketing", status: "subscribed" }] },
    });
    assert.equal(r.status, 201, r.text);
    return r.json.profile_id as string;
  };
  const id = await create(w.slug, "one@example.test");
  const empty = await create(w.slug);
  const hidden = await create(other.slug, "two@example.test");
  const erased = await create(w.slug, "erased@example.test");
  await t.db.execute(sql`INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id)
    VALUES (${w.workspaceId}, ${erasureHashOf("uid:" + erased)}, 'erased')`);
  const batch = (profile_ids: string[]) => t.call("POST", base + "/recipients/batch", { admin: true, body: { profile_ids } });
  const single = await t.call("GET", base + "/" + id + "/recipient", { admin: true });
  assert.equal(single.status, 200, single.text);
  const { as_of, ...one } = single.json;
  assert.equal(one.address, "one@example.test");
  assert.equal(one.has_marketing_consent, true);
  const grouped = await batch([id.toUpperCase(), empty, hidden, erased, id]);
  assert.equal(grouped.status, 200, grouped.text);
  assert.deepEqual(grouped.json, { as_of, recipients: [
    { ...one, status: "ok" },
    { profile_id: empty, status: "no_active_endpoint", suppressed: false, consent_status: "subscribed", has_marketing_consent: false },
    { profile_id: hidden, status: "not_found" }, { profile_id: erased, status: "erased" }, { ...one, status: "ok" },
  ] });
  await t.db.execute(sql`INSERT INTO consent_withdrawals (workspace_id, person_key, scope, effective_at)
    VALUES (${w.workspaceId}, ${"uid:" + id}, 'denied', '2026-12-05T12:00:00Z')`);
  assert.equal((await batch([id])).json.recipients[0].has_marketing_consent, true, "a cookie withdrawal must not end an explicit email opt-in");
  const unsubscribed = await t.call("POST", base + "/" + id + "/consent", {
    admin: true, body: { channel: "email", status: "unsubscribed", effective_at: "2026-12-05T12:00:00Z" },
  });
  assert.equal(unsubscribed.status, 201, unsubscribed.text);
  assert.equal((await batch([id])).json.recipients[0].has_marketing_consent, false);
  await t.db.execute(sql`UPDATE workspaces SET slug = ${w.workspaceId} WHERE id = ${other.workspaceId}::uuid`);
  const ambiguous = base.replace(w.slug, w.workspaceId);
  assert.equal((await t.call("GET", ambiguous + "/" + id + "/recipient", { admin: true })).status, 404);
  assert.equal((await t.call("POST", ambiguous + "/recipients/batch", { admin: true, body: { profile_ids: [id] } })).status, 404);
  assert.equal((await batch([])).status, 400);
  assert.equal((await batch(["bad"])).status, 400);
  assert.equal((await batch(Array.from({ length: 251 }, () => randomUUID()))).status, 400);
  assert.equal((await t.call("POST", base + "/recipients/batch", { body: { profile_ids: [id] } })).status, 401);
});
