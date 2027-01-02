import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signCrypto } from "node:crypto";
import { describe, it } from "node:test";
import {
  createConsoleOidcVerifier,
  createStaticOrgScopeAuthorizer,
  validateConsoleOidcConfig,
} from "@archwayai/connections-server";
import { POST as postSyncCreate, GET as getSyncs } from "../src/app/api/studio/audience-syncs/route.ts";
import {
  DELETE as deleteSync,
  PATCH as patchSync,
} from "../src/app/api/studio/audience-syncs/[syncId]/route.ts";
import { GET as getKlaviyoMembership } from "../src/app/api/studio/audience-syncs/[syncId]/klaviyo-membership/route.ts";
import { POST as postSyncRunRemovals } from "../src/app/api/studio/audience-syncs/[syncId]/run-removals/route.ts";
import { POST as postSyncRun } from "../src/app/api/studio/audience-syncs/[syncId]/run/route.ts";
import { GET as getCsrf } from "../src/app/api/studio/csrf/route.ts";
import { GET as getMetrics } from "../src/app/api/studio/metrics/route.ts";
import { POST as postMetricSegment } from "../src/app/api/studio/metrics/segment/route.ts";
import { GET as getObjects, POST as postObjects } from "../src/app/api/studio/objects/route.ts";
import {
  GET as getObjectRecords,
  POST as postObjectRecords,
} from "../src/app/api/studio/objects/[slug]/records/route.ts";
import { POST as postImportCsv } from "../src/app/api/studio/profiles/import-csv/route.ts";
import { GET as getProfilesExport } from "../src/app/api/studio/profiles/export/route.ts";
import { POST as postMerge } from "../src/app/api/studio/profiles/merge/route.ts";
import { PATCH as patchAttributes } from "../src/app/api/studio/profiles/[profileId]/attributes/route.ts";
import {
  GET as getKlaviyoSubscriptions,
  POST as postKlaviyoSubscription,
} from "../src/app/api/studio/profiles/[profileId]/klaviyo-subscriptions/route.ts";
import { POST as postSplit } from "../src/app/api/studio/profiles/[profileId]/split/route.ts";
import {
  DELETE as deleteSuppressions,
  GET as getSuppressions,
  POST as postSuppressions,
} from "../src/app/api/studio/suppressions/route.ts";
import { GET as getSuppressionsExport } from "../src/app/api/studio/suppressions/export/route.ts";
import {
  CDP_WRITE_ROUTES,
  canWriteStudio,
  handleCdpCsvExport,
  handleCdpWrite,
  handleCsrfGet,
  handleMetricsGet,
  handleObjectRecordsGet,
  handleSuppressionsGet,
  handleSyncsGet,
  handleKlaviyoMembershipGet,
  resolveProfileExportTarget,
  studioCsrfToken,
  type CdpWriteAction,
  type StudioAuditRecord,
} from "../src/lib/cdp-write-backend.ts";
import { bodyRowIssues } from "../src/lib/cdp-types.ts";

const STORE_A = "11111111-1111-4111-8111-111111111111";
const WS_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WS_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const SYNC_ID = "33333333-3333-4333-8333-333333333333";
const PROFILE_ID = "44444444-4444-4444-8444-444444444444";
const ORIGIN = "https://studio.example.com";
const API = "https://api.example.com";
const ADMIN_KEY = "admin-key-dummy-value";

const ENV = {
  NODE_ENV: "test",
  APP_ORIGIN: ORIGIN,
  CONNECTIONS_API_URL: API,
  CONNECTIONS_ADMIN_KEY: ADMIN_KEY,
  STUDIO_CSRF_SECRET: "s".repeat(40),
};

function buildFixture() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pubJwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  const kid = "cdp-n2-test-key";
  const configRes = validateConsoleOidcConfig(
    {
      CONSOLE_OIDC_ISSUER: "https://console.example.com",
      CONSOLE_OIDC_AUDIENCE: ORIGIN,
      CONSOLE_OIDC_CLIENT_ID: "connections-studio",
      CONSOLE_STORE_BINDINGS_JSON: JSON.stringify([
        { orgId: "org_fieldwork", storeId: STORE_A, tenantId: WS_A },
      ]),
      CONSOLE_ORG_GRANTS_JSON: JSON.stringify({ org_fieldwork: [WS_A, WS_B] }),
    },
    { storeScope: "optional" },
  );
  assert.equal(configRes.ok, true);
  if (!configRes.ok) throw new Error("test OIDC config invalid");
  const verifier = createConsoleOidcVerifier(configRes.config, {
    jwks: { keys: [{ ...pubJwk, kid, use: "sig", alg: "RS256" }] },
    authorizeOrgScope: createStaticOrgScopeAuthorizer(configRes.config.orgGrants!),
  });
  let counter = 0;
  const signToken = (claims: Record<string, unknown> = {}) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const enc = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const header = enc({ alg: "RS256", typ: "at+jwt", kid });
    counter += 1;
    const payload = enc({
      iss: "https://console.example.com",
      aud: ORIGIN,
      sub: "usr_maya",
      client_id: "connections-studio",
      actor_kind: "person",
      org_id: "org_fieldwork",
      org_role: "owner",
      jti: `jti-${counter}`,
      iat: nowSec - 10,
      exp: nowSec + 300,
      ...claims,
    });
    const sig = signCrypto("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey).toString("base64url");
    return `${header}.${payload}.${sig}`;
  };
  return { verifier, signToken };
}

const { verifier, signToken } = buildFixture();

interface RecordedCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string | undefined;
}

function stubBackend(respond: (call: RecordedCall) => Response | Promise<Response> = () => jsonRes({ ok: true }, 200)) {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const call: RecordedCall = {
      url: String(input),
      method: init?.method ?? "GET",
      headers: { ...(init?.headers as Record<string, string> | undefined) },
      body: typeof init?.body === "string" ? init.body : undefined,
    };
    calls.push(call);
    return respond(call);
  }) as typeof fetch;
  return { calls, fetchImpl };
}

