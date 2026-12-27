// What a message states and names is read after the normalizer, so every spelling that the normalizer accepts is read, and a field that attribution does not read can never hide it.
// Each case spells one part of an event in another way that the normalizer accepts (the event id, the times, the visitor, the user, the traits, the consent, the order, the checkout) and posts it twice:
// as it is, and with a context field that fails validation. The two must state the same refusals and the same links, and they must equal what the plain spelling states.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { reset, startAttribution } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
before(async () => { h = await startAttribution(); });
after(async () => { await h.t.drop(); });

type Event = Record<string, unknown>;
const at = (hhmm: string) => `2026-12-06T${hhmm}:00Z`;
const CONSENT = { scope: "analytics" };
const CATEGORIES = { analytics: true, marketing: false };
const SEGMENT = { categoryPreferences: { Analytics: true, Advertising: false } };

/** The plain spelling: canonical names for everything. It refuses marketing (a message that refuses everything stores no link), names an order and a checkout, and carries every kind of person key. */
const base = (): Event => ({
  event_id: "alias_evt_1", event_name: "purchase", type: "track", occurred_at: at("10:59"), sent_at: "2026-12-06T10:59:30Z",
  identity: { instance_id: "v_alias_1", user_id: "cu_alias_1" }, traits: { email: "alias@example.test", phone: "+1 555 040 1001" }, consent: CONSENT,
  properties: { order_id: "o_alias_1", checkout_id: "co_alias_1", currency: "USD", value_minor: 4250 },
});
const without = (event: Event, ...keys: string[]): Event => Object.fromEntries(Object.entries(event).filter(([k]) => !keys.includes(k)));
const withIdentity = (event: Event, change: Record<string, unknown>): Event => ({ ...event, identity: { ...(event.identity as Event), ...change } });
const withoutIdentity = (event: Event, key: string): Event => ({ ...event, identity: Object.fromEntries(Object.entries(event.identity as Event).filter(([k]) => k !== key)) });
const withProperties = (event: Event, change: Record<string, unknown>, ...drop: string[]): Event => ({ ...event, properties: { ...Object.fromEntries(Object.entries(event.properties as Event).filter(([k]) => !drop.includes(k))), ...change } });

