// ClickHouse destination: the analytics copy of post-consent events, one `INSERT ... FORMAT JSONEachRow` per batch over HTTP.
// Facts, read 2026-12-06 from clickhouse.com/docs:
//   HTTP interface: POST with the statement in the `query` URL parameter and the rows in the body; the user and password go in X-ClickHouse-User / X-ClickHouse-Key.
//     https://clickhouse.com/docs/interfaces/http
//   Async inserts: async_insert=1 buffers on the server; wait_for_async_insert=1 holds the answer until the buffer is flushed, so a flush error comes back
//     as an HTTP error and the worker retries. https://clickhouse.com/docs/optimize/asynchronous-inserts
//   Deduplication: insert_deduplication_token names the insert; a second insert with the same token into a table that keeps dedup state is dropped.
//     A non-replicated MergeTree table keeps it only when non_replicated_deduplication_window > 0 (clickhouse/events.sql sets it), and only for its last 1000 inserts.
//     https://clickhouse.com/docs/guides/developer/deduplicating-inserts-on-retries
//   ReplacingMergeTree collapses rows with one sorting key at merge time, so a duplicate that slips past the token still disappears.
// Errors: an unknown table or database is 404, a malformed row or unknown column 400, a bad user or password 401 or 403 (error code 516),
//   overload or a failed flush 5xx. The answer text can quote the offending row, so only the error name in its closing parentheses is kept.
// Test mode is a dry run: this destination has no sandbox, and a test destination would write into the live table.
import { createHash } from "node:crypto";
import { classifyByStatus, failAll, httpError, okAll, redactUrl, request } from "@archwayai/connections-sdk";
import type { DeliveryError, DestinationAdapter, MappedItem, SendContext, SendResult } from "@archwayai/connections-sdk";
import { chAuthHeaders, insertSettings } from "./client.ts";
import { clickhouseConfig, mapClickHouse } from "./map.ts";
import type { ClickHouseConfig, EventsRow } from "./map.ts";

export { applySchema, chQuery, chRows, chString, ClickHouseError, CH_IDENTIFIER, DEFAULT_DATABASE, dbOf, insertSettings, SCHEMA_DIR, statementsOf } from "./client.ts";
export type { ClickHouseTarget } from "./client.ts";
export { chTime, clickhouseConfig, mapClickHouse, rowVersion, withoutPii } from "./map.ts";
export type { ClickHouseConfig, EventsRow } from "./map.ts";

/**
 * The deduplication token of a batch: a hash of its sorted `workspace_id:event_id:trust` triples.
 * The adapter contract gives a send() no claimed-batch id, and a worker maps again on a retry, so the id could not be stable anyway. A content hash is stronger:
 * the same events at the same trust always give the same token for live delivery and unbounded backfill.
 * The workspace is in the hash because two workspaces can share an event id (`purchase_1001`) and write to one table: without it the second insert would be dropped as a repeat, with a 200.
 * Trust is in the hash so that the verified server copy of an order, which shares the browser copy's `event_id`, is not dropped as a repeat of the browser's insert.
 */
export function batchToken(rows: { workspace_id: string; event_id: string; trust: number }[]): string {
  const lines = rows.map((r) => `${r.workspace_id}:${r.event_id}:${r.trust}`).sort();
  return createHash("sha256").update(lines.join("\n")).digest("hex");
}

// Bounded backfill may remove confirmed rows from a page. Two sources can share
// both event ID and trust, so a remaining newer version needs its own token.
// Only stored timestamps survive remapping. Live retry timestamps can change.
function backfillToken(rows: EventsRow[]): string {
  const lines = rows.map(row => JSON.stringify([row.workspace_id, row.event_id, row.trust, row.version])).sort();
  return createHash("sha256").update("clickhouse-backfill-v1\n").update(lines.join("\n")).digest("hex");
}

/** ClickHouse ends its message with `(ERROR_NAME) (version ...)`. The last such name is taken, so a quoted row cannot pose as one. */
const errorName = (text: string): string | undefined => [...text.matchAll(/\(([A-Z][A-Z0-9_]{2,})\)/g)].at(-1)?.[1];

function resolveUrl(config: ClickHouseConfig): string | undefined {
  return config.url ?? process.env.CLICKHOUSE_URL;
}

const originOf = (value: string): string | undefined => { try { return new URL(value).origin; } catch { return undefined; } };

