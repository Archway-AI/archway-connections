// Deterministic RFC 4122 UUID derivation for vendor deduplication fields (PostHog `uuid`, HubSpot `uuid`).
import { createHash } from "node:crypto";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Returns `eventId` lowercased if it is already a canonical RFC 4122 UUID, otherwise derives a stable,
 * deterministic UUID (RFC 4122 version 5 shape over SHA-256) from `(namespace, eventId)` so retries
 * send the exact same UUID even for non-UUID event IDs like `purchase_9001`.
 */
export function stableEventUuid(eventId: string, namespace: string): string {
  if (UUID_RE.test(eventId)) return eventId.toLowerCase();
  const bytes = createHash("sha256").update(`archway:connections:${namespace}:${eventId}`).digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}