function jsonRes(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

function auditCollector() {
  const records: StudioAuditRecord[] = [];
  return { records, auditSink: (record: StudioAuditRecord) => void records.push(record) };
}

interface Sample {
  readonly params: Record<string, string>;
  readonly contentType?: string;
  readonly body?: string;
  readonly query?: string;
}

const SAMPLES: Record<CdpWriteAction, Sample> = {
  audienceUpdate: {
    params: { audienceId: SYNC_ID },
    contentType: "application/json",
    body: JSON.stringify({ action: "preview", expected_revision: "a".repeat(64), name: "Customers", ir: {} }),
  },
  syncCreate: { params: {}, contentType: "application/json", body: JSON.stringify({ name: "s", audience_id: SYNC_ID }) },
  syncUpdate: { params: { syncId: SYNC_ID }, contentType: "application/json", body: JSON.stringify({ enabled: false }) },
  syncDelete: { params: { syncId: SYNC_ID } },
  syncRun: { params: { syncId: SYNC_ID } },
  syncRunRemovals: { params: { syncId: SYNC_ID } },
  warehouseRun: { params: { syncId: SYNC_ID } },
  objectTypeUpsert: { params: {}, contentType: "application/json", body: JSON.stringify({ slug: "order", name: "Order", fields: {} }) },
  objectRecordsUpsert: { params: { slug: "order" }, contentType: "application/json", body: JSON.stringify({ record_id: "o1" }) },
  profilePatch: { params: { profileId: PROFILE_ID }, contentType: "application/json", body: JSON.stringify({ ops: [{ op: "clearAll" }] }) },
  profileMerge: { params: {}, contentType: "application/json", body: JSON.stringify({ from_profile_id: PROFILE_ID, to_profile_id: SYNC_ID, reason: "anon_to_known" }) },
  profileSplit: { params: { profileId: PROFILE_ID }, contentType: "application/json", body: JSON.stringify({ id_type: "customer_id", id_value_norm: "c1" }) },
  klaviyoSubscriptionTest: {
    params: { profileId: PROFILE_ID },
    contentType: "application/json",
    body: JSON.stringify({ channel: "sms", action: "unsubscribe", revision: "a".repeat(64), confirm: true }),
  },
  profileImport: { params: {}, contentType: "text/csv; charset=utf-8", body: "email\na@example.com\n", query: "source=csv&default_email_consent=subscribed&ignored=1" },
  suppressionsBulk: { params: {}, contentType: "application/json", body: JSON.stringify({ entries: [{ email: "a@example.com" }], channel: "email" }) },
  suppressionsRemove: { params: {}, contentType: "application/json", body: JSON.stringify({ channel: "email", email: "a@example.com" }) },
  metricSegment: { params: {}, contentType: "application/json", body: JSON.stringify({ name: "m", ir: {} }) },
};

const ACTIONS = Object.keys(CDP_WRITE_ROUTES) as CdpWriteAction[];

interface BuildOptions {
  readonly token?: string | null;
  readonly csrf?: string | null;
  readonly reason?: string | null;
  readonly origin?: string | null;
  readonly sample?: Sample;
  readonly contentType?: string | null;
  readonly body?: string;
  readonly headers?: Record<string, string>;
  readonly env?: Record<string, string | undefined>;
}

const REASON = "Customer asked for removal";

function buildWrite(action: CdpWriteAction, opts: BuildOptions = {}) {
  const route = CDP_WRITE_ROUTES[action];
  const sample = opts.sample ?? SAMPLES[action];
  const env = opts.env ?? ENV;
  const token = opts.token === undefined ? signToken() : opts.token;
  const headers: Record<string, string> = { "x-workspace-id": WS_A, ...opts.headers };
  const origin = opts.origin === undefined ? ORIGIN : opts.origin;
  if (origin) headers["origin"] = origin;
  if (token) headers["authorization"] = `Bearer ${token}`;
  const csrf = opts.csrf === undefined ? (token ? studioCsrfToken(token, env) : null) : opts.csrf;
  if (csrf) headers["x-studio-csrf"] = csrf;
  const reason = opts.reason === undefined ? REASON : opts.reason;
  if (reason !== null) headers["x-studio-audit-reason"] = encodeURIComponent(reason);
  const contentType = opts.contentType === undefined ? sample.contentType : opts.contentType;
  if (contentType) headers["content-type"] = contentType;
  const body = opts.body ?? sample.body;
  const url = `${ORIGIN}/api/studio/x${sample.query ? `?${sample.query}` : ""}`;
  const request = new Request(url, {
    method: route.method,
    headers,
    ...(body !== undefined ? { body } : {}),
  });
  return { request, context: { params: Promise.resolve(sample.params) }, token, route, sample };
}

async function run(action: CdpWriteAction, opts: BuildOptions = {}, handler: Parameters<typeof stubBackend>[0] = undefined) {
  const stub = stubBackend(handler);
  const audit = auditCollector();
  const env = opts.env ?? (action === "klaviyoSubscriptionTest" ? { ...ENV, CONNECTIONS_BACKEND_AUTH_MODE: "oidc" } : ENV);
  const built = buildWrite(action, { ...opts, env });
  const response = await handleCdpWrite(action, built.request, built.context, {
    env,
    verifier,
    fetchImpl: stub.fetchImpl,
    auditSink: audit.auditSink,
  });
  return { response, ...stub, audit: audit.records, built };
}

async function errorOf(response: Response): Promise<unknown> {
  return ((await response.json()) as { error?: unknown }).error;
}

async function withEnv(overrides: Record<string, string | undefined>, fn: () => Promise<void> | void) {
  const previous = new Map<string, string | undefined>();
  for (const [key, val] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  try {
    await fn();
  } finally {
    for (const [key, val] of previous) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

describe("removals-only sync route", () => {
  it("forwards a no-input POST to the dedicated backend path", async () => {
    const { response, calls } = await run("syncRunRemovals");
    assert.equal(response.status, 200);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]?.url, `${API}/admin/v1/workspaces/${WS_A}/cdp/audience-syncs/${SYNC_ID}/run-removals`);
    assert.equal(calls[0]?.method, "POST");
    assert.equal(calls[0]?.body, "{}");
  });
});

describe("canWriteStudio", () => {
  const base = { actorKind: "person", orgRole: "owner", localRole: "operator" } as const;
  it("allows only person owner/admin with the operator local role", () => {
    assert.equal(canWriteStudio(base), true);
    assert.equal(canWriteStudio({ ...base, orgRole: "admin" }), true);
    assert.equal(canWriteStudio({ ...base, orgRole: "member" }), false);
    assert.equal(canWriteStudio({ ...base, orgRole: "viewer" }), false);
    assert.equal(canWriteStudio({ ...base, actorKind: "agent" }), false);
    assert.equal(canWriteStudio({ ...base, localRole: "read_only" }), false);
    assert.equal(canWriteStudio({ ...base, orgRole: "superuser" as never }), false);
  });
});

describe("write guard: origin and authentication", () => {
  for (const action of ACTIONS) {
    it(`${action}: cross-origin Origin is rejected before auth`, async () => {
      const { response, calls } = await run(action, { origin: "https://evil.example.com", token: null });
      assert.equal(response.status, 403);
      assert.equal(await errorOf(response), "cross_origin_rejected");
      assert.equal(calls.length, 0);
    });

    it(`${action}: sec-fetch-site cross-site is rejected before auth`, async () => {
      const { response } = await run(action, { token: null, headers: { "sec-fetch-site": "cross-site" } });
      assert.equal(response.status, 403);
      assert.equal(await errorOf(response), "cross_origin_rejected");
    });

    it(`${action}: missing bearer is 401`, async () => {
      const { response, calls } = await run(action, { token: null });
      assert.equal(response.status, 401);
      assert.equal(calls.length, 0);
    });
  }
});

describe("write guard: role", () => {
  const denied: readonly (readonly [string, Record<string, unknown>])[] = [
    ["member", { org_role: "member" }],
    ["viewer", { org_role: "viewer" }],
    ["agent owner", { actor_kind: "agent", org_role: "owner" }],
  ];
  for (const [label, claims] of denied) {
    for (const action of ACTIONS) {
      it(`${action}: ${label} is refused and the backend is never called`, async () => {
        const { response, calls, audit } = await run(action, { token: signToken(claims) });
        assert.equal(response.status, 403);
        assert.equal(calls.length, 0);
        // The default OIDC verifier already refuses agent actors, so only person roles reach the audit sink.
        if (claims["actor_kind"] !== "agent") {
          assert.equal(audit.length, 1);
          assert.equal(audit[0]?.status, 403);
        }
      });
    }
  }

  it("reports insufficient_role for member and viewer", async () => {
    for (const org_role of ["member", "viewer"]) {
      const { response } = await run("syncRun", { token: signToken({ org_role }) });
      assert.equal(response.status, 403);
      assert.equal(await errorOf(response), "insufficient_role");
    }
  });
});

describe("write guard: CSRF", () => {
  for (const action of ACTIONS) {
    it(`${action}: missing and wrong CSRF are refused for owner and admin`, async () => {
      for (const org_role of ["owner", "admin"]) {
        const token = signToken({ org_role });
        for (const csrf of [null, "wrong-token"]) {
          const { response, calls } = await run(action, { token, csrf });
          assert.equal(response.status, 403);
          assert.equal(await errorOf(response), "csrf_invalid");
          assert.equal(calls.length, 0);
        }
      }
    });
  }

  it("rejects a CSRF token minted for a different bearer", async () => {
    const other = studioCsrfToken(signToken(), ENV);
    const { response, calls } = await run("syncRun", { csrf: other });
    assert.equal(response.status, 403);
    assert.equal(await errorOf(response), "csrf_invalid");
    assert.equal(calls.length, 0);
  });

  it("returns 503 csrf_unconfigured in production without a secret", async () => {
    const env = { ...ENV, NODE_ENV: "production", STUDIO_CSRF_SECRET: undefined };
    const { response, calls } = await run("syncRun", { env, csrf: "anything" });
    assert.equal(response.status, 503);
    assert.equal(await errorOf(response), "csrf_unconfigured");
    assert.equal(calls.length, 0);
  });

  it("returns 503 in production when the secret is shorter than 32 chars", async () => {
    const env = { ...ENV, NODE_ENV: "production", STUDIO_CSRF_SECRET: "short" };
    const { response } = await run("syncRun", { env, csrf: "anything" });
    assert.equal(response.status, 503);
  });

  it("falls back to a stable per-process secret outside production", () => {
    const env = { ...ENV, STUDIO_CSRF_SECRET: undefined };
    const first = studioCsrfToken("tok", env);
    assert.ok(first);
    assert.equal(studioCsrfToken("tok", env), first);
    assert.notEqual(studioCsrfToken("tok2", env), first);
  });
});

describe("write guard: audit reason", () => {
  for (const action of ACTIONS.filter((a) => CDP_WRITE_ROUTES[a].requireReason)) {
    it(`${action}: missing, blank, over-long or badly encoded reason is 400`, async () => {
      for (const reason of [null, "   ", "x".repeat(201)]) {
        const { response, calls } = await run(action, { reason });
        assert.equal(response.status, 400);
        assert.equal(await errorOf(response), "audit_reason_required");
        assert.equal(calls.length, 0);
      }
      const { response } = await run(action, { headers: { "x-studio-audit-reason": "%E0%A4%A" }, reason: null });
      assert.equal(response.status, 400);
    });
  }

  it("does not require a reason for routes that do not ask for one", async () => {
    const { response } = await run("syncRun", { reason: null });
    assert.equal(response.status, 200);
  });

  it("copies the reason into the JSON body when forwardReason is set", async () => {
    for (const action of ["profileSplit", "suppressionsRemove", "suppressionsBulk"] as const) {
      const { calls } = await run(action, { reason: "  Fix typo – customer request  " });
      const body = JSON.parse(calls[0]?.body ?? "{}") as Record<string, unknown>;
      assert.equal(body["reason"], "Fix typo – customer request");
    }
  });

  it("overwrites a client supplied reason", async () => {
    const sample = { ...SAMPLES.profileSplit, body: JSON.stringify({ id_type: "customer_id", id_value_norm: "c1", reason: "forged" }) };
    const { calls } = await run("profileSplit", { sample });
    assert.equal((JSON.parse(calls[0]?.body ?? "{}") as { reason: string }).reason, REASON);
  });

  it("copies the reason into the query for CSV bulk suppressions", async () => {
    const sample: Sample = { params: {}, contentType: "text/csv", body: "email,phone\na@example.com,\n", query: "channel=email&source=csv" };
    const { calls } = await run("suppressionsBulk", { sample });
    const url = new URL(calls[0]!.url);
    assert.equal(url.searchParams.get("reason"), REASON);
    assert.equal(url.searchParams.get("channel"), "email");
    assert.equal(calls[0]?.body, sample.body);
    assert.equal(calls[0]?.headers["Content-Type"], "text/csv; charset=utf-8");
  });

  it("does not forward the reason for profilePatch and profileMerge", async () => {
    for (const action of ["profilePatch", "profileMerge"] as const) {
      const { calls } = await run(action);
      assert.equal(calls[0]?.body, SAMPLES[action].body);
    }
  });
});

describe("write forwarding", () => {
  it("refuses to submit a test subscription with a static backend key", async () => {
    const { response, calls } = await run("klaviyoSubscriptionTest", { env: ENV });
    assert.equal(response.status, 403);
    assert.equal(await errorOf(response), "operator_token_required");
    assert.equal(calls.length, 0);
  });

  it("sends a confirmed test subscription to one profile without forwarding recipient overrides", async () => {
    const sample = { ...SAMPLES.klaviyoSubscriptionTest, query: "email=override&channel=email" };
    const { calls } = await run("klaviyoSubscriptionTest", { sample });
    assert.equal(calls.length, 1);
    const url = new URL(calls[0]!.url);
    assert.equal(url.pathname, `/admin/v1/workspaces/${WS_A}/cdp/profiles/${PROFILE_ID}/klaviyo-subscriptions`);
    assert.equal(url.search, "");
    assert.equal(calls[0]!.body, sample.body);
  });

  for (const action of ACTIONS) {
    it(`${action}: forwards method, workspace URL, authorization and body`, async () => {
      const { response, calls, built } = await run(action, {}, () => jsonRes({ id: "new" }, 201));
      assert.equal(response.status, 201);
      assert.deepEqual(await response.json(), { id: "new" });
      assert.equal(calls.length, 1);
      const call = calls[0]!;
      const url = new URL(call.url);
      assert.equal(url.origin, API);
      assert.equal(
        url.pathname,
        `/admin/v1/workspaces/${WS_A}${built.route.backendPath(built.sample.params)}`,
      );
      assert.equal(call.method, built.route.method);
      assert.equal(call.headers["Authorization"], `Bearer ${action === "klaviyoSubscriptionTest" ? built.token : ADMIN_KEY}`);
      assert.equal(call.headers["X-Workspace-Id"], WS_A);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      if (built.route.body === "none") {
        assert.equal(call.body, built.route.method === "DELETE" ? undefined : "{}");
      } else if (action === "audienceUpdate") {
        assert.deepEqual(JSON.parse(call.body!), { ...JSON.parse(built.sample.body!), editor: "single_rule" });
      } else if (!built.route.forwardReason) {
        assert.equal(call.body, built.sample.body);
      }
      for (const key of url.searchParams.keys()) {
        assert.ok(["reason", ...built.route.query].includes(key), `unexpected query key ${key}`);
      }
    });

    it(`${action}: passes a backend 409 error body through`, async () => {
      const payload = { error: "fields_incompatible", changes: [{ field: "a", kind: "type" }], errors: [{ row: 2, message: "bad" }] };
      const { response } = await run(action, {}, () => jsonRes(payload, 409));
      assert.equal(response.status, 409);
      assert.deepEqual(await response.json(), payload);
    });
  }

  it("sends reviewed group changes to the active workspace and relays stale reviews", async () => {
    const body = JSON.stringify({ action: "apply", preview_id: "b".repeat(64), expected_revision: "a".repeat(64), editor: "other" });
    const { calls, response } = await run("audienceUpdate", { body }, () => jsonRes({ error: "review_changed" }, 409));
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.method, "PATCH");
    assert.equal(calls[0]!.url, `${API}/admin/v1/workspaces/${WS_A}/cdp/audiences/${SYNC_ID}`);
    assert.equal(calls[0]!.body, JSON.stringify({ ...JSON.parse(body), editor: "single_rule" }));
    assert.equal(response.status, 409);
    assert.equal(await errorOf(response), "review_changed");
  });

  it("forwards only allow-listed query keys for CSV import", async () => {
    const { calls } = await run("profileImport");
    const url = new URL(calls[0]!.url);
    assert.equal(url.searchParams.get("source"), "csv");
    assert.equal(url.searchParams.get("default_email_consent"), "subscribed");
    assert.equal(url.searchParams.has("ignored"), false);
  });

  it("forwards the OIDC bearer when CONNECTIONS_BACKEND_AUTH_MODE=oidc", async () => {
    const token = signToken();
    const env = { ...ENV, CONNECTIONS_BACKEND_AUTH_MODE: "oidc", CONNECTIONS_ADMIN_KEY: undefined };
    const { calls } = await run("syncRun", { token, env });
    assert.equal(calls[0]?.headers["Authorization"], `Bearer ${token}`);
  });

  it("returns 503 when the backend is not configured", async () => {
    const env = { ...ENV, CONNECTIONS_API_URL: undefined };
    const { response } = await run("syncRun", { env });
    assert.equal(response.status, 503);
  });

  it("returns 502 when the backend is unreachable", async () => {
    const audit = auditCollector();
    const built = buildWrite("syncRun");
    const response = await handleCdpWrite("syncRun", built.request, built.context, {
      env: ENV,
      verifier,
      fetchImpl: (async () => {
        throw new Error("boom");
      }) as typeof fetch,
      auditSink: audit.auditSink,
    });
    assert.equal(response.status, 502);
    assert.equal(await errorOf(response), "connections_backend_unreachable");
  });

  it("returns 502 for a non-object backend success body", async () => {
    const { response } = await run("syncRun", {}, () => jsonRes([1, 2], 200));
    assert.equal(response.status, 502);
  });

  it("hides the body of backend 5xx responses", async () => {
    const { response } = await run("syncRun", {}, () => jsonRes({ error: "db_down", stack: "secret trace" }, 500));
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: "db_down" });
  });

  it("forwards a valid Idempotency-Key and drops an invalid one", async () => {
    const good = await run("syncCreate", { headers: { "idempotency-key": "create-sync-0001" } });
    assert.equal(good.calls[0]?.headers["Idempotency-Key"], "create-sync-0001");
    const bad = await run("syncCreate", { headers: { "idempotency-key": "short" } });
    assert.equal(bad.calls[0]?.headers["Idempotency-Key"], undefined);
  });
});

