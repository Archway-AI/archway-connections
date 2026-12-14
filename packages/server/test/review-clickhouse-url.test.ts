// Review 6 Dec 2026, Lows: the admin API could point a workspace's ClickHouse destination at any server, and the worker would send events and the ClickHouse login there.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { clickhouseAdapter } from "@archwayai/connections-destinations";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

describe("a ClickHouse destination's url", () => {
  let t: TestApp;
  const saved = { url: process.env.CLICKHOUSE_URL, origins: process.env.CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS };
  before(async () => {
    process.env.CLICKHOUSE_URL = "http://127.0.0.1:8123";
    delete process.env.CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS;
    t = await createTestApp({ adapters: { clickhouse: clickhouseAdapter } });
    await seedWorkspace(t, { slug: "shop" });
  });
  after(async () => {
    for (const [k, v] of [["CLICKHOUSE_URL", saved.url], ["CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS", saved.origins]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    await t.drop();
  });
  const create = (config: Record<string, unknown>, name = "copy") => t.call("POST", "/admin/v1/workspaces/shop/destinations", { admin: true, body: { type: "clickhouse", name, config, credential_ref: "shop" } });

  it("is refused at creation when it names a server the operator did not allow", async () => {
    const r = await create({ url: "http://169.254.169.254/" });
    assert.equal(r.status, 400, r.text);
    assert.match(JSON.stringify(r.json), /not allowed/);
  });
  it("is accepted when it names the CLICKHOUSE_URL server, or no url at all", async () => {
    assert.equal((await create({ url: "http://127.0.0.1:8123/", database: "connections" }, "same-origin")).status, 201);
    assert.equal((await create({}, "default-url")).status, 201);
  });
  it("is refused when a PATCH moves an existing destination to another server", async () => {
    const list = await t.call("GET", "/admin/v1/workspaces/shop/destinations", { admin: true });
    const id = list.json.find((d: { name: string }) => d.name === "same-origin").id;
    const r = await t.call("PATCH", `/admin/v1/workspaces/shop/destinations/${id}`, { admin: true, body: { config: { url: "http://attacker.example:8123" } } });
    assert.equal(r.status, 400, r.text);
  });
});
