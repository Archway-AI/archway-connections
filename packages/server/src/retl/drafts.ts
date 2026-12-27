import { parseUniqueJson } from "@archwayai/connections-spec/unique-json";
import { and, desc, eq, gte, lt, or } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { ConnectionsAdminPrincipal } from "../console-oidc.ts";
import { retlSyncDrafts as drafts, retlSyncs, sources } from "../db/schema.ts";
import { inTransaction, nowOf, parseDraftReviewers, type Deps } from "../deps.ts";
import { governAdminMutation } from "../governance/routes.ts";
import { sha256Hex } from "../secrets.ts";
import { invalidatePendingRun } from "./history.ts";
import { nextRevisionTime, previewProfileRows, syncRevision } from "./klaviyo.ts";
import { recheckQuery, reviewQuery } from "./query-review.ts";
import { canonicalJson, OptionalProfileColumns, type RetlSyncRow } from "./runner.ts";
import {
  actorOf, fail, inspectProfile, resource, routing, sourceJoin, syncFields, type Actor, type Current, type Routing,
} from "./review-target.ts";

const version = z.string().regex(/^[a-f0-9]{64}$/);
const column = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/)
  .refine(name => !["__proto__", "prototype", "constructor"].includes(name.toLowerCase()));
function displayColumn(value: unknown) {
  const source = column.nullable().safeParse(value ?? null);
  return source.success ? { current: source.data } : { current: null, current_hidden: true };
}
const fieldName = OptionalProfileColumns.keyof();
const mappingChange = z.strictObject({
  field: fieldName,
  column: column.nullable(),
});
const interval = z.number().int().min(1).max(10_080).nullable();
const promotionSchema = z.literal("archway.connections.sync-change/v1");
const promotionRequest = z.strictObject({
  promotion: z.union([
    z.strictObject({ schema: promotionSchema, schedule_minutes: interval }),
    z.strictObject({
      schema: promotionSchema,
      mapping_change: z.strictObject({ field: fieldName, operation: z.enum(["set", "remove"]) }),
    }),
  ]),
  column: column.optional(),
});
const localProposal = z.union([
  z.strictObject({ revision: version, schedule_minutes: interval }),
  z.strictObject({ revision: version, mapping_change: mappingChange }),
  z.strictObject({
    revision: version,
    query_sql: z.string().trim().min(1).max(16_384).refine(sql => !sql.includes("\0") && sql.isWellFormed()),
  }),
]);
const proposal = z.union([localProposal, promotionRequest.extend({ preview_version: version })]);
const review = z.strictObject({
  draft_version: version, resource_version: version, mapping_change: mappingChange.optional(), query_sha256: version.optional(),
}).refine(value => !value.mapping_change || !value.query_sha256);
const page = z.strictObject({
  limit: z.string().regex(/^[1-9]\d{0,2}$/).transform(Number).pipe(z.number().max(100)).default(10),
  cursor: z.uuid().optional(),
  status: z.enum(["pending", "approved", "rejected", "withdrawn"]).optional(),
  updated_since: z.iso.datetime({ offset: true }).optional(),
});

type Draft = typeof drafts.$inferSelect;
type DraftActor = Actor & { ownersOnly: boolean; reviewer: boolean };
const decisionStatus = { approve: "approved", reject: "rejected", withdraw: "withdrawn" } as const;
type Proposed = Pick<Draft, "beforeScheduleMinutes" | "proposedScheduleMinutes" | "mappingField" | "beforeColumn" | "proposedColumn">
  & Partial<Pick<Draft, "beforeQuerySql" | "proposedQuerySql">>;
type Target = { workspaceId: string; syncId: string };
type Preview = { kind: "preview"; input: z.output<typeof promotionRequest> };
type Change =
  | { kind: "submit"; input: z.output<typeof proposal> }
  | { kind: keyof typeof decisionStatus; id: string; input: z.output<typeof review> };

