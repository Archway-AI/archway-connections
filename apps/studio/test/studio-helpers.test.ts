import assert from "node:assert/strict";
import { generateKeyPairSync, sign as signCrypto } from "node:crypto";
import { describe, it } from "node:test";
import {
  createConsoleOidcVerifier,
  createStaticOrgScopeAuthorizer,
  validateConsoleOidcConfig,
} from "@archwayai/connections-server";
import {
  deriveDay0Lifecycle,
  formatCount,
  formatCurrencyMinor,
  formatCurrencyEstimate,
  formatRate,
  formatSensitiveFields,
  formatSuccessRate,
  humanizeSourceKind,
  humanizeSourceName,
} from "../src/lib/format.ts";
import {
  isExplicitSignOutParam,
  planConsoleLaunch,
  readAuthErrorParam,
  stripConsoleAuthParams,
  withSignedOutParam,
  type OidcSession,
} from "../src/lib/oidc-session.ts";
import {
  computeAccountInitials,
  resolveAccount,
  resolveActiveStoreDisplay,
  resolveShadowBadge,
} from "../src/lib/shell-chrome.ts";
import {
  authorizeStudioRequest,
  buildStudioOidcEnv,
  clearCachedStudioVerifier,
  resolveAuthorizedWorkspaceId,
} from "../src/lib/studio-backend.ts";

const STORE_A = "11111111-1111-4111-8111-111111111111";
const WS_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const WS_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

function makeSession(overrides: Partial<OidcSession> = {}): OidcSession {
  return {
    accessToken: "header.payload.sig",
    expiresAt: Date.now() + 600_000,
    claims: {
      sub: "usr_maya",
      orgId: "org_fieldwork",
      email: "maya.wu@example.com",
      name: "Maya Wu",
    },
    storeId: STORE_A,
    tenantId: STORE_A,
    ...overrides,
  };
}

describe("OIDC silent passthrough & auth state helpers", () => {
  it("auto-starts Console passthrough when unauthenticated and not signed out", () => {
    const plan = planConsoleLaunch({
      pathname: "/debugger",
      search: "?event=purchase",
      consoleSsoEnabled: true,
      activeSession: null,
      signedOut: false,
      canAutoStart: () => true,
    });
    assert.deepEqual(plan, {
      action: "auto_sign_in",
      storeId: undefined,
      targetKey: "console:passthrough",
      returnTo: "/debugger?event=purchase",
    });
  });

  it("preserves store_id and returnTo on Console launch", () => {
    const plan = planConsoleLaunch({
      pathname: "/profiles",
      search: `?org_id=org_fieldwork&store_id=${STORE_A}&search=maya`,
      consoleSsoEnabled: true,
      activeSession: null,
      signedOut: false,
      canAutoStart: () => true,
    });
    assert.deepEqual(plan, {
      action: "auto_sign_in",
      storeId: STORE_A,
      targetKey: STORE_A,
      returnTo: `/profiles?search=maya&org_id=org_fieldwork&store_id=${STORE_A}&connections_org_return=1`,
    });
  });

  it("stops silent redirect loop on ?signed_out=1 or signedOut flag", () => {
    assert.equal(isExplicitSignOutParam("?signed_out=1"), true);
    assert.equal(isExplicitSignOutParam("?signed_out=true"), true);
    assert.equal(isExplicitSignOutParam("?signed_out=0"), false);

    const plan = planConsoleLaunch({
      pathname: "/",
      search: "?signed_out=1",
      consoleSsoEnabled: true,
      activeSession: null,
      signedOut: false,
      canAutoStart: () => true,
    });
    assert.deepEqual(plan, {
      action: "sign_in_required",
      storeId: null,
      reason: "signed_out",
    });
  });

  it("surfaces calm auth error and prevents auto-loop on ?auth_error or ?error", () => {
    assert.equal(readAuthErrorParam("?error=access_denied"), "Console sign-in was cancelled or access was denied. Sign in again to continue.");
    assert.match(readAuthErrorParam("?auth_error=1") ?? "", /could not be completed/i);
    assert.equal(readAuthErrorParam("?foo=bar"), null);

    const plan = planConsoleLaunch({
      pathname: "/",
      search: "?error=access_denied",
      consoleSsoEnabled: true,
      activeSession: null,
      signedOut: false,
      canAutoStart: () => true,
    });
    assert.equal(plan.action, "sign_in_required");
    if (plan.action === "sign_in_required") {
      assert.equal(plan.reason, "auth_error");
      assert.ok(plan.message);
    }
  });

  it("honors cooldown guard to avoid redirect loops", () => {
    const plan = planConsoleLaunch({
      pathname: "/",
      search: "",
      consoleSsoEnabled: true,
      activeSession: null,
      signedOut: false,
      canAutoStart: () => false,
    });
    assert.deepEqual(plan, {
      action: "sign_in_required",
      storeId: null,
      reason: "cooldown",
    });
  });

  it("strips transient auth params and builds signed_out paths cleanly", () => {
    assert.equal(
      stripConsoleAuthParams("/sources", `?org_id=org_1&store_id=${STORE_A}&kind=http&signed_out=1`),
      "/sources?kind=http",
    );
    assert.equal(
      withSignedOutParam("/", "?error=access_denied&store_id=123"),
      "/?signed_out=1",
    );
  });
});

