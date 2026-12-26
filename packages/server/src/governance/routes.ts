// The admin routes of governance: the Console attention inbox reads the pending approvals of a workspace, and a person or an agent proposes a mutation without running it,
// to get its Decision Card at the Action Ledger. Neither route changes anything in Connections.
//   GET  /workspaces/:ws/governance/attention   { workspace_id, mode, ledger, pending_count, action_types }. A ledger that is down answers 200 with `ledger: "unavailable"`: reading is not a mutation.
//   POST /workspaces/:ws/governance/propose     the proposal: { mode, proposed, action_id, status, requires_warrant, decision_card_url, impact_preview }.
//                                               In enforced mode a ledger that is down answers 503; in advisory mode 200 with `proposed: false` and a warning.
// A body that names personal data or a raw secret is refused with 400 and the path of the problem, never its value.
import { createHash } from "node:crypto";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { workspaces } from "../db/schema.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { actionLedgerConfigFromEnv, createActionLedgerBridge, GOVERNED_ACTION_TYPES, GovernedMutationRequestSchema, WARRANT_HEADER } from "./action-ledger-bridge.ts";
import type { ActionLedgerBridge, GovernedActionType, GovernedMutationRequest } from "./action-ledger-bridge.ts";

type WorkspaceRow = typeof workspaces.$inferSelect;

export type GovernanceActor = { readonly kind: "person" | "agent"; readonly id: string };

const requestGovernanceActor = new WeakMap<Request, GovernanceActor>();
const requestGovernanceBridge = new WeakMap<Context, ActionLedgerBridge>();

export function setRequestGovernanceActor(req: Request, actor: GovernanceActor): void {
  requestGovernanceActor.set(req, actor);
}

export function getRequestGovernanceActor(req: Request): GovernanceActor | undefined {
  return requestGovernanceActor.get(req);
}

/** Body limits may replace the raw request. Hono keeps the same context throughout the request. */
export function setRequestGovernanceBridge(context: Context, bridge: ActionLedgerBridge): void {
  requestGovernanceBridge.set(context, bridge);
}

export function getRequestGovernanceBridge(context: Context): ActionLedgerBridge | undefined {
  return requestGovernanceBridge.get(context);
}

const ACTOR_SAFE_RE = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/** Normalizes an authenticated identity string into an opaque, PII-free Action Ledger actor id. */
export function opaqueActorId(raw: string): string {
  const trimmed = raw.trim();
  if (ACTOR_SAFE_RE.test(trimmed) && !trimmed.includes("@")) return trimmed;
  return `actor_${createHash("sha256").update(trimmed, "utf8").digest("hex").slice(0, 24)}`;
}

/** Builds the Action Ledger bridge from `deps.actionLedgerBridge` or process environment (`CONNECTIONS_ACTION_LEDGER_*`). */
export function resolveGovernanceBridge(deps: Deps): ActionLedgerBridge {
  return deps.actionLedgerBridge ?? createActionLedgerBridge(actionLedgerConfigFromEnv(process.env), {
    fetch: deps.fetch,
    ...(deps.log ? { log: deps.log } : {}),
    ...(deps.now ? { now: deps.now } : {}),
  });
}

/**
 * Wraps a governed admin route in `bridge.govern(...)`. When mode is `"off"` (or no bridge is attached), executes directly
 * with zero network overhead. In `"enforced"` mode, refuses missing/invalid/reused warrants and ledger outages BEFORE `execute` runs.
 */
