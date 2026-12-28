import { createHash } from "node:crypto";
import type pg from "pg";
import { DEFAULT_COMMERCE_SCHEMA_GRAPH, evaluateColumnAccess, evaluateTraitAccess } from "@archwayai/connections-cdp";
import { currentRlsScope, withScopedClient } from "../db/client.ts";
import { nowOf, type Deps } from "../deps.ts";
import { erasureHashOf } from "../lifecycle.ts";
import { loadDataGraphSnapshot } from "./data-graph.ts";

/** Install or upgrade as the warehouse owner, in a separate PostgreSQL database. */
export const WAREHOUSE_HISTORY_V1_SQL = `
  CREATE SCHEMA IF NOT EXISTS connections_history_v1;
  CREATE OR REPLACE FUNCTION connections_history_v1.current_workspace_id()
  RETURNS uuid
  LANGUAGE plpgsql STABLE SECURITY INVOKER PARALLEL RESTRICTED
  SET search_path = pg_catalog, pg_temp
  AS $$
  DECLARE
    whitespace constant text := E' \\t\\n\\r\\f\\013';
    canonical uuid := nullif(btrim(current_setting('app.workspace_id', true), whitespace), '')::uuid;
    legacy uuid := nullif(btrim(current_setting('archway.workspace_id', true), whitespace), '')::uuid;
  BEGIN
    IF canonical <> legacy THEN
      RAISE EXCEPTION 'Conflicting warehouse workspace settings' USING ERRCODE = '22023';
    END IF;
    RETURN coalesce(canonical, legacy);
  END;
  $$;
  GRANT EXECUTE ON FUNCTION connections_history_v1.current_workspace_id() TO PUBLIC;

  CREATE TABLE IF NOT EXISTS connections_history_v1.snapshots (
    workspace_id uuid NOT NULL, observed_at timestamptz NOT NULL, graph_version integer NOT NULL, graph_digest text NOT NULL,
    PRIMARY KEY (workspace_id, observed_at)
  );
  CREATE TABLE IF NOT EXISTS connections_history_v1.profiles (
    workspace_id uuid NOT NULL, observed_at timestamptz NOT NULL, profile_key text NOT NULL,
    attributes jsonb NOT NULL, traits jsonb NOT NULL,
    PRIMARY KEY (workspace_id, observed_at, profile_key),
    FOREIGN KEY (workspace_id, observed_at) REFERENCES connections_history_v1.snapshots ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS profiles_workspace_id_profile_key_idx ON connections_history_v1.profiles (workspace_id, profile_key);
  CREATE OR REPLACE VIEW connections_history_v1.traits WITH (security_invoker = true) AS
    SELECT workspace_id, observed_at, profile_key, entry.key AS trait, entry.value
    FROM connections_history_v1.profiles CROSS JOIN LATERAL jsonb_each(traits) entry;
  CREATE TABLE IF NOT EXISTS connections_history_v1.identifiers (
    workspace_id uuid NOT NULL, observed_at timestamptz NOT NULL, profile_key text NOT NULL,
    kind text NOT NULL, identifier_key text NOT NULL,
    PRIMARY KEY (workspace_id, observed_at, kind, identifier_key),
    FOREIGN KEY (workspace_id, observed_at, profile_key) REFERENCES connections_history_v1.profiles ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS identifiers_workspace_id_observed_at_profile_key_idx ON connections_history_v1.identifiers (workspace_id, observed_at, profile_key);
  CREATE TABLE IF NOT EXISTS connections_history_v1.memberships (
    workspace_id uuid NOT NULL, observed_at timestamptz NOT NULL, profile_key text NOT NULL,
    list_id uuid NOT NULL,
    PRIMARY KEY (workspace_id, observed_at, profile_key, list_id),
    FOREIGN KEY (workspace_id, observed_at, profile_key) REFERENCES connections_history_v1.profiles ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS connections_history_v1.merges (
    workspace_id uuid NOT NULL, observed_at timestamptz NOT NULL, from_key text NOT NULL,
    to_key text NOT NULL, merged_at timestamptz NOT NULL, reason text NOT NULL,
    PRIMARY KEY (workspace_id, observed_at, from_key, to_key, merged_at),
    FOREIGN KEY (workspace_id, observed_at) REFERENCES connections_history_v1.snapshots ON DELETE CASCADE
  );
  CREATE TABLE IF NOT EXISTS connections_history_v1.erasures (
    workspace_id uuid NOT NULL, marker text NOT NULL, erased_at timestamptz NOT NULL,
    PRIMARY KEY (workspace_id, marker)
  );
  ${["snapshots", "profiles", "identifiers", "memberships", "merges", "erasures"].map(table => `
    ALTER TABLE connections_history_v1.${table} ENABLE ROW LEVEL SECURITY;
    ALTER TABLE connections_history_v1.${table} FORCE ROW LEVEL SECURITY;
    DROP POLICY IF EXISTS workspace ON connections_history_v1.${table};
    CREATE POLICY workspace ON connections_history_v1.${table}
      USING (workspace_id = (SELECT connections_history_v1.current_workspace_id()))
      WITH CHECK (workspace_id = (SELECT connections_history_v1.current_workspace_id()));
  `).join("\n")}
`;

