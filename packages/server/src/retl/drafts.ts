import { and, desc, eq, gte, lt, or } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { lockDestinations } from "../admin/segment-bridge.ts";
import type { ConnectionsAdminPrincipal } from "../console-oidc.ts";
import { destinations, retlSyncDrafts as drafts, retlSyncs, sources } from "../db/schema.ts";
import { inTransaction, nowOf, type Deps } from "../deps.ts";
import { governAdminMutation } from "../governance/routes.ts";
import { sha256Hex } from "../secrets.ts";
import { isIsolatedTestWorkspace } from "../test-workspace.ts";
import { isKlaviyoProfileSync, nextRevisionTime, syncRevision } from "./klaviyo.ts";
import { canonicalJson, testWarehouseRoute } from "./runner.ts";

const version = z.string().regex(/^[a-f0-9]{64}$/);
const proposal = z.strictObject({
  revision: version,
  schedule_minutes: z.number().int().min(1).max(10_080).nullable(),
});
const review = z.strictObject({ draft_version: version, resource_version: version });
const page = z.strictObject({
  limit: z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).pipe(z.number().max(100)).default(10),
  cursor: z.uuid().optional(),
  status: z.enum(["pending", "approved", "rejected"]).optional(),
  updated_since: z.iso.datetime({ offset: true }).optional(),
});

type Draft = typeof drafts.$inferSelect;
type Actor = { hash: string | null; operator: boolean };
type Target = { workspaceId: string; syncId: string };
type Change =
  | { kind: "submit"; input: z.output<typeof proposal> }
  | { kind: "approve" | "reject"; id: string; input: z.output<typeof review> };

function fail(status: 400 | 403 | 404 | 409, error: string): never {
  throw new HTTPException(status, { res: Response.json({ error }, { status, headers: { "cache-control": "no-store" } }) });
}

function actorOf(principal: ConnectionsAdminPrincipal | undefined, workspaceId: string): Actor {
  if (principal?.authSource !== "console_oidc" || principal.actorKind !== "person" || !principal.actor.trim()) {
    return { hash: null, operator: false };
  }
  return {
    hash: sha256Hex(canonicalJson(["schedule-review", workspaceId, principal.actor])),
    operator: principal.localRole === "operator" && (principal.orgRole === "owner" || principal.orgRole === "admin"),
  };
}

function scope(workspaceId: string, syncId?: string) {
  return and(eq(drafts.workspaceId, workspaceId), syncId ? eq(drafts.syncId, syncId) : undefined);
}

const syncFields = {
  sync: retlSyncs,
  environment: sources.environment,
  kind: sources.kind,
  consent: sources.defaultConsentScope,
  disabled: sources.disabledAt,
};
const sourceJoin = and(eq(sources.id, retlSyncs.sourceId), eq(sources.workspaceId, retlSyncs.workspaceId));

function records(deps: Deps) {
  return deps.db.select({ draft: drafts, ...syncFields }).from(drafts)
    .innerJoin(retlSyncs, and(eq(drafts.syncId, retlSyncs.id), eq(drafts.workspaceId, retlSyncs.workspaceId)))
    .innerJoin(sources, sourceJoin);
}

type RecordRow = Awaited<ReturnType<typeof records>>[number];
type Current = Omit<RecordRow, "draft">;

async function routing(deps: Deps, workspaceId: string, lock: boolean) {
  const routes = lock ? await lockDestinations(deps, workspaceId)
    : await deps.db.select().from(destinations).where(eq(destinations.workspaceId, workspaceId));
  const isolated = Boolean(deps.adapters.klaviyo) && await isIsolatedTestWorkspace(deps, workspaceId, routes);
  return { routes, isolated };
}

type Routing = Awaited<ReturnType<typeof routing>>;

function resource({ sync, environment, kind, disabled, consent }: Current, { routes, isolated }: Routing, now: Date) {
  const direct = testWarehouseRoute(routes, sync);
  const eligible = isolated && environment === "test" && kind === "reverse_etl" && !disabled && consent === "unknown" &&
    sync.enabled && isKlaviyoProfileSync(sync) && direct && !direct.needsReauthAt && !direct.pausedAt;
  // Routine runs refresh updatedAt and the last result. Neither changes the reviewed schedule or mapping.
  const configuration = {
    ...sync, updatedAt: undefined, runningToken: undefined, runningUntil: undefined,
    lastRunAt: undefined, lastRunStatus: undefined, lastRunSummary: undefined, lastRunError: undefined,
  };
  const destination = direct && { ...direct, deliveriesPrunedThrough: undefined };
  return {
    version: sha256Hex(canonicalJson([configuration, environment, kind, disabled, consent, destination, isolated])),
    eligible: Boolean(eligible),
    busy: Boolean(sync.runningUntil && sync.runningUntil > now),
  };
}

