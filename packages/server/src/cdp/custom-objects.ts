// Custom objects data plane: merchant-defined types, and records checked against them and optionally linked to a profile.
import { isDeepStrictEqual } from "node:util";
import { OBJECT_TYPE_SLUG } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import type { Context, Hono } from "hono";
import { z } from "zod";
import type { Deps } from "../deps.ts";
import { inTransaction, nowOf } from "../deps.ts";
import { acquireErasureLocks, canonicalUuid, erasureGuardsForKeys, hasAnyErasureTombstone, isProfileTombstoned, profileLockKey } from "../lifecycle.ts";
import {
  checkRecordAttributes, incompatibleFieldChanges, MAX_OBJECT_TYPES, ObjectRecordsRequestSchema, ObjectTypeRequestSchema,
} from "./custom-object-model.ts";
import type { ObjectFields, ObjectRecordInput } from "./custom-object-model.ts";
import { mountObjectFeedRoutes } from "./object-feeds.ts";
import { loadDataGraph } from "./data-graph.ts";
import { filterObjectAttributes, resolveWorkspaceProfile, RESOLVED_OBJECT_RECORDS_PER_TYPE } from "./profile-resolve.ts";
import { decodeCursor, encodeCursor, MAX_CURSOR_LENGTH } from "./keyset-cursor.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const ListQuerySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  cursor: z.string().min(1).max(MAX_CURSOR_LENGTH).optional(),
  profile_id: z.string().uuid().optional(),
});

type TypeRow = { object_type_id: string; slug: string; name: string; fields: ObjectFields; created_at: Date | string; updated_at: Date | string };
type RecordRow = { record_id: string; profile_id: string | null; attributes: Record<string, unknown>; created_at: Date | string; updated_at: Date | string };

const isoOf = (value: Date | string) => new Date(value).toISOString();
const typeJson = (row: TypeRow) => ({ ...row, created_at: isoOf(row.created_at), updated_at: isoOf(row.updated_at) });
const recordJson = (slug: string, row: RecordRow) => ({
  object_type: slug,
  record_id: row.record_id,
  profile_id: row.profile_id,
  attributes: row.attributes,
  created_at: isoOf(row.created_at),
  updated_at: isoOf(row.updated_at),
});

