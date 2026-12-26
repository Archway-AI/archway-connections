import { isDeepStrictEqual } from "node:util";

const checkpoints = [
  ["Switch without backfill", 0, 0, 2],
  ["Identify", 1, 0, 1],
  ["Stored before 503", 1, 1, 1],
  ["Retry without a duplicate", 1, 1, 1],
  ["Two enabled metrics", 1, 2, 1],
  ["Withdrawal and failed-only replay", 1, 2, 1],
  ["Return to Segment", 1, 2, 1],
  ["Silent warehouse baseline", 0, 0, 100],
  ["Warehouse delta", 2, 0, 2],
  ["Unchanged after query failure", 2, 0, 2],
  ["Warehouse recovery and repeat", 2, 0, 2],
  ["Withdrawal after a key change", 2, 0, 1],
  ["Withdrawal and pause", 2, 0, 2],
  ["Both warehouse schedules paused", 4, 2, 3],
  ["Other baseline rows still absent", 0, 0, 99],
].map(([step, profiles, events, confirmedAbsent]) => ({ step, profiles, events, confirmedAbsent }));

export function expectedCheckpoints() {
  return structuredClone(checkpoints);
}

export function completeRehearsal(rows, mode) {
  if (isDeepStrictEqual(rows, checkpoints)) return true;
  if (mode !== "readback" || !Array.isArray(rows)) return false;
  const legacy = checkpoints.filter(row => row.step !== "Withdrawal after a key change");
  return rows.length === legacy.length && rows.every((row, index) =>
    typeof row?.step === "string" && row.step.trim() && isDeepStrictEqual(row, { ...legacy[index], step: row.step }));
}
