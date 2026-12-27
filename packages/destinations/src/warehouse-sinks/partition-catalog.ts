import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { gunzipSync } from "node:zlib";
import { EventSource, sourceTrust } from "@archwayai/connections-spec";
import { WAREHOUSE_COLUMNS, WAREHOUSE_SCHEMA_VERSION, insertId, rowVersion } from "./common.ts";
import type { WarehouseEventRow } from "./common.ts";
import { describeStagedObject, objectStorageSinkConfig } from "./object-storage-sink.ts";
import type { ObjectStorageSinkConfig } from "./object-storage-sink.ts";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const maxBytes = 64 * 1024 * 1024;

function checkRow(row: WarehouseEventRow, workspace: string) {
  if (!row || Object.keys(row).length !== WAREHOUSE_COLUMNS.length || row.workspace_id !== workspace ||
      row.schema_version !== WAREHOUSE_SCHEMA_VERSION || !["analytics", "marketing"].includes(row.consent_scope)) return false;
  for (const { name, kind, required } of WAREHOUSE_COLUMNS) {
    const value = row[name];
    if (value === null && !required) continue;
    if (kind === "int64") {
      if (!Number.isSafeInteger(value)) return false;
    } else if (kind === "string_array") {
      if (!Array.isArray(value) || value.some(v => typeof v !== "string")) return false;
    } else {
      if (typeof value !== "string") return false;
      if (kind === "timestamp" && new Date(value).toISOString() !== value) return false;
      if (kind === "json") JSON.parse(value);
    }
  }
  return row.insert_id === insertId(row) && row.trust === sourceTrust(EventSource.parse(row.source)) &&
    row.row_version === rowVersion(row.trust, new Date(row.received_at));
}

function decode(data: Uint8Array, workspace: string): WarehouseEventRow[] {
  try {
    if (data.length > maxBytes) throw new Error();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(gunzipSync(data, { maxOutputLength: maxBytes }));
    if (!text.endsWith("\n")) throw new Error();
    const lines = text.slice(0, -1).split("\n", 1001);
    if (lines.length > 1000) throw new Error();
    const rows: WarehouseEventRow[] = lines.map(line => JSON.parse(line));
    for (const [i, row] of rows.entries()) {
      if (!checkRow(row, workspace) || row.occurred_at.slice(0, 13) !== rows[0]!.occurred_at.slice(0, 13) ||
          (i && rows[i - 1]!.insert_id >= row.insert_id)) throw new Error();
    }
    return rows;
  } catch {
    throw new Error("Invalid warehouse partition data");
  }
}

