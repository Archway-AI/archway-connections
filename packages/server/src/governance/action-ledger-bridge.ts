// The bridge from Connections to Action Ledger v2: a governed mutation is proposed, approved by a single-use warrant, run, and settled into a receipt that anyone can verify offline.
//
// One function, `govern`, wraps every mutation that a person or an agent asks for. The mode decides what a refusal of the ledger does:
//   off        the mutation runs. Nothing is sent.
//   advisory   the proposal, the warrant and the settlement are sent, and a ledger that is down or says no adds a warning. The mutation runs.
//   enforced   the ledger must accept the proposal. A high-risk mutation, and any mutation that the ledger did not approve outright, needs a warrant that the ledger redeems once.
//              The ledger down, a missing warrant, a used warrant or a rejected proposal refuses the mutation before it runs. Its outcome is settled: succeeded, failed or outcome_unknown.
//
// Zero dependencies: `fetch`, `node:crypto` and zod. The ledger's origin is https only; a plain-http loopback origin is accepted only when a caller passes it as `loopbackOrigin` (tests),
// never from the environment. Every call carries `x-archway-version`, ends after 10 seconds and follows no redirect. No error path returns the body of the ledger's answer or a token:
// errors carry a code, and every message passes through a scrubber of the ledger token and the warrant.
// No person's data enters a proposal or a receipt: the request is parsed at the boundary, and a summary or impact preview that holds an email, a phone number, a key named for
// personal data or a raw secret is refused before anything is sent.
import { createHash, createPublicKey, verify as verifySignature } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { canonicalJsonV1, CONFIG_V1_REVISION_PATTERN, isBlockedHostname, makeScrubber, scanRawSecretsInText } from "@archwayai/connections-sdk";
import { z } from "zod";

export const ACTION_LEDGER_API_VERSION = "2026-12-12";
/** The header that carries the warrant of a governed mutation. */
export const WARRANT_HEADER = "x-archway-warrant";
const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_REPLY_BYTES = 64 * 1024;

export const GOVERNED_ACTION_TYPES = [
  "connections.config.apply",
  "connections.tracking_plan.put",
  "connections.profile.split",
  "connections.segment.handoff",
  "connections.audience_sync.activate",
  "connections.journey.go_live",
] as const;
export type GovernedActionType = (typeof GOVERNED_ACTION_TYPES)[number];
export type ActionLedgerMode = "off" | "advisory" | "enforced";
export type SettledOutcome = "succeeded" | "failed" | "outcome_unknown";

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The request, parsed at the boundary.

