// Every identity value that a signed order body carries is a key of the order's fact. An erasure of any of them hides the order, whatever the arrival order.
// The table lists the places where the engine's mapper or the commerce engine's bodies put an identity value, and a few that the mapper does not read. Each runs in both orders of arrival.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import type { PersonSubject } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import { erasePerson } from "../src/lifecycle.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { api, attrs, reset, startAttribution } from "./attribution-harness.ts";
import type { Workspace } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let w: Workspace;
let a: ReturnType<typeof api>;
// The engine limits the posts of a shop per minute, and the table sends many: it has an app of its own.
before(async () => { h = await startAttribution(); w = h.w; a = api(h.t, w); });
after(async () => { await h.t.drop(); });
beforeEach(async () => { await reset(h.t); });

type Kind = "email" | "phone" | "user" | "visitor";
const subjectOf = (kind: Kind, value: string): PersonSubject => (kind === "email" ? { email: value } : kind === "phone" ? { phone: value } : kind === "user" ? { user_id: value } : { instance_id: value });
const valueOf = (kind: Kind, n: number): string =>
  kind === "email" ? `identity.${n}@example.test` : kind === "phone" ? `+1 555 010 ${String(1000 + n)}` : kind === "user" ? `cu_identity_${n}` : `v_identity_${n}`;

/** Where a value of one kind can sit in an order body. `put` returns the fields to add to the body. */
const HOLDERS: { name: string; put: (key: string, value: string) => Record<string, unknown> }[] = [
  { name: "top level", put: (k, v) => ({ [k]: v }) },
  { name: "customer", put: (k, v) => ({ customer: { [k]: v } }) },
  { name: "billing address", put: (k, v) => ({ billing_address: { [k]: v } }) },
  { name: "shipping address", put: (k, v) => ({ shipping_address: { [k]: v } }) },
  { name: "default address of the customer", put: (k, v) => ({ customer: { default_address: { [k]: v } } }) },
  { name: "a line item property", put: (k, v) => ({ line_items: [{ product_id: "p1", quantity: 1 }, { product_id: "p2", quantity: 1, properties: { [k]: v } }] }) },
  { name: "a nested object three levels down", put: (k, v) => ({ extra: { contact: { person: { [k]: v } } } }) },
];
const KEYS: Record<"email" | "phone", string[]> = { email: ["email", "contact_email", "notifyEmail"], phone: ["phone", "contact_phone", "mobilePhone"] };

type Case = { name: string; kind: Kind; body: (value: string) => Record<string, unknown>; value?: (n: number) => string };
const CASES: Case[] = [
  ...(["email", "phone"] as const).flatMap((kind) => KEYS[kind].flatMap((key) => HOLDERS.map((holder): Case => ({ name: `${kind} under "${key}" in ${holder.name}`, kind, body: (v) => holder.put(key, v) })))),
  { name: "customer id under customer_id at the top level", kind: "user", body: (v) => ({ customer_id: v }) },
  { name: "customer id under customerId at the top level", kind: "user", body: (v) => ({ customerId: v }) },
  { name: "customer id under customer.id", kind: "user", body: (v) => ({ customer: { id: v } }) },
  { name: "a numeric customer id under customer_id", kind: "user", value: (n) => String(900_000 + n), body: (v) => ({ customer_id: Number(v) }) },
  { name: "customer id under customer_id in a nested object", kind: "user", body: (v) => ({ extra: { customer_id: v } }) },
  { name: "the visitor of the Archway block", kind: "visitor", body: (v) => ({ archway: { client_id: v } }) },
  { name: "the user of the Archway block", kind: "user", body: (v) => ({ archway: { user_id: v } }) },
];

describe("an erasure of any identity value of an order body hides the order", () => {
  let n = 0;
  for (const c of CASES) {
    for (const erasureFirst of [true, false]) {
      it(`${c.name}, ${erasureFirst ? "erasure first" : "order first"}`, async () => {
        const id = ++n;
        const value = c.value?.(id) ?? valueOf(c.kind, id);
        const orderId = `idt_${id}`;
        const send = () => a.postOrder(orderId, attrs("marketing", { cid: `v_cart_${id}` }), c.body(value));
        const erase = () => erasePerson(h.t.deps, w.workspaceId, subjectOf(c.kind, value));
        if (erasureFirst) { await erase(); await send(); } else { await send(); await erase(); }
        assert.deepEqual((await a.read()).map((r) => r.order_id), [], "the order is not readable");
      });
    }
  }

  it("the top-level user_id of a Shopify body is a staff account, not the customer: its erasure does not hide the order", async () => {
    await a.postOrder("idt_staff", attrs("marketing", { cid: "v_cart_staff" }), { user_id: "staff_1" });
    await erasePerson(h.t.deps, w.workspaceId, { user_id: "staff_1" });
    assert.deepEqual((await a.read()).map((r) => r.order_id), ["idt_staff"]);
  });
});

/** The text of a body nested `levels` deep, with `inner` at the bottom. Built as text: a value that deep cannot be written with JSON.stringify. */
const nestedText = (levels: number, inner: string): string => `${'{"a":'.repeat(levels)}${inner}${"}".repeat(levels)}`;

