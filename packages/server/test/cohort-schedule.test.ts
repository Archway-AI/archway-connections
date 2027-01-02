import assert from "node:assert/strict";
import { it } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runCohortBatch } from "../src/cdp/cohort-schedule.ts";

it("lets other workspaces drain urgent syncs while a destination stalls", async () => {
  const release = Promise.withResolvers<void>();
  const started: string[] = [];
  const running = runCohortBatch([
    { workspace_id: "west", id: "slow", priority: "urgent" },
    { workspace_id: "east", id: "failed", priority: "urgent" },
    { workspace_id: "south", id: "third", priority: "urgent" },
    { workspace_id: "west", id: "same-store", priority: "urgent" },
    { workspace_id: "east", id: "retry", priority: "urgent" },
    { workspace_id: "south", id: "ordinary", priority: "normal" },
  ], async ({ id }) => {
    started.push(id);
    if (id === "slow") await release.promise;
    if (id === "failed") throw new Error("Offline");
  });
  assert.deepEqual(started, ["slow", "failed"]);
  await setImmediate();
  assert.deepEqual(started, ["slow", "failed", "third", "retry"]);
  release.resolve();
  assert.equal(await running, 1);
  assert.deepEqual(started, ["slow", "failed", "third", "retry", "same-store", "ordinary"]);
});

it("starts at most two workspaces at once and attempts every selected sync once", async () => {
  const rows = Array.from({ length: 25 }, (_, i) => ({
    workspace_id: String(i), id: String(i), priority: "normal" as const,
  }));
  const seen: string[] = [];
  let active = 0;
  let peak = 0;
  const failures = await runCohortBatch(rows, async ({ id }) => {
    peak = Math.max(peak, ++active);
    seen.push(id);
    await setImmediate();
    active--;
  });
  assert.equal(failures, 0);
  assert.equal(peak, 2);
  assert.deepEqual(seen, rows.map(row => row.id));
});

it("only resumes mixed syncs with capacity left after the urgent phase", async () => {
  const seen: string[] = [];
  const failed = await runCohortBatch([
    { workspace_id: "first", id: "full", priority: "urgent", has_normal: true },
    { workspace_id: "first", id: "part", priority: "urgent", has_normal: true },
    { workspace_id: "first", id: "error", priority: "urgent", has_normal: true },
    { workspace_id: "first", id: "only", priority: "urgent", has_normal: false },
    { workspace_id: "first", id: "regular", priority: "normal", has_normal: true },
  ], async ({ id, priority }, budget) => {
    seen.push([id, priority, budget].join(" "));
    if (id === "error") throw new Error("Offline");
    return { remaining: id === "full" ? 0 : budget - 3 };
  });
  assert.equal(failed, 1);
  assert.deepEqual(seen, [
    "full urgent 20", "part urgent 20", "error urgent 20", "only urgent 20",
    "part normal 17", "regular normal 20",
  ]);
});

it("reports which phase failed without a diagnostic failure interrupting other work", async () => {
  const failures: string[] = [];
  const visits: string[] = [];
  const failed = await runCohortBatch([
    { workspace_id: "one", id: "both", priority: "urgent", has_normal: true },
    { workspace_id: "one", id: "later", priority: "normal" },
  ], async ({ id, priority }, budget) => {
    visits.push(id);
    if (id === "both" && priority === "normal") throw new Error("offline");
    return { remaining: budget - 1 };
  }, ({ id, priority }) => {
    failures.push(id + " " + priority);
    throw new Error("log sink offline");
  });
  assert.equal(failed, 1);
  assert.deepEqual(failures, ["both normal"]);
  assert.deepEqual(visits, ["both", "both", "later"]);
});

it("reuses only an unstarted urgent slot, including the sibling's own remaining budget", async () => {
  const seen: string[] = [];
  const failed = await runCohortBatch([
    { workspace_id: "one", id: "held", priority: "urgent", sibling_id: "sibling", sibling_has_normal: true },
    { workspace_id: "one", id: "partial", priority: "urgent", sibling_id: "unused" },
    { workspace_id: "one", id: "busy", priority: "urgent", sibling_id: "selected" },
    { workspace_id: "one", id: "selected", priority: "urgent", has_normal: true, sibling_id: "only-urgent" },
    { workspace_id: "one", id: "normal", priority: "normal", sibling_id: "other" },
  ], async ({ id, priority }, budget) => {
    seen.push([id, priority, budget].join(" "));
    if (id === "sibling" || id === "only-urgent") return { remaining: budget - 7 };
    return { remaining: 0, lockedBeforeStart: id !== "partial" };
  });
  assert.equal(failed, 0);
  assert.deepEqual(seen, [
    "held urgent 20", "sibling urgent 20", "partial urgent 20", "busy urgent 20", "selected urgent 20",
    "only-urgent urgent 20", "sibling normal 13", "normal normal 20",
  ]);
});
