import { isDeepStrictEqual } from "node:util";
import { z } from "zod";

const timestamp = z.iso.datetime({ offset: true }).transform(value => Date.parse(value)).pipe(z.number().finite());
const snapshot = z.strictObject({
  workspace_id: z.string().uuid(),
  from: timestamp,
  to: timestamp,
  next_cursor: z.null(),
  rows: z.array(z.strictObject({
    order_id: z.string().min(1),
    visitor_id: z.string().nullable(),
    consent_scope: z.enum(["analytics", "marketing"]),
    ordered_at: timestamp,
    received_at: timestamp,
    touches: z.array(z.record(z.string(), z.unknown())),
    click_ids: z.record(z.string(), z.string()),
  })),
});

function indexSnapshot(input: unknown) {
  const parsed = snapshot.safeParse(input);
  if (!parsed.success) throw new Error("Expected complete order attribution snapshots.");
  const { workspace_id, from, to, rows } = parsed.data;
  if (from >= to) throw new Error("Invalid receipt window.");
  const index = new Map<string, typeof rows[number]>();
  for (const row of rows) {
    if (row.received_at < from || row.received_at >= to || index.has(row.order_id)) {
      throw new Error("Order outside the receipt window or duplicate order.");
    }
    index.set(row.order_id, row);
  }
  return { workspace_id, from, to, index };
}

/** Compare two complete authorized views in memory. No personal values leave the comparison. */
export function compareAttribution(liveInput: unknown, backfillInput: unknown) {
  const live = indexSnapshot(liveInput);
  const backfill = indexSnapshot(backfillInput);
  if (live.workspace_id !== backfill.workspace_id || live.from !== backfill.from || live.to !== backfill.to) {
    throw new Error("Compare one workspace over the same receipt window.");
  }
  const conflicts = { consent_scope: 0, visitor_id: 0, ordered_at: 0, touches: 0, click_ids: 0 };
  let liveOnly = 0;
  let different = 0;
  for (const [id, a] of live.index) {
    const b = backfill.index.get(id);
    if (!b) {
      liveOnly++;
      continue;
    }
    let changed = false;
    for (const key of Object.keys(conflicts) as (keyof typeof conflicts)[]) {
      if (!isDeepStrictEqual(a[key], b[key])) {
        conflicts[key]++;
        changed = true;
      }
    }
    if (changed) different++;
  }
  const paired = live.index.size - liveOnly;
  const backfillOnly = backfill.index.size - paired;
  const agreed = paired - different;
  const held = liveOnly + backfillOnly + different;
  const status = held ? "hold" : agreed ? "matched" : "empty";
  return { status, agreed, held, liveOnly, backfillOnly, different, conflicts } as const;
}
