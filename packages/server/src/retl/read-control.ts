import { randomUUID } from "node:crypto";
import { and, eq } from "drizzle-orm";
import pg from "pg";
import { retlSyncRuns } from "../db/schema.ts";
import type { Deps } from "../deps.ts";
import type { WarehouseReadControl } from "../warehouses/common.ts";

type Attempt = Pick<typeof retlSyncRuns.$inferSelect, "workspaceId" | "syncId" | "id" | "leaseToken">;

export function ownAttempt(run: Attempt) {
  return and(
    eq(retlSyncRuns.workspaceId, run.workspaceId), eq(retlSyncRuns.syncId, run.syncId),
    eq(retlSyncRuns.id, run.id), eq(retlSyncRuns.leaseToken, run.leaseToken),
  );
}

// Cancellation may commit on a different server. Never hold a connection across the warehouse read.
export function watchRead(deps: Deps, run: Attempt, durationMs: number) {
  const controller = new AbortController();
  const until = performance.now() + durationMs;
  const intervalMs = 250;
  let observed: (typeof retlSyncRuns.$inferSelect)["warehouseStop"] = null;
  let timer: NodeJS.Timeout | undefined = setTimeout(poll, intervalMs).unref();
  const control: WarehouseReadControl = {
    signal: controller.signal,
    report(result) {
      if (timer && (result === "finished" || controller.signal.aborted)) observed = result;
    },
  };
  async function poll() {
    const [row] = await deps.db.select({ status: retlSyncRuns.status }).from(retlSyncRuns)
      .where(ownAttempt(run)).catch(() => []);
    if (!timer || observed) return;
    if (row?.status === "cancelled") controller.abort();
    else if ((!row || row.status === "reading") && performance.now() < until) {
      timer = setTimeout(poll, intervalMs).unref();
    }
  }
  return {
    control,
    dispose() {
      clearTimeout(timer);
      timer = undefined;
      return observed;
    },
  };
}

async function cancelRead(url: string, pid: number, marker: string) {
  const client = new pg.Client({
    connectionString: url, connectionTimeoutMillis: 1_000, statement_timeout: 1_000, query_timeout: 1_500,
  });
  try {
    await client.connect();
    const result = await client.query<{ sent: boolean }>(`
      SELECT pg_catalog.pg_cancel_backend(pid) AS sent FROM pg_catalog.pg_stat_activity
      WHERE pid = $1 AND application_name = $2 AND state = 'active'
        AND datname = current_database() AND usename = current_user AND backend_type = 'client backend'
    `, [pid, marker]);
    return result.rows[0]?.sent === true;
  } finally {
    await client.end().catch(() => {});
  }
}

export async function readPostgres(client: pg.Client, url: string, sql: string, limit: number, control?: WarehouseReadControl) {
  if (!control) return client.query(sql, [limit]);
  const marker = `archway-retl-${randomUUID()}`;
  const backend = await client.query<{ pid: number }>(
    "SELECT pg_catalog.pg_backend_pid() AS pid, pg_catalog.set_config('application_name', $1, true)", [marker],
  );
  const pid = backend.rows[0]!.pid;
  control.signal.throwIfAborted();
  let sent: Promise<boolean> | undefined;
  function stop() {
    sent = cancelRead(url, pid, marker).catch(() => false);
  }
  control.signal.addEventListener("abort", stop, { once: true });
  try {
    const result = await client.query(sql, [limit]);
    control.report("finished");
    return result;
  } catch (error) {
    // Statement timeouts share SQLSTATE 57014. Only acknowledge an observed user cancellation.
    if (error instanceof pg.DatabaseError && error.code === "57014" &&
        error.message === "canceling statement due to user request" && await sent) {
      control.report("stopped");
    }
    throw error;
  } finally {
    control.signal.removeEventListener("abort", stop);
    // Keep this session dedicated to the read until the second client has closed.
    if (sent) await sent;
  }
}
