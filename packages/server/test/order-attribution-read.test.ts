// The attribution app's read runs with PostgreSQL's just-in-time compiler off, for its own statement only.
// Why: the planner prices the read-time lookups of a page above its compile thresholds, and compiling a page of 500 facts took about ten times as long as reading it.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { sql } from "drizzle-orm";
import { listOrderAttribution } from "../src/order-attribution.ts";
import { api, attrs, startAttribution } from "./attribution-harness.ts";
import { countPoolSql } from "./helpers.ts";

describe("order attribution: the read and the just-in-time compiler", () => {
  let s: Awaited<ReturnType<typeof startAttribution>>;
  before(async () => { s = await startAttribution(); });
  after(async () => { await s.t.drop(); });

  it("reads a page in one transaction with the compiler off, and the connection keeps the setting of the server", async () => {
    const a = api(s.t, s.w);
    await a.postOrder("j1", attrs("marketing", { cid: "v_j1" }));
    await a.postOrder("j2", attrs("analytics", { cid: "v_j2" }));
    const settingOf = async () => (await s.t.deps.db.execute<{ jit: string }>(sql`SHOW jit`)).rows[0]!.jit;
    const server = await settingOf();
    const off = countPoolSql(s.t.db.$client, /^\s*SET LOCAL jit = off\s*$/i);
    const all = countPoolSql(s.t.db.$client);
    try {
      const page = await listOrderAttribution(s.t.deps, s.w.workspaceId, { limit: 500 });
      assert.deepEqual(page?.rows.map((r) => [r.order_id, r.consent_scope]), [["j1", "marketing"], ["j2", "analytics"]]);
      assert.equal(off.count, 1, "the setting is sent once");
      assert.equal(all.count, 4, "begin, the setting, the read, commit");
      const next = await listOrderAttribution(s.t.deps, s.w.workspaceId, { limit: 1 });
      assert.deepEqual(next?.rows.map((r) => r.order_id), ["j1"]);
      assert.deepEqual((await listOrderAttribution(s.t.deps, s.w.workspaceId, { limit: 1, cursor: next!.next_cursor! }))?.rows.map((r) => r.order_id), ["j2"], "a cursor still pages");
    } finally {
      off.restore(); all.restore();
    }
    assert.equal(await settingOf(), server, "SET LOCAL ends with the transaction");
  });
});
