// Mixpanel Ingestion API destination (actions: identify, track_event). Contract cited 2026-12-23 from developer.mixpanel.com:
//   Import     POST https://api.mixpanel.com/import?strict=1&project_id={id} (EU: api-eu.mixpanel.com), Authorization: Basic base64(service account user:secret),
//              body [ { event, properties: { time (epoch ms), distinct_id, $insert_id, $device_id?, $user_id?, ... } } ], up to 2,000 events per request.
//              $insert_id deduplicates; it must be 36 characters or fewer of [A-Za-z0-9-]. https://developer.mixpanel.com/reference/import-events
//   Answer     200 { code: 200, num_records_imported, status: "OK" }. With strict=1 a 400 still imports the valid records and lists the rest:
//              { code: 400, num_records_imported, failed_records: [{ index, $insert_id, field, message }] }.
//   Profiles   POST https://api.mixpanel.com/engage?verbose=1&ip=0 (the docs anchor this as #profile-set), body [ { $token, $distinct_id, $set } ].
//              The project token travels in the body. With verbose=1 the answer is { status: 1, error: null } or { status: 0, error }.
//              https://developer.mixpanel.com/reference/profile-set
//   Test mode  Neither endpoint has a validate-only flag: testMode is a local dry run.
import { classifyByStatus, defineActionDestination, failAll, httpError, makeScrubber, MONEY_EVENT_NAMES, MoneyMappingSchema, okAll, request, selectDestinationMoney } from "@archwayai/connections-sdk";
import type { ActionDestinationAdapter, ActionMappedItem, ItemOutcome, SendContext, SendResult } from "@archwayai/connections-sdk";
import { toMajor } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { z } from "zod";
import { stableEventUuid } from "../uuid.ts";

export const MIXPANEL_HOSTS = { us: "https://api.mixpanel.com", eu: "https://api-eu.mixpanel.com" } as const;

export const MixpanelConfig = z.object({
  projectId: z.string().regex(/^\d{1,12}$/),
  region: z.enum(["us", "eu"]).default("us"),
  /** Event renames; null skips an event. */
  eventMap: z.record(z.string(), z.string().min(1).max(255).nullable()).default({}),
  money: MoneyMappingSchema.optional(),
});
export type MixpanelConfig = z.infer<typeof MixpanelConfig>;

const Scalar = z.union([z.string(), z.number(), z.boolean(), z.null()]);
const ImportEventSchema = z.object({
  event: z.string().min(1).max(255),
  properties: z.object({ time: z.number().int(), distinct_id: z.string().min(1), $insert_id: z.string().regex(/^[A-Za-z0-9-]{1,36}$/) }).catchall(Scalar),
});
const ProfileSetSchema = z.object({ $distinct_id: z.string().min(1), $set: z.record(z.string(), Scalar) });
export type MixpanelImportEvent = z.infer<typeof ImportEventSchema>;
export type MixpanelProfileSet = z.infer<typeof ProfileSetSchema>;

/** event_id when it already fits Mixpanel's $insert_id rules, otherwise a stable UUID derived from it. */
export function mixpanelInsertId(eventId: string): string {
  return /^[A-Za-z0-9-]{1,36}$/.test(eventId) ? eventId : stableEventUuid(eventId, "mixpanel");
}

function scalarProps(src: Record<string, unknown>): Record<string, string | number | boolean | null> {
  const out: Record<string, string | number | boolean | null> = {};
  for (const [k, v] of Object.entries(src)) {
    if (typeof v === "string" || typeof v === "boolean" || v === null || (typeof v === "number" && Number.isFinite(v))) out[k] = v;
  }
  return out;
}

const distinctIdOf = (event: ArchwayEvent): string | undefined => event.identity.user_id ?? event.identity.instance_id ?? undefined;
const matchInputsOf = (event: ArchwayEvent): string[] => [...(event.identity.user_id ? ["user_id"] : []), ...(event.identity.instance_id ? ["device_id"] : [])];
const NO_ID = "Mixpanel needs identity.user_id or identity.instance_id";
const RECORD_FAILED = "mixpanel_record_failed";
const PROFILE_FAILED = "mixpanel_profile_failed";