// Host owns the database connection. Each call acquires the write lock before reading any receipt or erasure.
function atomic<T>(db: DatabaseSync, write: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = write();
    db.exec("COMMIT");
    return value;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

/**
 * Embedded loader for trusted object_storage_sink v1 PUTs. No remote object is read or rewritten.
 * Staged rows are private to the loader. Only warehouse_events is a committed read surface.
 */
export function openPartitionCatalog(db: DatabaseSync, workspaceId: string, options: ObjectStorageSinkConfig) {
  const config = objectStorageSinkConfig.parse(options);
  if (!workspaceId || config.fileFormat !== "ndjson_gz" || !config.writeManifest) throw new Error("Expected a workspace and NDJSON manifests");
  const scope = JSON.stringify([workspaceId, config.provider, config.bucket, config.prefix,
    config.provider === "r2" ? config.accountId : config.provider === "s3" && config.endpoint ? new URL(config.endpoint).origin : null]);
  db.exec(`
    CREATE TABLE IF NOT EXISTS warehouse_batches (
      scope TEXT, manifest_key TEXT, data_key TEXT NOT NULL, digest TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN ('staged','committed')),
      PRIMARY KEY (scope,manifest_key)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS warehouse_pending ON warehouse_batches(scope,manifest_key) WHERE state='staged';
    CREATE TABLE IF NOT EXISTS warehouse_stage (
      scope TEXT, manifest_key TEXT, insert_id TEXT, payload TEXT NOT NULL, PRIMARY KEY (scope,manifest_key,insert_id)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS warehouse_stage_erasure ON warehouse_stage(scope,insert_id);
    CREATE TABLE IF NOT EXISTS warehouse_events (
      scope TEXT, insert_id TEXT, payload TEXT NOT NULL, PRIMARY KEY (scope,insert_id)
    ) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS warehouse_erased (
      scope TEXT, insert_id TEXT, PRIMARY KEY (scope,insert_id)
    ) WITHOUT ROWID;
  `);
  const batch = db.prepare("SELECT digest, state FROM warehouse_batches WHERE scope=? AND manifest_key=?");
  const clearStage = db.prepare("DELETE FROM warehouse_stage WHERE scope=? AND manifest_key=?");
  const stageRow = db.prepare(`INSERT INTO warehouse_stage (scope,manifest_key,insert_id,payload)
    SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM warehouse_erased WHERE scope=? AND insert_id=?)`);

  function stage(dataKey: string, body: Uint8Array) {
    const rows = decode(body, workspaceId);
    const expected = describeStagedObject(config, rows, body);
    if (expected.dataKey !== dataKey) throw new Error("Wrong data key for partition");
    const key = expected.manifestKey;
    const digest = sha(expected.manifest);
    return atomic(db, () => {
      const current = batch.get(scope, key);
      if (current?.digest === digest) return key;
      // A worker retry can remap received_at. Replace the uncommitted version as a unit.
      // An earlier commit stays visible until the matching new manifest arrives.
      db.prepare(`INSERT INTO warehouse_batches VALUES (?,?,?,?,'staged')
        ON CONFLICT (scope,manifest_key) DO UPDATE SET data_key=excluded.data_key,digest=excluded.digest,state='staged'`)
        .run(scope, key, dataKey, digest);
      clearStage.run(scope, key);
      for (const row of rows) stageRow.run(scope, key, row.insert_id, JSON.stringify(row), scope, row.insert_id);
      return key;
    });
  }

  function commit(key: string, manifest: string) {
    return atomic(db, () => {
      const current = batch.get(scope, key);
      if (!current || current.digest !== sha(manifest)) throw new Error("Manifest does not match staged partition");
      if (current.state === "committed") return 0;
      // A retry may remap the receive time and regroup rows. Never acknowledge an unrelated edit under the same insert ID.
      const changed = db.prepare(`SELECT 1 FROM warehouse_stage s JOIN warehouse_events e USING (scope,insert_id)
        WHERE s.scope=? AND s.manifest_key=?
        AND json_remove(s.payload,'$.received_at','$.row_version') <> json_remove(e.payload,'$.received_at','$.row_version')
        LIMIT 1`).get(scope, key);
      if (changed) throw new Error("Conflicting warehouse insert");
      const inserted = db.prepare(`INSERT INTO warehouse_events (scope,insert_id,payload)
        SELECT scope,insert_id,payload FROM warehouse_stage WHERE scope=? AND manifest_key=?
        ON CONFLICT (scope,insert_id) DO NOTHING`).run(scope, key);
      clearStage.run(scope, key);
      db.prepare("UPDATE warehouse_batches SET state='committed' WHERE scope=? AND manifest_key=?").run(scope, key);
      return Number(inserted.changes);
    });
  }

  function erase(insertIds: readonly string[]) {
    if (!insertIds.length || insertIds.length > 1000 || insertIds.some(id => !/^[0-9a-f]{64}$/.test(id))) {
      throw new Error("Expected 1 to 1000 warehouse insert IDs");
    }
    const suppress = db.prepare("INSERT INTO warehouse_erased VALUES (?,?) ON CONFLICT DO NOTHING");
    const removeStage = db.prepare("DELETE FROM warehouse_stage WHERE scope=? AND insert_id=?");
    const removeEvent = db.prepare("DELETE FROM warehouse_events WHERE scope=? AND insert_id=?");
    return atomic(db, () => {
      let erased = 0;
      for (const id of insertIds) {
        suppress.run(scope, id);
        removeStage.run(scope, id);
        erased += Number(removeEvent.run(scope, id).changes);
      }
      return erased;
    });
  }

  function pending(after = "", limit = 100) {
    if (!Number.isInteger(limit) || limit < 1 || limit > 1000) throw new Error("Invalid recovery page size");
    return db.prepare(`SELECT data_key,manifest_key FROM warehouse_batches WHERE scope=? AND state='staged'
      AND manifest_key>? ORDER BY manifest_key LIMIT ?`).all(scope, after, limit)
      .map(row => ({ dataKey: String(row.data_key), manifestKey: String(row.manifest_key) }));
  }

  return { scope, stage, pending, commit, erase };
}
