// Loopback-only dependencies for the real Studio, collector, queue and delivery workers.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { once } from "node:events";
import { delimiter, dirname } from "node:path";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { klaviyoAdapter, segmentAdapter } from "@archwayai/connections-destinations";
import {
  createConsoleOidcVerifier, createStaticOrgScopeAuthorizer, startConnectionsServer, validateConsoleOidcConfig,
} from "@archwayai/connections-server";
import { runWorkerOnce } from "../packages/server/src/worker.ts";
import { sealWarehouseConnection } from "../packages/server/src/warehouses/connections.ts";
import { createTestApp, createTestDb } from "../packages/server/test/helpers.ts";
import { startReceiver } from "./stage1-receiver.mjs";
import { verifyReadback } from "./stage1-readback.mjs";

const host = "127.0.0.1";
const studioDir = new URL("../apps/studio/", import.meta.url);
const studioRequire = createRequire(new URL("package.json", studioDir));
const nonce = () => randomBytes(32).toString("base64url");
const rsa = () => generateKeyPairSync("rsa", { modulusLength: 2048 });

async function listen(cleanup, handler) {
  const server = createServer(handler).listen(0, host);
  await once(server, "listening");
  cleanup.defer(() => {
    server.closeAllConnections();
    server.close();
  });
  return "http://" + host + ":" + server.address().port;
}

