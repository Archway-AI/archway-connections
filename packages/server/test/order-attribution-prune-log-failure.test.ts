// The warning of a failed prune of attribution is written after the deletion of old events, so a logger that fails cannot stop that deletion. On `main` one pass of the retention job deletes every event past its
// retention and writes no log line. The logger of production is `process.stdout.write` with no guard, and a logger can throw (a closed pipe, a transport that fails). This must not leave old events in the database,
// and it must not hide an error of the deletion itself, which still reaches the caller as on `main`.
import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { pruneOnce } from "../src/lifecycle.ts";
import { api, attrs, CLOCK, reset, setClock, startAttribution } from "./attribution-harness.ts";

let h: Awaited<ReturnType<typeof startAttribution>>;
let a: ReturnType<typeof api>;
before(async () => { h = await startAttribution(); a = api(h.t, h.w); });
after(async () => { await h.t.drop(); });
beforeEach(async () => { await reset(h.t); });
afterEach(async () => { await run("drop trigger if exists fail_event_delete on events"); });

const day = (n: number) => new Date(CLOCK.getTime() + n * 86_400_000);
const run = (text: string) => h.t.deps.db.execute(sql.raw(text));
const count = async (table: string) => Number(((await run(`select count(*)::int as n from ${table}`)) as unknown as { rows: { n: number }[] }).rows[0]!.n);
/** Makes every delete from the facts of attribution fail (the prune removes a fact past the retention with one). */
async function failPrune(): Promise<void> {
  await run(`create or replace function fail_attribution() returns trigger language plpgsql as $$ begin raise exception 'prune refused'; end $$`);
  await run("create trigger fail_attribution before delete on order_attribution for each row execute function fail_attribution()");
}
/** Makes every delete from the events fail. */
async function failEventDelete(): Promise<void> {
  await run(`create or replace function fail_event_delete() returns trigger language plpgsql as $$ begin raise exception 'events refused'; end $$`);
  await run("create trigger fail_event_delete before delete on events for each row execute function fail_event_delete()");
}
/** Five page views and an order (six events) that are past their retention after 91 days. A batch of two is then three batches. */
async function oldData(): Promise<void> {
  for (let i = 0; i < 5; i++) await a.track({ event_id: `old_page_${i}`, event_name: "page_view", identity: { instance_id: `v_old_${i}` } });
  await a.postOrder("pf1", attrs("marketing", { cid: "v_old_0" }));
  assert.equal(await count("events"), 6);
  assert.equal(await count("order_attribution"), 1);
  setClock(day(91));
}
const throwing = (calls: unknown[]) => (line: Record<string, unknown>) => { calls.push(line); throw new Error("logger refused: pipe closed"); };

describe("a logger that fails does not stop the deletion of old events", () => {
  it("a prune of attribution that throws and a logger that throws, with more old events than one batch: every old event is deleted, and the warning was attempted once", async () => {
    await oldData();
    await failPrune();
    const calls: unknown[] = [];
    h.t.deps.log = throwing(calls);
    const result = await pruneOnce(h.t.deps, undefined, { batch: 2 });
    assert.equal(await count("events"), 0, "every event past its retention is deleted");
    assert.equal(result.events, 6);
    assert.equal(result.attributionFailed, true);
    assert.equal(calls.length, 1, "the warning is written once, after the deletion");
  });

  it("a logger that works still gets the one warning, with the facts of the error and nothing else", async () => {
    await oldData();
    await failPrune();
    const lines: Record<string, unknown>[] = [];
    h.t.deps.log = (line) => { lines.push(line); };
    await pruneOnce(h.t.deps, undefined, { batch: 2 });
    assert.equal(await count("events"), 0);
    assert.equal(lines.length, 1);
    assert.equal(lines[0]!.msg, "attribution prune failed");
    assert.equal(lines[0]!.level, "warn");
    assert.equal(lines[0]!.cause_code, "P0001");
    assert.equal(JSON.stringify(lines).includes("prune refused"), false, "the message of the database is not logged");
  });

  it("an error of the deletion reaches the caller, and a logger that throws does not hide it", async () => {
    await oldData();
    await failPrune();
    await failEventDelete();
    const calls: unknown[] = [];
    h.t.deps.log = throwing(calls);
    await assert.rejects(() => pruneOnce(h.t.deps, undefined, { batch: 2 }), (e: unknown) => {
      const text = `${(e as Error).message} ${String((e as { cause?: { message?: string } }).cause?.message ?? "")}`;
      assert.equal(text.includes("logger refused"), false, "the error of the logger is not the one that the caller gets");
      assert.match(text, /events refused|Failed query/);
      return true;
    });
    assert.equal(calls.length, 1, "the warning of the failed prune is still written when the deletion throws");
  });

  it("an error of the deletion reaches the caller when the prune of attribution did not fail", async () => {
    await oldData();
    await failEventDelete();
    await assert.rejects(() => pruneOnce(h.t.deps, undefined, { batch: 2 }));
    assert.equal(await count("events"), 6, "nothing was deleted");
  });
});
