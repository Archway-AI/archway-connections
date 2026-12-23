// The retention of events does not wait for the prune of attribution. On `main` one pass of the retention job always deletes the events that are past their retention. A prune of attribution that throws (a statement
// timeout on a large table, a deadlock) must not stop that: it is logged with no personal data, the result says that it failed, and the old events are deleted in the same pass. The prune of attribution reads no
// event, so it needs none that the deletion removes. The next pass, with the fault gone, removes what the failed one left.
import assert from "node:assert/strict";
import { after, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { pruneOnce } from "../src/lifecycle.ts";
import { api, attrs, CLOCK, reset, setClock, startAttribution } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
before(async () => { h = await startAttribution(); a = api(h.t, h.w); });
after(async () => { await h.t.drop(); });
beforeEach(async () => { await reset(h.t); });

const day = (n: number) => new Date(CLOCK.getTime() + n * 86_400_000);
const run = (text: string) => h.t.deps.db.execute(sql.raw(text));
const count = async (table: string) => Number(((await run(`select count(*)::int as n from ${table}`)) as unknown as { rows: { n: number }[] }).rows[0]!.n);
/** Makes every delete from the facts of attribution fail (the prune removes a fact past the retention with one), or works again. */
async function failPrune(on: boolean): Promise<void> {
  await run("drop trigger if exists fail_attribution on order_attribution");
  if (!on) return;
  await run(`create or replace function fail_attribution() returns trigger language plpgsql as $$ begin raise exception 'prune refused for buyer secret@example.test'; end $$`);
  await run("create trigger fail_attribution before delete on order_attribution for each row execute function fail_attribution()");
}
/** An event and an order that are past their retention after 91 days. */
async function oldData(): Promise<void> {
  await a.track({ event_id: "old_page_01", event_name: "page_view", identity: { instance_id: "v_old" } });
  await a.postOrder("pf1", attrs("marketing", { cid: "v_old" }));
  assert.equal(await count("events"), 2, "the page view and the order's event");
  assert.equal(await count("order_attribution"), 1);
  setClock(day(91));
}

describe("a prune of attribution that throws does not stop the deletion of old events", () => {
  it("the old events are deleted in the same pass, the failure is logged without personal data, and the result says that the prune failed", async () => {
    await oldData();
    await failPrune(true);
    const lines: Record<string, unknown>[] = [];
    h.t.deps.log = (line) => { lines.push(line); };
    const result = await pruneOnce(h.t.deps);
    assert.equal(await count("events"), 0, "the events past their retention are deleted");
    assert.equal(result.events, 2);
    assert.equal(result.attributionFailed, true);
    assert.equal(await count("order_attribution"), 1, "the fact is still there: its prune failed");
    const failed = lines.filter((l) => l.msg === "attribution prune failed");
    assert.equal(failed.length, 1);
    assert.equal(failed[0]!.level, "warn");
    const text = JSON.stringify(lines);
    for (const personal of ["secret@example.test", "v_old", "pf1", "prune refused"]) assert.equal(text.includes(personal), false, `the log holds no ${personal}`);
  });

  it("the next pass, with the fault gone, removes the fact, and its result carries no failure", async () => {
    await oldData();
    await failPrune(true);
    await pruneOnce(h.t.deps);
    await failPrune(false);
    const again = await pruneOnce(h.t.deps);
    assert.equal(await count("order_attribution"), 0);
    assert.equal("attributionFailed" in again, false);
  });

  it("a pass in which nothing fails has the result that it always had", async () => {
    await oldData();
    const result = await pruneOnce(h.t.deps);
    assert.deepEqual(Object.keys(result).sort(), ["deliveries", "events", "log"]);
    assert.equal(await count("events"), 0);
    assert.equal(await count("order_attribution"), 0);
  });
});