function view(draft: Draft, current: Current, routes: Routing, actor: Actor, now: Date) {
  const state = resource(current, routes, now);
  const pending = draft.status === "pending";
  const author = actor.hash === draft.authorHash;
  const canReview = pending && actor.operator && !author;
  const stale = pending && (!state.eligible || state.version !== draft.baseVersion);
  return {
    id: draft.id, sync_id: draft.syncId, status: draft.status,
    before_schedule_minutes: draft.beforeScheduleMinutes,
    proposed_schedule_minutes: draft.proposedScheduleMinutes,
    current_schedule_minutes: current.sync.scheduleMinutes,
    draft_version: sha256Hex(canonicalJson([draft.id, draft.baseVersion, draft.authorHash,
      draft.beforeScheduleMinutes, draft.proposedScheduleMinutes])),
    resource_version: state.version,
    created_at: draft.createdAt.toISOString(), decided_at: draft.decidedAt?.toISOString() ?? null,
    is_author: author, can_approve: canReview && !stale && !state.busy, can_reject: canReview, stale,
  };
}

async function list(deps: Deps, workspaceId: string, syncId: string | undefined, actor: Actor, query: z.output<typeof page>) {
  const scoped = scope(workspaceId, syncId);
  let before: bigint | undefined;
  if (query.cursor) {
    const [anchor] = await deps.db.select({ position: drafts.position }).from(drafts)
      .where(and(scoped, eq(drafts.id, query.cursor)));
    if (!anchor) fail(400, "invalid_cursor");
    before = anchor.position;
  }
  const since = query.updated_since && new Date(query.updated_since);
  const items = await records(deps).where(and(scoped,
    before === undefined ? undefined : lt(drafts.position, before),
    query.status && eq(drafts.status, query.status),
    since ? or(gte(drafts.createdAt, since), gte(drafts.decidedAt, since)) : undefined,
  )).orderBy(desc(drafts.position)).limit(query.limit + 1);
  if (!items.length) return { drafts: [], next_cursor: null };
  const routes = await routing(deps, workspaceId, false);
  const now = nowOf(deps);
  return {
    drafts: items.slice(0, query.limit).map(row => view(row.draft, row, routes, actor, now)),
    next_cursor: items.length > query.limit ? items[query.limit - 1]!.draft.id : null,
  };
}

// Validate once for the governance preview and again under the same locks as pause/resume.
// A matching retry is a read, so it cannot consume another warrant or reopen a closed draft.
async function inspect(deps: Deps, { workspaceId, syncId }: Target, actor: Actor, change: Change, lock: boolean) {
  if (!actor.operator || !actor.hash) fail(403, "forbidden");
  const routes = await routing(deps, workspaceId, lock);
  const target = and(eq(retlSyncs.workspaceId, workspaceId), eq(retlSyncs.id, syncId));
  const syncQuery = deps.db.select(syncFields).from(retlSyncs).innerJoin(sources, sourceJoin).where(target);
  const [current] = await (lock ? syncQuery.for("update") : syncQuery);
  if (!current) fail(404, "not_found");
  const query = deps.db.select().from(drafts).where(and(scope(workspaceId, syncId),
    change.kind === "submit" ? undefined : eq(drafts.id, change.id),
  )).orderBy(desc(drafts.position)).limit(1);
  const [draft] = await (lock ? query.for("update") : query);
  const now = nowOf(deps);
  const context = { current, routes, now, target, hash: actor.hash };
  if (change.kind === "submit") {
    const state = resource(current, routes, now);
    const proposed = change.input.schedule_minutes;
    if (!state.eligible || state.busy || syncRevision(current.sync) !== change.input.revision ||
        proposed === current.sync.scheduleMinutes) fail(409, "sync_changed_or_unavailable");
    if (draft?.status === "pending") {
      if (draft.authorHash !== actor.hash || draft.baseVersion !== state.version || draft.proposedScheduleMinutes !== proposed) {
        fail(409, "pending_draft_exists");
      }
      return { kind: "replay", snapshot: view(draft, current, routes, actor, now) } as const;
    }
    return { ...context, kind: "submit", previous: draft?.id, version: state.version, proposed } as const;
  }
  if (!draft) fail(404, "not_found");
  const snapshot = view(draft, current, routes, actor, now);
  if (snapshot.is_author) fail(403, "independent_review_required");
  if (snapshot.draft_version !== change.input.draft_version) fail(409, "draft_changed");
  const status = change.kind === "approve" ? "approved" : "rejected";
  if (draft.status !== "pending") {
    if (draft.status === status && draft.reviewerHash === actor.hash && draft.reviewedVersion === change.input.resource_version) {
      return { kind: "replay", snapshot } as const;
    }
    fail(409, "draft_closed");
  }
  if (snapshot.resource_version !== change.input.resource_version || (status === "approved" && !snapshot.can_approve)) {
    fail(409, "sync_changed_or_unavailable");
  }
  return { ...context, kind: "decision", draft, status, version: snapshot.resource_version } as const;
}

