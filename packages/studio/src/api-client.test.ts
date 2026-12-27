import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, beforeEach, describe, it } from "node:test";
import { isCdpDisabled, StudioApiClient, StudioApiError } from "./api-client.ts";
import type { MoneyMapping } from "./api-client.ts";

// A loopback stand-in for the Connections Admin API. It records every request and answers the way the real routes do.
interface Seen {
  readonly method: string; readonly path: string; readonly query: string; readonly auth: string | undefined; readonly body: unknown;
  readonly contentType: string | undefined; readonly accept: string | undefined;
}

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
  if (path === `${ws}/studio/overview`) return [200, { top_event_names: [{ event_name: "purchase", count: 7 }] }];
  if (method === "DELETE" && path === `${ws}/cdp/audience-syncs/s-busy`) return [409, { error: "drain_required", detail: "members are still synced" }];
  if (method === "POST" && path === `${ws}/cdp/objects/types` && (body as { slug: string }).slug === "locked") {
    return [409, { error: "fields_incompatible", changes: [{ field: "sku", change: "removed" }] }];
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
      const body = raw ? (String(req.headers["content-type"]).startsWith("text/csv") ? raw : JSON.parse(raw) as unknown) : undefined;
      seen.push({ method: req.method ?? "", path: url.pathname, query: url.search, auth: req.headers.authorization, body, contentType: req.headers["content-type"], accept: req.headers.accept });
      if (url.pathname === "/admin/v1/workspaces/acme/not-json") {
        res.writeHead(200, { "content-type": "text/plain" }).end("hello");
        return;
      }
      if (url.pathname.endsWith("/export.csv") && req.headers.authorization === `Bearer ${TOKEN}`) {
        res.writeHead(200, { "content-type": "text/csv" }).end("email,country\r\nada@example.com,US\r\n");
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
      [() => api.getJourney("j/1"), "GET", `${W}/cdp/journeys/j%2F1`],
      [() => api.setJourneyNodeStatus("j1", "send email", "live", 3), "PATCH", `${W}/cdp/journeys/j1/nodes/send%20email/status`,
        { status: "live", expected_version_num: 3 }],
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

  it("calls the real route for every marketer write surface", async () => {
    const api = client();
    const W = "/admin/v1/workspaces/acme";
    const calls: [() => Promise<unknown>, string, string, unknown?][] = [
      [() => api.createAudienceSync({ audience_id: "a1", name: "VIP", destination_type: "klaviyo_list", config: { list_id: "L1" }, credentials: { token: "t" }, enabled: true, schedule_minutes: 60 }), "POST", `${W}/cdp/audience-syncs`,
        { audience_id: "a1", name: "VIP", destination_type: "klaviyo_list", config: { list_id: "L1" }, credentials: { token: "t" }, enabled: true, schedule_minutes: 60 }],
      [() => api.updateAudienceSync("s/1", { enabled: false }), "PATCH", `${W}/cdp/audience-syncs/s%2F1`, { enabled: false }],
      [() => api.deleteAudienceSync("s1"), "DELETE", `${W}/cdp/audience-syncs/s1`],
      [() => api.runAudienceSync("s1"), "POST", `${W}/cdp/audience-syncs/s1/run`, {}],
      [() => api.listObjectTypes(), "GET", `${W}/cdp/objects/types`],
      [() => api.putObjectType({ slug: "subscription", name: "Subscription", fields: { plan: { type: "string", required: true } } }), "POST", `${W}/cdp/objects/types`,
        { slug: "subscription", name: "Subscription", fields: { plan: { type: "string", required: true } } }],
      [() => api.listObjectRecords("subscription", { limit: 50, cursor: "c1", profile_id: "p1" }), "GET", `${W}/cdp/objects/subscription/records?limit=50&cursor=c1&profile_id=p1`],
      [() => api.upsertObjectRecord("subscription", { record_id: "r1", attributes: { plan: "pro" } }), "POST", `${W}/cdp/objects/subscription/records`, { record_id: "r1", attributes: { plan: "pro" } }],
      [() => api.upsertObjectRecords("subscription", [{ record_id: "r1" }, { record_id: "r2", profile_id: "p1" }]), "POST", `${W}/cdp/objects/subscription/records`, { records: [{ record_id: "r1" }, { record_id: "r2", profile_id: "p1" }] }],
      [() => api.listSuppressions({ channel: "email", reason: "bounce", since: "2026-01-01T00:00:00Z", limit: 25, cursor: "c" }), "GET", `${W}/cdp/suppressions?channel=email&reason=bounce&since=2026-01-01T00%3A00%3A00Z&limit=25&cursor=c`],
      [() => api.bulkSuppress({ entries: [{ email: "a@example.com" }, { phone: "+15555550100" }], channel: "all", reason: "complaint" }), "POST", `${W}/cdp/suppressions/bulk`,
        { entries: [{ email: "a@example.com" }, { phone: "+15555550100" }], channel: "all", reason: "complaint" }],
      [() => api.unsuppress({ profile_id: "p1", channel: "sms", reason: "re-consented" }), "DELETE", `${W}/cdp/suppressions`, { profile_id: "p1", channel: "sms", reason: "re-consented" }],
    ];
    for (const [call, method, target, body] of calls) {
      seen.length = 0;
      await call();
      const [req] = seen;
      assert.ok(req, target);
      assert.equal(`${req.method} ${req.path}${req.query}`, `${method} ${target}`);
      assert.equal(req.auth, `Bearer ${TOKEN}`);
      assert.equal(req.accept, "application/json");
      assert.equal(req.contentType, body === undefined ? undefined : "application/json");
      assert.deepEqual(req.body, body, target);
    }
  });

  it("sends CSV bodies as text/csv and returns CSV exports as text", async () => {
    const api = client();
    const W = "/admin/v1/workspaces/acme";
    const csv = "email,country\nada@example.com,US\n";
    await api.importProfilesCsv(csv, { source: "spring", default_email_consent: "subscribed", default_sms_consent: "not_subscribed" });
    assert.equal(`${seen[0]!.method} ${seen[0]!.path}${seen[0]!.query}`, `POST ${W}/cdp/profiles/import-csv?source=spring&default_email_consent=subscribed&default_sms_consent=not_subscribed`);
    assert.equal(seen[0]!.contentType, "text/csv");
    assert.equal(seen[0]!.body, csv);
    assert.equal(seen[0]!.auth, `Bearer ${TOKEN}`);

    seen.length = 0;
    await api.bulkSuppressCsv("email,phone,channel,reason\na@example.com,,email,bounce\n", { channel: "email", reason: "bounce", source: "ops" });
    assert.equal(`${seen[0]!.method} ${seen[0]!.path}${seen[0]!.query}`, `POST ${W}/cdp/suppressions/bulk?channel=email&reason=bounce&source=ops`);
    assert.equal(seen[0]!.contentType, "text/csv");

    for (const [call, path, query] of [
      [() => api.exportAudienceCsv("a/1"), `${W}/cdp/audiences/a%2F1/export.csv`, ""],
      [() => api.exportListCsv("l1"), `${W}/cdp/lists/l1/export.csv`, ""],
      [() => api.exportSuppressionsCsv({ channel: "sms", reason: "stop" }), `${W}/cdp/suppressions/export.csv`, "?channel=sms&reason=stop"],
    ] as const) {
      seen.length = 0;
      const text = await call();
      assert.equal(typeof text, "string");
      assert.equal(text, "email,country\r\nada@example.com,US\r\n");
      assert.equal(`${seen[0]!.method} ${seen[0]!.path}${seen[0]!.query}`, `GET ${path}${query}`);
      assert.match(seen[0]!.accept ?? "", /^text\/csv/);
      assert.equal(seen[0]!.contentType, undefined);
    }
  });

  it("reads the top event names from the overview, and keeps error bodies for fields_incompatible and drain_required", async () => {
    const api = client();
    assert.deepEqual(await api.studioOverviewTopEvents(), [{ event_name: "purchase", count: 7 }]);
    assert.equal(seen[0]!.path, "/admin/v1/workspaces/acme/studio/overview");
    await assert.rejects(api.deleteAudienceSync("s-busy"), (err: unknown) => err instanceof StudioApiError && err.code === "conflict" && err.serverError === "drain_required");
    await assert.rejects(api.putObjectType({ slug: "locked", name: "Locked", fields: {} }), (err: unknown) =>
      err instanceof StudioApiError && err.serverError === "fields_incompatible" && JSON.stringify((err.body as { changes: unknown }).changes) === JSON.stringify([{ field: "sku", change: "removed" }]));
  });

  it("reports cdp_disabled for the new collection reads", async () => {
    cdpEnabled = false;
    const api = client();
    for (const call of [() => api.listObjectTypes(), () => api.listSuppressions()]) await assert.rejects(call(), (err: unknown) => isCdpDisabled(err));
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

it("uses the destination response to distinguish reader sessions from operators", async () => {
  for (const role of ["read_only", "operator"]) {
    const api = new StudioApiClient({ workspace: "acme", token: TOKEN,
      fetch: async () => Response.json([], { headers: { "X-Connections-Role": role } }) });
    await api.listDestinations();
    assert.equal(api.readOnly, role === "read_only");
  }
});