function scope(workspaceId: string, syncId?: string) {
  return and(eq(drafts.workspaceId, workspaceId), syncId ? eq(drafts.syncId, syncId) : undefined);
}

function records(deps: Deps) {
  return deps.db.select({ draft: drafts, ...syncFields }).from(drafts)
    .innerJoin(retlSyncs, and(eq(drafts.syncId, retlSyncs.id), eq(drafts.workspaceId, retlSyncs.workspaceId)))
    .innerJoin(sources, sourceJoin);
}

function bind({ promotion, column }: Preview["input"]) {
  if ("schedule_minutes" in promotion) {
    if (column !== undefined) fail(400, "invalid_binding");
    return promotion;
  }
  const { field, operation } = promotion.mapping_change;
  if ((operation === "set") !== (column !== undefined)) fail(400, "invalid_binding");
  return { mapping_change: { field, column: column ?? null } };
}

function exportChange(draft: Draft, sync: RetlSyncRow) {
  if (draft.status !== "approved" || draft.proposedQuerySql) fail(409, "draft_not_exportable");
  const field = draft.mappingField;
  if (field) {
    if ((sync.columnMapping[field] ?? null) !== draft.proposedColumn) fail(409, "draft_not_exportable");
    return { schema: promotionSchema.value, mapping_change: { field, operation: draft.proposedColumn === null ? "remove" : "set" } };
  }
  if (sync.scheduleMinutes !== draft.proposedScheduleMinutes) fail(409, "draft_not_exportable");
  return { schema: promotionSchema.value, schedule_minutes: draft.proposedScheduleMinutes };
}

function propose(sync: RetlSyncRow, input: z.output<typeof localProposal> | ReturnType<typeof bind>): Proposed {
  if ("query_sql" in input) {
    if (input.query_sql === sync.querySql) fail(409, "sync_changed_or_unavailable");
    return {
      beforeScheduleMinutes: null, proposedScheduleMinutes: null,
      mappingField: null, beforeColumn: null, proposedColumn: null,
      beforeQuerySql: sync.querySql, proposedQuerySql: input.query_sql,
    };
  }
  if ("schedule_minutes" in input) {
    if (input.schedule_minutes === sync.scheduleMinutes) fail(409, "sync_changed_or_unavailable");
    return {
      beforeScheduleMinutes: sync.scheduleMinutes, proposedScheduleMinutes: input.schedule_minutes,
      mappingField: null, beforeColumn: null, proposedColumn: null,
    };
  }
  const { field, column: after } = input.mapping_change;
  const mapping = sync.columnMapping;
  const before = mapping[field] ?? null;
  if (before === after) fail(409, "sync_changed_or_unavailable");
  const reserved = [
    sync.primaryKeyColumn, mapping.user_id, mapping.email, mapping.consent_scope,
    ...Object.values(mapping.traits ?? {}),
    ...fieldName.options.filter(key => key !== field).map(key => mapping[key]),
  ];
  const shared = reserved.some(name => name && [before?.toLowerCase(), after?.toLowerCase()].includes(name.toLowerCase()));
  if (shared || (before !== null && !column.safeParse(before).success)) {
    fail(400, "invalid_mapping");
  }
  return {
    beforeScheduleMinutes: null, proposedScheduleMinutes: null, mappingField: field,
    beforeColumn: before, proposedColumn: after,
  };
}

function updatedMapping(sync: RetlSyncRow, change: Proposed) {
  const mapping = { ...sync.columnMapping };
  const field = change.mappingField;
  if (!field) fail(409, "draft_changed");
  if (change.proposedColumn === null) delete mapping[field];
  else mapping[field] = change.proposedColumn;
  return mapping;
}

// Older readers must see unknown changes as stale, never a switch to manual runs.
// A query review also depends on the run revision backing its projected counts.
function resourceVersion(version: string, change: Proposed, sync: RetlSyncRow) {
  if (change.proposedQuerySql) return sha256Hex(canonicalJson(["model-query", version, syncRevision(sync)]));
  return change.mappingField ? sha256Hex(canonicalJson(["profile-mapping", version])) : version;
}