describe("Shell chrome helpers", () => {
  it("resolves operator display name and computes MW initials", () => {
    const { name } = resolveAccount(makeSession());
    assert.equal(name, "Maya Wu");
    assert.equal(computeAccountInitials(name), "MW");

    const emailFallback = resolveAccount(
      makeSession({
        claims: { sub: "usr_1", orgId: "org_1", email: "maya.wu@example.com", name: null },
      }),
    );
    assert.deepEqual(emailFallback, { name: "Store operator", email: "maya.wu@example.com" });
    assert.equal(computeAccountInitials(emailFallback.email!), "MW");
  });

  it("resolves friendly store name from Console frame and never raw UUID", () => {
    const frame = {
      schema: "archway.console-frame.v1" as const,
      org: { id: "org_fieldwork", name: "Fieldwork Goods", role: "owner" as const },
      otherOrgs: [],
      apps: [],
      stores: [{ id: STORE_A, name: "Northwind Ceramics", host: "shopify" as const }],
      attention: { total: 0, byApp: {}, incomplete: [] },
      links: {
        home: "/",
        stores: "/stores",
        people: "/people",
        attention: "/attention",
        orgSettings: "/settings",
        mySettings: "/me",
      },
    };
    const matched = resolveActiveStoreDisplay({
      consoleSession: makeSession(),
      consoleFrame: frame,
      workspaceName: STORE_A,
    });
    assert.deepEqual(matched, { name: "Northwind Ceramics", host: "shopify" });

    for (const activeWorkspaceId of [STORE_A, "22222222-2222-4222-8222-222222222222"]) {
      const orgChoice = resolveActiveStoreDisplay({
        consoleSession: makeSession({ storeId: null, tenantId: null }),
        consoleFrame: frame,
        activeWorkspaceId,
        workspaceName: "Partner shop",
      });
      assert.deepEqual(orgChoice, { name: "Partner shop", host: "archway" });
    }

    // Even when workspaceName is a raw UUID and Console frame is unavailable, never expose the UUID
    const fallback = resolveActiveStoreDisplay({
      consoleSession: makeSession(),
      consoleFrame: "unavailable",
      workspaceName: WS_A,
    });
    assert.equal(fallback.name, "Connected workspace");
  });

  it("returns semantic warn Shadow badge only when dry_run_mode is true", () => {
    assert.equal(resolveShadowBadge(false), null);
    assert.equal(resolveShadowBadge(undefined), null);
    const badge = resolveShadowBadge(true);
    assert.ok(badge);
    assert.equal(badge.label, "Delivery is paused");
    assert.equal(badge.tone, "warn");
  });
});

describe("Day-0 lifecycle state derivation", () => {
  it("enters Day-0 checklist when sources_active === 0 or events_total === 0", () => {
    const empty = deriveDay0Lifecycle({ sources_active: 0, events_total: 0, destinations_enabled: 0 });
    assert.equal(empty.isDay0, true);
    assert.equal(empty.completedCount, 0);
    assert.equal(empty.totalSteps, 3);

    const noEvents = deriveDay0Lifecycle({
      sources_active: 2,
      events_total: 0,
      destinations_enabled: 1,
    });
    assert.equal(noEvents.isDay0, true);
    assert.equal(noEvents.completedCount, 2);
  });

  it("collapses automatically into active summary once sources and events are live", () => {
    const active = deriveDay0Lifecycle({
      sources_active: 3,
      events_total: 12450,
      destinations_enabled: 2,
    });
    assert.equal(active.isDay0, false);
    assert.equal(active.completedCount, 3);
    assert.equal(active.summary, "Pipeline active · 3 active sources · 12,450 events");
  });
});

