// Complete Composable CDP Admin CRUD, Profile 360, Audience Explainability, and Journey Lifecycle HTTP routes.
// Mounted strictly inside `mountAdminCdpRoutes()` ONLY when `deps.cdpEnabled === true` (returns 404 cdp_disabled when off).
import { createHash, randomUUID } from "node:crypto";
import {
  applyProfilePatch,
  assertAudienceIrBounds,
  AudienceCompileError,
  AudienceIRSchema,
  audienceParentModel,
  classifyPortabilityTier,
  evaluateColumnAccess,
  filterRowByPrivacy,
  filterTraitsByPrivacy,
  JourneyGraphSchema,
  LIST_LABEL_HIDDEN,
  LIST_LABEL_SPACES,
  listLabelKey,
  PostgresJourneyRunner,
  PostgresWarehouseDriver,
  resolveConsentState,
  validateJourneyGraph,
} from "@archwayai/connections-cdp";
import type { AudienceCondition, AudienceIR, ConsentLedgerEntry, ProfilePatchOp, SchemaGraph } from "@archwayai/connections-cdp";
import { CdpListSchema } from "@archwayai/connections-sdk";
import { canonicalPhoneDigits, legacyPhonePersonKeys } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { decodeCursor, encodeCursor, MAX_CURSOR_LENGTH } from "./keyset-cursor.ts";
import type { Context, Hono } from "hono";
import { z } from "zod";
import { matchesJourneyReview, ReviewBinding } from "./review-context.ts";
import type { ConfigAuditActor } from "../config-as-code.ts";
import { withScopedClient } from "../db/client.ts";
import { governAdminMutation } from "../governance/routes.ts";
import type { Deps } from "../deps.ts";
import { inTransaction, nowOf } from "../deps.ts";
import { acquireErasureLocks, canonicalUuid, erasureGuardsForKeys, erasureHashOf, hasAnyErasureTombstone, isProfileTombstoned, profileLockKey } from "../lifecycle.ts";
import { errorFacts } from "../safe-error.ts";
import { canonicalJson } from "../retl/runner.ts";
import { loadDataGraph, loadDataGraphSnapshot, materializerLockKey, validateDataGraph, validateDataGraphStorage } from "./data-graph.ts";
import { invalidateProfileDecisionCache } from "./decision-api.ts";
import { loadWorkspaceFrequencyCapPolicy, mapJourneyChannelToCapChannel, recordFrequencyCapSend, reserveFrequencyCapSend } from "./frequency-cap-runtime.ts";
import { moveMemberships, refuseUnsafeLink } from "./idr.ts";
import { revokeCohorts, syncReviewLockKey } from "./cohort-sync.ts";
import { liveJourneysStartingOn } from "./journey-enroll.ts";
import { materializeWorkspaceCdp } from "./materializer.ts";
import { planWorkspaceAudiences } from "./audience-plan.ts";
import type { SavedAudienceRow } from "./audience-plan.ts";
import { subscriptionTestReceiver } from "./klaviyo-subscriptions.ts";
import { mountProfileRoutesExt } from "./profile-routes-ext.ts";
import { CONSENT_CHANNELS, ProfileUpsertSchema, upsertProfile } from "./profile-upsert.ts";
import { requireTcpaEvidence, TcpaEvidenceSchema } from "./tcpa.ts";

// Read the publication flag and the cache in the same PostgreSQL snapshot. Legacy
// workspaces without a saved graph have no rebuild barrier.
const membershipsReady = (workspaceId: string) =>
  sql`NOT EXISTS (SELECT 1 FROM cdp_data_graphs WHERE workspace_id=${workspaceId}::uuid AND NOT audiences_ready)`;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// Cover policy changes as well as the definition. xmin also detects a replacement
// with identical fields and timestamp (including a change followed by a revert).
const AUDIENCE_REVISION_SQL = `encode(sha256(convert_to(jsonb_build_array(
  workspace_id, audience_id, name, portability_tier, ir_json, priority_list_id,
  priority_rank, holdout_pct, holdout_salt, graph_usable, xmin::text
)::text, 'UTF8')), 'hex')`;

const revisionDigest = z.string().regex(/^[a-f0-9]{64}$/);
const revisionRequest = z.strictObject({
  editor: z.literal("single_rule").optional(),
  action: z.enum(["preview", "apply"]),
  expected_revision: revisionDigest,
  expected_lists: z.array(z.strictObject({
    list_id: z.string().uuid().transform(canonicalUuid),
    name: CdpListSchema.shape.name,
  })).max(2).refine(lists => new Set(lists.map(list => list.list_id)).size === lists.length).optional(),
  preview_id: revisionDigest.optional(),
  name: z.string().trim().min(1).max(200),
  ir: AudienceIRSchema,
});

function editableRules(node: AudienceCondition): boolean {
  if (node.kind === "group") return node.children.every(editableRules);
  return ["object", "event", "property", "trait", "consent", "list_ref"].includes(node.kind);
}

// A string in the IR can still be coerced to a number, boolean or timestamp by the compiler.
const textPredicate = z.object({
  kind: z.literal("property"), op: z.literal("eq"), property: z.string(), value: z.string().regex(/^[^\r\n]*$/),
});
const catalogPredicate = z.object({
  parentModel: z.literal("customers"),
  root: z.object({ kind: z.literal("group"), children: z.tuple([textPredicate]) }),
});

function isTextField(graph: SchemaGraph, field: string): boolean {
  const columns = graph.models[audienceParentModel(graph, "customers")]?.columns;
  return !!columns && Object.hasOwn(columns, field) && columns[field]?.valueType === "string";
}

function supportsSingleRule(graph: SchemaGraph, root: AudienceCondition): boolean {
  if (root.kind !== "group" || root.op !== "and" || root.negated || root.children.length !== 1) return false;
  const node = root.children[0]!;
  if (node.kind === "list_ref" || node.kind === "event") return true;
  return node.kind === "property" && textPredicate.safeParse(node).success && isTextField(graph, node.property);
}

function referencedListIds(node: AudienceCondition): string[] {
  if (node.kind === "group") return node.children.flatMap(referencedListIds);
  return node.kind === "list_ref" ? [canonicalUuid(node.listId)] : [];
}

const sha256Hex = (v: string): string => createHash("sha256").update(v, "utf8").digest("hex");
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ALLOWED_RUN_STATUSES = new Set([
  "running",
  "waiting_time",
  "waiting_event",
  "waiting_delivery",
  "awaiting_review",
  "exited",
  "completed",
  "failed",
]);

class OwnershipConflictError extends Error {
  readonly code: string;
  constructor(code: string) {
    super(code);
    this.name = "OwnershipConflictError";
    this.code = code;
  }
}

const PatchOpSchema: z.ZodType<ProfilePatchOp> = z.discriminatedUnion("op", [
  z.object({ op: z.literal("set"), key: z.string().min(1).max(64).refine((k) => !FORBIDDEN_KEYS.has(k)), value: z.unknown() }),
  z.object({ op: z.literal("setOnce"), key: z.string().min(1).max(64).refine((k) => !FORBIDDEN_KEYS.has(k)), value: z.unknown() }),
  z.object({ op: z.literal("add"), key: z.string().min(1).max(64).refine((k) => !FORBIDDEN_KEYS.has(k)), delta: z.number().finite() }),
  z.object({ op: z.literal("append"), key: z.string().min(1).max(64).refine((k) => !FORBIDDEN_KEYS.has(k)), value: z.unknown() }),
  z.object({ op: z.literal("prepend"), key: z.string().min(1).max(64).refine((k) => !FORBIDDEN_KEYS.has(k)), value: z.unknown() }),
  z.object({ op: z.literal("prependOnce"), key: z.string().min(1).max(64).refine((k) => !FORBIDDEN_KEYS.has(k)), value: z.unknown() }),
  z.object({ op: z.literal("remove"), key: z.string().min(1).max(64).refine((k) => !FORBIDDEN_KEYS.has(k)), value: z.unknown() }),
  z.object({ op: z.literal("unset"), key: z.string().min(1).max(64).refine((k) => !FORBIDDEN_KEYS.has(k)) }),
  z.object({ op: z.literal("max"), key: z.string().min(1).max(64).refine((k) => !FORBIDDEN_KEYS.has(k)), value: z.number().finite() }),
  z.object({ op: z.literal("min"), key: z.string().min(1).max(64).refine((k) => !FORBIDDEN_KEYS.has(k)), value: z.number().finite() }),
  z.object({ op: z.literal("clearAll") }),
]);

function describeNode(node: AudienceCondition): string {
  switch (node.kind) {
    case "group":
      return `${node.op.toUpperCase()} (${node.children.length} clauses)`;
    case "property":
      return `${node.property} ${node.op}${node.value !== undefined ? ` ${JSON.stringify(node.value)}` : ""}`;
    case "trait":
      return `trait.${node.trait} ${node.op}${node.value !== undefined ? ` ${JSON.stringify(node.value)}` : ""}`;
    case "relation":
      return `${node.relation} ${node.quantifier.op}${node.quantifier.count !== undefined ? ` ${node.quantifier.count}` : ""}`;
    case "event":
      return `event:${node.eventName} ${node.quantifier.op} ${node.quantifier.value}`;
    case "completed_sequence":
      return `sequence(${node.steps.map((s) => (s.negated ? `!${s.eventName}` : s.eventName)).join(" -> ")})`;
    case "audience_ref":
      return `audience:${node.audienceId} (${node.member ? "member" : "not_member"})`;
    case "consent":
      return `consent:${node.channel}:${node.purpose ?? "*"} == ${node.status}`;
    case "list_ref":
      return `list:${node.listId} (${node.member ? "member" : "not_member"})`;
    case "object":
      return `object:${node.slug} (${node.exists ? "exists" : "not_exists"})`;
  }
}