function draftVersion(draft: Draft) {
  const fields = draft.proposedQuerySql
    ? ["model-query", draft.beforeQuerySql, draft.proposedQuerySql, draft.queryDigest, draft.queryRows, draft.queryChanged, draft.queryHeld]
    : draft.mappingField
      ? [draft.mappingField, draft.beforeColumn, draft.proposedColumn]
      : [draft.beforeScheduleMinutes, draft.proposedScheduleMinutes];
  return sha256Hex(canonicalJson([draft.id, draft.baseVersion, draft.authorHash, ...fields]));
}

function view(draft: Draft, current: Current, routes: Routing, actor: DraftActor, now: Date) {
  const state = resource(current, routes, now);
  const version = resourceVersion(state.version, draft, current.sync);
  const pending = draft.status === "pending";
  const author = actor.hash === draft.authorHash;
  const canReview = pending && actor.reviewer && !author;
  const stale = pending && (!state.eligible || version !== draft.baseVersion);
  return {
    id: draft.id, sync_id: draft.syncId, status: draft.status,
    ...(draft.proposedQuerySql ? {
      query_change: {
        before_sha256: sha256Hex(draft.beforeQuerySql!), after_sha256: sha256Hex(draft.proposedQuerySql),
        rows: draft.queryRows, changed: draft.queryChanged, held: draft.queryHeld,
      },
    } : draft.mappingField ? {
      mapping_change: {
        field: draft.mappingField, before: draft.beforeColumn, after: draft.proposedColumn,
        ...displayColumn(current.sync.columnMapping[draft.mappingField]),
      },
    } : {
      before_schedule_minutes: draft.beforeScheduleMinutes,
      proposed_schedule_minutes: draft.proposedScheduleMinutes,
      current_schedule_minutes: current.sync.scheduleMinutes,
    }),
    draft_version: draftVersion(draft),
    resource_version: version,
    created_at: draft.createdAt.toISOString(), decided_at: draft.decidedAt?.toISOString() ?? null,
    ...(actor.ownersOnly && { review_policy: "owners" }),
    ...(pending && author && actor.operator && { can_withdraw: true }),
    is_author: author, can_approve: canReview && !stale && !state.busy, can_reject: canReview, stale,
  };
}