function dryRun(url: string, summary: Record<string, unknown>, count: number): SendResult {
  return { http: [{ method: "POST", url, durationMs: 0, request: summary }], outcomes: okAll(count), dryRun: true };
}

async function importEvents(items: ActionMappedItem<MixpanelImportEvent>[], ctx: SendContext<MixpanelConfig>): Promise<SendResult> {
  if (items.length === 0) return { http: [], outcomes: [] };
  const url = `${MIXPANEL_HOSTS[ctx.config.region]}/import?strict=1&project_id=${ctx.config.projectId}`;
  const summary = { endpoint: "import", events: items.length, names: items.map((i) => i.vendorEventName), event_ids: items.map((i) => i.eventId) };
  if (ctx.testMode) return dryRun(url, summary, items.length);
  const user = ctx.credentials.service_account_username ?? "";
  const secret = ctx.credentials.service_account_secret ?? "";
  const basic = Buffer.from(`${user}:${secret}`).toString("base64");
  const scrub = makeScrubber([secret, user, basic, ...items.map((i) => i.payload.properties.distinct_id)]);
  const res = await request({ fetch: ctx.fetch, method: "POST", url, headers: { authorization: `Basic ${basic}`, accept: "application/json" }, json: items.map((i) => i.payload), signal: ctx.signal, summary });
  if (res.record.responseExcerpt) res.record.responseExcerpt = scrub(res.record.responseExcerpt);
  if (res.error) return { http: [res.record], outcomes: failAll(items.length, { ...res.error, message: scrub(res.error.message) }) };
  if (res.status !== undefined && res.status >= 200 && res.status < 300) return { http: [res.record], outcomes: okAll(items.length) };
  let body: { error?: unknown; failed_records?: { index?: unknown; field?: unknown; message?: unknown }[] } | undefined;
  try {
    body = JSON.parse(res.text) as typeof body;
  } catch {
    body = undefined;
  }
  // strict=1: a 400 that lists failed_records imported every record it does not list.
  if (res.status === 400 && Array.isArray(body?.failed_records) && body.failed_records.length > 0) {
    const failed = new Map<number, string>();
    for (const f of body.failed_records) if (typeof f.index === "number") failed.set(f.index, `${typeof f.field === "string" ? f.field : "record"}: ${typeof f.message === "string" ? f.message : "invalid"}`);
    const outcomes: ItemOutcome[] = items.map((_, idx) => {
      const why = failed.get(idx);
      return why === undefined ? { ok: true } : { ok: false, error: { message: scrub(`Mixpanel record ${idx} ${why}`).slice(0, 300), status: 400, code: RECORD_FAILED } };
    });
    return { http: [res.record], outcomes };
  }
  const why = typeof body?.error === "string" ? `: ${body.error}` : "";
  return { http: [res.record], outcomes: failAll(items.length, { ...httpError(res), message: scrub(`Mixpanel import ${res.status}${why}`).slice(0, 300) }) };
}

async function setProfiles(items: ActionMappedItem<MixpanelProfileSet>[], ctx: SendContext<MixpanelConfig>): Promise<SendResult> {
  if (items.length === 0) return { http: [], outcomes: [] };
  const url = `${MIXPANEL_HOSTS[ctx.config.region]}/engage?verbose=1&ip=0`;
  const summary = { endpoint: "engage#profile-set", profiles: items.length, event_ids: items.map((i) => i.eventId) };
  if (ctx.testMode) return dryRun(url, summary, items.length);
  const token = ctx.credentials.project_token ?? "";
  const scrub = makeScrubber([token, ...items.flatMap((i) => [i.payload.$distinct_id, ...Object.values(i.payload.$set).map((v) => (typeof v === "string" ? v : undefined))])]);
  const res = await request({
    fetch: ctx.fetch,
    method: "POST",
    url,
    headers: { accept: "application/json" },
    json: items.map((i) => ({ $token: token, ...i.payload })),
    signal: ctx.signal,
    summary,
  });
  if (res.record.responseExcerpt) res.record.responseExcerpt = scrub(res.record.responseExcerpt);
  if (res.error) return { http: [res.record], outcomes: failAll(items.length, { ...res.error, message: scrub(res.error.message) }) };
  let body: { status?: unknown; error?: unknown } | undefined;
  try {
    body = JSON.parse(res.text) as typeof body;
  } catch {
    body = undefined;
  }
  if (res.status !== undefined && res.status >= 200 && res.status < 300) {
    if (body?.status === 0) return { http: [res.record], outcomes: failAll(items.length, { message: scrub(`Mixpanel engage: ${typeof body.error === "string" ? body.error : "rejected"}`).slice(0, 300), status: res.status, code: PROFILE_FAILED }) };
    return { http: [res.record], outcomes: okAll(items.length) };
  }
  const why = typeof body?.error === "string" ? `: ${body.error}` : "";
  return { http: [res.record], outcomes: failAll(items.length, { ...httpError(res), message: scrub(`Mixpanel engage ${res.status}${why}`).slice(0, 300) }) };
}

