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

describe("pre-auth rate limits", () => {
  let t: TestApp;
  const now = new Date("2026-12-06T12:00:00Z");
  before(async () => {
    t = await createTestApp({ trustProxy: false, cdpEnabled: true, now: () => now });
  });
  after(async () => { await t.drop(); });

  const peer = (remoteAddress: string) => ({ incoming: { socket: { remoteAddress } } });
  for (const path of ["/v1/sources/engine", "/v1/sources/webhooks/unknown/invalid"]) {
    it(`${path} isolates socket peers and ignores spoofed forwarding headers`, async () => {
      const post = async (ip: string, spoof: string) => (await t.app.request(path, {
        method: "POST", headers: { "x-forwarded-for": spoof, "x-real-ip": spoof },
      }, peer(ip))).status;
      for (let i = 0; i < 1200; i++) assert.equal(await post("192.0.2.1", "198.51.100.1"), 401);
      assert.equal(await post("192.0.2.1", "198.51.100.2"), 429);
      assert.equal(await post("2001:db8::2", "198.51.100.1"), 401);
    });
  }

  it("anonymous eligibility isolates peers even when callers rotate CIDs", async () => {
    const { workspaceId } = await seedWorkspace(t);
    const get = async (ip: string, cid: number) => (await t.app.request(
      `/v1/in-app/eligible?workspace_id=${workspaceId}`,
      { headers: { "x-archway-cid": String(cid) } }, peer(ip),
    )).status;
    for (let i = 0; i < 600; i++) assert.equal(await get("192.0.2.1", i), 200);
    assert.equal(await get("192.0.2.1", 600), 429);
    assert.equal(await get("192.0.2.2", 601), 200);
  });

  it("trusts only the rightmost proxy hop, falling back to the peer for malformed hops", async () => {
    const app = createApp({ ...t.deps, trustProxy: true });
    const post = async (xff: string) => (await app.request("/v1/sources/engine", {
      method: "POST", headers: { "x-forwarded-for": xff },
    }, peer("192.0.2.1"))).status;
    for (let i = 0; i < 1200; i++) assert.equal(await post("198.51.100.1, 192.0.2.1"), 401);
    assert.equal(await post("198.51.100.2, 192.0.2.1"), 429);
    assert.equal(await post("198.51.100.2, 192.0.2.2"), 401);
    assert.equal(await post("198.51.100.2, invalid"), 429);
  });
});
