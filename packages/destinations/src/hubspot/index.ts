// HubSpot CRM v3 declarative Action destination: B2B/SaaS/Leadgen/eCommerce CRM
// (`upsert_contact`, `upsert_company`, `track_event`) with live `dynamicFields.ownerId` lookup.
//
// Transport facts, read 2026-12-11:
//   POST https://api.hubapi.com/crm/v3/objects/contacts/batch/upsert   https://developers.hubspot.com/docs/api/crm/contacts
//   POST https://api.hubapi.com/crm/v3/objects/companies/batch/upsert  https://developers.hubspot.com/docs/api/crm/companies
//   POST https://api.hubapi.com/events/v3/send                         https://developers.hubspot.com/docs/api/analytics/events
//   GET  https://api.hubapi.com/crm/v3/owners/?limit=100               https://developers.hubspot.com/docs/api/crm/owners
//   Auth: `Authorization: Bearer <access_token>` (HubSpot Private App token `pat-...`).
//   Batch upsert answers 200 (all ok) or 207 Multi-Status (partial errors in `errors[]` with `context.id`).
//   Response bodies echo contact PII, so excerpts are built strictly from an allowlist (status, counts, categories).
//   HubSpot has no dry-run flag on these endpoints, so `ctx.testMode` performs a dry run (`dryRun: true`).
import { classifyByStatus, defineActionDestination, failAll, httpError, okAll, readBoundedText, request } from "@archwayai/connections-sdk";
import type { ActionDestinationAdapter, ActionMappedItem, DeliveryError, SendContext, SendResult } from "@archwayai/connections-sdk";
import { z } from "zod";
import { stableEventUuid } from "../uuid.ts";

const HUBSPOT_API = "https://api.hubapi.com";
const HS_PROP_NAME = /^[a-z][a-z0-9_]{0,63}$/;
const MAX_OWNER_PAGES = 20;

export const hubspotConfig = z.object({
  /** Optional HubSpot owner ID stamped as `hubspot_owner_id` on upserted contacts; discoverable via `dynamicFields.ownerId`. */
  ownerId: z.string().regex(/^\d+$/, "ownerId must be a numeric HubSpot owner ID").max(32).optional(),
  /** Optional default `lifecyclestage` stamped on upserted contacts. */
  lifecycleStage: z
    .enum(["subscriber", "lead", "marketingqualifiedlead", "salesqualifiedlead", "opportunity", "customer", "evangelist", "other"])
    .optional(),
  /** Optional mapping of HubSpot contact property name -> source key in `traits.extra` or `properties`. */
  contactPropertyMap: z.record(z.string().regex(HS_PROP_NAME), z.string().min(1).max(64)).optional(),
  /** Optional mapping of HubSpot company property name -> source key in `properties` or `traits.extra`. */
  companyPropertyMap: z.record(z.string().regex(HS_PROP_NAME), z.string().min(1).max(64)).optional(),
  /** Optional mapping of Archway event_name -> HubSpot custom behavioral event name (e.g. `pe12345_vip_order`). Unmapped track events are skipped. */
  eventMap: z.record(z.string(), z.string().min(1).max(128).nullable()).optional(),
});

export type HubSpotConfig = z.infer<typeof hubspotConfig>;

const hsUpsertSchema = z.object({
  id: z.string().min(1).max(320),
  idProperty: z.enum(["email", "domain"]),
  properties: z.record(z.string(), z.string()),
});

const hsEventSchema = z.object({
  eventName: z.string().min(1).max(128),
  uuid: z.uuid(),
  email: z.string().min(3).max(320),
  occurredAt: z.string().min(1),
  properties: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
});

export type HubSpotUpsertPayload = z.infer<typeof hsUpsertSchema>;
export type HubSpotEventPayload = z.infer<typeof hsEventSchema>;

const asHsString = (v: unknown): string | undefined => {
  if (v === null || v === undefined) return undefined;
  if (typeof v === "string") return v.trim() || undefined;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  return undefined;
};

type HubSpotBatchError = {
  category?: unknown;
  message?: unknown;
  context?: { id?: unknown };
};

