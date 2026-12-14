// Maps an Archway event to one `events` row (clickhouse/events.sql). The row never holds raw identity data: no traits, no ip,
// and no email, phone, name or address in properties or the URL query. `person_keys` (hashes, plus the producer's own ids) is what ties rows to a person.
import { effectiveScope, personKeys, sourceTrust } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { z } from "zod";
import type { MapContext, MapResult } from "@archwayai/connections-sdk";
import { CH_IDENTIFIER, DEFAULT_DATABASE } from "./client.ts";

export const clickhouseConfig = z.object({
  /** The HTTP endpoint (`http://127.0.0.1:8123`). Absent: the CLICKHOUSE_URL environment variable. */
  url: z.url().optional(),
  database: z.string().regex(CH_IDENTIFIER).default(DEFAULT_DATABASE),
  table: z.string().regex(CH_IDENTIFIER).default("events"),
});
export type ClickHouseConfig = z.infer<typeof clickhouseConfig>;

/** Keys whose values are identity data, compared lower-case with `-` as `_`. Removed at any depth, from properties and from URL query strings. */
const PII_KEYS = new Set([
  "email", "email_address", "e_mail", "customer_email", "phone", "phone_number", "mobile", "telephone", "customer_phone",
  "first_name", "last_name", "full_name", "fullname", "firstname", "lastname", "given_name", "family_name", "surname",
  "address", "address1", "address2", "street", "street_address", "shipping_address", "billing_address", "city", "region", "postal_code", "postcode", "post_code", "zip", "zip_code",
  "birthdate", "birth_date", "date_of_birth", "dob", "gender", "ip", "ip_address",
]);
const isPiiKey = (key: string): boolean => PII_KEYS.has(key.toLowerCase().replaceAll("-", "_"));
const EMAIL_LIKE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function withoutPii(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutPii);
  if (typeof value === "string") return EMAIL_LIKE.test(value.trim()) ? "[email]" : value;
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).filter(([k]) => !isPiiKey(k)).map(([k, v]) => [k, withoutPii(v)]));
  return value;
}

/** A URL without identity query parameters. One that does not parse (a relative path) loses its whole query and fragment, because no parameter can be told apart. */
function cleanUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw);
    for (const k of [...u.searchParams.keys()]) if (isPiiKey(k)) u.searchParams.delete(k);
    return u.toString();
  } catch {
    return raw.split(/[?#]/, 1)[0] || null;
  }
}

/** ClickHouse DateTime64(3) text, UTC. Written out so no parsing setting is needed on the server. */
export const chTime = (d: Date): string => d.toISOString().replace("T", " ").replace("Z", "");

export type EventsRow = Record<string, unknown> & { workspace_id: string; event_id: string; version: number; trust: number };

/** trust * 1e13 + epoch milliseconds: still below 2^53, so it travels as a JSON number. */
export const rowVersion = (trust: number, receivedAt: Date): number => trust * 10_000_000_000_000 + receivedAt.getTime();

export function mapClickHouse(event: ArchwayEvent, ctx: MapContext<ClickHouseConfig>): MapResult {
  if (!event.tenant_id) return { kind: "skip", reason: "no tenant_id (workspace) on the event" };
  const occurred = new Date(event.occurred_at);
  if (Number.isNaN(occurred.getTime())) return { kind: "skip", reason: "occurred_at is not a date" };
  const trust = sourceTrust(event.source);
  const { items, ...rest } = event.properties as { items?: unknown } & Record<string, unknown>;
  const itemList = Array.isArray(items) ? withoutPii(items) as unknown[] : [];
  const properties = withoutPii(rest) as Record<string, unknown>;
  const { ga, ...marketingClickIds } = event.context.click_ids as Record<string, string | undefined>;
  const campaign = event.context.campaign;
  const keys = personKeys(event);
  const row: EventsRow = {
    workspace_id: event.tenant_id,
    event_id: event.event_id,
    version: rowVersion(trust, ctx.now),
    event_name: event.event_name,
    type: event.type,
    occurred_at: chTime(occurred),
    received_at: chTime(ctx.now),
    source: event.source,
    environment: event.environment,
    consent_scope: effectiveScope(event.consent),
    trust,
    person_keys: keys,
    instance_id: event.identity.instance_id,
    session_id: event.identity.session_id,
    user_id: event.identity.user_id,
    page_url: cleanUrl(event.context.page_url),
    page_path: event.context.page_path ?? null,
    referrer: cleanUrl(event.context.referrer),
    referrer_origin: event.context.referrer_origin ?? null,
    user_agent: event.context.user_agent ?? null,
    locale: event.context.locale ?? null,
    timezone: event.context.timezone ?? null,
    utm_source: campaign?.source ?? null,
    utm_medium: campaign?.medium ?? null,
    utm_campaign: campaign?.name ?? null,
    utm_term: campaign?.term ?? null,
    utm_content: campaign?.content ?? null,
    ga: ga ?? null,
    click_ids_json: JSON.stringify(marketingClickIds),
    currency: typeof properties.currency === "string" ? properties.currency : null,
    value_minor: Number.isSafeInteger(properties.value_minor) ? (properties.value_minor as number) : null,
    order_id: typeof properties.order_id === "string" ? properties.order_id : null,
    item_count: itemList.length > 0 ? itemList.length : null,
    items_json: JSON.stringify(itemList),
    properties_json: JSON.stringify(properties),
  };
  return { kind: "item", item: row, matchInputs: [...(keys.length ? ["person_keys"] : [])], vendorEventName: event.event_name };
}