describe("Sensitive field summaries", () => {
  it("distinguishes missing classifications from a known zero", () => {
    assert.equal(formatSensitiveFields(undefined), "Not known");
    assert.equal(formatSensitiveFields({ models: {} }), "Not known");
    assert.equal(formatSensitiveFields({ models: { customers: { columns: { city: {} } } } }), "Not known");
    assert.equal(formatSensitiveFields({ models: {
      customers: { columns: { city: { sensitivity: "public" } } },
      orders: { columns: { state: { sensitivity: "internal" } } },
    } }), "0 of 2 are personal or secret");
  });

  it("counts classified fields across the graph and reports unknown entries separately", () => {
    assert.equal(formatSensitiveFields({
      models: { customers: { columns: { region: { sensitivity: "public" }, legacy: {} } } },
      traits: { preference: { sensitivity: "pii" } },
      eventProperties: { note: { sensitivity: "secret" }, future: { sensitivity: "unrecognized" } },
    }), "2 unknown · 2 of 3 are personal or secret");
  });
});

describe("Number, rate, currency, and humanization formatting", () => {
  it("formats integers and returns '-' for unavailable numbers", () => {
    assert.equal(formatCount(123456), "123,456");
    assert.equal(formatCount(0), "0");
    assert.equal(formatCount(null), "-");
    assert.equal(formatCount(undefined), "-");
    assert.equal(formatCount(Number.NaN), "-");
  });

  it("returns '-' for zero-denominator rates instead of fake 0%", () => {
    assert.equal(formatSuccessRate(0, 0), "-");
    assert.equal(formatSuccessRate(99, 1), "99%");
    assert.equal(formatRate(null), "-");
    assert.equal(formatRate(0.985), "98.5%");
  });

  it("keeps the direction of fractional per-profile estimates", () => {
    assert.equal(formatCurrencyEstimate(0.404, "USD"), "$0.00404");
    assert.equal(formatCurrencyEstimate(-0.404, "USD"), "-$0.00404");
    assert.equal(formatCurrencyEstimate(-0.0001, "USD"), "Negative, less than $0.01");
    assert.equal(formatCurrencyEstimate(0, "USD"), "$0.00");
    assert.equal(formatCurrencyEstimate(0.5, "JPY"), "¥0.5");
    assert.match(formatCurrencyEstimate(0.5, "KWD"), /KWD\s0\.0005/);
  });

  it("formats minor currency values cleanly", () => {
    assert.equal(formatCurrencyMinor(14995, "USD"), "$149.95");
    assert.equal(formatCurrencyMinor(4199, "JPY"), "¥4,199");
    assert.match(formatCurrencyMinor(4199, "KWD"), /KWD\s4\.199/);
    assert.equal(formatCurrencyMinor(null, "USD"), "-");
    assert.equal(formatCurrencyMinor(4199, undefined), "-");
    assert.equal(formatCurrencyMinor(4199.5, "USD"), "-");
  });

  it("humanizes internal source names and kinds", () => {
    assert.equal(humanizeSourceKind("engine"), "Shopify Engine");
    assert.equal(humanizeSourceKind("pixel"), "Web Pixel");
    assert.equal(humanizeSourceName("__archway_shopify_engine", "engine"), "Shopify Engine");
    assert.equal(humanizeSourceName("retl:vip_customers", "reverse_etl"), "vip_customers");
  });
});