type HistorySelection = {
  workspaceId: string;
  attributes: readonly string[];
  traits: readonly string[];
  identityKinds?: readonly ("customer_id" | "external_id")[];
  listIds?: readonly string[];
};

function historyScope(id: string) {
  const workspaceId = id.trim().toLowerCase();
  const scope = currentRlsScope();
  if (scope?.kind === "workspace" && scope.workspaceId !== workspaceId) {
    throw new Error("Warehouse history unavailable");
  }
  return { kind: "workspace", workspaceId } as const;
}

async function copyBatches<Row extends pg.QueryResultRow>(
  source: pg.PoolClient, query: string, params: unknown[],
  write: (rows: Row[]) => Promise<unknown>,
) {
  await source.query(`DECLARE history_batch NO SCROLL CURSOR FOR ${query}`, params);
  for (;;) {
    const { rows } = await source.query<Row>("FETCH FORWARD 500 FROM history_batch");
    if (!rows.length) break;
    await write(rows);
  }
  await source.query("CLOSE history_batch");
}

const profileQuery = `
  SELECT profile_id,
    (SELECT coalesce(jsonb_object_agg(key, value), '{}') FROM jsonb_each(attributes)
     WHERE key = ANY($2::text[]) AND jsonb_typeof(value) NOT IN ('array', 'object'))::text AS attributes,
    (SELECT coalesce(jsonb_object_agg(key, value), '{}') FROM jsonb_each(traits_cache)
     WHERE key = ANY($3::text[]) AND jsonb_typeof(value) NOT IN ('array', 'object'))::text AS traits
  FROM cdp_profiles WHERE workspace_id = $1 AND suppressed_at IS NULL`;

