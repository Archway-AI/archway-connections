// SPDX-License-Identifier: Apache-2.0
import { sql } from "drizzle-orm";
import type { DeliveryStatus } from "../db/schema.ts";

type Alias = "d" | "dl" | "deliveries";
export type DeliveryOutcome = DeliveryStatus | "dry_run";

// Shadow rows are terminal for the worker. Older rows only recorded this in the
// attempt log. A later real acceptance supersedes an earlier rehearsal.
export function dryRunDelivery(alias: Alias) {
  const d = sql.identifier(alias);
  return sql`(coalesce(${d}.last_error_class, '') = 'dry_run' or (
    ${d}.status = 'delivered' and exists (
      select 1 from delivery_log rehearsal
      where rehearsal.delivery_id = ${d}.id and rehearsal.outcome = 'dry_run'
      and not exists (
        select 1 from delivery_log sent
        where sent.delivery_id = ${d}.id and sent.outcome = 'delivered' and sent.id > rehearsal.id
      )
    )
  ))`;
}

export function deliveryOutcome(alias: Alias) {
  const status = sql`${sql.identifier(alias)}.status`;
  return sql<DeliveryOutcome>`case when ${status} = 'delivered' and ${dryRunDelivery(alias)}
    then 'dry_run' else ${status} end`;
}