/** Keys that name personal data, compared in lower case with `-` read as `_`. */
const PII_KEYS = new Set([
  "email", "email_address", "e_mail", "user_email", "phone", "phone_number", "user_phone", "mobile", "mobile_phone",
  "first_name", "last_name", "full_name", "name_first", "name_last", "customer_name",
  "address", "address1", "address2", "street", "street_address", "postal_code", "zip", "zip_code",
  "birthdate", "birth_date", "date_of_birth", "dob", "ip", "ip_address", "ssn",
]);
const EMAIL_LIKE = /[^\s@<>"']+@[^\s@<>"']+\.[^\s@<>"']+/;
const UUID_EMBEDDED = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
/** A run of digits with phone punctuation. A date (`2026-12-12`, 8 digits), UUID, or time (colons) never makes one of 10 to 15 digits. */
const PHONE_RUN = /\+?\(?\d[\d ().-]{6,}\d/g;
const looksLikePhone = (s: string): boolean => [...s.replace(UUID_EMBEDDED, "").matchAll(PHONE_RUN)].some(([run]) => {
  const digits = run.replace(/[^0-9]/g, "").length;
  return digits >= 10 && digits <= 15;
});
const MAX_PREVIEW_DEPTH = 8;
const MAX_PREVIEW_NODES = 200;
const MAX_PREVIEW_STRING = 512;
const MAX_PREVIEW_BYTES = 16 * 1024;

export type PreviewProblem = { path: string; code: "pii_key" | "pii_value" | "raw_secret" | "too_deep" | "too_large" | "unsupported_value" };

/** The first thing in a value that must not reach the ledger, or undefined. Values are never echoed: a problem names a path and a code. */
export function previewProblem(value: unknown, path = "impact_preview"): PreviewProblem | undefined {
  let nodes = 0;
  const walk = (v: unknown, at: string, depth: number): PreviewProblem | undefined => {
    if (++nodes > MAX_PREVIEW_NODES) return { path: at, code: "too_large" };
    if (depth > MAX_PREVIEW_DEPTH) return { path: at, code: "too_deep" };
    if (v === null || typeof v === "boolean") return undefined;
    if (typeof v === "number") return Number.isFinite(v) ? undefined : { path: at, code: "unsupported_value" };
    if (typeof v === "string") {
      if (v.length > MAX_PREVIEW_STRING) return { path: at, code: "too_large" };
      if (EMAIL_LIKE.test(v) || looksLikePhone(v)) return { path: at, code: "pii_value" };
      if (scanRawSecretsInText(v) !== null) return { path: at, code: "raw_secret" };
      return undefined;
    }
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) {
        const p = walk(v[i], `${at}.${i}`, depth + 1);
        if (p) return p;
      }
      return undefined;
    }
    if (typeof v === "object") {
      for (const [k, child] of Object.entries(v as Record<string, unknown>)) {
        const key = `${at}.${k}`;
        if (PII_KEYS.has(k.toLowerCase().replaceAll("-", "_"))) return { path: `${at}.<redacted_key>`, code: "pii_key" };
        if (EMAIL_LIKE.test(k) || looksLikePhone(k)) return { path: `${at}.<redacted_key>`, code: "pii_value" };
        if (scanRawSecretsInText(k) !== null) return { path: `${at}.<redacted_key>`, code: "raw_secret" };
        const p = walk(child, key, depth + 1);
        if (p) return p;
      }
      return undefined;
    }
    return { path: at, code: "unsupported_value" };
  };
  const found = walk(value, path, 0);
  if (found) return found;
  return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8") > MAX_PREVIEW_BYTES ? { path, code: "too_large" } : undefined;
}

const ActorId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/, "an opaque id: letters, digits, `_`, `.`, `:` and `-`, never an email");
const IdempotencyKey = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/, "8 to 128 characters: letters, digits, `_`, `.`, `:` and `-`");

const ConfigReview = z.strictObject({
  expected_revision: z.string().regex(CONFIG_V1_REVISION_PATTERN),
  plan_hash: z.string().regex(CONFIG_V1_REVISION_PATTERN),
  request_sha256: z.string().regex(/^[0-9a-f]{64}$/),
});
const ConfigApproval = z.object({
  approver: z.object({ kind: z.literal("person"), id: z.string().regex(/^console:[A-Za-z0-9._:-]{1,120}$/) }),
  request_sha256: ConfigReview.shape.request_sha256,
});

export const GovernedMutationRequestSchema = z
  .strictObject({
    workspaceId: z.uuid(),
    actorKind: z.enum(["person", "agent"]),
    actorId: ActorId,
    actionType: z.enum(GOVERNED_ACTION_TYPES),
    idempotencyKey: IdempotencyKey,
    riskTier: z.enum(["medium", "high"]),
    summary: z.string().trim().min(1).max(280),
    impactPreview: z.record(z.string().min(1).max(64), z.unknown()),
    configReview: ConfigReview.optional(),
  })
  .superRefine((r, ctx) => {
    for (const [value, path] of [[r.summary, "summary"], [r.impactPreview, "impactPreview"]] as const) {
      const problem = previewProblem(value, path);
      if (problem) ctx.addIssue({ code: "custom", path: problem.path.split("."), message: problem.code });
    }
  });
export type GovernedMutationRequest = z.output<typeof GovernedMutationRequestSchema>;

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Configuration.

