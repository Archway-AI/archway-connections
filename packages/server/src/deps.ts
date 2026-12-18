import type { CredentialSource, DestinationAdapter } from "@archwayai/connections-sdk";
import type { Db } from "./db/client.ts";
import type { Metrics } from "./metrics.ts";
import type { Notifier } from "./alerts.ts";
import type { IngressGuardConfig } from "./ingress-guard.ts";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyAdapter = DestinationAdapter<any>;

/** Everything the service needs from outside, in one place, so tests and the end-to-end run replace it. */
export type Deps = {
  db: Db;
  adapters: Record<string, AnyAdapter>;
  credentials: CredentialSource;
  fetch: typeof fetch;
  secretKey: string;
  /** Optional retired base64 32-byte keys accepted during zero-downtime rotation for unseal() and shopper inbox tokens. */
  previousSecretKeys?: string[];
  adminKey: string;
  cronSecret?: string;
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
  /** How old (or how far in the future) the signed timestamp of an engine webhook may be. Absent: 7 days. */
  engineReplayWindowMs?: number;
  /** Tests only: switches one rule of order attribution off, to show that the arrival-order tests notice (order-attribution.ts). */
  attributionBreak?: "copies" | "linking" | "keys" | "gated" | "untimed" | "closure" | "unguarded" | "reduced" | "bodies" | "overflow" | "projection" | "unreadable" | "ids" | "shapes" | "cartlimit" | "guardkeys" | "oneday" | "numbers" | "onename" | "throws" | "doublecorrect" | "aliases" | "placeholder";
  /** Tests only: runs in the transaction of the attribution step, after its refusals are written. The lock test puts a lock here to show that it deadlocks. */
  attributionAfterRefusals?: (tx: Deps) => Promise<void>;
  /** Where alerts go (dead letters, lag, breaker open). Absent: no alerts. */
  notifier?: Notifier;
  /** Optional CDP, Unified JourneyEngine, and In-App / Bell Inbox capability. Default false (routing-only Connections install). */
  cdpEnabled?: boolean;
  /** Explicit loopback fixtures. Never populated by HTTP requests or environment configuration. */
  warehouseLoopbackOrigin?: string;
  cohortLoopbackOrigin?: string;
  linksLoopbackOrigin?: string;
  /** Optional edge ingress volume & bot guardrail (bot UA dropping + deterministic event drop/sampling). */
  ingressGuard?: IngressGuardConfig;
};

export type ErasureSink = { name: string; erase(input: { workspaceId: string; personKeys: string[]; /** Ids of the events Postgres deleted, so a copy the person keys miss is still found. */ eventIds: string[] }): Promise<void> };

export const nowOf = (deps: Pick<Deps, "now">): Date => deps.now?.() ?? new Date();

/** Runs `fn` in one transaction: the Deps it receives talk to the transaction, so everything it writes commits together or not at all. */
export const inTransaction = <T>(deps: Deps, fn: (d: Deps) => Promise<T>): Promise<T> => deps.db.transaction((tx) => fn({ ...deps, db: tx as unknown as Db }));