describe("write validation", () => {
  it("rejects invalid path params with 400 after auth", async () => {
    for (const [action, params] of [
      ["audienceUpdate", { audienceId: "not-a-uuid" }],
      ["syncUpdate", { syncId: "not-a-uuid" }],
      ["profileSplit", { profileId: "nope" }],
      ["klaviyoSubscriptionTest", { profileId: "../other" }],
      ["objectRecordsUpsert", { slug: "Bad-Slug" }],
    ] as const) {
      const { response, calls } = await run(action, { sample: { ...SAMPLES[action], params } });
      assert.equal(response.status, 400);
      assert.equal(await errorOf(response), "invalid_path");
      assert.equal(calls.length, 0);
    }
    const unauth = await run("syncUpdate", { token: null, sample: { ...SAMPLES.syncUpdate, params: { syncId: "nope" } } });
    assert.equal(unauth.response.status, 401);
  });

  it("rejects oversized bodies with 413", async () => {
    const big = JSON.stringify({ blob: "x".repeat(300 * 1024) });
    const { response, calls } = await run("syncCreate", { body: big });
    assert.equal(response.status, 413);
    assert.equal(await errorOf(response), "body_too_large");
    assert.equal(calls.length, 0);
    const records = await run("objectRecordsUpsert", { body: big });
    assert.equal(records.response.status, 200);
  });

  it("rejects an oversized CSV import with 413", async () => {
    const { response } = await run("profileImport", { body: "a".repeat(8 * 1024 * 1024 + 1) });
    assert.equal(response.status, 413);
  });

  it("enforces content types with 415", async () => {
    for (const [action, contentType] of [
      ["syncCreate", "text/plain"],
      ["syncCreate", null],
      ["profileImport", "application/json"],
      ["profileImport", "text/csv; charset=iso-8859-1"],
      ["suppressionsBulk", "text/html"],
    ] as const) {
      const { response, calls } = await run(action, { contentType });
      assert.equal(response.status, 415, `${action} ${String(contentType)}`);
      assert.equal(calls.length, 0);
    }
  });

  it("requires a JSON object body", async () => {
    for (const body of ["[]", "null", "42", "{not json", ""]) {
      const { response, calls } = await run("syncCreate", { body });
      assert.equal(response.status, 400, body);
      assert.equal(await errorOf(response), "invalid_body");
      assert.equal(calls.length, 0);
    }
  });
});