function isHubSpotDuplicateOccurrence(status: number | undefined, text: string): boolean {
  if (status === 409) return true;
  if (status !== 400 || !text) return false;
  try {
    const parsed = JSON.parse(text) as { category?: unknown; message?: unknown };
    if (parsed.category === "CONFLICT") return true;
    if (typeof parsed.message === "string" && /duplicate.*uuid|uuid.*already/i.test(parsed.message)) return true;
  } catch {
    // non-JSON 400 body is not treated as duplicate occurrence
  }
  return false;
}

function safeHubSpotExcerpt(text: string): string {
  if (!text) return "";
  try {
    const parsed = JSON.parse(text) as {
      status?: unknown;
      category?: unknown;
      results?: unknown[];
      errors?: HubSpotBatchError[];
    };
    const categories = Array.isArray(parsed.errors)
      ? [...new Set(parsed.errors.map((e) => (typeof e?.category === "string" ? e.category : "ERROR")))].slice(0, 5)
      : undefined;
    return JSON.stringify({
      ...(typeof parsed.status === "string" ? { status: parsed.status } : {}),
      ...(typeof parsed.category === "string" ? { category: parsed.category } : {}),
      ...(Array.isArray(parsed.results) ? { results_count: parsed.results.length } : {}),
      ...(Array.isArray(parsed.errors) ? { error_count: parsed.errors.length } : {}),
      ...(categories && categories.length > 0 ? { categories } : {}),
    });
  } catch {
    return `non-JSON body (${text.length} bytes)`;
  }
}

async function sendOneUpsertRound(
  objectType: "contacts" | "companies",
  items: ActionMappedItem<HubSpotUpsertPayload>[],
  ctx: SendContext<HubSpotConfig>,
): Promise<SendResult> {
  const url = `${HUBSPOT_API}/crm/v3/objects/${objectType}/batch/upsert`;
  const summary = { object: objectType, count: items.length, events: items.map((i) => i.eventId) };

  if (ctx.testMode) {
    return { dryRun: true, http: [{ method: "POST", url, durationMs: 0, request: summary }], outcomes: okAll(items.length) };
  }

  const res = await request({
    fetch: ctx.fetch,
    method: "POST",
    url,
    headers: { authorization: `Bearer ${ctx.credentials.access_token!}` },
    json: {
      inputs: items.map((i) => ({
        id: i.payload.id,
        idProperty: i.payload.idProperty,
        properties: i.payload.properties,
      })),
    },
    timeoutMs: 15_000,
    signal: ctx.signal,
    summary,
    excerptChars: 0,
  });
  res.record.responseExcerpt = safeHubSpotExcerpt(res.text);

  if (res.error) return { http: [res.record], outcomes: failAll(items.length, res.error) };
  if (res.status !== undefined && res.status >= 300 && res.status < 400) {
    return {
      http: [res.record],
      outcomes: failAll(items.length, { message: `HTTP ${res.status} redirect refused`, status: res.status, code: "redirect_refused" }),
    };
  }

  if (res.status === 207) {
    // Partial batch result: match errors by `context.id` (lowercased) so valid records stay `ok: true` and failed ones classify cleanly.
    const failedById = new Map<string, { category: string }>();
    const succeededIds = new Set<string>();
    let unmatchedErrorCount = 0;
    try {
      const parsed = JSON.parse(res.text) as {
        results?: { properties?: Record<string, unknown> }[];
        errors?: HubSpotBatchError[];
      };
      for (const r of parsed.results ?? []) {
        const key = objectType === "contacts" ? (r?.properties?.email ?? r?.properties?.domain) : (r?.properties?.domain ?? r?.properties?.email);
        if (typeof key === "string" && key) succeededIds.add(key.toLowerCase());
      }
      for (const err of parsed.errors ?? []) {
        const category = typeof err?.category === "string" ? err.category : "VALIDATION_ERROR";
        const ids = Array.isArray(err?.context?.id) ? err.context.id.filter((x): x is string => typeof x === "string") : [];
        if (ids.length === 0) {
          unmatchedErrorCount++;
          continue;
        }
        for (const id of ids) failedById.set(id.toLowerCase(), { category });
      }
    } catch {
      return { http: [res.record], outcomes: failAll(items.length, { message: "HubSpot 207 response unparseable", status: 207, code: "hubspot_retry" }) };
    }
    const outcomes = items.map((item) => {
      const key = item.payload.id.toLowerCase();
      const failed = failedById.get(key);
      if (failed) {
        const code = failed.category === "RATE_LIMITS" ? "hubspot_retry" : "hubspot_drop";
        return { ok: false as const, error: { message: `HubSpot ${failed.category}`, status: 207, code } satisfies DeliveryError };
      }
      if (unmatchedErrorCount > 0 && !succeededIds.has(key)) {
        return { ok: false as const, error: { message: "HubSpot 207 unmatched batch error", status: 207, code: "hubspot_retry" } satisfies DeliveryError };
      }
      return { ok: true as const };
    });
    return { http: [res.record], outcomes };
  }

  if (res.status !== undefined && res.status >= 200 && res.status < 300) {
    return { http: [res.record], outcomes: okAll(items.length) };
  }

  return { http: [res.record], outcomes: failAll(items.length, httpError(res)) };
}

