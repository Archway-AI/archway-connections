import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signCrypto } from "node:crypto";
import { EventEmitter } from "node:events";
import type { ClientRequest, IncomingMessage } from "node:http";
import { PassThrough } from "node:stream";
import { describe, it } from "node:test";
import {
  createConsoleOidcVerifier,
  createStaticOrgScopeAuthorizer,
  validateConsoleOidcConfig,
} from "@archwayai/connections-server";
import nextConfig from "../next.config.ts";
import { POST as postOidcToken } from "../src/app/api/auth/oidc-token/route.ts";
import { GET as getDestinationHealth } from "../src/app/api/studio/destinations/[id]/health/route.ts";
import { GET as getOrderTrace } from "../src/app/api/studio/orders/[orderId]/trace/route.ts";
import { GET as getProfileById } from "../src/app/api/studio/profiles/[profileId]/route.ts";
import { handleConsoleFrameGet } from "../src/lib/console-frame-server.ts";
import {
  BodyTooLargeError,
  clearServerOidcDiscoveryCache,
  createPinnedOidcFetch,
  discoverServerOidcEndpoints,
  exchangeOidcCodeServerSide,
  MAX_TOKEN_REQUEST_BYTES,
  readBoundedText,
  resolveExternalRequestOrigin,
  validateSameOriginEndpoint,
  validateSameOriginPostRequest,
  validateTokenExchangeInput,
} from "../src/lib/oidc-server.ts";
import { validHttpUrl } from "../src/lib/oidc-session.ts";
import {
  authorizeStudioRequest,
  clearCachedStudioVerifier,
  fetchConnectionsBackendJson,
  type AuthorizedStudioContext,
} from "../src/lib/studio-backend.ts";

const STORE_A = "11111111-1111-4111-8111-111111111111";
const STORE_B = "22222222-2222-4222-8222-222222222222";
const WS_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WS_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function buildTestOidcFixture() {
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const pubJwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  const kid = "studio-sec-test-key";

  const configRes = validateConsoleOidcConfig(
    {
      CONSOLE_OIDC_ISSUER: "https://console.example.com",
      CONSOLE_OIDC_AUDIENCE: "https://studio.example.com",
      CONSOLE_OIDC_CLIENT_ID: "connections-studio",
      CONSOLE_STORE_BINDINGS_JSON: JSON.stringify([
        { orgId: "org_fieldwork", storeId: STORE_A, tenantId: WS_A },
      ]),
      CONSOLE_ORG_GRANTS_JSON: JSON.stringify({ org_fieldwork: [WS_A, WS_B] }),
    },
    { storeScope: "optional" },
  );
  assert.equal(configRes.ok, true);
  if (!configRes.ok) throw new Error("Failed to construct test OIDC config");

  const verifier = createConsoleOidcVerifier(configRes.config, {
    jwks: { keys: [{ ...pubJwk, kid, use: "sig", alg: "RS256" }] },
    authorizeOrgScope: createStaticOrgScopeAuthorizer(configRes.config.orgGrants!),
  });

  const signToken = (claims: Record<string, unknown>) => {
    const nowSec = Math.floor(Date.now() / 1000);
    const enc = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const header = enc({ alg: "RS256", typ: "at+jwt", kid });
    const payload = enc({
      iss: "https://console.example.com",
      aud: "https://studio.example.com",
      sub: "usr_maya",
      client_id: "connections-studio",
      actor_kind: "person",
      org_id: "org_fieldwork",
      org_role: "owner",
      iat: nowSec - 10,
      exp: nowSec + 300,
      ...claims,
    });
    const sig = signCrypto("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey).toString(
      "base64url",
    );
    return `${header}.${payload}.${sig}`;
  };

  return { verifier, signToken };
}

