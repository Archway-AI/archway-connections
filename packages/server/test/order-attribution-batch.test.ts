// The refusals that one request states are kept by their full key (kind, subject, scope and the message that stated them).
// A request that holds a message again (one that is sent again) and a new message about one visitor must write the refusal of the new message, in whatever order it holds them.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { api, attrs, CLOCK, DENIED, reset, setClock, startAttribution } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
before(async () => { h = await startAttribution(); a = api(h.t, h.w); });
after(async () => { await h.t.drop(); });

const V = "v_batch_1";
const at = (hhmm: string) => `2026-12-06T${hhmm}:00Z`;
// The first denial is sent when it occurred. Sent again at noon, it takes effect at noon (the difference of the clocks is added to its time).
const FIRST = { event_id: "denial_01", event_name: "consent_updated", occurred_at: at("10:00"), sent_at: at("10:00"), identity: { instance_id: V }, consent: DENIED };
// The second denial occurred at 11:30, after the order, and states no sending time.
const SECOND = { event_id: "denial_02", event_name: "consent_updated", occurred_at: at("11:30"), identity: { instance_id: V }, consent: DENIED };
const ORDER = "bt1";

async function sequence(events: Record<string, unknown>[], one: "batch" | "each"): Promise<string[]> {
  await reset(h.t);
  setClock(at("10:00"));
  await a.track(FIRST);
  setClock(CLOCK);
  await a.postOrder(ORDER, attrs("marketing", { cid: V }));
  assert.deepEqual((await a.read()).map((r) => r.order_id), [ORDER], "readable before the denial at 11:30 is received");
  if (one === "batch") {
    const r = await h.t.call("POST", "/v1/b", { key: h.w.writeKey, body: { events } });
    assert.equal(r.status, 202, r.text);
  } else {
    for (const e of events) await a.track(e);
  }
  return (await a.read()).map((r) => r.order_id);
}

describe("a request that holds a message again and a new denial of one visitor", () => {
  for (const [name, events] of [["the message again, then the new denial", [FIRST, SECOND]], ["the new denial, then the message again", [SECOND, FIRST]]] as const) {
    it(`${name}, in one batch: the order is hidden, as when each is sent in a request of its own`, async () => {
      assert.deepEqual(await sequence([...events], "each"), [], "one by one");
      assert.deepEqual(await sequence([...events], "batch"), [], "in one batch");
    });
  }
});

describe("the same request with the writer that merges the rows of one call by subject and scope", () => {
  it("loses the new denial: the order stays readable, which the test above notices", async () => {
    h.t.deps.attributionVariant = "reduced";
    try {
      assert.deepEqual(await sequence([FIRST, SECOND], "batch"), [ORDER]);
    } finally {
      h.t.deps.attributionVariant = undefined;
    }
  });
});
