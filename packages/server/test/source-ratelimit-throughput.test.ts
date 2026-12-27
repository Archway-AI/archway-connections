import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { after, before, describe, it } from "node:test";
import { eq } from "drizzle-orm";
import { CONNECTIONS_CONFIG_V1_SCHEMA_ID, CONNECTIONS_CONFIG_V1_SCHEMA_VERSION } from "@archwayai/connections-sdk";
import type pg from "pg";
import { createApp } from "../src/app.ts";
import { sources } from "../src/db/schema.ts";
import { SourceRateLimiter, takeSourceSlot } from "../src/ratelimit.ts";
import { createTestApp, evt, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

type App = { request: (path: string, init: RequestInit) => Response | Promise<Response> };
type ListedSource = { id: string; name: string; key_prefix: string | null; rate_limit_per_minute: number };

const sqlText = (first: unknown) => typeof first === "string" ? first : (first as { text?: string } | undefined)?.text ?? "";

function watchRateWindowSql(pool: pg.Pool) {
  const stats = { count: 0, inflight: 0, maxInflight: 0 };
  let active = true;
  const origConnect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  const patchedClients = new Map<pg.PoolClient, (...args: unknown[]) => unknown>();
  const wrapClient = (client: pg.PoolClient | undefined) => {
    if (!client || patchedClients.has(client)) return;
    const origQuery = client.query.bind(client) as (...args: unknown[]) => unknown;
    patchedClients.set(client, origQuery);
    (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
      const text = sqlText(args[0]);
      const run = origQuery(...args);
      if (!active || !text.includes("source_rate_windows")) return run;
      stats.count += 1;
      stats.inflight += 1;
      stats.maxInflight = Math.max(stats.maxInflight, stats.inflight);
      if (run && typeof (run as Promise<unknown>).finally === "function") {
        return (run as Promise<unknown>).finally(() => { stats.inflight -= 1; });
      }
      stats.inflight -= 1;
      return run;
    };
  };
  (pool as unknown as { connect: (...args: unknown[]) => unknown }).connect = (...args: unknown[]) => {
    if (typeof args[0] === "function") {
      const cb = args[0] as (err: Error | undefined, client: pg.PoolClient | undefined, done: unknown) => void;
      return origConnect((err: Error | undefined, client: pg.PoolClient | undefined, done: unknown) => {
        wrapClient(client);
        cb(err, client, done);
      });
    }
    return (origConnect(...args) as Promise<pg.PoolClient>).then((client) => {
      wrapClient(client);
      return client;
    });
  };
  return Object.assign(stats, {
    reset() { stats.count = 0; stats.maxInflight = 0; },
    restore() {
      active = false;
      (pool as unknown as { connect: unknown }).connect = origConnect;
      for (const [client, origQuery] of patchedClients) {
        (client as unknown as { query: unknown }).query = origQuery;
      }
      patchedClients.clear();
    },
  });
}

/** Pauses the next pool client query whose SQL contains `match`, either before it reaches Postgres or after its result returns, until `release()`. */
function holdSql(pool: pg.Pool, match: string, when: "before" | "after") {
  const reached = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let armed = true;
  const origConnect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  const patchedClients = new Map<pg.PoolClient, (...args: unknown[]) => unknown>();
  const restore = () => {
    armed = false;
    (pool as unknown as { connect: unknown }).connect = origConnect;
    for (const [client, origQuery] of patchedClients) {
      (client as unknown as { query: unknown }).query = origQuery;
    }
    patchedClients.clear();
  };
  const wrapClient = (client: pg.PoolClient | undefined) => {
    if (!client || patchedClients.has(client)) return;
    const origQuery = client.query.bind(client) as (...args: unknown[]) => unknown;
    patchedClients.set(client, origQuery);
    (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
      if (armed && sqlText(args[0]).includes(match)) {
        restore();
        reached.resolve();
        if (when === "before") return gate.promise.then(() => origQuery(...args));
        const res = origQuery(...args);
        if (res && typeof (res as Promise<unknown>).then === "function") {
          return (res as Promise<unknown>).then((result) => gate.promise.then(() => result));
        }
        return res;
      }
      return origQuery(...args);
    };
  };
  (pool as unknown as { connect: (...args: unknown[]) => unknown }).connect = (...args: unknown[]) => {
    if (typeof args[0] === "function") {
      const cb = args[0] as (err: Error | undefined, client: pg.PoolClient | undefined, done: unknown) => void;
      return origConnect((err: Error | undefined, client: pg.PoolClient | undefined, done: unknown) => {
        wrapClient(client);
        cb(err, client, done);
      });
    }
    return (origConnect(...args) as Promise<pg.PoolClient>).then((client) => {
      wrapClient(client);
      return client;
    });
  };
  return { reached: reached.promise, release: () => gate.resolve() };
}

async function fibers<T>(fiberCount: number, perFiber: number, work: () => Promise<T>): Promise<T[]> {
  const results: T[] = [];
  await Promise.all(Array.from({ length: fiberCount }, async () => {
    for (let i = 0; i < perFiber; i++) results.push(await work());
  }));
  return results;
}

describe("source rate limits at high throughput", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  let now = new Date("2026-12-18T12:00:00Z");
  const base = () => `/admin/v1/workspaces/${w.slug}/sources`;

  before(async () => {
    t = await createTestApp({ now: () => now });
    w = await seedWorkspace(t);
  });
  after(async () => { await t.drop(); });

  const track = (app: App, key: string) =>
    app.request("/v1/track", { method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }, body: JSON.stringify(evt()) });
  const status = async (app: App, key: string) => (await track(app, key)).status;
  const createSource = async (name: string, rate?: number) => {
    const res = await t.call("POST", base(), { admin: true, body: { kind: "http", name, ...(rate === undefined ? {} : { rate_limit_per_minute: rate }) } });
    return { status: res.status, id: res.json?.id as string, key: res.json?.write_key as string };
  };
  const patch = (id: string, body: unknown, slug = w.slug) => t.call("PATCH", `/admin/v1/workspaces/${slug}/sources/${id}`, { admin: true, body });
  const windowCount = async (id: string) =>
    (await t.db.$client.query<{ count: number }>("select count from source_rate_windows where source_id = $1", [id])).rows[0]?.count ?? 0;
  const listed = async (id: string) => ((await t.call("GET", base(), { admin: true })).json as ListedSource[]).find((s) => s.id === id);

  it("enforces limits of 1, 3 and 4 exactly across two processes and reopens every one after the window", async () => {
    const a = t.app, b = createApp(t.deps);
    const spend = async (limit: number, key: string) => {
      const codes = [];
      for (let i = 0; i < limit + 2; i++) codes.push(await status(i % 2 ? b : a, key));
      assert.deepEqual(codes, [...Array<number>(limit).fill(202), 429, 429], `limit ${limit}`);
      assert.equal(await status(createApp(t.deps), key), 429);
    };
    const limited: [number, string][] = [];
    for (const limit of [1, 3, 4]) {
      const { key } = await createSource(`exact-${limit}`, limit);
      limited.push([limit, key]);
      await spend(limit, key);
      assert.equal((await track(a, key)).headers.get("retry-after"), "60");
    }
    now = new Date(now.getTime() + 45_000);
    assert.equal((await track(b, limited[0]![1])).headers.get("retry-after"), "15");
    now = new Date(now.getTime() + 16_000);
    for (const [limit, key] of limited) await spend(limit, key);
  });

  it("accepts 600,000 and 10,000,000 per minute on create, update, tracking rules and Config-as-Code v1, and rejects values out of range", async () => {
    for (const rate of [600_000, 10_000_000]) {
      const created = await createSource(`high-${rate}`, rate);
      assert.equal(created.status, 201);
      assert.equal((await listed(created.id))?.rate_limit_per_minute, rate);
      const patched = await patch(created.id, { rate_limit_per_minute: rate });
      assert.equal(patched.status, 200, patched.text);
      assert.equal(patched.json.rate_limit_per_minute, rate);
      const plan = await t.call("PUT", `/admin/v1/workspaces/${w.slug}/tracking-plans`, { admin: true, body: { name: `caps-${rate}`, enforcement_mode: "observe", rules: { events: { page_view: { max_per_minute: rate } } } } });
      assert.equal(plan.status, 200, plan.text);
    }
    const omitted = await createSource("default-limit");
    assert.equal((await listed(omitted.id))?.rate_limit_per_minute, 60_000);
    for (const bad of [0, -1, 1.5, 10_000_001]) {
      assert.equal((await createSource(`bad-${bad}`, bad)).status, 400, `create ${bad}`);
      assert.equal((await patch(omitted.id, { rate_limit_per_minute: bad })).status, 400, `patch ${bad}`);
      const plan = await t.call("PUT", `/admin/v1/workspaces/${w.slug}/tracking-plans`, { admin: true, body: { name: "bad-caps", enforcement_mode: "observe", rules: { events: { page_view: { max_per_minute: bad } } } } });
      assert.equal(plan.status, 400, `tracking rule ${bad}`);
    }

    const config = (rate: number) => ({
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
      resources: {
        sources: [{ kind: "http", name: "config-high", rateLimitPerMinute: rate }],
        trackingPlans: [{ name: "config-caps", status: "active", enforcementMode: "observe", rules: { events: { page_view: { max_per_minute: rate } } } }],
      },
    });
    const admin = (path: string, body: unknown, headers: Record<string, string> = {}) => t.call("POST", `/admin/v1/workspaces/${w.slug}/config/${path}`, { admin: true, body, headers });
    const tooHigh = await admin("validate", { config: config(10_000_001) });
    assert.equal(tooHigh.json.valid, false);
    assert.equal((await admin("diff", { config: config(10_000_001) })).status, 400);
    const valid = await admin("validate", { config: config(10_000_000) });
    assert.equal(valid.json.valid, true, valid.text);
    const diff = await admin("diff", { config: config(10_000_000) });
    assert.equal(diff.status, 200, diff.text);
    const applied = await admin("apply", { config: config(10_000_000), dry_run: false, plan_hash: diff.json.plan_hash }, { "if-match": `"${diff.json.current_revision}"` });
    assert.equal(applied.status, 200, applied.text);
    assert.equal(applied.json.applied, true);
    const rows = (await t.call("GET", base(), { admin: true })).json as ListedSource[];
    assert.equal(rows.find((s) => s.name === "config-high")?.rate_limit_per_minute, 10_000_000);
  });

  it("updates a source in its own workspace only, refuses system sources, and requires a known, non-empty patch", async () => {
    const own = await createSource("patchable", 10);
    const other = await seedWorkspace(t, { slug: "elsewhere" });
    assert.equal((await patch(own.id, { disabled: false }, other.slug)).status, 404);
    assert.equal((await patch(randomUUID(), { disabled: false })).status, 404);
    assert.equal((await patch("not-a-uuid", { disabled: false })).status, 404);

    const systemId = randomUUID();
    await t.db.insert(sources).values({ id: systemId, workspaceId: w.workspaceId, kind: "http", name: "__archway_system_probe" });
    const system = await patch(systemId, { rate_limit_per_minute: 5 });
    assert.equal(system.status, 400);
    assert.equal(system.json.error, "system_source_not_mutable");

    for (const body of [{}, { name: "renamed" }, { rate_limit_per_minute: 5, unknown: true }, null]) {
      const res = await patch(own.id, body);
      assert.equal(res.status, 400, JSON.stringify(body));
      assert.equal(res.json.error, "invalid_body");
    }

    const updated = await patch(own.id, { default_consent_scope: "analytics", environment: "preview" });
    assert.equal(updated.status, 200);
    const row = await listed(own.id);
    assert.deepEqual(updated.json, { id: own.id, kind: "http", name: "patchable", key_prefix: row?.key_prefix, default_consent_scope: "analytics", environment: "preview", rate_limit_per_minute: 10, disabled: false });
    assert.deepEqual(updated.json, row);
  });

  it("applies a raised, lowered or disabled limit on the next request, with no stale lease", async () => {
    const raised = await createSource("raise-me", 2);
    assert.deepEqual([await status(t.app, raised.key), await status(t.app, raised.key), await status(t.app, raised.key)], [202, 202, 429]);
    assert.equal((await patch(raised.id, { rate_limit_per_minute: 1_000 })).status, 200);
    assert.equal(await status(t.app, raised.key), 202);

    const lowered = await createSource("lower-me", 60_000);
    assert.equal(await status(t.app, lowered.key), 202);
    assert.equal((await patch(lowered.id, { rate_limit_per_minute: 5 })).status, 200);
    assert.equal(await status(t.app, lowered.key), 429);

    const toggled = await createSource("toggle-me", 60_000);
    assert.equal(await status(t.app, toggled.key), 202);
    const off = await patch(toggled.id, { disabled: true });
    assert.equal(off.json.disabled, true);
    assert.equal(await status(t.app, toggled.key), 401);
    const on = await patch(toggled.id, { disabled: false });
    assert.equal(on.json.disabled, false);
    assert.equal(await status(t.app, toggled.key), 202);
  });

  it("never grants more than the limit across two processes running at once, and refuses nothing before it is spent", async () => {
    const { id, key } = await createSource("shared-500", 500);
    const a = createApp(t.deps), b = createApp(t.deps);
    const codes = (await Promise.all([fibers(25, 10, () => status(a, key)), fibers(25, 10, () => status(b, key))])).flat();
    assert.equal(codes.length, 500);
    assert.equal(codes.filter((c) => c === 202).length, 500);
    assert.deepEqual([await status(a, key), await status(b, key)], [429, 429]);
    assert.equal(await windowCount(id), 500);
  });

  it("serves 2,000 concurrent takes at 600,000 per minute with a few window writes instead of 2,000", async (ctx) => {
    const calls = 2_000, fiberCount = 50, perFiber = calls / fiberCount;
    const baselineSource = await createSource("baseline-600k", 600_000);
    const leasedSource = await createSource("leased-600k", 600_000);
    const httpSource = await createSource("http-600k", 600_000);
    const watch = watchRateWindowSql(t.deps.db.$client);
    try {
      let started = performance.now();
      const baseline = await fibers(fiberCount, perFiber, () => takeSourceSlot(t.deps.db, baselineSource.id, 600_000, now));
      const baselineMs = performance.now() - started;
      const baselineSql = watch.count, baselineMaxInflight = watch.maxInflight;
      assert.equal(baseline.filter((r) => r.ok).length, calls);
      assert.equal(baselineSql, calls);

      watch.reset();
      const limiter = new SourceRateLimiter();
      started = performance.now();
      const leased = await fibers(fiberCount, perFiber, () => limiter.take(t.deps.db, leasedSource.id, 600_000, now));
      const leasedMs = performance.now() - started;
      const leasedSql = watch.count, leasedMaxInflight = watch.maxInflight;
      assert.equal(leased.filter((r) => r.ok).length, calls);
      assert.ok(leasedSql <= 5, `${leasedSql} window writes`);
      assert.ok(baselineSql / leasedSql > 400);
      assert.equal(leasedMaxInflight, 1);

      watch.reset();
      const app = createApp(t.deps);
      started = performance.now();
      const http = await fibers(fiberCount, 10, () => status(app, httpSource.key));
      const httpMs = performance.now() - started;
      assert.equal(http.filter((c) => c === 202).length, http.length);
      assert.ok(watch.count <= 1, `${watch.count} window writes for ${http.length} requests`);

      ctx.diagnostic(`baseline takeSourceSlot: ${calls} takes, ${baselineSql} source_rate_windows queries, up to ${baselineMaxInflight} concurrent upserts on one row, ${baselineMs.toFixed(0)} ms`);
      ctx.diagnostic(`SourceRateLimiter: ${calls} takes, ${leasedSql} source_rate_windows queries, up to ${leasedMaxInflight} concurrent upsert, ${leasedMs.toFixed(0)} ms (${(baselineSql / leasedSql).toFixed(0)}x fewer writes)`);
      ctx.diagnostic(`POST /v1/track: ${http.length} requests, ${watch.count} source_rate_windows queries, 0 x 429, ${httpMs.toFixed(0)} ms`);
    } finally {
      watch.restore();
    }
  });

  it("fails every waiter of a refill together when the database errors, then recovers", async () => {
    const { id } = await createSource("flaky", 60_000);
    const limiter = new SourceRateLimiter();
    let attempts = 0;
    const broken = Object.assign(Object.create(t.db) as typeof t.db, { execute: () => { attempts += 1; return Promise.reject(new Error("db down")); } });
    const outcomes = await Promise.allSettled(Array.from({ length: 10 }, () => limiter.take(broken, id, 60_000, now)));
    assert.equal(attempts, 1);
    assert.ok(outcomes.every((o) => o.status === "rejected"));
    assert.equal((await limiter.take(t.deps.db, id, 60_000, now)).ok, true);
  });

  it("keeps every leased slot when requests reach the limiter out of timestamp order or with a stale limit", async () => {
    const secret = randomBytes(24).toString("hex");
    const created = await t.call("POST", base(), { admin: true, body: { kind: "appsflyer", name: "hook-400", hmac_secret: secret, rate_limit_per_minute: 400 } });
    assert.equal(created.status, 201, created.text);
    const hookId = created.json.id as string;
    const app = createApp(t.deps);
    const webhook = () => {
      const raw = JSON.stringify({ event_id: randomUUID(), event: "install", timestamp: now.toISOString(), device_id: "device_1" });
      return app.request(`/v1/sources/webhooks/appsflyer/${hookId}`, { method: "POST", headers: { "content-type": "application/json", "x-appsflyer-signature": createHmac("sha256", secret).update(raw).digest("hex") }, body: raw });
    };
    const start = now.getTime();
    const watch = watchRateWindowSql(t.deps.db.$client);
    try {
      now = new Date(start + 1_000);
      const held = holdSql(t.deps.db.$client, "archway_lookup_source_by_id", "before");
      const late = webhook();
      await held.reached;
      now = new Date(start + 1_005);
      assert.equal((await webhook()).status, 202);
      held.release();
      assert.equal((await late).status, 202);
      assert.equal(watch.count, 1);
      const rest = await fibers(10, 40, async () => (await webhook()).status);
      assert.equal(rest.filter((c) => c === 202).length, 398);
      assert.equal(await windowCount(hookId), 400);

      now = new Date(start + 2_000);
      const capturedEarly = holdSql(t.deps.db.$client, "archway_lookup_source_by_id", "before");
      const refused = webhook();
      await capturedEarly.reached;
      now = new Date(start + 50_000);
      capturedEarly.release();
      const res = await refused;
      assert.equal(res.status, 429);
      assert.equal(res.headers.get("retry-after"), "12");

      const direct = await createSource("direct-400", 400);
      const limiter = new SourceRateLimiter();
      watch.reset();
      assert.equal((await limiter.take(t.deps.db, direct.id, 400, new Date(start + 1_005))).ok, true);
      assert.equal((await limiter.take(t.deps.db, direct.id, 400, new Date(start + 1_000))).ok, true);
      assert.equal(watch.count, 1);
      assert.equal((await limiter.take(t.deps.db, direct.id, 400, new Date(start + 1_010))).ok, true);
      assert.equal((await limiter.take(t.deps.db, direct.id, 60_000, new Date(start + 1_011))).ok, true);
      const taken = [];
      for (let i = 0; i < 397; i++) taken.push((await limiter.take(t.deps.db, direct.id, 400, new Date(start + 1_020 + i))).ok);
      assert.equal(taken.filter(Boolean).length, 396);
      assert.equal(await windowCount(direct.id), 400);
    } finally {
      watch.restore();
    }
  });

  it("serves a burst with strictly descending timestamps from one lease and discards no slot", async () => {
    const { id } = await createSource("descending-60k", 60_000);
    const limiter = new SourceRateLimiter();
    const start = now.getTime();
    const watch = watchRateWindowSql(t.deps.db.$client);
    try {
      const burst = await Promise.all(Array.from({ length: 200 }, (_, i) => limiter.take(t.deps.db, id, 60_000, new Date(start + 200 - i))));
      assert.equal(burst.filter((r) => r.ok).length, 200);
      assert.equal(watch.count, 1);
      assert.equal(await windowCount(id), 300);
      watch.reset();
      for (let i = 0; i < 100; i++) assert.equal((await limiter.take(t.deps.db, id, 60_000, new Date(start + i))).ok, true);
      assert.equal(watch.count, 0);
      assert.equal((await limiter.take(t.deps.db, id, 60_000, new Date(start + 300))).ok, true);
      assert.equal(watch.count, 1);
    } finally {
      watch.restore();
    }
  });

  it("refills against the committed limit and enabled state when a PATCH lands during the refill", async () => {
    const stale = await createSource("stale-cap", 60_000);
    const a = createApp(t.deps), b = createApp(t.deps);
    let held = holdSql(t.deps.db.$client, "source_rate_windows", "before");
    const paused = status(a, stale.key);
    await held.reached;
    assert.equal((await patch(stale.id, { rate_limit_per_minute: 500 })).status, 200);
    const fromB = await fibers(25, 20, () => status(b, stale.key));
    assert.equal(fromB.filter((c) => c === 202).length, 500);
    assert.equal(await status(b, stale.key), 429);
    assert.equal(await windowCount(stale.id), 500);
    held.release();
    assert.equal(await paused, 429);
    assert.equal(await windowCount(stale.id), 500);

    const lowered = await createSource("lowered-before-upsert", 60_000);
    const c = createApp(t.deps);
    held = holdSql(t.deps.db.$client, "source_rate_windows", "before");
    const first = status(c, lowered.key);
    await held.reached;
    assert.equal((await patch(lowered.id, { rate_limit_per_minute: 500 })).status, 200);
    held.release();
    assert.equal(await first, 202);
    assert.equal(await windowCount(lowered.id), 2);
    const rest = await fibers(25, 20, () => status(c, lowered.key));
    assert.equal(rest.filter((code) => code === 202).length, 499);
    assert.equal(await windowCount(lowered.id), 500);

    const disabled = await createSource("disabled-before-upsert", 60_000);
    const d = createApp(t.deps);
    held = holdSql(t.deps.db.$client, "source_rate_windows", "before");
    const pending = status(d, disabled.key);
    await held.reached;
    assert.equal((await patch(disabled.id, { disabled: true })).status, 200);
    held.release();
    assert.equal(await pending, 401);
    assert.equal(await windowCount(disabled.id), 0);
  });

  it("stamps a repeated disable that raced a re-enable with its own commit time", async () => {
    const { id } = await createSource("disable-race", 10);
    const disabledAt = async () => (await t.db.select({ at: sources.disabledAt }).from(sources).where(eq(sources.id, id)))[0]?.at?.toISOString();
    const start = now.getTime();
    const at = (offset: number) => new Date(start + offset).toISOString();
    now = new Date(start + 1_000);
    assert.equal((await patch(id, { disabled: true })).status, 200);
    assert.equal(await disabledAt(), at(1_000));
    now = new Date(start + 1_500);
    assert.equal((await patch(id, { disabled: true })).status, 200);
    assert.equal(await disabledAt(), at(1_000));

    const held = holdSql(t.deps.db.$client, '"sources"."workspace_id" = $2) limit', "after");
    const delayed = patch(id, { disabled: true });
    await held.reached;
    now = new Date(start + 2_000);
    const enabled = await patch(id, { disabled: false });
    assert.equal(enabled.json.disabled, false);
    assert.equal(await disabledAt(), undefined);
    now = new Date(start + 3_000);
    held.release();
    assert.equal((await delayed).json.disabled, true);
    assert.equal(await disabledAt(), at(3_000));
  });
});

