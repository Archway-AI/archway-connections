import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { isCdpDisabled, StudioApiClient, StudioApiError } from "./api-client.ts";
import type { MoneyMapping } from "./api-client.ts";

// A loopback stand-in for the Connections Admin API. It records every request and answers the way the real routes do.
interface Seen { readonly method: string; readonly path: string; readonly query: string; readonly auth: string | undefined; readonly body: unknown }

const TOKEN = "test-admin-key";
const seen: Seen[] = [];
let cdpEnabled = true;
let money: MoneyMapping = { purchase: "legacy", refund: "legacy" };
let destinationVersion = 1;
const revision = (m: MoneyMapping) => createHash("sha256").update(JSON.stringify([destinationVersion, m])).digest("hex");

function route(method: string, path: string, body: unknown): [number, unknown] {
  const ws = "/admin/v1/workspaces/acme";
  if (path.startsWith(`${ws}/cdp/`) && !cdpEnabled) return [404, { error: "not_found" }];
  if (method === "POST" && path === `${ws}/config/diff` && !cdpEnabled) return [404, { error: { code: "CDP_DISABLED", message: "CDP is disabled on this server" } }];
  if (method === "POST" && path === `${ws}/destinations/d1/money`) {
    const b = body as { money: MoneyMapping; revision?: string };
    const sample = { examined: 3, changed: 2, unchanged: 1, missing: 0 };
    if (b.revision !== undefined) {
      if (b.revision !== revision(b.money)) return [409, { error: "stale_preview" }];
      money = b.money;
      destinationVersion += 1;
      return [200, { destination_id: "d1", type: "meta", name: "Ads", enabled: true, before: money, after: b.money, revision: b.revision, unsettled: 0, applied: true, sample }];
    }
    return [200, { destination_id: "d1", type: "meta", name: "Ads", enabled: true, before: money, after: b.money, revision: revision(b.money), unsettled: 0, applied: false, sample }];
  }
  if (path === `${ws}/explode`) return [500, "<html>oops</html>"];
  if (path === `${ws}/cdp/audiences/00000000-0000-4000-8000-000000000000/explain`) return [404, { error: "audience_not_found" }];
  return [200, { ok: true, method, path }];
}

let server: http.Server;
let base = "";

