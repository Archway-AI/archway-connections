import assert from "node:assert/strict";
import { it } from "node:test";
import {
  consoleAppsUrl,
  consoleSignInReturnTo,
  planConsoleLaunch,
  withSignedOutParam,
  type OidcSession,
} from "../src/lib/oidc-session.ts";
import { safeReturnTo } from "../src/lib/oidc-sso.ts";

const origin = "https://connections.example";
const storeId = "11111111-1111-4111-8111-111111111111";
const link = "/?org_id=fieldwork";

function session(orgId: string | null): OidcSession {
  return {
    accessToken: "unused",
    expiresAt: 0,
    claims: { orgId, sub: null, email: null },
    storeId,
    tenantId: storeId,
  };
}

function plan(path: string, activeSession: OidcSession | null, allowed = true) {
  const { pathname, search } = new URL(path, origin);
  return planConsoleLaunch({
    pathname,
    search,
    activeSession,
    consoleSsoEnabled: true,
    canAutoStart: () => allowed,
  });
}

it("opens the requested organization immediately when the current session matches", () => {
  assert.deepEqual(plan(link, session("fieldwork")), { action: "reuse_session", cleanUrl: "/" });
});

it("checks the organization again after Console returns, even with the cooldown cleared", () => {
  const launch = plan(link, session("other"));
  assert.equal(launch.action, "auto_sign_in");
  const returned = safeReturnTo(launch.returnTo, origin);
  for (const orgId of ["other", null]) {
    const result = plan(returned, session(orgId));
    assert.equal(result.action, "sign_in_required");
    assert.equal(result.reason, "organization_mismatch");
    assert.doesNotMatch(result.message ?? "", /store/);
  }
  assert.deepEqual(plan(returned, session("fieldwork")), { action: "reuse_session", cleanUrl: "/" });
});

it("keeps the store and page filters through manual retry without accumulating launch parameters", () => {
  const launch = plan(`/profiles?org_id=fieldwork&store_id=${storeId}&kind=known`, null);
  assert.equal(launch.action, "auto_sign_in");
  assert.equal(launch.storeId, storeId);
  const { pathname, search } = new URL(launch.returnTo, origin);
  const retry = consoleSignInReturnTo(pathname, search);
  assert.equal(retry, launch.returnTo);
  const mismatch = plan(retry, session("other"));
  assert.equal(mismatch.action, "sign_in_required");
  assert.equal(mismatch.storeId, storeId);
  assert.match(mismatch.message ?? "", /organization and store/);
  assert.deepEqual(plan(retry, session("fieldwork")), {
    action: "reuse_session",
    cleanUrl: "/profiles?kind=known",
  });
  assert.equal(withSignedOutParam(pathname, search), "/profiles?kind=known&signed_out=1");
});

it("offers manual recovery when no session arrives and honors existing pauses", () => {
  const launch = plan(link, null);
  assert.equal(launch.action, "auto_sign_in");
  const missing = plan(launch.returnTo, null);
  assert.equal(missing.action, "sign_in_required");
  assert.equal(missing.reason, "auth_error");
  for (const [suffix, reason] of [["", "cooldown"], ["&signed_out=1", "signed_out"], ["&error=cancelled", "auth_error"]]) {
    const paused = plan(link + suffix, null, false);
    assert.equal(paused.action, "sign_in_required");
    assert.equal(paused.reason, reason);
  }
});

it("leaves store-only and ordinary return addresses unchanged", () => {
  assert.equal(consoleSignInReturnTo("/sources", `?store_id=${storeId}&kind=http`), "/sources?kind=http");
  assert.equal(consoleSignInReturnTo("/debugger", "?event=purchase"), "/debugger?event=purchase");
});

it("returns to the configured Console app list for a new choice", () => {
  assert.equal(consoleAppsUrl("https://console.example/issuer"), "https://console.example/apps");
  assert.equal(consoleAppsUrl(undefined), null);
  assert.equal(consoleAppsUrl("invalid"), null);
});
