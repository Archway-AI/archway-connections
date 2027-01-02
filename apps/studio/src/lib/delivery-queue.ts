import type { StudioDeliveryItem } from "./types.ts";

const QUEUE_LIMIT = 100;

export interface QueueSelection {
  readonly workspaceId: string | null;
  readonly destination: string;
  readonly status: string;
}

// A new selection renders before its effect starts the next read.
export function currentQueue<T extends QueueSelection>(result: T | null, selection: QueueSelection): T | null {
  return result && result.workspaceId === selection.workspaceId &&
    result.destination === selection.destination && result.status === selection.status ? result : null;
}

export function deliveryQueueQuery(status: string, destination: string): URLSearchParams {
  const params = new URLSearchParams({ limit: String(QUEUE_LIMIT) });
  if (status !== "all") params.set("status", status === "pending" ? "pending,in_flight" : status);
  if (destination !== "all") params.set("destination_id", destination);
  return params;
}

export function queueLimitNotice(count: number, limit = QUEUE_LIMIT): string | null {
  return count >= limit ? `Latest ${limit} deliveries by update time. Older matches may be missing.` : null;
}

export function queueRows(data: { readonly deliveries?: readonly StudioDeliveryItem[] }): readonly StudioDeliveryItem[] {
  const rows = data?.deliveries;
  if (!Array.isArray(rows) || rows.some((row) =>
    typeof row?.id !== "string" || !row.id || typeof row.status !== "string" || !row.status
  )) {
    throw new Error("The delivery queue response was incomplete. Try again.");
  }
  return rows;
}
