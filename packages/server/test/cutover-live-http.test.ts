// Runs the generated cutover script end to end: real /bin/bash, the system curl and node, against a live loopback HTTP server.
// The health route is the real createApp handler and destinationHealth; only the SQL engine under it is an in-memory table.
// The other Admin API routes (config export, destinations, segment-handoff, PATCH) follow the server's wire contract in memory.
// The only command shimmed is `sleep`, so the soak does not take an hour.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, chmodSync, constants, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { after, before, describe, it } from "node:test";
import { diffDualRunEvents, synthesizeCutoverPlan } from "@archwayai/connections-sdk";
import type { CutoverSynthesisInput, CutoverTarget, DualRunEvent } from "@archwayai/connections-sdk";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { Handoff } from "../src/admin/segment-bridge.ts";
import { createApp } from "../src/app.ts";
import type { Deps } from "../src/deps.ts";

const KEY = "ak_live_LIVEHTTP_0123456789abcdef";
const WS = { id: "0190a000-0000-7000-8000-0000000000c1", slug: "acme-shop", name: "Acme" };
const CONFIG_SHA = "c".repeat(64);
const ADMIN_PREFIX = `/admin/v1/workspaces/${WS.slug}`;

type Status = "delivered" | "dead" | "dropped" | "pending" | "in_flight" | "maybe_delivered";
type Delivery = { destinationId: string; status: Status; createdAt: number };
type Dest = { id: string; name: string; type: string; enabled: boolean; relayTargets?: string[] };
type Call = { method: string; path: string; body?: Record<string, unknown>; status: number; response?: Record<string, unknown> };

const ID = {
  relay: "11111111-1111-4111-8111-111111111111",
  ga4: "22222222-2222-4222-8222-222222222222",
  hubspot: "33333333-3333-4333-8333-333333333333",
  meta: "44444444-4444-4444-8444-444444444444",
} as const;

/** One cutover's world: destinations, the deliveries table, and what traffic lands on a destination once it goes live. */
type Scenario = {
  /** Dead deliveries that land on these destinations after their preflight check and before the switch. */
  preSwitchDead?: Partial<Record<string, number>>;
  /** Deliveries that land on a destination when it goes live. Absent: 20 delivered. */
  postSwitch?: Partial<Record<string, Status[]>>;
};

class World {
  readonly dests = new Map<string, Dest>([
    [ID.relay, { id: ID.relay, name: "Segment Relay", type: "segment", enabled: true, relayTargets: ["Google Analytics 4", "HubSpot"] }],
    [ID.ga4, { id: ID.ga4, name: "GA4 Direct", type: "ga4", enabled: false }],
    [ID.hubspot, { id: ID.hubspot, name: "HubSpot Direct", type: "hubspot", enabled: false }],
    [ID.meta, { id: ID.meta, name: "Meta Direct", type: "meta", enabled: false }],
  ]);
  readonly deliveries: Delivery[] = [];
  readonly calls: Call[] = [];
  private readonly preflighted = new Set<string>();
  readonly scenario: Scenario;
  constructor(scenario: Scenario) {
    this.scenario = scenario;
  }

  goLive(id: string) {
    const statuses = this.scenario.postSwitch?.[id] ?? Array<Status>(20).fill("delivered");
    const now = Date.now();
    for (const status of statuses) this.deliveries.push({ destinationId: id, status, createdAt: now });
  }

  /** Runs after a health response is sent, so the preflight snapshot never sees these rows but the hours window does. */
  afterHealth(id: string) {
    if (this.preflighted.has(id)) return;
    this.preflighted.add(id);
    const now = Date.now();
    for (let i = 0; i < (this.scenario.preSwitchDead?.[id] ?? 0); i++) this.deliveries.push({ destinationId: id, status: "dead", createdAt: now });
  }

  totals(id: string) {
    const out: Record<string, number> = {};
    for (const d of this.deliveries) if (d.destinationId === id) out[d.status] = (out[d.status] ?? 0) + 1;
    return out;
  }
}

