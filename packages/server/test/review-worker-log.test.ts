// Review 6 Dec 2026, Lows: the worker loop logged only the error's class name, which tells an operator nothing ("Error"). It now logs the class, the SQLSTATE or errno code,
// the cause's class and code, and the constraint, and never the message (a database error's message holds the failing statement and its parameters).
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Deps } from "../src/deps.ts";
import { workerLoop } from "../src/worker.ts";

describe("worker loop error log", () => {
  it("names the failure by class, code, cause and constraint, and leaks no message or parameter", async () => {
    const lines: Record<string, unknown>[] = [];
    const cause = Object.assign(new Error('insert into "events" ... params: jane.doe@example.com, +15005550006'), { name: "error", code: "23505", constraint: "events_event_id_uq" });
    const failure = Object.assign(new Error('Failed query: select ... params: jane.doe@example.com'), { name: "DrizzleQueryError", cause });
    const ac = new AbortController();
    const deps = { db: { select: () => { throw failure; } }, log: (l: Record<string, unknown>) => { lines.push(l); ac.abort(); } } as unknown as Deps;
    await workerLoop(deps, { signal: ac.signal, pollMs: 5 });
    const line = lines.find((l) => l.msg === "worker cycle failed");
    assert.ok(line, JSON.stringify(lines));
    assert.equal(line.error, "DrizzleQueryError");
    assert.equal(line.cause, "error");
    assert.equal(line.cause_code, "23505");
    assert.equal(line.constraint, "events_event_id_uq");
    assert.ok(!JSON.stringify(lines).includes("jane.doe"), "a parameter reached the log");
    assert.ok(!JSON.stringify(lines).includes("5550006"), "a parameter reached the log");
  });
});
