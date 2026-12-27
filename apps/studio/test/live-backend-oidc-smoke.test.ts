import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, sign as signCrypto } from "node:crypto";
import { createServer as createHttpServer, type Server } from "node:http";
import { after, before, describe, it } from "node:test";
import {
  createConsoleOidcVerifier,
  createStaticOrgScopeAuthorizer,
  startConnectionsServer,
  validateConsoleOidcConfig,
  type Db,
  type StartedConnectionsServer,
} from "@archwayai/connections-server";
import { GET as getCatalog } from "../src/app/api/studio/catalog/route.ts";
import { GET as getConnectors } from "../src/app/api/studio/connectors/route.ts";
import { GET as getEventsStream } from "../src/app/api/studio/events/stream/route.ts";
import {
  GET as getSubscriptionTest,
  POST as applySubscriptionTest,
} from "../src/app/api/studio/profiles/[profileId]/klaviyo-subscriptions/route.ts";
import { GET as getSourceMetrics } from "../src/app/api/studio/sources/[id]/metrics/route.ts";
import { POST as postSource } from "../src/app/api/studio/sources/route.ts";
import { GET as listWorkspaceDrafts } from "../src/app/api/studio/syncs/drafts/route.ts";
import { GET as getCustomRun, POST as queueCustomRun } from "../src/app/api/studio/syncs/triggers/route.ts";
import { GET as reviewDeletion, DELETE as deleteSync } from "../src/app/api/studio/syncs/[id]/retirement/route.ts";
import { GET as listDrafts, POST as submitDraft } from "../src/app/api/studio/syncs/[id]/drafts/route.ts";
import { GET as inspectDraft } from "../src/app/api/studio/syncs/[id]/drafts/[draftId]/route.ts";
import { GET as reviewSql } from "../src/app/api/studio/syncs/[id]/drafts/[draftId]/query/route.ts";
import { GET as exportDraft } from "../src/app/api/studio/syncs/[id]/drafts/[draftId]/export/route.ts";
import { POST as previewDraft } from "../src/app/api/studio/syncs/[id]/drafts/preview/route.ts";
import { POST as decideDraft } from "../src/app/api/studio/syncs/[id]/drafts/[draftId]/[decision]/route.ts";
import { GET as getSyncRuns } from "../src/app/api/studio/syncs/[id]/runs/route.ts";
import { GET as getSyncRun } from "../src/app/api/studio/syncs/[id]/runs/[runId]/route.ts";
import { POST as cancelSyncRun } from "../src/app/api/studio/syncs/[id]/runs/[runId]/cancel/route.ts";
import { clearCachedStudioVerifier } from "../src/lib/studio-backend.ts";

const STORE_A = "11111111-1111-4111-8111-111111111111";
const WS_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WS_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SRC_A = "33333333-3333-4333-8333-333333333333";

/**
 * End-to-end live-backend OIDC smoke test:
 * Boots the real hardened `@archwayai/connections-server` (`startConnectionsServer` + `createApp`)
 * on loopback HTTP configured ONLY with Console OIDC (no static `adminKey`), then invokes
 * `apps/studio` BFF route handlers in `CONNECTIONS_BACKEND_AUTH_MODE=oidc` with real RS256 JWTs.
 */