async function list(deps: Deps, workspaceId: string, syncId: string | undefined, actor: DraftActor, query: z.output<typeof page>) {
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
async function inspect(deps: Deps, { workspaceId, syncId }: Target, actor: DraftActor, change: Change | Preview, lock: boolean) {
  if (!actor.operator || !actor.hash) fail(403, "forbidden");
  const { current, routes } = await inspectProfile(deps, workspaceId, syncId, lock);
  const target = and(eq(retlSyncs.workspaceId, workspaceId), eq(retlSyncs.id, syncId));
  const query = deps.db.select().from(drafts).where(and(scope(workspaceId, syncId),
    "id" in change ? eq(drafts.id, change.id) : undefined,
  )).orderBy(desc(drafts.position)).limit("promotion" in change.input ? 2 : 1);
  const [draft, previous] = await (lock ? query.for("update") : query);
  const now = nowOf(deps);
  const context = { current, routes, now, target, hash: actor.hash };
  if (change.kind === "submit" || change.kind === "preview") {
    const state = resource(current, routes, now);
    const revision = syncRevision(current.sync);
    if (!state.eligible || state.busy || ("revision" in change.input && revision !== change.input.revision)) {
      fail(409, "sync_changed_or_unavailable");
    }
    const proposed = propose(current.sync, "promotion" in change.input ? bind(change.input) : change.input);
    const version = resourceVersion(state.version, proposed, current.sync);
    let previewVersion: string | undefined;
    if ("promotion" in change.input) {
      const predecessor = draft?.status === "pending" ? previous : draft;
      previewVersion = sha256Hex(canonicalJson([
        promotionSchema.value, workspaceId, syncId, actor.hash, revision, version, proposed, predecessor?.id ?? null,
      ]));
      if ("preview_version" in change.input && change.input.preview_version !== previewVersion) {
        fail(409, "promotion_preview_changed");
      }
    }
    if (draft?.status === "pending") {
      if (change.kind === "preview" || draft.authorHash !== actor.hash || draft.baseVersion !== version ||
          draft.proposedQuerySql !== (proposed.proposedQuerySql ?? null) ||
          draft.mappingField !== proposed.mappingField || draft.proposedColumn !== proposed.proposedColumn ||
          draft.proposedScheduleMinutes !== proposed.proposedScheduleMinutes) {
        fail(409, "pending_draft_exists");
      }
      return { kind: "replay", snapshot: view(draft, current, routes, actor, now) } as const;
    }
    return { ...context, kind: "submit", previous: draft?.id, version, proposed, previewVersion } as const;
  }
  if (!draft) fail(404, "not_found");
  const snapshot = view(draft, current, routes, actor, now);
  if (change.kind === "withdraw") {
    if (!snapshot.is_author) fail(403, "forbidden");
  } else {
    if (snapshot.is_author) fail(403, "independent_review_required");
    if (!actor.reviewer) fail(403, "forbidden");
  }
  const echo = change.input.mapping_change;
  if (snapshot.draft_version !== change.input.draft_version || (echo?.field ?? null) !== draft.mappingField ||
      change.input.query_sha256 !== (draft.proposedQuerySql ? sha256Hex(draft.proposedQuerySql) : undefined) ||
      (echo?.column ?? null) !== draft.proposedColumn) fail(409, "draft_changed");
  const status = decisionStatus[change.kind];
  const reviewerHash = status === "withdrawn" ? null : actor.hash;
  if (draft.status !== "pending") {
    if (draft.status === status && draft.reviewerHash === reviewerHash && draft.reviewedVersion === change.input.resource_version) {
      return { kind: "replay", snapshot } as const;
    }
    fail(409, "draft_closed");
  }
  if (snapshot.resource_version !== change.input.resource_version || (status === "approved" && !snapshot.can_approve)) {
    fail(409, "sync_changed_or_unavailable");
  }
  return { ...context, kind: "decision", draft, status, reviewerHash, version: snapshot.resource_version } as const;
}

async function applyChange(
  deps: Deps, target: Target, actor: DraftActor, change: Change, previewVersion: string, previous?: string,
  queryReview?: Awaited<ReturnType<typeof reviewQuery>>,
) {
  return inTransaction(deps, async tx => {
    const check = await inspect(tx, target, actor, change, true);
    if (check.kind === "replay") return check.snapshot;
    if (check.version !== previewVersion) fail(409, "sync_changed_or_unavailable");
    const { current, routes, hash, version, now } = check;
    if (check.kind === "submit") {
      if (check.previous !== previous) fail(409, "draft_changed");
      const summary = check.proposed.proposedQuerySql
        ? await recheckQuery(tx, current.sync, routes, check.proposed.proposedQuerySql, queryReview) : undefined;
      const [created] = await tx.db.insert(drafts).values({
        ...target, authorHash: hash, baseVersion: version, createdAt: now, ...check.proposed, ...summary,
      }).returning();
      return view(created!, current, routes, actor, now);
    }
    const { status, draft } = check;
    if (status === "approved") {
      if (draft.proposedQuerySql) {
        const summary = await recheckQuery(tx, current.sync, routes, draft.proposedQuerySql, queryReview);
        if (draft.queryDigest !== summary.queryDigest || draft.queryRows !== summary.queryRows ||
            draft.queryChanged !== summary.queryChanged || draft.queryHeld !== summary.queryHeld) fail(409, "query_preview_changed");
      }
      const [updated] = await tx.db.update(retlSyncs).set({
        ...(draft.proposedQuerySql ? { querySql: draft.proposedQuerySql }
          : draft.mappingField ? { columnMapping: updatedMapping(current.sync, draft) }
          : { scheduleMinutes: draft.proposedScheduleMinutes }),
        updatedAt: nextRevisionTime(tx, current.sync),
      }).where(check.target).returning();
      current.sync = updated!;
      await invalidatePendingRun(tx, current.sync);
    }
    const [decided] = await tx.db.update(drafts).set({
      status, reviewerHash: check.reviewerHash, reviewedVersion: version, decidedAt: now,
    }).where(eq(drafts.id, draft.id)).returning();
    return view(decided!, current, routes, actor, now);
  });
}

export function registerRetlDraftRoutes(
  admin: Hono, deps: Deps, workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
  principals: WeakMap<Request, ConnectionsAdminPrincipal>,
) {
  const ownersOnly = parseDraftReviewers(deps.retlDraftReviewers) === "owners";
  const context = async (c: Context) => {
    c.header("cache-control", "no-store");
    const workspace = await workspaceOf(c.req.param("ws")!);
    if (!workspace) fail(404, "not_found");
    const syncId = c.req.param("id")?.toLowerCase();
    if (syncId && !z.uuid().safeParse(syncId).success) fail(404, "not_found");
    const draftId = c.req.param("draftId")?.toLowerCase();
    if (draftId && !z.uuid().safeParse(draftId).success) fail(404, "not_found");
    const principal = principals.get(c.req.raw);
    const actor = actorOf(principal, workspace.id);
    const reviewer = actor.operator && (!ownersOnly || principal?.orgRole === "owner");
    return { workspaceId: workspace.id, syncId, draftId, actor: { ...actor, ownersOnly, reviewer } };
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
  const detail = async (c: Context, download: boolean) => {
    const { workspaceId, syncId, draftId, actor } = await context(c);
    if (download && !actor.operator) fail(403, "forbidden");
    if (!draftId) fail(404, "not_found");
    const [row] = await records(deps).where(and(scope(workspaceId, syncId), eq(drafts.id, draftId)));
    if (!row) fail(404, "not_found");
    const routes = await routing(deps, workspaceId, false);
    const now = nowOf(deps);
    if (!download) return c.json(view(row.draft, row, routes, actor, now));
    if (!resource(row, routes, now).eligible) fail(409, "draft_not_exportable");
    return c.json(exportChange(row.draft, row.sync));
  };
  admin.get("/workspaces/:ws/retl/syncs/:id/drafts/:draftId", c => detail(c, false));
  admin.get("/workspaces/:ws/retl/syncs/:id/drafts/:draftId/export", c => detail(c, true));
  admin.get("/workspaces/:ws/retl/syncs/:id/drafts/:draftId/query", async c => {
    const { workspaceId, syncId, draftId, actor } = await context(c);
    if (!actor.operator) fail(403, "forbidden");
    if (!syncId || !draftId) fail(404, "not_found");
    const [draft] = await deps.db.select().from(drafts).where(and(scope(workspaceId, syncId), eq(drafts.id, draftId)));
    if (!draft?.proposedQuerySql) fail(404, "not_found");
    return c.json({
      id: draft.id, sync_id: draft.syncId, draft_version: draftVersion(draft),
      before_sql: draft.beforeQuerySql, after_sql: draft.proposedQuerySql,
    });
  });
  const draftBody = (c: Context) => c.req.text().then(parseUniqueJson).catch(() => null);
  admin.post("/workspaces/:ws/retl/syncs/:id/drafts/preview", async c => {
    const { workspaceId, syncId, actor } = await context(c);
    if (!syncId) fail(404, "not_found");
    if (!actor.operator) fail(403, "forbidden");
    const input = promotionRequest.safeParse(await draftBody(c));
    if (!input.success) fail(400, "invalid_body");
    const check = await inspect(deps, { workspaceId, syncId }, actor, { kind: "preview", input: input.data }, false);
    if (check.kind !== "submit") fail(409, "sync_changed_or_unavailable");
    const { proposed, previewVersion } = check;
    return c.json({
      sync_id: syncId, preview_version: previewVersion,
      ...(proposed.mappingField ? { mapping_change: {
        field: proposed.mappingField, before: proposed.beforeColumn, after: proposed.proposedColumn,
      } } : {
        before_schedule_minutes: proposed.beforeScheduleMinutes, proposed_schedule_minutes: proposed.proposedScheduleMinutes,
      }),
    });
  });

  const mutate = async (c: Context, kind: Change["kind"]) => {
    const { workspaceId, syncId, draftId, actor } = await context(c);
    if (!syncId) fail(404, "not_found");
    if (!actor.operator) fail(403, "forbidden");
    const body = await draftBody(c);
    let change: Change;
    if (kind === "submit") {
      const input = proposal.safeParse(body);
      if (!input.success) fail(400, "invalid_body");
      change = { kind, input: input.data };
    } else {
      if (!draftId) fail(404, "not_found");
      const input = review.safeParse(body);
      if (!input.success) fail(400, "invalid_body");
      change = { kind, id: draftId, input: input.data };
    }
    const receipt = (draft: ReturnType<typeof view>) => {
      if (!("promotion" in change.input)) return c.json(draft);
      // Older v1 promotion clients require an exact receipt. GET still exposes current permissions.
      const { can_withdraw: _withdraw, review_policy: _policy, ...v1 } = draft;
      return c.json(v1);
    };
    const target = { workspaceId, syncId };
    const preview = await inspect(deps, target, actor, change, false);
    if (preview.kind === "replay") return receipt(preview.snapshot);
    const previous = preview.kind === "submit" ? preview.previous : undefined;
    const proposed = preview.kind === "submit" ? preview.proposed : preview.draft;
    const sql = proposed.proposedQuerySql;
    const subject = sql ? "test model query" : proposed.mappingField ? "test profile mapping" : "test schedule";
    return governAdminMutation(c, deps, {
      workspaceId, actionType: "connections.config.apply", riskTier: "medium",
      summary: { submit: "Propose", approve: "Approve", reject: "Reject", withdraw: "Withdraw" }[kind] + " a " + subject,
      impactPreview: { operation: kind, test_mode: true, sync_id: syncId,
        ...(preview.kind === "decision" && { draft_id: preview.draft.id }),
        ...(sql ? { query_sha256: sha256Hex(sql) }
          : proposed.mappingField ? { field: proposed.mappingField, removes_mapping: proposed.proposedColumn === null }
          : { current_schedule_minutes: preview.current.sync.scheduleMinutes, schedule_minutes: proposed.proposedScheduleMinutes }),
      },
      idempotencyKey: (sql ? "query-" : proposed.mappingField ? "mapping-" : "schedule-") +
        sha256Hex(canonicalJson([workspaceId, syncId, actor.hash, change, previous, preview.version])),
    }, async () => {
      if (preview.kind === "submit" && proposed.proposedColumn !== null) {
        const { sync } = preview.current;
        try {
          await previewProfileRows({ ...sync, columnMapping: updatedMapping(sync, proposed) }, deps);
        } catch {
          fail(400, "mapping_preview_failed");
        }
      }
      const queryReview = sql && (kind === "submit" || kind === "approve")
        ? await reviewQuery(deps, preview.current.sync, preview.routes, sql) : undefined;
      return receipt(await applyChange(deps, target, actor, change, preview.version, previous, queryReview));
    });
  };
  admin.post("/workspaces/:ws/retl/syncs/:id/drafts", c => mutate(c, "submit"));
  admin.post("/workspaces/:ws/retl/syncs/:id/drafts/:draftId/approve", c => mutate(c, "approve"));
  admin.post("/workspaces/:ws/retl/syncs/:id/drafts/:draftId/reject", c => mutate(c, "reject"));
  admin.post("/workspaces/:ws/retl/syncs/:id/drafts/:draftId/withdraw", c => mutate(c, "withdraw"));
}
