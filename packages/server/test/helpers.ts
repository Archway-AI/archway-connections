import { randomBytes } from "node:crypto";
import { LEGACY_SCOPE_EMPTY_SQL } from "@archwayai/connections-cdp";
import { cleanup } from "../../../scripts/privilege-fixture.mjs";
import { EnvCredentialSource, classifyByStatus, httpError, request } from "@archwayai/connections-sdk";
import type { CredentialSource, DestinationAdapter, MappedItem } from "@archwayai/connections-sdk";
import type { ConsentCategory } from "@archwayai/connections-spec";
import pg from "pg";
import { z } from "zod";
import { createApp } from "../src/app.ts";
import { createDb, runCdpMigrations, runMigrations } from "../src/db/client.ts";
import type { Deps } from "../src/deps.ts";

const ADMIN_URL = process.env.TEST_DATABASE_ADMIN_URL ?? "postgresql://postgres:dev@127.0.0.1:54418/postgres";
export const ADMIN_KEY = "test-admin-key-0123456789";
export const SECRET_KEY = randomBytes(32).toString("base64");
export const TEST_OWNER_ROLE = "connections_test_owner";
export const TEST_OWNER_PASSWORD = "connections_test_owner_dev";

let ownerRoleReady: Promise<void> | undefined;
function ensureTestOwnerRole(): Promise<void> {
  ownerRoleReady ??= (async () => {
    const admin = new pg.Client({ connectionString: ADMIN_URL });
    await admin.connect();
    try {
      await admin.query(`
        DO $$
        BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${TEST_OWNER_ROLE}') THEN
            CREATE ROLE ${TEST_OWNER_ROLE}
              LOGIN PASSWORD '${TEST_OWNER_PASSWORD}'
              NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
          END IF;
        EXCEPTION
          WHEN duplicate_object OR unique_violation THEN
            NULL;
        END
        $$;
      `);
    } finally {
      await admin.end();
    }
  })().catch((err) => {
    ownerRoleReady = undefined;
    throw err;
  });
  return ownerRoleReady;
}

export async function createTestDb(opts: { cdpEnabled?: boolean; migrationsFolder?: string } = {}) {
  await ensureTestOwnerRole();
  const name = `${process.env.TEST_DB_PREFIX ?? "connections_test"}_${randomBytes(5).toString("hex")}`;
  const admin = new pg.Client({ connectionString: ADMIN_URL });
  const actions: Array<() => Promise<unknown>> = [() => admin.end()];
  try {
    await admin.connect();
    await admin.query(`create database ${name} owner ${TEST_OWNER_ROLE}`);
    actions.unshift(() => admin.query(`drop database ${name} with (force)`));
    // CI's postgres:18 image runs in UTC. A native server takes the host's zone, which changes how timestamptz renders as text.
    await admin.query(`alter database ${name} set timezone to 'UTC'`);
    const parsedUrl = new URL(ADMIN_URL);
    parsedUrl.pathname = `/${name}`;
    const url = parsedUrl.toString();
    const runtimeParsed = new URL(url);
    runtimeParsed.username = TEST_OWNER_ROLE;
    runtimeParsed.password = TEST_OWNER_PASSWORD;
    const runtimeUrl = runtimeParsed.toString();

    // Superuser pool (`db` / `pool`) is for test setup & assertions; non-superuser NOBYPASSRLS table-owner
    // pool (`runtimeDb` / `runtimePool`) runs migrations and ALL runtime code under PG18 FORCE RLS.
    const { db, pool } = createDb(url, { max: 12 });
    actions.unshift(() => pool.end());
    const { db: runtimeDb, pool: runtimePool } = createDb(runtimeUrl, { max: 12 });
    actions.unshift(() => runtimePool.end());
    await runMigrations(runtimeDb, opts.migrationsFolder);
    if (opts.cdpEnabled) await runCdpMigrations(runtimeDb);
    return {
      db, pool, url,
      runtimeDb, runtimePool, runtimeUrl,
      drop: () => cleanup(actions),
    };
  } catch (error) {
    await cleanup(actions, error);
    throw error;
  }
}

export type VendorRequest = { url: string; headers: Record<string, string>; body: string };
export function fakeVendor() {
  const state = {
    requests: [] as VendorRequest[],
    received: new Map<string, number>(),
    respond: (_req: VendorRequest, _items: { id: string }[]): { status: number; body?: unknown; headers?: Record<string, string> } => ({ status: 200, body: { ok: true } }),
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const req: VendorRequest = { url: String(input), headers, body: typeof init?.body === "string" ? init.body : "" };
    state.requests.push(req);
    const items = (JSON.parse(req.body || "{}") as { items?: { id: string }[] }).items ?? [];
    const r = state.respond(req, items);
    if (r.status >= 200 && r.status < 300) for (const it of items) state.received.set(it.id, (state.received.get(it.id) ?? 0) + 1);
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status, headers: r.headers });
  }) as typeof fetch;
  return Object.assign(state, { fetch: fetchImpl });
}

