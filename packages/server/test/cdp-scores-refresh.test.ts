import assert from "node:assert/strict";
import { test } from "node:test";
import type { Deps } from "../src/deps.ts";
import { refreshWorkspaceScores, scoresRefreshIntervalMs, startScoresRefresh } from "../src/worker-process.ts";

type Line = Record<string, unknown>;
const depsWith = (cdpEnabled: boolean, lines: Line[] = []) => ({ cdpEnabled, log: (line: Line) => lines.push(line) }) as unknown as Deps;

test("the scheduled score refresh is off unless CDP is enabled and an interval above zero is set", () => {
  assert.equal(scoresRefreshIntervalMs({}, true), undefined);
  assert.equal(scoresRefreshIntervalMs({ CDP_SCORES_INTERVAL_MS: "" }, true), undefined);
  assert.equal(scoresRefreshIntervalMs({ CDP_SCORES_INTERVAL_MS: "0" }, true), undefined);
  assert.equal(scoresRefreshIntervalMs({ CDP_SCORES_INTERVAL_MS: "-60000" }, true), undefined);
  assert.equal(scoresRefreshIntervalMs({ CDP_SCORES_INTERVAL_MS: "3600000" }, false), undefined);
  assert.equal(scoresRefreshIntervalMs({ CDP_SCORES_INTERVAL_MS: "3600000" }, true), 3_600_000);
  assert.equal(scoresRefreshIntervalMs({ CDP_SCORES_INTERVAL_MS: "50" }, true), 10_000);
  assert.throws(() => scoresRefreshIntervalMs({ CDP_SCORES_INTERVAL_MS: "hourly" }, true), /CDP_SCORES_INTERVAL_MS/);
});

test("starts one scheduled refresh only when the interval says so, and the schedule runs every workspace", async () => {
  const scheduled: { intervalMs: number; run: () => Promise<void> }[] = [];
  const schedule = (intervalMs: number, run: () => Promise<void>) => { scheduled.push({ intervalMs, run }); };
  const computed: string[] = [];
  const hooks = { workspaceIds: async () => ["a", "b"], compute: async (_: Deps, id: string) => { computed.push(id); } };
  const signal = new AbortController().signal;

  assert.equal(startScoresRefresh(depsWith(true), {}, signal, schedule, hooks), false);
  assert.equal(startScoresRefresh(depsWith(false), { CDP_SCORES_INTERVAL_MS: "60000" }, signal, schedule, hooks), false);
  assert.equal(scheduled.length, 0);

  assert.equal(startScoresRefresh(depsWith(true), { CDP_SCORES_INTERVAL_MS: "60000" }, signal, schedule, hooks), true);
  assert.deepEqual(scheduled.map((entry) => entry.intervalMs), [60_000]);
  await scheduled[0]!.run();
  assert.deepEqual(computed, ["a", "b"]);
});

test("a workspace that fails does not stop the others and is logged by id", async () => {
  const lines: Line[] = [];
  const computed: string[] = [];
  const result = await refreshWorkspaceScores(depsWith(true, lines), new AbortController().signal, {
    workspaceIds: async () => ["a", "b", "c"],
    compute: async (_, id) => {
      computed.push(id);
      if (id === "b") throw new Error("ambiguous_currency");
    },
  });
  assert.deepEqual(computed, ["a", "b", "c"]);
  assert.deepEqual(result, { refreshed: 2, failed: 1 });
  const failures = lines.filter((line) => line.level === "warn");
  assert.equal(failures.length, 1);
  assert.equal(failures[0]!.workspace_id, "b");
});

test("stops between workspaces once the worker is shutting down, and survives a failed listing", async () => {
  const abort = new AbortController();
  const computed: string[] = [];
  const result = await refreshWorkspaceScores(depsWith(true), abort.signal, {
    workspaceIds: async () => ["a", "b", "c"],
    compute: async (_, id) => {
      computed.push(id);
      abort.abort();
    },
  });
  assert.deepEqual(computed, ["a"]);
  assert.deepEqual(result, { refreshed: 1, failed: 0 });

  const lines: Line[] = [];
  const listing = await refreshWorkspaceScores(depsWith(true, lines), new AbortController().signal, {
    workspaceIds: async () => { throw new Error("database unavailable"); },
    compute: async () => { throw new Error("must not run"); },
  });
  assert.deepEqual(listing, { refreshed: 0, failed: 0 });
  assert.equal(lines.filter((line) => line.level === "warn").length, 1);
});
