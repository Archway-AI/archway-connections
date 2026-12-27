import { and, desc, eq, sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { ConnectionsAdminPrincipal } from "../console-oidc.ts";
import { RETL_TRIGGER_MODES, retlSyncs, retlSyncTriggers as triggers } from "../db/schema.ts";
import { inTransaction, nowOf, type Deps } from "../deps.ts";
import { governAdminMutation } from "../governance/routes.ts";
import { sha256Hex } from "../secrets.ts";
import { getRetlRun, invalidatePendingRun } from "./history.ts";
import { isKlaviyoProfileSync } from "./klaviyo.ts";
import { actorOf, fail, inspectProfile, type Actor } from "./review-target.ts";
import { canonicalJson } from "./runner.ts";

const byId = z.strictObject({ sync_id: z.uuid().toLowerCase() });
const bySlug = z.strictObject({ sync_slug: z.string().max(96).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/) });
const selector = z.union([byId, bySlug]);
const fields = {
  mode: z.enum(RETL_TRIGGER_MODES), revision: z.string().regex(/^[a-f0-9]{64}$/),
  request_id: z.uuid().toLowerCase(), confirm: z.literal(true),
};
const submission = z.union([byId.extend(fields), bySlug.extend(fields)]);
type Submission = z.output<typeof submission>;
type Trigger = typeof triggers.$inferSelect;

async function resolve(deps: Deps, workspaceId: string, input: z.output<typeof selector>, lock: boolean) {
  const normalized = sql<string>`trim(both '-' from regexp_replace(lower(${retlSyncs.name}), '[^a-z0-9]+', '-', 'g'))`;
  const matching = (slug: string) => deps.db.select({ id: retlSyncs.id }).from(retlSyncs)
    .where(and(eq(retlSyncs.workspaceId, workspaceId), eq(normalized, slug))).limit(2);
  const id = "sync_id" in input ? input.sync_id : (await matching(input.sync_slug))[0]?.id;
  if (!id) fail(404, "not_found");
  const { state, current } = await inspectProfile(deps, workspaceId, id, lock);
  if (current.environment !== "test" || current.kind !== "reverse_etl" || !isKlaviyoProfileSync(current.sync)) {
    fail(404, "not_found");
  }
  const slug = current.sync.name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const matches = slug ? await matching(slug) : [];
  const unique = matches.length === 1 && matches[0]!.id === id;
  if ("sync_slug" in input && (!unique || slug !== input.sync_slug)) fail(409, "ambiguous_sync_slug");
  return { workspaceId, id, slug: unique ? slug : null, ...state };
}

type Target = Awaited<ReturnType<typeof resolve>>;

function queued(target: Target, request: Trigger) {
  return !request.runId && !request.stale && target.eligible && request.revision === target.version;
}

async function status(deps: Deps, target: Target, request: Trigger) {
  if (!request.runId) return queued(target, request) ? "queued" : "stale";
  const run = await getRetlRun(deps, target, request.runId);
  if (!run || run.status === "expired") return "failed";
  return run.status === "reading" || run.status === "applying" ? "running" : run.status;
}

async function view(deps: Deps, target: Target, actor: Actor, request?: Trigger) {
  return {
    sync_id: target.id, sync_slug: target.slug, revision: target.version, running: target.busy,
    can_trigger: actor.operator && target.eligible && !(request && queued(target, request)),
    request: request ? {
      id: request.requestId, mode: request.mode, status: await status(deps, target, request), run_id: request.runId,
    } : null,
  };
}

async function latest(deps: Deps, target: Target) {
  const [last] = await deps.db.select().from(triggers).where(and(
    eq(triggers.workspaceId, target.workspaceId), eq(triggers.syncId, target.id),
  )).orderBy(desc(triggers.position)).limit(1);
  return last;
}

// The workspace and profile locks serialize replays, competing submissions, pause and polling.
// A retry after an ambiguous response must never restart a finished or failed attempt.
async function submit(deps: Deps, workspaceId: string, actor: Actor, input: Submission, commit: boolean) {
  if (!actor.operator || !actor.hash) fail(403, "forbidden");
  const target = await resolve(deps, workspaceId, input, commit);
  const last = await latest(deps, target);
  const [prior] = last?.requestId === input.request_id ? [last] : await deps.db.select().from(triggers).where(and(
    eq(triggers.workspaceId, workspaceId), eq(triggers.requestId, input.request_id),
  ));
  if (prior) {
    if (prior.authorHash !== actor.hash || prior.syncId !== target.id ||
        prior.revision !== input.revision || prior.mode !== input.mode) fail(409, "request_id_conflict");
    if (last && last.position > prior.position) target.eligible = false;
    return { target, request: prior, accepted: false };
  }
  if (!target.eligible || input.revision !== target.version) fail(409, "sync_changed_or_unavailable");
  if (last && queued(target, last)) fail(409, "run_already_queued");
  if (!commit) return { target, request: undefined, accepted: false };
  if (last && !last.stale && !last.runId) await invalidatePendingRun(deps, target);
  const [request] = await deps.db.insert(triggers).values({
    workspaceId, syncId: target.id, requestId: input.request_id, authorHash: actor.hash,
    revision: input.revision, mode: input.mode, createdAt: nowOf(deps),
  }).returning();
  return { target, request, accepted: true };
}

export function registerRetlTriggerRoutes(
  admin: Hono, deps: Deps, workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
  principals: WeakMap<Request, ConnectionsAdminPrincipal>,
) {
  const context = async (c: Context) => {
    c.header("cache-control", "no-store");
    const workspace = await workspaceOf(c.req.param("ws")!);
    if (!workspace) fail(404, "not_found");
    return { workspaceId: workspace.id, actor: actorOf(principals.get(c.req.raw), workspace.id) };
  };
  const path = "/workspaces/:ws/retl/triggers";
  admin.get(path, async c => {
    const { workspaceId, actor } = await context(c);
    const parsed = selector.safeParse(c.req.query());
    if (!parsed.success || new URL(c.req.url).searchParams.size !== 1) fail(400, "invalid_query");
    const target = await resolve(deps, workspaceId, parsed.data, false);
    return c.json(await view(deps, target, actor, await latest(deps, target)));
  });
  admin.post(path, async c => {
    const { workspaceId, actor } = await context(c);
    if (!actor.operator) fail(403, "forbidden");
    const parsed = submission.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success || new URL(c.req.url).searchParams.size) fail(400, "invalid_body");
    const input = parsed.data;
    const preview = await submit(deps, workspaceId, actor, input, false);
    if (preview.request) return c.json(await view(deps, preview.target, actor, preview.request));
    const syncId = preview.target.id;
    return governAdminMutation(c, deps, {
      workspaceId, actionType: "connections.config.apply", riskTier: "medium",
      summary: "Queue a test warehouse run",
      impactPreview: { operation: "queue_run", test_mode: true, sync_id: syncId, mode: input.mode },
      idempotencyKey: "warehouse-run-" + sha256Hex(canonicalJson([workspaceId, syncId, actor.hash, input])),
    }, () => inTransaction(deps, async tx => {
      const result = await submit(tx, workspaceId, actor, input, true);
      return c.json(await view(tx, result.target, actor, result.request), result.accepted ? 202 : 200);
    }));
  });
}
