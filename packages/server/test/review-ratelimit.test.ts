// Review 6 Dec 2026, Lows: the public rate limiter lived in one process's memory, so N API processes (or serverless instances) allowed N times the limit and a restart forgot every count.
// The count is now kept in Postgres, so every process draws on the same window.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createApp } from "../src/app.ts";
import { createTestApp, evt, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

describe("the public rate limit is shared by every API process", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  let now = new Date("2026-12-06T12:00:00Z");
  let key = "";
  before(async () => {
    t = await createTestApp({ now: () => now });
    w = await seedWorkspace(t);
    const small = await t.call("POST", `/admin/v1/workspaces/${w.slug}/sources`, { admin: true, body: { kind: "http", name: "tiny", rate_limit_per_minute: 4 } });
    key = small.json.write_key as string;
  });
  after(async () => { await t.drop(); });

  // A second createApp over the same database is a second API process: it has its own memory and shares only Postgres.
  const other = () => createApp(t.deps);
  const post = async (app: { request: (p: string, i: RequestInit) => Response | Promise<Response> }) =>
    (await app.request("/v1/track", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(evt()) })).status;

  it("two processes together allow the limit, not twice the limit", async () => {
    const a = t.app, b = other();
    const codes = [await post(a), await post(b), await post(a), await post(b), await post(a), await post(b)];
    assert.deepEqual(codes, [202, 202, 202, 202, 429, 429]);
  });
  it("a process started after the window opened sees the count already spent", async () => {
    assert.equal(await post(other()), 429);
  });
  it("the window ends after a minute, for every process", async () => {
    now = new Date(now.getTime() + 61_000);
    assert.equal(await post(other()), 202);
    assert.equal(await post(t.app), 202);
  });
  it("answers Retry-After with the seconds left in the window", async () => {
    for (let i = 0; i < 4; i++) await post(t.app);
    const res = await t.app.request("/v1/track", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(evt()) });
    assert.equal(res.status, 429);
    const wait = Number(res.headers.get("retry-after"));
    assert.ok(wait >= 1 && wait <= 60, `retry-after ${wait}`);
  });
});
