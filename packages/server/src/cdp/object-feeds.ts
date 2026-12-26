import { isDeepStrictEqual } from "node:util";
import { DEFAULT_COMMERCE_SCHEMA_GRAPH, OBJECT_TYPE_SLUG, type SchemaGraph } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import { inTransaction, nowOf, type Deps } from "../deps.ts";
import { canonicalUuid, isProfileTombstoned } from "../lifecycle.ts";
import { checkRecordAttributes, OBJECT_FIELD_NAME, type ObjectFields } from "./custom-object-model.ts";
import { loadDataGraph } from "./data-graph.ts";
import { filterObjectAttributes, parseJsonObjectOrArray } from "./profile-resolve.ts";

const slug = z.string().regex(OBJECT_TYPE_SLUG);
const field = z.string().regex(OBJECT_FIELD_NAME);
const text = z.string().min(1).max(200).refine(s => s.trim() === s && !s.includes("\0"));
const feed = z.strictObject({
  slug: slug.refine(value => value !== "prototype" && value !== "constructor"), name: text, object_type: slug,
  fields: z.array(field).min(1).max(20).refine(keys => new Set(keys).size === keys.length),
  filters: z.array(z.strictObject({
    field, op: z.enum(["eq", "neq", "gt", "gte", "lt", "lte"]),
    value: z.union([z.boolean(), z.number(), z.string().max(4096)]),
  })).max(20),
  sort: z.array(z.strictObject({ field, direction: z.enum(["asc", "desc"]) })).min(1).max(2)
    .refine(keys => new Set(keys.map(k => k.field)).size === keys.length),
  limit: z.number().int().min(1).max(50),
  exclude: z.strictObject({ event_name: text, property: field, days: z.number().int().min(1).max(365) }).optional(),
});
const profile = z.string().uuid().optional();
const preview = z.union([
  z.strictObject({ slug, profile_id: profile }),
  z.strictObject({ spec: feed, profile_id: profile }),
]);
type Feed = z.infer<typeof feed>;
type Source = { object_type_id: string; slug: string; fields: ObjectFields; linked: boolean };
type Saved = { spec: Feed; types: Record<string, string> };
type Candidate = Source & { saved?: Saved };

const sourceColumns = sql`
  t.object_type_id, t.slug, t.fields,
  t.has_profile_link OR EXISTS (
    SELECT 1 FROM cdp_custom_object_records r WHERE r.workspace_id = t.workspace_id
      AND r.object_type_id = t.object_type_id AND r.profile_id IS NOT NULL
  ) AS linked`;

// Filters and ranking can reveal a hidden value even when the field is omitted from the output.
function permitted(graph: SchemaGraph, key: string, value: unknown): boolean {
  if (/^(?:profile|person|customer|user|workspace|visitor|anonymous|device|session)_id$/.test(key)) return false;
  // Unlinked feeds are shared across recipients. A private profile field has no owner here.
  for (const policy of [DEFAULT_COMMERCE_SCHEMA_GRAPH, graph]) {
    const fields = [policy.eventProperties?.[key], policy.models[policy.parentModel]?.columns[key], policy.traits?.[key]];
    if (fields.some(f => f && (f.sensitivity === "pii" || f.privacy !== "approved"))) return false;
  }
  if (typeof value === "object" || (typeof value === "string" && parseJsonObjectOrArray(value))) return false;
  const visible = filterObjectAttributes(graph, { [key]: value });
  return Object.hasOwn(visible, key) && visible[key] === value;
}

function validate(spec: Feed, source: Source, graph: SchemaGraph): Saved | undefined {
  if (spec.object_type !== source.slug) return;
  const keys = new Set([...spec.fields, ...spec.filters.map(x => x.field), ...spec.sort.map(x => x.field)]);
  const types: Record<string, string> = {};
  for (const key of keys) {
    if (!Object.hasOwn(source.fields, key)) return;
    const type = source.fields[key]!.type;
    const sample = type === "boolean" ? false : type === "number" || type === "integer" ? 0 : "sample";
    if (!permitted(graph, key, sample)) return;
    types[key] = type;
  }
  for (const filter of spec.filters) {
    const key = filter.field;
    const def = source.fields[key]!;
    if (def.type === "boolean" && filter.op !== "eq" && filter.op !== "neq") return;
    const checked = checkRecordAttributes({ [key]: def }, { [key]: filter.value });
    if (!checked.ok || !permitted(graph, key, filter.value)) return;
    filter.value = checked.attributes[key] as typeof filter.value;
  }
  if (spec.exclude && !permitted(graph, spec.exclude.property, "sample")) return;
  return { spec, types };
}

function currentFeed(source: Candidate, graph: SchemaGraph): Feed | undefined {
  if (source.linked || !source.saved) return;
  const parsed = feed.safeParse(source.saved.spec);
  if (!parsed.success) return;
  const current = validate(parsed.data, source, graph);
  if (current && isDeepStrictEqual(current.types, source.saved.types)) return current.spec;
}

const operators = { eq: sql`=`, neq: sql`<>`, gt: sql`>`, gte: sql`>=`, lt: sql`<`, lte: sql`<=` };