async function performBatchUpsert(
  objectType: "contacts" | "companies",
  items: ActionMappedItem<HubSpotUpsertPayload>[],
  ctx: SendContext<HubSpotConfig>,
): Promise<SendResult> {
  if (items.length === 0) return { http: [], outcomes: [] };
  // HubSpot batch/upsert rejects duplicate IDs inside a single request with 400 DUPLICATE_ID; split duplicate IDs into sequential rounds while keeping original outcome order.
  const rounds: { index: number; item: ActionMappedItem<HubSpotUpsertPayload> }[][] = [];
  const seenPerRound: Set<string>[] = [];
  for (const [index, item] of items.entries()) {
    const key = item.payload.id.toLowerCase();
    let placed = false;
    for (let r = 0; r < rounds.length; r++) {
      if (!seenPerRound[r]!.has(key)) {
        seenPerRound[r]!.add(key);
        rounds[r]!.push({ index, item });
        placed = true;
        break;
      }
    }
    if (!placed) {
      seenPerRound.push(new Set([key]));
      rounds.push([{ index, item }]);
    }
  }

  const http: SendResult["http"] = [];
  const outcomes: SendResult["outcomes"] = new Array(items.length);
  let dryRun = true;
  for (const round of rounds) {
    const res = await sendOneUpsertRound(objectType, round.map((e) => e.item), ctx);
    http.push(...res.http);
    if (!res.dryRun) dryRun = false;
    for (const [i, entry] of round.entries()) {
      outcomes[entry.index] = res.outcomes[i]!;
    }
  }
  return { http, outcomes, ...(dryRun ? { dryRun: true } : {}) };
}