export function mountAdminCdpCrudRoutes(
  admin: Hono,
  deps: Deps,
  workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
  getAuditActor?: (c: Context) => ConfigAuditActor | undefined,
): void {
  admin.get("/workspaces/:ws/cdp/data-graph", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    return c.json(await loadDataGraph(deps.db, w.id, false));
  });

  admin.put("/workspaces/:ws/cdp/data-graph", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const raw = await c.req.json().catch(() => null);
    const envelope = z.strictObject({ graph: z.unknown() }).safeParse(raw);
    const parsed = validateDataGraph(envelope.success ? envelope.data.graph : raw);
    if (!parsed.success) return c.json({ error: "invalid_data_graph", issues: parsed.issues }, 400);
    const { graph, isDefault } = parsed;
    const version = await inTransaction(deps, async (tx) => {
      await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${materializerLockKey(w.id)}, 0))`);
      if (!isDefault && !(await validateDataGraphStorage(tx.db, graph))) return undefined;
      const prev = await loadDataGraph(tx.db, w.id, false);
      const changed = canonicalJson(prev.graph) !== canonicalJson(graph);
      const nowIso = nowOf(deps).toISOString();
      const updatedBy = getAuditActor?.(c)?.actorId ?? "admin";
      const result = await tx.db.execute<{ version: number }>(sql`
        INSERT INTO cdp_data_graphs (workspace_id, version, graph_json, updated_at, updated_by, audiences_ready)
        VALUES (${w.id}::uuid, 1, ${JSON.stringify(graph)}::jsonb, ${nowIso}::timestamptz, ${updatedBy}, ${!changed})
        ON CONFLICT (workspace_id) DO UPDATE SET version = cdp_data_graphs.version + 1,
          graph_json = EXCLUDED.graph_json, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by,
          audiences_ready = cdp_data_graphs.audiences_ready AND EXCLUDED.audiences_ready
        RETURNING version
      `);
      if (changed) {
        // Old results cannot carry forward the permissions of a superseded graph.
        await tx.db.execute(sql`UPDATE cdp_computed_traits SET enabled=false,updated_at=now()
          WHERE workspace_id=${w.id} AND enabled`);
        await tx.db.execute(sql`WITH stale AS (
          DELETE FROM cdp_profile_computed_traits WHERE workspace_id=${w.id} RETURNING profile_id,trait_key
        ), keys AS (SELECT profile_id,array_agg(trait_key) AS names FROM stale GROUP BY profile_id)
        UPDATE cdp_profiles p SET traits_cache=p.traits_cache - keys.names FROM keys
          WHERE p.workspace_id=${w.id} AND p.profile_id=keys.profile_id`);
        const definitions = await tx.db.execute<SavedAudienceRow>(sql`
          SELECT audience_id, name, ir_json FROM cdp_audiences WHERE workspace_id = ${w.id}::uuid
        `);
        const effective = await loadDataGraph(tx.db, w.id);
        const plan = planWorkspaceAudiences(definitions.rows, effective.graph, w.id, nowIso);
        const validIds = plan.filter((audience) => audience.compiled).map((audience) => audience.audienceId);
        await tx.db.execute(sql`UPDATE cdp_audiences SET graph_usable = audience_id = ANY(${sql.param(validIds)}::uuid[])
          WHERE workspace_id = ${w.id}::uuid AND graph_usable <> (audience_id = ANY(${sql.param(validIds)}::uuid[]))`);
        await tx.db.execute(sql`UPDATE cdp_profiles
          SET previous_audiences_cache = coalesce(previous_audiences_cache, audiences_cache), audiences_cache = '{}'::jsonb
          WHERE workspace_id = ${w.id}::uuid AND audiences_cache <> '{}'::jsonb`);
        await tx.db.execute(sql`SELECT cdp_revoke_members(${w.id},ARRAY(
          SELECT DISTINCT profile_id FROM cdp_sync_members WHERE workspace_id=${w.id}),${nowIso})`);
      }
      return result.rows[0]!.version;
    });
    if (version === undefined) return c.json({ error: "invalid_data_graph_storage" }, 400);
    invalidateProfileDecisionCache(w.id, { settle: false });
    return c.json({ graph, version, isDefault });
  });

  // ---------------------------------------------------------------------------
  // 1. Profiles & Profile 360 CRUD + Governed Manual Merge + Consent/Endpoints
  // ---------------------------------------------------------------------------

  admin.get("/workspaces/:ws/cdp/profiles", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const limit = Math.max(1, Math.min(200, Number(c.req.query("limit") ?? 50) || 50));
    const offset = Math.max(0, Number(c.req.query("offset") ?? 0) || 0);
    const emailQuery = c.req.query("email")?.trim().toLowerCase();
    const customerIdQuery = c.req.query("customer_id")?.trim();
    const searchQuery = c.req.query("search")?.trim();
    const audienceIdQuery = c.req.query("audience_id")?.trim();
    const { graph, isDefault } = await loadDataGraph(deps.db, w.id);
    const includeSuppressed = c.req.query("include_suppressed") === "true";

    const conds = [sql`p.workspace_id = ${w.id}::uuid`];
    if (!includeSuppressed) conds.push(sql`p.suppressed_at IS NULL`);
    if (emailQuery) {
      const eh = sha256Hex(emailQuery);
      conds.push(
        sql`EXISTS (SELECT 1 FROM cdp_identities i WHERE i.workspace_id = p.workspace_id AND i.profile_id = p.profile_id AND i.id_type = 'email_hash' AND i.id_value_norm = ${eh})`,
      );
    }
    if (customerIdQuery) {
      conds.push(
        sql`EXISTS (SELECT 1 FROM cdp_identities i WHERE i.workspace_id = p.workspace_id AND i.profile_id = p.profile_id AND i.id_type IN ('customer_id', 'external_id') AND i.id_value_norm = ${customerIdQuery})`,
      );
    }
    if (searchQuery) {
      const searchConds = [];
      if (UUID_RE.test(searchQuery)) {
        searchConds.push(sql`p.profile_id = ${canonicalUuid(searchQuery)}::uuid`);
      }
      if (searchQuery.includes("@")) {
        const eh = sha256Hex(searchQuery.toLowerCase());
        searchConds.push(
          sql`EXISTS (SELECT 1 FROM cdp_identities i WHERE i.workspace_id = p.workspace_id AND i.profile_id = p.profile_id AND i.id_type = 'email_hash' AND i.id_value_norm = ${eh})`,
        );
      }
      searchConds.push(
        sql`EXISTS (SELECT 1 FROM cdp_identities i WHERE i.workspace_id = p.workspace_id AND i.profile_id = p.profile_id AND i.id_type IN ('customer_id', 'external_id', 'instance_id') AND i.id_value_norm = ${searchQuery})`,
      );
      const escapedLike = `%${searchQuery.replace(/[\\%_]/g, "\\$&")}%`;
      for (const key of ["first_name", "last_name"]) {
        if (isDefault || evaluateColumnAccess(graph, graph.parentModel, key, "segmentation").allowed) {
          searchConds.push(sql`jsonb_typeof(p.attributes -> ${key}::text) = 'string'
            AND (p.attributes ->> ${key}::text) ILIKE ${escapedLike} ESCAPE '\\'`);
        }
      }
      conds.push(sql`(${sql.join(searchConds, sql` OR `)})`);
    }
    if (audienceIdQuery && UUID_RE.test(audienceIdQuery)) {
      const aid = canonicalUuid(audienceIdQuery);
      conds.push(membershipsReady(w.id));
      conds.push(sql`(p.audiences_cache ->> ${aid}) = 'true'`);
    }

    const whereSql = sql.join(conds, sql` AND `);
    const res = await deps.db.execute<{
      profile_id: string;
      collection: string;
      identity_count: number;
      attributes: Record<string, unknown>;
      traits_cache: Record<string, unknown>;
      audiences_cache: Record<string, unknown>;
      suppressed_at: Date | string | null;
      created_at: Date | string;
      updated_at: Date | string;
    }>(
      sql`SELECT p.profile_id, p.collection, p.attributes, p.traits_cache,
            (SELECT count(*)::integer FROM cdp_identities i
              WHERE i.workspace_id = p.workspace_id AND i.profile_id = p.profile_id) AS identity_count,
            CASE WHEN ${membershipsReady(w.id)} THEN p.audiences_cache ELSE '{}'::jsonb END AS audiences_cache,
            p.suppressed_at, p.created_at, p.updated_at
          FROM cdp_profiles p
          WHERE ${whereSql}
          ORDER BY p.updated_at DESC, p.profile_id ASC
          LIMIT ${limit} OFFSET ${offset}`,
    );

    const profiles = res.rows.map((r) => ({
      profile_id: String(r.profile_id),
      collection: String(r.collection),
      identity_count: r.identity_count,
      attributes: filterRowByPrivacy(graph, graph.parentModel, r.attributes ?? {}, "internal_personalization").row,
      traits: isDefault ? r.traits_cache ?? {} : filterTraitsByPrivacy(graph, r.traits_cache ?? {}, "personalization"),
      audiences: r.audiences_cache ?? {},
      suppressed: r.suppressed_at !== null,
      created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      updated_at: r.updated_at instanceof Date ? r.updated_at.toISOString() : String(r.updated_at),
    }));
    return c.json({ workspace_id: w.id, count: profiles.length, limit, offset, profiles });
  });

  admin.get("/workspaces/:ws/cdp/profiles/:profileId", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawPid = c.req.param("profileId");
    if (!UUID_RE.test(rawPid)) return c.json({ error: "not_found" }, 404);
    const profileId = canonicalUuid(rawPid);
    const tombstoneHashes = [erasureHashOf(`profile:${profileId}`), erasureHashOf(`uid:${profileId}`)];

    type ProfileBundle = {
      profile_id: string;
      collection: string;
      attributes: Record<string, unknown> | null;
      traits_cache: Record<string, unknown> | null;
      trait_computed_at: Record<string, string>;
      audiences_cache: Record<string, unknown> | null;
      suppressed_at: string | null;
      created_at: string;
      updated_at: string;
      identities: Array<{ id_type: string; id_value_norm: string; priority: number; first_seen_at: string; last_seen_at: string }>;
      endpoints: Array<{ endpoint_id: string; channel: string; address_or_token: string; status: string; locale: string | null; timezone: string | null; last_seen_at: string }>;
      consent: Array<{ channel: string; purpose: string; status: string; source: string; effective_at: string }>;
      recent_events: Array<{ event_id: string; event_name: string; effective_at: string; properties: Record<string, unknown> }>;
      orders: Array<{ order_id: string; total_minor: string | number; currency: string; status: string; created_at: string }>;
      merges: Array<{ merge_id: string; from_profile_id: string; to_profile_id: string; reason: string; merged_at: string }>;
      journey_runs: Array<{ run_id: string; journey_id: string; current_node_id: string; status: string; next_wake_at: string | null; updated_at: string }>;
    };

    const [bundleRes, graphSnapshot] = await Promise.all([
      deps.db.execute<{ tombstoned: boolean; profile: ProfileBundle | null }>(
        sql`SELECT
              EXISTS (
                SELECT 1 FROM privacy_erasure_tombstones
                WHERE workspace_id = ${w.id}::uuid AND person_key_hash = ANY(${sql.param(tombstoneHashes)}::text[])
              ) AS tombstoned,
              (SELECT row_to_json(pr) FROM (
                SELECT p.profile_id, p.collection, p.attributes, p.traits_cache,
                       coalesce((
                         SELECT jsonb_object_agg(t.trait_key, t.computed_at)
                         FROM cdp_profile_computed_traits t
                         WHERE t.workspace_id = p.workspace_id AND t.profile_id = p.profile_id
                           AND t.value_json = (p.traits_cache -> t.trait_key)
                       ), '{}'::jsonb) AS trait_computed_at,
                       CASE WHEN ${membershipsReady(w.id)} THEN p.audiences_cache ELSE '{}'::jsonb END AS audiences_cache,
                       p.suppressed_at, p.created_at, p.updated_at,
                       coalesce((SELECT jsonb_agg(r) FROM (
                         SELECT id_type, id_value_norm, priority, first_seen_at, last_seen_at
                         FROM cdp_identities WHERE workspace_id = p.workspace_id AND profile_id = p.profile_id
                         ORDER BY priority ASC, first_seen_at ASC
                       ) r), '[]'::jsonb) AS identities,
                       coalesce((SELECT jsonb_agg(r) FROM (
                         SELECT endpoint_id, channel, address_or_token, status, locale, timezone, last_seen_at
                         FROM cdp_channel_endpoints WHERE workspace_id = p.workspace_id AND profile_id = p.profile_id
                         ORDER BY last_seen_at DESC
                       ) r), '[]'::jsonb) AS endpoints,
                       coalesce((SELECT jsonb_agg(r) FROM (
                         SELECT channel, purpose, status, source, effective_at
                         FROM cdp_effective_consent WHERE workspace_id = p.workspace_id AND profile_id = p.profile_id
                         ORDER BY effective_at ASC
                       ) r), '[]'::jsonb) AS consent,
                       coalesce((SELECT jsonb_agg(r) FROM (
                         SELECT event_id, event_name, effective_at, properties
                         FROM cdp_events WHERE workspace_id = p.workspace_id AND profile_id = p.profile_id
                         ORDER BY effective_at DESC LIMIT 50
                       ) r), '[]'::jsonb) AS recent_events,
                       coalesce((SELECT jsonb_agg(r) FROM (
                         SELECT order_id, total_minor, currency, status, created_at
                         FROM commerce_orders WHERE workspace_id = p.workspace_id AND profile_id = p.profile_id
                         ORDER BY created_at DESC LIMIT 25
                       ) r), '[]'::jsonb) AS orders,
                       coalesce((SELECT jsonb_agg(r) FROM (
                         SELECT merge_id, from_profile_id, to_profile_id, reason, merged_at
                         FROM cdp_profile_merges WHERE workspace_id = p.workspace_id AND (to_profile_id = p.profile_id OR from_profile_id = p.profile_id)
                         ORDER BY merged_at DESC LIMIT 25
                       ) r), '[]'::jsonb) AS merges,
                       coalesce((SELECT jsonb_agg(r) FROM (
                         SELECT run_id, journey_id, current_node_id, status, next_wake_at, updated_at
                         FROM journey_runs WHERE workspace_id = p.workspace_id AND profile_id = p.profile_id
                         ORDER BY updated_at DESC LIMIT 25
                       ) r), '[]'::jsonb) AS journey_runs
                FROM cdp_profiles p
                WHERE p.workspace_id = ${w.id}::uuid AND p.profile_id = ${profileId}::uuid
                LIMIT 1
              ) pr) AS profile`,
      ),
      loadDataGraph(deps.db, w.id),
    ]);

    const bundle = bundleRes.rows[0];
    if (bundle?.tombstoned) return c.json({ error: "profile_erased" }, 404);
    const prof = bundle?.profile;
    if (!prof) return c.json({ error: "not_found" }, 404);

    const nowIso = nowOf(deps).toISOString();
    const consentEntries: ConsentLedgerEntry[] = prof.consent.map((r) => ({
      channel: r.channel as ConsentLedgerEntry["channel"],
      purpose: String(r.purpose),
      status: r.status as ConsentLedgerEntry["status"],
      effectiveAt: new Date(r.effective_at).toISOString(),
    }));

    const { graph, isDefault } = graphSnapshot;
    const traits = isDefault ? prof.traits_cache ?? {} : filterTraitsByPrivacy(graph, prof.traits_cache ?? {}, "personalization");
    const computed = Object.entries(prof.trait_computed_at)
      .filter(([key]) => Object.hasOwn(traits, key))
      .map(([key, timestamp]) => [key, new Date(timestamp).toISOString()]);
    return c.json({
      profile_id: profileId,
      collection: String(prof.collection),
      ...(deps.klaviyoSubscriptionTest && await subscriptionTestReceiver(deps, w.id) && { klaviyo_subscription_test: true }),
      as_of: nowIso,
      suppressed: prof.suppressed_at !== null,
      attributes: filterRowByPrivacy(graph, graph.parentModel, prof.attributes ?? {}, "internal_personalization").row,
      traits,
      trait_computed_at: Object.fromEntries(computed),
      audiences: prof.audiences_cache ?? {},
      identities: prof.identities,
      endpoints: prof.endpoints,
      consent_state: resolveConsentState(consentEntries, nowIso),
      recent_events: isDefault ? prof.recent_events : prof.recent_events.map((row) => filterRowByPrivacy(graph, "events", row, "personalization").row),
      orders: (isDefault || graph.models.orders?.tableName === "commerce_orders" ? prof.orders : []).map((order) => {
        const row = { ...order, total_minor: Number(order.total_minor) };
        return isDefault ? row : filterRowByPrivacy(graph, "orders", row, "personalization").row;
      }),
      merges: prof.merges,
      journey_runs: prof.journey_runs,
      created_at: new Date(prof.created_at).toISOString(),
      updated_at: new Date(prof.updated_at).toISOString(),
    });
  });

  admin.post("/workspaces/:ws/cdp/profiles", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = ProfileUpsertSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    const result = await upsertProfile(deps, w.id, body.data);
    if (result.status === 409) return c.json({ error: result.error }, 409);
    return c.json({ profile_id: result.profile_id }, 201);
  });

  admin.patch("/workspaces/:ws/cdp/profiles/:profileId", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawPid = c.req.param("profileId");
    if (!UUID_RE.test(rawPid)) return c.json({ error: "not_found" }, 404);
    const profileId = canonicalUuid(rawPid);
    const body = z
      .object({
        ops: z.array(PatchOpSchema).max(50).optional(),
        suppressed: z.boolean().optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);

    const nowIso = nowOf(deps).toISOString();
    const out = await inTransaction(deps, async (tx) => {
      await acquireErasureLocks(tx.db, [profileLockKey(w.id, profileId)]);
      if (await isProfileTombstoned(tx.db, w.id, profileId)) return { status: "erased" as const };
      const cur = await tx.db.execute<{ attributes: Record<string, unknown>; suppressed_at: Date | string | null }>(
        sql`SELECT attributes, suppressed_at FROM cdp_profiles WHERE workspace_id = ${w.id}::uuid AND profile_id = ${profileId}::uuid LIMIT 1`,
      );
      if (!cur.rows[0]) return { status: "not_found" as const };
      const nextAttrs = body.data.ops && body.data.ops.length > 0 ? applyProfilePatch(cur.rows[0].attributes ?? {}, body.data.ops) : (cur.rows[0].attributes ?? {});
      const nextSuppressed =
        body.data.suppressed === undefined
          ? cur.rows[0].suppressed_at
          : body.data.suppressed
            ? nowIso
            : null;
      await tx.db.execute(
        sql`UPDATE cdp_profiles
            SET attributes = ${JSON.stringify(nextAttrs)}::jsonb,
                suppressed_at = ${nextSuppressed}::timestamptz,
                updated_at = ${nowIso}::timestamptz
            WHERE workspace_id = ${w.id}::uuid AND profile_id = ${profileId}::uuid`,
      );
      if (body.data.suppressed) await revokeCohorts(tx, w.id, [profileId]);
      return { status: "ok" as const, attributes: nextAttrs, suppressed: nextSuppressed !== null };
    });
    if (out.status === "erased") return c.json({ error: "profile_erased" }, 404);
    if (out.status === "not_found") return c.json({ error: "not_found" }, 404);
    invalidateProfileDecisionCache(w.id, { settle: false });
    const { graph } = await loadDataGraph(deps.db, w.id);
    return c.json({
      profile_id: profileId,
      suppressed: out.suppressed,
      attributes: filterRowByPrivacy(graph, graph.parentModel, out.attributes, "internal_personalization").row,
    });
  });

  admin.post("/workspaces/:ws/cdp/profiles/merge", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = z
      .object({
        from_profile_id: z.string().uuid(),
        to_profile_id: z.string().uuid(),
        reason: z.enum(["governed_manual_merge", "anon_to_known", "priority_demotion"]).default("governed_manual_merge"),
        base_receipt_id: z.string().max(128).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);

    const fromId = canonicalUuid(body.data.from_profile_id);
    const toId = canonicalUuid(body.data.to_profile_id);
    if (fromId === toId) return c.json({ error: "cannot_merge_same_profile" }, 400);
    const nowIso = nowOf(deps).toISOString();

    const mergeRes = await inTransaction(deps, async (tx) => {
      await acquireErasureLocks(tx.db, [profileLockKey(w.id, fromId), profileLockKey(w.id, toId)]);
      if ((await isProfileTombstoned(tx.db, w.id, fromId)) || (await isProfileTombstoned(tx.db, w.id, toId))) {
        return { ok: false as const, status: 409 as const, error: "profile_erased" };
      }
      const [fromRow, toRow] = await Promise.all([
        tx.db.execute<{ attributes: Record<string, unknown>; suppressed_at: Date | string | null }>(
          sql`SELECT attributes, suppressed_at FROM cdp_profiles WHERE workspace_id = ${w.id}::uuid AND profile_id = ${fromId}::uuid LIMIT 1`,
        ),
        tx.db.execute<{ attributes: Record<string, unknown>; suppressed_at: Date | string | null }>(
          sql`SELECT attributes, suppressed_at FROM cdp_profiles WHERE workspace_id = ${w.id}::uuid AND profile_id = ${toId}::uuid LIMIT 1`,
        ),
      ]);
      if (!fromRow.rows[0] || !toRow.rows[0]) {
        return { ok: false as const, status: 404 as const, error: "profile_not_found" };
      }

      if (await refuseUnsafeLink(tx, w.id, [toId, fromId], [], { merge: "all" })) {
        return { ok: false as const, status: 409 as const, error: "identity_policy_conflict" };
      }
      const setOnceOps: ProfilePatchOp[] = Object.entries(fromRow.rows[0].attributes ?? {})
        .filter(([k, v]) => !FORBIDDEN_KEYS.has(k) && v !== undefined && v !== null)
        .map(([key, value]) => ({ op: "setOnce" as const, key, value }));
      const mergedAttrs = applyProfilePatch(toRow.rows[0].attributes ?? {}, setOnceOps);
      const toSup = toRow.rows[0].suppressed_at ? new Date(toRow.rows[0].suppressed_at).toISOString() : null;
      const fromSup = fromRow.rows[0].suppressed_at ? new Date(fromRow.rows[0].suppressed_at).toISOString() : null;
      const mergedSup = toSup && fromSup ? (toSup <= fromSup ? toSup : fromSup) : (toSup ?? fromSup);
      const mergeId = randomUUID();
      await tx.db.execute(
        sql`UPDATE cdp_profiles
            SET attributes = ${JSON.stringify(mergedAttrs)}::jsonb,
                suppressed_at = ${mergedSup}::timestamptz,
                updated_at = ${nowIso}::timestamptz
            WHERE workspace_id = ${w.id}::uuid AND profile_id = ${toId}::uuid`,
      );
      await tx.db.execute(
        sql`INSERT INTO cdp_profile_merges (merge_id, workspace_id, from_profile_id, to_profile_id, reason, base_receipt_id, merged_at)
            VALUES (${mergeId}::uuid, ${w.id}::uuid, ${fromId}::uuid, ${toId}::uuid, ${body.data.reason}, ${body.data.base_receipt_id ?? null}, ${nowIso}::timestamptz)`,
      );
      await tx.db.execute(sql`UPDATE cdp_identities SET profile_id = ${toId}::uuid, last_seen_at = ${nowIso}::timestamptz WHERE workspace_id = ${w.id}::uuid AND profile_id = ${fromId}::uuid`);
      await tx.db.execute(sql`UPDATE cdp_events SET profile_id = ${toId}::uuid WHERE workspace_id = ${w.id}::uuid AND profile_id = ${fromId}::uuid`);
      await tx.db.execute(sql`UPDATE commerce_orders SET profile_id = ${toId}::uuid WHERE workspace_id = ${w.id}::uuid AND profile_id = ${fromId}::uuid`);
      await tx.db.execute(sql`UPDATE cdp_consent_ledger SET profile_id = ${toId}::uuid WHERE workspace_id = ${w.id}::uuid AND profile_id = ${fromId}::uuid`);
      await tx.db.execute(sql`UPDATE cdp_channel_endpoints SET profile_id = ${toId}::uuid, last_seen_at = ${nowIso}::timestamptz WHERE workspace_id = ${w.id}::uuid AND profile_id = ${fromId}::uuid`);
      await tx.db.execute(sql`UPDATE in_app_messages SET profile_id = ${toId}::uuid WHERE workspace_id = ${w.id}::uuid AND profile_id = ${fromId}::uuid`);
      const hasFreqSends = await tx.db.execute<{ exists: boolean }>(
        sql`SELECT to_regclass('public.cdp_frequency_sends') IS NOT NULL AS exists`,
      );
      if (hasFreqSends.rows[0]?.exists) {
        await tx.db.execute(sql`UPDATE cdp_frequency_sends SET profile_id = ${toId}::uuid WHERE workspace_id = ${w.id}::uuid AND profile_id = ${fromId}::uuid`);
      }
      await tx.db.execute(
        sql`INSERT INTO cdp_holdout_logs (workspace_id, audience_id, profile_id, arm, bucket, assigned_at)
            SELECT workspace_id, audience_id, ${toId}::uuid, arm, bucket, assigned_at
            FROM cdp_holdout_logs
            WHERE workspace_id = ${w.id}::uuid AND profile_id = ${fromId}::uuid
            ON CONFLICT (workspace_id, audience_id, profile_id) DO NOTHING`,
      );
      await tx.db.execute(sql`DELETE FROM cdp_holdout_logs WHERE workspace_id = ${w.id}::uuid AND profile_id = ${fromId}::uuid`);
      await tx.db.execute(
        sql`UPDATE journey_runs f
            SET profile_id = ${toId}::uuid, updated_at = ${nowIso}::timestamptz
            WHERE f.workspace_id = ${w.id}::uuid AND f.profile_id = ${fromId}::uuid
              AND NOT EXISTS (
                SELECT 1 FROM journey_runs t
                WHERE t.workspace_id = f.workspace_id
                  AND t.journey_id = f.journey_id
                  AND t.profile_id = ${toId}::uuid
                  AND ((t.correlation_key = f.correlation_key AND t.entry_seq = f.entry_seq) OR t.enrollment_key = f.enrollment_key)
              )`,
      );
      await tx.db.execute(
        sql`DELETE FROM journey_exit_subscriptions
            WHERE workspace_id = ${w.id}::uuid
              AND run_id IN (SELECT run_id FROM journey_runs WHERE workspace_id = ${w.id}::uuid AND profile_id = ${fromId}::uuid)`,
      );
      await tx.db.execute(
        sql`DELETE FROM journey_run_steps
            WHERE workspace_id = ${w.id}::uuid
              AND run_id IN (SELECT run_id FROM journey_runs WHERE workspace_id = ${w.id}::uuid AND profile_id = ${fromId}::uuid)`,
      );
      await tx.db.execute(sql`DELETE FROM journey_runs WHERE workspace_id = ${w.id}::uuid AND profile_id = ${fromId}::uuid`);
      await tx.db.execute(sql`UPDATE journey_exit_subscriptions SET profile_id = ${toId}::uuid WHERE workspace_id = ${w.id}::uuid AND profile_id = ${fromId}::uuid`);
      await moveMemberships(tx, w.id, fromId, toId);
      await revokeCohorts(tx, w.id, [fromId, toId]);
      await tx.db.execute(sql`DELETE FROM cdp_profiles WHERE workspace_id = ${w.id}::uuid AND profile_id = ${fromId}::uuid`);
      return { ok: true as const, mergeId };
    });
    if (!mergeRes.ok) return c.json({ error: mergeRes.error }, mergeRes.status);
    invalidateProfileDecisionCache(w.id, { settle: false });
    return c.json({ merge_id: mergeRes.mergeId, from_profile_id: fromId, to_profile_id: toId, merged_at: nowIso }, 201);
  });

  admin.post("/workspaces/:ws/cdp/profiles/:profileId/consent", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawPid = c.req.param("profileId");
    if (!UUID_RE.test(rawPid)) return c.json({ error: "not_found" }, 404);
    const profileId = canonicalUuid(rawPid);
    const body = z
      .object({
        channel: z.enum(CONSENT_CHANNELS),
        purpose: z.string().min(1).max(64).default("marketing"),
        status: z.enum(["subscribed", "not_subscribed", "unsubscribed", "suppressed", "pending_double_opt_in"]),
        source: z.string().min(1).max(64).default("admin_api"),
        endpoint_id: z.string().uuid().optional(),
        evidence: z.record(z.string(), z.unknown()).default({}),
        effective_at: z.iso.datetime({ offset: true }).optional(),
        tcpa_evidence: TcpaEvidenceSchema.optional(),
      })
      .superRefine(requireTcpaEvidence)
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    const evidence = body.data.tcpa_evidence ? { ...body.data.evidence, tcpa: body.data.tcpa_evidence } : body.data.evidence;

    const consentId = randomUUID();
    const effectiveAt = body.data.effective_at ?? nowOf(deps).toISOString();
    const out = await inTransaction(deps, async (tx) => {
      await acquireErasureLocks(tx.db, [profileLockKey(w.id, profileId)]);
      if (await isProfileTombstoned(tx.db, w.id, profileId)) return "erased" as const;
      const exists = await tx.db.execute<{ hit: number }>(
        sql`SELECT 1 AS hit FROM cdp_profiles WHERE workspace_id = ${w.id}::uuid AND profile_id = ${profileId}::uuid LIMIT 1`,
      );
      if (exists.rows.length === 0) return "not_found" as const;
      await tx.db.execute(
        sql`INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, endpoint_id, channel, purpose, status, source, evidence, effective_at)
            VALUES (${consentId}::uuid, ${w.id}::uuid, ${profileId}::uuid, ${body.data.endpoint_id ?? null}::uuid, ${body.data.channel}, ${body.data.purpose}, ${body.data.status}, ${body.data.source}, ${JSON.stringify(evidence)}::jsonb, ${effectiveAt}::timestamptz)`,
      );
      if (body.data.purpose === "marketing" && body.data.status !== "subscribed" && Date.parse(effectiveAt) <= nowOf(tx).getTime()) {
        await tx.db.execute(sql`SELECT cdp_recheck_member(${w.id},${profileId},${nowOf(tx).toISOString()}::timestamptz)`);
      }
      return "ok" as const;
    });
    if (out === "erased") return c.json({ error: "profile_erased" }, 409);
    if (out === "not_found") return c.json({ error: "not_found" }, 404);
    invalidateProfileDecisionCache(w.id, { settle: false });
    return c.json({ consent_id: consentId, profile_id: profileId, channel: body.data.channel, purpose: body.data.purpose, status: body.data.status, effective_at: effectiveAt }, 201);
  });

  admin.post("/workspaces/:ws/cdp/profiles/:profileId/endpoints", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawPid = c.req.param("profileId");
    if (!UUID_RE.test(rawPid)) return c.json({ error: "not_found" }, 404);
    const profileId = canonicalUuid(rawPid);
    const body = z
      .object({
        channel: z.enum(["email", "sms", "push_apns", "push_fcm", "push_web", "in_app_web", "in_app_mobile"]),
        address_or_token: z.string().min(1).max(512),
        status: z.enum(["active", "bounced", "unregistered", "revoked", "suppressed"]).default("active"),
        locale: z.string().max(32).optional(),
        timezone: z.string().max(64).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);

    const addrNorm = body.data.channel === "email"
      ? body.data.address_or_token.trim().toLowerCase()
      : body.data.channel === "sms"
        ? canonicalPhoneDigits(body.data.address_or_token) ?? body.data.address_or_token.replace(/\D/g, "")
        : body.data.address_or_token.trim();
    const addrHash = sha256Hex(addrNorm);
    const keyGuards = erasureGuardsForKeys(
      w.id,
      body.data.channel === "email" ? [`em:${addrHash}`]
        : body.data.channel === "sms" && addrNorm.length >= 7 ? [`ph:${addrHash}`, ...legacyPhonePersonKeys(body.data.address_or_token)] : [],
    );
    const lockKeys = [...new Set([...keyGuards.lockKeys, profileLockKey(w.id, profileId)])];
    const endpointId = randomUUID();
    const nowIso = nowOf(deps).toISOString();

    let out:
      | { status: "erased" }
      | { status: "not_found" }
      | { status: "conflict" }
      | { status: "ok"; endpointId: string };
    try {
      out = await inTransaction(deps, async (tx) => {
        await acquireErasureLocks(tx.db, lockKeys);
        if (
          (await isProfileTombstoned(tx.db, w.id, profileId)) ||
          (await hasAnyErasureTombstone(tx.db, w.id, keyGuards.tombstoneHashes))
        ) {
          return { status: "erased" as const };
        }
        const exists = await tx.db.execute<{ hit: number }>(
          sql`SELECT 1 AS hit FROM cdp_profiles WHERE workspace_id = ${w.id}::uuid AND profile_id = ${profileId}::uuid LIMIT 1`,
        );
        if (exists.rows.length === 0) return { status: "not_found" as const };
        if (body.data.channel === "email" || body.data.channel === "sms") {
          const idType = body.data.channel === "email" ? "email_hash" : "phone_hash";
          if (await refuseUnsafeLink(tx, w.id, [profileId], [{ idType, idValueNorm: addrHash }])) {
            return { status: "conflict" as const };
          }
        }
        const res = await tx.db.execute<{ endpoint_id: string }>(
          sql`INSERT INTO cdp_channel_endpoints (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, locale, timezone, status, last_seen_at, created_at)
              VALUES (${w.id}::uuid, ${endpointId}::uuid, ${profileId}::uuid, ${body.data.channel}, ${body.data.address_or_token.trim()}, ${addrHash}, ${body.data.locale ?? null}, ${body.data.timezone ?? null}, ${body.data.status}, ${nowIso}::timestamptz, ${nowIso}::timestamptz)
              ON CONFLICT (workspace_id, channel, address_hash) DO UPDATE
              SET status = EXCLUDED.status, locale = COALESCE(EXCLUDED.locale, cdp_channel_endpoints.locale), timezone = COALESCE(EXCLUDED.timezone, cdp_channel_endpoints.timezone), last_seen_at = EXCLUDED.last_seen_at
              WHERE cdp_channel_endpoints.profile_id = ${profileId}::uuid
              RETURNING endpoint_id`,
        );
        if (!res.rows[0]) return { status: "conflict" as const };
        if (body.data.channel === "email" || (body.data.channel === "sms" && addrNorm.length >= 7)) {
          const idType = body.data.channel === "email" ? "email_hash" : "phone_hash";
          const priority = body.data.channel === "email" ? 20 : 30;
          const idRes = await tx.db.execute<{ profile_id: string }>(
            sql`INSERT INTO cdp_identities (workspace_id, id_type, id_value_norm, profile_id, priority, first_seen_at, last_seen_at)
                VALUES (${w.id}::uuid, ${idType}, ${addrHash}, ${profileId}::uuid, ${priority}, ${nowIso}::timestamptz, ${nowIso}::timestamptz)
                ON CONFLICT (workspace_id, id_type, id_value_norm) DO UPDATE SET last_seen_at = EXCLUDED.last_seen_at
                WHERE cdp_identities.profile_id = ${profileId}::uuid
                RETURNING profile_id`,
          );
          if (!idRes.rows[0]) {
            throw new OwnershipConflictError("endpoint_owned_by_another_profile");
          }
        }
        if (["email", "sms"].includes(body.data.channel) && body.data.status !== "active") {
          await tx.db.execute(sql`SELECT cdp_recheck_member(${w.id},${profileId},${nowIso}::timestamptz)`);
        }
        return { status: "ok" as const, endpointId: String(res.rows[0].endpoint_id) };
      });
    } catch (err) {
      if (err instanceof OwnershipConflictError) return c.json({ error: err.code }, 409);
      throw err;
    }
    if (out.status === "erased") return c.json({ error: "profile_erased" }, 409);
    if (out.status === "not_found") return c.json({ error: "not_found" }, 404);
    if (out.status === "conflict") return c.json({ error: "endpoint_owned_by_another_profile" }, 409);
    invalidateProfileDecisionCache(w.id, { settle: false });
    return c.json({ endpoint_id: out.endpointId, profile_id: profileId, channel: body.data.channel, status: body.data.status }, 201);
  });

  // A row lock cannot cover a new list or the future name of an existing one.
  // Config and asset imports already take the materializer lock used by apply.
  // Direct writers share a lock on the proposed label. Only apply needs it exclusively.
  const labelLock = (workspaceId: string, label: string) => `cdp:list-label:${workspaceId}:${label}`;
  const reserveName = async (tx: Deps, workspaceId: string, name: string) => {
    const key = labelLock(workspaceId, listLabelKey(name));
    const lock = await tx.db.execute<{ acquired: boolean }>(sql`
      SELECT pg_try_advisory_xact_lock_shared(hashtextextended(${key}, 0)) AS acquired`);
    return lock.rows[0]?.acquired === true;
  };

  const listFields = sql`list_id, name, description, created_at, updated_at`;
  // Use the database timestamp at full precision. A JavaScript Date truncates microseconds.
  const catalogPage = async (workspaceId: string, kind: "lists" | "audiences", cursor?: string, editor = false) => {
    const id = kind === "lists" ? sql`list_id` : sql`audience_id`;
    const columns = kind === "lists" ? listFields : sql`audience_id, name, portability_tier, ir_json, priority_list_id,
      priority_rank, holdout_pct, holdout_salt, created_at, updated_at, graph_usable, ${sql.raw(AUDIENCE_REVISION_SQL)} AS revision`;
    const table = kind === "lists" ? sql`cdp_lists` : sql`cdp_audiences`;
    let after = sql``;
    if (cursor !== undefined) {
      if (cursor.length > MAX_CURSOR_LENGTH) return null;
      const parts = decodeCursor(cursor)?.split("|");
      if (!parts || parts.length !== 4 || parts[0] !== workspaceId || parts[1] !== kind ||
          !z.iso.datetime().safeParse(parts[2]).success || !UUID_RE.test(parts[3]!)) return null;
      after = sql`AND (updated_at < ${parts[2]}::timestamptz OR
        (updated_at = ${parts[2]}::timestamptz AND ${id} > ${parts[3]}::uuid))`;
    }
    const { rows } = await deps.db.execute<{ page_time: string } & Record<string, unknown>>(sql`
      SELECT ${columns}, to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS page_time
      FROM ${table} WHERE workspace_id = ${workspaceId}::uuid ${after}
      ORDER BY updated_at DESC, ${id} ASC LIMIT 201`);
    const last = rows[199];
    const next = rows.length > 200 && last ? encodeCursor([
      workspaceId, kind, last.page_time, kind === "lists" ? last.list_id : last.audience_id,
    ].join("|")) : undefined;
    const graph = editor && kind === "audiences" ? (await loadDataGraph(deps.db, workspaceId)).graph : null;
    const visible = rows.slice(0, 200);
    // Two spellings can look identical. A client comparing only this page cannot
    // disambiguate a group whose counterpart is on another page.
    const offPage = new Set<string>();
    if (graph && visible.length && (cursor || next)) {
      const keys = visible.map(row => listLabelKey(String(row.name)));
      const ids = visible.map(row => row.audience_id);
      const matches = await deps.db.execute<{ label: string }>(sql`
        SELECT DISTINCT label FROM (
          SELECT btrim(regexp_replace(normalize(regexp_replace(name COLLATE "C", ${LIST_LABEL_HIDDEN}, '', 'g'), NFKC),
            ${LIST_LABEL_SPACES}, ' ', 'g')) AS label
          FROM cdp_audiences WHERE workspace_id=${workspaceId}::uuid
            AND NOT (audience_id = ANY(${sql.param(ids)}::uuid[]))
        ) others WHERE label = ANY(${sql.param(keys)}::text[])`);
      for (const { label } of matches.rows) offPage.add(label);
    }
    const records = visible.map(({ page_time: _, ...row }) => {
      if (!graph) return row;
      if (offPage.has(listLabelKey(String(row.name)))) row.name_conflict_off_page = true;
      const parsed = catalogPredicate.safeParse(row.ir_json);
      const field = parsed.success && parsed.data.root.children[0].property;
      return field && isTextField(graph, field) ? { ...row, text_equality_field: field } : row;
    });
    return { workspace_id: workspaceId, [kind]: records,
      ...(next ? { next_cursor: next } : {}) };
  };

  admin.get("/workspaces/:ws/cdp/lists", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const page = await catalogPage(w.id, "lists", c.req.query("cursor"));
    return page ? c.json(page) : c.json({ error: "invalid_query" }, 400);
  });

  admin.post("/workspaces/:ws/cdp/lists", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = CdpListSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body" }, 400);
    return await inTransaction(deps, async (tx) => {
      if (!await reserveName(tx, w.id, body.data.name)) return c.json({ error: "audiences_busy" }, 409);
      const now = nowOf(deps).toISOString();
      const { rows } = await tx.db.execute(sql`
        INSERT INTO cdp_lists (workspace_id, name, description, created_at, updated_at)
        VALUES (${w.id}::uuid, ${body.data.name}, ${body.data.description}, ${now}, ${now})
        ON CONFLICT (workspace_id, name) DO NOTHING RETURNING ${listFields}`);
      if (!rows[0]) return c.json({ error: "list_name_exists" }, 409);
      return c.json(rows[0], 201);
    });
  });

  admin.get("/workspaces/:ws/cdp/lists/:listId", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const id = c.req.param("listId");
    if (!w || !UUID_RE.test(id)) return c.json({ error: "not_found" }, 404);
    const { rows } = await deps.db.execute(sql`
      SELECT ${listFields} FROM cdp_lists WHERE workspace_id = ${w.id}::uuid AND list_id = ${id}::uuid`);
    if (!rows[0]) return c.json({ error: "list_not_found" }, 404);
    return c.json(rows[0]);
  });

  const listPatch = CdpListSchema.extend({ description: CdpListSchema.shape.description.removeDefault() })
    .partial();
  admin.patch("/workspaces/:ws/cdp/lists/:listId", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const id = c.req.param("listId");
    if (!w || !UUID_RE.test(id)) return c.json({ error: "not_found" }, 404);
    const body = listPatch.safeParse(await c.req.json().catch(() => null));
    if (!body.success || !Object.keys(body.data).length) return c.json({ error: "invalid_body" }, 400);
    const { name, description } = body.data;
    try {
      return await inTransaction(deps, async (tx) => {
        if (name !== undefined && !await reserveName(tx, w.id, name)) return c.json({ error: "audiences_busy" }, 409);
        const { rows } = await tx.db.execute(sql`
          UPDATE cdp_lists SET name = ${name ?? sql`name`},
            description = ${description === undefined ? sql`description` : description},
            updated_at = ${nowOf(deps).toISOString()}
          WHERE workspace_id = ${w.id}::uuid AND list_id = ${id}::uuid RETURNING ${listFields}`);
        if (!rows[0]) return c.json({ error: "list_not_found" }, 404);
        return c.json(rows[0]);
      });
    } catch (err) {
      const facts = errorFacts(err);
      if ((facts.code ?? facts.cause_code) === "23505") return c.json({ error: "list_name_exists" }, 409);
      throw err;
    }
  });

  admin.delete("/workspaces/:ws/cdp/lists/:listId", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const id = c.req.param("listId");
    if (!w || !UUID_RE.test(id)) return c.json({ error: "not_found" }, 404);
    const result = await deps.db.execute(sql`
      DELETE FROM cdp_lists WHERE workspace_id = ${w.id}::uuid AND list_id = ${id}::uuid`);
    if (!result.rowCount) return c.json({ error: "list_not_found" }, 404);
    return c.json({ list_id: canonicalUuid(id), deleted: true });
  });

  const listMembers = z.strictObject({
    profile_ids: z.array(z.string().uuid()).min(1).max(1000),
    require_change: z.boolean().optional(),
  });
  for (const operation of ["add", "remove"] as const) {
    admin.post(`/workspaces/:ws/cdp/lists/:listId/members/${operation}`, async (c) => {
      const w = await workspaceOf(c.req.param("ws"));
      const rawId = c.req.param("listId");
      if (!w || !UUID_RE.test(rawId)) return c.json({ error: "not_found" }, 404);
      const listId = canonicalUuid(rawId);
      const body = listMembers.safeParse(await c.req.json().catch(() => null));
      if (!body.success) return c.json({ error: "invalid_body" }, 400);
      const ids = [...new Set(body.data.profile_ids.map(canonicalUuid))].sort();
      const guards = erasureGuardsForKeys(w.id, ids.map(id => `uid:${id}`));
      return inTransaction(deps, async tx => {
        await acquireErasureLocks(tx.db, guards.lockKeys);
        const list = await tx.db.execute(sql`
          SELECT 1 FROM cdp_lists WHERE workspace_id = ${w.id}::uuid AND list_id = ${listId}::uuid FOR NO KEY UPDATE`);
        if (!list.rowCount) return c.json({ error: "list_not_found" }, 404);
        if (operation === "add" || body.data.require_change) {
          if (await hasAnyErasureTombstone(tx.db, w.id, guards.tombstoneHashes)) {
            return c.json({ error: "profile_erased" }, 409);
          }
          const profiles = await tx.db.execute<{ suppressed: boolean }>(sql`
            SELECT suppressed_at IS NOT NULL AS suppressed FROM cdp_profiles
            WHERE workspace_id = ${w.id}::uuid AND profile_id = ANY(${sql.param(ids)}::uuid[]) ORDER BY profile_id FOR SHARE`);
          if (profiles.rowCount !== ids.length) return c.json({ error: "profile_not_found" }, 404);
          if (profiles.rows.some(p => p.suppressed)) return c.json({ error: "profile_suppressed" }, 409);
        }
        if (body.data.require_change) {
          const present = await tx.db.execute(sql`
            SELECT profile_id FROM cdp_list_memberships
            WHERE workspace_id = ${w.id}::uuid AND list_id = ${listId}::uuid
              AND profile_id = ANY(${sql.param(ids)}::uuid[]) FOR UPDATE`);
          if (present.rowCount !== (operation === "add" ? 0 : ids.length)) {
            return c.json({ error: "membership_changed" }, 409);
          }
        }
        if (operation === "remove") {
          const deleted = await tx.db.execute(sql`
            DELETE FROM cdp_list_memberships WHERE workspace_id = ${w.id}::uuid AND list_id = ${listId}::uuid
            AND profile_id = ANY(${sql.param(ids)}::uuid[])`);
          return c.json({ list_id: listId, removed: deleted.rowCount });
        }
        const inserted = await tx.db.execute(sql`
          INSERT INTO cdp_list_memberships (workspace_id, list_id, profile_id, linked_at)
          SELECT ${w.id}::uuid, ${listId}::uuid, pid, ${nowOf(deps).toISOString()}::timestamptz
          FROM unnest(${sql.param(ids)}::uuid[]) AS profiles(pid)
          ON CONFLICT DO NOTHING`);
        return c.json({ list_id: listId, added: inserted.rowCount });
      });
    });
  }

  // ---------------------------------------------------------------------------
  // 2. Saved Audiences CRUD & Per-Profile Clause-by-Clause Explainability
  // ---------------------------------------------------------------------------

  admin.get("/workspaces/:ws/cdp/audiences", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const page = await catalogPage(w.id, "audiences", c.req.query("cursor"), c.req.query("editor") === "single_rule");
    return page ? c.json(page) : c.json({ error: "invalid_query" }, 400);
  });

  admin.post("/workspaces/:ws/cdp/audiences", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const raw = await c.req.json().catch(() => null);
    if (raw && typeof raw === "object" && "ir" in raw) {
      try {
        assertAudienceIrBounds((raw as { ir?: unknown }).ir);
      } catch (err) {
        return c.json({ error: "invalid_audience_ir", detail: err instanceof Error ? err.message : "invalid IR" }, 400);
      }
    }
    const body = z
      .object({
        audience_id: z.string().uuid().optional(),
        name: z.string().min(1).max(200),
        ir: AudienceIRSchema,
        holdout_pct: z.number().int().min(0).max(50).default(0),
        holdout_salt: z.string().min(1).max(128).optional(),
      })
      .safeParse(raw);
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);

    const irWithWs: AudienceIR = { ...body.data.ir, workspaceId: w.id };
    const audienceId = canonicalUuid(body.data.audience_id ?? randomUUID());
    const tier = classifyPortabilityTier(irWithWs);
    const nowIso = nowOf(deps).toISOString();
    try {
      await inTransaction(deps, async (tx) => {
        await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${materializerLockKey(w.id)}, 0))`);
        const { graph, version } = await loadDataGraph(tx.db, w.id);
        new PostgresWarehouseDriver().compileAudience(irWithWs, graph, {
          context: "internal_personalization", nowIso, reconcileConsentWithdrawals: true,
        });
        await tx.db.execute(sql`
          INSERT INTO cdp_audiences (workspace_id, audience_id, name, portability_tier, ir_json, holdout_pct, holdout_salt, created_at, updated_at)
            VALUES (${w.id}::uuid, ${audienceId}::uuid, ${body.data.name.trim()}, ${tier}, ${JSON.stringify(irWithWs)}::jsonb, ${body.data.holdout_pct}, ${body.data.holdout_salt ?? null}, ${nowIso}::timestamptz, ${nowIso}::timestamptz)
            ON CONFLICT (workspace_id, audience_id) DO UPDATE
            SET name = EXCLUDED.name, portability_tier = EXCLUDED.portability_tier, ir_json = EXCLUDED.ir_json, holdout_pct = EXCLUDED.holdout_pct, holdout_salt = EXCLUDED.holdout_salt, updated_at = EXCLUDED.updated_at`,
        );
        if (version > 0) await tx.db.execute(sql`UPDATE cdp_data_graphs SET audiences_ready = false WHERE workspace_id = ${w.id}::uuid AND audiences_ready`);
      });
    } catch (err) {
      if (err instanceof AudienceCompileError) return c.json({ error: "compile_refused", detail: err.message }, 400);
      const pgCode = errorFacts(err).code ?? errorFacts(err).cause_code;
      if (pgCode === "23505") return c.json({ error: "audience_name_exists" }, 409);
      if (pgCode === "22P02") return c.json({ error: "invalid_audience_input" }, 400);
      throw err;
    }
    invalidateProfileDecisionCache(w.id, { settle: false });
    return c.json({ audience_id: audienceId, name: body.data.name.trim(), portability_tier: tier, ir: irWithWs }, 201);
  });

  admin.get("/workspaces/:ws/cdp/audiences/:audienceId", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawAid = c.req.param("audienceId");
    if (!UUID_RE.test(rawAid)) return c.json({ error: "not_found" }, 404);
    const res = await deps.db.execute<Record<string, unknown>>(
      sql`SELECT audience_id, name, portability_tier, ir_json, priority_list_id, priority_rank, holdout_pct, holdout_salt, created_at, updated_at, graph_usable, ${sql.raw(AUDIENCE_REVISION_SQL)} AS revision
          FROM cdp_audiences WHERE workspace_id = ${w.id}::uuid AND audience_id = ${canonicalUuid(rawAid)}::uuid LIMIT 1`,
    );
    if (!res.rows[0]) return c.json({ error: "not_found" }, 404);
    return c.json(res.rows[0]);
  });

  admin.patch("/workspaces/:ws/cdp/audiences/:audienceId", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const rawId = c.req.param("audienceId");
    if (!w || !UUID_RE.test(rawId)) return c.json({ error: "not_found" }, 404);
    const id = canonicalUuid(rawId);
    const raw = await c.req.json().catch(() => null);
    try {
      assertAudienceIrBounds(raw?.ir);
    } catch {
      return c.json({ error: "invalid_audience_ir" }, 400);
    }
    const body = revisionRequest.safeParse(raw);
    if (!body.success) return c.json({ error: "invalid_body" }, 400);
    const input = body.data;
    const apply = input.action === "apply";
    if (apply !== (input.preview_id !== undefined) ||
        ![w.id, "current"].includes(input.ir.workspaceId) || input.ir.parentModel !== "customers" ||
        canonicalJson(raw.ir) !== canonicalJson(input.ir) || !editableRules(input.ir.root)) {
      return c.json({ error: "invalid_revision" }, 400);
    }
    const ir = { ...input.ir, workspaceId: w.id };
    try {
      const response = await withScopedClient(deps.db, { kind: "workspace", workspaceId: w.id }, async (client) => {
        if (apply) {
          // Coordinate with creation and activation under the materializer lock.
          // Pauses and removals use a separate shared lock so they can proceed during
          // unrelated rebuilds. Never take the delivery worker’s sync row locks here.
          const lock = await client.query<{ acquired: boolean }>(
            `SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0))
               AND pg_try_advisory_xact_lock(hashtextextended($2, 0)) AS acquired`,
            [materializerLockKey(w.id), syncReviewLockKey(w.id)],
          );
          if (!lock.rows[0]?.acquired) return c.json({ error: "revision_conflict" }, 409);
        }
        const saved = await client.query(
          `SELECT ${AUDIENCE_REVISION_SQL} AS revision, ir_json, priority_list_id, priority_rank, holdout_pct,
                  holdout_salt, graph_usable
             FROM cdp_audiences WHERE workspace_id=$1 AND audience_id=$2 ${apply ? "FOR UPDATE" : ""}`,
          [w.id, id],
        );
        const row = saved.rows[0];
        if (!row) return c.json({ error: "not_found" }, 404);
        if (row.revision !== input.expected_revision) return c.json({ error: "revision_conflict" }, 409);
        try {
          assertAudienceIrBounds(row.ir_json);
        } catch {
          return c.json({ error: "protected_audience" }, 409);
        }
        const prior = AudienceIRSchema.safeParse(row.ir_json);
        if (!row.graph_usable || row.priority_list_id != null || row.priority_rank != null ||
            row.holdout_pct !== 0 || row.holdout_salt != null || !prior.success ||
            prior.data.workspaceId !== w.id || prior.data.parentModel !== "customers" ||
            canonicalJson(row.ir_json) !== canonicalJson(prior.data) || !editableRules(prior.data.root)) {
          return c.json({ error: "protected_audience" }, 409);
        }

        // A list can change its name without changing the audience revision or its members.
        const expectedNames = input.expected_lists &&
          Object.fromEntries(input.expected_lists.map(({ list_id, name }) => [list_id, name]));
        if (expectedNames) {
          const ids = new Set([prior.data.root, ir.root].flatMap(referencedListIds));
          // A second, visually identical name may be on another catalog page or have appeared since preview.
          // Check the workspace snapshot, returning at most the two expected rows plus one collision.
          const labels = Object.values(expectedNames).map(listLabelKey);
          if (ids.size !== labels.length || new Set(labels).size !== labels.length || labels.includes("") ||
              [...ids].some(id => expectedNames[id] === undefined)) {
            return c.json({ error: "list_changed" }, 409);
          }
          // Take these before the catalog read. A separate READ COMMITTED statement
          // then sees every name change committed before we acquired the locks.
          if (apply) {
            for (const label of labels) {
              const lock = await client.query<{ acquired: boolean }>(
                "SELECT pg_try_advisory_xact_lock(hashtextextended($1, 0)) AS acquired",
                [labelLock(w.id, label)],
              );
              if (!lock.rows[0]?.acquired) return c.json({ error: "list_changed" }, 409);
            }
          }
          const lists = await client.query<{ list_id: string; name: string }>(
            `SELECT list_id, name FROM cdp_lists WHERE workspace_id=$1 AND
               btrim(regexp_replace(normalize(regexp_replace(name COLLATE "C", $3, '', 'g'), NFKC), $4, ' ', 'g')) = ANY($2::text[])
             ORDER BY list_id LIMIT 3 ${apply ? "FOR SHARE" : ""}`, [w.id, labels, LIST_LABEL_HIDDEN, LIST_LABEL_SPACES],
          );
          if (lists.rows.length !== ids.size || lists.rows.some(list => expectedNames[list.list_id] !== list.name)) {
            return c.json({ error: "list_changed" }, 409);
          }
        }

        const { graph, version } = await loadDataGraphSnapshot(client, w.id);
        if (input.editor && (!supportsSingleRule(graph, prior.data.root) || !supportsSingleRule(graph, ir.root))) {
          return c.json({ error: "protected_audience" }, 409);
        }
        const driver = new PostgresWarehouseDriver();
        const nowIso = nowOf(deps).toISOString();
        const compile = (definition: AudienceIR) => driver.compileAudience(definition, graph, {
          context: "internal_personalization", nowIso, reconcileConsentWithdrawals: true,
          audienceMemberships: version > 0 ? "published" : undefined, omitOrderBy: true,
        });
        const before = compile(prior.data);
        const after = compile(ir);
        // The next materialization replans every definition, including temporarily
        // unusable dependents whose referenced group has just been restored.
        const consumers = await client.query<{ id: string; audience_id: string; enabled: boolean }>(
          `SELECT s.id, s.audience_id, s.enabled FROM cdp_audience_syncs s
           JOIN cdp_audiences a USING (workspace_id, audience_id)
           WHERE s.workspace_id=$1 AND
             (s.audience_id=$2 OR a.ir_json @? '$.root.** ? (@.kind == "audience_ref")')
           ORDER BY s.id`, [w.id, id],
        );
        // As editable rules cannot reference other audiences, plan the proposal on its own.
        const proposal = { audience_id: id, name: input.name, ir_json: ir };
        const exportable = !consumers.rows.length ||
          !!planWorkspaceAudiences([proposal], graph, w.id, nowIso, "external_sync")[0]?.compiled;
        const affected = new Set([id]);
        if (consumers.rows.some(sync => sync.audience_id !== id)) {
          // Removing this rule from the export plan identifies its downstream syncs.
          // Use the proposal to include resumed syncs, or the saved rule to detect losses.
          const others = await client.query<SavedAudienceRow>(
            "SELECT audience_id, name, ir_json FROM cdp_audiences WHERE workspace_id=$1 AND audience_id<>$2",
            [w.id, id],
          );
          const permitted = (rows: SavedAudienceRow[]) => new Set(
            planWorkspaceAudiences(rows, graph, w.id, nowIso, "external_sync")
              .filter(rule => rule.compiled).map(rule => rule.audienceId),
          );
          const target = exportable ? proposal : { ...proposal, ir_json: prior.data };
          const withTarget = permitted([...others.rows, target]);
          const independent = permitted(others.rows);
          for (const { audience_id } of consumers.rows) {
            if (withTarget.has(audience_id) && !independent.has(audience_id)) affected.add(audience_id);
          }
        }
        // Pausing must not allow a rule edit that makes the sync impossible to resume.
        // Only active syncs can act on this edit and belong in the reviewed count.
        const linked = consumers.rows.filter(sync => affected.has(sync.audience_id));
        if (linked.length && !exportable) return c.json({ error: "sync_incompatible" }, 409);
        const syncs = linked.filter(sync => sync.enabled).map(({ id }) => ({ id }));
        // A saved graph becomes unready on apply. Until the next rebuild the
        // candidate function excludes every audience, so an unrelated destination
        // can also receive removals. Bind the enabled set, not just its size.
        const rebuildSyncs = version > 0 ? (await client.query<{ id: string }>(
          "SELECT id FROM cdp_audience_syncs WHERE workspace_id=$1 AND enabled ORDER BY id", [w.id],
        )).rows : [];
        // Both compilers start bind parameters at $1. Keep all values bound.
        const shifted = after.sql.replace(/\$(\d+)/g, (_, n) => "$" + (Number(n) + before.params.length));
        const delta = await client.query(`
          WITH saved AS (${before.sql}), proposed AS (${shifted})
          SELECT count(a.profile_id)::int AS before_count, count(b.profile_id)::int AS after_count,
                 count(*) FILTER (WHERE a.profile_id IS NULL)::int AS added,
                 count(*) FILTER (WHERE b.profile_id IS NULL)::int AS removed,
                 bit_xor(hashtextextended(a.profile_id::text, 0)) AS prior_set,
                 bit_xor(hashtextextended(b.profile_id::text, 0)) AS proposed_set
            FROM saved a FULL JOIN proposed b USING (profile_id)`, [...before.params, ...after.params]);
        // Select live versions and entry nodes exactly as enrollment does.
        const journeys = (await liveJourneysStartingOn(drizzle(client), w.id, ["audience_enter", "audience_exit"]))
          .filter(({ entry }) => entry.audienceId === id);
        const usage = {
          entry_journeys: journeys.filter(({ entry }) => entry.triggerKind === "audience_enter").length,
          exit_journeys: journeys.filter(({ entry }) => entry.triggerKind === "audience_exit").length,
          active_syncs: syncs.length,
          rebuild_syncs: rebuildSyncs.length,
        };
        // Bind the review to the proposal and its impact, including same-sized
        // changes in membership. Return counts only, never profile identifiers.
        const { prior_set, proposed_set, ...counts } = delta.rows[0];
        const journeyVersions = journeys.map(({ graph }) => graph.versionId).sort();
        const preview_id = sha256Hex(canonicalJson({
          id, version, revision: row.revision, name: input.name, ir, counts, usage,
          prior_set, proposed_set, journeyVersions, syncs, rebuildSyncs,
          ...(input.editor && { editor: input.editor }),
          ...(expectedNames && { expected_lists: expectedNames }),
        }));
        const impact = { audience_id: id, preview_id, ...counts, ...usage };
        if (!apply) return c.json({ ...impact, revision: row.revision });
        if (preview_id !== input.preview_id) return c.json({ error: "review_changed" }, 409);
        const changed = await client.query(`
          UPDATE cdp_audiences SET name=$3, portability_tier=$4, ir_json=$5::jsonb, updated_at=$6::timestamptz
           WHERE workspace_id=$1 AND audience_id=$2 RETURNING ${AUDIENCE_REVISION_SQL} AS revision`,
          [w.id, id, input.name, classifyPortabilityTier(ir), JSON.stringify(ir), nowIso]);
        if (version > 0) {
          await client.query("UPDATE cdp_data_graphs SET audiences_ready=false WHERE workspace_id=$1 AND audiences_ready", [w.id]);
        }
        return c.json({ ...impact, revision: changed.rows[0].revision });
      }, {
        beginSql: apply ? "BEGIN TRANSACTION ISOLATION LEVEL READ COMMITTED" : "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
        setupSql: ["SET LOCAL statement_timeout = '10000'", "SET LOCAL lock_timeout = '3000'"],
      });
      if (apply && response.ok) invalidateProfileDecisionCache(w.id, { settle: false });
      return response;
    } catch (err) {
      const facts = errorFacts(err);
      const code = facts.code ?? facts.cause_code;
      if (code === "40001" || code === "55P03") return c.json({ error: "revision_conflict" }, 409);
      if (code === "23505") return c.json({ error: "audience_name_exists" }, 409);
      if (err instanceof AudienceCompileError || code === "22P02" || code === "22007" || code === "57014") {
        return c.json({ error: "revision_refused" }, 400);
      }
      throw err;
    }
  });

  admin.delete("/workspaces/:ws/cdp/audiences/:audienceId", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawAid = c.req.param("audienceId");
    if (!UUID_RE.test(rawAid)) return c.json({ error: "not_found" }, 404);
    const aid = canonicalUuid(rawAid);
    const deleted = await inTransaction(deps, async (tx) => {
      await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${materializerLockKey(w.id)}, 0))`);
      const syncs = await tx.db.execute(sql`SELECT 1 FROM cdp_audience_syncs
        WHERE workspace_id=${w.id} AND audience_id=${aid} LIMIT 1`);
      if (syncs.rowCount) return "in_use";
      const del = await tx.db.execute<{ audience_id: string }>(
        sql`DELETE FROM cdp_audiences WHERE workspace_id = ${w.id}::uuid AND audience_id = ${aid}::uuid RETURNING audience_id`,
      );
      if (!del.rows[0]) return null;
      await tx.db.execute(sql`UPDATE cdp_data_graphs SET audiences_ready = false WHERE workspace_id = ${w.id}::uuid AND audiences_ready`);
      await tx.db.execute(
        sql`UPDATE cdp_profiles
            SET audiences_cache = audiences_cache - ${aid}::text,
                previous_audiences_cache = previous_audiences_cache - ${aid}::text
            WHERE workspace_id = ${w.id}::uuid AND (audiences_cache ? ${aid}::text OR previous_audiences_cache ? ${aid}::text)`,
      );
      return String(del.rows[0].audience_id);
    });
    if (!deleted) return c.json({ error: "not_found" }, 404);
    if (deleted === "in_use") return c.json({ error: "audience_in_use" }, 409);
    invalidateProfileDecisionCache(w.id, { settle: false });
    return c.json({ deleted: true, audience_id: deleted });
  });

  admin.post("/workspaces/:ws/cdp/audiences/:audienceId/explain", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawAid = c.req.param("audienceId");
    if (!UUID_RE.test(rawAid)) return c.json({ error: "not_found" }, 404);
    const audienceId = canonicalUuid(rawAid);
    const body = z.object({ profile_id: z.string().uuid() }).safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    const profileId = canonicalUuid(body.data.profile_id);

    const tombstoneHashes = [erasureHashOf(`profile:${profileId}`), erasureHashOf(`uid:${profileId}`)];
    const preRes = await deps.db.execute<{
      aud_name: string | null;
      ir_json: unknown;
      tombstoned: boolean;
      profile_exists: boolean;
      suppressed: boolean;
    }>(sql`
      SELECT
        a.name AS aud_name,
        a.ir_json,
        EXISTS (
          SELECT 1 FROM privacy_erasure_tombstones
          WHERE workspace_id = ${w.id}::uuid AND person_key_hash = ANY(${sql.param(tombstoneHashes)}::text[])
        ) AS tombstoned,
        (p.profile_id IS NOT NULL) AS profile_exists,
        (p.suppressed_at IS NOT NULL) AS suppressed
      FROM (SELECT 1) _
      LEFT JOIN cdp_audiences a ON a.workspace_id = ${w.id}::uuid AND a.audience_id = ${audienceId}::uuid
      LEFT JOIN cdp_profiles p ON p.workspace_id = ${w.id}::uuid AND p.profile_id = ${profileId}::uuid
    `);
    const pre = preRes.rows[0];
    if (!pre || pre.aud_name === null) return c.json({ error: "audience_not_found" }, 404);
    const parsedIr = AudienceIRSchema.safeParse(pre.ir_json);
    if (!parsedIr.success) return c.json({ error: "invalid_audience_ir" }, 400);
    if (pre.tombstoned) {
      return c.json({ audience_id: audienceId, profile_id: profileId, matched: false, reason: "profile_erased", clauses: [] });
    }
    if (!pre.profile_exists) {
      return c.json({ audience_id: audienceId, profile_id: profileId, matched: false, reason: "profile_not_found", clauses: [] });
    }
    const suppressed = pre.suppressed;
    const nowIso = nowOf(deps).toISOString();
    const driver = new PostgresWarehouseDriver();
    try {
      const payload = await withScopedClient(
        deps.db,
        { kind: "workspace", workspaceId: w.id },
        async (client) => {
          const { graph, version } = await loadDataGraphSnapshot(client, w.id);
          const audience = await client.query<{ graph_usable: boolean }>(
            "SELECT graph_usable FROM cdp_audiences WHERE workspace_id = $1::uuid AND audience_id = $2::uuid", [w.id, audienceId],
          );
          if (!audience.rows[0]?.graph_usable) throw new AudienceCompileError("Audience definition is unavailable under the current Data Graph.");
          const options = { context: "internal_personalization", nowIso, reconcileConsentWithdrawals: true, audienceMemberships: version > 0 ? "published" : undefined } as const;
          const compiledExplain = driver.compileAudienceExplain({ ...parsedIr.data, workspaceId: w.id }, graph, profileId, options);

          const root = parsedIr.data.root;
          const topClauses: AudienceCondition[] = root.kind === "group" ? [...root.children] : [root];
          let matched = false;
          let clauseMatches: boolean[] = topClauses.map(() => false);
          if (!suppressed) {
            const res = await client.query<{ root_matched: boolean; clause_matches: boolean[] }>(
              compiledExplain.sql,
              [...compiledExplain.params],
            );
            const row = res.rows[0];
            if (row) {
              matched = Boolean(row.root_matched);
              clauseMatches = topClauses.map((_, idx) => Boolean(row.clause_matches?.[idx]));
            }
          }
          const clauses = topClauses.map((clause, idx) => ({
            kind: clause.kind,
            description: describeNode(clause),
            matched: clauseMatches[idx] ?? false,
          }));
          return {
            audience_id: audienceId,
            audience_name: pre.aud_name,
            profile_id: profileId,
            as_of: nowIso,
            suppressed,
            matched,
            logic: root.kind === "group" ? root.op : "single",
            clauses,
          };
        },
        {
          beginSql: "BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY",
          setupSql: ["SELECT set_config('statement_timeout', '5000', true), set_config('lock_timeout', '2000', true)"],
        },
      );
      return c.json(payload);
    } catch (err) {
      if (err instanceof AudienceCompileError) {
        return c.json({ error: "explain_refused", detail: err.message }, 400);
      }
      const pgCode = errorFacts(err).code ?? errorFacts(err).cause_code;
      if (pgCode === "57014") return c.json({ error: "explain_refused", detail: "query_timeout" }, 400);
      if (pgCode === "22P02" || pgCode === "22007") return c.json({ error: "explain_refused", detail: "invalid_query_value" }, 400);
      throw err;
    }
  });

  // ---------------------------------------------------------------------------
  // 3. Journeys Lifecycle CRUD, Versions, Per-Node Status, Enroll & Runs
  // ---------------------------------------------------------------------------

  admin.get("/workspaces/:ws/cdp/journeys", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const query = z.object({
      journey_id: z.uuid().optional(),
      limit: z.coerce.number().int().min(1).max(200).default(200),
      offset: z.coerce.number().int().min(0).max(2147483647).default(0),
    }).safeParse(c.req.query());
    if (!query.success) return c.json({ error: "invalid_query" }, 400);
    const { journey_id, limit, offset } = query.data;
    const filter = journey_id ? sql`AND j.journey_id = ${journey_id}::uuid` : sql``;
    const res = await deps.db.execute<Record<string, unknown>>(
      sql`SELECT j.journey_id, j.name, j.status, j.updated_at,
                 (SELECT max(v.version_num) FROM journey_versions v WHERE v.workspace_id = j.workspace_id AND v.journey_id = j.journey_id) AS latest_version_num,
                 counts.active_runs, counts.awaiting_review
          FROM journeys j
          CROSS JOIN LATERAL (
            SELECT count(*) FILTER (WHERE r.status <> 'awaiting_review')::int AS active_runs,
                   count(*) FILTER (WHERE r.status = 'awaiting_review')::int AS awaiting_review
            FROM journey_runs r
            WHERE r.workspace_id = j.workspace_id AND r.journey_id = j.journey_id
              AND r.status IN ('running', 'waiting_time', 'waiting_event', 'waiting_delivery', 'awaiting_review')
          ) counts
          WHERE j.workspace_id = ${w.id}::uuid ${filter}
          ORDER BY j.updated_at DESC, j.journey_id ASC
          LIMIT ${limit + 1} OFFSET ${offset}`,
    );
    return c.json({ workspace_id: w.id, journeys: res.rows.slice(0, limit), offset,
      next_offset: res.rows.length > limit ? offset + limit : null });
  });

  admin.get("/workspaces/:ws/cdp/journeys/:journeyId", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const id = c.req.param("journeyId");
    if (!w || !UUID_RE.test(id)) return c.json({ error: "not_found" }, 404);
    const journeyId = canonicalUuid(id);
    const res = await deps.db.execute<{
      journey_id: string;
      name: string;
      version_num: number | null;
      graph_json: unknown;
      node_statuses: Record<string, string>;
    }>(sql`
      SELECT j.journey_id, j.name, saved.version_num, saved.graph_json,
        coalesce((SELECT jsonb_object_agg(ns.node_id, ns.status) FROM journey_node_status ns
          WHERE ns.workspace_id = j.workspace_id AND ns.journey_id = j.journey_id), '{}'::jsonb) AS node_statuses
      FROM journeys j
      LEFT JOIN LATERAL (
        SELECT version_num, graph_json FROM journey_versions
        WHERE workspace_id = j.workspace_id AND journey_id = j.journey_id
        ORDER BY version_num DESC LIMIT 1
      ) saved ON true
      WHERE j.workspace_id = ${w.id}::uuid AND j.journey_id = ${journeyId}::uuid
    `);
    const row = res.rows[0];
    if (!row) return c.json({ error: "not_found" }, 404);
    return c.json({ journey_id: row.journey_id, name: row.name, version_num: row.version_num,
      graph: row.graph_json ?? null, node_statuses: row.node_statuses });
  });

  admin.post("/workspaces/:ws/cdp/journeys", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = z
      .object({
        journey_id: z.string().uuid().optional(),
        name: z.string().min(1).max(200),
        status: z.enum(["draft", "active", "paused", "archived"]).default("draft"),
        graph: JourneyGraphSchema.optional(),
        node_statuses: z.record(z.string().min(1).max(128), z.enum(["draft", "live", "manual", "disabled"])).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);

    const journeyId = canonicalUuid(body.data.journey_id ?? body.data.graph?.journeyId ?? randomUUID());
    const nowIso = nowOf(deps).toISOString();
    const nodeStatuses = Object.entries(body.data.node_statuses ?? {}).filter(([k]) => !FORBIDDEN_KEYS.has(k));
    const hasLiveNode = nodeStatuses.some(([, st]) => st === "live");
    let normalizedGraph: (typeof body.data.graph & { journeyId: string }) | undefined;
    if (body.data.graph) {
      normalizedGraph = { ...body.data.graph, journeyId };
      try {
        validateJourneyGraph(normalizedGraph);
      } catch (err) {
        return c.json({ error: "invalid_graph", detail: err instanceof Error ? err.message : "invalid graph" }, 400);
      }
    }
    let modifiesActiveOrLive = body.data.status === "active" || hasLiveNode;
    if (!modifiesActiveOrLive) {
      const existing = await deps.db.execute<{ status: string; has_live: boolean }>(
        sql`SELECT j.status,
                   EXISTS (
                     SELECT 1 FROM journey_node_status n
                     WHERE n.workspace_id = j.workspace_id AND n.journey_id = j.journey_id AND n.status = 'live'
                   ) AS has_live
            FROM journeys j
            WHERE j.workspace_id = ${w.id}::uuid AND j.journey_id = ${journeyId}::uuid
            LIMIT 1`,
      );
      const row = existing.rows[0];
      if (row && (row.status === "active" || (Boolean(row.has_live) && normalizedGraph !== undefined))) {
        modifiesActiveOrLive = true;
      }
    }
    const journeyLockKey = `cdp:journey:${w.id}:${journeyId}`;
    const lockAndGuardJourney = async (tx: Deps, checkGraph: boolean) => {
      // Serialize all creates, activations, draft saves, and node-status promotions on this journey ID even before the row exists.
      await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${journeyLockKey}, 0))`);
      if (modifiesActiveOrLive) return;
      const locked = await tx.db.execute<{ status: string; has_live: boolean }>(
        sql`SELECT j.status,
                   EXISTS (
                     SELECT 1 FROM journey_node_status n
                     WHERE n.workspace_id = j.workspace_id AND n.journey_id = j.journey_id AND n.status = 'live'
                   ) AS has_live
            FROM journeys j
            WHERE j.workspace_id = ${w.id}::uuid AND j.journey_id = ${journeyId}::uuid
            LIMIT 1`,
      );
      const row = locked.rows[0];
      if (row && (row.status === "active" || (checkGraph && Boolean(row.has_live)))) {
        throw new OwnershipConflictError("journey_active_requires_governance");
      }
    };
    const upsertJourneyNodeStatuses = async (tx: Deps) => {
      if (nodeStatuses.length === 0) return;
      // Deduplicate by nodeId (last entry wins, matching sequential upsert semantics) to avoid PG 21000 conflict errors.
      const deduped = new Map<string, string>();
      for (const [nodeId, st] of nodeStatuses) deduped.set(nodeId, st);
      const nodeIds = [...deduped.keys()];
      const statuses = [...deduped.values()];
      await tx.db.execute(
        sql`INSERT INTO journey_node_status (workspace_id, journey_id, node_id, status, updated_at)
            SELECT ${w.id}::uuid, ${journeyId}::uuid, u.node_id, u.status, ${nowIso}::timestamptz
            FROM unnest(${sql.param(nodeIds)}::text[], ${sql.param(statuses)}::text[]) AS u(node_id, status)
            ON CONFLICT (workspace_id, journey_id, node_id) DO UPDATE SET status = EXCLUDED.status, updated_at = EXCLUDED.updated_at`,
      );
    };
    const runCreate = async () => {
      let versionId: string | null = null;
      try {
        if (normalizedGraph) {
          versionId = canonicalUuid(normalizedGraph.versionId);
          await inTransaction(deps, async (tx) => {
            await lockAndGuardJourney(tx, true);
            const existingVer = await tx.db.execute<{ journey_id: string; graph_json: unknown }>(
              sql`SELECT journey_id, graph_json FROM journey_versions
                  WHERE workspace_id = ${w.id}::uuid AND version_id = ${versionId}::uuid
                  LIMIT 1`,
            );
            if (existingVer.rows[0]) {
              const existingJid = canonicalUuid(String(existingVer.rows[0].journey_id));
              if (
                existingJid !== journeyId ||
                canonicalJson(existingVer.rows[0].graph_json) !== canonicalJson(normalizedGraph)
              ) {
                throw new OwnershipConflictError("version_id_conflict");
              }
            }
            await tx.db.execute(
              sql`INSERT INTO journeys (workspace_id, journey_id, name, status, active_version_id, created_at, updated_at)
                  VALUES (${w.id}::uuid, ${journeyId}::uuid, ${body.data.name.trim()}, ${body.data.status}, ${versionId}::uuid, ${nowIso}::timestamptz, ${nowIso}::timestamptz)
                  ON CONFLICT (workspace_id, journey_id) DO UPDATE SET name = EXCLUDED.name, status = EXCLUDED.status, active_version_id = EXCLUDED.active_version_id, updated_at = EXCLUDED.updated_at`,
            );
            if (!existingVer.rows[0]) {
              const auditActor = getAuditActor?.(c);
              const actorKind = auditActor?.actorKind ?? "person";
              const actorId = auditActor?.actorId ?? null;
              const verIns = await tx.db.execute<{ version_id: string }>(
                sql`INSERT INTO journey_versions (workspace_id, version_id, journey_id, version_num, graph_json, actor_kind, actor_id, published_at)
                    VALUES (${w.id}::uuid, ${versionId}::uuid, ${journeyId}::uuid, ${normalizedGraph.versionNum}, ${JSON.stringify(normalizedGraph)}::jsonb, ${actorKind}, ${actorId}, ${nowIso}::timestamptz)
                    ON CONFLICT (workspace_id, version_id) DO NOTHING
                    RETURNING version_id`,
              );
              if (!verIns.rows[0]) {
                // Concurrent insert raced on version_id: re-verify ownership & immutable graph match.
                const raced = await tx.db.execute<{ journey_id: string; graph_json: unknown }>(
                  sql`SELECT journey_id, graph_json FROM journey_versions
                      WHERE workspace_id = ${w.id}::uuid AND version_id = ${versionId}::uuid
                      LIMIT 1`,
                );
                if (
                  !raced.rows[0] ||
                  canonicalUuid(String(raced.rows[0].journey_id)) !== journeyId ||
                  canonicalJson(raced.rows[0].graph_json) !== canonicalJson(normalizedGraph)
                ) {
                  throw new OwnershipConflictError("version_id_conflict");
                }
              }
            }
            await upsertJourneyNodeStatuses(tx);
          });
        } else {
          await inTransaction(deps, async (tx) => {
            await lockAndGuardJourney(tx, false);
            await tx.db.execute(
              sql`INSERT INTO journeys (workspace_id, journey_id, name, status, created_at, updated_at)
                  VALUES (${w.id}::uuid, ${journeyId}::uuid, ${body.data.name.trim()}, ${body.data.status}, ${nowIso}::timestamptz, ${nowIso}::timestamptz)
                  ON CONFLICT (workspace_id, journey_id) DO UPDATE SET name = EXCLUDED.name, status = EXCLUDED.status, updated_at = EXCLUDED.updated_at`,
            );
            await upsertJourneyNodeStatuses(tx);
          });
        }
      } catch (err) {
        if (err instanceof OwnershipConflictError) return c.json({ error: err.code }, 409);
        const pgCode = errorFacts(err).code ?? errorFacts(err).cause_code;
        if (pgCode === "23505") return c.json({ error: "journey_conflict" }, 409);
        if (pgCode === "22P02") return c.json({ error: "invalid_journey_input" }, 400);
        throw err;
      }
      return c.json({ journey_id: journeyId, name: body.data.name.trim(), status: body.data.status, version_id: versionId }, 201);
    };
    if (modifiesActiveOrLive) {
      return governAdminMutation(
        c,
        deps,
        {
          workspaceId: w.id,
          actionType: "connections.journey.go_live",
          riskTier: "high",
          summary: `Create or publish live journey ${journeyId}`,
          impactPreview: { journey_id: journeyId, status: body.data.status, has_live_node: hasLiveNode },
        },
        runCreate,
      );
    }
    return runCreate();
  });

  admin.patch("/workspaces/:ws/cdp/journeys/:journeyId", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawJid = c.req.param("journeyId");
    if (!UUID_RE.test(rawJid)) return c.json({ error: "not_found" }, 404);
    const journeyId = canonicalUuid(rawJid);
    const body = z
      .object({
        name: z.string().min(1).max(200).optional(),
        status: z.enum(["draft", "active", "paused", "archived"]).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    const runUpdate = async () => {
      const nowIso = nowOf(deps).toISOString();
      const updated = await inTransaction(deps, async (tx) => {
        await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`cdp:journey:${w.id}:${journeyId}`}, 0))`);
        const res = await tx.db.execute<{ journey_id: string; name: string; status: string }>(
          sql`UPDATE journeys
              SET name = COALESCE(${body.data.name ?? null}, name),
                  status = COALESCE(${body.data.status ?? null}, status),
                  updated_at = ${nowIso}::timestamptz
              WHERE workspace_id = ${w.id}::uuid AND journey_id = ${journeyId}::uuid
              RETURNING journey_id, name, status`,
        );
        return res.rows[0] ?? null;
      });
      if (!updated) return c.json({ error: "not_found" }, 404);
      return c.json(updated);
    };
    if (body.data.status === "active") {
      return governAdminMutation(
        c,
        deps,
        {
          workspaceId: w.id,
          actionType: "connections.journey.go_live",
          riskTier: "high",
          summary: `Activate journey ${journeyId}`,
          impactPreview: { journey_id: journeyId, status: "active" },
        },
        runUpdate,
      );
    }
    return runUpdate();
  });

  admin.patch("/workspaces/:ws/cdp/journeys/:journeyId/nodes/:nodeId/status", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawJid = c.req.param("journeyId");
    const nodeId = c.req.param("nodeId").trim();
    if (!UUID_RE.test(rawJid) || !nodeId || nodeId.length > 128) return c.json({ error: "not_found" }, 404);
    const journeyId = canonicalUuid(rawJid);
    const body = z
      .object({ status: z.enum(["draft", "live", "manual", "disabled"]), expected_version_num: z.number().int().positive().optional() })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    const runStatus = async () => {
      const nowIso = nowOf(deps).toISOString();
      const found = await inTransaction(deps, async (tx) => {
        await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`cdp:journey:${w.id}:${journeyId}`}, 0))`);
        const exists = await tx.db.execute<{ hit: number }>(
          sql`SELECT 1 AS hit FROM journeys WHERE workspace_id = ${w.id}::uuid AND journey_id = ${journeyId}::uuid LIMIT 1`,
        );
        if (exists.rows.length === 0) return "missing";
        if (body.data.expected_version_num !== undefined) {
          const current = await tx.db.execute<{ version_num: number; graph_json: unknown }>(sql`
            SELECT version_num, graph_json FROM journey_versions
            WHERE workspace_id = ${w.id}::uuid AND journey_id = ${journeyId}::uuid
            ORDER BY version_num DESC LIMIT 1
          `);
          const version = current.rows[0];
          if (version?.version_num !== body.data.expected_version_num) return "changed";
          const graph = JourneyGraphSchema.safeParse(version.graph_json);
          if (!graph.success || !graph.data.nodes.some((node) => node.id === nodeId)) return "missing";
        }
        await tx.db.execute(
          sql`INSERT INTO journey_node_status (workspace_id, journey_id, node_id, status, updated_at)
              VALUES (${w.id}::uuid, ${journeyId}::uuid, ${nodeId}, ${body.data.status}, ${nowIso}::timestamptz)
              ON CONFLICT (workspace_id, journey_id, node_id) DO UPDATE SET status = EXCLUDED.status, updated_at = EXCLUDED.updated_at`,
        );
        return "saved";
      });
      if (found === "missing") return c.json({ error: "not_found" }, 404);
      if (found === "changed") return c.json({ error: "journey_changed", detail: "This journey changed. Reopen it before updating a step." }, 409);
      return c.json({ journey_id: journeyId, node_id: nodeId, status: body.data.status });
    };
    if (body.data.status === "live") {
      return governAdminMutation(
        c,
        deps,
        {
          workspaceId: w.id,
          actionType: "connections.journey.go_live",
          riskTier: "high",
          summary: `Promote journey ${journeyId} node ${nodeId} to live`,
          impactPreview: { journey_id: journeyId, node_id: nodeId, status: "live",
            ...(body.data.expected_version_num === undefined ? {} : { expected_version_num: body.data.expected_version_num }) },
        },
        runStatus,
      );
    }
    return runStatus();
  });

  admin.post("/workspaces/:ws/cdp/journeys/:journeyId/enroll", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawJid = c.req.param("journeyId");
    if (!UUID_RE.test(rawJid)) return c.json({ error: "not_found" }, 404);
    const journeyId = canonicalUuid(rawJid);
    const body = z
      .object({
        profile_id: z.string().uuid(),
        correlation_key: z.string().max(128).optional(),
        trigger_event_id: z.string().max(128).optional(),
        trigger_payload: z.record(z.string(), z.unknown()).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);

    const verRes = await deps.db.execute<{ status: string; graph_json: unknown }>(
      sql`SELECT j.status, jv.graph_json
          FROM journeys j
          JOIN LATERAL (
            SELECT graph_json
            FROM journey_versions
            WHERE workspace_id = j.workspace_id
              AND journey_id = j.journey_id
              AND (j.active_version_id IS NULL OR version_id = j.active_version_id)
            ORDER BY version_num DESC
            LIMIT 1
          ) jv ON true
          WHERE j.workspace_id = ${w.id}::uuid AND j.journey_id = ${journeyId}::uuid
          LIMIT 1`,
    );
    if (!verRes.rows[0]) return c.json({ error: "journey_version_not_found" }, 404);
    if (verRes.rows[0].status !== "active") return c.json({ error: "journey_not_active" }, 409);
    const parsedGraph = JourneyGraphSchema.safeParse(verRes.rows[0].graph_json);
    if (!parsedGraph.success) return c.json({ error: "invalid_graph" }, 400);

    const pool = (deps.db as unknown as { $client: ConstructorParameters<typeof PostgresJourneyRunner>[0]["sql"] }).$client;
    const runner = new PostgresJourneyRunner({
      sql: pool,
      now: () => nowOf(deps),
      channelPort: { send: async () => ({ sendId: "noop", status: "skipped" }), retract: async () => {} },
    });
    try {
      const enrolled = await runner.enroll({
        workspaceId: w.id,
        profileId: canonicalUuid(body.data.profile_id),
        graph: parsedGraph.data,
        ...(body.data.correlation_key ? { correlationKey: body.data.correlation_key } : {}),
        ...(body.data.trigger_event_id ? { triggerEventId: body.data.trigger_event_id } : {}),
        ...(body.data.trigger_payload ? { triggerPayload: body.data.trigger_payload } : {}),
      });
      return c.json({ run_id: enrolled.runId, journey_id: journeyId, profile_id: canonicalUuid(body.data.profile_id) }, 201);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "";
      const pgCode = errorFacts(err).code ?? errorFacts(err).cause_code;
      if (msg.includes("profile_erased")) return c.json({ error: "profile_erased" }, 409);
      if (pgCode === "23505") return c.json({ error: "already_enrolled" }, 409);
      if (msg.includes("correlationKey")) return c.json({ error: "correlation_key_required" }, 400);
      return c.json({ error: "enroll_failed" }, 400);
    }
  });

  admin.get("/workspaces/:ws/cdp/journeys/:journeyId/runs", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawJid = c.req.param("journeyId");
    if (!UUID_RE.test(rawJid)) return c.json({ error: "not_found" }, 404);
    const journeyId = canonicalUuid(rawJid);
    const limit = Math.max(1, Math.min(200, Number(c.req.query("limit") ?? 50) || 50));
    const statusFilter = c.req.query("status")?.trim();
    if (statusFilter && !ALLOWED_RUN_STATUSES.has(statusFilter)) {
      return c.json({ error: "invalid_status" }, 400);
    }
    const statusCond = statusFilter ? sql` AND status = ${statusFilter}` : sql``;
    const res = await deps.db.execute<Record<string, unknown>>(
      sql`SELECT run_id, journey_id, journey_version_id, profile_id, correlation_key, current_node_id, status, next_wake_at, context_vars, created_at, updated_at
          FROM journey_runs
          WHERE workspace_id = ${w.id}::uuid AND journey_id = ${journeyId}::uuid${statusCond}
          ORDER BY updated_at DESC
          LIMIT ${limit}`,
    );
    const { graph, isDefault } = await loadDataGraph(deps.db, w.id);
    const runs = res.rows.map((row) => ({
      ...row,
      correlation_key: isDefault ? row.correlation_key : null,
      context_vars: filterRowByPrivacy(
        graph,
        graph.parentModel,
        (row.context_vars && typeof row.context_vars === "object" ? row.context_vars : {}) as Record<string, unknown>,
        "internal_personalization",
      ).row,
    }));
    return c.json({ journey_id: journeyId, runs });
  });

  admin.post("/workspaces/:ws/cdp/journeys/:journeyId/runs/:runId/resume", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rawJid = c.req.param("journeyId");
    const rawRid = c.req.param("runId");
    if (!UUID_RE.test(rawJid) || !UUID_RE.test(rawRid)) return c.json({ error: "not_found" }, 404);
    const journeyId = canonicalUuid(rawJid);
    const runId = canonicalUuid(rawRid);
    const body = z
      .object({
        action: z.enum(["approve", "reject"]),
        review: ReviewBinding.optional(),
        reason: z.string().max(200).optional(),
      })
      .safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);

    const nowIso = nowOf(deps).toISOString();
    const outcome = await inTransaction(deps, async (tx) => {
      const runRes = await tx.db.execute<{
        run_id: string;
        profile_id: string;
        journey_version_id: string;
        current_node_id: string;
        status: string;
      }>(
        sql`SELECT run_id, profile_id, journey_version_id, current_node_id, status
            FROM journey_runs
            WHERE workspace_id = ${w.id}::uuid AND journey_id = ${journeyId}::uuid AND run_id = ${runId}::uuid
            FOR UPDATE`,
      );
      const run = runRes.rows[0];
      if (!run) return { kind: "not_found" as const };
      const review = body.data.review;
      if (review && review.profile_id === run.profile_id && review.version_id === run.journey_version_id) {
        const previous = await tx.db.execute(sql`
          SELECT 1 FROM journey_run_steps
          WHERE workspace_id = ${w.id}::uuid AND run_id = ${runId}::uuid AND node_id = ${review.node_id}
            AND outcome = ${body.data.action === "approve" ? "review_approved" : "review_rejected"}
            AND detail->>'queue_id' = ${review.queue_id} AND detail->>'channel' = ${review.channel}
          LIMIT 1`);
        if (previous.rows.length) {
          return { kind: "ok" as const, status: run.status, currentNodeId: run.current_node_id, releasedInAppCount: 0 };
        }
      }
      if (run.status !== "awaiting_review") {
        return { kind: "not_awaiting_review" as const, status: run.status };
      }

      if (review && !await matchesJourneyReview(tx.db, w.id, journeyId, runId, review)) {
        return { kind: "review_mismatch" as const };
      }
      const profileId = canonicalUuid(String(run.profile_id));
      const lockKeys = [
        ...new Set([
          ...erasureGuardsForKeys(w.id, [`uid:${profileId}`]).lockKeys,
          profileLockKey(w.id, profileId),
        ]),
      ];
      await acquireErasureLocks(tx.db, lockKeys);
      if (await isProfileTombstoned(tx.db, w.id, profileId)) {
        await tx.db.execute(
          sql`UPDATE journey_runs
              SET status = 'exited', next_wake_at = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ${nowIso}::timestamptz
              WHERE workspace_id = ${w.id}::uuid AND run_id = ${runId}::uuid`,
        );
        await tx.db.execute(
          sql`DELETE FROM journey_exit_subscriptions WHERE workspace_id = ${w.id}::uuid AND run_id = ${runId}::uuid`,
        );
        return { kind: "erased" as const };
      }

      if (body.data.action === "reject") {
        const rejectReason = body.data.reason?.trim() || "review_rejected";
        await tx.db.execute(
          sql`UPDATE in_app_messages
              SET delivery_status = 'retracted', retracted_at = ${nowIso}::timestamptz, retract_reason = ${rejectReason}
              WHERE workspace_id = ${w.id}::uuid AND journey_run_id = ${runId}::uuid AND delivery_status = 'queued' AND retracted_at IS NULL`,
        );
        await tx.db.execute(
          sql`UPDATE journey_runs
              SET status = 'exited', next_wake_at = NULL, lease_owner = NULL, lease_expires_at = NULL, updated_at = ${nowIso}::timestamptz
              WHERE workspace_id = ${w.id}::uuid AND run_id = ${runId}::uuid`,
        );
        await tx.db.execute(
          sql`DELETE FROM journey_exit_subscriptions WHERE workspace_id = ${w.id}::uuid AND run_id = ${runId}::uuid`,
        );
        await tx.db.execute(
          sql`INSERT INTO journey_run_steps (workspace_id, run_id, node_id, outcome, detail, executed_at)
              VALUES (${w.id}::uuid, ${runId}::uuid, ${run.current_node_id}, 'review_rejected', ${JSON.stringify({ reason: rejectReason, queue_id: review?.queue_id, channel: review?.channel })}::jsonb, ${nowIso}::timestamptz)`,
        );
        return { kind: "ok" as const, status: "exited", currentNodeId: run.current_node_id, releasedInAppCount: 0 };
      }

      const verRes = await tx.db.execute<{ graph_json: unknown }>(
        sql`SELECT graph_json FROM journey_versions
            WHERE workspace_id = ${w.id}::uuid AND version_id = ${run.journey_version_id}::uuid
            LIMIT 1`,
      );
      const parsedGraph = JourneyGraphSchema.safeParse(verRes.rows[0]?.graph_json);
      if (!parsedGraph.success) return { kind: "invalid_graph" as const };
      const curNode = parsedGraph.data.nodes.find((n) => n.id === run.current_node_id);
      const nextNodeId = curNode && "next" in curNode ? curNode.next : null;

      const queued = sql`workspace_id = ${w.id}::uuid AND journey_run_id = ${runId}::uuid
          AND delivery_status = 'queued' AND retracted_at IS NULL`;
      if (curNode?.type === "send_message") {
        const capChannel = mapJourneyChannelToCapChannel(curNode.channel);
        if (capChannel === "in_app") {
          const pending = await tx.db.execute(sql`SELECT message_id FROM in_app_messages WHERE ${queued} FOR UPDATE`);
          const policy = pending.rows.length > 0 ? await loadWorkspaceFrequencyCapPolicy(tx.db, w.id) : null;
          if (policy) {
            const { verdict } = await reserveFrequencyCapSend(tx.db, {
              workspaceId: w.id,
              profileId,
              channel: "in_app",
              transactional: Boolean(curNode.transactional),
              journeyRunId: runId,
              nodeId: run.current_node_id,
              idempotencyKey: `journey:${journeyId}:run:${runId}:node:${run.current_node_id}`,
              at: new Date(nowIso),
              policy,
            });
            if (!verdict.allowed) return { kind: "frequency_cap" as const, verdict };
          }
        } else if (review && capChannel) {
          const capPolicy = await loadWorkspaceFrequencyCapPolicy(tx.db, w.id);
          if (capPolicy) {
            const freqLockKey = `freqcap:${w.id.toLowerCase()}:${profileId.toLowerCase()}`;
            await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${freqLockKey}, 0))`);
            await recordFrequencyCapSend(tx.db, {
              workspaceId: w.id,
              profileId,
              channel: capChannel,
              transactional: Boolean(curNode.transactional),
              journeyRunId: runId,
              nodeId: run.current_node_id,
              idempotencyKey: `journey:${journeyId}:run:${runId}:node:${run.current_node_id}`,
              sentAt: new Date(nowIso),
            });
          }
        }
      }
      const releasedRes = await tx.db.execute<{ message_id: string }>(
        sql`UPDATE in_app_messages SET delivery_status = 'delivered' WHERE ${queued} RETURNING message_id`,
      );
      const nextStatus = nextNodeId ? "waiting_time" : "completed";
      await tx.db.execute(
        sql`UPDATE journey_runs
            SET current_node_id = ${nextNodeId ?? run.current_node_id},
                status = ${nextStatus},
                next_wake_at = ${nextNodeId ? nowIso : null}::timestamptz,
                lease_owner = NULL,
                lease_expires_at = NULL,
                updated_at = ${nowIso}::timestamptz
            WHERE workspace_id = ${w.id}::uuid AND run_id = ${runId}::uuid`,
      );
      if (nextStatus === "completed") {
        await tx.db.execute(
          sql`DELETE FROM journey_exit_subscriptions WHERE workspace_id = ${w.id}::uuid AND run_id = ${runId}::uuid`,
        );
      }
      await tx.db.execute(
        sql`INSERT INTO journey_run_steps (workspace_id, run_id, node_id, outcome, detail, executed_at)
            VALUES (${w.id}::uuid, ${runId}::uuid, ${run.current_node_id}, 'review_approved', ${JSON.stringify({ next_node_id: nextNodeId, released_in_app_count: releasedRes.rows.length, queue_id: review?.queue_id, channel: review?.channel })}::jsonb, ${nowIso}::timestamptz)`,
      );
      return {
        kind: "ok" as const,
        status: nextStatus,
        currentNodeId: nextNodeId ?? run.current_node_id,
        releasedInAppCount: releasedRes.rows.length,
      };
    });

    if (outcome.kind === "not_found") return c.json({ error: "not_found" }, 404);
    if (outcome.kind === "frequency_cap") {
      return c.json({ error: "frequency_cap", reason: outcome.verdict.reason, retry_after_sec: outcome.verdict.retryAfterSec }, 409);
    }
    if (outcome.kind === "review_mismatch") return c.json({ error: "review_not_pending" }, 409);
    if (outcome.kind === "not_awaiting_review") return c.json({ error: "run_not_awaiting_review", status: outcome.status }, 409);
    if (outcome.kind === "erased") return c.json({ error: "profile_erased" }, 409);
    if (outcome.kind === "invalid_graph") return c.json({ error: "invalid_graph" }, 400);
    return c.json({
      run_id: runId,
      journey_id: journeyId,
      status: outcome.status,
      current_node_id: outcome.currentNodeId,
      released_in_app_count: outcome.releasedInAppCount,
    });
  });

  // ---------------------------------------------------------------------------
  // 4. Set-Based SQL Computed Traits & Audience Materializer (+ Cohort Diff Events)
  // ---------------------------------------------------------------------------

  admin.post("/workspaces/:ws/cdp/materialize", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = z
      .object({ emit_cohort_events: z.boolean().default(false) })
      .safeParse(await c.req.json().catch(() => ({})));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    const result = await materializeWorkspaceCdp(deps, w.id, { emitCohortEvents: body.data.emit_cohort_events });
    return c.json(result);
  });

  mountProfileRoutesExt(admin, deps, workspaceOf);
}