async function withEnv(
  overrides: Readonly<Record<string, string | undefined>>,
  fn: () => Promise<void> | void,
): Promise<void> {
  const previous = new Map<string, string | undefined>();
  for (const [key, val] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  try {
    await fn();
  } finally {
    for (const [key, val] of previous.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }
}

describe("[HIGH #1] next.config.ts security headers and poweredByHeader", () => {
  it("disables X-Powered-By and sets X-Frame-Options: DENY plus strict CSP", async () => {
    assert.equal(nextConfig.poweredByHeader, false);
    assert.equal(typeof nextConfig.headers, "function");
    const rules = await nextConfig.headers!();
    const globalRule = rules.find((rule) => rule.source === "/:path*");
    assert.ok(globalRule, "Expected global /:path* security header rule");

    const byKey = new Map(globalRule.headers.map((h) => [h.key.toLowerCase(), h.value]));
    assert.equal(byKey.get("x-frame-options"), "DENY");
    assert.equal(byKey.get("x-content-type-options"), "nosniff");

    const csp = byKey.get("content-security-policy") ?? "";
    assert.ok(csp.includes("default-src 'self'"), "CSP must set default-src 'self'");
    assert.ok(csp.includes("object-src 'none'"), "CSP must set object-src 'none'");
    assert.ok(csp.includes("base-uri 'self'"), "CSP must set base-uri 'self'");
    assert.ok(csp.includes("form-action 'self'"), "CSP must set form-action 'self'");
    assert.ok(csp.includes("frame-ancestors 'none'"), "CSP must set frame-ancestors 'none'");
    assert.ok(csp.includes("connect-src 'self'"), "CSP must set connect-src 'self'");
  });
});

describe("[MEDIUM #1] APP_ORIGIN pinning and production loopback HTTP gating", () => {
  it("rejects spoofed Host + Origin when APP_ORIGIN is configured", () => {
    const env = {
      NODE_ENV: "production",
      APP_ORIGIN: "https://studio.example.com",
    };
    const spoofedReq = new Request("https://studio.example.com/api/auth/oidc-token", {
      method: "POST",
      headers: {
        Host: "attacker.example",
        Origin: "https://attacker.example",
        "Sec-Fetch-Site": "same-origin",
      },
    });

    assert.equal(resolveExternalRequestOrigin(spoofedReq, env), "https://studio.example.com");
    const postCheck = validateSameOriginPostRequest(spoofedReq, env);
    assert.equal(postCheck.ok, false);
    if (!postCheck.ok) {
      assert.match(postCheck.reason, /Origin mismatch/i);
    }

    const tokenInputCheck = validateTokenExchangeInput(
      {
        code: "auth_code_123",
        code_verifier: "a".repeat(43),
        redirect_uri: "https://attacker.example/auth/callback",
        client_id: "connections-studio",
      },
      "https://attacker.example",
      { issuerUrl: "https://console.example.com", clientId: "connections-studio" },
      env,
    );
    assert.equal(tokenInputCheck.ok, false);

    const legitReq = new Request("https://internal-lb.local/api/auth/oidc-token", {
      method: "POST",
      headers: {
        Host: "internal-lb.local",
        Origin: "https://studio.example.com",
        "Sec-Fetch-Site": "same-origin",
      },
    });
    assert.deepEqual(validateSameOriginPostRequest(legitReq, env), {
      ok: true,
      origin: "https://studio.example.com",
    });
  });

  it("fails closed in production when APP_ORIGIN is missing or invalid", () => {
    const prodNoOrigin = { NODE_ENV: "production" };
    const req = new Request("https://studio.example.com/api/auth/oidc-token", {
      method: "POST",
      headers: {
        Host: "studio.example.com",
        Origin: "https://studio.example.com",
      },
    });
    assert.equal(resolveExternalRequestOrigin(req, prodNoOrigin), null);
    assert.equal(validateSameOriginPostRequest(req, prodNoOrigin).ok, false);

    const tokenCheck = validateTokenExchangeInput(
      {
        code: "auth_code_123",
        code_verifier: "a".repeat(43),
        redirect_uri: "https://studio.example.com/auth/callback",
      },
      "https://studio.example.com",
      { issuerUrl: "https://console.example.com", clientId: "connections-studio" },
      prodNoOrigin,
    );
    assert.equal(tokenCheck.ok, false);
  });

  it("rejects http://localhost in NODE_ENV=production unless explicitly opted in", async () => {
    await withEnv(
      { NODE_ENV: "production", CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP: undefined },
      () => {
        assert.throws(() => validHttpUrl("http://localhost:4450"), /requires HTTPS/i);
        assert.throws(() => validHttpUrl("http://127.0.0.1:4450"), /requires HTTPS/i);
        assert.equal(validHttpUrl("https://console.example.com").origin, "https://console.example.com");

        const prodLoopbackEnv = {
          NODE_ENV: "production",
          APP_ORIGIN: "http://localhost:4450",
        };
        const req = new Request("http://localhost:4450/api/auth/oidc-token", {
          method: "POST",
          headers: {
            Host: "localhost:4450",
            Origin: "http://localhost:4450",
          },
        });
        assert.equal(resolveExternalRequestOrigin(req, prodLoopbackEnv), null);
        assert.equal(validateSameOriginPostRequest(req, prodLoopbackEnv).ok, false);
      },
    );

    await withEnv(
      { NODE_ENV: "development", CONSOLE_OIDC_ALLOW_LOOPBACK_HTTP: undefined },
      () => {
        assert.equal(validHttpUrl("http://localhost:4450").origin, "http://localhost:4450");
        const devReq = new Request("http://localhost:4450/api/auth/oidc-token", {
          method: "POST",
          headers: {
            Host: "localhost:4450",
            Origin: "http://localhost:4450",
          },
        });
        assert.equal(resolveExternalRequestOrigin(devReq), "http://localhost:4450");
      },
    );
  });
});

describe("[MEDIUM #2] DNS-pinned SSRF protection & strict OIDC endpoint validation", () => {
  it("rejects query strings, fragments, dot segments, and private IP literals in validateSameOriginEndpoint", () => {
    const issuerOrigin = "https://console.example.com";
    assert.equal(
      validateSameOriginEndpoint(issuerOrigin, "https://console.example.com/oauth/token", {
        allowLoopbackHttp: false,
      }),
      "https://console.example.com/oauth/token",
    );

    for (const bad of [
      "https://console.example.com/oauth/token?redirect=evil",
      "https://console.example.com/oauth/token#fragment",
      "https://console.example.com/oauth/../admin/token",
      "https://console.example.com/oauth/./token",
      "https://console.example.com/oauth/%2e%2e/admin",
      "https://console.example.com/oauth/%2e/token",
      "https://attacker.example/oauth/token",
      "https://169.254.169.254/latest/meta-data",
      "https://10.0.0.1/oauth/token",
    ]) {
      assert.throws(
        () => validateSameOriginEndpoint(issuerOrigin, bad, { allowLoopbackHttp: false }),
        `Expected endpoint to be rejected: ${bad}`,
      );
    }
  });

  it("rejects discovery responses containing ?query or .. path segments", async () => {
    clearServerOidcDiscoveryCache();
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          issuer: "https://console.example.com",
          authorization_endpoint: "https://console.example.com/oauth/authorize",
          token_endpoint: "https://console.example.com/oauth/../internal/token",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    await assert.rejects(
      () =>
        discoverServerOidcEndpoints("https://console.example.com", {
          fetchImpl: mockFetch,
          allowLoopbackHttp: false,
        }),
      /Could not discover valid Console SSO endpoints/,
    );

    clearServerOidcDiscoveryCache();
    const mockFetchQuery: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          issuer: "https://console.example.com",
          authorization_endpoint: "https://console.example.com/oauth/authorize?injected=1",
          token_endpoint: "https://console.example.com/oauth/token",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );

    await assert.rejects(
      () =>
        discoverServerOidcEndpoints("https://console.example.com", {
          fetchImpl: mockFetchQuery,
          allowLoopbackHttp: false,
        }),
      /Could not discover valid Console SSO endpoints/,
    );
  });

  it("blocks private, loopback, CGNAT, ULA, and IMDS DNS targets before opening a socket", async () => {
    const blockedTargets: ReadonlyArray<readonly [{ readonly address: string; readonly family: 4 | 6 }]> = [
      [{ address: "169.254.169.254", family: 4 }],
      [{ address: "10.0.0.5", family: 4 }],
      [{ address: "172.16.0.1", family: 4 }],
      [{ address: "192.168.1.10", family: 4 }],
      [{ address: "100.64.0.1", family: 4 }],
      [{ address: "127.0.0.1", family: 4 }],
      [{ address: "::1", family: 6 }],
      [{ address: "fc00::1", family: 6 }],
      [{ address: "fe80::1", family: 6 }],
      [{ address: "::ffff:169.254.169.254", family: 6 }],
    ];

    for (const resolved of blockedTargets) {
      let transportCalled = false;
      const pinnedFetch = createPinnedOidcFetch({
        allowLoopbackHttp: false,
        resolveHost: async () => resolved,
        httpsTransport: () => {
          transportCalled = true;
          throw new Error("Should never reach transport");
        },
      });
      await assert.rejects(
        () => pinnedFetch("https://rebind.example.com/.well-known/openid-configuration"),
        /Blocked or empty OIDC endpoint address/,
      );
      assert.equal(transportCalled, false, `Transport must not open for ${resolved[0].address}`);
    }

    // Literal IMDS / private IP issuers fail closed even before DNS lookup
    clearServerOidcDiscoveryCache();
    await assert.rejects(
      () =>
        discoverServerOidcEndpoints("https://169.254.169.254", {
          allowLoopbackHttp: false,
        }),
      /canonical HTTPS URL/i,
    );

    // Server-side token exchange fails closed with 502 when issuer resolves to IMDS
    clearServerOidcDiscoveryCache();
    const exchangeRes = await exchangeOidcCodeServerSide(
      { issuerUrl: "https://imds-rebind.example.com", clientId: "connections-studio" },
      {
        code: "code_123",
        codeVerifier: "v".repeat(43),
        redirectUri: "https://studio.example.com/auth/callback",
      },
      {
        allowLoopbackHttp: false,
        resolveHost: async () => [{ address: "169.254.169.254", family: 4 }],
      },
    );
    assert.equal(exchangeRes.ok, false);
    if (!exchangeRes.ok) {
      assert.equal(exchangeRes.status, 502);
    }
  });

  it("pins validated public IP on transport lookup and rejects 3xx redirects", async () => {
    let seenLookupAddr: string | null = null;
    const pinnedFetch = createPinnedOidcFetch({
      allowLoopbackHttp: false,
      resolveHost: async () => [{ address: "93.184.216.34", family: 4 }],
      httpsTransport: (options, onResponse) => {
        assert.equal(options.servername, "console.example.com");
        assert.equal(options.rejectUnauthorized, true);
        assert.equal(options.agent, false);
        assert.equal(typeof options.lookup, "function");
        options.lookup!("console.example.com", {}, (_err, addr) => {
          seenLookupAddr = typeof addr === "string" ? addr : null;
        });

        const req = new EventEmitter() as ClientRequest;
        req.destroy = (() => req) as ClientRequest["destroy"];
        req.end = (() => {
          const res = new PassThrough() as unknown as IncomingMessage;
          res.statusCode = 302;
          res.headers = { location: "http://169.254.169.254/latest/meta-data" };
          queueMicrotask(() => onResponse(res));
          return req;
        }) as ClientRequest["end"];
        return req;
      },
    });

    await assert.rejects(
      () => pinnedFetch("https://console.example.com/.well-known/openid-configuration"),
      /Redirects are not allowed/,
    );
    assert.equal(seenLookupAddr, "93.184.216.34");
  });
});

describe("[MEDIUM #3] GET /api/console/frame JWT verification and dual-credential rejection", () => {
  it("returns 401 on missing, garbage, or dual credentials without calling fetchConsoleFrame", async () => {
    const { verifier, signToken } = buildTestOidcFixture();
    let fetchFrameCalls = 0;
    const spyFetchFrame = async () => {
      fetchFrameCalls += 1;
      return null;
    };
    const env = {
      CONSOLE_OIDC_ISSUER: "https://console.example.com",
      CONSOLE_OIDC_CLIENT_ID: "connections-studio",
      CONSOLE_OIDC_AUDIENCE: "https://studio.example.com",
    };

    // Missing Authorization
    const resMissing = await handleConsoleFrameGet(
      new Request("https://studio.example.com/api/console/frame"),
      { env, verifier, fetchFrame: spyFetchFrame },
    );
    assert.equal(resMissing.status, 401);
    assert.equal(fetchFrameCalls, 0);

    // Unverified garbage Bearer token
    const resGarbage = await handleConsoleFrameGet(
      new Request("https://studio.example.com/api/console/frame", {
        headers: { Authorization: "Bearer totally.garbage.token" },
      }),
      { env, verifier, fetchFrame: spyFetchFrame },
    );
    assert.equal(resGarbage.status, 401);
    assert.equal(fetchFrameCalls, 0);

    // Dual credentials (even with valid JWT!)
    const validJwt = signToken({ store_id: STORE_A });
    const resDual = await handleConsoleFrameGet(
      new Request("https://studio.example.com/api/console/frame", {
        headers: {
          Authorization: `Bearer ${validJwt}`,
          "X-Api-Key": "conflicting-key",
        },
      }),
      { env, verifier, fetchFrame: spyFetchFrame },
    );
    assert.equal(resDual.status, 401);
    assert.deepEqual(await resDual.json(), { error: "dual_credentials_rejected" });
    assert.equal(fetchFrameCalls, 0);

    // Valid verified Bearer JWT succeeds and invokes fetchFrame
    const resOk = await handleConsoleFrameGet(
      new Request("https://studio.example.com/api/console/frame", {
        headers: { Authorization: `Bearer ${validJwt}` },
      }),
      { env, verifier, fetchFrame: spyFetchFrame },
    );
    assert.equal(resOk.status, 200);
    assert.equal(resOk.headers.get("cache-control"), "private, no-store");
    assert.equal(resOk.headers.get("vary"), "Authorization");
    assert.equal(fetchFrameCalls, 1);
  });
});

describe("[MEDIUM #4] Duplicate ?workspace= and conflicting workspace/store headers", () => {
  it("rejects duplicate distinct ?workspace= params and conflicting x-archway-workspace / x-store-id headers", async () => {
    clearCachedStudioVerifier();
    const { verifier, signToken } = buildTestOidcFixture();
    const orgJwt = signToken({});
    const storeJwt = signToken({ store_id: STORE_A });

    // Multiple distinct ?workspace= params on an org-scoped token authorized for BOTH WS_A and WS_B -> 403
    const dupQuery = await authorizeStudioRequest(
      new Request(
        `https://studio.example.com/api/studio/overview?workspace=${WS_A}&workspace=${WS_B}`,
        { headers: { Authorization: `Bearer ${orgJwt}` } },
      ),
      { verifier },
    );
    assert.deepEqual(dupQuery, { ok: false, status: 403, error: "forbidden" });

    // Empty ?workspace= -> 403
    const emptyQuery = await authorizeStudioRequest(
      new Request("https://studio.example.com/api/studio/overview?workspace=", {
        headers: { Authorization: `Bearer ${orgJwt}` },
      }),
      { verifier },
    );
    assert.deepEqual(emptyQuery, { ok: false, status: 403, error: "forbidden" });

    // Identical repeated ?workspace= (case-insensitive) -> allowed
    const sameDupQuery = await authorizeStudioRequest(
      new Request(
        `https://studio.example.com/api/studio/overview?workspace=${WS_A}&workspace=${WS_A.toUpperCase()}`,
        { headers: { Authorization: `Bearer ${orgJwt}` } },
      ),
      { verifier },
    );
    assert.equal(sameDupQuery.ok, true);
    if (sameDupQuery.ok) assert.equal(sameDupQuery.workspaceId, WS_A);

    // Conflicting x-archway-workspace vs ?workspace= -> 403
    const conflictArchwayHeader = await authorizeStudioRequest(
      new Request(`https://studio.example.com/api/studio/overview?workspace=${WS_A}`, {
        headers: {
          Authorization: `Bearer ${orgJwt}`,
          "x-archway-workspace": WS_B,
        },
      }),
      { verifier },
    );
    assert.deepEqual(conflictArchwayHeader, { ok: false, status: 403, error: "forbidden" });

    // Conflicting x-archway-workspace-id vs x-workspace-id -> 403
    const conflictTwoHeaders = await authorizeStudioRequest(
      new Request("https://studio.example.com/api/studio/overview", {
        headers: {
          Authorization: `Bearer ${orgJwt}`,
          "x-archway-workspace-id": WS_A,
          "x-workspace-id": WS_B,
        },
      }),
      { verifier },
    );
    assert.deepEqual(conflictTwoHeaders, { ok: false, status: 403, error: "forbidden" });

    // Conflicting x-store-id on store-scoped token -> 403
    const conflictStoreHeader = await authorizeStudioRequest(
      new Request("https://studio.example.com/api/studio/overview", {
        headers: {
          Authorization: `Bearer ${storeJwt}`,
          "x-store-id": STORE_B,
        },
      }),
      { verifier },
    );
    assert.deepEqual(conflictStoreHeader, { ok: false, status: 403, error: "forbidden" });

    // Any x-store-id on org-scoped token (no bound storeId) -> 403
    const storeHeaderOnOrgToken = await authorizeStudioRequest(
      new Request("https://studio.example.com/api/studio/overview", {
        headers: {
          Authorization: `Bearer ${orgJwt}`,
          "x-store-id": STORE_A,
        },
      }),
      { verifier },
    );
    assert.deepEqual(storeHeaderOnOrgToken, { ok: false, status: 403, error: "forbidden" });

    // Matching x-archway-workspace + x-store-id -> allowed
    const matchingHeaders = await authorizeStudioRequest(
      new Request(`https://studio.example.com/api/studio/overview?workspace=${WS_A}`, {
        headers: {
          Authorization: `Bearer ${storeJwt}`,
          "x-archway-workspace": WS_A,
          "x-archway-workspace-id": WS_A.toUpperCase(),
          "x-workspace-id": WS_A,
          "x-store-id": STORE_A.toUpperCase(),
        },
      }),
      { verifier },
    );
    assert.equal(matchingHeaders.ok, true);
    if (matchingHeaders.ok) assert.equal(matchingHeaders.workspaceId, WS_A);
  });
});

describe("[LOW #1 & #2] Defense-in-depth BFF hardening", () => {
  it("runs authorizeStudioRequest BEFORE path-param format validation in dynamic routes", async () => {
    const destRes = await getDestinationHealth(
      new Request("https://studio.example.com/api/studio/destinations/not-a-uuid/health"),
      { params: Promise.resolve({ id: "not-a-uuid" }) },
    );
    assert.equal(destRes.status, 401);
    assert.deepEqual(await destRes.json(), { error: "unauthorized" });

    const orderRes = await getOrderTrace(
      new Request("https://studio.example.com/api/studio/orders/invalid%20order!/trace"),
      { params: Promise.resolve({ orderId: "invalid order!" }) },
    );
    assert.equal(orderRes.status, 401);
    assert.deepEqual(await orderRes.json(), { error: "unauthorized" });

    const profileRes = await getProfileById(
      new Request("https://studio.example.com/api/studio/profiles/not-a-uuid"),
      { params: Promise.resolve({ profileId: "not-a-uuid" }) },
    );
    assert.equal(profileRes.status, 401);
    assert.deepEqual(await profileRes.json(), { error: "unauthorized" });
  });

  it("bounds upstream response body reads in fetchConnectionsBackendJson", async () => {
    const fakeAuth: AuthorizedStudioContext = {
      ok: true,
      token: "tok",
      workspaceId: WS_A,
      principal: {
        authSource: "console_oidc",
        actor: "console:usr_maya",
        subject: "usr_maya",
        actorKind: "person",
        orgId: "org_fieldwork",
        orgRole: "owner",
        localRole: "operator",
        scope: "store",
        storeId: STORE_A,
        storeRole: null,
        commerceOrgId: null,
        tenantId: WS_A,
        allowedTenantIds: [WS_A],
        jti: null,
        issuedAt: 1,
        expiresAt: 9999999999,
      },
      sessionContext: {
        actor: "console:usr_maya",
        org_id: "org_fieldwork",
        store_id: STORE_A,
        local_role: "operator",
        workspace_id: WS_A,
        allowed_workspace_ids: [WS_A],
      },
    };
    const env = {
      CONNECTIONS_API_URL: "https://api.example.com",
      CONNECTIONS_ADMIN_KEY: "admin-key",
      NODE_ENV: "production",
    };

    // Oversize streamed body (no content-length) -> 502 connections_backend_response_too_large
    const oversizeChunked = await fetchConnectionsBackendJson(fakeAuth, "/studio/overview", {
      env,
      maxResponseBytes: 64,
      fetchImpl: async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(JSON.stringify({ pad: "x".repeat(128) })));
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    });
    assert.deepEqual(oversizeChunked, {
      ok: false,
      status: 502,
      error: "connections_backend_response_too_large",
    });

    // Oversize declared Content-Length -> 502 connections_backend_response_too_large
    const oversizeHeader = await fetchConnectionsBackendJson(fakeAuth, "/studio/overview", {
      env,
      maxResponseBytes: 64,
      fetchImpl: async () =>
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json", "content-length": "99999" },
        }),
    });
    assert.deepEqual(oversizeHeader, {
      ok: false,
      status: 502,
      error: "connections_backend_response_too_large",
    });

    // Within cap -> 200 ok
    const okRes = await fetchConnectionsBackendJson<{ ok: boolean }>(fakeAuth, "/studio/overview", {
      env,
      maxResponseBytes: 1024,
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    });
    assert.deepEqual(okRes, { ok: true, status: 200, data: { ok: true } });
  });

  it("distinguishes 413 payload_too_large from 400 invalid_request in POST /api/auth/oidc-token", async () => {
    // Also verify BodyTooLargeError from readBoundedText directly
    const bigStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(64));
        controller.close();
      },
    });
    await assert.rejects(() => readBoundedText(bigStream, 32), BodyTooLargeError);

    await withEnv(
      {
        NODE_ENV: "production",
        APP_ORIGIN: "https://studio.example.com",
        CONSOLE_OIDC_ISSUER: "https://console.example.com",
        CONSOLE_OIDC_CLIENT_ID: "connections-studio",
      },
      async () => {
        // Chunked oversize body without Content-Length -> 413 payload_too_large
        const oversizeBody = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(
              new TextEncoder().encode(
                JSON.stringify({ pad: "a".repeat(MAX_TOKEN_REQUEST_BYTES + 128) }),
              ),
            );
            controller.close();
          },
        });
        const oversizeReq = new Request("https://studio.example.com/api/auth/oidc-token", {
          method: "POST",
          headers: {
            Origin: "https://studio.example.com",
            "Sec-Fetch-Site": "same-origin",
            "Content-Type": "application/json",
          },
          body: oversizeBody,
          // @ts-expect-error duplex is required by Node undici for streaming Request bodies
          duplex: "half",
        });
        const oversizeRes = await postOidcToken(oversizeReq);
        assert.equal(oversizeRes.status, 413);
        assert.deepEqual(await oversizeRes.json(), { error: "payload_too_large" });

        // Malformed JSON body -> 400 invalid_request
        const badJsonReq = new Request("https://studio.example.com/api/auth/oidc-token", {
          method: "POST",
          headers: {
            Origin: "https://studio.example.com",
            "Sec-Fetch-Site": "same-origin",
            "Content-Type": "application/json",
          },
          body: "{not-valid-json",
        });
        const badJsonRes = await postOidcToken(badJsonReq);
        assert.equal(badJsonRes.status, 400);
        const badJsonPayload = (await badJsonRes.json()) as { error: string };
        assert.equal(badJsonPayload.error, "invalid_request");
      },
    );
  });

  it("requires https (or loopback / explicit internal opt-in) for CONNECTIONS_API_URL in production", async () => {
    const fakeAuth: AuthorizedStudioContext = {
      ok: true,
      token: "tok",
      workspaceId: WS_A,
      principal: {
        authSource: "console_oidc",
        actor: "console:usr_maya",
        subject: "usr_maya",
        actorKind: "person",
        orgId: "org_fieldwork",
        orgRole: "owner",
        localRole: "operator",
        scope: "store",
        storeId: STORE_A,
        storeRole: null,
        commerceOrgId: null,
        tenantId: WS_A,
        allowedTenantIds: [WS_A],
        jti: null,
        issuedAt: 1,
        expiresAt: 9999999999,
      },
      sessionContext: {
        actor: "console:usr_maya",
        org_id: "org_fieldwork",
        store_id: STORE_A,
        local_role: "operator",
        workspace_id: WS_A,
        allowed_workspace_ids: [WS_A],
      },
    };

    let fetchCalled = false;
    const mockFetch: typeof fetch = async () => {
      fetchCalled = true;
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    // Plain http:// remote host in production -> rejected 503
    const rejected = await fetchConnectionsBackendJson(fakeAuth, "/studio/overview", {
      env: {
        NODE_ENV: "production",
        CONNECTIONS_API_URL: "http://api.example.com",
        CONNECTIONS_ADMIN_KEY: "admin-key",
      },
      fetchImpl: mockFetch,
    });
    assert.deepEqual(rejected, { ok: false, status: 503, error: "connections_api_unconfigured" });
    assert.equal(fetchCalled, false);

    // Loopback http:// in production -> allowed
    const loopbackAllowed = await fetchConnectionsBackendJson(fakeAuth, "/studio/overview", {
      env: {
        NODE_ENV: "production",
        CONNECTIONS_API_URL: "http://127.0.0.1:4100",
        CONNECTIONS_ADMIN_KEY: "admin-key",
      },
      fetchImpl: mockFetch,
    });
    assert.equal(loopbackAllowed.ok, true);

    // Explicit internal opt-in in production -> allowed
    const optInAllowed = await fetchConnectionsBackendJson(fakeAuth, "/studio/overview", {
      env: {
        NODE_ENV: "production",
        CONNECTIONS_API_URL: "http://connections-internal:4100",
        CONNECTIONS_API_ALLOW_INSECURE_HTTP: "true",
        CONNECTIONS_ADMIN_KEY: "admin-key",
      },
      fetchImpl: mockFetch,
    });
    assert.equal(optInAllowed.ok, true);
  });
});