/**
 * The ClickHouse destination sends events and the ClickHouse login to its `url`, so the url may name only a server the operator chose: the origin of CLICKHOUSE_URL, or one listed in
 * CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS (comma separated). Origins are compared whole (scheme, host, port), so `http://127.0.0.1:8123@evil.example` and a host that only starts
 * like an allowed one do not pass. Without this an admin key could point a workspace at an internal service or an outside server and read the login from the request.
 */
export function clickhouseUrlProblem(url: string, env: Record<string, string | undefined> = process.env): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "ClickHouse url is not a valid http(s) url";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return "ClickHouse url is not a valid http(s) url";
  if (parsed.username || parsed.password) return "ClickHouse url is not allowed: embedded credentials are forbidden";
  if (parsed.search || parsed.hash) return "ClickHouse url is not allowed: query parameters and fragments are forbidden";
  const origin = parsed.origin;
  if (!origin || origin === "null") return "ClickHouse url is not a valid http(s) url";
  const allowed = [env.CLICKHOUSE_URL, ...(env.CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS ?? "").split(",")].map((v) => originOf((v ?? "").trim())).filter((o): o is string => o !== undefined);
  return allowed.includes(origin) ? undefined : `ClickHouse url ${origin} is not allowed: use the CLICKHOUSE_URL server, or list its origin in CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS`;
}

type ClickHouseSendContext = SendContext<ClickHouseConfig> & { versionedBackfill?: boolean };

async function send(items: MappedItem[], ctx: ClickHouseSendContext): Promise<SendResult> {
  if (items.length === 0) return { http: [], outcomes: [] };
  const rows = items.map((i) => i.item as EventsRow);
  const token = ctx.versionedBackfill ? backfillToken(rows) : batchToken(rows);
  const base = resolveUrl(ctx.config);
  const summary = { database: ctx.config.database, table: ctx.config.table, rows: rows.length, token };
  if (ctx.testMode) return { dryRun: true, http: [{ method: "POST", url: base ? redactUrl(base) : "clickhouse/", durationMs: 0, request: summary }], outcomes: okAll(items.length) };
  if (!base) return { http: [], outcomes: failAll(items.length, { message: "no ClickHouse url: set the destination config url or CLICKHOUSE_URL", code: "missing_url" }) };
  // Checked on every send, not only when the destination was saved: a stored config can name a server that is no longer allowed.
  const problem = ctx.config.url ? clickhouseUrlProblem(ctx.config.url) : undefined;
  if (problem) return { http: [], outcomes: failAll(items.length, { message: problem, code: "url_not_allowed" }) };
  const url = new URL(base);
  url.searchParams.set("query", `INSERT INTO ${ctx.config.database}.${ctx.config.table} FORMAT JSONEachRow`);
  for (const [k, v] of Object.entries(insertSettings(token))) url.searchParams.set(k, v);
  const res = await request({
    fetch: ctx.fetch,
    method: "POST",
    url: url.toString(),
    headers: chAuthHeaders(ctx.credentials.user, ctx.credentials.password),
    rawBody: rows.map((r) => JSON.stringify(r)).join("\n"),
    timeoutMs: 30_000,
    signal: ctx.signal,
    summary,
    excerptChars: 0,
  });
  if (res.error) return { http: [res.record], outcomes: failAll(items.length, res.error) };
  if (res.status !== undefined && res.status >= 200 && res.status < 300) return { http: [res.record], outcomes: okAll(items.length) };
  const name = errorName(res.text);
  res.record.responseExcerpt = name ?? "";
  const error: DeliveryError = { ...httpError(res, name) };
  error.message = name ? `HTTP ${res.status} ${name}` : `HTTP ${res.status}`;
  return { http: [res.record], outcomes: failAll(items.length, error) };
}

export const clickhouseAdapter: DestinationAdapter<ClickHouseConfig> & { send: typeof send } = {
  type: "clickhouse",
  label: "ClickHouse",
  category: "analytics",
  // 1000 rows is far below what ClickHouse takes in one insert and keeps a rejected batch cheap to isolate. A few requests a second is plenty with async inserts.
  limits: { maxBatchSize: 1000, requestsPerSecond: 5 },
  credentialKeys: ["user", "password"],
  configSchema: clickhouseConfig,
  map: mapClickHouse,
  send,
  // A destination with no url is a settings problem a retry cannot fix: park it like missing credentials.
  classify: (error) => (error.code === "missing_url" || error.code === "url_not_allowed" ? "reauth" : classifyByStatus(error)),
  configProblem: (config) => (config.url ? clickhouseUrlProblem(config.url) : undefined),
};