describe("a body is read in full, or it is a refusal", () => {
  const others = (n: number) => Array.from({ length: n }, (_, i) => ({ email: `identity.other${i}@example.test` }));
  const TOP = "identity.top@example.test";
  const both = async (post: () => Promise<unknown>, erase: () => Promise<unknown>, expected: string[], label: string) => {
    for (const erasureFirst of [true, false]) {
      await reset(h.t);
      if (erasureFirst) { await erase(); await post(); } else { await post(); await erase(); }
      assert.deepEqual((await a.read()).map((r) => r.order_id), expected, `${label}, ${erasureFirst ? "erasure first" : "order first"}`);
    }
  };

  it("fifty other emails before the top-level email, and an erasure of that email: the order is hidden in both orders of arrival", async () => {
    await both(() => a.postOrder("big1", attrs("marketing", { cid: "v_big_1" }), { extra: others(50), email: TOP }), () => erasePerson(h.t.deps, w.workspaceId, { email: TOP }), [], "51 emails");
  });

  it("forty-nine other emails and the top-level one are fifty values: read in full, readable, and hidden by an erasure of any of them", async () => {
    await reset(h.t);
    await a.postOrder("big2", attrs("marketing", { cid: "v_big_2" }), { extra: others(49), email: TOP });
    assert.deepEqual((await a.read()).map((r) => r.order_id), ["big2"], "readable without an erasure");
    for (const email of [TOP, "identity.other0@example.test", "identity.other48@example.test"]) {
      await both(() => a.postOrder("big2", attrs("marketing", { cid: "v_big_2" }), { extra: others(49), email: TOP }), () => erasePerson(h.t.deps, w.workspaceId, { email }), [], `an erasure of ${email}`);
    }
  });

  it("more values of one kind than the limit: the body is not read in full, and it refuses its order for good (a paid order gets a fact of scope none), whatever is erased", async () => {
    for (const kind of ["email", "phone"] as const) {
      await reset(h.t);
      const many = Array.from({ length: 51 }, (_, i) => (kind === "email" ? { email: `identity.many${i}@example.test` } : { phone: `+1 555 050 ${String(1000 + i)}` }));
      await a.postOrder(`big3${kind}`, attrs("marketing", { cid: "v_big_3" }), { extra: many });
      assert.deepEqual((await a.read()).map((r) => r.order_id), [], `51 ${kind}s`);
      const facts = (await h.t.deps.db.execute<{ scope: string }>(sql`select scope from order_attribution`)).rows;
      assert.deepEqual(facts.map((f) => f.scope), ["none"], "the fact has no scope");
      const refusals = (await h.t.deps.db.execute<{ kind: string; covers_until: string }>(sql`select kind, covers_until::text from attribution_refusals where kind = 'order'`)).rows;
      assert.equal(refusals.length, 1, "a refusal of the order for good");
      assert.equal(refusals[0]!.covers_until, "infinity");
    }
  });

  it("an order of 200 line items with 30 properties each and one email in the last of them is read in full: readable, and hidden by an erasure of the email in both orders of arrival", async () => {
    const lines = Array.from({ length: 200 }, (_, i) => ({ product_id: `p${i}`, variant_id: `var${i}`, sku: `sku${i}`, title: `Item ${i}`, price: "1.00", quantity: 1, properties: { ...Object.fromEntries(Array.from({ length: 30 }, (_, k) => [`k${k}`, `v${i}_${k}`])), ...(i === 199 ? { email: TOP } : {}) } }));
    await reset(h.t);
    await a.postOrder("big4", attrs("marketing", { cid: "v_big_4" }), { line_items: lines });
    assert.deepEqual((await a.read()).map((r) => r.order_id), ["big4"], "readable without an erasure");
    await both(() => a.postOrder("big4", attrs("marketing", { cid: "v_big_4" }), { line_items: lines }), () => erasePerson(h.t.deps, w.workspaceId, { email: TOP }), [], "the email in line 200");
  });

  it("a body nested 10,000 deep is answered as on main and does not throw, and an email at the bottom of it is read", async () => {
    const text = (inner: string) => `{"id":"big5","currency":"USD","totalMinor":"4250","processed_at":"2026-12-06T11:00:00Z","note_attributes":${JSON.stringify(attrs("marketing", { cid: "v_big_5" }))},"extra":${nestedText(10_000, inner)}}`;
    const post = async (inner: string) => {
      const raw = text(inner);
      const r = await h.t.call("POST", "/v1/sources/engine", { raw, headers: { "x-shopify-topic": "orders/paid", "x-shopify-shop-domain": `${w.slug}.example.com`, "x-shopify-hmac-sha256": signShopifyBody(raw, w.engineSecret) } });
      assert.equal(r.status, 202, r.text);
    };
    await reset(h.t);
    await post('{"leaf":1}');
    assert.deepEqual((await a.read()).map((r) => r.order_id), ["big5"], "readable without an email");
    await both(() => post(`{"email":"${TOP}"}`), () => erasePerson(h.t.deps, w.workspaceId, { email: TOP }), [], "an email 10,000 levels down");
  });
});
