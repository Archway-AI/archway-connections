// What the sink commands read from the environment: DATABASE_URL, CLICKHOUSE_URL, and optionally CLICKHOUSE_USER, CLICKHOUSE_PASSWORD, CLICKHOUSE_DATABASE.
import { parseArgs } from "node:util";
import type { ClickHouseTarget } from "@archwayai/connections-destinations";
import { eq } from "drizzle-orm";
import { runWithSystemScope } from "../db/client.ts";
import type { Db } from "../db/client.ts";
import { workspaces } from "../db/schema.ts";

export function clickHouseFromEnv(env: Record<string, string | undefined> = process.env): ClickHouseTarget {
  if (!env.CLICKHOUSE_URL) throw new Error("CLICKHOUSE_URL is required");
  if (!env.DATABASE_URL) throw new Error("DATABASE_URL is required");
  return { url: env.CLICKHOUSE_URL, user: env.CLICKHOUSE_USER || undefined, password: env.CLICKHOUSE_PASSWORD || undefined, database: env.CLICKHOUSE_DATABASE || undefined };
}

export const parseSinkArgs = (args: string[]) => parseArgs({
  args: args[0] === "--" ? args.slice(1) : args,
  options: { from: { type: "string" }, to: { type: "string" }, workspace: { type: "string" }, batch: { type: "string" }, "from-id": { type: "string" }, "settle-seconds": { type: "string" } },
}).values;

export function parseBackfillArgs(args: string[]) {
  const { values, tokens } = parseArgs({
    args: args[0] === "--" ? args.slice(1) : args,
    tokens: true,
    options: {
      from: { type: "string" }, to: { type: "string" }, workspace: { type: "string" }, batch: { type: "string" },
      estimate: { type: "boolean" }, "resend-confirmed": { type: "boolean" }, "max-rows": { type: "string" }, resume: { type: "string" },
    },
  });
  const seen = new Set<string>();
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (seen.has(token.name)) throw new Error(`duplicate --${token.name}`);
    seen.add(token.name);
  }
  return values;
}

export function parseDate(name: string, value: string | undefined): Date | undefined {
  if (value === undefined) return undefined;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) throw new Error(`--${name} is not a date: ${value}`);
  return d;
}

export function parsePositive(name: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new Error(`--${name} must be a whole number`);
  return n;
}

/** A workspace id, or a slug looked up in Postgres. */
export async function resolveWorkspace(db: Db, value: string | undefined): Promise<string | undefined> {
  if (!value) return undefined;
  if (/^[0-9a-f-]{36}$/i.test(value)) return value;
  const [row] = await runWithSystemScope(() => db.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.slug, value)));
  if (!row) throw new Error(`no workspace with slug ${value}`);
  return row.id;
}
