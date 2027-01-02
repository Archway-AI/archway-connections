import { parseConsoleLaunchHint, withSignedOutParam } from "./oidc-session.ts";
import { safeReturnTo } from "./oidc-sso.ts";

/** Pause automatic entry on the current Studio page. This link does not sign the user out. */
export function signInRecoveryHref({ pathname, search, origin }: Pick<Location, "pathname" | "search" | "origin">): string {
  const paused = safeReturnTo(withSignedOutParam(pathname, search), origin);
  if (paused === "/") return "/?signed_out=1";

  // Actual sign-out drops the destination. A manual retry still needs the original selection.
  const hint = parseConsoleLaunchHint(search);
  const page = new URL(paused, origin);
  if (hint.orgId) page.searchParams.set("org_id", hint.orgId);
  if (hint.storeId) page.searchParams.set("store_id", hint.storeId);
  return page.pathname + page.search;
}
