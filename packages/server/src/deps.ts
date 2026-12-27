import type { HttpBatchProfile } from "./http-batch.ts";
import type { ClickHouseTarget } from "@archwayai/connections-destinations";
import type { CredentialSource, DestinationAdapter } from "@archwayai/connections-sdk";
import type {
  ConsoleOidcConfig,
  ConsoleOidcVerifier,
  ConsoleOidcVerifierOptions,
} from "./console-oidc.ts";
import type { Db } from "./db/client.ts";
import type { Metrics } from "./metrics.ts";
import type { Notifier } from "./alerts.ts";
import type { IngressGuardConfig } from "./ingress-guard.ts";
import type { ShadowFenceConfig } from "./shadow-fence.ts";
import type { ComplianceFanoutConfig } from "./compliance/vendor-erasure.ts";
import type { ActionLedgerBridge } from "./governance/action-ledger-bridge.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyAdapter = DestinationAdapter<any>;

export type PgReadinessPool = {
  connect: () => Promise<{
    query(q: string, p?: readonly unknown[]): Promise<unknown>;
    release(destroy?: boolean): void;
  }>;
};

/** Everything the service needs from outside, in one place, so tests and the end-to-end run replace it. */
export type Deps = {
  db: Db;
  /** Dedicated HTTP source IDs eligible for larger SDK batches with header authentication. */
  httpBatchProfiles?: ReadonlyMap<string, HttpBatchProfile>;
  /** Optional PG pool handle used by bounded single-flight `/readyz` checks (`BEGIN READ ONLY` + `statement_timeout`). */
  pool?: PgReadinessPool;
  /** Optional custom readiness probe overriding the default database check on `GET /readyz`. */
  readinessCheck?: () => Promise<boolean> | boolean;
  /** Optional bounded timeout in milliseconds for `GET /readyz` (default 1500ms, bounds 100..15000ms). */
  readinessTimeoutMs?: number;
  adapters: Record<string, AnyAdapter>;
  credentials: CredentialSource;
  fetch: typeof fetch;
  secretKey: string;
  /** Optional retired base64 32-byte keys accepted during zero-downtime rotation for unseal() and shopper inbox tokens. */
  previousSecretKeys?: string[];
  adminKey?: string;
  /** Optional least-privilege read-only bearer key accepted ONLY on `GET /admin/v1/workspaces/:ws/analytics/overview`. */
  reportKey?: string;
  /** Optional ClickHouse target used by read-only analytics overview queries (falls back to PostgreSQL when absent). */
  clickHouse?: ClickHouseTarget;
  /** Console OIDC config (cannot coexist with static `adminKey` or `consoleOidcVerifier`). */
  consoleOidc?: ConsoleOidcConfig;
  /** Optional Console OIDC verifier options (JWKS override, DNS resolver, DB binding resolver, org-scope authorizer). */
  consoleOidcOptions?: ConsoleOidcVerifierOptions;
  /** Pre-built Console OIDC verifier (cannot coexist with static `adminKey` or `consoleOidc`). */
  consoleOidcVerifier?: ConsoleOidcVerifier;
  cronSecret?: string;
  /** Verifies the public Shopify app's bridge calls. Absent: the /v1/host/shopify/shell routes are off. */
  shopifyShellSecret?: string;
  /** Trust reverse-proxy IP headers (`X-Forwarded-For` / `X-Real-IP`). Default false (fail closed against IP spoofing). */
  trustProxy?: boolean;
  /** Exact HTTP(S) origins allowed to read public collector responses. Empty disables CORS. */
  collectorOrigins?: string[];
  /** Clock override for tests. */
  now?: () => Date;
  random?: () => number;
  log?: (line: Record<string, unknown>) => void;
  /** Counters and histograms of this process. Absent in tests that do not look at them. */
  metrics?: Metrics;
  /** Stores that hold copies of events outside Postgres (ClickHouse). An erasure asks each one to delete the person's rows. */
  erasureSinks?: ErasureSink[];
  /** When true, `erasePerson` automatically executes parameterized DELETE statements on configured BigQuery, Snowflake, and Databricks sinks via `deps.credentials`. */
  autoWarehouseErasure?: boolean;
  /** How old (or how far in the future) the signed timestamp of an engine webhook may be. Absent: 7 days. */
  engineReplayWindowMs?: number;
  /** Tests only: switches one rule of order attribution off, to show that the arrival-order tests notice (order-attribution.ts). */
  attributionVariant?: "copies" | "linking" | "keys" | "gated" | "untimed" | "closure" | "unguarded" | "reduced" | "bodies" | "overflow" | "projection" | "unreadable" | "ids" | "shapes" | "cartlimit" | "guardkeys" | "oneday" | "numbers" | "onename" | "throws" | "doublecorrect" | "aliases" | "placeholder" | "later";
  /** Tests only: runs in the transaction of the attribution step, after its refusals are written. The lock test puts a lock here to show that it deadlocks. */
  attributionAfterRefusals?: (tx: Deps) => Promise<void>;
  /** Where alerts go (dead letters, lag, breaker open). Absent: no alerts. */
  notifier?: Notifier;
  /** Opt into read-only workspace MCP over HTTP with the caller's Console OIDC grant. */
  workspaceMcpEnabled?: boolean;
  /** Which Console operators can approve or reject another person's warehouse sync draft. */
  retlDraftReviewers?: "operators" | "owners";
  /** Optional CDP, Unified JourneyEngine, and In-App / Bell Inbox capability. Default false (routing-only Connections install). */
  cdpEnabled?: boolean;
  /**
   * Real-time audiences (cdp/realtime-evaluator.ts): after an ingest or profile write commits, the profiles it touched are
   * evaluated against the eligible audiences at once. Absent: off. Needs `cdpEnabled`. The batch materializer stays the
   * authority and reconciles anything this path skips. `emitCohortEvents` queues and delivers `audience_entered` /
   * `audience_exited` events, as the batch does under CDP_EMIT_COHORT_EVENTS.
   */
  cdpRealtime?: { readonly emitCohortEvents: boolean };
  /**
   * Build CDP profiles from the public Shopify app's stores too. Default false; enabled when `CONNECTIONS_CDP_ENABLED=1`
   * and `CONNECTIONS_SHOPIFY_APP_PROFILES=1` (or set directly in dependencies). See "Profiles" in docs/shopify-app-bridge.md.
   */
  shopifyAppProfiles?: boolean;
  /** Deployment-owned hostname reserved for shared short links. */
  linksSharedHost?: string;
  /** Explicit loopback fixtures. Never populated by HTTP requests or environment configuration. */
  warehouseLoopbackOrigin?: string;
  /** Only the isolated test harness binds a subscription receiver. */
  klaviyoSubscriptionTest?: { readonly workspaceId: string; readonly origin: string };
  cohortLoopbackOrigin?: string;
  linksLoopbackOrigin?: string;
  /** Write a `delivery_log` row when routing records a `skipped` delivery. Default true. `blocked_consent` rows are always logged. */
  logSkippedDeliveries?: boolean;
  /** Optional edge ingress volume & bot guardrail (bot UA dropping + deterministic event drop/sampling). */
  ingressGuard?: IngressGuardConfig;
  /** Optional global shadow-soak fence (CONNECTIONS_DRY_RUN_ALL / CONNECTIONS_SHADOW_SINK_URL). */
  shadowFence?: ShadowFenceConfig;
  /** Optional host-configured downstream erasure fan-out targets (Klaviyo, HubSpot, cross-wedge webhooks). */
  complianceFanout?: ComplianceFanoutConfig;
  /** Optional HTTPS Console origins permitted to frame Connections Studio in embed mode. */
  studioFrameAncestors?: readonly string[];
  /** Optional Action Ledger v2 bridge override (defaults to env-configured bridge in mountGovernanceRoutes). */
  actionLedgerBridge?: ActionLedgerBridge;
  /** Optional host-registered WASM binaries referenced by SHA-256 in per-destination `archway.transform/1` pipelines. */
  transformWasmModules?: Iterable<Uint8Array>;
};