export const mixpanelAdapter: ActionDestinationAdapter<MixpanelConfig> = defineActionDestination<MixpanelConfig>({
  type: "mixpanel",
  label: "Mixpanel",
  category: "analytics",
  limits: { maxBatchSize: 2000, requestsPerSecond: 10 },
  credentialKeys: ["service_account_username", "service_account_secret", "project_token"],
  configSchema: MixpanelConfig,
  classify(error) {
    if (error.code === RECORD_FAILED || error.code === PROFILE_FAILED) return "drop";
    return classifyByStatus(error);
  },
  actions: {
    identify: {
      key: "identify",
      name: "Set Profile",
      description: "Sets Mixpanel user profile properties ($set) on identify events.",
      category: "analytics",
      defaultTrigger: 'type == "identify"',
      fieldsSchema: ProfileSetSchema,
      map(event) {
        const distinct = distinctIdOf(event);
        if (!distinct) return { kind: "skip", reason: NO_ID };
        const t = event.traits;
        const set = {
          ...(t.email ? { $email: t.email.trim().toLowerCase() } : {}),
          ...(t.first_name ? { $first_name: t.first_name } : {}),
          ...(t.last_name ? { $last_name: t.last_name } : {}),
          ...(t.phone ? { $phone: t.phone } : {}),
          ...(t.city ? { $city: t.city } : {}),
          ...(t.region ? { $region: t.region } : {}),
          ...(t.country && /^[A-Za-z]{2}$/.test(t.country) ? { $country_code: t.country.toUpperCase() } : {}),
          ...scalarProps(t.extra ?? {}),
        };
        return { kind: "item", payload: { $distinct_id: distinct, $set: set }, matchInputs: matchInputsOf(event), vendorEventName: "$set" };
      },
      perform: setProfiles,
    },
    track_event: {
      key: "track_event",
      name: "Import Event",
      description: "Imports track, page and screen events with $insert_id deduplication.",
      category: "analytics",
      defaultTrigger: 'type in ["track", "page", "screen"]',
      fieldsSchema: ImportEventSchema,
      map(event, { config }) {
        const name = Object.hasOwn(config.eventMap, event.event_name) ? config.eventMap[event.event_name] : event.event_name;
        if (name === null || name === undefined) return { kind: "skip", reason: `eventMap skips ${event.event_name}` };
        const distinct = distinctIdOf(event);
        if (!distinct) return { kind: "skip", reason: NO_ID };
        const money = MONEY_EVENT_NAMES.includes(event.event_name) ? selectDestinationMoney(event, config.money) : ({ kind: "event", event } as const);
        if (money.kind === "skip") return money;
        const p = money.event.properties;
        const revenue = typeof p.currency === "string" && typeof p.value_minor === "number" ? { revenue: toMajor(p.value_minor, p.currency) } : {};
        return {
          kind: "item",
          payload: {
            event: name,
            properties: {
              ...scalarProps(p),
              ...revenue,
              time: Date.parse(event.occurred_at),
              distinct_id: distinct,
              $insert_id: mixpanelInsertId(event.event_id),
              ...(event.identity.instance_id ? { $device_id: event.identity.instance_id } : {}),
              ...(event.identity.user_id ? { $user_id: event.identity.user_id } : {}),
            },
          },
          matchInputs: matchInputsOf(event),
          vendorEventName: name,
        };
      },
      perform: importEvents,
    },
  },
});
