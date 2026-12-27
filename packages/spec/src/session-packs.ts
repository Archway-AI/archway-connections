import { z } from "zod";
import { effectiveScope } from "./consent.ts";
import { EventEnvelope } from "./event.ts";
import type { ArchwayEvent } from "./event.ts";

/** Opt-in qualification for one object lifecycle. Existing collectors still accept other custom events. */
export const SESSION_PACKS_V1 = {
  commerce: { key: "checkout_id", sequence: ["checkout_started", "purchase"] },
  saas: { key: "account_id", sequence: ["sign_up", "subscription_created"] },
  mobile: { key: "app_id", sequence: ["application_opened", "screen_view"] },
  video: { key: "video_id", sequence: ["video_started", "video_progress", "video_completed"] },
  messaging: { key: "message_id", sequence: ["message_sent", "message_delivered", "message_opened"] },
  ai: { key: "request_id", sequence: ["ai_generation_started", "ai_generation_completed"] },
} as const;
export type SessionPack = keyof typeof SESSION_PACKS_V1;

const identifier = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.:/-]{0,127}$/);
const usage = z.object({
  model: identifier, request_id: identifier,
  input_tokens: z.int().nonnegative(), output_tokens: z.int().nonnegative(),
  cost_micros: z.int().nonnegative(), currency: z.string().regex(/^[A-Z]{3}$/),
});
const request = usage.pick({ model: true, request_id: true });

/** Check the canonical envelope, chronology and relationships without echoing customer data in diagnostics. */
export function qualifyEventSession(pack: SessionPack, rows: readonly unknown[]) {
  if (!Object.hasOwn(SESSION_PACKS_V1, pack)) throw new Error("Unknown session pack");
  const { key, sequence } = SESSION_PACKS_V1[pack];
  if (rows.length !== sequence.length) throw new Error("Incomplete or extended session");
  const seen = new Set<string>();
  const events: ArchwayEvent[] = [];
  let instant = -Infinity;
  for (const [i, raw] of rows.entries()) {
    const result = EventEnvelope.safeParse(raw);
    if (!result.success) throw new Error(`Invalid event at position ${i + 1}`);
    const event = result.data;
    const first = events[0];
    const scope = effectiveScope(event.consent);
    if (scope !== "marketing" && scope !== "analytics") throw new Error("Session lacks analytics permission");
    if (sequence[i] !== event.event_name || seen.has(event.event_id) || Date.parse(event.occurred_at) < instant) {
      throw new Error("Unexpected order or duplicate event");
    }
    const props = event.properties;
    const id = props[key];
    if (!identifier.safeParse(id).success || !event.identity.session_id ||
      (first && (first.identity.session_id !== event.identity.session_id || first.tenant_id !== event.tenant_id ||
        first.environment !== event.environment || first.properties[key] !== id))) throw new Error("Unrelated session events");
    if (pack === "mobile" && (event.source !== "android" && event.source !== "ios" || first && first.source !== event.source)) {
      throw new Error("Inconsistent mobile platform");
    }
    if (pack === "messaging" && (!props.channel || first && first.properties.channel !== props.channel)) {
      throw new Error("Inconsistent message channel");
    }
    if (pack === "ai") {
      const parsed = (i === 0 ? request : usage).safeParse(props);
      if (!parsed.success || first && first.properties.model !== parsed.data.model) throw new Error("Invalid AI telemetry");
      // Emit only metering fields. The caller's raw event, context, traits and free text never enter the receipt.
    }
    instant = Date.parse(event.occurred_at);
    seen.add(event.event_id);
    events.push(event);
  }
  const base = { version: 1, pack, count: events.length, duration_ms: instant - Date.parse(events[0]!.occurred_at) };
  if (pack !== "ai") return base;
  const { input_tokens, output_tokens, cost_micros, currency } = usage.parse(events.at(-1)!.properties);
  if (!Number.isSafeInteger(input_tokens + output_tokens)) throw new Error("Token total exceeds integer range");
  return { ...base, usage: { input_tokens, output_tokens, total_tokens: input_tokens + output_tokens, cost_micros, currency } };
}