describe("Live-backend Console OIDC smoke test (Studio BFF -> real @archwayai/connections-server)", () => {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pubJwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  const kid = "live-oidc-smoke-kid";

  let connectionsServer: StartedConnectionsServer | null = null;
  let jwksServer: Server | null = null;
  let apiBaseUrl = "";
  let jwksUrl = "";
  const prevEnv = new Map<string, string | undefined>();

  function signJwt(claims: Record<string, unknown>): string {
    const nowSec = Math.floor(Date.now() / 1000);
    const enc = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const header = enc({ alg: "RS256", typ: "at+jwt", kid });
    const payload = enc({
      iss: "http://127.0.0.1:18999",
      aud: "http://localhost:4450",
      sub: "usr_live_smoke",
      client_id: "connections-studio",
      actor_kind: "person",
      org_id: "org_fieldwork",
      org_role: "owner",
      store_id: STORE_A,
      iat: nowSec - 10,
      exp: nowSec + 600,
      ...claims,
    });
    const sig = signCrypto("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey).toString(
      "base64url",
    );
    return `${header}.${payload}.${sig}`;
  }

  before(async () => {
    // 1. Minimal loopback JWKS server so Studio's real verifier fetches the live RS256 public key.
    const jwksDoc = JSON.stringify({ keys: [{ ...pubJwk, kid, use: "sig", alg: "RS256" }] });
    jwksServer = createHttpServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(jwksDoc);
    });
    await new Promise<void>((resolve, reject) => {
      jwksServer!.once("error", reject);
      jwksServer!.listen(0, "127.0.0.1", () => resolve());
    });
    const jwksAddr = jwksServer.address();
    assert.ok(jwksAddr && typeof jwksAddr === "object");
    jwksUrl = `http://127.0.0.1:${jwksAddr.port}/jwks.json`;

    const issuer = `http://127.0.0.1:${jwksAddr.port}`;
    const bindingsJson = JSON.stringify([
      { orgId: "org_fieldwork", storeId: STORE_A, tenantId: WS_A },
    ]);
    const grantsJson = JSON.stringify({ org_fieldwork: [WS_A, WS_B] });

    const oidcParsed = validateConsoleOidcConfig(
      {
        CONSOLE_OIDC_ISSUER: issuer,
        CONSOLE_OIDC_AUDIENCE: "http://localhost:4450",
        CONSOLE_OIDC_CLIENT_ID: "connections-studio",
        CONSOLE_OIDC_JWKS_URL: jwksUrl,
        CONSOLE_STORE_BINDINGS_JSON: bindingsJson,
        CONSOLE_ORG_GRANTS_JSON: grantsJson,
        CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP: "true",
      },
      { allowLoopbackHttp: true, storeScope: "optional" },
    );
    assert.equal(oidcParsed.ok, true);
    if (!oidcParsed.ok) throw new Error("Invalid OIDC config for live smoke test");

    const serverVerifier = createConsoleOidcVerifier(oidcParsed.config, {
      jwks: { keys: [{ ...pubJwk, kid, use: "sig", alg: "RS256" }] },
      authorizeOrgScope: createStaticOrgScopeAuthorizer(oidcParsed.config.orgGrants!),
    });

    const hourly24h = Array.from({ length: 24 }, (_, idx) => ({
      hour: new Date(Date.UTC(2026, 11, 24, idx, 0, 0)).toISOString().replace(".000Z", "Z"),
      received: idx + 1,
      track: idx,
      page: 1,
      identify: 0,
      screen: 0,
      order: 0,
    }));

    const stubDb = {
      select: () => ({
        from: () => ({
          where: () => ({
            limit: async () => [{ id: WS_A, slug: "fieldwork-goods", name: "Fieldwork Goods" }],
          }),
        }),
      }),
      execute: async (query: { queryChunks?: unknown[] }) => {
        const text = JSON.stringify(query?.queryChunks ?? []);
        if (text.includes("archway_lookup_workspace")) {
          return {
            rows: [
              {
                id: WS_A,
                slug: "fieldwork-goods",
                name: "Fieldwork Goods",
                shop_domain: null,
                created_at: "2026-12-24T00:00:00.000Z",
              },
            ],
          };
        }
        return {
          rows: [{ source_id: SRC_A, total_24h: 300, hourly_24h: hourly24h }],
        };
      },
    } as unknown as Db;

    // 2. Real hardened @archwayai/connections-server (OIDC-only, zero static adminKey).
    connectionsServer = await startConnectionsServer({
      host: "127.0.0.1",
      port: 0,
      deps: {
        db: stubDb,
        adapters: {},
        credentials: { get: async () => null },
        fetch: globalThis.fetch,
        secretKey: Buffer.alloc(32, 7).toString("base64"),
        consoleOidcVerifier: serverVerifier,
      },
    });
    apiBaseUrl = `http://127.0.0.1:${connectionsServer.port}`;

    // 3. Configure Studio BFF strictly in OIDC pass-through mode (NO CONNECTIONS_ADMIN_KEY).
    const overrides: Record<string, string | undefined> = {
      NODE_ENV: "test",
      APP_ORIGIN: "http://localhost:4450",
      CONNECTIONS_API_URL: apiBaseUrl,
      CONNECTIONS_BACKEND_AUTH_MODE: "oidc",
      CONNECTIONS_ADMIN_KEY: undefined,
      CONSOLE_OIDC_ISSUER: issuer,
      CONSOLE_OIDC_AUDIENCE: "http://localhost:4450",
      CONSOLE_OIDC_CLIENT_ID: "connections-studio",
      CONSOLE_OIDC_JWKS_URL: jwksUrl,
      CONSOLE_STORE_BINDINGS_JSON: bindingsJson,
      CONSOLE_ORG_GRANTS_JSON: grantsJson,
      CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP: "true",
    };
    for (const [k, v] of Object.entries(overrides)) {
      prevEnv.set(k, process.env[k]);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    clearCachedStudioVerifier();
  });

  after(async () => {
    clearCachedStudioVerifier();
    for (const [k, v] of prevEnv.entries()) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await connectionsServer?.close();
    if (jwksServer) {
      await new Promise<void>((resolve) => jwksServer!.close(() => resolve()));
    }
  });

  it("scopes test subscription comparisons to one workspace and requires a same-origin operator with CSRF", async () => {
    const origin = "http://localhost:4450";
    const url = `${origin}/api/studio/profiles/${SRC_A}/klaviyo-subscriptions`;
    const context = { params: Promise.resolve({ profileId: SRC_A }) };
    const headers = (org_role: string) => ({
      Authorization: `Bearer ${signJwt({ iss: process.env["CONSOLE_OIDC_ISSUER"], org_role })}`,
    });
    const write = (role: string, from = origin) => new Request(url, {
      method: "POST",
      headers: { ...headers(role), Origin: from, "Content-Type": "application/json" },
      body: "{}",
    });
    assert.equal((await getSubscriptionTest(new Request(url + "?workspace=" + WS_B, { headers: headers("owner") }), context)).status, 403);
    const invalid = { params: Promise.resolve({ profileId: "../other" }) };
    assert.equal((await getSubscriptionTest(new Request(url, { headers: headers("owner") }), invalid)).status, 400);
    assert.equal((await applySubscriptionTest(write("member"), context)).status, 403);
    assert.equal((await applySubscriptionTest(write("owner", "https://example.com"), context)).status, 403);
    const noCsrf = await applySubscriptionTest(write("owner"), context);
    assert.equal(noCsrf.status, 403);
    assert.equal((await noCsrf.json()).error, "csrf_invalid");
  });

  it("limits custom runs to one sync, a Console session and same-origin operator writes", async (t) => {
    const origin = "http://localhost:4450";
    const url = `${origin}/api/studio/syncs/triggers`;
    const token = (org_role: string) => signJwt({ iss: process.env["CONSOLE_OIDC_ISSUER"], org_role });
    const viewer = `Bearer ${token("member")}`;
    const operator = `Bearer ${token("owner")}`;
    const read = (query: string) => getCustomRun(new Request(`${url}?${query}`, { headers: { Authorization: viewer } }));
    const body = { sync_id: SRC_A, mode: "incremental", revision: "a".repeat(64), request_id: WS_A, confirm: true };
    const write = (authorization = operator, from = origin, query = "") => queueCustomRun(new Request(url + query, {
      method: "POST",
      headers: { Authorization: authorization, Origin: from, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    }));
    const id = `sync_id=${SRC_A}`;
    const slug = "sync_slug=klaviyo-test";
    assert.equal((await getCustomRun(new Request(url))).status, 401);
    assert.equal((await read(`${id}&workspace=${WS_B}`)).status, 403);
    assert.equal((await write(viewer)).status, 403);
    assert.equal((await write(operator, "https://example.com")).status, 403);

    const upstream = `${apiBaseUrl}/admin/v1/workspaces/${WS_A}/retl/triggers`;
    const calls: unknown[] = [];
    const fetchOriginal = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith(upstream)) return fetchOriginal(input, init);
      const headers = new Headers(init?.headers);
      calls.push([String(input), init?.method, headers.get("Authorization") === (init?.method === "GET" ? viewer : operator),
        headers.get("X-Workspace-Id"), init?.body]);
      return Response.json({ sync_id: SRC_A }, { status: init?.method === "POST" ? 202 : 200 });
    });
    for (const query of ["", "sync_id=", slug + "%20", id + "&" + slug, id + "&" + id, slug + "&" + slug, id + "&sql=x"]) {
      assert.equal((await read(query)).status, 400);
    }
    assert.equal((await write(operator, origin, "?" + id)).status, 400);
    try {
      process.env["CONNECTIONS_BACKEND_AUTH_MODE"] = "static";
      assert.equal((await read(id)).status, 403);
      assert.equal((await write()).status, 403);
    } finally {
      process.env["CONNECTIONS_BACKEND_AUTH_MODE"] = "oidc";
    }
    assert.equal((await read(id)).status, 200);
    assert.equal((await read(slug)).status, 200);
    assert.equal((await write()).status, 202);
    assert.deepEqual(calls, [
      [`${upstream}?${id}`, "GET", true, WS_A, undefined],
      [`${upstream}?${slug}`, "GET", true, WS_A, undefined],
      [upstream, "POST", true, WS_A, JSON.stringify(body)],
    ]);
  });

  it("binds deletion to an OIDC operator, one workspace and the exact reviewed sync", async (t) => {
    const origin = "http://localhost:4450";
    const path = `/syncs/${SRC_A}/retirement`;
    const url = origin + "/api/studio" + path;
    const upstream = `${apiBaseUrl}/admin/v1/workspaces/${WS_A}/retl${path}`;
    const context = { params: Promise.resolve({ id: SRC_A }) };
    const invalid = { params: Promise.resolve({ id: "../other" }) };
    const token = (org_role: string) => `Bearer ${signJwt({ iss: process.env["CONSOLE_OIDC_ISSUER"], org_role })}`;
    const operator = token("admin");
    const viewer = token("member");
    const intent = { revision: "a".repeat(64), confirm: true };
    const review = (authorization = operator, query = "") => new Request(url + query, {
      headers: { Authorization: authorization },
    });
    const write = (body: unknown = intent, authorization = operator, from = origin, query = "") => new Request(url + query, {
      method: "DELETE",
      headers: { Authorization: authorization, Origin: from, "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    const impact = { runs: 2, drafts: 0, triggers: 1, checkpoint_rows: 12 };
    const target = { sync_id: SRC_A, revision: intent.revision, impact };
    const preview = { ...target, sync_revision: "b".repeat(64), can_delete: true, blockers: [] };
    const receipt = { ...target, deleted: true };
    const calls: unknown[] = [];
    const original = globalThis.fetch;
    let result = Response.json({ ...preview, query_sql: "private context" });
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith(apiBaseUrl)) return original(input, init);
      const headers = new Headers(init?.headers);
      calls.push([String(input), init?.method, headers.get("Authorization") === operator, headers.get("X-Workspace-Id"), init?.body]);
      return result.clone();
    });

    assert.equal((await reviewDeletion(new Request(url), context)).status, 401);
    assert.equal((await reviewDeletion(review(viewer), context)).status, 403);
    assert.equal((await deleteSync(write(intent, viewer), context)).status, 403);
    assert.equal((await deleteSync(write(intent, operator, "https://example.com"), context)).status, 403);
    assert.equal((await reviewDeletion(review(operator, "?workspace=" + WS_B), context)).status, 403);
    assert.equal((await deleteSync(write(intent, operator, origin, "?workspace=" + WS_B), context)).status, 403);
    assert.equal((await reviewDeletion(review(), invalid)).status, 400);
    assert.equal((await deleteSync(write(), invalid)).status, 400);
    for (const query of ["?force=true", `?workspace=${WS_A}&workspace=${WS_A}`]) {
      assert.equal((await reviewDeletion(review(operator, query), context)).status, 400);
      assert.equal((await deleteSync(write(intent, operator, origin, query), context)).status, 400);
    }
    for (const body of [{}, { ...intent, confirm: false }, { ...intent, revision: "wrong" }, { ...intent, sync_id: WS_B }]) {
      assert.equal((await deleteSync(write(body), context)).status, 400);
    }
    try {
      process.env["CONNECTIONS_BACKEND_AUTH_MODE"] = "static";
      assert.equal((await reviewDeletion(review(), context)).status, 403);
      assert.equal((await deleteSync(write(), context)).status, 403);
    } finally {
      process.env["CONNECTIONS_BACKEND_AUTH_MODE"] = "oidc";
    }
    assert.deepEqual(calls, []);
    const response = await reviewDeletion(review(), context);
    assert.match(response.headers.get("cache-control") ?? "", /no-store/);
    assert.deepEqual(await response.json(), preview);
    result = Response.json(receipt);
    assert.deepEqual(await (await deleteSync(write(), context)).json(), receipt);
    assert.deepEqual(calls, [
      [upstream, "GET", true, WS_A, undefined],
      [upstream, "DELETE", true, WS_A, JSON.stringify(intent)],
    ]);
    result = Response.json({ error: "stale", detail: "private context" }, { status: 409 });
    const stale = await deleteSync(write(), context);
    assert.equal(stale.status, 409);
    assert.doesNotMatch(await stale.text(), /private context/);
    result = Response.json({ ...receipt, revision: "c".repeat(64) });
    assert.equal((await deleteSync(write(), context)).status, 502);
    result = Response.json(receipt, { status: 202 });
    assert.equal((await deleteSync(write(), context)).status, 502);
    result = Response.json({ ...preview, blockers: ["pending_drafts"] });
    assert.equal((await reviewDeletion(review(), context)).status, 502);
    const blocked = { ...preview, can_delete: false, blockers: ["pending_drafts"] };
    result = Response.json(blocked);
    assert.deepEqual(await (await reviewDeletion(review(), context)).json(), blocked);
    result = Response.json({ ...preview, impact: { ...impact, runs: -1 } });
    assert.equal((await reviewDeletion(review(), context)).status, 502);
  });

  it("confines portable changes to approved fields and the operator's target workspace", async t => {
    const origin = "http://localhost:4450";
    const path = `/syncs/${SRC_A}/drafts`;
    const url = origin + "/api/studio" + path;
    const upstream = `${apiBaseUrl}/admin/v1/workspaces/${WS_A}/retl${path}`;
    const context = { params: Promise.resolve({ id: SRC_A, draftId: WS_A }) };
    const token = (org_role: string) => `Bearer ${signJwt({ iss: process.env["CONSOLE_OIDC_ISSUER"], org_role })}`;
    const operator = token("owner");
    const viewer = token("member");
    const promotion = { schema: "archway.connections.sync-change/v1", mapping_change: { field: "first_name", operation: "set" } };
    const body = { promotion, column: "target_name" };
    const preview = { sync_id: SRC_A, preview_version: "b".repeat(64),
      mapping_change: { field: "first_name", before: null, after: body.column } };
    const download = (authorization = operator, query = "") => new Request(url + "/" + WS_A + "/export" + query,
      { headers: { Authorization: authorization } });
    const write = (payload: unknown = body, authorization = operator, from = origin) => new Request(url + "/preview", {
      method: "POST", headers: { Authorization: authorization, Origin: from, "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
    const calls: unknown[] = [];
    let result = Response.json(promotion);
    const original = globalThis.fetch;
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith(apiBaseUrl)) return original(input, init);
      const headers = new Headers(init?.headers);
      calls.push([String(input), init?.method, headers.get("Authorization") === operator, headers.get("X-Workspace-Id"), init?.body]);
      return result.clone();
    });
    assert.equal((await exportDraft(download(viewer), context)).status, 403);
    for (const handler of [previewDraft, submitDraft]) {
      const ambiguous = new Request(url + (handler === previewDraft ? "/preview" : ""), {
        method: "POST", headers: write().headers,
        body: JSON.stringify(body).replace('"column":', '"column":"other","column":'),
      });
      assert.equal((await handler(ambiguous, context)).status, 400);
    }
    assert.equal(calls.length, 0);
    assert.equal((await exportDraft(download(operator, "?workspace=" + WS_B), context)).status, 403);
    assert.equal((await previewDraft(write(body, viewer), context)).status, 403);
    assert.equal((await previewDraft(write(body, operator, "https://example.com"), context)).status, 403);
    assert.equal((await previewDraft(write({ promotion }), context)).status, 400);
    assert.equal((await previewDraft(write({ ...body, sync_id: WS_B }), context)).status, 400);
    try {
      process.env["CONNECTIONS_BACKEND_AUTH_MODE"] = "static";
      assert.equal((await exportDraft(download(), context)).status, 403);
      assert.equal((await previewDraft(write(), context)).status, 403);
    } finally {
      process.env["CONNECTIONS_BACKEND_AUTH_MODE"] = "oidc";
    }
    const file = await exportDraft(download(), context);
    assert.match(file.headers.get("cache-control") ?? "", /no-store/);
    assert.deepEqual(await file.json(), promotion);
    result = Response.json(preview);
    assert.deepEqual(await (await previewDraft(write(), context)).json(), preview);
    assert.deepEqual(calls, [
      [upstream + "/" + WS_A + "/export", "GET", true, WS_A, undefined],
      [upstream + "/preview", "POST", true, WS_A, JSON.stringify(body)],
    ]);
    result = Response.json({ ...promotion, query_sql: "private context" });
    assert.equal((await exportDraft(download(), context)).status, 502);
    result = Response.json({ ...preview, sync_id: WS_B });
    assert.equal((await previewDraft(write(), context)).status, 502);
    result = Response.json(preview, { status: 202 });
    assert.equal((await previewDraft(write(), context)).status, 502);
    assert.equal((await submitDraft(write({ ...body, preview_version: preview.preview_version }), context)).status, 502);
    result = Response.json({ error: "stale", detail: "private context" }, { status: 409 });
    const stale = await previewDraft(write(), context);
    assert.equal(stale.status, 409);
    assert.doesNotMatch(await stale.text(), /private context/);
  });

  it("withdraws a draft only through the operator's workspace and requires a confirmed decision", async t => {
    const origin = "http://localhost:4450";
    const path = `/syncs/${SRC_A}/drafts/${WS_A}/withdraw`;
    const url = origin + "/api/studio" + path;
    const context = { params: Promise.resolve({ id: SRC_A, draftId: WS_A, decision: "withdraw" }) };
    const token = (org_role: string) => `Bearer ${signJwt({ iss: process.env["CONSOLE_OIDC_ISSUER"], org_role })}`;
    const admin = token("admin");
    const versions = { draft_version: "a".repeat(64), resource_version: "b".repeat(64) };
    const body = JSON.stringify({ ...versions, mapping_change: { field: "first_name", column: null } });
    const write = (payload = body, authorization = admin, from = origin) => new Request(url, {
      method: "POST", headers: { Authorization: authorization, Origin: from, "Content-Type": "application/json" },
      body: payload,
    });
    const original = globalThis.fetch;
    const calls: unknown[] = [];
    const receipt = {
      ...versions, id: WS_A, sync_id: SRC_A, status: "withdrawn", created_at: "2026-12-26T12:00:00.000Z",
      decided_at: "2026-12-26T12:01:00.000Z", can_approve: false, can_reject: false, is_author: true, stale: false,
      mapping_change: { field: "first_name", before: "first", after: null, current: "first" },
    };
    let result = Response.json(receipt);
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith(apiBaseUrl)) return original(input, init);
      const headers = new Headers(init?.headers);
      calls.push([String(input), init?.method, headers.get("Authorization") === admin, headers.get("X-Workspace-Id"), init?.body]);
      return result.clone();
    });
    assert.equal((await decideDraft(write(body, token("member")), context)).status, 403);
    assert.equal((await decideDraft(write(body, admin, "https://example.com"), context)).status, 403);
    assert.equal((await decideDraft(write(body.replace('"column":', '"column":"other","column":')), context)).status, 400);
    assert.equal(calls.length, 0);
    assert.equal((await decideDraft(write(), context)).status, 200);
    assert.deepEqual(calls, [[`${apiBaseUrl}/admin/v1/workspaces/${WS_A}/retl${path}`, "POST", true, WS_A, body]]);
    result = Response.json(receipt, { status: 202 });
    assert.equal((await decideDraft(write(), context)).status, 502);
    result = Response.json({ error: "draft_closed", detail: "private context" }, { status: 409 });
    const stale = await decideDraft(write(), context);
    assert.equal(stale.status, 409);
    assert.doesNotMatch(await stale.text(), /private context/);
    assert.equal(calls.length, 3);
  });

  it("exposes both queries only on explicit operator read with matching versions and digests", async t => {
    const origin = "http://localhost:4450";
    const path = `/syncs/${SRC_A}/drafts`;
    const url = origin + "/api/studio" + path;
    const upstream = `${apiBaseUrl}/admin/v1/workspaces/${WS_A}/retl${path}`;
    const detail = upstream + "/" + WS_A;
    const context = { params: Promise.resolve({ id: SRC_A, draftId: WS_A, decision: "approve" }) };
    const token = (org_role: string) => `Bearer ${signJwt({ iss: process.env["CONSOLE_OIDC_ISSUER"], org_role })}`;
    const owner = token("owner");
    const viewer = token("member");
    const text = {
      id: WS_A, sync_id: SRC_A, draft_version: "b".repeat(64),
      before_sql: "select a from sample", after_sql: "select b as a from sample -- café",
    };
    const sha = (value: string) => createHash("sha256").update(value).digest("hex");
    const change = {
      before_sha256: sha(text.before_sql), after_sha256: sha(text.after_sql), rows: 10, changed: 8, held: 3,
    };
    const versions = { draft_version: text.draft_version, resource_version: "c".repeat(64) };
    const summary = {
      ...versions, id: WS_A, sync_id: SRC_A, status: "pending", created_at: "2026-12-26T12:00:00.000Z",
      decided_at: null, can_approve: true, can_reject: true, is_author: false, stale: false, query_change: change,
    };
    const get = (authorization = owner, search = "") => new Request(url + "/" + WS_A + "/query" + search,
      { headers: { Authorization: authorization } });
    const post = (data: unknown, authorization = owner, from = origin) => new Request(url, {
      method: "POST", headers: { Authorization: authorization, Origin: from, "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
    const submission = { revision: "d".repeat(64), query_sql: text.after_sql };
    const decision = { ...versions, query_sha256: change.after_sha256 };
    const original = globalThis.fetch;
    let metadata = Response.json(summary);
    let queries = Response.json(text);
    const calls: unknown[] = [];
    t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (!String(input).startsWith(apiBaseUrl)) return original(input, init);
      const headers = new Headers(init?.headers);
      calls.push([String(input), init?.method, headers.get("Authorization") === owner, headers.get("X-Workspace-Id")]);
      return (String(input) === detail + "/query" ? queries : metadata).clone();
    });
    assert.equal((await reviewSql(get(viewer), context)).status, 403);
    assert.equal((await reviewSql(get(owner, "?workspace=" + WS_B), context)).status, 403);
    assert.equal((await reviewSql(get(owner, "?sql=1"), context)).status, 400);
    assert.equal((await submitDraft(post(submission, viewer), context)).status, 403);
    assert.equal((await submitDraft(post(submission, owner, "https://example.com"), context)).status, 403);
    assert.equal((await submitDraft(post({ ...submission, schedule_minutes: 1 }), context)).status, 400);
    assert.equal((await decideDraft(post({ ...decision, mapping_change: null }), context)).status, 400);
    assert.equal((await decideDraft(post({ ...decision, query_sql: text.after_sql }), context)).status, 400);
    try {
      process.env["CONNECTIONS_BACKEND_AUTH_MODE"] = "static";
      assert.equal((await reviewSql(get(), context)).status, 403);
      assert.equal((await submitDraft(post(submission), context)).status, 403);
    } finally { process.env["CONNECTIONS_BACKEND_AUTH_MODE"] = "oidc"; }
    assert.deepEqual(calls, []);
    const read = await reviewSql(get(), context);
    assert.equal(read.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await read.json(), text);
    assert.deepEqual(calls, [[detail, "GET", true, WS_A], [detail + "/query", "GET", true, WS_A]]);
    for (const mismatch of [
      { sync_id: WS_B }, { id: WS_B }, { draft_version: "a".repeat(64) },
      { before_sql: text.before_sql + " " }, { after_sql: text.after_sql + " " }, { debug: "details" },
    ]) {
      queries = Response.json({ ...text, ...mismatch });
      const invalid = await reviewSql(get(), context);
      assert.equal(invalid.status, 502);
      assert.doesNotMatch(await invalid.text(), /select|sample|details/);
    }
    queries = Response.json({ error: text.after_sql }, { status: 403 });
    assert.doesNotMatch(await (await reviewSql(get(), context)).text(), /sample/);
    for (const invalid of [
      { ...summary, query_sql: text.after_sql }, { ...summary, query_change: { ...change, changed: 11 } },
      { ...summary, query_change: { ...change, held: -1 } }, { ...summary, proposed_schedule_minutes: null },
    ]) {
      metadata = Response.json(invalid);
      assert.equal((await inspectDraft(get(), context)).status, 502);
      assert.equal((await submitDraft(post(submission), context)).status, 502);
      assert.equal((await decideDraft(post(decision), context)).status, 502);
      metadata = Response.json({ drafts: [invalid], next_cursor: null });
      assert.equal((await listDrafts(get(), context)).status, 502);
      assert.equal((await listWorkspaceDrafts(get())).status, 502);
    }
    metadata = Response.json({ error: text.after_sql, detail: text.before_sql }, { status: 400 });
    const failed = await submitDraft(post(submission), context);
    assert.equal(failed.status, 400);
    assert.doesNotMatch(await failed.text(), /sample/);
  });

  it("limits schedule draft reads to this workspace and decisions to same-origin operators", async () => {
    const origin = "http://localhost:4450";
    const base = origin + "/api/studio/syncs/";
    const drafts = base + SRC_A + "/drafts";
    const token = (org_role: string) => signJwt({ iss: process.env["CONSOLE_OIDC_ISSUER"], org_role });
    const headers = { Authorization: `Bearer ${token("owner")}` };
    const write = (url: string, role = "owner", from = origin) => new Request(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${token(role)}`, Origin: from, "Content-Type": "application/json" },
      body: "{}",
    });
    const params = { id: SRC_A, draftId: WS_A, decision: "approve" };
    const context = { params: Promise.resolve(params) };
    const foreign = `?workspace=${WS_B}`;
    assert.equal((await listWorkspaceDrafts(new Request(base + "drafts" + foreign, { headers }))).status, 403);
    assert.equal((await listDrafts(new Request(drafts + foreign, { headers }), context)).status, 403);
    assert.equal((await inspectDraft(new Request(drafts + "/" + WS_A), context)).status, 401);
    assert.equal((await submitDraft(write(drafts, "member"), context)).status, 403);
    const action = drafts + "/" + WS_A + "/approve";
    assert.equal((await decideDraft(write(action, "owner", "https://example.com"), context)).status, 403);
    assert.equal((await decideDraft(write(action, "member"), context)).status, 403);
    for (const invalid of [{ id: ".." }, { draftId: "../other" }, { decision: "run" }]) {
      const bad = { params: Promise.resolve({ ...params, ...invalid }) };
      assert.equal((await decideDraft(write(action), bad)).status, 400);
    }
    const badSync = { params: Promise.resolve({ id: "../other" }) };
    assert.equal((await submitDraft(write(drafts), badSync)).status, 400);
    assert.equal((await listDrafts(new Request(drafts, { headers }), badSync)).status, 400);
    const badDraft = { params: Promise.resolve({ ...params, draftId: ".." }) };
    assert.equal((await inspectDraft(new Request(drafts, { headers }), badDraft)).status, 400);
  });

  it("scopes warehouse history to the current workspace and protects cancellation", async () => {
    const origin = "http://localhost:4450";
    const runs = `${origin}/api/studio/syncs/${SRC_A}/runs`;
    const token = (org_role: string) => signJwt({ iss: process.env["CONSOLE_OIDC_ISSUER"], org_role });
    const headers = { Authorization: `Bearer ${token("owner")}` };
    const cancel = (role: string, originHeader: string) => new Request(`${runs}/${WS_A}/cancel`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token(role)}`,
        Origin: originHeader,
        "Content-Type": "application/json",
      },
      body: "{}",
    });
    const context = { params: Promise.resolve({ id: SRC_A, runId: WS_A }) };
    const foreign = await getSyncRuns(new Request(`${runs}?workspace=${WS_B}`, { headers }), context);
    assert.equal(foreign.status, 403);
    assert.equal((await getSyncRun(new Request(runs), context)).status, 401);
    assert.equal((await cancelSyncRun(cancel("member", origin), context)).status, 403);
    assert.equal((await cancelSyncRun(cancel("owner", "https://example.com"), context)).status, 403);

    const invalidSync = { params: Promise.resolve({ id: ".." }) };
    const invalidRun = { params: Promise.resolve({ id: SRC_A, runId: "../other" }) };
    assert.equal((await getSyncRuns(new Request(runs, { headers }), invalidSync)).status, 400);
    assert.equal((await getSyncRun(new Request(runs, { headers }), invalidRun)).status, 400);
    assert.equal((await cancelSyncRun(cancel("owner", origin), invalidRun)).status, 400);
  });

  it("authenticates Studio BFF routes end-to-end against live Connections server via RS256 Console OIDC JWTs", async () => {
    const issuer = process.env["CONSOLE_OIDC_ISSUER"]!;
    const operatorJwt = signJwt({ iss: issuer, org_role: "owner", store_id: STORE_A });
    const viewerJwt = signJwt({ iss: issuer, org_role: "member", store_id: STORE_A });

    // 1. Live global catalog route (Studio BFF -> real Connections server OIDC auth -> 200)
    const catalogRes = await getCatalog(
      new Request("http://localhost:4450/api/studio/catalog", {
        headers: { Authorization: `Bearer ${operatorJwt}` },
      }),
    );
    assert.equal(catalogRes.status, 200);
    assert.equal(catalogRes.headers.get("cache-control"), "private, no-store");
    const catalogJson = (await catalogRes.json()) as { destinations?: unknown[] };
    assert.ok(Array.isArray(catalogJson.destinations));

    // 2. Live global connectors route
    const connectorsRes = await getConnectors(
      new Request("http://localhost:4450/api/studio/connectors", {
        headers: { Authorization: `Bearer ${operatorJwt}` },
      }),
    );
    assert.equal(connectorsRes.status, 200);
    const connectorsJson = (await connectorsRes.json()) as { connectors?: unknown[] };
    assert.ok(Array.isArray(connectorsJson.connectors) && connectorsJson.connectors.length > 0);

    // 3. Live workspace-scoped source metrics route
    const metricsRes = await getSourceMetrics(
      new Request(`http://localhost:4450/api/studio/sources/${SRC_A}/metrics?hours=24`, {
        headers: { Authorization: `Bearer ${operatorJwt}` },
      }),
      { params: Promise.resolve({ id: SRC_A }) },
    );
    assert.equal(metricsRes.status, 200);
    assert.equal(metricsRes.headers.get("cache-control"), "private, no-store");
    const metricsJson = (await metricsRes.json()) as {
      source_id: string;
      hourly_24h: unknown[];
    };
    assert.equal(metricsJson.source_id, SRC_A);
    assert.equal(metricsJson.hourly_24h.length, 24);

    // 4. Live workspace-scoped SSE route: rejects bad cursor (400) AND streams event: ready on happy path (200)
    const badStreamRes = await getEventsStream(
      new Request("http://localhost:4450/api/studio/events/stream?after=malformed", {
        headers: { Authorization: `Bearer ${operatorJwt}` },
      }),
    );
    assert.equal(badStreamRes.status, 400);

    const sseAc = new AbortController();
    const okStreamRes = await getEventsStream(
      new Request(
        `http://localhost:4450/api/studio/events/stream?after=${encodeURIComponent(
          "2026-12-24T22:00:00.000Z|00000000-0000-4000-8000-000000000000",
        )}&max_seconds=2&poll_ms=500`,
        {
          headers: { Authorization: `Bearer ${operatorJwt}` },
          signal: sseAc.signal,
        },
      ),
    );
    assert.equal(okStreamRes.status, 200);
    assert.match(okStreamRes.headers.get("content-type") ?? "", /text\/event-stream/);
    assert.equal(okStreamRes.headers.get("cache-control"), "private, no-store");
    assert.ok(okStreamRes.body);
    const reader = okStreamRes.body.getReader();
    const firstChunk = await reader.read();
    sseAc.abort();
    await reader.cancel().catch(() => {});
    const sseText = new TextDecoder().decode(firstChunk.value ?? new Uint8Array());
    assert.ok(sseText.includes("event: ready"), `Expected ready SSE frame, got: ${sseText}`);

    // 5. Forged-signature, expired, and wrong-issuer tokens are rejected with 401 at both hops
    const nowSec = Math.floor(Date.now() / 1000);
    const forgedJwt = `${operatorJwt.slice(0, -4)}AAAA`;
    const expiredJwt = signJwt({ iss: issuer, iat: nowSec - 600, exp: nowSec - 120 });
    const wrongIssuerJwt = signJwt({ iss: "https://rogue-issuer.example.com" });

    for (const badToken of [forgedJwt, expiredJwt, wrongIssuerJwt]) {
      const bffRes = await getCatalog(
        new Request("http://localhost:4450/api/studio/catalog", {
          headers: { Authorization: `Bearer ${badToken}` },
        }),
      );
      assert.equal(bffRes.status, 401);

      const directRes = await fetch(`${apiBaseUrl}/admin/v1/destinations/catalog`, {
        headers: { Authorization: `Bearer ${badToken}` },
      });
      assert.equal(directRes.status, 401);
    }

    // 6. Read-only viewer JWT is rejected with 403 at Studio BFF AND at live Connections server
    const bffViewerWrite = await postSource(
      new Request("http://localhost:4450/api/studio/sources", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${viewerJwt}`,
          Origin: "http://localhost:4450",
          "Sec-Fetch-Site": "same-origin",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ kind: "http", name: "Viewer Denied" }),
      }),
    );
    assert.equal(bffViewerWrite.status, 403);

    const directViewerWrite = await fetch(`${apiBaseUrl}/admin/v1/workspaces/${WS_A}/sources`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${viewerJwt}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ kind: "http", name: "Viewer Denied Direct" }),
    });
    assert.equal(directViewerWrite.status, 403);

    // 6. Cross-workspace access (WS_B with store-scoped WS_A JWT) rejected with 403 at both hops
    const bffCrossWs = await getSourceMetrics(
      new Request(
        `http://localhost:4450/api/studio/sources/${SRC_A}/metrics?workspace=${WS_B}`,
        { headers: { Authorization: `Bearer ${operatorJwt}` } },
      ),
      { params: Promise.resolve({ id: SRC_A }) },
    );
    assert.equal(bffCrossWs.status, 403);

    const directCrossWs = await fetch(
      `${apiBaseUrl}/admin/v1/workspaces/${WS_B}/sources/${SRC_A}/metrics`,
      { headers: { Authorization: `Bearer ${operatorJwt}` } },
    );
    assert.equal(directCrossWs.status, 403);
  });
});