/** Registers `/workspaces/:ws/cdp/objects/...` and `/workspaces/:ws/cdp/profiles/:profileId/objects/:slug`. */
export function mountCustomObjectRoutes(
  admin: Hono,
  deps: Deps,
  workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
): void {
  mountObjectFeedRoutes(admin, deps, workspaceOf);
  const findType = async (db: Deps["db"], workspaceId: string, slug: string, lock = sql``) => {
    if (!OBJECT_TYPE_SLUG.test(slug)) return undefined;
    const rows = await db.execute<TypeRow>(sql`
      SELECT object_type_id, slug, name, fields, created_at, updated_at FROM cdp_custom_object_types
      WHERE workspace_id = ${workspaceId}::uuid AND slug = ${slug} ${lock}`);
    return rows.rows[0];
  };

  const saveType = async (c: Context, additive: boolean) => {
    const w = await workspaceOf(c.req.param("ws") ?? "");
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = ObjectTypeRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    const { slug, name, fields } = body.data;
    const nowIso = nowOf(deps).toISOString();
    return inTransaction(deps, async (tx) => {
      await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`connections:objects:${w.id}`}, 0))`);
      const existing = await findType(tx.db, w.id, slug, sql`FOR UPDATE`);
      if (!existing) {
        const count = await tx.db.execute<{ n: number }>(sql`
          SELECT count(*)::int AS n FROM cdp_custom_object_types WHERE workspace_id = ${w.id}::uuid`);
        if ((count.rows[0]?.n ?? 0) >= MAX_OBJECT_TYPES) return c.json({ error: "type_limit", limit: MAX_OBJECT_TYPES }, 409);
        const created = await tx.db.execute<TypeRow>(sql`
          INSERT INTO cdp_custom_object_types (workspace_id, slug, name, fields, created_at, updated_at)
          VALUES (${w.id}::uuid, ${slug}, ${name}, ${JSON.stringify(fields)}::jsonb, ${nowIso}::timestamptz, ${nowIso}::timestamptz)
          RETURNING object_type_id, slug, name, fields, created_at, updated_at`);
        return c.json(typeJson(created.rows[0]!), 201);
      }
      const changes = incompatibleFieldChanges(existing.fields, fields);
      if (additive && (name !== existing.name || changes.length > 0 ||
          Object.entries(existing.fields).some(([key, field]) => !isDeepStrictEqual(field, fields[key])))) {
        return c.json({ error: "object_definition_conflict" }, 409);
      }
      if (changes.length > 0) {
        const stored = await tx.db.execute(sql`
          SELECT 1 FROM cdp_custom_object_records
          WHERE workspace_id = ${w.id}::uuid AND object_type_id = ${existing.object_type_id}::uuid LIMIT 1`);
        if (stored.rowCount) return c.json({ error: "fields_incompatible", changes }, 409);
      }
      const updated = await tx.db.execute<TypeRow>(sql`
        UPDATE cdp_custom_object_types SET name = ${name}, fields = ${JSON.stringify(fields)}::jsonb, updated_at = ${nowIso}::timestamptz
        WHERE workspace_id = ${w.id}::uuid AND object_type_id = ${existing.object_type_id}::uuid
          AND (name, fields) IS DISTINCT FROM (${name}::text, ${JSON.stringify(fields)}::jsonb)
        RETURNING object_type_id, slug, name, fields, created_at, updated_at`);
      return c.json(typeJson(updated.rows[0] ?? existing), 200);
    });
  };
  admin.post("/workspaces/:ws/cdp/objects/types", (c) => saveType(c, false));
  admin.post("/workspaces/:ws/cdp/objects/define", (c) => saveType(c, true));

  admin.get("/workspaces/:ws/cdp/objects/types", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const rows = await deps.db.execute<TypeRow>(sql`
      SELECT object_type_id, slug, name, fields, created_at, updated_at FROM cdp_custom_object_types
      WHERE workspace_id = ${w.id}::uuid ORDER BY slug`);
    return c.json({ types: rows.rows.map(typeJson) });
  });

  type RecordMode = "records" | "append" | "merge";
  const saveRecords = async (c: Context, mode: RecordMode) => {
    const w = await workspaceOf(c.req.param("ws") ?? "");
    if (!w) return c.json({ error: "not_found" }, 404);
    const slug = c.req.param("slug") ?? "";
    const parsed = ObjectRecordsRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_body", issues: parsed.error.issues.slice(0, 20) }, 400);
    const nowIso = nowOf(deps).toISOString();
    return inTransaction(deps, (tx) => upsertRecords(c, tx, w.id, slug, parsed.data, nowIso, mode));
  };
  for (const mode of ["records", "append", "merge"] as const) {
    admin.post(`/workspaces/:ws/cdp/objects/:slug/${mode}`, (c) => saveRecords(c, mode));
  }

  // The guarded modes serialize the ownership check and insert against every writer of this type.
  const upsertRecords = async (c: Context, tx: Deps, workspaceId: string, slug: string, input: readonly ObjectRecordInput[], nowIso: string, mode: RecordMode) => {
    const profileIds = [...new Set(input.flatMap((record) => record.profile_id === undefined ? [] : [canonicalUuid(record.profile_id)]))].sort();
    const guards = erasureGuardsForKeys(workspaceId, profileIds.map((id) => `uid:${id}`));
    await acquireErasureLocks(tx.db, [...guards.lockKeys, ...profileIds.map((id) => profileLockKey(workspaceId, id))]);
    const type = await findType(tx.db, workspaceId, slug, mode === "records" && profileIds.length === 0 ? sql`FOR SHARE` : sql`FOR UPDATE`);
    if (!type) return c.json({ error: "object_type_not_found" }, 404);
    const prior = new Map<string, Pick<RecordRow, "record_id" | "profile_id" | "attributes">>();
    if (mode !== "records") {
      const stored = await tx.db.execute<Pick<RecordRow, "record_id" | "profile_id" | "attributes">>(sql`
        SELECT record_id, profile_id, attributes FROM cdp_custom_object_records
        WHERE workspace_id = ${workspaceId}::uuid AND object_type_id = ${type.object_type_id}::uuid
          AND record_id = ANY(${sql.param(input.map(r => r.record_id))}::text[]) FOR UPDATE`);
      for (const row of stored.rows) prior.set(row.record_id, row);
      for (const record of input) {
        const old = prior.get(record.record_id);
        if (old && old.profile_id !== (record.profile_id ? canonicalUuid(record.profile_id) : null)) {
          return c.json({ error: "object_profile_conflict" }, 409);
        }
      }
    }
    const rows: { record_id: string; profile_id: string | null; attributes: Record<string, unknown> }[] = [];
    const invalid: { index: number; record_id: string; issues: readonly string[] }[] = [];
    input.forEach((record, index) => {
      const attributes = mode === "merge" ? { ...prior.get(record.record_id)?.attributes, ...record.attributes } : record.attributes;
      const checked = checkRecordAttributes(type.fields, attributes);
      if (!checked.ok) invalid.push({ index, record_id: record.record_id, issues: checked.issues });
      else rows.push({ record_id: record.record_id, profile_id: record.profile_id === undefined ? null : canonicalUuid(record.profile_id), attributes: checked.attributes });
    });
    if (invalid.length > 0) return c.json({ error: "invalid_records", records: invalid.slice(0, 50) }, 400);
    if (mode === "append" && rows.some(row => prior.has(row.record_id) &&
        !isDeepStrictEqual(prior.get(row.record_id)?.attributes, row.attributes))) {
      return c.json({ error: "object_record_conflict" }, 409);
    }
    if (profileIds.length > 0) {
      if (await hasAnyErasureTombstone(tx.db, workspaceId, guards.tombstoneHashes)) return c.json({ error: "profile_erased" }, 409);
      const profiles = await tx.db.execute(sql`
        SELECT profile_id FROM cdp_profiles
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${sql.param(profileIds)}::uuid[]) FOR KEY SHARE`);
      if (profiles.rowCount !== profileIds.length) return c.json({ error: "profile_not_found" }, 404);
      await tx.db.execute(sql`
        UPDATE cdp_custom_object_types SET has_profile_link = true
        WHERE workspace_id = ${workspaceId}::uuid AND object_type_id = ${type.object_type_id}::uuid AND NOT has_profile_link`);
    }
    const changed = await tx.db.execute<{ inserted: boolean }>(sql`
      INSERT INTO cdp_custom_object_records AS r (workspace_id, object_type_id, record_id, profile_id, attributes, created_at, updated_at)
      SELECT ${workspaceId}::uuid, ${type.object_type_id}::uuid, x.record_id, x.profile_id, x.attributes, ${nowIso}::timestamptz, ${nowIso}::timestamptz
      FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS x(record_id text, profile_id uuid, attributes jsonb)
      ON CONFLICT (workspace_id, object_type_id, record_id) DO UPDATE SET
        profile_id = excluded.profile_id, attributes = excluded.attributes, updated_at = excluded.updated_at
      WHERE (r.profile_id, r.attributes) IS DISTINCT FROM (excluded.profile_id, excluded.attributes)
      RETURNING (xmax = 0) AS inserted`);
    const created = changed.rows.filter((row) => row.inserted).length;
    return c.json({ created, updated: changed.rows.length - created, unchanged: rows.length - changed.rows.length });
  };

  const listRecords = async (c: Context, workspaceId: string, slug: string, query: Record<string, string>, profileId?: string) => {
    const parsed = ListQuerySchema.safeParse(query);
    if (!parsed.success) return c.json({ error: "invalid_query", issues: parsed.error.issues }, 400);
    const after = parsed.data.cursor === undefined ? null : decodeCursor(parsed.data.cursor);
    if (after === undefined) return c.json({ error: "invalid_query", detail: "cursor" }, 400);
    const type = await findType(deps.db, workspaceId, slug);
    if (!type) return c.json({ error: "object_type_not_found" }, 404);
    const owner = profileId ?? (parsed.data.profile_id === undefined ? null : canonicalUuid(parsed.data.profile_id));
    const rows = await deps.db.execute<RecordRow>(sql`
      SELECT record_id, profile_id, attributes, created_at, updated_at FROM cdp_custom_object_records
      WHERE workspace_id = ${workspaceId}::uuid AND object_type_id = ${type.object_type_id}::uuid
        AND (${owner}::uuid IS NULL OR profile_id = ${owner}::uuid)
        AND (${after}::text IS NULL OR record_id > ${after}::text)
      ORDER BY record_id
      LIMIT ${parsed.data.limit + 1}`);
    const page = rows.rows.slice(0, parsed.data.limit);
    const last = page[page.length - 1];
    // The marketer's per-profile page must respect the same field policy as profile resolution.
    const graph = profileId ? (await loadDataGraph(deps.db, workspaceId)).graph : undefined;
    return c.json({
      records: page.map((row) => recordJson(slug, graph ? { ...row, attributes: filterObjectAttributes(graph, row.attributes) } : row)),
      next_cursor: rows.rows.length > parsed.data.limit && last ? encodeCursor(last.record_id) : null,
    });
  };

  admin.get("/workspaces/:ws/cdp/objects/:slug/records", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    return listRecords(c, w.id, c.req.param("slug"), c.req.query());
  });

  admin.get("/workspaces/:ws/cdp/profiles/:profileId/objects", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const id = c.req.param("profileId");
    if (!w || !UUID_RE.test(id)) return c.json({ error: "not_found" }, 404);
    const profileId = canonicalUuid(id);
    const result = await resolveWorkspaceProfile(deps, w.id, {
      profile_id: profileId, include_objects: true, include_events: false, events_limit: 1,
    });
    if (result.status !== "resolved" || result.profile.profile_id !== profileId) {
      return c.json({ error: "profile_not_found" }, 404);
    }
    const objects = Object.entries(result.profile.objects).flatMap(([slug, records]) =>
      records.map((r) => ({ slug, id: r.record_id, fields: r.attributes })));
    return c.json({ profile_id: profileId, objects, limit_per_type: RESOLVED_OBJECT_RECORDS_PER_TYPE });
  });

  admin.get("/workspaces/:ws/cdp/profiles/:profileId/objects/:slug", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const rawId = c.req.param("profileId");
    if (!w || !UUID_RE.test(rawId)) return c.json({ error: "not_found" }, 404);
    const profileId = canonicalUuid(rawId);
    const query = c.req.query();
    if (Object.hasOwn(query, "profile_id")) return c.json({ error: "invalid_query", detail: "profile_id" }, 400);
    const profile = await deps.db.execute(sql`
      SELECT 1 FROM cdp_profiles WHERE workspace_id = ${w.id}::uuid AND profile_id = ${profileId}::uuid`);
    if (!profile.rowCount || await isProfileTombstoned(deps.db, w.id, profileId)) return c.json({ error: "profile_not_found" }, 404);
    return listRecords(c, w.id, c.req.param("slug"), query, profileId);
  });

  for (const method of ["get", "delete"] as const) {
    admin[method]("/workspaces/:ws/cdp/objects/:slug/records/:recordId", async (c) => {
      const w = await workspaceOf(c.req.param("ws"));
      if (!w) return c.json({ error: "not_found" }, 404);
      const slug = c.req.param("slug");
      const recordId = c.req.param("recordId");
      const type = await findType(deps.db, w.id, slug);
      if (!type) return c.json({ error: "object_type_not_found" }, 404);
      const where = sql`workspace_id = ${w.id}::uuid AND object_type_id = ${type.object_type_id}::uuid AND record_id = ${recordId}`;
      if (method === "delete") {
        const deleted = await deps.db.execute(sql`DELETE FROM cdp_custom_object_records WHERE ${where}`);
        if (!deleted.rowCount) return c.json({ error: "record_not_found" }, 404);
        return c.json({ object_type: slug, record_id: recordId, deleted: true });
      }
      const rows = await deps.db.execute<RecordRow>(sql`
        SELECT record_id, profile_id, attributes, created_at, updated_at FROM cdp_custom_object_records WHERE ${where}`);
      const row = rows.rows[0];
      return row ? c.json(recordJson(slug, row)) : c.json({ error: "record_not_found" }, 404);
    });
  }
}