/** Every spelling, as a change of the plain event. `plain` marks a spelling whose event is the same message as the plain one, so its rows must equal the plain rows. */
const SPELLINGS: { name: string; event: () => Event; plain?: false }[] = [
  { name: "the event id as `id`", event: () => ({ ...without(base(), "event_id"), id: "alias_evt_1" }) },
  { name: "the event id as `messageId`", event: () => ({ ...without(base(), "event_id"), messageId: "alias_evt_1" }) },
  { name: "the time as `timestamp`", event: () => ({ ...without(base(), "occurred_at"), timestamp: at("10:59") }) },
  { name: "the time as `originalTimestamp`", event: () => ({ ...without(base(), "occurred_at"), originalTimestamp: at("10:59") }) },
  { name: "the sent time as `sentAt`", event: () => ({ ...without(base(), "sent_at"), sentAt: "2026-12-06T10:59:30Z" }) },
  { name: "the visitor as `clientId`", event: () => ({ ...withoutIdentity(base(), "instance_id"), clientId: "v_alias_1" }) },
  { name: "the visitor as `client_id`", event: () => ({ ...withoutIdentity(base(), "instance_id"), client_id: "v_alias_1" }) },
  { name: "the visitor as `anonymous_id`", event: () => ({ ...withoutIdentity(base(), "instance_id"), anonymous_id: "v_alias_1" }) },
  { name: "the visitor as `anonymousId`", event: () => ({ ...withoutIdentity(base(), "instance_id"), anonymousId: "v_alias_1" }) },
  { name: "the visitor as `instance_id` at the top level", event: () => ({ ...withoutIdentity(base(), "instance_id"), instance_id: "v_alias_1" }) },
  { name: "the visitor as `identity.anonymous_id`", event: () => withIdentity(withoutIdentity(base(), "instance_id"), { anonymous_id: "v_alias_1" }) },
  { name: "the visitor as `identity.anonymousId`", event: () => withIdentity(withoutIdentity(base(), "instance_id"), { anonymousId: "v_alias_1" }) },
  { name: "the user as `userId`", event: () => ({ ...withoutIdentity(base(), "user_id"), userId: "cu_alias_1" }) },
  { name: "the user as `user_id` at the top level", event: () => ({ ...withoutIdentity(base(), "user_id"), user_id: "cu_alias_1" }) },
  { name: "the user as `context.archway.user_id`", event: () => ({ ...withoutIdentity(base(), "user_id"), context: { archway: { user_id: "cu_alias_1" } } }) },
  { name: "the email and phone as the traits of an identify, in its properties", event: () => ({ ...without(base(), "traits", "event_name"), type: "identify", event_name: "identify", properties: { traits: { email: "alias@example.test", phone: "+1 555 040 1001" }, order_id: "o_alias_1", checkout_id: "co_alias_1" } }), plain: false },
  { name: "the consent as categories", event: () => ({ ...base(), consent: CATEGORIES }) },
  { name: "the consent as `context.consent` of Segment", event: () => ({ ...without(base(), "consent"), context: { consent: SEGMENT } }) },
  { name: "the consent as the nested consent of the Pixel", event: () => ({ ...without(base(), "consent"), context: { archway: { consent: CONSENT } } }) },
  { name: "the order as `orderId`", event: () => withProperties(base(), { orderId: "o_alias_1" }, "order_id") },
  { name: "the order as a conversion key", event: () => withProperties(base(), { conversion_key: "order:o_alias_1" }, "order_id") },
  // The message as received names the global id and its bare id; the plain event names the bare id only, so its rows are a subset and are not compared.
  { name: "the order as a Shopify global id", event: () => withProperties(base(), { order_id: "gid://shopify/Order/o_alias_1" }), plain: false },
  { name: "the order as the id of the event (purchase_<order>)", event: () => ({ ...withProperties(base(), {}, "order_id"), event_id: "purchase_o_alias_1" }), plain: false },
  {
    name: "the order, the checkout and the traits in the `data` of a Shopify event",
    event: () => ({ ...without(base(), "properties", "traits", "event_name"), event_name: "checkout_completed", data: { checkout: { token: "co_alias_1", order: { id: "gid://shopify/Order/o_alias_1" }, email: "alias@example.test", phone: "+1 555 040 1001", totalPrice: { amount: "42.50", currencyCode: "USD" } } } }),
  },
];

// The source of a dated refusal is the message that stated it, which is a hash of everything the statement is computed from; two events with different content are two messages, so it is not compared here.
const rowsOf = async () => ({
  refusals: (await h.t.db.execute(sql`select kind, subject_hash, scope, covers_until from attribution_refusals order by 1, 2, 3`)).rows,
  links: (await h.t.db.execute(sql`select anchor_hash, key_hash from attribution_links order by 1, 2`)).rows,
});
const send = async (event: Event) => { await reset(h.t); await h.t.call("POST", "/v1/track", { key: h.w.writeKey, body: event }); return rowsOf(); };
const withDefect = (event: Event): Event => ({ ...event, context: { ...((event.context as Event | undefined) ?? {}), title: 123 } });

describe("every spelling that the normalizer accepts is read, also when a field that attribution does not read fails", () => {
  it("the plain event states an order and a checkout for good, its visitor from its time, and links each to every key", async () => {
    const plain = await send(base());
    assert.deepEqual(plain.refusals.map((r) => r.kind).sort(), ["checkout", "order", "visitor"]);
    assert.ok(plain.links.length >= 6, `links of the order and of the checkout to each other and to the person keys: ${plain.links.length}`);
    assert.deepEqual(await send(withDefect(base())), plain, "a context field that fails validation changes nothing");
  });
  for (const spelling of SPELLINGS) {
    it(`${spelling.name}: the same refusals and links with and without a failing context field${spelling.plain === false ? "" : ", and those of the plain event"}`, async () => {
      const plain = await send(base());
      const spelled = await send(spelling.event());
      assert.ok(spelled.refusals.length > 0 && spelled.links.length > 0, "the spelling states and names something");
      assert.deepEqual(await send(withDefect(spelling.event())), spelled, "with a context field that fails validation");
      if (spelling.plain !== false) assert.deepEqual(spelled, plain, "the plain event");
    });
  }
});