describe("audit sink", () => {
  it("records denied and allowed writes without secrets or bodies", async () => {
    const memberToken = signToken({ org_role: "member" });
    const denied = await run("profileSplit", { token: memberToken });
    const ownerToken = signToken();
    const csrf = studioCsrfToken(ownerToken, ENV)!;
    const allowed = await run("profileSplit", { token: ownerToken, csrf });

    assert.equal(denied.audit.length, 1);
    assert.equal(denied.audit[0]?.status, 403);
    assert.equal(allowed.audit.length, 1);
    const record = allowed.audit[0]!;
    assert.equal(record.status, 200);
    assert.equal(record.action, "profileSplit");
    assert.equal(record.method, "POST");
    assert.equal(record.workspace_id, WS_A);
    assert.equal(record.org_id, "org_fieldwork");
    assert.equal(record.actor, "console:usr_maya");
    assert.equal(record.backend_path, `/cdp/profiles/${PROFILE_ID}/split`);
    assert.equal(record.reason, REASON);
    assert.ok(Number.isFinite(Date.parse(record.at)));

    const serialized = JSON.stringify([...denied.audit, ...allowed.audit]);
    for (const secret of [memberToken, ownerToken, csrf, ADMIN_KEY, "c1", "customer_id"]) {
      assert.equal(serialized.includes(secret), false);
    }
  });

  it("does not audit requests that fail before auth", async () => {
    const { audit } = await run("syncRun", { token: null });
    assert.equal(audit.length, 0);
  });
});

