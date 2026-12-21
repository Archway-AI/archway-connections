// Review 6 Dec 2026, M7: a destination never borrows another workspace's credentials. A missing credential pauses the destination with a clear status and loses nothing.
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { EnvCredentialSource, MissingCredentials } from "@archwayai/connections-sdk";
import { deliveries } from "../src/db/schema.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

describe("M7: EnvCredentialSource has no cross-workspace fallback", () => {
  const env = { CONNECTIONS_FAKE_MARKETING_TOKEN: "shared_token_value", CONNECTIONS_ACME_FAKE_MARKETING_TOKEN: "acme_token_value" };
  const ask = (src: EnvCredentialSource, ref?: string | null) => src.get({ workspaceId: "w", destinationId: "d", type: "fake_marketing", ref, keys: ["token"] });
  it("with a ref it reads only that ref's name: another ref's destination does not fall back to the unprefixed name", async () => {
    const src = new EnvCredentialSource(env, { requireRef: true, singleWorkspaceId: "w" });
    assert.deepEqual(await ask(src, "acme"), { token: "acme_token_value" });
    await assert.rejects(ask(src, "globex"), (e: Error) => e instanceof MissingCredentials && e.missing.includes("token"));
  });
  it("with requireRef a destination without a ref gets nothing, and the error says why", async () => {
    const src = new EnvCredentialSource(env, { requireRef: true, singleWorkspaceId: "w" });
    await assert.rejects(ask(src, null), /credential_ref/);
  });
  it("without requireRef (one-tenant scripts) the unprefixed name still serves a destination with no ref, and a ref still has no fallback", async () => {
    const src = new EnvCredentialSource(env, { singleWorkspaceId: "w" });
    assert.deepEqual(await ask(src, null), { token: "shared_token_value" });
    await assert.rejects(ask(src, "globex"), MissingCredentials);
  });
});

describe("M7: the worker pauses a destination whose credentials are missing", () => {
  let t: TestApp;
  const env: Record<string, string> = { CONNECTIONS_FAKE_MARKETING_TOKEN: "shared_token_value", CONNECTIONS_ACME_FAKE_MARKETING_TOKEN: "acme_token_value" };
  let a: Awaited<ReturnType<typeof seedWorkspace>>;
  let g: Awaited<ReturnType<typeof seedWorkspace>>;
  let n: Awaited<ReturnType<typeof seedWorkspace>>;
  before(async () => {
    t = await createTestApp({ adapters: { fake_marketing: fakeAdapter("fake_marketing", "marketing") }, credentials: new EnvCredentialSource(env, { requireRef: true }) });
    a = await seedWorkspace(t, { slug: "acme", scope: "marketing", destinations: [{ type: "fake_marketing", name: "ads", credentialRef: "acme" }] });
    env[`CONNECTIONS_WS_${a.workspaceId.replaceAll("-", "_").toUpperCase()}_ACME_FAKE_MARKETING_TOKEN`] = "acme_token_value";
    g = await seedWorkspace(t, { slug: "globex", scope: "marketing", destinations: [{ type: "fake_marketing", name: "ads", credentialRef: "globex" }] });
    n = await seedWorkspace(t, { slug: "norefco", scope: "marketing", destinations: [{ type: "fake_marketing", name: "ads" }] });
  });
  after(async () => { await t.drop(); });
  const post = async (key: string, id: string) => { const r = await t.call("POST", "/v1/track", { key, body: evt({ event_id: id }) }); assert.equal(r.status, 202, r.text); };

  it("sends the workspace that has credentials, and sends nothing for the one that does not (even though an unprefixed name exists)", async () => {
    await post(a.writeKey, "acme_000001"); await post(g.writeKey, "globex_00001"); await post(n.writeKey, "noref_00001");
    const r = await runWorkerOnce(t.deps);
    assert.equal(r.delivered, 1);
    assert.deepEqual([...t.vendor.received.keys()], ["acme_000001"]);
    assert.ok(t.vendor.requests.every((q) => !q.body.includes("globex_00001") && !q.body.includes("noref_00001")));
    assert.ok(t.vendor.requests.every((q) => q.headers.authorization === "Bearer acme_token_value"), "no request carried the shared token");
  });
  it("marks the destination paused with a reason, claims nothing more, and keeps the rows queued without using an attempt", async () => {
    const view = await t.call("GET", `/admin/v1/workspaces/${g.slug}/destinations`, { admin: true });
    assert.match(view.json[0].paused_reason, /missing credentials: token/);
    const health = await t.call("GET", `/admin/v1/workspaces/${g.slug}/destinations/${g.dests.ads}/health`, { admin: true });
    assert.equal(health.json.paused, true);
    assert.match(health.json.paused_reason, /missing credentials/);
    const noref = await t.call("GET", `/admin/v1/workspaces/${n.slug}/destinations`, { admin: true });
    assert.match(noref.json[0].paused_reason, /credential_ref/);
    const rows = await t.deps.db.select().from(deliveries).where(eq(deliveries.destinationId, g.dests.ads!));
    assert.equal(rows.length, 1);
    assert.equal(rows[0]!.status, "pending");
    assert.equal(rows[0]!.attempts, 0);
    const again = await runWorkerOnce(t.deps);
    assert.equal(again.claimed, 0, "a paused destination is not claimed");
  });
  it("resumes by itself once the credential exists, and delivers the queued event once", async () => {
    env[`CONNECTIONS_WS_${g.workspaceId.replaceAll("-", "_").toUpperCase()}_GLOBEX_FAKE_MARKETING_TOKEN`] = "globex_token_value";
    // The cycle for a paused destination looks again; it may wait a few seconds between looks, so let the pause time pass.
    const r = await runWorkerOnce({ ...t.deps, now: () => new Date(Date.now() + 120_000) });
    assert.equal(r.delivered, 1);
    assert.equal(t.vendor.received.get("globex_00001"), 1);
    const view = await t.call("GET", `/admin/v1/workspaces/${g.slug}/destinations`, { admin: true });
    assert.equal(view.json[0].paused_reason, null);
  });
});