/** The one query destinationHealth sends, answered from the in-memory deliveries table using its bound parameters. */
function stubDb(world: () => World): Deps["db"] {
  const dialect = new PgDialect();
  const workspaceRows: unknown = new Proxy(() => undefined, {
    get: (_t, key) => (key === "then" ? (ok: (v: unknown) => unknown, err: (e: unknown) => unknown) => Promise.resolve([WS]).then(ok, err) : () => workspaceRows),
  });
  return {
    select: () => workspaceRows,
    execute: async (query: SQL) => {
      const { sql, params } = dialect.sqlToQuery(query);
      if (sql.includes("archway_lookup_workspace")) {
        return {
          rows: [
            {
              id: WS.id,
              slug: WS.slug,
              name: WS.name,
              shop_domain: null,
              created_at: "2026-12-24T00:00:00.000Z",
            },
          ],
        };
      }
      if (!sql.includes("window_rows") || !sql.includes("d.created_at >= $3::timestamptz")) throw new Error("unexpected query");
      const [destinationId, workspaceId, sinceIso] = params as [string, string, string];
      const dest = world().dests.get(destinationId);
      if (!dest || workspaceId !== WS.id) return { rows: [] };
      const since = Date.parse(sinceIso);
      const counts: Record<string, number> = {};
      for (const d of world().deliveries) if (d.destinationId === destinationId && d.createdAt >= since) counts[d.status] = (counts[d.status] ?? 0) + 1;
      return { rows: [{ type: dest.type, enabled: dest.enabled, test_mode: false, needs_reauth_at: null, paused_reason: null, counts, match_inputs_present: {}, last_error: null, last_success_at: null }] };
    },
  } as unknown as Deps["db"];
}

const sha256 = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");
const json = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
  res.writeHead(status, { "content-type": "application/json", ...headers });
  res.end(JSON.stringify(body));
};

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const OPEN: readonly Status[] = ["pending", "in_flight", "maybe_delivered"];
/** Emergency rollback drops only unsent rows. A maybe_delivered row may have reached the vendor, so it stays. */
const DROPPABLE_ON_ROLLBACK: readonly Status[] = ["pending", "in_flight"];

/** POST /destinations/:relay/segment-handoff, as segmentHandoff answers it: preview returns a revision over the current state; apply needs it. */
function handoff(world: World, relayId: string, raw: unknown): { status: number; body: Record<string, unknown> } {
  const input = Handoff.safeParse(raw);
  if (!input.success) return { status: 400, body: { error: "invalid_body" } };
  const relay = world.dests.get(relayId);
  const direct = world.dests.get(input.data.direct_id);
  if (!relay || relay.type !== "segment" || !direct) return { status: 409, body: { error: "invalid_handoff_pair" } };
  const toDirect = input.data.to === "direct";
  const targets = relay.relayTargets ?? [];
  if (toDirect ? !targets.includes(input.data.target) || direct.enabled : !direct.enabled) return { status: 409, body: { error: "invalid_handoff_state" } };
  const revision = sha256(JSON.stringify([relay, direct, input.data.target, input.data.to]));
  const applied = input.data.revision !== undefined;
  if (applied && input.data.revision !== revision) return { status: 409, body: { error: "stale_preview" } };
  const unsettled = world.deliveries.filter((d) => (d.destinationId === relay.id || d.destinationId === direct.id) && OPEN.includes(d.status)).length;
  if (applied && unsettled && !(input.data.to === "segment" && input.data.allow_unsettled_rollback === true)) return { status: 409, body: { error: "unsettled_deliveries" } };
  let droppedOnRollback = 0;
  let maybeDeliveredPreserved = 0;
  if (applied) {
    if (!toDirect && input.data.allow_unsettled_rollback === true && unsettled > 0) {
      for (const d of world.deliveries) {
        if (d.destinationId !== direct.id) continue;
        if (DROPPABLE_ON_ROLLBACK.includes(d.status)) {
          d.status = "dropped";
          droppedOnRollback += 1;
        } else if (d.status === "maybe_delivered") maybeDeliveredPreserved += 1;
      }
    }
    relay.relayTargets = toDirect ? targets.filter((t) => t !== input.data.target) : [...targets, input.data.target];
    direct.enabled = toDirect;
    if (toDirect) world.goLive(direct.id);
  }
  return {
    status: 200,
    body: {
      revision,
      applied,
      unsettled,
      ...(droppedOnRollback > 0 ? { dropped_on_rollback: droppedOnRollback } : {}),
      ...(maybeDeliveredPreserved > 0 ? { maybe_delivered_preserved: maybeDeliveredPreserved } : {}),
      segment: world.totals(relay.id),
      direct: world.totals(direct.id),
    },
  };
}