describe("Backend workspace resolution & fail-closed authorization", () => {
  it("enforces store-scoped binding and rejects cross-workspace requests", () => {
    const storePrincipal = {
      scope: "store" as const,
      tenantId: WS_A,
      allowedTenantIds: [WS_A],
    };
    assert.deepEqual(resolveAuthorizedWorkspaceId(storePrincipal), {
      ok: true,
      workspaceId: WS_A,
    });
    assert.deepEqual(
      resolveAuthorizedWorkspaceId(storePrincipal, { queryWorkspace: WS_A.toUpperCase() }),
      { ok: true, workspaceId: WS_A },
    );
    assert.deepEqual(resolveAuthorizedWorkspaceId(storePrincipal, { queryWorkspace: WS_B }), {
      ok: false,
      status: 403,
      error: "forbidden",
    });
  });

  it("validates org-scoped workspace selection against allowedTenantIds", () => {
    const orgPrincipal = {
      scope: "org" as const,
      tenantId: null,
      allowedTenantIds: [WS_A, WS_B],
    };
    assert.deepEqual(resolveAuthorizedWorkspaceId(orgPrincipal), {
      ok: true,
      workspaceId: WS_A,
    });
    assert.deepEqual(
      resolveAuthorizedWorkspaceId(orgPrincipal, { headerWorkspace: WS_B }),
      { ok: true, workspaceId: WS_B },
    );
    assert.deepEqual(
      resolveAuthorizedWorkspaceId(orgPrincipal, {
        queryWorkspace: WS_A,
        headerWorkspace: WS_B,
      }),
      { ok: false, status: 403, error: "forbidden" },
    );
    assert.deepEqual(
      resolveAuthorizedWorkspaceId(orgPrincipal, {
        queryWorkspace: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
      }),
      { ok: false, status: 403, error: "forbidden" },
    );
  });

  it("maps fallback env vars cleanly into CONSOLE_OIDC_* keys", () => {
    const env = buildStudioOidcEnv({
      OIDC_ISSUER_URL: "https://console.example.com",
      OIDC_CLIENT_ID: "connections-studio",
      APP_ORIGIN: "https://connections.example.com",
      CONSOLE_STORE_BINDINGS_JSON: JSON.stringify([
        { orgId: "org_fieldwork", storeId: STORE_A, tenantId: WS_A },
      ]),
      NODE_ENV: "production",
    });
    assert.equal(env["CONSOLE_OIDC_ISSUER"], "https://console.example.com");
    assert.equal(env["CONSOLE_OIDC_CLIENT_ID"], "connections-studio");
    assert.equal(env["CONSOLE_OIDC_AUDIENCE"], "https://connections.example.com");
  });

  it("fails closed on missing bearer, dual credentials, and verifies signed Console RS256 JWTs", async () => {
    clearCachedStudioVerifier();
    const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pubJwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
    const kid = "studio-test-key-1";

    const configRes = validateConsoleOidcConfig(
      {
        CONSOLE_OIDC_ISSUER: "https://console.example.com",
        CONSOLE_OIDC_AUDIENCE: "https://connections.example.com",
        CONSOLE_OIDC_CLIENT_ID: "connections-studio",
        CONSOLE_STORE_BINDINGS_JSON: JSON.stringify([
          { orgId: "org_fieldwork", storeId: STORE_A, tenantId: WS_A },
        ]),
        CONSOLE_ORG_GRANTS_JSON: JSON.stringify({ org_fieldwork: [WS_A, WS_B] }),
      },
      { storeScope: "optional" },
    );
    assert.equal(configRes.ok, true);
    if (!configRes.ok) return;

    const verifier = createConsoleOidcVerifier(configRes.config, {
      jwks: { keys: [{ ...pubJwk, kid, use: "sig", alg: "RS256" }] },
      authorizeOrgScope: createStaticOrgScopeAuthorizer(configRes.config.orgGrants!),
    });

    // Missing Authorization -> 401
    const noAuth = await authorizeStudioRequest(
      new Request("https://connections.example.com/api/studio/overview"),
      { verifier },
    );
    assert.deepEqual(noAuth, { ok: false, status: 401, error: "unauthorized" });

    // Dual credentials -> 401 dual_credentials_rejected
    const dualAuth = await authorizeStudioRequest(
      new Request("https://connections.example.com/api/studio/overview", {
        headers: {
          Authorization: "Bearer fake-token",
          "X-Api-Key": "conflicting-key",
        },
      }),
      { verifier },
    );
    assert.deepEqual(dualAuth, { ok: false, status: 401, error: "dual_credentials_rejected" });

    // Sign valid RS256 Console token bound to STORE_A -> resolves WS_A
    const nowSec = Math.floor(Date.now() / 1000);
    const enc = (obj: unknown) => Buffer.from(JSON.stringify(obj)).toString("base64url");
    const header = enc({ alg: "RS256", typ: "at+jwt", kid });
    const payload = enc({
      iss: "https://console.example.com",
      aud: "https://connections.example.com",
      sub: "usr_maya",
      client_id: "connections-studio",
      actor_kind: "person",
      org_id: "org_fieldwork",
      org_role: "owner",
      store_id: STORE_A,
      iat: nowSec - 10,
      exp: nowSec + 300,
    });
    const sig = signCrypto("RSA-SHA256", Buffer.from(`${header}.${payload}`), privateKey).toString(
      "base64url",
    );
    const jwt = `${header}.${payload}.${sig}`;

    const okRes = await authorizeStudioRequest(
      new Request("https://connections.example.com/api/studio/overview", {
        headers: { Authorization: `Bearer ${jwt}` },
      }),
      { verifier },
    );
    assert.equal(okRes.ok, true);
    if (okRes.ok) {
      assert.equal(okRes.workspaceId, WS_A);
      assert.equal(okRes.sessionContext.actor, "console:usr_maya");
      assert.equal(okRes.sessionContext.local_role, "operator");
      assert.equal(okRes.sessionContext.store_id, STORE_A);
    }

    // Attempting to override workspace to WS_B on store-scoped token fails closed -> 403
    const crossWs = await authorizeStudioRequest(
      new Request(`https://connections.example.com/api/studio/overview?workspace=${WS_B}`, {
        headers: { Authorization: `Bearer ${jwt}` },
      }),
      { verifier },
    );
    assert.deepEqual(crossWs, { ok: false, status: 403, error: "forbidden" });
  });
});
