// The connector route and the attribution of an order that a connector event names: the event is read before it is stored, for a webhook and for a replay.
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { erasePerson } from "../src/lifecycle.ts";
import { api, attrs, CLOCK, reset, startAttribution } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
const SECRET = "whsec_connector_attribution_1234";
const EMAIL = "ann@example.com";
const SECONDS = Math.floor(CLOCK.getTime() / 1000);
let source: string;
before(async () => {
  h = await startAttribution(); a = api(h.t, h.w);
  const r = await h.t.call("POST", `/admin/v1/workspaces/${h.w.slug}/sources`, { admin: true, body: { kind: "connector_stripe", name: "stripe", default_consent_scope: "marketing", hmac_secret: SECRET } });
  assert.equal(r.status, 201, r.text);
  source = r.json.id as string;
});
after(async () => { await h.t.drop(); });
beforeEach(async () => { await reset(h.t); await defaultConsent("marketing"); });

const run = (q: ReturnType<typeof sql>) => h.t.db.execute(q);
const defaultConsent = (scope: string) => run(sql`update sources set default_consent_scope = ${scope} where id = ${source}::uuid`);
const payment = (over: Record<string, unknown> = {}) => ({ id: "evt_payment", object: "event", type: "payment_intent.succeeded", created: SECONDS - 60,
  data: { object: { id: "pi_p1", object: "payment_intent", amount_received: 4250, currency: "usd", receipt_email: EMAIL, customer: "cus_p1", metadata: { order_id: "p1" }, ...over } } });
const checkout = () => ({ id: "evt_checkout", object: "event", type: "checkout.session.completed", created: SECONDS - 90,
  data: { object: { id: "cs_p1", object: "checkout.session", payment_status: "paid", payment_intent: "pi_p1", currency: "usd", amount_total: 4250, customer_details: { email: EMAIL } } } });
const webhook = async (event: object) => {
  const raw = JSON.stringify(event);
  return (await h.t.call("POST", `/v1/sources/connectors/stripe/${source}/webhook`, { raw, headers: { "stripe-signature": `t=${SECONDS},v1=${createHmac("sha256", SECRET).update(`${SECONDS}.${raw}`).digest("hex")}` } })).status;
};
const replay = async (...events: object[]) => (await h.t.call("POST", `/admin/v1/workspaces/${h.w.slug}/sources/connectors/stripe/replay-plan`, {
  admin: true, body: { source_id: source, mode: "live", deliveries: events.map((payload) => ({ payload })) } })).status;
const ordered = () => a.postOrder("p1", attrs("marketing"));
const erased = () => erasePerson(h.t.deps, h.w.workspaceId, { email: EMAIL });
const readable = async () => (await a.read()).map((r) => r.order_id);
const failing = async (send: () => Promise<number>) => {
  await run(sql`create or replace function fail_attribution() returns trigger language plpgsql as $$ begin raise exception 'attribution write refused'; end $$`);
  await run(sql`create trigger fail_attribution before insert on attribution_links for each row execute function fail_attribution()`);
  try { return await send(); } finally { await run(sql`drop trigger fail_attribution on attribution_links`); }
};

for (const [way, send, ok] of [["a webhook", () => webhook(payment()), 202], ["a replay", () => replay(payment()), 200]] as const) {
  describe(`${way} that names an order and an email`, () => {
    it("an order whose email was erased before is not readable", async () => {
      await ordered(); await erased();
      assert.deepEqual(await readable(), ["p1"], "nothing names the email with the order yet");
      assert.equal(await send(), ok);
      assert.deepEqual(await readable(), []);
    });
    it("nor is one whose email is erased after the event was pruned", async () => {
      assert.equal(await send(), ok);
      await ordered();
      await run(sql`delete from events where source_id = ${source}::uuid`);
      await erased();
      assert.deepEqual(await readable(), []);
    });
    it("answers 503 when the step fails, stores nothing, and works when it is sent again", async () => {
      await ordered();
      assert.equal(await failing(send), 503);
      assert.equal((await run(sql`select 1 from events where source_id = ${source}::uuid`)).rows.length, 0);
      assert.equal(await send(), ok);
      assert.deepEqual(await readable(), ["p1"]);
    });
  });
}

it("an event that is stored without its email still ties the email to the order", async () => {
  await defaultConsent("unknown");
  assert.equal(await webhook(payment()), 202);
  await ordered(); await erased();
  assert.deepEqual(await readable(), []);
});

it("the email that a checkout gives to the payment of the same replay counts as the payment's own", async () => {
  await ordered(); await erased();
  assert.equal(await replay(checkout(), payment({ receipt_email: null })), 200);
  assert.deepEqual(await readable(), []);
});

for (const scope of ["marketing", "analytics", "unknown", "denied"]) {
  it(`the order stays readable when nobody is erased, with the default consent ${scope}`, async () => {
    await defaultConsent(scope);
    await ordered();
    assert.equal(await webhook(payment()), 202);
    assert.equal(await webhook(payment()), 202);
    assert.deepEqual(await a.shape(), [["p1", "marketing", { gclid: "g1" }]]);
  });
}