before(async () => {
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c: Buffer) => { raw += c.toString(); });
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://loopback");
      const body = raw ? JSON.parse(raw) as unknown : undefined;
      seen.push({ method: req.method ?? "", path: url.pathname, query: url.search, auth: req.headers.authorization, body });
      if (url.pathname === "/admin/v1/workspaces/acme/not-json") {
        res.writeHead(200, { "content-type": "text/plain" }).end("hello");
        return;
      }
      const [status, payload] = req.headers.authorization === `Bearer ${TOKEN}` ? route(req.method ?? "", url.pathname, body) : [401, { error: "unauthorized" }];
      res.writeHead(status, { "content-type": typeof payload === "string" ? "text/html" : "application/json" });
      res.end(typeof payload === "string" ? payload : JSON.stringify(payload));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/admin/v1`;
});
after(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => {
  seen.length = 0;
  cdpEnabled = true;
});

const client = (token = TOKEN) => new StudioApiClient({ token, workspace: "acme", apiBase: base });

describe("StudioApiClient against a loopback Admin API", () => {
  it("calls the real route for every operator surface", async () => {
    const api = client();
    const W = "/admin/v1/workspaces/acme";
    const ir = { version: "audience-ir/1", workspaceId: "acme", parentModel: "customers", root: { kind: "property", property: "country", op: "eq", value: "US" } } as const;
    const calls: [() => Promise<unknown>, string, string, unknown?][] = [
      // View 1: inspector and order trace
      [() => api.listEvents({ event_name: "purchase", limit: 100, source_id: undefined }), "GET", `${W}/events?event_name=purchase&limit=100`],
      [() => api.deliveryLog({ event_id: "e/1", limit: 50 }), "GET", `${W}/log?event_id=e%2F1&limit=50`],
      [() => api.traceOrder("1001/x"), "GET", `${W}/orders/1001%2Fx/trace`],
      [() => api.engineRejections({ order_id: "1001" }), "GET", `${W}/engine-rejections?order_id=1001`],
      [() => api.orderAttribution({ limit: 25 }), "GET", `${W}/order-attribution?limit=25`],
      [() => api.listSources(), "GET", `${W}/sources`],
      // View 2: destinations, money, replay
      [() => api.listWorkspaces(), "GET", "/admin/v1/workspaces"],
      [() => api.destinationCatalog(), "GET", "/admin/v1/destinations/catalog"],
      [() => api.listDestinations(), "GET", `${W}/destinations`],
      [() => api.destinationHealth("d1", 24), "GET", `${W}/destinations/d1/health?hours=24`],
      [() => api.testSend("d1", { source_id: "s1" }), "POST", `${W}/destinations/d1/test-send`, { source_id: "s1" }],
      [() => api.replayDestination("d1", { from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z", mode: "failed" }), "POST", `${W}/destinations/d1/replay`, { from: "2026-01-01T00:00:00.000Z", to: "2026-01-02T00:00:00.000Z", mode: "failed" }],
      [() => api.listMoneyDestinations(), "GET", `${W}/destination-money`],
      [() => api.analyticsOverview({ days: 7 }), "GET", `${W}/analytics/overview?days=7`],
      // View 3: governance
      [() => api.listTrackingPlans(), "GET", `${W}/tracking-plans`],
      [() => api.putTrackingPlan({ name: "p", status: "draft", enforcement_mode: "observe", rules: { events: {} } }), "PUT", `${W}/tracking-plans`, { name: "p", status: "draft", enforcement_mode: "observe", rules: { events: {} } }],
      [() => api.trackingViolations(100), "GET", `${W}/tracking-plans/violations?limit=100`],
      [() => api.deliveryLog({ status: "blocked_consent", before_id: 9 }), "GET", `${W}/log?status=blocked_consent&before_id=9`],
      [() => api.listErasures(), "GET", `${W}/erasures`],
      [() => api.requestErasure({ email: "a@example.com", reference: "T-1" }), "POST", `${W}/erasures`, { email: "a@example.com", reference: "T-1" }],
      // View 4: audiences, lists, cohorts
      [() => api.dataGraph(), "GET", `${W}/cdp/data-graph`],
      [() => api.listAudiences(), "GET", `${W}/cdp/audiences`],
      [() => api.compileAudience({ ir, dialect: "clickhouse", context: "analytics" }), "POST", `${W}/cdp/audiences/compile`, { ir, dialect: "clickhouse", context: "analytics" }],
      [() => api.saveAudience({ name: "US", ir }), "POST", `${W}/cdp/audiences`, { name: "US", ir }],
      [() => api.explainAudience("a1", "p1"), "POST", `${W}/cdp/audiences/a1/explain`, { profile_id: "p1" }],
      [() => api.listLists(), "GET", `${W}/cdp/lists`],
      [() => api.createList({ name: "VIP" }), "POST", `${W}/cdp/lists`, { name: "VIP" }],
      [() => api.listMembers("l1"), "GET", `${W}/cdp/lists/l1/members`],
      [() => api.addListMembers("l1", ["p1"]), "POST", `${W}/cdp/lists/l1/members/add`, { profile_ids: ["p1"] }],
      [() => api.removeListMembers("l1", ["p1"]), "POST", `${W}/cdp/lists/l1/members/remove`, { profile_ids: ["p1"] }],
      [() => api.listProfiles({ search: "ada" }), "GET", `${W}/cdp/profiles?search=ada`],
      [() => api.getProfile("p1"), "GET", `${W}/cdp/profiles/p1`],
      [() => api.listAudienceSyncs(), "GET", `${W}/cdp/audience-syncs`],
      [() => api.cohortOutbox(), "GET", `${W}/cdp/cohort-outbox`],
      // View 5: journeys
      [() => api.listJourneys(), "GET", `${W}/cdp/journeys`],
      [() => api.simulateJourney({ graph: { entryNodeId: "e" }, profiles: [{ profileId: "p" }], horizon_sec: 2_592_000 }), "POST", `${W}/cdp/journeys/simulate`, { graph: { entryNodeId: "e" }, profiles: [{ profileId: "p" }], horizon_sec: 2_592_000 }],
      [() => api.journeyRuns("j1", { limit: 50 }), "GET", `${W}/cdp/journeys/j1/runs?limit=50`],
      [() => api.setJourneyNodeStatus("j1", "send email", "live"), "PATCH", `${W}/cdp/journeys/j1/nodes/send%20email/status`, { status: "live" }],
      [() => api.journeyHoldoutLift("j/1", { currency: "USD", windowDays: 30, cupedLookbackDays: 30, sequentialAlpha: 0.05, splitNodeId: "split a" }), "GET",
        `${W}/cdp/journeys/j%2F1/lift?currency=USD&windowDays=30&cupedLookbackDays=30&sequentialAlpha=0.05&splitNodeId=split+a`],
      // Decisions and frequency caps
      [() => api.decideProfile({ email: "a@example.com", bypass_cache: true }), "POST", `${W}/cdp/profiles/decision`, { email: "a@example.com", bypass_cache: true }],
      [() => api.getFrequencyCaps(), "GET", `${W}/cdp/frequency-caps`],
      [() => api.putFrequencyCaps({ rules: [{ id: "r1", scope: "sms", maxSends: 1, windowSec: 86_400 }] }), "PUT", `${W}/cdp/frequency-caps`, { rules: [{ id: "r1", scope: "sms", maxSends: 1, windowSec: 86_400 }] }],
      [() => api.deleteFrequencyCaps(), "DELETE", `${W}/cdp/frequency-caps`],
      [() => api.evaluateFrequencyCaps({ channel: "sms", at: "2026-01-15T12:00:00Z", prior_sends: [{ channel: "sms", sent_at: "2026-01-15T09:05:00Z" }] }), "POST", `${W}/cdp/frequency-caps/evaluate`,
        { channel: "sms", at: "2026-01-15T12:00:00Z", prior_sends: [{ channel: "sms", sent_at: "2026-01-15T09:05:00Z" }] }],
      // Source connectors
      [() => api.listSourceConnectors(), "GET", "/admin/v1/sources/connectors"],
      [() => api.previewSourceConnector("re/charge", { payload: { id: 1 }, topic: "charge/paid" }), "POST", `${W}/sources/connectors/re%2Fcharge/preview`, { payload: { id: 1 }, topic: "charge/paid" }],
      [() => api.planSourceConnectorReplay("stripe", { source_id: "s1", deliveries: [{ payload: { id: "evt_1" } }] }), "POST", `${W}/sources/connectors/stripe/replay-plan`,
        { source_id: "s1", deliveries: [{ payload: { id: "evt_1" } }], mode: "dry_run" }],
      // Reverse ETL and config-as-code
      [() => api.listRetlSyncs(), "GET", `${W}/retl/syncs`],
      [() => api.runRetlSync("r1", { dry_run: true }), "POST", `${W}/retl/syncs/r1/run`, { dry_run: true }],
      [() => api.exportConfig(), "GET", `${W}/config/export`],
      [() => api.validateConfig({ schema: "archway.connections.config.v1" }), "POST", `${W}/config/validate`, { config: { schema: "archway.connections.config.v1" } }],
      [() => api.diffConfig({ schema: "archway.connections.config.v1" }), "POST", `${W}/config/diff`, { config: { schema: "archway.connections.config.v1" } }],
    ];
    for (const [call, method, target, body] of calls) {
      seen.length = 0;
      await call();
      const [req] = seen;
      assert.ok(req, target);
      assert.equal(`${req.method} ${req.path}${req.query}`, `${method} ${target}`);
      assert.equal(req.auth, `Bearer ${TOKEN}`);
      assert.deepEqual(req.body, body, target);
    }
  });

  it("never asks the server for a live test send", async () => {
    await client().testSend("d1");
    assert.deepEqual(seen[0]?.body, {});
    assert.equal(Object.hasOwn(seen[0]?.body as object, "live"), false);
  });

  it("never asks the server for a live connector replay", async () => {
    const sneaky = { source_id: "s1", deliveries: [{ payload: {} }], mode: "live" } as unknown as Parameters<StudioApiClient["planSourceConnectorReplay"]>[1];
    await client().planSourceConnectorReplay("stripe", sneaky);
    assert.equal((seen[0]?.body as { mode: string }).mode, "dry_run");
  });

  it("keeps frequency caps and decisions as real 404s when the server lacks them, so views can say so", async () => {
    cdpEnabled = false;
    const api = client();
    for (const call of [() => api.getFrequencyCaps(), () => api.decideProfile({ profile_id: "p" }), () => api.journeyHoldoutLift("j1", { currency: "USD" })]) {
      await assert.rejects(call(), (err: unknown) => err instanceof StudioApiError && err.code === "not_found" && err.status === 404);
    }
  });

  it("maps 401 to unauthorized, and a forgotten credential never reaches the network", async () => {
    await assert.rejects(client("wrong-key").listDestinations(), (err: unknown) => err instanceof StudioApiError && err.code === "unauthorized" && err.status === 401);
    const api = client();
    api.forget();
    seen.length = 0;
    await assert.rejects(api.listDestinations(), (err: unknown) => err instanceof StudioApiError && err.code === "unauthorized");
    assert.equal(seen.length, 0);
  });

  it("reports cdp_disabled when the optional CDP is off, and keeps a real 404 a 404", async () => {
    cdpEnabled = false;
    const api = client();
    for (const call of [() => api.dataGraph(), () => api.listAudiences(), () => api.listLists(), () => api.listJourneys(), () => api.listAudienceSyncs(), () => api.cohortOutbox(), () => api.listProfiles()]) {
      await assert.rejects(call(), (err: unknown) => isCdpDisabled(err));
    }
    await assert.rejects(api.diffConfig({}), (err: unknown) => isCdpDisabled(err));
    cdpEnabled = true;
    await assert.rejects(api.explainAudience("00000000-0000-4000-8000-000000000000", "p"), (err: unknown) =>
      err instanceof StudioApiError && err.code === "not_found" && err.serverError === "audience_not_found" && !isCdpDisabled(err));
  });

  it("fences money changes on the preview revision", async () => {
    const api = client();
    const next: MoneyMapping = { purchase: "revenue", refund: "refund" };
    const preview = await api.previewMoney("d1", next);
    assert.equal(preview.applied, false);
    assert.match(preview.revision, /^[0-9a-f]{64}$/);
    const stalePreview = await api.previewMoney("d1", { purchase: "order_total", refund: "refund" });
    const applied = await api.applyMoney("d1", next, preview.revision);
    assert.equal(applied.applied, true);
    assert.deepEqual(applied.after, next);
    // The first apply moved the destination on; a preview taken before it no longer holds.
    await assert.rejects(api.applyMoney("d1", { purchase: "order_total", refund: "refund" }, stalePreview.revision), (err: unknown) =>
      err instanceof StudioApiError && err.code === "conflict" && err.serverError === "stale_preview");
  });

  it("classifies non-JSON success, server errors and dead servers", async () => {
    const notJson = new StudioApiClient({ token: TOKEN, workspace: "acme", apiBase: base, fetch: (_u, init) => fetch(`${base}/workspaces/acme/not-json`, init) });
    await assert.rejects(notJson.listEvents(), (err: unknown) => err instanceof StudioApiError && err.code === "invalid_response");
    const exploding = new StudioApiClient({ token: TOKEN, workspace: "acme", apiBase: base, fetch: (_u, init) => fetch(`${base}/workspaces/acme/explode`, init) });
    await assert.rejects(exploding.listEvents(), (err: unknown) => err instanceof StudioApiError && err.code === "server_error" && err.status === 500);
    const dead = new StudioApiClient({ token: TOKEN, workspace: "acme", apiBase: "http://127.0.0.1:1/admin/v1" });
    await assert.rejects(dead.listEvents(), (err: unknown) => err instanceof StudioApiError && err.code === "network");
  });

  it("refuses a workspace or token that could not be sent safely", () => {
    assert.throws(() => new StudioApiClient({ token: TOKEN, workspace: "../etc" }), StudioApiError);
    assert.throws(() => new StudioApiClient({ token: "two words", workspace: "acme" }), StudioApiError);
    assert.throws(() => new StudioApiClient({ token: "", workspace: "acme" }), StudioApiError);
  });
});
