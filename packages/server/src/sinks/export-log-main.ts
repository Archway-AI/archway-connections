// `pnpm sink:export-log` copies new delivery_log rows to ClickHouse from the watermark (max id there). `--from-id 0` re-copies everything (idempotent).
// Run it from cron or a timer every minute or so. Needs DATABASE_URL and CLICKHOUSE_URL (and CLICKHOUSE_USER, CLICKHOUSE_PASSWORD).
import { applySchema } from "@archwayai/connections-destinations";
import { createDb } from "../db/client.ts";
import { exportDeliveryLog } from "./clickhouse-log.ts";
import { clickHouseFromEnv, parsePositive, parseSinkArgs } from "./env.ts";

const args = parseSinkArgs(process.argv.slice(2));
const ch = clickHouseFromEnv();
const { db, pool } = createDb(process.env.DATABASE_URL!, { max: 2 });
try {
  await applySchema(ch);
  const settle = parsePositive("settle-seconds", args["settle-seconds"]);
  const result = await exportDeliveryLog(db, ch, { batchSize: parsePositive("batch", args.batch), fromId: parsePositive("from-id", args["from-id"]), settleMs: settle === undefined ? undefined : settle * 1000 });
  process.stdout.write(JSON.stringify({ msg: "delivery log export done", ...result }) + "\n");
} finally {
  await pool.end();
}
