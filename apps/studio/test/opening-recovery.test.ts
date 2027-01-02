import assert from "node:assert/strict";
import { it } from "node:test";
import { consoleSignInReturnTo, planConsoleLaunch } from "../src/lib/oidc-session.ts";
import { signInRecoveryHref } from "../src/lib/opening-recovery.ts";

const origin = "https://connections.example";
const storeId = "11111111-1111-4111-8111-111111111111";

function pause(path: string) {
  const href = signInRecoveryHref(new URL(path, origin));
  const page = new URL(href, origin);
  const plan = planConsoleLaunch({
    pathname: page.pathname,
    search: page.search,
    consoleSsoEnabled: true,
    activeSession: null,
    canAutoStart: () => assert.fail("Back to sign-in must wait for a manual choice"),
  });
  assert.equal(plan.action, "sign_in_required");
  assert.equal(plan.reason, "signed_out");
  return { page, plan };
}

it("retains an organization launch through the slow-opening escape and a manual return", () => {
  const { page } = pause("/?org_id=fieldwork");
  assert.equal(page.searchParams.get("org_id"), "fieldwork");
  const destination = new URL(consoleSignInReturnTo(page.pathname, page.search), origin);
  assert.equal(destination.searchParams.has("signed_out"), false);
  assert.equal(destination.searchParams.get("org_id"), "fieldwork");
  const result = planConsoleLaunch({
    pathname: destination.pathname,
    search: destination.search,
    consoleSsoEnabled: true,
    activeSession: {
      accessToken: "unused",
      expiresAt: 0,
      claims: { sub: null, orgId: "other", email: null },
      tenantId: null,
      storeId: null,
    },
    canAutoStart: () => assert.fail("A mismatch after manual recovery must not loop"),
  });
  assert.equal(result.action, "sign_in_required");
  assert.equal(result.reason, "organization_mismatch");
});

it("keeps the requested store and filtered page without accumulating parameters", () => {
  const { page, plan } = pause(`/debugger?event=Order+Placed&store_id=${storeId}&org_id=fieldwork`);
  assert.equal(plan.storeId, storeId);
  assert.equal(signInRecoveryHref(page), page.pathname + page.search);
  const destination = new URL(consoleSignInReturnTo(page.pathname, page.search), origin);
  assert.equal(destination.pathname, "/debugger");
  assert.equal(destination.searchParams.get("event"), "Order Placed");
  assert.equal(destination.searchParams.get("store_id"), storeId);
  assert.equal(destination.searchParams.get("org_id"), "fieldwork");
});

it("keeps a store-only selection available to the manual sign-in button", () => {
  const { page, plan } = pause(`/sources?store_id=${storeId}&kind=http`);
  assert.equal(plan.storeId, storeId);
  assert.equal(consoleSignInReturnTo(page.pathname, page.search), "/sources?kind=http");
});

it("keeps ordinary navigation local and clears temporary sign-in messages", () => {
  const { page } = pause("/profiles?kind=known&auth_error=1&error_description=Cancelled");
  assert.equal(page.pathname + page.search, "/profiles?kind=known&signed_out=1");
});