describe("CSV export", () => {
  const csvBackend = () =>
    new Response("email\na@example.com\n", { status: 200, headers: { "content-type": "text/csv; charset=utf-8" } });

  async function exportAs(claims: Record<string, unknown>, filename: string, headers: Record<string, string> = {}) {
    const stub = stubBackend(csvBackend);
    const audit = auditCollector();
    const request = new Request(`${ORIGIN}/api/studio/suppressions/export`, {
      headers: { authorization: `Bearer ${signToken(claims)}`, "x-workspace-id": WS_A, ...headers },
    });
    const response = await handleCdpCsvExport(request, "/cdp/suppressions/export.csv", { channel: "email", reason: null, since: " " }, {
      env: ENV,
      verifier,
      fetchImpl: stub.fetchImpl,
      auditSink: audit.auditSink,
      filename,
    });
    return { response, ...stub, audit: audit.records };
  }

  it("refuses members without calling the backend", async () => {
    const { response, calls, audit } = await exportAs({ org_role: "member" }, "x.csv");
    assert.equal(response.status, 403);
    assert.equal(calls.length, 0);
    assert.equal(audit[0]?.status, 403);
  });

  it("streams CSV for an owner with a sanitized Content-Disposition", async () => {
    const { response, calls, audit } = await exportAs({}, '../we ird"na/me.csv');
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("content-type"), "text/csv; charset=utf-8");
    assert.equal(response.headers.get("content-disposition"), 'attachment; filename="_we_ird_na_me.csv"');
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(await response.text(), "email\na@example.com\n");
    const url = new URL(calls[0]!.url);
    assert.equal(url.pathname, `/admin/v1/workspaces/${WS_A}/cdp/suppressions/export.csv`);
    assert.equal(url.searchParams.get("channel"), "email");
    assert.equal(url.searchParams.has("reason"), false);
    assert.equal(url.searchParams.has("since"), false);
    assert.equal(calls[0]?.headers["Authorization"], `Bearer ${ADMIN_KEY}`);
    assert.equal(audit[0]?.status, 200);
  });

  it("rejects cross-site fetches and unauthenticated calls", async () => {
    const cross = await exportAs({}, "x.csv", { "sec-fetch-site": "cross-site" });
    assert.equal(cross.response.status, 403);
    assert.equal(cross.calls.length, 0);
    const unauth = await handleCdpCsvExport(new Request(`${ORIGIN}/x`), "/cdp/suppressions/export.csv", {}, { env: ENV, verifier });
    assert.equal(unauth.status, 401);
  });
});