describe("source disable on the real clock", () => {
  let t: TestApp;
  let w: Awaited<ReturnType<typeof seedWorkspace>>;

  before(async () => {
    t = await createTestApp();
    w = await seedWorkspace(t);
  });
  after(async () => { await t.drop(); });

  it("stamps a delayed repeat disable when its UPDATE runs, after a re-enable that overtook it", async () => {
    const base = `/admin/v1/workspaces/${w.slug}/sources`;
    const created = await t.call("POST", base, { admin: true, body: { kind: "http", name: "disable-race-real-clock", rate_limit_per_minute: 10 } });
    const id = created.json?.id as string;
    const patch = (body: unknown) => t.call("PATCH", `${base}/${id}`, { admin: true, body });
    const disabledAt = async () => (await t.db.select({ at: sources.disabledAt }).from(sources).where(eq(sources.id, id)))[0]?.at ?? null;

    assert.equal((await patch({ disabled: true })).status, 200);
    const first = await disabledAt();
    assert.ok(first);
    assert.equal((await patch({ disabled: true })).status, 200);
    assert.equal((await disabledAt())?.getTime(), first.getTime());

    const held = holdSql(t.deps.db.$client, 'update "sources"', "before");
    const delayed = patch({ disabled: true });
    await held.reached;
    assert.equal((await patch({ disabled: false })).json.disabled, false);
    assert.equal(await disabledAt(), null);
    const reEnabledAt = (await t.db.$client.query<{ at: Date }>("select clock_timestamp() as at")).rows[0]!.at;
    await new Promise((resolve) => setTimeout(resolve, 50));
    held.release();
    assert.equal((await delayed).json.disabled, true);
    const stamped = await disabledAt();
    assert.ok(stamped && stamped.getTime() > reEnabledAt.getTime(), `disabled_at ${stamped?.toISOString()} must be after re-enable ${reEnabledAt.toISOString()}`);
  });
});