/** Host invokes this after authorizing the workspace and its dedicated warehouse pool. */
export async function syncWarehouseHistory(
  deps: Pick<Deps, "db" | "now">, target: pg.Pool, selection: HistorySelection,
) {
  const scope = historyScope(selection.workspaceId);
  const { workspaceId } = scope;
  const marker = (hash: string) => createHash("sha256").update(workspaceId + ":" + hash).digest("hex");
  const profileKey = (id: string) => marker(erasureHashOf("profile:" + id));

  return withScopedClient({ $client: target }, scope, async warehouse => {
    await warehouse.query("SELECT pg_advisory_xact_lock(hashtextextended('history:' || $1, 0))", [workspaceId]);
    const observedAt = nowOf(deps);
    const point = [workspaceId, observedAt];
    const { rows: [latest] } = await warehouse.query<{ observed_at: Date; graph_version: number; graph_digest: string }>(`
      SELECT observed_at, graph_version, graph_digest FROM connections_history_v1.snapshots
      WHERE workspace_id = $1 ORDER BY observed_at DESC LIMIT 1
    `, [workspaceId]);
    if (latest && latest.observed_at > observedAt) throw new Error("Cannot backdate a current warehouse observation");

    return withScopedClient(deps.db, scope, async source => {
      // Bind each version to its published policy. Derived trait readiness may vary within that version.
      const { rows: [workspace] } = await source.query<{ digest: string }>(`
        SELECT encode(sha256(convert_to(coalesce(g.graph_json, $2::jsonb)::text, 'UTF8')), 'hex') AS digest
        FROM workspaces w LEFT JOIN cdp_data_graphs g ON g.workspace_id = w.id WHERE w.id = $1
      `, [workspaceId, DEFAULT_COMMERCE_SCHEMA_GRAPH]);
      if (!workspace) throw new Error("Unknown warehouse workspace");
      const { graph, version } = await loadDataGraphSnapshot(source, workspaceId);
      if (latest && version < latest.graph_version) throw new Error("Warehouse Data Graph regression");
      if (latest && version === latest.graph_version && workspace.digest !== latest.graph_digest) {
        throw new Error("Warehouse Data Graph conflict");
      }
      const allowed = (key: string) => {
        const verdict = evaluateColumnAccess(graph, graph.parentModel, key, "warehouse_export");
        return verdict.allowed && verdict.privacy === "approved";
      };
      const identifiers = new Set(["profile_id", "customer_id", "external_id", "email", "phone", "email_hash", "phone_hash", "instance_id"]);
      const attributes = selection.attributes.filter(key => !identifiers.has(key) && allowed(key));
      const identityKinds = (selection.identityKinds ?? []).filter(kind =>
        (kind === "customer_id" || kind === "external_id") && allowed(kind));
      const listIds = (selection.listIds ?? []).filter(id => typeof id === "string");
      const traits = selection.traits.filter(key => {
        const verdict = evaluateTraitAccess(graph, graph.parentModel, key, "warehouse_export");
        return !identifiers.has(key) && Object.hasOwn(graph.traits ?? {}, key) && verdict.allowed && verdict.privacy === "approved";
      });

      await copyBatches<{ person_key_hash: string; erased_at: string }>(source,
        "SELECT person_key_hash, erased_at::text FROM privacy_erasure_tombstones WHERE workspace_id = $1",
        [workspaceId], rows => warehouse.query(`
          INSERT INTO connections_history_v1.erasures
          SELECT $1, marker, erased_at FROM jsonb_to_recordset($2) AS r(marker text, erased_at timestamptz)
          ON CONFLICT DO NOTHING
        `, [workspaceId, JSON.stringify(rows.map(row => ({
          marker: marker(row.person_key_hash), erased_at: row.erased_at,
        })))]),
      );

      await warehouse.query("DELETE FROM connections_history_v1.snapshots WHERE workspace_id = $1 AND observed_at = $2", point);
      await warehouse.query(`
        INSERT INTO connections_history_v1.snapshots (workspace_id, observed_at, graph_version, graph_digest)
        VALUES ($1, $2, $3, $4)
      `, [...point, version, workspace.digest]);
      if (allowed("profile_id")) {
        // Apply current policy to older observations too, even when the profile no longer exists.
        await warehouse.query(`
          UPDATE connections_history_v1.profiles SET
            attributes = attributes - ARRAY(SELECT jsonb_object_keys(attributes - $2::text[])),
            traits = traits - ARRAY(SELECT jsonb_object_keys(traits - $3::text[]))
          WHERE workspace_id = $1 AND (attributes - $2::text[] <> '{}' OR traits - $3::text[] <> '{}')
        `, [workspaceId, attributes, traits]);
        await copyBatches<{ profile_id: string; attributes: string; traits: string }>(
          source, profileQuery, [workspaceId, attributes, traits], rows => warehouse.query(`
            INSERT INTO connections_history_v1.profiles
            SELECT $1, $2, profile_key, attributes::jsonb, traits::jsonb
            FROM jsonb_to_recordset($3) AS r(profile_key text, attributes text, traits text)
          `, [...point, JSON.stringify(rows.map(row => ({
            profile_key: profileKey(row.profile_id), attributes: row.attributes, traits: row.traits,
          })))]),
        );
        await warehouse.query(`
          DELETE FROM connections_history_v1.identifiers WHERE workspace_id = $1 AND kind <> ALL($2::text[])
        `, [workspaceId, identityKinds]);
        await warehouse.query(`
          DELETE FROM connections_history_v1.memberships WHERE workspace_id = $1 AND list_id <> ALL($2::uuid[])
        `, [workspaceId, listIds]);
        if (identityKinds.length) {
          await copyBatches<{ profile_id: string; id_type: string; id_value_norm: string }>(
            source, `SELECT profile_id, id_type, id_value_norm FROM cdp_identities
              JOIN cdp_profiles USING (workspace_id, profile_id)
              WHERE workspace_id = $1 AND id_type = ANY($2::text[]) AND suppressed_at IS NULL`,
            [workspaceId, identityKinds], rows => warehouse.query(`
              INSERT INTO connections_history_v1.identifiers
              SELECT $1, $2, profile_key, kind, identifier_key
              FROM jsonb_to_recordset($3) AS r(profile_key text, kind text, identifier_key text)
            `, [...point, JSON.stringify(rows.map(row => ({
              profile_key: profileKey(row.profile_id), kind: row.id_type,
              identifier_key: marker(erasureHashOf("uid:" + row.id_value_norm)),
            })))]),
          );
        }
        if (listIds.length) {
          await copyBatches<{ profile_id: string; list_id: string }>(
            source, `SELECT profile_id, list_id FROM cdp_list_memberships
              JOIN cdp_profiles USING (workspace_id, profile_id)
              WHERE workspace_id = $1 AND list_id = ANY($2::uuid[]) AND suppressed_at IS NULL`,
            [workspaceId, listIds], rows => warehouse.query(`
              INSERT INTO connections_history_v1.memberships
              SELECT $1, $2, profile_key, list_id FROM jsonb_to_recordset($3) AS r(profile_key text, list_id uuid)
            `, [...point, JSON.stringify(rows.map(row => ({
              profile_key: profileKey(row.profile_id), list_id: row.list_id,
            })))]),
          );
        }
        await copyBatches<{ from_profile_id: string; to_profile_id: string; merged_at: string; reason: string }>(
          source, `SELECT from_profile_id, to_profile_id, merged_at::text, reason
            FROM cdp_profile_merges WHERE workspace_id = $1`, [workspaceId], rows => warehouse.query(`
            INSERT INTO connections_history_v1.merges
            SELECT $1, $2, from_key, to_key, merged_at, reason
            FROM jsonb_to_recordset($3) AS r(from_key text, to_key text, merged_at timestamptz, reason text)
          `, [...point, JSON.stringify(rows.map(row => ({
            from_key: profileKey(row.from_profile_id), to_key: profileKey(row.to_profile_id),
            merged_at: row.merged_at, reason: row.reason,
          })))]),
        );
      } else {
        await warehouse.query("DELETE FROM connections_history_v1.profiles WHERE workspace_id = $1", [workspaceId]);
        await warehouse.query("DELETE FROM connections_history_v1.merges WHERE workspace_id = $1", [workspaceId]);
      }

      // Erasure wins over observation time and even a stale source restored after an erasure.
      await warehouse.query(`
        WITH RECURSIVE links(a, b) AS (
          SELECT from_key, to_key FROM connections_history_v1.merges WHERE workspace_id = $1
          UNION
          SELECT profile_key, identifier_key FROM connections_history_v1.identifiers WHERE workspace_id = $1
        ), directions(a, b) AS (
          SELECT a, b FROM links UNION ALL SELECT b, a FROM links
        ), erased(marker) AS (
          SELECT marker FROM connections_history_v1.erasures WHERE workspace_id = $1
          UNION
          SELECT d.b FROM erased e JOIN directions d ON d.a = e.marker
        )
        INSERT INTO connections_history_v1.erasures
        SELECT $1, marker, $2 FROM erased ON CONFLICT DO NOTHING
      `, point);
      await warehouse.query(`
        DELETE FROM connections_history_v1.profiles p USING connections_history_v1.erasures e
        WHERE p.workspace_id = $1 AND p.workspace_id = e.workspace_id AND p.profile_key = e.marker
      `, [workspaceId]);
      await warehouse.query(`
        DELETE FROM connections_history_v1.merges m USING connections_history_v1.erasures e
        WHERE m.workspace_id = $1 AND m.workspace_id = e.workspace_id AND e.marker IN (m.from_key, m.to_key)
      `, [workspaceId]);
      return { workspaceId, observedAt, graphVersion: version, attributes, traits };
    }, { beginSql: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" });
  });
}

export async function readWarehouseHistory(target: pg.Pool, id: string, asOf: Date) {
  const scope = historyScope(id);
  const { workspaceId } = scope;
  return withScopedClient({ $client: target }, scope, async warehouse => {
    const point = await warehouse.query<{ observed_at: Date; graph_version: number }>(`
      SELECT observed_at, graph_version FROM connections_history_v1.snapshots
      WHERE workspace_id = $1 AND observed_at <= $2 ORDER BY observed_at DESC LIMIT 1
    `, [workspaceId, asOf]);
    const snapshot = point.rows[0];
    if (!snapshot) return null;
    const params = [workspaceId, snapshot.observed_at];
    const profiles = await warehouse.query<{
      profile_key: string; attributes: Record<string, unknown>; traits: Record<string, unknown>;
    }>(`SELECT profile_key, attributes, traits FROM connections_history_v1.profiles
       WHERE workspace_id = $1 AND observed_at = $2 ORDER BY profile_key`, params);
    const merges = await warehouse.query<{ from_key: string; to_key: string; merged_at: Date; reason: string }>(
      `SELECT from_key, to_key, merged_at, reason FROM connections_history_v1.merges
       WHERE workspace_id = $1 AND observed_at = $2 ORDER BY merged_at, from_key, to_key`, params);
    const identifiers = await warehouse.query<{ profile_key: string; kind: string; identifier_key: string }>(
      `SELECT profile_key, kind, identifier_key FROM connections_history_v1.identifiers
       WHERE workspace_id = $1 AND observed_at = $2 ORDER BY kind, identifier_key`, params);
    const memberships = await warehouse.query<{ profile_key: string; list_id: string }>(
      `SELECT profile_key, list_id FROM connections_history_v1.memberships
       WHERE workspace_id = $1 AND observed_at = $2 ORDER BY profile_key, list_id`, params);
    return { ...snapshot, profiles: profiles.rows, merges: merges.rows, identifiers: identifiers.rows, memberships: memberships.rows };
  }, { beginSql: "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" });
}