describe("read handlers", () => {
  function getRequest(path: string, claims: Record<string, unknown> = {}) {
    return new Request(`${ORIGIN}${path}`, {
      headers: { authorization: `Bearer ${signToken(claims)}`, "x-workspace-id": WS_A },
    });
  }

  it("csrf: owner can write, member gets a token but canWrite false", async () => {
    const owner = await (await handleCsrfGet(getRequest("/api/studio/csrf"), { env: ENV, verifier })).json();
    assert.equal((owner as { canWrite: boolean }).canWrite, true);
    assert.equal(typeof (owner as { csrfToken: string }).csrfToken, "string");
    const member = (await (await handleCsrfGet(getRequest("/api/studio/csrf", { org_role: "member" }), { env: ENV, verifier })).json()) as {
      canWrite: boolean;
      role: { org_role: string; local_role: string; actor_kind: string };
    };
    assert.equal(member.canWrite, false);
    assert.deepEqual(member.role, { org_role: "member", local_role: "read_only", actor_kind: "person" });
  });

  it("csrf: 503 in production without a secret", async () => {
    const res = await handleCsrfGet(getRequest("/api/studio/csrf"), {
      env: { ...ENV, NODE_ENV: "production", STUDIO_CSRF_SECRET: undefined },
      verifier,
    });
    assert.equal(res.status, 503);
  });

  it("audience-syncs: composes the three backend calls", async () => {
    const stub = stubBackend((call) => {
      if (call.url.includes("/cdp/audience-syncs")) return jsonRes([{ sync_id: SYNC_ID }], 200);
      if (call.url.includes("/cdp/cohort-outbox")) return jsonRes({ counts: { pending: 1 }, rows: [] }, 200);
      return jsonRes({ audiences: [{ audience_id: "a1", name: "VIP", extra: true }] }, 200);
    });
    const res = await handleSyncsGet(getRequest("/api/studio/audience-syncs", { org_role: "viewer" }), {
      env: ENV,
      verifier,
      fetchImpl: stub.fetchImpl,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), {
      cdpDisabled: false,
      syncs: [{ sync_id: SYNC_ID }],
      outbox: { counts: { pending: 1 }, rows: [] },
      audiences: [{ audience_id: "a1", name: "VIP" }],
    });
  });

  it("loads syncs and their outbox without reading the first group page again", async () => {
    const stub = stubBackend(call => call.url.includes("/cdp/audience-syncs")
      ? jsonRes([{ sync_id: SYNC_ID }], 200)
      : call.url.includes("/cdp/cohort-outbox") ? jsonRes({ rows: [] }, 200) : jsonRes({}, 503));
    const res = await handleSyncsGet(getRequest("/api/studio/audience-syncs?view=syncs"), {
      env: ENV, verifier, fetchImpl: stub.fetchImpl,
    });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { cdpDisabled: false, syncs: [{ sync_id: SYNC_ID }], outbox: { rows: [] } });
    assert.equal(stub.calls.length, 2);
  });

  describe("Klaviyo membership", () => {
    const path = `/api/studio/audience-syncs/${SYNC_ID}/klaviyo-membership`;
    const context = { params: Promise.resolve({ syncId: SYNC_ID }) };
    const env = { ...ENV, CONNECTIONS_BACKEND_AUTH_MODE: "oidc" };
    const comparison = {
      sync_id: SYNC_ID, checked_at: "2026-12-27T09:00:00.000Z", pages: 2,
      expected: 102, observed: 103, matched: 101, missing: 1, other: 2, pending: 1, dead_letter: 2,
    };

    it("forwards the signed-in viewer and returns only this sync's counts without caching", async () => {
      const req = getRequest(path, { org_role: "viewer" });
      const stub = stubBackend(() => jsonRes(comparison, 200));
      const res = await handleKlaviyoMembershipGet(req, context, { env, verifier, fetchImpl: stub.fetchImpl });
      assert.equal(res.status, 200);
      assert.match(res.headers.get("cache-control") ?? "", /no-store/);
      assert.deepEqual(await res.json(), comparison);
      assert.equal(stub.calls.length, 1);
      const [call] = stub.calls;
      assert.ok(call);
      assert.equal(call.method, "GET");
      assert.equal(call.url, `${API}/admin/v1/workspaces/${WS_A}/cdp/audience-syncs/${SYNC_ID}/klaviyo-membership`);
      assert.equal(call.headers["Authorization"], req.headers.get("authorization"));
      assert.equal(call.body, undefined);
    });

    it("cancels the upstream list read when the comparison is dismissed", async () => {
      const dismiss = new AbortController();
      const request = new Request(getRequest(path), { signal: dismiss.signal });
      let cancelled = false;
      const fetchImpl: typeof fetch = async (_url, init) => {
        dismiss.abort();
        cancelled = init?.signal?.aborted === true;
        throw new Error("comparison cancelled");
      };
      await handleKlaviyoMembershipGet(request, context, { env, verifier, fetchImpl });
      assert.ok(cancelled);
    });

    it("rejects an invalid target, extra parameters, HEAD, conflicting scope or a shared key before dispatch", async () => {
      const stub = stubBackend();
      const options = { env, verifier, fetchImpl: stub.fetchImpl };
      const badId = { params: Promise.resolve({ syncId: "unknown" }) };
      const head = new Request(getRequest(path), { method: "HEAD" });
      assert.equal((await handleKlaviyoMembershipGet(getRequest(path), badId, options)).status, 400);
      assert.equal((await handleKlaviyoMembershipGet(getRequest(path + "?page=2"), context, options)).status, 400);
      assert.equal((await handleKlaviyoMembershipGet(head, context, options)).status, 400);
      assert.equal((await handleKlaviyoMembershipGet(getRequest(path + "?workspace=" + WS_B), context, options)).status, 403);
      assert.equal((await handleKlaviyoMembershipGet(getRequest(path), context, { ...options, env: ENV })).status, 403);
      assert.equal(stub.calls.length, 0);
    });

    it("returns no totals when a response contradicts itself, contains identifiers or belongs to another sync", async () => {
      for (const invalid of [
        { sync_id: PROFILE_ID }, { checked_at: "not a time" }, { expected: 0 }, { other: 3 },
        { pending: -1 }, { dead_letter: 1.5 }, { pages: 0 }, { profile_id: PROFILE_ID },
      ]) {
        const stub = stubBackend(() => jsonRes({ ...comparison, ...invalid }, 200));
        const res = await handleKlaviyoMembershipGet(getRequest(path), context, { env, verifier, fetchImpl: stub.fetchImpl });
        assert.equal(res.status, 502);
        assert.deepEqual(await res.json(), { error: "membership_read_failed" });
      }
    });

    it("keeps actionable error codes and drops provider details", async () => {
      for (const [status, error] of [
        [409, "membership_changed"], [409, "membership_unavailable"], [422, "membership_limit"],
        [502, "membership_read_failed"], [502, "unknown details"],
      ] as const) {
        const stub = stubBackend(() => jsonRes({ error, detail: PROFILE_ID }, status));
        const res = await handleKlaviyoMembershipGet(getRequest(path), context, { env, verifier, fetchImpl: stub.fetchImpl });
        assert.equal(res.status, status);
        assert.deepEqual(await res.json(), { error: status === 502 ? "membership_read_failed" : error });
      }
    });
  });

  it("audience-syncs: all 404 means cdpDisabled", async () => {
    const stub = stubBackend(() => jsonRes({ error: "not_found" }, 404));
    const res = await handleSyncsGet(getRequest("/api/studio/audience-syncs"), { env: ENV, verifier, fetchImpl: stub.fetchImpl });
    assert.deepEqual(await res.json(), { cdpDisabled: true, syncs: [], outbox: null, audiences: [] });
  });

  it("object records: validates the slug after auth and forwards allow-listed query", async () => {
    const bad = await handleObjectRecordsGet(getRequest("/x"), { params: Promise.resolve({ slug: "Bad" }) }, { env: ENV, verifier });
    assert.equal(bad.status, 400);
    const stub = stubBackend(() => jsonRes({ records: [], next_cursor: null }, 200));
    const res = await handleObjectRecordsGet(
      getRequest(`/x?limit=5&cursor=c&profile_id=${PROFILE_ID}&other=1`),
      { params: Promise.resolve({ slug: "order" }) },
      { env: ENV, verifier, fetchImpl: stub.fetchImpl },
    );
    assert.equal(res.status, 200);
    const url = new URL(stub.calls[0]!.url);
    assert.equal(url.pathname, `/admin/v1/workspaces/${WS_A}/cdp/objects/order/records`);
    assert.equal(url.searchParams.get("limit"), "5");
    assert.equal(url.searchParams.has("other"), false);
  });

  it("metrics: returns a catalog built from events", async () => {
    const stub = stubBackend((call) =>
      call.url.includes("/studio/overview")
        ? jsonRes({ top_event_names: [{ event_name: "order_placed", count: 3 }] }, 200)
        : jsonRes([{ event_name: "order_placed", received_at: new Date().toISOString(), payload: { total: 5 } }], 200),
    );
    const res = await handleMetricsGet(getRequest("/api/studio/metrics"), { env: ENV, verifier, fetchImpl: stub.fetchImpl });
    assert.equal(res.status, 200);
    assert.equal(typeof (await res.json()), "object");
    const eventsCall = stub.calls.find((c) => c.url.includes("/events"));
    assert.equal(new URL(eventsCall!.url).searchParams.get("limit"), "200");
  });

  it("metrics: surfaces an events failure", async () => {
    const stub = stubBackend((call) => (call.url.includes("/events") ? jsonRes({ error: "boom" }, 500) : jsonRes({}, 200)));
    const res = await handleMetricsGet(getRequest("/api/studio/metrics"), { env: ENV, verifier, fetchImpl: stub.fetchImpl });
    assert.equal(res.status, 500);
  });
});

