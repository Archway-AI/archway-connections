import { readFileSync } from "node:fs";
import { compareAttribution } from "../packages/server/src/admin/compare-attribution.ts";

try {
  const { live, backfill } = JSON.parse(readFileSync(0, "utf8"));
  const result = compareAttribution(live, backfill);
  console.log(JSON.stringify(result));
  if (result.status !== "matched") process.exitCode = 1;
} catch {
  console.error("Comparison refused. Check workspace, time window, row format, duplicates and pagination.");
  process.exitCode = 2;
}