export function fakeAdapter(type: string, category: ConsentCategory, limits = { maxBatchSize: 10, requestsPerSecond: 1000 }, extra: { idempotent?: DestinationAdapter["idempotent"] } = {}): DestinationAdapter<{ eventMap?: Record<string, string | null> }> {
  return {
    type, label: type, category, limits, credentialKeys: ["token"], ...extra,
    configSchema: z.object({ eventMap: z.record(z.string(), z.string().nullable()).optional() }),
    map(event, ctx) {
      const name = ctx.config.eventMap && event.event_name in ctx.config.eventMap ? ctx.config.eventMap[event.event_name] : event.event_name === "custom_skip_me" ? null : event.event_name;
      if (name === null || name === undefined) return { kind: "skip", reason: "event not mapped" };
      return { kind: "item", vendorEventName: name, matchInputs: [...(event.traits.email ? ["em"] : []), ...(event.context.click_ids.gclid ? ["gclid"] : [])], item: { id: event.event_id, name, email: event.traits.email, user_id: event.identity.user_id, gclid: event.context.click_ids.gclid, scope: event.consent.scope } };
    },
    async send(items: MappedItem[], ctx) {
      const res = await request({ fetch: ctx.fetch, method: "POST", url: `http://vendor.test/${type}?api_secret=${ctx.credentials.token}`, headers: { authorization: `Bearer ${ctx.credentials.token}` }, json: { items: items.map((i) => i.item) }, summary: { batch: items.length, events: items.map((i) => i.eventId) } });
      if (res.error) return { http: [res.record], outcomes: items.map(() => ({ ok: false as const, error: res.error! })) };
      const ok = res.status! >= 200 && res.status! < 300;
      return { http: [res.record], outcomes: items.map(() => (ok ? { ok: true as const } : { ok: false as const, error: { ...httpError(res), message: `HTTP ${res.status}: ${res.text.slice(0, 200)}` } })) };
    },
    classify: classifyByStatus,
  };
}

// Shared fake vendor fixtures for tests that do not exercise tenant isolation.
export function fixtureCredentials(env: Record<string, string | undefined>, options: { requireRef?: boolean } = {}): CredentialSource {
  const source = new EnvCredentialSource(env, { ...options, singleWorkspaceId: "fixture" });
  return { get: (request) => source.get({ ...request, workspaceId: "fixture" }) };
}

export type TestApp = Awaited<ReturnType<typeof createTestApp>>;

export async function createTestApp(opts: { adapters?: Deps["adapters"]; credentials?: CredentialSource; fetch?: typeof fetch; now?: () => Date; cdpEnabled?: boolean; trustProxy?: boolean; previousSecretKeys?: string[]; ingressGuard?: Deps["ingressGuard"]; reportKey?: string; logSkippedDeliveries?: boolean } = {}) {
  const testDb = await createTestDb({ cdpEnabled: opts.cdpEnabled });
  const vendor = fakeVendor();
  const deps: Deps & { adminKey: string } = {
    db: testDb.runtimeDb, pool: testDb.runtimePool, adapters: opts.adapters ?? {}, credentials: opts.credentials ?? fixtureCredentials({ CONNECTIONS_FAKE_MARKETING_TOKEN: "tok_marketing_secret_123", CONNECTIONS_FAKE_ANALYTICS_TOKEN: "tok_analytics_secret_456" }),
    fetch: opts.fetch ?? vendor.fetch, secretKey: SECRET_KEY,
    ...(opts.previousSecretKeys ? { previousSecretKeys: opts.previousSecretKeys } : {}),
    ...(opts.ingressGuard ? { ingressGuard: opts.ingressGuard } : {}),
    ...(opts.reportKey ? { reportKey: opts.reportKey } : {}),
    ...(opts.logSkippedDeliveries !== undefined ? { logSkippedDeliveries: opts.logSkippedDeliveries } : {}),
    adminKey: ADMIN_KEY, cronSecret: "cron-secret-abcdef", now: opts.now, cdpEnabled: opts.cdpEnabled ?? false, trustProxy: opts.trustProxy ?? true,
  };
  const app = createApp(deps);
  const call = async (method: string, path: string, init: { body?: unknown; raw?: string; headers?: Record<string, string>; admin?: boolean; key?: string } = {}) => {
    const headers: Record<string, string> = { ...(init.admin ? { authorization: `Bearer ${ADMIN_KEY}` } : init.key ? { authorization: `Bearer ${init.key}` } : {}), ...init.headers };
    const body = init.raw ?? (init.body === undefined ? undefined : JSON.stringify(init.body));
    if (body !== undefined && !headers["content-type"]) headers["content-type"] = "application/json";
    const res = await app.request(path, { method, headers, body });
    const text = await res.text();
    const parseJson = () => {
      try {
        return JSON.parse(text);
      } catch {
        return undefined;
      }
    };
    return { status: res.status, json: parseJson(), text, headers: res.headers };
  };
  return {
    ...testDb,
    deps,
    app,
    vendor,
    call,
    async drop() {
      await app.flushLinks().catch(() => {});
      await testDb.drop();
    },
  };
}