describe("route files are wired to the guard", () => {
  type Ctx = { params: Promise<Record<string, string>> };
  const ctx: Ctx = { params: Promise.resolve({ syncId: SYNC_ID, profileId: PROFILE_ID, slug: "order" }) };
  type Handler = (request: Request, context: never) => Promise<Response>;

  const writeRoutes: readonly (readonly [string, string, Handler])[] = [
    ["POST audience-syncs", "POST", postSyncCreate],
    ["PATCH audience-syncs/[syncId]", "PATCH", patchSync],
    ["DELETE audience-syncs/[syncId]", "DELETE", deleteSync],
    ["POST audience-syncs/[syncId]/run", "POST", postSyncRun],
    ["POST audience-syncs/[syncId]/run-removals", "POST", postSyncRunRemovals],
    ["POST objects", "POST", postObjects],
    ["POST objects/[slug]/records", "POST", postObjectRecords],
    ["PATCH profiles/[profileId]/attributes", "PATCH", patchAttributes],
    ["POST profiles/merge", "POST", postMerge],
    ["POST profiles/[profileId]/split", "POST", postSplit],
    ["POST profiles/[profileId]/klaviyo-subscriptions", "POST", postKlaviyoSubscription],
    ["POST profiles/import-csv", "POST", postImportCsv],
    ["POST suppressions", "POST", postSuppressions],
    ["DELETE suppressions", "DELETE", deleteSuppressions],
    ["POST metrics/segment", "POST", postMetricSegment],
  ];
  const readRoutes: readonly (readonly [string, Handler])[] = [
    ["GET csrf", getCsrf],
    ["GET profiles/[profileId]/klaviyo-subscriptions", getKlaviyoSubscriptions],
    ["GET audience-syncs", getSyncs],
    ["GET audience-syncs/[syncId]/klaviyo-membership", getKlaviyoMembership],
    ["GET objects", getObjects],
    ["GET objects/[slug]/records", getObjectRecords],
    ["GET suppressions", getSuppressions],
    ["GET metrics", getMetrics],
  ];
  const exportRoutes: readonly (readonly [string, Handler])[] = [
    ["GET profiles/export", getProfilesExport],
    ["GET suppressions/export", getSuppressionsExport],
  ];

  for (const [label, method, handler] of writeRoutes) {
    it(`${label}: unauthenticated same-origin is 401, cross-origin is 403`, async () => {
      await withEnv({ APP_ORIGIN: ORIGIN, NODE_ENV: "test" }, async () => {
        const same = await handler(new Request(`${ORIGIN}/api/studio/x`, { method, headers: { origin: ORIGIN } }), ctx as never);
        assert.equal(same.status, 401);
        const cross = await handler(
          new Request(`${ORIGIN}/api/studio/x`, { method, headers: { origin: "https://evil.example.com" } }),
          ctx as never,
        );
        assert.equal(cross.status, 403);
      });
    });
  }

  for (const [label, handler] of readRoutes) {
    it(`${label}: unauthenticated is 401`, async () => {
      await withEnv({ APP_ORIGIN: ORIGIN, NODE_ENV: "test" }, async () => {
        const res = await handler(new Request(`${ORIGIN}/api/studio/x`), ctx as never);
        assert.equal(res.status, 401);
      });
    });
  }

  for (const [label, handler] of exportRoutes) {
    it(`${label}: unauthenticated is 401, cross-site is 403`, async () => {
      await withEnv({ APP_ORIGIN: ORIGIN, NODE_ENV: "test" }, async () => {
        const res = await handler(new Request(`${ORIGIN}/api/studio/x?audience_id=${SYNC_ID}`), ctx as never);
        assert.equal(res.status, 401);
        const cross = await handler(
          new Request(`${ORIGIN}/api/studio/x?audience_id=${SYNC_ID}`, { headers: { "sec-fetch-site": "cross-site" } }),
          ctx as never,
        );
        assert.equal(cross.status, 403);
      });
    });
  }

  it("profiles/export resolves exactly one valid audience_id or list_id", () => {
    const target = (query: string) => resolveProfileExportTarget(new Request(`${ORIGIN}/x${query}`));
    assert.deepEqual(target(`?audience_id=${SYNC_ID}`), {
      path: `/cdp/audiences/${SYNC_ID}/export.csv`,
      filename: `audience-${SYNC_ID}.csv`,
    });
    assert.deepEqual(target(`?list_id=${SYNC_ID.toUpperCase()}`), {
      path: `/cdp/lists/${SYNC_ID}/export.csv`,
      filename: `list-${SYNC_ID}.csv`,
    });
    assert.equal(target(""), null);
    assert.equal(target(`?audience_id=${SYNC_ID}&list_id=${SYNC_ID}`), null);
    assert.equal(target("?audience_id=nope"), null);
    assert.equal(target("?audience_id=../../x"), null);
  });

  it("masks suppression contact PII for viewer/member reads and preserves unmasked PII for operator reads", async () => {
    const raw = {
      suppressions: [
        { profile_id: PROFILE_ID, channel: "email", reason: "opt_out", source: "api", since: "2026-12-25T00:00:00Z", email: "alice@example.com", phone: "+12125550199" },
      ],
      next_cursor: null,
    };
    const stubFetch: typeof fetch = async () =>
      new Response(JSON.stringify(raw), { status: 200, headers: { "content-type": "application/json" } });

    const viewerToken = signToken({ org_role: "viewer" });
    const viewerRes = await handleSuppressionsGet(
      new Request(`${ORIGIN}/api/studio/suppressions`, { headers: { authorization: `Bearer ${viewerToken}`, "x-studio-workspace-id": WS_A } }),
      { env: ENV, verifier, fetchImpl: stubFetch },
    );
    assert.equal(viewerRes.status, 200);
    const viewerBody = (await viewerRes.json()) as { suppressions: Array<{ email: string; phone: string }> };
    assert.equal(viewerBody.suppressions[0]?.email, "a***@example.com");
    assert.equal(viewerBody.suppressions[0]?.phone, "***0199");

    const opToken = signToken({ org_role: "owner" });
    const opRes = await handleSuppressionsGet(
      new Request(`${ORIGIN}/api/studio/suppressions`, { headers: { authorization: `Bearer ${opToken}`, "x-studio-workspace-id": WS_A } }),
      { env: ENV, verifier, fetchImpl: stubFetch },
    );
    assert.equal(opRes.status, 200);
    const opBody = (await opRes.json()) as { suppressions: Array<{ email: string; phone: string }> };
    assert.equal(opBody.suppressions[0]?.email, "alice@example.com");
    assert.equal(opBody.suppressions[0]?.phone, "+12125550199");
  });

  it("forwards TCPA proof query params on CSV import and x-archway-warrant header on governed writes", async () => {
    const seen: { url: string; warrant: string | null }[] = [];
    const stubFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      seen.push({ url: String(input), warrant: headers.get("x-archway-warrant") });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    };
    const token = signToken({ org_role: "owner" });
    const csrf = studioCsrfToken(token, ENV)!;
    const hash = "a".repeat(64);
    const importRes = await handleCdpWrite(
      "profileImport",
      new Request(
        `${ORIGIN}/api/studio/profiles/import-csv?default_sms_consent=subscribed&tcpa_sender_id=%2B18005550100&tcpa_disclosure_hash=${hash}`,
        {
          method: "POST",
          headers: {
            origin: ORIGIN,
            authorization: `Bearer ${token}`,
            "x-studio-workspace-id": WS_A,
            "x-studio-csrf": csrf,
            "content-type": "text/csv",
            "x-archway-warrant": "warrant-token-123",
          },
          body: "phone,sms_consent\n+12125550100,subscribed\n",
        },
      ),
      undefined,
      { env: ENV, verifier, fetchImpl: stubFetch, auditSink: () => {} },
    );
    assert.equal(importRes.status, 200);
    assert.equal(seen.length, 1);
    const forwardedUrl = new URL(seen[0]!.url);
    assert.equal(forwardedUrl.searchParams.get("tcpa_sender_id"), "+18005550100");
    assert.equal(forwardedUrl.searchParams.get("tcpa_disclosure_hash"), hash);
    assert.equal(seen[0]!.warrant, "warrant-token-123");
  });

  it("rejects Sec-Fetch-Site: same-site on CSV exports and parses invalid_records issues", async () => {
    const res = await handleCdpCsvExport(
      new Request(`${ORIGIN}/api/studio/suppressions/export`, { headers: { "sec-fetch-site": "same-site" } }),
      "/cdp/suppressions/export.csv",
      {},
      { env: ENV, verifier, auditSink: () => {} },
    );
    assert.equal(res.status, 403);
    assert.equal(CDP_WRITE_ROUTES.objectRecordsUpsert.maxBodyBytes, 1024 * 1024);
    assert.deepEqual(
      bodyRowIssues({ error: "invalid_records", records: [{ index: 0, record_id: "ord_1", issues: ["missing total", "bad date"] }] }),
      [{ row: 1, message: "ord_1: missing total; bad date" }],
    );
  });
});
