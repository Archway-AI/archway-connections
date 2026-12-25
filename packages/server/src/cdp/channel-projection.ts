// Channel side effects of one projected event: push tokens and hard bounces on cdp_channel_endpoints, and the
// messaging consent that delivery feedback and a Shopify customer record state in cdp_consent_ledger.
import { createHash, randomUUID } from "node:crypto";
import { canonicalPhoneDigits, type ArchwayEvent } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import type { Deps } from "../deps.ts";
import { invalidateProfileDecisionCache } from "./decision-api.ts";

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

/**
 * Applies an event's push token to the profile's endpoints. `push_token_registered` makes the token active, `push_token_revoked` revokes it,
 * and any other event that carries a token records it without reactivating a revoked one. A token another profile owns is left alone.
 */
async function projectPushEndpoint(tx: Deps, workspaceId: string, profileId: string, event: ArchwayEvent, nowIso: string): Promise<void> {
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

type FeedbackChannel = "email" | "sms" | "push" | "in_app";
const ENDPOINT_CHANNELS: Readonly<Record<Exclude<FeedbackChannel, "in_app">, readonly string[]>> = {
  email: ["email"], sms: ["sms"], push: PUSH_CHANNELS,
};
export const MESSAGING_FEEDBACK_SOURCE = "messaging_feedback";
export const SHOPIFY_CONSENT_SOURCE = "shopify";

/** The channel a delivery-feedback event is about. A message event without `properties.channel` is about email. */
function feedbackChannel(event: ArchwayEvent): FeedbackChannel | undefined {
  if (event.event_name === "sms_opt_out") return "sms";
  const channel = text(event.properties?.channel)?.toLowerCase() ?? "email";
  return channel === "email" || channel === "sms" || channel === "push" || channel === "in_app" ? channel : undefined;
}

/** The endpoint a hard bounce names: its channels, and the address hash when the event carries the address. */
function hardBounceOf(event: ArchwayEvent): { channels: readonly string[]; addressHash: string | null } | null {
  if (event.event_name !== "message_bounced" || event.properties?.bounce_type !== "hard") return null;
  const channel = feedbackChannel(event);
  if (!channel || channel === "in_app") return null;
  const email = text(event.traits?.email)?.toLowerCase();
  const phone = canonicalPhoneDigits(event.traits?.phone);
  const token = text(event.context?.device?.push_token);
  const address = channel === "email" ? email : channel === "sms" ? phone : token;
  return { channels: ENDPOINT_CHANNELS[channel], addressHash: address ? sha256Hex(address) : null };
}

type ConsentStatement = {
  readonly channel: FeedbackChannel;
  readonly status: "subscribed" | "unsubscribed" | "suppressed";
  readonly source: string;
  /** Write only when the same source last stated something else, so a record resent on every update does not restate it. */
  readonly onChange: boolean;
};

const PROVIDER_CONSENT_PROPERTIES = [["email_marketing_consent", "email"], ["sms_marketing_consent", "sms"]] as const;
const CONNECTOR_OPTOUT_PROVIDERS: Readonly<Record<string, { readonly onChange: boolean }>> = {
  // HubSpot never emits "subscribed" (false maps to "unknown"), so write every opt-out event (deduped by event_id).
  hubspot: { onChange: false },
  // Recharge sends accepts_marketing=false on every customer/updated (e.g. address change), so record once on change
  // rather than repeatedly overwriting a newer opt-in from Shopify or another channel.
  recharge: { onChange: true },
};
const LEAD_FORM_PROVIDERS: ReadonlySet<string> = new Set(["meta_lead_ads", "tiktok_lead_ads"]);

/**
 * The marketing consent an event states. A complaint suppresses its channel; an unsubscribe or an SMS opt-out ends it.
 * A trusted Shopify customer record (source_trust >= 2) states email and SMS consent on change.
 * Trusted HubSpot, Recharge, Klaviyo, and Attentive connector events (source_trust >= 2) write opt-outs (`unsubscribed`, or
 * `suppressed` for a Klaviyo or Attentive spam complaint) only and NEVER write `subscribed`, so they cannot re-subscribe an opted-out or spam-suppressed profile and cannot bypass
 * TCPA SMS opt-in requirements.
 * Trusted Meta and TikTok lead events state the explicit opt-in or opt-out answers on the form, `subscribed` included.
 */
export function consentStatementsOf(event: ArchwayEvent, trusted: boolean, sourceKind?: string): ConsentStatement[] {
  const name = event.event_name;
  if (name === "message_complained" || name === "message_unsubscribed" || name === "sms_opt_out") {
    const channel = feedbackChannel(event);
    if (!channel) return [];
    return [{ channel, status: name === "message_complained" ? "suppressed" : "unsubscribed", source: MESSAGING_FEEDBACK_SOURCE, onChange: false }];
  }
  const provider = text(event.properties?.provider)?.toLowerCase();
  if (!trusted || !provider) return [];
  if (name === "consent_updated" && (provider === "klaviyo" || provider === "attentive")) {
    const ch = text(event.properties?.consent_channel)?.toLowerCase();
    const st = text(event.properties?.consent_status)?.toLowerCase();
    if ((ch === "email" || ch === "sms") && (st === "unsubscribed" || st === "suppressed")) {
      return [{ channel: ch, status: st, source: provider, onChange: false }];
    }
    return [];
  }
  // `lead_submitted` is stored under its canonical name `lead` (packages/spec names.ts).
  if (name === "lead" && LEAD_FORM_PROVIDERS.has(provider)) {
    // Lead-ad consent is trusted only from the matching verified webhook connector, never an HTTP write-key call.
    if (sourceKind !== undefined && sourceKind !== `connector_${provider}`) return [];
    // Email may grant `subscribed` or `unsubscribed`; SMS may only record `unsubscribed` from lead forms because
    // automated SMS marketing opt-ins require verified TCPA proof (sender_id + disclosure_copy_hash + opt_in_method).
    const statements: ConsentStatement[] = [];
    for (const [property, channel] of PROVIDER_CONSENT_PROPERTIES) {
      const status = event.properties?.[property];
      if (status === "unsubscribed") statements.push({ channel, status, source: provider, onChange: false });
      else if (status === "subscribed" && channel === "email") statements.push({ channel, status, source: provider, onChange: false });
    }
    return statements;
  }
  if (name !== "identify") return [];
  if (provider === SHOPIFY_CONSENT_SOURCE) {
    const statements: ConsentStatement[] = [];
    for (const [property, channel] of PROVIDER_CONSENT_PROPERTIES) {
      const status = event.properties?.[property];
      if (status === "subscribed" || status === "unsubscribed") statements.push({ channel, status, source: SHOPIFY_CONSENT_SOURCE, onChange: true });
    }
    return statements;
  }
  const connectorRule = Object.hasOwn(CONNECTOR_OPTOUT_PROVIDERS, provider) ? CONNECTOR_OPTOUT_PROVIDERS[provider] : undefined;
  if (!connectorRule) return [];
  const statements: ConsentStatement[] = [];
  for (const [property, channel] of PROVIDER_CONSENT_PROPERTIES) {
    if (event.properties?.[property] === "unsubscribed") {
      statements.push({ channel, status: "unsubscribed", source: provider, onChange: connectorRule.onChange });
    }
  }
  return statements;
}

/** Events whose channel effects run only on the single-event projection path. */
export const needsOrderedChannelProjection = (event: ArchwayEvent): boolean =>
  PUSH_LIFECYCLE_EVENTS.has(event.event_name) || hardBounceOf(event) !== null || consentStatementsOf(event, true).length > 0;

/**
 * Applies one event's channel and consent effects to the profile it resolved to. Every write is idempotent on replay:
 * a bounce only moves an active endpoint, and a consent row is written once per event, channel and source.
 * A change that can end consent rechecks the profile's cohort memberships once it is in effect.
 */
export async function projectChannelEffects(tx: Deps, input: {
  workspaceId: string; profileId: string; event: ArchwayEvent; eventId: string; trusted: boolean; sourceKind?: string; effectiveAt: string; now: string;
}): Promise<void> {
  const { workspaceId, profileId, event, eventId, effectiveAt, now } = input;
  await projectPushEndpoint(tx, workspaceId, profileId, event, now);
  let recheck = false;
  let consentChanged = false;
  const bounce = hardBounceOf(event);
  if (bounce) {
    // Without the address, the bounce is about the endpoint a send would use now (see lookupRecipients).
    const target = bounce.addressHash
      ? sql`address_hash = ${bounce.addressHash}`
      : sql`endpoint_id = (SELECT endpoint_id FROM cdp_channel_endpoints
          WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${profileId}::uuid AND status = 'active'
            AND channel = ANY(${sql.param(bounce.channels)}::text[])
          ORDER BY last_seen_at DESC, endpoint_id ASC LIMIT 1)`;
    const bounced = await tx.db.execute(sql`UPDATE cdp_channel_endpoints SET status = 'bounced'
      WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${profileId}::uuid AND status = 'active'
        AND channel = ANY(${sql.param(bounce.channels)}::text[]) AND ${target}`);
    recheck = (bounced.rowCount ?? 0) > 0;
  }
  for (const statement of consentStatementsOf(event, input.trusted, input.sourceKind)) {
    const evidence = JSON.stringify({ event_id: eventId, event_name: event.event_name });
    const sameSource = sql`l.workspace_id = ${workspaceId}::uuid AND l.profile_id = ${profileId}::uuid
      AND l.channel = ${statement.channel} AND l.purpose = 'marketing' AND l.source = ${statement.source}`;
    const unchanged = statement.onChange
      ? sql`OR (SELECT l.status FROM cdp_consent_ledger l WHERE ${sameSource} AND l.effective_at <= ${effectiveAt}::timestamptz
          ORDER BY l.effective_at DESC LIMIT 1) IS NOT DISTINCT FROM ${statement.status}`
      : sql``;
    // A lead-ad opt-in must never re-subscribe a profile or channel that was already suppressed or unsubscribed.
    const guardPriorOptOut = statement.status === "subscribed" && LEAD_FORM_PROVIDERS.has(statement.source)
      ? sql`AND NOT EXISTS (SELECT 1 FROM cdp_profiles p WHERE p.workspace_id = ${workspaceId}::uuid AND p.profile_id = ${profileId}::uuid AND p.suppressed_at IS NOT NULL)
            AND NOT EXISTS (SELECT 1 FROM cdp_channel_endpoints e WHERE e.workspace_id = ${workspaceId}::uuid AND e.profile_id = ${profileId}::uuid AND e.channel = ${statement.channel} AND e.status = 'suppressed')
            AND COALESCE((SELECT l.status FROM cdp_consent_ledger l
                WHERE l.workspace_id = ${workspaceId}::uuid AND l.profile_id = ${profileId}::uuid
                  AND l.channel = ${statement.channel} AND l.purpose = 'marketing' AND l.effective_at <= ${effectiveAt}::timestamptz
                  AND NOT EXISTS (SELECT 1 FROM cdp_split_grants g WHERE g.consent_id = l.consent_id)
                ORDER BY l.effective_at DESC, (l.endpoint_id IS NOT NULL) DESC,
                  CASE l.status WHEN 'suppressed' THEN 0 WHEN 'unsubscribed' THEN 1 WHEN 'not_subscribed' THEN 2 WHEN 'pending_double_opt_in' THEN 3 ELSE 4 END
                LIMIT 1), 'not_subscribed') NOT IN ('suppressed', 'unsubscribed')`
      : sql``;
    const written = await tx.db.execute(sql`INSERT INTO cdp_consent_ledger
        (consent_id, workspace_id, profile_id, channel, purpose, status, source, evidence, effective_at)
      SELECT ${randomUUID()}::uuid, ${workspaceId}::uuid, ${profileId}::uuid, ${statement.channel}, 'marketing', ${statement.status},
        ${statement.source}, ${evidence}::jsonb, ${effectiveAt}::timestamptz
      WHERE NOT (EXISTS (SELECT 1 FROM cdp_consent_ledger l WHERE ${sameSource} AND l.evidence->>'event_id' = ${eventId}) ${unchanged})
        ${guardPriorOptOut}`);
    if ((written.rowCount ?? 0) > 0) consentChanged = true;
    if (statement.status !== "subscribed" && (written.rowCount ?? 0) > 0 && Date.parse(effectiveAt) <= Date.parse(now)) recheck = true;
  }
  if (recheck) await tx.db.execute(sql`SELECT cdp_recheck_member(${workspaceId}::uuid, ${profileId}::uuid, ${now}::timestamptz)`);
  if (recheck || consentChanged) invalidateProfileDecisionCache(workspaceId);
}