// A one-use authorization code. Studio must perform its own PKCE exchange and both
// the Studio proxy and the API independently verify the resulting signed token.
async function consoleFixture(cleanup, appOrigin, { workspaceId, otherWorkspaceId, siblingId, directory }) {
  const { privateKey, publicKey } = rsa();
  const kid = "studio-fixture";
  const jwks = { keys: [{ ...publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" }] };
  const storeId = "11111111-1111-4111-8111-111111111111";
  const clientId = "connections-studio";
  const orgId = "org_stage1";
  const otherStoreId = "22222222-2222-4222-8222-222222222222";
  const otherOrgId = "org_unrelated";
  const pending = new Map();
  let nextSubject = "usr_stage1";
  const redirect = appOrigin + "/auth/callback";
  const lifetime = 45 * 60;
  function tokenFor(subject, role = "owner", org = orgId, store = storeId) {
    const now = Math.floor(Date.now() / 1000);
    const encode = obj => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const payload = encode({ alg: "RS256", typ: "at+jwt", kid }) + "." + encode({
      iss: issuer, aud: appOrigin, sub: subject, client_id: clientId, actor_kind: "person",
      org_id: org, org_role: role, store_id: store ?? undefined, iat: now - 5, exp: now + lifetime, name: "Studio operator",
    });
    return payload + "." + sign("RSA-SHA256", Buffer.from(payload), privateKey).toString("base64url");
  }
  const issuer = await listen(cleanup, async (req, res) => {
    const { pathname, searchParams } = new URL(req.url, issuer);
    const send = body => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
    if (pathname.startsWith("/.well-known/")) return send({
      issuer, jwks_uri: issuer + "/jwks", authorization_endpoint: issuer + "/authorize", token_endpoint: issuer + "/token",
    });
    if (pathname === "/api/apps/v1/frame") return send({
      schema: "archway.console-frame.v1", org: { id: orgId, name: "Archway test lab", role: "owner" },
      otherOrgs: [], apps: [], stores: [{ id: storeId, name: "Studio test shop", host: "shopify" }],
      attention: { total: 0, byApp: {}, incomplete: [] },
      links: { home: "/", stores: "/stores", people: "/people", attention: "/attention", orgSettings: "/settings", mySettings: "/me" },
    });
    if (pathname === "/jwks") return send(jwks);
    if (pathname === "/authorize" && searchParams.get("redirect_uri") === redirect &&
        searchParams.get("client_id") === clientId && searchParams.get("code_challenge_method") === "S256") {
      const code = nonce();
      pending.set(code, { challenge: searchParams.get("code_challenge"), subject: nextSubject });
      nextSubject = "usr_stage1";
      const callback = new URL(redirect);
      callback.searchParams.set("state", searchParams.get("state"));
      callback.searchParams.set("code", code);
      return res.writeHead(302, { location: callback.href }).end();
    }
    if (pathname === "/token" && req.method === "POST") {
      let body = "";
      for await (const part of req) body += part;
      const form = new URLSearchParams(body);
      const login = pending.get(form.get("code"));
      pending.delete(form.get("code"));
      if (!login || form.get("redirect_uri") !== redirect || form.get("client_id") !== clientId ||
          createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== login.challenge) {
        return res.writeHead(400).end();
      }
      const roles = { usr_stage1_viewer: "viewer", usr_stage1_admin: "admin" };
      const store = siblingId && login.subject === "usr_stage1" ? null : storeId;
      return send({ access_token: tokenFor(login.subject, roles[login.subject] ?? "owner", orgId, store), expires_in: lifetime, token_type: "Bearer" });
    }
    res.writeHead(404).end();
  });
  const env = {
    CONSOLE_OIDC_ISSUER: issuer, CONSOLE_OIDC_CLIENT_ID: clientId, CONSOLE_OIDC_AUDIENCE: appOrigin,
    CONSOLE_OIDC_JWKS_URL: issuer + "/jwks", CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP: "true",
    CONSOLE_STORE_BINDINGS_JSON: JSON.stringify([
      { storeId, orgId, tenantId: workspaceId },
      ...(otherWorkspaceId ? [{ storeId: otherStoreId, orgId: otherOrgId, tenantId: otherWorkspaceId }] : []),
    ]),
    CONSOLE_ORG_GRANTS_JSON: JSON.stringify({
      [orgId]: siblingId ? [workspaceId, siblingId] : [workspaceId],
      ...(otherWorkspaceId ? { [otherOrgId]: [otherWorkspaceId] } : {}),
    }),
  };
  const parsed = validateConsoleOidcConfig(env, { allowLoopbackHttp: true, storeScope: "optional" });
  assert.ok(parsed.ok);
  const access = directory
    ? await directory({ orgId, storeId, workspaceId, siblingId, otherOrgId, otherStoreId, otherWorkspaceId })
    : { authorizeOrgScope: createStaticOrgScopeAuthorizer(parsed.config.orgGrants) };
  const verifier = createConsoleOidcVerifier(parsed.config, { jwks, ...access });
  const otherKey = otherWorkspaceId ? tokenFor("usr_unrelated", "owner", otherOrgId, otherStoreId) : undefined;
  return {
    verifier, env, otherKey,
    // Bind the next test login to a second person at code issuance, before token exchange.
    nextReviewerLogin() { nextSubject = "usr_stage1_readback"; },
    nextAdminLogin() { nextSubject = "usr_stage1_admin"; },
    draftAdminKey: tokenFor("usr_stage1_admin", "admin"),
    nextViewerLogin() { nextSubject = "usr_stage1_viewer"; },
    operatorKey: tokenFor("usr_stage1"),
    orgKey: directory && tokenFor("usr_stage1", "owner", orgId, null),
    readbackKey: tokenFor("usr_stage1_readback"),
    viewerKey: tokenFor("usr_stage1_viewer", "viewer"),
  };
}

async function startStudio(cleanup, env, port) {
  const child = spawn(process.execPath, [
    studioRequire.resolve("next/dist/bin/next"), "dev", "--hostname", host, "--port", String(port),
  ], {
    cwd: fileURLToPath(studioDir), stdio: ["ignore", "pipe", "pipe"],
    // Keep CSS workers on the selected Node runtime in this allowlisted environment.
    env: {
      ...env, PATH: [dirname(process.execPath), process.env.PATH].filter(Boolean).join(delimiter),
      HOME: process.env.HOME, NEXT_TELEMETRY_DISABLED: "1",
    },
  });
  // Never forward Next request logs. The callback URL carries an ephemeral code.
  child.stdout.resume();
  child.stderr.resume();
  const closed = once(child, "close");
  cleanup.defer(async () => {
    if (child.exitCode === null) child.kill("SIGTERM");
    await closed;
  });
  for (let i = 0; i < 100; i++) {
    assert.equal(child.exitCode, null, "Studio failed to start");
    const response = await fetch(env.APP_ORIGIN + "/healthz", { redirect: "error" }).catch(() => null);
    if (response?.ok) return;
    await delay(100);
  }
  assert.fail("Studio health check timed out");
}

async function warehouseFixture(cleanup) {
  const db = await createTestDb();
  cleanup.defer(() => db.drop());
  await db.runtimePool.query(`create table warehouse_profiles (
    user_id text unique, email text, first_name text, consent_scope text, row_id int generated always as identity primary key,
    surname text, town text, state_code text, postcode text, nation text,
    tier text, is_vip boolean default false, balance int default 0
  )`);
  await db.runtimePool.query(
    "insert into warehouse_profiles select 'wh-'||i, 'profile'||i||'@example.test', 'Initial', 'marketing' from generate_series(1,100) i",
  );
  let pendingRead;
  let runningJob;
  const project = "/bigquery/v2/projects/example-project";
  const jobReference = { projectId: "example-project", jobId: "active-job", location: "US" };
  const bigqueryRows = [["bq-1", "bq1@example.test", "Initial", "marketing", "false", "0"]];
  const origin = await listen(cleanup, async (req, res) => {
    const url = new URL(req.url, origin);
    if (url.pathname === "/token") return res.end(JSON.stringify({ access_token: "fixture" }));
    if (runningJob && url.pathname !== project + "/queries") {
      const { started, release, steps } = runningJob;
      const job = project + "/jobs/" + jobReference.jobId;
      if (req.headers.authorization !== "Bearer fixture" || url.searchParams.get("location") !== jobReference.location) {
        return res.writeHead(400).end();
      }
      if (url.pathname === project + "/queries/" + jobReference.jobId && req.method === "GET") {
        steps.push("reading");
        started.resolve();
        await release.promise;
        if (!res.destroyed) res.writeHead(409).end();
        return;
      }
      if (url.pathname === job + "/cancel" && req.method === "POST") {
        for await (const chunk of req) if (chunk.length) return res.writeHead(400).end();
        steps.push("requested");
        return res.end(JSON.stringify({ job: { jobReference, status: { state: "RUNNING" } } }));
      }
      if (url.pathname === job && req.method === "GET") {
        if (steps.at(-1) === "requested") {
          steps.push("running");
          return res.end(JSON.stringify({ jobReference, status: { state: "RUNNING" } }));
        }
        runningJob.verifying.resolve();
        await runningJob.finish.promise;
        steps.push("stopped");
        release.resolve();
        return res.end(JSON.stringify({ jobReference, status: { state: "DONE", errorResult: { reason: "stopped" } } }));
      }
      return res.writeHead(404).end();
    }
    if (url.pathname !== project + "/queries" || req.method !== "POST") {
      return res.writeHead(404).end();
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    if (!JSON.parse(body).query.includes("warehouse_profiles")) return res.writeHead(400).end();
    if (pendingRead) {
      const { started, release, steps } = pendingRead;
      if (steps) {
        runningJob = pendingRead;
        pendingRead = undefined;
        return res.end(JSON.stringify({ jobComplete: false, jobReference }));
      }
      pendingRead = undefined;
      started.resolve();
      await release.promise;
    }
    res.setHeader("content-type", "application/json");
    res.end(JSON.stringify({
      jobComplete: true, totalRows: String(bigqueryRows.length),
      jobReference: { projectId: "example-project", jobId: "fixture-job", location: "US" },
      schema: { fields: [
        ...["user_id", "email", "first_name", "consent_scope"].map(name => ({ name, type: "STRING" })),
        { name: "is_vip", type: "BOOLEAN" }, { name: "balance", type: "INTEGER" },
      ] },
      rows: bigqueryRows.map(row => ({ f: row.map(v => ({ v })) })),
    }));
  });
  const config = {
    projectId: "example-project", dataset: "customer_views", location: "US",
    clientEmail: "reader@example-project.iam.gserviceaccount.com",
    privateKey: rsa().privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
    privateKeyId: "fixture", maximumBytesBilled: 2048, timeoutMs: 7000,
  };
  function holdNextRead({ job = false } = {}) {
    assert.equal(pendingRead, undefined);
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const steps = job ? [] : undefined;
    const finish = Promise.withResolvers();
    const verifying = Promise.withResolvers();
    pendingRead = { started, release, steps, finish, verifying };
    return {
      started: started.promise, steps, verifying: verifying.promise, finishJob: finish.resolve,
      release() { finish.resolve(); release.resolve(); },
    };
  }
  return { db, config, origin, bigqueryRows, holdNextRead };
}

// Segment stays in memory. Every Klaviyo request goes to the same ephemeral
// HTTP receiver, including GETs made independently of the delivery worker.
async function vendorFixture(cleanup) {
  const receiver = await startReceiver(cleanup);
  const requests = [];
  const checkpoints = [];
  const errors = [];
  const loopback = (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://a.klaviyo.com");
    assert.ok(url.pathname.startsWith("/api/"));
    return fetch(receiver.origin + url.pathname + url.search, { ...init, redirect: "error" });
  };
  const capture = async (url, init) => {
    const path = new Map([
      ["https://api.segment.io/v1/batch", "segment"],
      ["https://a.klaviyo.com/api/profile-import", "profile"],
      ["https://a.klaviyo.com/api/events", "event"],
    ]).get(String(url));
    if (!path || init.method !== "POST") {
      errors.push("unexpected adapter request");
      throw new Error("Unexpected adapter request");
    }
    const headers = new Headers(init.headers);
    const response = path === "segment" ? Response.json({}) : await loopback(url, init);
    const body = JSON.parse(init.body);
    requests.push({ path, status: response.status, body, revision: headers.get("revision"), contentType: headers.get("content-type") });
    return response;
  };
  const record = adapter => ({
    ...adapter,
    send(items, context) {
      if (context.testMode !== true) {
        errors.push("live delivery attempted");
        throw new Error("Expected a test route");
      }
      const credentials = adapter.type === "segment" ? { write_key: "fixture-only" } : { private_api_key: "fixture-only" };
      return adapter.send(items, { ...context, credentials, testMode: false, fetch: capture });
    },
  });
  return {
    requests, errors, checkpoints, failOnce: receiver.failOnce,
    async check(step, profiles, absent) {
      const counts = await verifyReadback({
        accountId: "Fixture1", apiKey: "fixture-only", profiles, absent, fetch: loopback,
      });
      checkpoints.push({ step, ...counts, confirmedAbsent: absent.length });
    },
    adapters: { klaviyo: record(klaviyoAdapter), segment: record(segmentAdapter) },
  };
}

export async function startFixture(cleanup, { cdpEnabled = false, secondWorkspace = false, siblingWorkspace = false, directory, subscriptionOrigin, cohortOrigin, retlDraftReviewers } = {}) {
  const admin = URL.parse(process.env.TEST_DATABASE_ADMIN_URL);
  assert.ok(admin?.hostname === host && !admin.search && admin.pathname === "/postgres",
    "Set TEST_DATABASE_ADMIN_URL to a disposable PostgreSQL cluster at 127.0.0.1");
  assert.equal(process.env.TEST_DB_PREFIX, undefined);
  const warehouse = await warehouseFixture(cleanup);
  const vendor = await vendorFixture(cleanup);
  let offset = 0;
  const db = await createTestApp({
    cdpEnabled,
    adapters: vendor.adapters, now: () => new Date(Date.now() + offset),
    logSkippedDeliveries: true,
    credentials: {
      async get({ workspaceId, type, ref }) {
        if (type === "retl_postgres" && ref === "test_warehouse") return { url: warehouse.db.runtimeUrl };
        if (type === "retl_bigquery" && ref === "test_warehouse") return { sealed_credentials: sealWarehouseConnection({
          workspaceId, kind: "bigquery", ref, config: warehouse.config,
        }, db.deps.secretKey) };
        vendor.errors.push("unexpected provider credential lookup");
        throw new Error("Unrecognized test credential binding");
      },
    },
    async fetch(input, init) {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.origin !== warehouse.origin) {
        vendor.errors.push("unexpected outbound request");
        throw new Error("Only local warehouse HTTP is allowed");
      }
      return fetch(input, { ...init, redirect: "error" });
    },
  });
  cleanup.defer(() => db.drop());
  const ws = await db.call("POST", "/admin/v1/workspaces", {
    admin: true, body: { slug: "studio", name: "Studio test shop", shop_domain: "studio.example.test" },
  });
  assert.equal(ws.status, 201);
  const reserve = createServer().listen(0, host);
  await once(reserve, "listening");
  const port = reserve.address().port;
  const appOrigin = "http://" + host + ":" + port;
  const other = secondWorkspace ? await db.call("POST", "/admin/v1/workspaces", {
    admin: true, body: { slug: "unrelated", name: "Second shop", shop_domain: "unrelated.example.test" },
  }) : null;
  if (other) assert.equal(other.status, 201);
  const sibling = siblingWorkspace ? await db.call("POST", "/admin/v1/workspaces", {
    admin: true, body: { slug: "sibling", name: "Partner shop", shop_domain: "partner.example.test" },
  }) : null;
  if (sibling) assert.equal(sibling.status, 201);
  const oidc = await consoleFixture(cleanup, appOrigin, {
    workspaceId: ws.json.id, otherWorkspaceId: other?.json.id, siblingId: sibling?.json.id,
    directory: directory && (ids => directory(db.pool, ids)),
  });
  if (cohortOrigin !== undefined) {
    assert.match(cohortOrigin, /^http:\/\/127\.0\.0\.1:\d+$/);
    db.deps.cohortLoopbackOrigin = cohortOrigin;
  }
  const { adminKey: _adminKey, ...common } = db.deps;
  const deps = {
    ...common,
    consoleOidcVerifier: oidc.verifier,
    warehouseLoopbackOrigin: warehouse.origin,
    workspaceMcpEnabled: Boolean(process.env.ARCHWAY_CONNECT_MODULES),
  };
  if (subscriptionOrigin) {
    assert.match(subscriptionOrigin, /^http:\/\/127\.0\.0\.1:\d+$/);
    deps.klaviyoSubscriptionTest = { workspaceId: ws.json.id, origin: subscriptionOrigin };
  }
  const env = retlDraftReviewers === undefined ? {} : { CONNECTIONS_RETL_DRAFT_REVIEWERS: retlDraftReviewers };
  const server = await startConnectionsServer({ host, port: 0, deps, env });
  cleanup.defer(() => server.close());
  const apiBaseUrl = "http://" + host + ":" + server.port;
  await new Promise(resolve => reserve.close(resolve));
  await startStudio(cleanup, {
    ...oidc.env, APP_ORIGIN: appOrigin, CONNECTIONS_API_URL: apiBaseUrl, CONNECTIONS_BACKEND_AUTH_MODE: "oidc",
  }, port);
  return {
    appOrigin, apiBaseUrl, db, vendor, warehouse, deps, cleanup, workspaceId: ws.json.id,
    siblingId: sibling?.json.id,
    nextReviewerLogin: oidc.nextReviewerLogin,
    nextAdminLogin: oidc.nextAdminLogin,
    draftAdminKey: oidc.draftAdminKey,
    nextViewerLogin: oidc.nextViewerLogin,
    operatorKey: oidc.operatorKey,
    orgKey: oidc.orgKey,
    readbackKey: oidc.readbackKey,
    viewerKey: oidc.viewerKey,
    otherKey: oidc.otherKey,
    async drain() {
      for (let i = 0; i < 10; i++) {
        const result = await runWorkerOnce(deps);
        if (!result.claimed) break;
      }
      assert.deepEqual(vendor.errors, []);
    },
    advance(minutes = 1) { offset += minutes * 60_000; },
  };
}