export type ErasureSink = {
  name: string;
  erase(input: { workspaceId: string; personKeys: string[]; /** Ids of the events Postgres deleted, so a copy the person keys miss is still found. */ eventIds: string[]; /** Provenance-bound warehouse insert_ids (`sha256(ws:source:event_id:trust)`) for rows deleted in Postgres. */ insertIds?: string[]; /** Provenance-bound warehouse insert_ids (`sha256(ws:source:event_id:trust)`) for authenticated server rows (`trust >= 2`) deleted in Postgres. */ serverInsertIds?: string[]; /** Full set of person keys (non-browser + erased browser `iid:` keys) permitted on rows matched by explicit event/insert IDs under `keepOtherPeople`. */ allowedPersonKeys?: string[]; /** Optional upper bound on `trust` for explicit event/insert ID matches (e.g. `1` for browser sweeps). */ maxEventTrust?: number; /** Orders to erase by number: the copy may still hold events Postgres has pruned. */ orderIds?: string[]; /** Person keys match only events received by then, so a later event of the same person stays. */ receivedBefore?: Date; /** For a browser that several people use: an instance id or an event id alone does not take a row that names someone else. */ keepOtherPeople?: boolean }): Promise<void>;
  /** Removes every row of a workspace. A sink without it blocks a workspace erasure. */
  eraseWorkspace?(workspaceId: string): Promise<void>;
};

export function parseDraftReviewers(value = "operators"): NonNullable<Deps["retlDraftReviewers"]> {
  if (value === "operators" || value === "owners") return value;
  throw new Error("CONNECTIONS_RETL_DRAFT_REVIEWERS must be operators or owners");
}

export const nowOf = (deps: Pick<Deps, "now">): Date => deps.now?.() ?? new Date();

/** Runs `fn` in one transaction: the Deps it receives talk to the transaction, so everything it writes commits together or not at all. */
export const inTransaction = <T>(deps: Deps, fn: (d: Deps) => Promise<T>): Promise<T> => deps.db.transaction((tx) => fn({ ...deps, db: tx as unknown as Db }));
