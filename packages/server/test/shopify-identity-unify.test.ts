import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { after, before, describe, it } from "node:test";
import { CANONICAL_MIGRATION_CONTRACT_VERSION } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import { erasePerson } from "../src/lifecycle.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

type Identity = { profile_id: string; id_type: string; id_value_norm: string };

describe("Shopify customer identity unification: webhooks and canonical import (real Postgres 18)", () => {
  let t: TestApp;
  let ws: Awaited<ReturnType<typeof seedWorkspace>>;
  let hook: { id: string; secret: string };

  const webhook = async (topic: string, body: Record<string, unknown>, expected: number) => {
    const raw = JSON.stringify(body);
    const res = await t.app.request(`/v1/sources/webhooks/shopify/${hook.id}`, {
      method: "POST",
      body: raw,
      headers: {
        "content-type": "application/json",
        "x-shopify-topic": topic,
        "x-shopify-webhook-id": randomUUID(),
        "x-shopify-hmac-sha256": createHmac("sha256", hook.secret).update(raw).digest("base64"),
      },
    });
    const text = await res.text();
    assert.equal(res.status, expected, text);
    if (expected === 202) assert.equal(JSON.parse(text).status, "accepted", text);
  };
  /** A customer webhook that names the customer only by its id: no email or phone that could join the profiles another way. */
  const customerWebhook = (customerId: number, expected = 202) =>
    webhook("customers/create", { id: customerId, admin_graphql_api_id: `gid://shopify/Customer/${customerId}`, first_name: "Webhook", updated_at: new Date().toISOString() }, expected);
  const orderWebhook = (orderId: number, customerId: number, expected = 202) =>
    webhook("orders/paid", {
      id: orderId, order_number: orderId, financial_status: "paid", currency: "USD", subtotal_price: "20.00", total_price: "22.00",
      customer: { id: customerId }, line_items: [{ product_id: 11, quantity: 1, price: "20.00", title: "Mug" }], updated_at: new Date().toISOString(),
    }, expected);
  /** Imports one Shopify customer. By default its source data is newer than anything the webhooks wrote, so the import updates the profile. */
  const canonicalCustomer = async (customerId: number, email: string, sourceUpdatedAt = new Date(Date.now() + 60_000).toISOString()) => {
    const record = {
      contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION, entity_type: "customer", source_system: "shopify", external_id: String(customerId),
      source_updated_at: sourceUpdatedAt, source_created_at: "2026-09-01T08:00:00Z", is_deleted: false, email, phone: null,
      first_name: "Canonical", last_name: "Customer", accepts_email_marketing: false, accepts_sms_marketing: false,
      orders_count: 1, total_spent_minor: 2000, currency: "USD", tags: null, default_address_json: null, payload_json: null,
    };
    const res = await t.call("POST", `/v1/import/canonical-ndjson?workspace=${ws.slug}`, {
      admin: true, raw: `${JSON.stringify(record)}\n`, headers: { "content-type": "application/x-ndjson" },
    });
    assert.equal(res.status, 200, res.text);
    assert.equal(res.json.rejected, 0, res.text);
    return res.json as { created: number; updated: number; skippedStale: number };
  };
  /** Every identity of every profile that holds one of this customer's names. */
  const identitiesOf = async (customerId: number): Promise<Identity[]> => {
    const names = [`shopify:${hook.id}:${customerId}`, String(customerId), `shopify:${customerId}`];
    const res = await t.db.execute<Identity>(sql`
      SELECT i.profile_id::text, i.id_type, i.id_value_norm FROM cdp_identities i
      WHERE i.workspace_id = ${ws.workspaceId}::uuid AND i.profile_id IN (
        SELECT profile_id FROM cdp_identities
        WHERE workspace_id = ${ws.workspaceId}::uuid AND id_type IN ('customer_id', 'external_id') AND id_value_norm = ANY(${sql.param(names)}::text[]))
      ORDER BY i.id_type, i.id_value_norm`);
    return res.rows;
  };
  const assertOneProfile = (identities: Identity[], customerId: number) => {
    const profiles = new Set(identities.map((i) => i.profile_id));
    assert.equal(profiles.size, 1, `expected one profile, got ${JSON.stringify(identities)}`);
    const names = identities.filter((i) => i.id_type !== "email_hash").map((i) => `${i.id_type}=${i.id_value_norm}`);
    for (const expected of [`customer_id=shopify:${hook.id}:${customerId}`, `customer_id=${customerId}`, `external_id=shopify:${customerId}`]) {
      assert.ok(names.includes(expected), `${expected} missing from ${names.join(", ")}`);
    }
    return [...profiles][0]!;
  };

  before(async () => {
    t = await createTestApp({ cdpEnabled: true });
    ws = await seedWorkspace(t, { slug: "shopify-unify", scope: "analytics" });
    const secret = randomBytes(24).toString("hex");
    const res = await t.call("POST", `/admin/v1/workspaces/${ws.slug}/sources`, {
      admin: true, body: { kind: "shopify", name: "shopify-webhooks", hmac_secret: secret, default_consent_scope: "analytics" },
    });
    assert.equal(res.status, 201, res.text);
    hook = { id: String(res.json.id), secret };
  });
  after(async () => {
    await t.drop();
  });

  it("webhook first, canonical import later: one profile", async () => {
    await customerWebhook(7001);
    const before = await identitiesOf(7001);
    assert.equal(new Set(before.map((i) => i.profile_id)).size, 1);
    assert.deepEqual(before.map((i) => `${i.id_type}=${i.id_value_norm}`), [`customer_id=shopify:${hook.id}:7001`, "external_id=shopify:7001"]);

    // Older source data matches the webhook's profile and is skipped as stale, which makes no second profile either.
    assert.equal((await canonicalCustomer(7001, "first-webhook@unify.example", "2026-01-01T00:00:00Z")).skippedStale, 1);
    assert.deepEqual([...new Set((await identitiesOf(7001)).map((i) => i.profile_id))], [before[0]!.profile_id]);

    const fresh = await canonicalCustomer(7001, "first-webhook@unify.example");
    assert.equal(fresh.updated, 1);
    assert.equal(fresh.created, 0);
    const profile = assertOneProfile(await identitiesOf(7001), 7001);
    assert.equal(profile, before[0]!.profile_id, "the import joined the webhook's profile");
  });

  it("canonical import first, webhook later: one profile", async () => {
    assert.equal((await canonicalCustomer(7002, "first-import@unify.example")).created, 1);
    const imported = await identitiesOf(7002);
    assert.equal(new Set(imported.map((i) => i.profile_id)).size, 1);

    await orderWebhook(9002, 7002);
    await customerWebhook(7002);
    const profile = assertOneProfile(await identitiesOf(7002), 7002);
    assert.equal(profile, imported[0]!.profile_id, "the webhooks joined the imported profile");
  });

  it("joins a webhook profile written before webhooks linked the canonical id", async () => {
    await customerWebhook(7003);
    // What a webhook stored before this change: only the webhook name.
    await t.db.execute(sql`DELETE FROM cdp_identities WHERE workspace_id = ${ws.workspaceId}::uuid AND id_type = 'external_id' AND id_value_norm = 'shopify:7003'`);
    await t.db.execute(sql`DELETE FROM cdp_identity_edges WHERE workspace_id = ${ws.workspaceId}::uuid AND graph_type = 'person' AND id_type = 'external_id' AND id_value_norm = 'shopify:7003'`);
    assert.equal((await identitiesOf(7003)).length, 1);
    assert.equal((await canonicalCustomer(7003, "legacy-webhook@unify.example")).updated, 1);
    assertOneProfile(await identitiesOf(7003), 7003);
  });

  it("keeps different customers apart", async () => {
    await customerWebhook(7005);
    await canonicalCustomer(7006, "other@unify.example");
    const a = new Set((await identitiesOf(7005)).map((i) => i.profile_id));
    const b = new Set((await identitiesOf(7006)).map((i) => i.profile_id));
    assert.equal(a.size, 1);
    assert.equal(b.size, 1);
    assert.notDeepEqual([...a], [...b]);
  });

  it("does not bring an erased customer back through the webhook name", async () => {
    await canonicalCustomer(7004, "erased@unify.example");
    assert.equal(new Set((await identitiesOf(7004)).map((i) => i.profile_id)).size, 1);
    await erasePerson(t.deps, ws.workspaceId, { email: "erased@unify.example" }, "unify-erasure");
    assert.deepEqual(await identitiesOf(7004), []);
    // Only the canonical name was tombstoned, not the webhook name. Ingest refuses the webhook as it refuses any event of an erased person.
    await customerWebhook(7004, 400);
    await orderWebhook(9004, 7004, 400);
    assert.deepEqual(await identitiesOf(7004), [], "no profile holds any name of the erased customer");
  });
});
