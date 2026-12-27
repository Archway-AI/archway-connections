import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";
import { runWorkerOnce } from "../src/worker.ts";

const AD_PAGE = "https://shop.example.com/?ad_id=A7&gclid=G1";
const contains = (value: string) => ({ op: "contains", path: "context.page_url", value });

/** The consent gate removes fields before a filter reads them, so a filter that does not match may only mean that consent is missing. */
describe("an event filter and a refusal", () => {
  let t: TestApp;
  before(async () => {
    t = await createTestApp({ adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing"), fake_analytics: fakeAdapter("fake_analytics", "analytics") } });
  });
  after(() => t.drop());

  let n = 0;
  const setUp = async (filter: Record<string, unknown>, type = "fake_marketing") => {
    const w = await seedWorkspace(t, { slug: `filter-${++n}`, destinations: [{ type, name: "ads", filter }] });
    const server = await t.call("POST", `/admin/v1/workspaces/${w.slug}/sources`, { admin: true, body: { kind: "http", name: "server" } });
    const event_id = `filter_visit_${n}`;
    const send = async (source: "web" | "server", scope: string, over: Record<string, unknown> = {}) => {
      const r = await t.call("POST", "/v1/track", { key: source === "server" ? server.json.write_key : w.writeKey, body: evt({ event_id, source, consent: { scope }, context: { page_url: AD_PAGE }, ...over }) });
      assert.equal(r.status, 202, r.text);
    };
    const statuses = async () => (await t.pool.query("select status from deliveries where workspace_id = $1", [w.workspaceId])).rows.map((r) => r.status);
    const sent = async () => {
      await runWorkerOnce(t.deps);
      return t.vendor.received.get(event_id) ?? 0;
    };
    return { send, statuses, sent };
  };

  for (const param of ["ad_id=", "gclid="]) {
    it(`cancels a waiting delivery when a more trusted copy refuses, with a filter on ${param}`, async () => {
      const s = await setUp({ when: contains(param) });
      await s.send("web", "marketing");
      assert.deepEqual(await s.statuses(), ["pending"]);
      await s.send("server", "denied");
      assert.deepEqual(await s.statuses(), ["blocked_consent"]);
      assert.equal(await s.sent(), 0);
    });
  }

  it("sends a consented event that matches, and records nothing for one that does not", async () => {
    const match = await setUp({ when: contains("ad_id=") });
    await match.send("web", "marketing");
    assert.equal(await match.sent(), 1);
    const other = await setUp({ when: contains("ad_id=") });
    await other.send("web", "marketing", { context: { page_url: "https://shop.example.com/" } });
    assert.deepEqual(await other.statuses(), []);
  });

  it("still filters by event name when consent is missing, because the gate keeps the name", async () => {
    const s = await setUp({ include: ["purchase"], when: contains("ad_id=") });
    await s.send("server", "denied");
    assert.deepEqual(await s.statuses(), []);
  });

  it("still applies the filter when the scope is enough for the destination", async () => {
    const s = await setUp({ when: contains("ad_id=") }, "fake_analytics");
    await s.send("server", "analytics", { context: { page_url: "https://shop.example.com/" } });
    assert.deepEqual(await s.statuses(), []);
  });
});
