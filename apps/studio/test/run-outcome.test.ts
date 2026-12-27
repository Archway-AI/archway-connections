import assert from "node:assert/strict";
import { it } from "node:test";
import { warehouseOutcome } from "../src/app/syncs/run-outcome.ts";
import type { RetlRun } from "../src/lib/types.ts";

const run: RetlRun = {
  id: "run", sync_id: "sync", trigger: "manual", status: "cancelled", can_cancel: false,
  started_at: "2026-12-27T06:00:00.000Z", finished_at: "2026-12-27T06:00:01.000Z", summary: null,
};

it("distinguishes a cancelled sync from a stopped or finished warehouse query", () => {
  const pending = "Warehouse stop unconfirmed. The query may still be running.";
  assert.equal(warehouseOutcome(run), pending);
  assert.equal(warehouseOutcome({ ...run, warehouse_stop: "unconfirmed" }), pending);
  assert.equal(warehouseOutcome({ ...run, warehouse_stop: "stopped" }), "The warehouse confirmed the query stopped.");
  assert.equal(warehouseOutcome({ ...run, warehouse_stop: "finished" }),
    "The warehouse finished the query. Connections discarded the results.");
});

it("does not confirm a stop on an incomplete or contradictory run receipt", () => {
  const stopped = { ...run, warehouse_stop: "stopped" } as const;
  assert.match(warehouseOutcome({ ...stopped, finished_at: null }), /could not be confirmed/);
  assert.match(warehouseOutcome({ ...stopped, can_cancel: true }), /could not be confirmed/);
  assert.match(warehouseOutcome({ ...stopped, status: "reading" }), /could not be confirmed/);
});