export async function governAdminMutation(
  c: Context,
  deps: Deps,
  input: {
    readonly workspaceId: string;
    readonly actionType: GovernedActionType;
    readonly riskTier: "medium" | "high";
    readonly summary: string;
    readonly impactPreview: Record<string, unknown>;
    readonly idempotencyKey?: string;
    readonly actor?: GovernanceActor;
    readonly configReview?: GovernedMutationRequest["configReview"];
  },
  execute: () => Promise<Response>,
): Promise<Response> {
  const bridge = getRequestGovernanceBridge(c) ?? deps.actionLedgerBridge;
  if (!bridge || bridge.mode === "off") return execute();
  const rawIdem = input.idempotencyKey?.trim() || c.req.header("idempotency-key")?.trim();
  const idempotencyKey = rawIdem && /^[A-Za-z0-9][A-Za-z0-9_.:-]{7,127}$/.test(rawIdem)
    ? rawIdem
    : `gov_${createHash("sha256").update(`${input.workspaceId}:${input.actionType}:${c.req.path}:${nowOf(deps).getTime()}`).digest("hex").slice(0, 32)}`;
  const actor: GovernanceActor = input.actor ?? getRequestGovernanceActor(c.req.raw) ?? { kind: "agent", id: "admin_api" };
  const parsed = GovernedMutationRequestSchema.safeParse({
    workspaceId: input.workspaceId,
    actorKind: actor.kind,
    actorId: opaqueActorId(actor.id),
    actionType: input.actionType,
    idempotencyKey,
    riskTier: input.riskTier,
    summary: input.summary,
    impactPreview: input.impactPreview,
    configReview: input.configReview,
  });
  if (!parsed.success) {
    return c.json({ error: "governance_request_invalid", issues: issuesOf(parsed.error) }, 400);
  }
  const warrant = c.req.header(WARRANT_HEADER);
  const outcome = await bridge.govern(parsed.data, warrant, execute);
  if (outcome.status === "refused") {
    return c.json(
      {
        error: outcome.code,
        action_id: outcome.actionId,
        decision_card_url: outcome.decisionCardUrl,
      },
      outcome.httpStatus,
    );
  }
  if (!outcome.result) throw outcome.error ?? new Error("governed mutation did not succeed");
  if (outcome.actionId) outcome.result.headers.set("x-archway-governance-action-id", outcome.actionId);
  return outcome.result;
}

const ProposeBody = z.strictObject({
  actor_kind: z.enum(["person", "agent"]),
  actor_id: z.string(),
  action_type: z.enum(GOVERNED_ACTION_TYPES),
  idempotency_key: z.string(),
  risk_tier: z.enum(["medium", "high"]),
  summary: z.string(),
  impact_preview: z.record(z.string(), z.unknown()).default({}),
});

/** The issues of a body, by path and code: a value is never echoed back. */
const issuesOf = (error: z.ZodError) => error.issues.map((i) => ({ path: i.path.join("."), code: i.code === "custom" ? i.message : i.code }));

/** Mounts the routes. Without a bridge, one is built from the environment (`CONNECTIONS_ACTION_LEDGER_*`), which throws at startup on a misconfiguration. */
export function mountGovernanceRoutes(
  admin: Hono,
  deps: Deps,
  workspaceOf: (ref: string) => Promise<WorkspaceRow | undefined>,
  bridge: ActionLedgerBridge = resolveGovernanceBridge(deps),
  getActor?: (c: Context) => GovernanceActor | undefined,
): ActionLedgerBridge {
  admin.get("/workspaces/:ws/governance/attention", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const a = await bridge.attention(w.id);
    return c.json({ workspace_id: w.id, mode: a.mode, ledger: a.ledger, pending_count: a.pendingCount, action_types: a.actionTypes }, 200, { "cache-control": "no-store" });
  });

  admin.post("/workspaces/:ws/governance/propose", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = ProposeBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: issuesOf(body.error) }, 400);
    const b = body.data;
    const authActor = getActor?.(c);
    const request = GovernedMutationRequestSchema.safeParse({
      workspaceId: w.id,
      actorKind: authActor?.kind ?? b.actor_kind,
      actorId: authActor ? opaqueActorId(authActor.id) : b.actor_id,
      actionType: b.action_type,
      idempotencyKey: b.idempotency_key,
      riskTier: b.risk_tier,
      summary: b.summary,
      impactPreview: b.impact_preview,
    });
    if (!request.success) return c.json({ error: "invalid_body", issues: issuesOf(request.error) }, 400);
    const proposed = await bridge.propose(request.data);
    const common = { workspace_id: w.id, mode: bridge.mode, action_type: request.data.actionType, risk_tier: request.data.riskTier, impact_preview: request.data.impactPreview };
    switch (proposed.status) {
      case "off":
        return c.json({ ...common, proposed: false, action_id: null, status: null, requires_warrant: false, decision_card_url: null, warnings: [] });
      case "proposed": {
        const p = proposed.proposal;
        return c.json({ ...common, proposed: true, action_id: p.actionId, status: p.status, requires_warrant: bridge.mode === "enforced" && p.requiresWarrant, decision_card_url: p.decisionCardUrl, warnings: [] }, 201);
      }
      case "unproposed":
        if (proposed.advisory) return c.json({ ...common, proposed: false, action_id: null, status: null, requires_warrant: false, decision_card_url: null, warnings: [proposed.code] });
        return c.json({ error: proposed.code }, proposed.httpStatus);
    }
  });

  return bridge;
}
