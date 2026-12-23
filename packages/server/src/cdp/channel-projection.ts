// Channel side effects of one projected event: push tokens on cdp_channel_endpoints.
import { createHash, randomUUID } from "node:crypto";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import type { Deps } from "../deps.ts";

const sha256Hex = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");

export type PushChannel = "push_apns" | "push_fcm" | "push_web";
const PUSH_CHANNELS: readonly PushChannel[] = ["push_apns", "push_fcm", "push_web"];
// A provider names the transport. Without one, the platform's native transport is assumed.
const PUSH_CHANNEL_BY_PROVIDER: Readonly<Record<string, PushChannel>> = { apns: "push_apns", fcm: "push_fcm", web_push: "push_web", webpush: "push_web" };
const PUSH_CHANNEL_BY_PLATFORM: Readonly<Record<string, PushChannel>> = { ios: "push_apns", android: "push_fcm", web: "push_web" };

export type PushEndpoint = {
  readonly channel: PushChannel;
  readonly token: string;
  readonly tokenHash: string;
  readonly platform: string | null;
  readonly appVersion: string | null;
  readonly osPermission: string | null;
};

const text = (value: unknown): string | undefined => (typeof value === "string" && value.trim() ? value.trim() : undefined);

/** The push endpoint an event names in `context.device.push_token`, or null when it carries no token or no platform or provider to route it. */
export function pushEndpointOf(event: ArchwayEvent): PushEndpoint | null {
  const device = event.context?.device;
  const token = text(device?.push_token);
  if (!token) return null;
  const platform = text(event.properties?.platform)?.toLowerCase() ?? text(device?.platform)?.toLowerCase();
  const provider = text(event.properties?.provider)?.toLowerCase();
  const channel = (provider && PUSH_CHANNEL_BY_PROVIDER[provider]) || (platform && PUSH_CHANNEL_BY_PLATFORM[platform]);
  if (!channel) return null;
  return {
    channel, token, tokenHash: sha256Hex(token), platform: platform ?? null,
    appVersion: text(event.properties?.app_version) ?? text(device?.app_version) ?? null,
    osPermission: device?.push_permission ?? null,
  };
}

const PUSH_LIFECYCLE_EVENTS = new Set(["push_token_registered", "push_token_revoked"]);

/** Events whose channel effects run only on the single-event projection path. */
export const needsOrderedChannelProjection = (event: ArchwayEvent): boolean => PUSH_LIFECYCLE_EVENTS.has(event.event_name);

/**
 * Applies an event's push token to the profile's endpoints. `push_token_registered` makes the token active, `push_token_revoked` revokes it,
 * and any other event that carries a token records it without reactivating a revoked one. A token another profile owns is left alone.
 */
export async function projectPushEndpoint(tx: Deps, workspaceId: string, profileId: string, event: ArchwayEvent, nowIso: string): Promise<void> {
  const push = pushEndpointOf(event);
  if (!push) return;
  if (event.event_name === "push_token_revoked") {
    await tx.db.execute(sql`UPDATE cdp_channel_endpoints SET status = 'revoked', last_seen_at = ${nowIso}::timestamptz
      WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${profileId}::uuid AND address_hash = ${push.tokenHash}
        AND channel = ANY(${sql.param(PUSH_CHANNELS)}::text[])`);
    return;
  }
  const registers = event.event_name === "push_token_registered";
  await tx.db.execute(sql`INSERT INTO cdp_channel_endpoints
      (workspace_id, endpoint_id, profile_id, channel, address_or_token, address_hash, platform, app_version, os_permission, status, last_seen_at, created_at)
    VALUES (${workspaceId}::uuid, ${randomUUID()}::uuid, ${profileId}::uuid, ${push.channel}, ${push.token}, ${push.tokenHash},
      ${push.platform}, ${push.appVersion}, ${push.osPermission}, 'active', ${nowIso}::timestamptz, ${nowIso}::timestamptz)
    ON CONFLICT (workspace_id, channel, address_hash) DO UPDATE SET
      status = CASE WHEN ${registers}::boolean THEN 'active' ELSE cdp_channel_endpoints.status END,
      platform = COALESCE(EXCLUDED.platform, cdp_channel_endpoints.platform),
      app_version = COALESCE(EXCLUDED.app_version, cdp_channel_endpoints.app_version),
      os_permission = COALESCE(EXCLUDED.os_permission, cdp_channel_endpoints.os_permission),
      last_seen_at = EXCLUDED.last_seen_at
    WHERE cdp_channel_endpoints.profile_id = EXCLUDED.profile_id`);
}
