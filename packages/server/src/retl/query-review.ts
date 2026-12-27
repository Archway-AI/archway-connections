import { eq } from "drizzle-orm";
import { retlSyncState } from "../db/schema.ts";
import type { Deps } from "../deps.ts";
import { sha256Hex } from "../secrets.ts";
import { readProfileModel, requireSettled, requireUniqueModel, validateProfileModel } from "./klaviyo.ts";
import { preservesModelInputs } from "./query-projection.ts";
import { fail, type Routing } from "./review-target.ts";
import { RetlSafeError, testWarehouseRoute, type RetlSyncRow } from "./runner.ts";

async function checkTarget(deps: Deps, sync: RetlSyncRow, routes: Routing) {
  const direct = testWarehouseRoute(routes.routes, sync);
  if (!direct) fail(409, "sync_changed_or_unavailable");
  try {
    await requireUniqueModel(deps, sync);
    await requireSettled(deps, direct.id);
  } catch (error) {
    if (error instanceof RetlSafeError) fail(409, "sync_changed_or_unavailable");
    throw error;
  }
  const rows = await deps.db.select().from(retlSyncState)
    .where(eq(retlSyncState.syncId, sync.id)).orderBy(retlSyncState.rowKey);
  if (!rows.length) fail(409, "sync_changed_or_unavailable");
  // Only compared within one request. Both reads use this ordered projection.
  return { rows, version: sha256Hex(JSON.stringify(rows)) };
}

// Execute each read against the same isolated test connection policy as baseline preview.
// Keep warehouse calls and projection work outside the workspace writer transaction.
export async function reviewQuery(deps: Deps, sync: RetlSyncRow, routes: Routing, querySql: string) {
  if (!preservesModelInputs(sync, querySql)) fail(400, "query_preview_failed");
  const proposed = { ...sync, querySql };
  const checkpoint = await checkTarget(deps, proposed, routes);
  const existing = new Map(checkpoint.rows.map(row => [row.rowKey, row]));
  async function read(model: RetlSyncRow) {
    const raw = await readProfileModel(model, deps);
    const projected = validateProfileModel(raw, model, existing);
    // projectRetlRows preserves order, but strips traits from held profiles. Compare
    // the original email too so a held customer's identity cannot be rebound.
    const email = model.columnMapping.email!;
    return new Map(projected.map((row, index) => [row.rowKey, {
      id: row.identity.user_id, email: raw[index]![email], scope: row.effectiveConsentScope, hash: row.rowHash,
    }]));
  }
  try {
    const before = await read(sync);
    const after = await read(proposed);
    if (after.size !== before.size) throw new RetlSafeError("Model membership changed");
    let queryChanged = 0, queryHeld = 0;
    const snapshot = [];
    for (const [key, row] of after) {
      const current = before.get(key);
      if (!current || current.id !== row.id || current.scope !== row.scope || current.email !== row.email) {
        throw new RetlSafeError("Customer match or permission changed");
      }
      if (current.hash !== row.hash) queryChanged++;
      if (row.scope !== "marketing") queryHeld++;
      snapshot.push(JSON.stringify([key, current.hash, row.hash]));
    }
    return {
      checkpointVersion: checkpoint.version,
      summary: { queryRows: after.size, queryChanged, queryHeld, queryDigest: sha256Hex(JSON.stringify(snapshot.sort())) },
    };
  } catch {
    // Neither a driver's error text nor a failing row belongs in a review response.
    fail(400, "query_preview_failed");
  }
}

export async function recheckQuery(
  tx: Deps, sync: RetlSyncRow, routes: Routing, querySql: string, review: Awaited<ReturnType<typeof reviewQuery>> | undefined,
) {
  if (!review) fail(409, "query_preview_changed");
  const current = await checkTarget(tx, { ...sync, querySql }, routes);
  if (review.checkpointVersion !== current.version) fail(409, "query_preview_changed");
  return review.summary;
}