export async function seedWorkspace(t: TestApp, o: { slug?: string; shop?: string; scope?: "marketing" | "analytics" | "unknown" | "denied"; destinations?: { type: string; name: string; config?: Record<string, unknown>; enabled?: boolean; filter?: { include?: string[]; exclude?: string[] }; credentialRef?: string }[] } = {}) {
  const slug = o.slug ?? "shop";
  const ws = await t.call("POST", "/admin/v1/workspaces", { admin: true, body: { slug, name: slug, shop_domain: o.shop ?? `${slug}.example.com` } });
  if (ws.status !== 201) throw new Error(`workspace: ${ws.text}`);
  const http = await t.call("POST", `/admin/v1/workspaces/${slug}/sources`, { admin: true, body: { kind: "http", name: "web", default_consent_scope: o.scope ?? "unknown" } });
  const engine = await t.call("POST", `/admin/v1/workspaces/${slug}/sources`, { admin: true, body: { kind: "engine", name: "engine", default_consent_scope: o.scope ?? "unknown" } });
  const dests: Record<string, string> = {};
  for (const d of o.destinations ?? []) {
    const r = await t.call("POST", `/admin/v1/workspaces/${slug}/destinations`, { admin: true, body: { type: d.type, name: d.name, config: d.config ?? {}, enabled: d.enabled ?? true, event_filter: d.filter, credential_ref: d.credentialRef } });
    if (r.status !== 201) throw new Error(`destination: ${r.text}`);
    dests[d.name] = r.json.id;
  }
  return { slug, workspaceId: ws.json.id as string, writeKey: http.json.write_key as string, httpSourceId: http.json.id as string, engineSecret: engine.json.hmac_secret as string, engineSourceId: engine.json.id as string, dests };
}

const CONTROL_STMT_RE = /^(?:begin(?:\s+[^;]*)?|commit|rollback|savepoint\s+\S+|release\s+savepoint\s+\S+|set\s+local\s+[^;]+|select\s+set_config\([^;]+\))$/i;

function isTxOrScopeControlSql(text: string): boolean {
  // The guarded preamble is one DO statement with internal semicolons.
  const parts = text.replace(/DO \$rls\$.*?\$rls\$/gis, "").split(";").map((s) => s.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((part) =>
    CONTROL_STMT_RE.test(part) ||
    (part.startsWith("SELECT pg_catalog.set_config('app.workspace_id',") && part.endsWith(`WHERE ${LEGACY_SCOPE_EMPTY_SQL}`)),
  );
}

/** Counts the statements sent through the pool. `count` is all matching wire queries; `dataCount` excludes pure transaction / RLS-scope control frames. */
export function countPoolSql(pool: pg.Pool, only?: RegExp) {
  let count = 0;
  let dataCount = 0;
  let active = true;
  const wrapped = new WeakSet<object>();
  const wrapClient = (client: pg.PoolClient | undefined) => {
    if (!client || wrapped.has(client)) return;
    wrapped.add(client);
    const orig = client.query.bind(client) as (...args: unknown[]) => unknown;
    (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
      const text = typeof args[0] === "string" ? args[0] : (args[0] as { text?: string } | undefined)?.text ?? "";
      if (active && (!only || only.test(text))) {
        count += 1;
        if (!isTxOrScopeControlSql(text)) dataCount += 1;
      }
      return orig(...args);
    };
  };
  const origConnect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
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
  return {
    reset() { count = 0; dataCount = 0; },
    get count() { return count; },
    get dataCount() { return dataCount; },
    restore() {
      active = false;
      (pool as unknown as { connect: unknown }).connect = origConnect;
    },
  };
}

let counter = 0;
export const evt = (over: Record<string, unknown> = {}) => ({ event_id: `evt_${String(++counter).padStart(8, "0")}_${Math.random().toString(36).slice(2, 8)}`, event_name: "page_view", occurred_at: "2026-12-06T10:00:00Z", identity: { instance_id: "cid_1" }, ...over });
export const purchaseEvt = (id: string, over: Record<string, unknown> = {}) => evt({ event_id: `purchase_${id}`, event_name: "purchase", source: "server", properties: { order_id: id, currency: "USD", value_minor: 2500 }, ...over });
