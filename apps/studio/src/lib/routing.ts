import type { DestinationRecord } from "./types.ts";
/**
 * Which sources a destination receives. `all` is the server default when `event_filter.source_ids`
 * is absent or empty. `unknown` means only the overview summary is loaded, so no edge may be drawn.
 */
export type DestinationRouting =
  | { readonly kind: "all" }
  | { readonly kind: "sources"; readonly ids: readonly string[] }
  | { readonly kind: "unknown" };

export function destinationRouting(dest: Pick<DestinationRecord, "event_filter">): DestinationRouting {
  const raw = dest.event_filter?.["source_ids"];
  if (!Array.isArray(raw) || raw.length === 0) return { kind: "all" };
  return { kind: "sources", ids: raw.filter((id): id is string => typeof id === "string") };
}

export function routingIncludesSource(routing: DestinationRouting, sourceId: string): boolean {
  if (routing.kind === "all") return true;
  if (routing.kind === "sources") return routing.ids.includes(sourceId);
  return false;
}

export function destinationRoutesSource(
  dest: Pick<DestinationRecord, "event_filter">,
  sourceId: string,
): boolean {
  return routingIncludesSource(destinationRouting(dest), sourceId);
}
