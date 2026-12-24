// Narrow re-export bridge used by Next.js Turbopack so Connections Studio bundles only
// @archwayai/connections-server's pure Node Console OIDC verifier and HTTP SSRF/UUID helpers,
// without pulling in server-only PostgreSQL migrations or ClickHouse SQL assets.
export {
  createConsoleOidcVerifier,
  createStaticOrgScopeAuthorizer,
  extractBearerToken,
  rejectDualCredentials,
  validateConsoleOidcConfig,
} from "../../../../packages/server/src/console-oidc.ts";
export {
  createPinnedLookup,
  isBlockedIpAddress,
  normalizeUuidLower,
  parseStrictCanonicalHttpsUrl,
} from "../../../../packages/server/src/console-http.ts";