async function changeSchedule(
  deps: Deps, target: Target, actor: Actor, change: Change, previewVersion: string, previous?: string,
) {
  return inTransaction(deps, async tx => {
    const check = await inspect(tx, target, actor, change, true);
    if (check.kind === "replay") return check.snapshot;
    if (check.version !== previewVersion) fail(409, "sync_changed_or_unavailable");
    const { current, routes, hash, version, now } = check;
    if (check.kind === "submit") {
      if (check.previous !== previous) fail(409, "draft_changed");
      const [created] = await tx.db.insert(drafts).values({
        ...target, authorHash: hash, baseVersion: version, createdAt: now,
        beforeScheduleMinutes: current.sync.scheduleMinutes, proposedScheduleMinutes: check.proposed,
      }).returning();
      return view(created!, current, routes, actor, now);
    }
    const { status, draft } = check;
    if (status === "approved") {
      const [updated] = await tx.db.update(retlSyncs).set({
        scheduleMinutes: draft.proposedScheduleMinutes, updatedAt: nextRevisionTime(tx, current.sync),
      }).where(check.target).returning();
      current.sync = updated!;
    }
    const [decided] = await tx.db.update(drafts).set({
      status, reviewerHash: hash, reviewedVersion: version, decidedAt: now,
    }).where(eq(drafts.id, draft.id)).returning();
    return view(decided!, current, routes, actor, now);
  });
}

export function registerRetlDraftRoutes(
  admin: Hono, deps: Deps, workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
  principals: WeakMap<Request, ConnectionsAdminPrincipal>,
) {
  const context = async (c: Context) => {
    c.header("cache-control", "no-store");
    const workspace = await workspaceOf(c.req.param("ws")!);
    if (!workspace) fail(404, "not_found");
    const syncId = c.req.param("id");
    if (syncId && !z.uuid().safeParse(syncId).success) fail(404, "not_found");
    return { workspaceId: workspace.id, syncId, actor: actorOf(principals.get(c.req.raw), workspace.id) };
  };
  const directory = async (c: Context) => {
    const { workspaceId, syncId, actor } = await context(c);
    const params = page.safeParse(c.req.query());
    if (!params.success) fail(400, "invalid_query");
    if (syncId) {
      const [sync] = await deps.db.select({ id: retlSyncs.id }).from(retlSyncs)
        .where(and(eq(retlSyncs.workspaceId, workspaceId), eq(retlSyncs.id, syncId)));
      if (!sync) fail(404, "not_found");
    }
    return c.json(await list(deps, workspaceId, syncId, actor, params.data));
  };
  admin.get("/workspaces/:ws/retl/drafts", directory);
  admin.get("/workspaces/:ws/retl/syncs/:id/drafts", directory);
  admin.get("/workspaces/:ws/retl/syncs/:id/drafts/:draftId", async c => {
    const { workspaceId, syncId, actor } = await context(c);
    const id = c.req.param("draftId");
    if (!z.uuid().safeParse(id).success) fail(404, "not_found");
    const [row] = await records(deps).where(and(scope(workspaceId, syncId), eq(drafts.id, id)));
    if (!row) fail(404, "not_found");
    return c.json(view(row.draft, row, await routing(deps, workspaceId, false), actor, nowOf(deps)));
  });

  const mutate = async (c: Context, kind: Change["kind"]) => {
    const { workspaceId, syncId, actor } = await context(c);
    if (!syncId) fail(404, "not_found");
    if (!actor.operator) fail(403, "forbidden");
    const body = await c.req.json().catch(() => null);
    let change: Change;
    if (kind === "submit") {
      const input = proposal.safeParse(body);
      if (!input.success) fail(400, "invalid_body");
      change = { kind, input: input.data };
    } else {
      const id = c.req.param("draftId");
      if (!id || !z.uuid().safeParse(id).success) fail(404, "not_found");
      const input = review.safeParse(body);
      if (!input.success) fail(400, "invalid_body");
      change = { kind, id, input: input.data };
    }
    const target = { workspaceId, syncId };
    const preview = await inspect(deps, target, actor, change, false);
    if (preview.kind === "replay") return c.json(preview.snapshot);
    const previous = preview.kind === "submit" ? preview.previous : undefined;
    return governAdminMutation(c, deps, {
      workspaceId, actionType: "connections.config.apply", riskTier: "medium",
      summary: { submit: "Propose a test schedule", approve: "Approve a test schedule", reject: "Reject a test schedule" }[kind],
      impactPreview: { operation: kind, test_mode: true, sync_id: syncId,
        current_schedule_minutes: preview.current.sync.scheduleMinutes,
        ...(preview.kind === "submit" ? { schedule_minutes: preview.proposed }
          : { draft_id: preview.draft.id, schedule_minutes: preview.draft.proposedScheduleMinutes }),
      },
      idempotencyKey: "schedule-" + sha256Hex(canonicalJson([workspaceId, syncId, actor.hash, change, previous, preview.version])),
    }, async () => c.json(await changeSchedule(deps, target, actor, change, preview.version, previous)));
  };
  admin.post("/workspaces/:ws/retl/syncs/:id/drafts", c => mutate(c, "submit"));
  admin.post("/workspaces/:ws/retl/syncs/:id/drafts/:draftId/approve", c => mutate(c, "approve"));
  admin.post("/workspaces/:ws/retl/syncs/:id/drafts/:draftId/reject", c => mutate(c, "reject"));
}
