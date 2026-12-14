// Test support for anything that needs a real ClickHouse. Tests read TEST_CLICKHOUSE_URL (default http://127.0.0.1:18123, the compose port),
// TEST_CLICKHOUSE_USER and TEST_CLICKHOUSE_PASSWORD (defaults: the compose dev user). Each caller gets its own database with the schema applied, dropped by `drop()`.
// When no server answers, `createTestClickHouse` returns null and the suite skips with `SKIP_MESSAGE`, so `pnpm check` passes without ClickHouse.
import { randomBytes } from "node:crypto";
import { applySchema, chQuery } from "./client.ts";
import type { ClickHouseTarget } from "./client.ts";

export const TEST_CLICKHOUSE_URL = process.env.TEST_CLICKHOUSE_URL ?? "http://127.0.0.1:18123";
export const SKIP_MESSAGE = `ClickHouse is not reachable at ${TEST_CLICKHOUSE_URL}: start it with \`docker compose up -d clickhouse\` (or set TEST_CLICKHOUSE_URL) to run these tests`;

export type TestClickHouse = { target: ClickHouseTarget; database: string; drop(): Promise<void> };

export async function createTestClickHouse(): Promise<TestClickHouse | null> {
  const admin: ClickHouseTarget = { url: TEST_CLICKHOUSE_URL, user: process.env.TEST_CLICKHOUSE_USER ?? "connections", password: process.env.TEST_CLICKHOUSE_PASSWORD ?? "dev" };
  try {
    const ping = await fetch(new URL("/ping", admin.url), { signal: AbortSignal.timeout(2000) });
    if (!ping.ok) return null;
  } catch {
    return null;
  }
  // The destination only talks to a server the operator allowed (clickhouseUrlProblem); the test server is one.
  const allowed = process.env.CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS ?? "";
  if (!allowed.split(",").map((o) => o.trim()).includes(new URL(TEST_CLICKHOUSE_URL).origin)) process.env.CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS = [allowed, new URL(TEST_CLICKHOUSE_URL).origin].filter(Boolean).join(",");
  const database = `${process.env.TEST_DB_PREFIX ?? "connections_test"}_${randomBytes(5).toString("hex")}`;
  const target = { ...admin, database };
  await applySchema(target);
  return { target, database, drop: async () => void (await chQuery(admin, `DROP DATABASE IF EXISTS ${database} SYNC`)) };
}