export const hubspotAdapter: ActionDestinationAdapter<HubSpotConfig> = defineActionDestination({
  type: "hubspot",
  label: "HubSpot CRM",
  category: "analytics",
  ordering: "person",
  limits: { maxBatchSize: 100, requestsPerSecond: 10 },
  credentialKeys: ["access_token"],
  configSchema: hubspotConfig,
  classify(error: DeliveryError) {
    if (error.code === "hubspot_retry") return "retry";
    if (error.code === "hubspot_drop" || error.code === "redirect_refused") return "drop";
    return classifyByStatus(error);
  },
  actions: {
    upsert_contact: {
      key: "upsert_contact",
      name: "Upsert Contact",
      description: "Batch-upserts HubSpot CRM contacts keyed by email on identify events.",
      defaultTrigger: 'type == "identify"',
      fieldsSchema: hsUpsertSchema,
      dynamicFields: {
        async ownerId({ credentials, fetch: fetchImpl, signal }) {
          const token = credentials.access_token;
          if (!token) throw new Error("missing HubSpot access_token");
          const combinedSignal = AbortSignal.any([AbortSignal.timeout(10_000), ...(signal ? [signal] : [])]);
          const choices: { label: string; value: string }[] = [];
          const seenIds = new Set<string>();
          const seenCursors = new Set<string>();
          let after: string | undefined;

          for (let page = 0; page < MAX_OWNER_PAGES; page++) {
            const url = after
              ? `${HUBSPOT_API}/crm/v3/owners/?limit=100&after=${encodeURIComponent(after)}`
              : `${HUBSPOT_API}/crm/v3/owners/?limit=100`;
            const res = await fetchImpl(url, {
              method: "GET",
              headers: { authorization: `Bearer ${token}` },
              redirect: "manual",
              signal: combinedSignal,
            });
            if (res.status >= 300 && res.status < 400) throw new Error(`HubSpot API refused HTTP ${res.status} redirect`);
            if (!res.ok) throw new Error(`HubSpot owners lookup failed (HTTP ${res.status})`);
            const { text } = await readBoundedText(res, 2 * 1024 * 1024, { throwOnOverflow: true });
            const data = JSON.parse(text) as {
              results?: { id?: string; firstName?: string; lastName?: string }[];
              paging?: { next?: { after?: string } };
            };
            for (const o of data.results ?? []) {
              if (typeof o.id !== "string" || o.id.length === 0 || seenIds.has(o.id)) continue;
              seenIds.add(o.id);
              const name = [o.firstName, o.lastName].filter(Boolean).join(" ").trim();
              choices.push({ label: name || `Owner ${o.id}`, value: o.id });
            }
            const nextAfter = data.paging?.next?.after;
            if (typeof nextAfter !== "string" || !nextAfter || seenCursors.has(nextAfter)) break;
            seenCursors.add(nextAfter);
            after = nextAfter;
          }
          return choices;
        },
      },
      map(event, { config }) {
        const email = event.traits.email?.trim().toLowerCase();
        if (!email) return { kind: "skip", reason: "no email for HubSpot contact upsert" };
        const properties: Record<string, string> = { email };
        if (event.traits.first_name) properties.firstname = event.traits.first_name;
        if (event.traits.last_name) properties.lastname = event.traits.last_name;
        if (event.traits.phone) properties.phone = event.traits.phone;
        if (event.traits.city) properties.city = event.traits.city;
        if (event.traits.region) properties.state = event.traits.region;
        if (event.traits.postal_code) properties.zip = event.traits.postal_code;
        if (event.traits.country) properties.country = event.traits.country;
        if (config.ownerId) properties.hubspot_owner_id = config.ownerId;
        if (config.lifecycleStage) properties.lifecyclestage = config.lifecycleStage;

        const extra = (event.traits.extra ?? {}) as Record<string, unknown>;
        const rawProps = event.properties as Record<string, unknown>;
        for (const [hsProp, srcKey] of Object.entries(config.contactPropertyMap ?? {})) {
          const val = Object.hasOwn(extra, srcKey) ? asHsString(extra[srcKey]) : Object.hasOwn(rawProps, srcKey) ? asHsString(rawProps[srcKey]) : undefined;
          if (val !== undefined) properties[hsProp] = val;
        }

        const matchInputs = ["em"];
        if (event.identity.user_id) matchInputs.push("uid");
        if (event.traits.phone) matchInputs.push("ph");
        return {
          kind: "item",
          vendorEventName: "upsert_contact",
          matchInputs,
          payload: { id: email, idProperty: "email", properties },
        };
      },
      perform: (items, ctx) => performBatchUpsert("contacts", items, ctx),
    },

    upsert_company: {
      key: "upsert_company",
      name: "Upsert Company",
      description: "Batch-upserts HubSpot CRM companies keyed by domain on group events.",
      defaultTrigger: 'type == "group"',
      fieldsSchema: hsUpsertSchema,
      map(event, { config }) {
        const rawProps = event.properties as Record<string, unknown>;
        const extra = (event.traits.extra ?? {}) as Record<string, unknown>;
        const rawDomain = asHsString(rawProps.domain) ?? asHsString(extra.domain);
        if (!rawDomain) return { kind: "skip", reason: "group event missing domain for HubSpot company upsert" };
        const domain = rawDomain.toLowerCase();
        const properties: Record<string, string> = { domain };
        const name = asHsString(rawProps.name) ?? asHsString(rawProps.company_name) ?? asHsString(extra.name);
        if (name) properties.name = name;
        const industry = asHsString(rawProps.industry) ?? asHsString(extra.industry);
        if (industry) properties.industry = industry;
        const employees = asHsString(rawProps.employees) ?? asHsString(rawProps.seats);
        if (employees) properties.numberofemployees = employees;

        for (const [hsProp, srcKey] of Object.entries(config.companyPropertyMap ?? {})) {
          const val = Object.hasOwn(rawProps, srcKey) ? asHsString(rawProps[srcKey]) : Object.hasOwn(extra, srcKey) ? asHsString(extra[srcKey]) : undefined;
          if (val !== undefined) properties[hsProp] = val;
        }

        const matchInputs: string[] = [];
        if (event.identity.user_id) matchInputs.push("uid");
        return {
          kind: "item",
          vendorEventName: "upsert_company",
          matchInputs,
          payload: { id: domain, idProperty: "domain", properties },
        };
      },
      perform: (items, ctx) => performBatchUpsert("companies", items, ctx),
    },

    track_event: {
      key: "track_event",
      name: "Send Custom Behavioral Event",
      description: "Sends explicitly mapped track events to HubSpot Custom Behavioral Events v3 (/events/v3/send) with stable occurrence UUIDs.",
      defaultTrigger: 'type == "track"',
      singleRequestPerItem: true,
      fieldsSchema: hsEventSchema,
      map(event, { config }) {
        const hsEventName =
          config.eventMap && Object.hasOwn(config.eventMap, event.event_name) ? config.eventMap[event.event_name] : undefined;
        if (!hsEventName) return { kind: "skip", reason: "event not mapped in HubSpot eventMap" };
        const email = event.traits.email?.trim().toLowerCase();
        if (!email) return { kind: "skip", reason: "HubSpot behavioral event requires traits.email" };

        const properties: Record<string, string | number | boolean> = {};
        for (const [k, v] of Object.entries(event.properties as Record<string, unknown>)) {
          if (typeof v === "string" || (typeof v === "number" && Number.isFinite(v)) || typeof v === "boolean") {
            properties[k] = v;
          }
        }
        return {
          kind: "item",
          vendorEventName: hsEventName,
          matchInputs: event.identity.user_id ? ["em", "uid"] : ["em"],
          payload: {
            eventName: hsEventName,
            uuid: stableEventUuid(event.event_id, "hubspot"),
            email,
            occurredAt: event.occurred_at,
            properties,
          },
        };
      },
      async perform(items, ctx) {
        if (items.length === 0) return { http: [], outcomes: [] };
        const url = `${HUBSPOT_API}/events/v3/send`;
        if (ctx.testMode) {
          return {
            dryRun: true,
            http: [{ method: "POST", url, durationMs: 0, request: { count: items.length, events: items.map((i) => i.eventId) } }],
            outcomes: okAll(items.length),
          };
        }
        const http: SendResult["http"] = [];
        const outcomes: SendResult["outcomes"] = [];
        for (let idx = 0; idx < items.length; idx++) {
          const item = items[idx]!;
          const res = await request({
            fetch: ctx.fetch,
            method: "POST",
            url,
            headers: { authorization: `Bearer ${ctx.credentials.access_token!}` },
            json: item.payload,
            timeoutMs: 15_000,
            signal: ctx.signal,
            summary: { event_id: item.eventId, vendor_event: item.payload.eventName },
            excerptChars: 0,
          });
          res.record.responseExcerpt = safeHubSpotExcerpt(res.text);
          http.push(res.record);
          if (res.error) {
            outcomes.push({ ok: false, error: res.error });
          } else if (res.status !== undefined && res.status >= 300 && res.status < 400) {
            outcomes.push({ ok: false, error: { message: `HTTP ${res.status} redirect refused`, status: res.status, code: "redirect_refused" } });
          } else if (res.status !== undefined && res.status >= 200 && res.status < 300) {
            outcomes.push({ ok: true });
          } else if (isHubSpotDuplicateOccurrence(res.status, res.text)) {
            // Stable `uuid` replay: HubSpot already recorded this exact occurrence.
            outcomes.push({ ok: true });
          } else {
            const err = httpError(res);
            outcomes.push({ ok: false, error: err });
            // Stop immediately on throttling or auth errors so remaining items are deferred/parked without unpaced follow-up requests.
            if (res.status === 429 || res.status === 401 || res.status === 403) {
              for (let rest = idx + 1; rest < items.length; rest++) {
                outcomes.push({ ok: false, error: err });
              }
              break;
            }
          }
        }
        return { http, outcomes };
      },
    },
  },
});
