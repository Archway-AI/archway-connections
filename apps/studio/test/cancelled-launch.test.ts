import assert from "node:assert/strict";
import { it } from "node:test";
import { OIDC_ATTEMPT_KEY, consoleSignInReturnTo, planConsoleLaunch } from "../src/lib/oidc-session.ts";
import { cancelledLaunchHref } from "../src/lib/oidc-sso.ts";

const origin = "https://connections.example";
const redirectUri = origin + "/auth/callback";
const client = { issuerUrl: "https://console.example", clientId: "studio" };
const storeId = "11111111-1111-4111-8111-111111111111";
const selection = new URLSearchParams({ org_id: "fieldwork", store_id: storeId });
const pending = {
  ...client,
  redirectUri,
  startedAt: Date.now(),
  state: "synthetic",
  returnTo: consoleSignInReturnTo("/debugger", "event=purchase&" + selection),
  storeId,
};

function recover(attempt: unknown, query = "error=cancelled&state=synthetic") {
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  const tab = {};
  const reads: string[] = [];
  const sessionStorage = { getItem(key: string) { reads.push(key); return JSON.stringify(attempt); } };
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: { self: tab, top: tab, location: { origin }, sessionStorage },
  });
  try {
    return cancelledLaunchHref(new URL(redirectUri + "?" + query), client);
  } finally {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
    assert.ok(reads.every(key => key === OIDC_ATTEMPT_KEY));
  }
}

it("carries only the selected organization and store to a paused, manual return", () => {
  const href = recover(pending, "error=access_denied&state=synthetic&org_id=other&error_description=cancelled");
  assert.equal(href, "/?auth_error=1&" + selection);
  const { pathname, search } = new URL(href, origin);
  const plan = planConsoleLaunch({
    pathname, search, consoleSsoEnabled: true, activeSession: null,
    canAutoStart: () => assert.fail("wait for the operator"),
  });
  assert.equal(plan.action, "sign_in_required");
  assert.equal(plan.reason, "auth_error");
  assert.equal(plan.storeId, storeId);
  assert.equal(consoleSignInReturnTo(pathname, search), consoleSignInReturnTo("/", selection.toString()));
});

it("keeps organization-only and store-only choices distinct", () => {
  const org = consoleSignInReturnTo("/", "?org_id=fieldwork");
  assert.equal(recover({ ...pending, storeId: undefined, returnTo: org }), "/?auth_error=1&org_id=fieldwork");
  assert.equal(recover({ ...pending, returnTo: "/sources?kind=http" }), "/?auth_error=1&store_id=" + storeId);
});

it("keeps the generic link when there is no confirmed cancellation", () => {
  for (const query of ["error=cancelled", "state=synthetic", "error=other&state=synthetic",
    "error=cancelled&state=synthetic&code=", "error=cancelled&state=other",
    "error=cancelled&state=synthetic&state=synthetic", "error=cancelled&error=cancelled&state=synthetic"]) {
    assert.equal(recover(pending, query), null);
  }
  for (const change of [
    { startedAt: Date.now() - 600_000 }, { startedAt: Date.now() + 600_000 },
    { clientId: "another" }, { issuerUrl: "https://other.example" }, { redirectUri: origin + "/" },
    { storeId: "invalid" }, { storeId: undefined }, { returnTo: "/?org_id=fieldwork" },
    { returnTo: "/", storeId: undefined },
  ]) assert.equal(recover({ ...pending, ...change }), null);
  assert.equal(recover(null), null);
});

it("does not open the previous workspace or restart sign-in after cancellation", () => {
  const href = recover(pending);
  assert.ok(href);
  const { pathname, search } = new URL(href, origin);
  const current = {
    accessToken: "unused",
    expiresAt: 0,
    claims: { orgId: "another", sub: null, email: null },
    tenantId: storeId,
    storeId,
  };
  const launch = (orgId: string, selected: string | null) => planConsoleLaunch({
    pathname,
    search,
    consoleSsoEnabled: true,
    activeSession: { ...current, claims: { ...current.claims, orgId }, storeId: selected },
    canAutoStart: () => assert.fail("manual action required"),
  });
  assert.equal(launch("another", storeId).action, "sign_in_required");
  assert.equal(launch("fieldwork", null).action, "sign_in_required");
  assert.deepEqual(launch("fieldwork", storeId), { action: "reuse_session", cleanUrl: "/" });
});