export type ActionLedgerConfig =
  | { readonly mode: "off" }
  | {
      readonly mode: "advisory" | "enforced";
      /** The ledger's https origin. */
      readonly origin: string;
      /** The bearer token of this Connections install at the ledger. */
      readonly token?: string;
      /** The ledger's Ed25519 receipt key. Required in enforced mode: a receipt that cannot be verified is not a receipt. */
      readonly receiptPublicKey?: KeyObject;
      readonly timeoutMs?: number;
      readonly independentConfigReview?: boolean;
    };

export class ActionLedgerConfigError extends Error {
  constructor(message: string) { super(message); this.name = "ActionLedgerConfigError"; }
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** The origin of a ledger URL: https and public, or plain http on a loopback host when the caller allows it (tests). Throws ActionLedgerConfigError. */
export function ledgerOrigin(raw: string, o: { allowLoopback?: boolean } = {}): string {
  let url: URL;
  try { url = new URL(raw); } catch { throw new ActionLedgerConfigError("the Action Ledger URL is not a URL"); }
  if (url.username || url.password) throw new ActionLedgerConfigError("the Action Ledger URL must not carry credentials");
  if ((url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) throw new ActionLedgerConfigError("the Action Ledger URL must be an origin, with no path, query or fragment");
  const loopback = LOOPBACK_HOSTS.has(url.hostname.toLowerCase());
  if (o.allowLoopback && loopback && (url.protocol === "http:" || url.protocol === "https:")) return url.origin;
  if (url.protocol !== "https:") throw new ActionLedgerConfigError("the Action Ledger URL must use https");
  if (loopback || isBlockedHostname(url.hostname)) throw new ActionLedgerConfigError("the Action Ledger URL must name a public host");
  return url.origin;
}

/** An Ed25519 public key from PEM, or from base64 DER (SubjectPublicKeyInfo). Throws ActionLedgerConfigError. */
export function receiptKeyFrom(raw: string): KeyObject {
  let key: KeyObject;
  try {
    const text = raw.trim();
    key = text.startsWith("-----BEGIN") ? createPublicKey(text) : createPublicKey({ key: Buffer.from(text, "base64"), format: "der", type: "spki" });
  } catch {
    throw new ActionLedgerConfigError("the Action Ledger receipt key is not a public key");
  }
  if (key.asymmetricKeyType !== "ed25519") throw new ActionLedgerConfigError("the Action Ledger receipt key must be Ed25519");
  return key;
}

/**
 * The configuration in the environment. `CONNECTIONS_ACTION_LEDGER_MODE` is off, advisory or enforced (absent: off). Any other value, a missing URL, or enforced mode without a
 * receipt key throws: a misconfigured governance setting stops the process instead of running ungoverned.
 */
export function actionLedgerConfigFromEnv(env: Readonly<Record<string, string | undefined>>): ActionLedgerConfig {
  const mode = (env.CONNECTIONS_ACTION_LEDGER_MODE ?? "off").trim().toLowerCase();
  const review = env.CONNECTIONS_ACTION_LEDGER_CONFIG_REVIEW?.trim() || "off";
  if (review !== "off" && review !== "independent") throw new ActionLedgerConfigError("CONNECTIONS_ACTION_LEDGER_CONFIG_REVIEW must be off or independent");
  if (review === "independent" && mode !== "enforced") throw new ActionLedgerConfigError("independent config review needs enforced mode");
  if (mode === "off" || mode === "") return { mode: "off" };
  if (mode !== "advisory" && mode !== "enforced") throw new ActionLedgerConfigError("CONNECTIONS_ACTION_LEDGER_MODE must be off, advisory or enforced");
  const url = env.CONNECTIONS_ACTION_LEDGER_URL?.trim();
  if (!url) throw new ActionLedgerConfigError(`CONNECTIONS_ACTION_LEDGER_URL is required in ${mode} mode`);
  const keyText = env.CONNECTIONS_ACTION_LEDGER_RECEIPT_PUBLIC_KEY?.trim();
  if (mode === "enforced" && !keyText) throw new ActionLedgerConfigError("CONNECTIONS_ACTION_LEDGER_RECEIPT_PUBLIC_KEY is required in enforced mode");
  const token = env.CONNECTIONS_ACTION_LEDGER_TOKEN?.trim();
  return { mode, ...(review === "independent" && { independentConfigReview: true }), origin: ledgerOrigin(url), ...(token ? { token } : {}), ...(keyText ? { receiptPublicKey: receiptKeyFrom(keyText) } : {}) };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Receipts.

export const RECEIPT_VERSION = "action-ledger.receipt.v2";
const ReceiptSchema = z.strictObject({
  version: z.literal(RECEIPT_VERSION),
  action_id: z.string().min(1).max(128),
  workspace_id: z.string().min(1).max(128),
  action_type: z.string().min(1).max(128),
  idempotency_key: z.string().min(1).max(128),
  outcome: z.enum(["succeeded", "failed", "outcome_unknown"]),
  warrant_id: z.string().min(1).max(128).nullable(),
  settled_at: z.iso.datetime({ offset: true }),
  key_id: z.string().min(1).max(128),
  signature: z.string().min(1).max(512),
});
export type ActionReceipt = z.output<typeof ReceiptSchema>;

/** The bytes the ledger signs: the canonical JSON of the receipt without its signature. */
export const receiptSigningBytes = (receipt: Omit<ActionReceipt, "signature">): Buffer => {
  const { version, action_id, workspace_id, action_type, idempotency_key, outcome, warrant_id, settled_at, key_id } = receipt;
  return Buffer.from(canonicalJsonV1({ version, action_id, workspace_id, action_type, idempotency_key, outcome, warrant_id, settled_at, key_id }), "utf8");
};

/** True when the receipt carries a valid Ed25519 signature of the key. Offline: no call to the ledger. */
export function verifyActionReceipt(receipt: ActionReceipt, publicKey: KeyObject): boolean {
  try {
    return verifySignature(null, receiptSigningBytes(receipt), publicKey, Buffer.from(receipt.signature, "base64url"));
  } catch {
    return false;
  }
}

export type StoredReceipt = {
  readonly workspaceId: string;
  readonly actionId: string;
  readonly actionType: GovernedActionType;
  readonly outcome: SettledOutcome;
  /** settled: the ledger returned a receipt. unsettled: the mutation ran and the settlement did not reach the ledger. */
  readonly state: "settled" | "unsettled";
  /** The ledger's receipt, when it returned one. */
  readonly receipt: ActionReceipt | null;
  /** The receipt's signature was checked against the configured key and holds. */
  readonly verified: boolean;
  readonly recordedAt: string;
};

/** Where receipts are kept. The default keeps them in memory; a durable store needs a table, which Wave 3B integration adds. */
export type ReceiptStore = {
  put(receipt: StoredReceipt): Promise<void>;
  get(workspaceId: string, actionId: string): Promise<StoredReceipt | undefined>;
};

/** Keeps the latest `capacity` receipts in memory, oldest out first. */
export function memoryReceiptStore(capacity = 1000): ReceiptStore & { readonly size: number } {
  const rows = new Map<string, StoredReceipt>();
  return {
    async put(r) {
      const key = `${r.workspaceId}|${r.actionId}`;
      rows.delete(key);
      rows.set(key, r);
      while (rows.size > capacity) rows.delete(rows.keys().next().value!);
    },
    async get(workspaceId, actionId) { return rows.get(`${workspaceId}|${actionId}`); },
    get size() { return rows.size; },
  };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------
// The ledger's HTTP API.

type LedgerReply<T> = { ok: true; body: T } | { ok: false; kind: "unavailable" | "refused"; status: number | null; code: string };

const ProposalReply = z.object({
  action_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/),
  status: z.enum(["approved", "pending_approval", "rejected"]),
  decision_card_url: z.string().max(2048).optional(),
});
const RedeemReply = z.object({
  warrant_id: z.string().min(1).max(128),
  action_id: z.string().min(1).max(128),
  config_review: z.unknown().optional(),
});
const SettleReply = z.object({ receipt: z.unknown() });
const AttentionReply = z.object({
  pending_count: z.number().int().min(0),
  action_types: z.array(z.string().regex(/^[a-z0-9_.]{1,128}$/)).max(100).default([]),
});

const ERROR_CODE = /^[a-z][a-z0-9_]{0,63}$/;

export type Proposal = {
  readonly actionId: string;
  readonly status: "approved" | "pending_approval" | "rejected";
  /** The Decision Card of the action at the ledger. Always on the ledger's own origin. */
  readonly decisionCardUrl: string;
  /** A warrant must come with the mutation (enforced mode). */
  readonly requiresWarrant: boolean;
};

export type GovernanceRefusal = {
  readonly status: "refused";
  readonly code: "ledger_unavailable" | "proposal_invalid" | "proposal_rejected" | "warrant_required" | "warrant_invalid" | "warrant_already_redeemed" | "independent_review_required";
  /** The HTTP status that a route answers with. */
  readonly httpStatus: 403 | 409 | 422 | 428 | 503;
  readonly actionId: string | null;
  readonly decisionCardUrl: string | null;
};

export type GovernedOutcome<T> =
  | GovernanceRefusal
  | {
      readonly status: "executed";
      readonly mode: ActionLedgerMode;
      readonly outcome: SettledOutcome;
      /** The mutation's value, when it succeeded. */
      readonly result?: T;
      /** What the mutation threw, when it failed or its outcome is unknown. */
      readonly error?: unknown;
      readonly actionId: string | null;
      readonly receipt: StoredReceipt | null;
      /** What advisory mode let pass, and a settlement that did not reach the ledger. Codes only. */
      readonly warnings: readonly string[];
    };

export type ProposeResult =
  | { readonly status: "off" }
  | { readonly status: "proposed"; readonly proposal: Proposal }
  | { readonly status: "unproposed"; readonly code: "ledger_unavailable" | "proposal_invalid"; readonly httpStatus: 422 | 503; readonly advisory: boolean };

export type AttentionSummary = {
  readonly mode: ActionLedgerMode;
  readonly ledger: "off" | "ok" | "unavailable";
  readonly pendingCount: number | null;
  readonly actionTypes: readonly string[];
};

/** Thrown by a mutation whose effect cannot be known (its answer was lost after it may have committed). The bridge settles it as outcome_unknown. */
export class OutcomeUnknownError extends Error {
  readonly reason: unknown;
  constructor(reason?: unknown) { super("the outcome of the governed mutation is unknown"); this.name = "OutcomeUnknownError"; this.reason = reason; }
}

export type ActionLedgerBridge = {
  readonly mode: ActionLedgerMode;
  readonly receipts: ReceiptStore;
  readonly independentConfigReview?: boolean;
  /** Proposes a mutation without running it, for a Decision Card. */
  propose(request: GovernedMutationRequest): Promise<ProposeResult>;
  /** Proposes, redeems the warrant, runs `execute` and settles its outcome, as the mode says. */
  govern<T>(request: GovernedMutationRequest, warrantToken: string | undefined, execute: () => Promise<T>): Promise<GovernedOutcome<T>>;
  /** The pending approvals of a workspace, for the Console attention inbox. */
  attention(workspaceId: string): Promise<AttentionSummary>;
};

export type BridgeOptions = {
  readonly fetch?: typeof fetch;
  readonly log?: (line: Record<string, unknown>) => void;
  readonly now?: () => Date;
  readonly receipts?: ReceiptStore;
  /** Tests only: a plain-http loopback origin that replaces the configured one. Never read from the environment or a request. */
  readonly loopbackOrigin?: string;
};

const sha = (s: string): string => createHash("sha256").update(s, "utf8").digest("hex");

export function createActionLedgerBridge(config: ActionLedgerConfig, o: BridgeOptions = {}): ActionLedgerBridge {
  const receipts = o.receipts ?? memoryReceiptStore();
  const now = () => o.now?.() ?? new Date();
  if (config.mode === "off") {
    return {
      mode: "off", receipts,
      async propose() { return { status: "off" }; },
      async govern(_request, _warrant, execute) {
        const run = await runMutation(execute);
        return { status: "executed", mode: "off", ...run, actionId: null, receipt: null, warnings: [] };
      },
      async attention() { return { mode: "off", ledger: "off", pendingCount: null, actionTypes: [] }; },
    };
  }
  const { mode, token, receiptPublicKey, independentConfigReview } = config;
  if (independentConfigReview && mode !== "enforced") throw new ActionLedgerConfigError("independent config review needs enforced mode");
  if (mode === "enforced" && !receiptPublicKey) throw new ActionLedgerConfigError("enforced mode needs the ledger's receipt key");
  const origin = o.loopbackOrigin !== undefined ? ledgerOrigin(o.loopbackOrigin, { allowLoopback: true }) : ledgerOrigin(config.origin);
  const doFetch = o.fetch ?? globalThis.fetch;
  const timeoutMs = Math.min(Math.max(config.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1), DEFAULT_TIMEOUT_MS);
  const log = (line: Record<string, unknown>) => o.log?.({ component: "action_ledger", mode, ...line });

  async function call<T>(method: "GET" | "POST", path: string, schema: z.ZodType<T>, body: unknown, secrets: readonly (string | undefined)[], idempotencyKey?: string): Promise<LedgerReply<T>> {
    const scrub = makeScrubber([token, ...secrets]);
    try {
      const res = await doFetch(new URL(path, origin), {
        method, redirect: "error", signal: AbortSignal.timeout(timeoutMs),
        headers: {
          accept: "application/json", "x-archway-version": ACTION_LEDGER_API_VERSION,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(idempotencyKey ? { "idempotency-key": idempotencyKey } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      const text = await res.text();
      if (Buffer.byteLength(text, "utf8") > MAX_REPLY_BYTES) return { ok: false, kind: "unavailable", status: res.status, code: "reply_too_large" };
      let json: unknown;
      try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
      if (res.status >= 500 || res.status === 429 || res.status === 408) return { ok: false, kind: "unavailable", status: res.status, code: `http_${res.status}` };
      if (res.status < 200 || res.status >= 300) {
        const given = (json as { error?: unknown } | undefined)?.error;
        return { ok: false, kind: "refused", status: res.status, code: typeof given === "string" && ERROR_CODE.test(given) ? given : `http_${res.status}` };
      }
      const parsed = schema.safeParse(json);
      return parsed.success ? { ok: true, body: parsed.data } : { ok: false, kind: "unavailable", status: res.status, code: "invalid_reply" };
    } catch (error) {
      const name = error instanceof Error ? error.name : "Error";
      log({ level: "warn", msg: "action ledger call failed", path: path.split("?")[0], error: scrub(error instanceof Error ? error.message : String(error)).slice(0, 200), name });
      return { ok: false, kind: "unavailable", status: null, code: name === "TimeoutError" ? "timeout" : "network_error" };
    }
  }

  /** The Decision Card: the ledger's link when it is on the ledger's own origin, else the ledger's action page. */
  const cardOf = (actionId: string, given: string | undefined): string => {
    if (given) {
      try { if (new URL(given).origin === origin) return new URL(given).toString(); } catch { /* the ledger's action page */ }
    }
    return new URL(`/actions/${encodeURIComponent(actionId)}`, origin).toString();
  };

  async function proposeAtLedger(r: GovernedMutationRequest): Promise<LedgerReply<Proposal>> {
    const reply = await call("POST", "/v1/actions/propose", ProposalReply, {
      source: "archway-connections",
      workspace_id: r.workspaceId,
      actor: { kind: r.actorKind, id: r.actorId },
      action_type: r.actionType,
      idempotency_key: r.idempotencyKey,
      risk_tier: r.riskTier,
      ...(r.configReview && { config_review: r.configReview }),
      // What <ImpactPreview /> renders: a headline, the risk and the preview's fields as label and value, in the order given.
      impact: {
        headline: r.summary, risk_tier: r.riskTier, action_type: r.actionType,
        items: Object.entries(r.impactPreview).map(([label, value]) => ({ label, value })),
      },
    }, [], r.idempotencyKey);
    if (!reply.ok) return reply;
    const p = reply.body;
    return { ok: true, body: { actionId: p.action_id, status: p.status, decisionCardUrl: cardOf(p.action_id, p.decision_card_url), requiresWarrant: r.riskTier === "high" || p.status !== "approved" } };
  }

  async function settle(r: GovernedMutationRequest, actionId: string, warrantId: string | null, outcome: SettledOutcome, warrantToken: string | undefined): Promise<{ stored: StoredReceipt; warning?: string }> {
    const settlementKey = r.configReview && warrantId ? `${r.idempotencyKey}:settle:${sha(warrantId).slice(0, 16)}` : `${r.idempotencyKey}:settle`;
    const reply = await call("POST", `/v1/actions/${encodeURIComponent(actionId)}/settle`, SettleReply, {
      workspace_id: r.workspaceId, action_type: r.actionType, idempotency_key: r.idempotencyKey, warrant_id: warrantId, outcome, settled_at: now().toISOString(),
    }, [warrantToken], settlementKey);
    const base = { workspaceId: r.workspaceId, actionId, actionType: r.actionType, outcome, recordedAt: now().toISOString() };
    if (!reply.ok) {
      const stored: StoredReceipt = { ...base, state: "unsettled", receipt: null, verified: false };
      await receipts.put(stored);
      return { stored, warning: "settlement_unsent" };
    }
    const parsed = ReceiptSchema.safeParse(reply.body.receipt);
    // A receipt must be the receipt of this action and outcome: a ledger cannot hand back another action's receipt.
    const receipt = parsed.success && parsed.data.action_id === actionId && parsed.data.workspace_id === r.workspaceId && parsed.data.outcome === outcome
      && parsed.data.idempotency_key === r.idempotencyKey && parsed.data.action_type === r.actionType && parsed.data.warrant_id === warrantId ? parsed.data : null;
    const verified = receipt !== null && receiptPublicKey !== undefined && verifyActionReceipt(receipt, receiptPublicKey);
    const stored: StoredReceipt = { ...base, state: "settled", receipt, verified };
    await receipts.put(stored);
    return { stored, ...(receipt === null ? { warning: "receipt_invalid" } : !verified ? { warning: "receipt_unverified" } : {}) };
  }

  const refuse = (code: GovernanceRefusal["code"], httpStatus: GovernanceRefusal["httpStatus"], proposal?: Proposal): GovernanceRefusal => {
    log({ level: "info", msg: "governed mutation refused", code, ...(proposal ? { action_id: proposal.actionId } : {}) });
    return { status: "refused", code, httpStatus, actionId: proposal?.actionId ?? null, decisionCardUrl: proposal?.decisionCardUrl ?? null };
  };

  return {
    mode, receipts, independentConfigReview,

    async propose(r) {
      const reply = await proposeAtLedger(r);
      if (reply.ok) return { status: "proposed", proposal: reply.body };
      return reply.kind === "unavailable"
        ? { status: "unproposed", code: "ledger_unavailable", httpStatus: 503, advisory: mode === "advisory" }
        : { status: "unproposed", code: "proposal_invalid", httpStatus: 422, advisory: mode === "advisory" };
    },

    async govern(r, warrantToken, execute) {
      const warnings: string[] = [];
      const enforced = mode === "enforced";
      const requireReview = independentConfigReview && r.actionType === "connections.config.apply" && r.riskTier === "high";
      if (requireReview && (!r.configReview || r.actorKind !== "person")) return refuse("independent_review_required", 403);
      const proposed = await proposeAtLedger(r);
      if (!proposed.ok) {
        const code = proposed.kind === "unavailable" ? "ledger_unavailable" : "proposal_invalid";
        if (enforced) return refuse(code, proposed.kind === "unavailable" ? 503 : 422);
        warnings.push(code);
        log({ level: "warn", msg: "governed mutation ran without a proposal", code });
      }
      const proposal = proposed.ok ? proposed.body : undefined;
      if (proposal?.status === "rejected") {
        if (enforced) return refuse("proposal_rejected", 403, proposal);
        warnings.push("proposal_rejected");
      }

      let warrantId: string | null = null;
      if (proposal && (proposal.requiresWarrant || warrantToken !== undefined)) {
        if (warrantToken === undefined) {
          if (enforced) return refuse("warrant_required", 428, proposal);
          warnings.push("warrant_required");
        } else {
          const redeemed = await call("POST", "/v1/warrants/redeem", RedeemReply, {
            workspace_id: r.workspaceId, action_id: proposal.actionId, action_type: r.actionType, idempotency_key: r.idempotencyKey, warrant_token: warrantToken,
          }, [warrantToken], `${r.idempotencyKey}:redeem:${sha(warrantToken).slice(0, 16)}`);
          const refusal: [GovernanceRefusal["code"], GovernanceRefusal["httpStatus"]] | undefined = !redeemed.ok
            ? redeemed.kind === "unavailable" ? ["ledger_unavailable", 503] : redeemed.status === 409 ? ["warrant_already_redeemed", 409] : ["warrant_invalid", 403]
            : redeemed.body.action_id !== proposal.actionId ? ["warrant_invalid", 403] : undefined;
          if (refusal) {
            if (enforced) return refuse(refusal[0], refusal[1], proposal);
            warnings.push(refusal[0]);
          } else if (redeemed.ok) {
            if (requireReview) {
              const approval = ConfigApproval.safeParse(redeemed.body.config_review);
              const independent = approval.success && approval.data.approver.id !== r.actorId;
              if (!independent || approval.data.request_sha256 !== r.configReview?.request_sha256) {
                await settle(r, proposal.actionId, redeemed.body.warrant_id, "failed", warrantToken);
                return refuse(independent ? "warrant_invalid" : "independent_review_required", 403, proposal);
              }
            }
            warrantId = redeemed.body.warrant_id;
          }
        }
      }

      const run = await runMutation(execute);
      let receipt: StoredReceipt | null = null;
      if (proposal) {
        const settled = await settle(r, proposal.actionId, warrantId, run.outcome, warrantToken);
        receipt = settled.stored;
        if (settled.warning) warnings.push(settled.warning);
      }
      log({ level: "info", msg: "governed mutation settled", action_type: r.actionType, outcome: run.outcome, ...(proposal ? { action_id: proposal.actionId } : {}), warnings });
      return { status: "executed", mode, ...run, actionId: proposal?.actionId ?? null, receipt, warnings };
    },

    async attention(workspaceId) {
      const reply = await call("GET", `/v1/attention?workspace_id=${encodeURIComponent(workspaceId)}&source=archway-connections`, AttentionReply, undefined, []);
      return reply.ok
        ? { mode, ledger: "ok", pendingCount: reply.body.pending_count, actionTypes: [...new Set(reply.body.action_types)].sort() }
        : { mode, ledger: "unavailable", pendingCount: null, actionTypes: [] };
    },
  };
}

async function runMutation<T>(execute: () => Promise<T>): Promise<{ outcome: SettledOutcome; result?: T; error?: unknown }> {
  try {
    const result = await execute();
    if (result instanceof Response && result.status >= 400) {
      return { outcome: "failed", result };
    }
    return { outcome: "succeeded", result };
  } catch (error) {
    return { outcome: error instanceof OutcomeUnknownError ? "outcome_unknown" : "failed", error };
  }
}