describe("cutover script over live HTTP with real bash and curl", () => {
  let world = new World({});
  let server: Server;
  let baseUrl = "";
  let shimDir = "";
  const app = createApp({
    db: stubDb(() => world), adapters: {}, credentials: { get: async () => ({}) } as unknown as Deps["credentials"],
    fetch: (() => { throw new Error("no outbound fetch in this test"); }) as typeof fetch,
    secretKey: Buffer.alloc(32, 7).toString("base64"), adminKey: KEY,
  });

  before(async () => {
    accessSync("/bin/bash", constants.X_OK);
    const curl = (process.env.PATH ?? "").split(delimiter).map((d) => join(d, "curl")).find((p) => {
      try { accessSync(p, constants.X_OK); return true; } catch { return false; }
    });
    assert.ok(curl, "a system curl must be on PATH");
    shimDir = mkdtempSync(join(tmpdir(), "cutover-live-"));
    writeFileSync(join(shimDir, "sleep"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(shimDir, "sleep"), 0o755);

    server = createServer((req, res) => {
      void (async () => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const raw = await readBody(req);
        const body = raw ? JSON.parse(raw) as Record<string, unknown> : undefined;
        const path = url.pathname.startsWith(ADMIN_PREFIX) ? url.pathname.slice(ADMIN_PREFIX.length) : url.pathname;
        const record = (status: number, response?: Record<string, unknown>) => world.calls.push({ method: req.method ?? "GET", path: path + url.search, body, status, response });
        const health = /^\/destinations\/([0-9a-f-]{36})\/health$/.exec(path);
        if (health) {
          // The real route: admin auth, query validation, destinationHealth.
          const r = await app.fetch(new Request(`http://127.0.0.1${req.url}`, { method: req.method, headers: req.headers as Record<string, string> }));
          const text = await r.text();
          record(r.status, JSON.parse(text) as Record<string, unknown>);
          res.writeHead(r.status, { "content-type": "application/json" });
          res.end(text);
          world.afterHealth(health[1]!);
          return;
        }
        if (req.headers.authorization !== `Bearer ${KEY}`) {
          record(401);
          return json(res, 401, { error: "unauthorized" });
        }
        if (req.method === "GET" && path === "/config/export") {
          record(200);
          return json(res, 200, { version: 1 }, { "x-archway-config-sha256": CONFIG_SHA });
        }
        if (req.method === "GET" && path === "/destinations") {
          record(200);
          return json(res, 200, [...world.dests.values()].map((d) => ({ id: d.id, name: d.name, type: d.type, enabled: d.enabled })));
        }
        const handoffPath = /^\/destinations\/([0-9a-f-]{36})\/segment-handoff$/.exec(path);
        if (req.method === "POST" && handoffPath) {
          const out = handoff(world, handoffPath[1]!, body);
          record(out.status, out.body);
          return json(res, out.status, out.body);
        }
        const patch = /^\/destinations\/([0-9a-f-]{36})$/.exec(path);
        const dest = patch ? world.dests.get(patch[1]!) : undefined;
        if (req.method === "PATCH" && dest && typeof body?.enabled === "boolean") {
          const wasEnabled = dest.enabled;
          dest.enabled = body.enabled;
          if (dest.enabled && !wasEnabled) world.goLive(dest.id);
          record(200);
          return json(res, 200, { id: dest.id, enabled: dest.enabled });
        }
        record(404);
        return json(res, 404, { error: "not_found" });
      })().catch((error: unknown) => {
        res.writeHead(500);
        res.end(String(error));
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });

  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(shimDir, { recursive: true, force: true });
  });

  const inc: DualRunEvent[] = [];
  for (let i = 0; i < 20; i++) {
    const at = new Date(Date.UTC(2026, 11, 1) + i * 1_000).toISOString();
    inc.push({ event_id: `pv-${i}`, event_name: "page_view", received_at: at, properties: { path: `/p/${i}` } });
    inc.push({ event_id: `buy-${i}`, event_name: "purchase", source: "server", order_id: `order-${i}`, currency: "USD", revenue_minor: 1_000 + i, received_at: at });
  }
  const ready = diffDualRunEvents(inc, inc.map((e) => ({ ...e, delivery_status: "delivered" })));
  const errorLimitPpm = ready.auto_rollback_triggers.find((t) => t.metric === "delivery_error_rate_ppm")!.threshold;

  // Targets sort by incumbent name and the first one is the canary (10% of three, rounded up to one).
  const GA4: CutoverTarget = { incumbent_destination: "Google Analytics 4", mode: "segment_handoff", archway_destination: "GA4 Direct", archway_type: "ga4", relay_destination: "Segment Relay", segment_target: "Google Analytics 4" };
  const HUBSPOT: CutoverTarget = { incumbent_destination: "HubSpot", mode: "segment_handoff", archway_destination: "HubSpot Direct", archway_type: "hubspot", relay_destination: "Segment Relay", segment_target: "HubSpot" };
  const META: CutoverTarget = { incumbent_destination: "Meta CAPI", mode: "direct_enable", archway_destination: "Meta Direct", archway_type: "meta", relay_destination: null, segment_target: null };
  const HANDOFF_CANARY = [GA4, HUBSPOT, META];
  const DIRECT_CANARY = [{ ...META, incumbent_destination: "Facebook CAPI" }, HUBSPOT];

  async function cutover(scenario: Scenario, targets: CutoverTarget[] = HANDOFF_CANARY) {
    world = new World(scenario);
    const bundle = synthesizeCutoverPlan({
      incumbent: "segment", workspace_id: WS.slug, config_sha256: CONFIG_SHA, dual_run_diff: ready as unknown as CutoverSynthesisInput["dual_run_diff"],
      cutover_targets: targets, secrets_env_confirmed: true, soak_minutes: 30,
    });
    assert.equal(bundle.status, "ready");
    const file = join(shimDir, "cutover.sh");
    writeFileSync(file, bundle.one_command_script!);
    const child = spawn("/bin/bash", [file], {
      env: { PATH: `${shimDir}${delimiter}${process.env.PATH ?? ""}`, ARCHWAY_ADMIN_KEY: KEY, CONNECTIONS_URL: baseUrl },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let output = "";
    child.stdout.on("data", (d: Buffer) => { output += d.toString(); });
    child.stderr.on("data", (d: Buffer) => { output += d.toString(); });
    const status = await new Promise<number | null>((resolve) => child.on("close", resolve));
    return { status, output, calls: world.calls };
  }

  const line = (c: Call) => `${c.method} ${c.path.replace(/since=[^&]+/, "since=*")}${typeof c.body?.to === "string" ? ` to=${c.body.to}` : ""}${c.body?.revision ? " apply" : ""}${typeof c.body?.enabled === "boolean" ? ` enabled=${c.body.enabled}` : ""} ${c.status}`;
  const sinceOf = (c: Call) => new URL(c.path, "http://x").searchParams.get("since");
  const healthOf = (calls: Call[], id: string) => calls.filter((c) => c.path.startsWith(`/destinations/${id}/health`));

  it("validates ?since= on the real health route and narrows, never widens, the hours window", async () => {
    world = new World({});
    world.deliveries.push(
      { destinationId: ID.ga4, status: "dead", createdAt: Date.now() - 30 * 60_000 },
      { destinationId: ID.ga4, status: "delivered", createdAt: Date.now() - 60_000 },
    );
    const get = async (query: string) => {
      const res = await app.request(`/admin/v1/workspaces/${WS.slug}/destinations/${ID.ga4}/health${query}`, { headers: { authorization: `Bearer ${KEY}` } });
      return { status: res.status, body: await res.json() as Record<string, unknown> };
    };
    const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
    for (const bad of ["yesterday", "2026-12-24T00:00:00", encodeURIComponent(iso(5 * 60_000)), encodeURIComponent(iso(-31 * 86_400_000)), ""]) {
      const res = await get(`?hours=1&since=${bad}`);
      assert.equal(res.status, 400, bad);
      assert.equal(res.body.error, "invalid_query");
      assert.match(String(res.body.detail), /since/);
    }
    const plain = await get("?hours=1");
    assert.equal(plain.status, 200);
    assert.deepEqual(plain.body.counts, { dead: 1, delivered: 1 });
    assert.equal(plain.body.success_rate, 0.5);

    const switchedAt = iso(-5 * 60_000);
    const narrowed = await get(`?hours=1&since=${encodeURIComponent(switchedAt)}`);
    assert.equal(narrowed.status, 200);
    assert.equal(narrowed.body.window_since, switchedAt);
    assert.deepEqual(narrowed.body.counts, { delivered: 1 });
    assert.equal(narrowed.body.success_rate, 1);

    const old = await get(`?hours=1&since=${encodeURIComponent(iso(-3 * 3_600_000))}`);
    assert.equal(old.status, 200);
    assert.ok(Date.parse(String(old.body.window_since)) > Date.now() - 3_600_000 - 5_000, "an older since keeps the hours cutoff");
    assert.deepEqual(old.body.counts, { dead: 1, delivered: 1 });

    const withOffset = await get(`?hours=1&since=${encodeURIComponent(switchedAt.replace("Z", "+00:00"))}`);
    assert.equal(withOffset.body.window_since, switchedAt);
  });

  it("happy path: preflight, canary handoff, post-switch ?since= health that skips pre-switch failures, handoff, verify", async () => {
    const res = await cutover({ preSwitchDead: { [ID.ga4]: 5 } });
    assert.equal(res.status, 0, res.output);
    assert.deepEqual(res.calls.map(line), [
      "GET /config/export 200", "GET /destinations 200", "GET /destinations 200", "GET /destinations 200", "GET /destinations 200", "GET /destinations 200",
      `GET /destinations/${ID.ga4}/health?hours=1 200`, `GET /destinations/${ID.hubspot}/health?hours=1 200`, `GET /destinations/${ID.meta}/health?hours=1 200`,
      `POST /destinations/${ID.relay}/segment-handoff to=direct 200`, `POST /destinations/${ID.relay}/segment-handoff to=direct apply 200`,
      `GET /destinations/${ID.ga4}/health?hours=1&since=* 200`,
      `POST /destinations/${ID.relay}/segment-handoff to=direct 200`, `POST /destinations/${ID.relay}/segment-handoff to=direct apply 200`,
      `PATCH /destinations/${ID.meta} enabled=true 200`,
      `GET /destinations/${ID.ga4}/health?hours=1&since=* 200`, `GET /destinations/${ID.hubspot}/health?hours=1&since=* 200`, `GET /destinations/${ID.meta}/health?hours=1&since=* 200`,
    ]);
    assert.match(res.output, /cutover complete/);
    assert.equal(res.output.includes(KEY), false);

    // The canary's five pre-switch failures are inside the hours window. Only ?since= keeps them out.
    const [, canarySoak, canaryVerify] = healthOf(res.calls, ID.ga4);
    assert.equal(canarySoak!.response!.window_since, sinceOf(canarySoak!));
    assert.deepEqual(canarySoak!.response!.counts, { delivered: 20 });
    assert.equal(sinceOf(canaryVerify!), sinceOf(canarySoak!));
    const unwindowed = await app.request(`${ADMIN_PREFIX}/destinations/${ID.ga4}/health?hours=1`, { headers: { authorization: `Bearer ${KEY}` } });
    const body = await unwindowed.json() as { counts: Record<string, number>; success_rate: number };
    assert.deepEqual(body.counts, { dead: 5, delivered: 20 });
    assert.ok(Math.round((1 - body.success_rate) * 1e6) > errorLimitPpm, "without ?since= the canary would have failed its error-rate check");

    // Handoff targets count from the later handoff switch.
    const metaVerify = healthOf(res.calls, ID.meta).at(-1)!;
    assert.ok(Date.parse(sinceOf(metaVerify)!) >= Date.parse(sinceOf(canarySoak!)!));
    assert.deepEqual(world.dests.get(ID.relay)!.relayTargets, []);
    assert.ok([ID.ga4, ID.hubspot, ID.meta].every((id) => world.dests.get(id)!.enabled));
  });

  it("rolls the canary back through a fresh segment-handoff preview when its post-soak error rate breaches the trigger", async () => {
    const res = await cutover({ postSwitch: { [ID.ga4]: [...Array<Status>(10).fill("delivered"), ...Array<Status>(10).fill("dead")] } });
    assert.notEqual(res.status, 0);
    assert.ok(500_000 > errorLimitPpm);
    assert.match(res.output, /destination unhealthy: error rate 500000 ppm/);
    assert.match(res.output, /rolling back 1 target/);
    assert.deepEqual(res.calls.slice(-5).map(line), [
      `POST /destinations/${ID.relay}/segment-handoff to=direct 200`, `POST /destinations/${ID.relay}/segment-handoff to=direct apply 200`,
      `GET /destinations/${ID.ga4}/health?hours=1&since=* 200`,
      `POST /destinations/${ID.relay}/segment-handoff to=segment 200`, `POST /destinations/${ID.relay}/segment-handoff to=segment apply 200`,
    ]);
    const [forwardPreview, forwardApply, , backPreview, backApply] = res.calls.slice(-5);
    assert.equal(forwardApply!.body!.revision, forwardPreview!.response!.revision);
    assert.equal(backApply!.body!.revision, backPreview!.response!.revision, "the rollback applies its own fresh preview");
    assert.notEqual(backPreview!.response!.revision, forwardPreview!.response!.revision);
    assert.equal(res.calls.some((c) => c.method === "PATCH"), false, "nothing past the canary switched");
    assert.deepEqual(world.dests.get(ID.relay)!.relayTargets, ["HubSpot", "Google Analytics 4"]);
    assert.equal(world.dests.get(ID.ga4)!.enabled, false);
  });

  it("fails closed and rolls back on a post-soak queued backlog above max_queued_ratio", async () => {
    const res = await cutover({ postSwitch: { [ID.meta]: [...Array<Status>(10).fill("delivered"), ...Array<Status>(40).fill("pending")] } }, DIRECT_CANARY);
    assert.notEqual(res.status, 0);
    assert.match(res.output, /queued ratio 0\.8000 > max_queued_ratio 0\.5 \(queued=40, settled=10\)/);
    assert.match(res.output, /rolling back 1 target/);
    assert.deepEqual(res.calls.slice(-3).map(line), [
      `PATCH /destinations/${ID.meta} enabled=true 200`, `GET /destinations/${ID.meta}/health?hours=1&since=* 200`, `PATCH /destinations/${ID.meta} enabled=false 200`,
    ]);
    assert.equal(res.calls.some((c) => c.path.endsWith("/segment-handoff")), false);
    assert.equal(world.dests.get(ID.meta)!.enabled, false);
  });

  it("fails closed and rolls the handoff back when the canary settled nothing after soak (success_rate null)", async () => {
    const res = await cutover({ postSwitch: { [ID.ga4]: [] } });
    assert.notEqual(res.status, 0);
    assert.match(res.output, /no settled deliveries after soak \(queued=0\)/);
    assert.deepEqual(res.calls.slice(-3).map(line), [
      `GET /destinations/${ID.ga4}/health?hours=1&since=* 200`,
      `POST /destinations/${ID.relay}/segment-handoff to=segment 200`, `POST /destinations/${ID.relay}/segment-handoff to=segment apply 200`,
    ]);
    assert.equal(healthOf(res.calls, ID.ga4).at(-1)!.response!.success_rate, null);
    assert.deepEqual(world.dests.get(ID.relay)!.relayTargets, ["HubSpot", "Google Analytics 4"]);
  });

  it("automatically rolls the handoff back with allow_unsettled_rollback when the canary fails due to a queued backlog", async () => {
    const res = await cutover({ postSwitch: { [ID.ga4]: [...Array<Status>(10).fill("delivered"), ...Array<Status>(40).fill("pending")] } });
    assert.notEqual(res.status, 0);
    assert.match(res.output, /queued ratio 0\.8000/);
    assert.match(res.output, /rolling back 1 target/);
    assert.equal(res.calls.at(-1)!.status, 200);
    assert.equal(res.calls.at(-1)!.body!.allow_unsettled_rollback, true);
    assert.equal(res.calls.at(-1)!.response!.applied, true);
    assert.equal(res.calls.at(-1)!.response!.dropped_on_rollback, 40);
    assert.equal(res.calls.some((c) => c.method === "PATCH"), false, "nothing past the canary switched");
    assert.deepEqual(world.dests.get(ID.relay)!.relayTargets, ["HubSpot", "Google Analytics 4"]);
    assert.equal(world.dests.get(ID.ga4)!.enabled, false);

    // Because emergency rollback dropped direct's stranded pending rows, a later forward cutover is NOT blocked with 409.
    const nextForwardPreview = handoff(world, ID.relay, { direct_id: ID.ga4, target: "Google Analytics 4", to: "direct" });
    assert.equal(nextForwardPreview.status, 200);
    assert.equal(nextForwardPreview.body.unsettled, 0);
    const nextForwardApply = handoff(world, ID.relay, { direct_id: ID.ga4, target: "Google Analytics 4", to: "direct", revision: nextForwardPreview.body.revision });
    assert.equal(nextForwardApply.status, 200);
    assert.equal(nextForwardApply.body.applied, true);

    // Without allow_unsettled_rollback, rolling back an unsettled route still fails closed with 409.
    const strictRollbackPreview = handoff(world, ID.relay, { direct_id: ID.ga4, target: "Google Analytics 4", to: "segment" });
    assert.equal(strictRollbackPreview.status, 200);
    const strictRollbackApply = handoff(world, ID.relay, { direct_id: ID.ga4, target: "Google Analytics 4", to: "segment", revision: strictRollbackPreview.body.revision });
    assert.equal(strictRollbackApply.status, 409);
    assert.equal(strictRollbackApply.body.error, "unsettled_deliveries");
  });

  it("emergency rollback drops pending rows, keeps maybe_delivered rows, and a later forward cutover refuses until they settle", async () => {
    const res = await cutover({ postSwitch: { [ID.ga4]: [...Array<Status>(10).fill("delivered"), ...Array<Status>(38).fill("pending"), ...Array<Status>(2).fill("maybe_delivered")] } });
    assert.notEqual(res.status, 0);
    assert.match(res.output, /rolling back 1 target/);
    const back = res.calls.at(-1)!;
    assert.equal(back.status, 200);
    assert.equal(back.body!.allow_unsettled_rollback, true);
    assert.equal(back.response!.applied, true);
    assert.equal(back.response!.dropped_on_rollback, 38);
    assert.equal(back.response!.maybe_delivered_preserved, 2);
    assert.deepEqual(world.totals(ID.ga4), { delivered: 10, dropped: 38, maybe_delivered: 2 });
    assert.equal(world.dests.get(ID.ga4)!.enabled, false);

    const forwardPreview = handoff(world, ID.relay, { direct_id: ID.ga4, target: "Google Analytics 4", to: "direct" });
    assert.equal(forwardPreview.status, 200);
    assert.equal(forwardPreview.body.unsettled, 2);
    const forwardApply = handoff(world, ID.relay, { direct_id: ID.ga4, target: "Google Analytics 4", to: "direct", revision: forwardPreview.body.revision });
    assert.equal(forwardApply.status, 409);
    assert.equal(forwardApply.body.error, "unsettled_deliveries");

    for (const d of world.deliveries) if (d.status === "maybe_delivered") d.status = "delivered";
    const settledPreview = handoff(world, ID.relay, { direct_id: ID.ga4, target: "Google Analytics 4", to: "direct" });
    const settledApply = handoff(world, ID.relay, { direct_id: ID.ga4, target: "Google Analytics 4", to: "direct", revision: settledPreview.body.revision });
    assert.equal(settledApply.status, 200);
    assert.equal(settledApply.body.applied, true);
  });
});