async function rank(tx: Deps, workspace: string, typeId: string, spec: Feed, graph: SchemaGraph, profileId?: string) {
  const filters = spec.filters.map(({ field, op, value }) =>
    sql`AND r.attributes -> ${field}::text ${operators[op]} ${JSON.stringify(value)}::jsonb`);
  const sorts = spec.sort.map(({ field, direction }) =>
    sql`r.attributes -> ${field}::text ${direction === "asc" ? sql`ASC` : sql`DESC`} NULLS LAST`);
  const now = nowOf(tx);
  const except = spec.exclude;
  if (except) {
    const cutoff = new Date(now.getTime() - except.days * 86_400_000);
    filters.push(sql`AND NOT EXISTS (
      SELECT 1 FROM cdp_events e WHERE e.workspace_id = ${workspace}::uuid AND e.profile_id = ${profileId}::uuid
        AND e.event_name = ${except.event_name} AND e.effective_at >= ${cutoff.toISOString()}::timestamptz
        AND e.effective_at <= ${now.toISOString()}::timestamptz
        AND e.properties ->> ${except.property}::text = r.record_id
    )`);
  }
  const rows = await tx.db.execute<{ record_id: string; attributes: Record<string, unknown> }>(sql`
    SELECT r.record_id,
      (SELECT jsonb_object_agg(key, r.attributes -> key) FROM unnest(${sql.param(spec.fields)}::text[]) AS f(key)
       WHERE r.attributes ? key) AS attributes
    FROM cdp_custom_object_records r
    WHERE r.workspace_id = ${workspace}::uuid AND r.object_type_id = ${typeId}::uuid AND r.profile_id IS NULL
      ${sql.join(filters, sql` `)}
    ORDER BY ${sql.join(sorts, sql`, `)}, r.record_id COLLATE "C"
    LIMIT ${spec.limit}`);
  return rows.rows.map(row => ({
    record_id: row.record_id,
    attributes: Object.fromEntries(Object.entries(row.attributes ?? {}).filter(([key, value]) => permitted(graph, key, value))),
  }));
}

export function mountObjectFeedRoutes(
  admin: Hono, deps: Deps, workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
) {
  const path = "/workspaces/:ws/cdp/objects/feeds";
  admin.get(path, async c => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const { graph } = await loadDataGraph(deps.db, w.id);
    const rows = await deps.db.execute<Candidate>(sql`
      SELECT ${sourceColumns}, f.value AS saved FROM cdp_custom_object_types t
      CROSS JOIN LATERAL jsonb_each(t.feed_definitions) AS f
      WHERE t.workspace_id = ${w.id}::uuid ORDER BY f.key`);
    return c.json({ feeds: rows.rows.flatMap(row => currentFeed(row, graph) ?? []) });
  });

  admin.post(path, async c => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = feed.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_feed" }, 400);
    const spec = body.data;
    return inTransaction(deps, async tx => {
      await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`connections:objects:${w.id}`}, 0))`);
      const catalog = await tx.db.execute<{ key: string }>(sql`
        SELECT jsonb_object_keys(feed_definitions) AS key FROM cdp_custom_object_types WHERE workspace_id = ${w.id}::uuid`);
      if (catalog.rows.some(row => row.key === spec.slug)) return c.json({ error: "feed_exists" }, 409);
      if (catalog.rows.length >= 100) return c.json({ error: "feed_limit" }, 409);
      const source = (await tx.db.execute<Source>(sql`
        SELECT ${sourceColumns} FROM cdp_custom_object_types t
        WHERE t.workspace_id = ${w.id}::uuid AND t.slug = ${spec.object_type} FOR UPDATE`)).rows[0];
      if (!source) return c.json({ error: "object_type_not_found" }, 404);
      if (source.linked) return c.json({ error: "linked_object_type" }, 409);
      const { graph } = await loadDataGraph(tx.db, w.id);
      const saved = validate(spec, source, graph);
      if (!saved) return c.json({ error: "invalid_feed_fields" }, 400);
      await tx.db.execute(sql`UPDATE cdp_custom_object_types
        SET feed_definitions = feed_definitions || ${JSON.stringify({ [spec.slug]: saved })}::jsonb
        WHERE workspace_id = ${w.id}::uuid AND object_type_id = ${source.object_type_id}::uuid`);
      return c.json(saved.spec, 201);
    });
  });

  admin.post(path + "/preview", async c => {
    const w = await workspaceOf(c.req.param("ws") ?? "");
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = preview.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_preview" }, 400);
    const input = body.data;
    return inTransaction(deps, async tx => {
      const pid = input.profile_id && canonicalUuid(input.profile_id);
      if (pid) {
        const found = await tx.db.execute(sql`SELECT 1 FROM cdp_profiles
          WHERE workspace_id = ${w.id}::uuid AND profile_id = ${pid}::uuid AND suppressed_at IS NULL FOR SHARE`);
        if (!found.rowCount || await isProfileTombstoned(tx.db, w.id, pid)) return c.json({ error: "profile_not_found" }, 404);
      }
      const lookup = "slug" in input
        ? sql`feed_definitions ? ${input.slug}`
        : sql`t.slug = ${input.spec.object_type}`;
      const selected = "slug" in input ? sql`feed_definitions -> ${input.slug}::text` : sql`NULL`;
      const source = (await tx.db.execute<Candidate>(sql`
        SELECT ${sourceColumns}, ${selected} AS saved FROM cdp_custom_object_types t
        WHERE t.workspace_id = ${w.id}::uuid AND ${lookup} FOR SHARE`)).rows[0];
      if (!source) return c.json({ error: "feed_source_not_found" }, 404);
      if (source.linked) return c.json({ error: "linked_object_type" }, 409);
      const { graph } = await loadDataGraph(tx.db, w.id);
      const spec = "slug" in input ? currentFeed(source, graph) : validate(input.spec, source, graph)?.spec;
      if (!spec) return "slug" in input ? c.json({ error: "feed_changed" }, 409) : c.json({ error: "invalid_feed_fields" }, 400);
      if (spec.exclude && !pid) return c.json({ error: "profile_required" }, 400);
      const records = await rank(tx, w.id, source.object_type_id, spec, graph, pid);
      return c.json({ workspace_id: w.id, slug: spec.slug, records });
    });
  });
}
