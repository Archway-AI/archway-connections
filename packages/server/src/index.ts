export { createApp, isAdminSurfacePath, isProbeSurfacePath } from "./app.ts";
export { depsFromEnv, numFromEnv, workerOptionsFromEnv } from "./config.ts";
export {
  createDb,
  currentRlsScope,
  /** @deprecated Read-only compatibility with the legacy system flag. */
  LEGACY_SYSTEM_SCOPE_GUC,
  /** @deprecated Read-only compatibility with the legacy workspace key. */
  LEGACY_WORKSPACE_ID_GUC,
  rlsScopeSql,
  runCdpMigrations,
  runMigrations,
  runWithSystemScope,
  runWithWorkspaceScope,
  splitSqlStatements,
  SYSTEM_SCOPE_GUC,
  withScopedClient,
  withSystemScope,
  withWorkspaceScope,
  WORKSPACE_ID_GUC,
} from "./db/client.ts";
export type { Db, DbTransactionConfig, DbTx, RlsScope, ScopedClientOptions } from "./db/client.ts";
export type { Deps, PgReadinessPool } from "./deps.ts";
export { hasDuplicateRawAuthorizationHeader, startConnectionsServer } from "./http-server.ts";
export type { StartConnectionsServerOptions, StartedConnectionsServer } from "./http-server.ts";
export {
  applyAdminResponseHeaders,
  applyAdminSecurityHeadersToResponse,
  computeInlineScriptCspHash,
  createPinnedLookup,
  DEFAULT_HEADERS_TIMEOUT_MS,
  DEFAULT_KEEP_ALIVE_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  hardenNodeHttpServer,
  isBlockedIpAddress,
  isCrossOriginBrowserMutation,
  normalizeUuidLower,
  parseStrictCanonicalHttpsUrl,
  PROBE_SECURITY_HEADERS,
  resolveServerTimeouts,
} from "./console-http.ts";
export type {
  CanonicalUrlOptions,
  HostResolver,
  NodeServerHardeningOptions,
  ResolvedAddress,
  ResolvedServerTimeouts,
} from "./console-http.ts";
export {
  APP_SLUG_RE,
  buildStoreScope,
  CONNECTIONS_CONSOLE_ACTOR_KINDS,
  CONNECTIONS_CONSOLE_ALLOWED_ROLES,
  CONNECTIONS_CONSOLE_ROLE_MAP,
  CONNECTIONS_STATIC_ADMIN_SECRET_ENV_KEYS,
  CONSOLE_ACTOR_KINDS,
  CONSOLE_APP_CATEGORIES,
  CONSOLE_APP_SCHEMA_ID,
  CONSOLE_ORG_ROLES,
  CONSOLE_STORE_SCOPES,
  createPinnedAppRegistry,
  ESTATE_ORG_APP_SLUGS,
  ESTATE_STORE_APP_SLUGS,
  parseStoreScope,
  resolveAppDeepLink,
  validateConsoleAppManifest,
} from "./console-app-manifest.ts";
export type {
  ConsoleActorKind,
  ConsoleAppAuthContract,
  ConsoleAppCategory,
  ConsoleAppConfigContract,
  ConsoleAppManifest,
  ConsoleAppSurfaces,
  ConsoleAppTier,
  ConsoleAppValidationIssue,
  ConsoleAppValidationResult,
  ConsoleOrgRole,
  ConsoleStoreScope,
  EstateOrgAppSlug,
  EstateStoreAppSlug,
  PinnedAppRegistry,
  ValidateManifestOptions,
} from "./console-app-manifest.ts";
export {
  assertUnambiguousAdminAuthMode,
  canAccessConnectionsWorkspace,
  CONFLICTING_ADMIN_CREDENTIAL_HEADERS,
  consoleOidcMode,
  createConnectionsConsoleOidcResolver,
  createConsoleOidcVerifier,
  createStaticOrgScopeAuthorizer,
  DEFAULT_CLOCK_TOLERANCE_SECONDS,
  DEFAULT_MAX_TOKEN_TTL_SECONDS,
  extractBearerToken,
  isConnectionsAdminDenial,
  JWKS_MAX_AGE_MS,
  JWKS_MAX_BYTES,
  JWKS_MAX_KEYS,
  JWKS_REFRESH_COOLDOWN_MS,
  JWKS_TIMEOUT_MS,
  mapConsoleRole,
  MAX_OIDC_TOKEN_BYTES,
  MIN_TOKEN_TTL_SECONDS,
  parseConsoleOrgGrantsJson,
  parseConsoleStoreBindingsJson,
  pinnedJwksFetch,
  rejectDualCredentials,
  S2S_HEADER_NONCE,
  S2S_HEADER_SIGNATURE,
  S2S_HEADER_TIMESTAMP,
  validateConsoleOidcConfig,
} from "./console-oidc.ts";
export type {
  ConnectionsAdminDenial,
  ConnectionsAdminPrincipal,
  ConnectionsAdminSessionResolver,
  ConnectionsAdminSessionResult,
  ConsoleJwksDocument,
  ConsoleOidcConfig,
  ConsoleOidcConfigResult,
  ConsoleOidcErrorCode,
  ConsoleOidcVerifier,
  ConsoleOidcVerifierOptions,
  ConsoleOrgScopeAuthorizer,
  ConsoleOrgScopeGrant,
  ConsoleOrgScopeLookup,
  ConsoleStoreBindingLookup,
  ConsoleStoreBindingResolver,
  EnvRecord,
  HeaderMap,
  HttpsTransport,
  OperatorPrincipal,
  ValidateConsoleOidcConfigOptions,
  VerifyConsoleOidcOptions,
  VerifyConsoleOidcResult,
} from "./console-oidc.ts";
export { canonicalJson, defaultRetlDriver, RetlColumnMappingSchema, RetlSafeError, RetlSyncInputSchema, runRetlSync } from "./retl/runner.ts";
export type { RetlQueryDriver, RetlRunOptions, RetlRunResult, RetlSyncRow } from "./retl/runner.ts";
export { runDueRetlSyncs } from "./retl/scheduler.ts";
export { validateReadOnlySql } from "@archwayai/connections-sdk";
export { evaluateIngressGuard, ingressGuardFromEnv, isBotUserAgent } from "./ingress-guard.ts";
export type { IngressGuardConfig, IngressGuardDecision } from "./ingress-guard.ts";
export { isDestinationFenced, parseShadowSinkUrl, resolveShadowFence, shadowFenceFromEnv } from "./shadow-fence.ts";
export type { ShadowFenceConfig } from "./shadow-fence.ts";
export { HttpCampaignsChannelActionPort } from "./cdp/campaigns-channel-port.ts";
export { newJourneyWorkerId, runJourneyWorkerCycle } from "./cdp/journey-worker.ts";
export { materializeWorkspaceCdp } from "./cdp/materializer.ts";
export { drain, runWorkerOnce, workerLoop } from "./worker.ts";
export { BigQueryWarehouseDriver, SnowflakeWarehouseDriver, DatabricksWarehouseDriver } from "./warehouses/drivers.ts";
export type { BigQueryWarehouseConfig, SnowflakeWarehouseConfig, DatabricksWarehouseConfig } from "./warehouses/drivers.ts";
export { sealWarehouseConnection, WarehouseAudienceExecutor } from "./warehouses/connections.ts";
export {
  applyWorkspaceConfig,
  applyWorkspaceConfigV1,
  classifyConfigV1ValidationError,
  ConfigExportSecretError,
  ConfigV1ApplyError,
  createConnectionsConfigAdapter,
  diffWorkspaceConfig,
  diffWorkspaceConfigV1,
  exportWorkspaceConfig,
  exportWorkspaceConfigV1,
  validateWorkspaceConfigForServer,
  validateWorkspaceConfigV1,
} from "./config-as-code.ts";
export type {
  ConfigAuditActor,
  ConfigV1DestructiveAuthorization,
  ConfigV1PlannedSnapshot,
  ConnectionsConfigAdapter,
  ConnectionsConfigApplyResult,
  ConnectionsConfigExportResult,
  ConnectionsConfigV1,
  ConnectionsConfigV1ApplyReceipt,
  ConnectionsConfigV1Diff,
  ConnectionsConfigV1ExportResult,
  ConnectionsConfigV1ValidationErrorCode,
  ServerConfigV1ValidationResult,
  ServerConfigValidationResult,
} from "./config-as-code.ts";
export {
  CANONICAL_BACKFILL_SOURCE_NAME,
  importCanonicalItems,
  MAX_CANONICAL_IMPORT_BODY_BYTES,
  MAX_CANONICAL_IMPORT_ERRORS,
  MAX_CANONICAL_IMPORT_RECORDS,
  parseCanonicalImportRequestBody,
} from "./canonical-import.ts";
export type {
  CanonicalImportError,
  CanonicalImportSummary,
  CanonicalInputItem,
  ImportCanonicalOptions,
  ParsedCanonicalRequestBody,
} from "./canonical-import.ts";
