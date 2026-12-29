import { createHash, createHmac } from "node:crypto";
import { klaviyoAdapter } from "@archwayai/connections-destinations";
import { createPinnedFetch, isBlockedHostname, readBoundedText, resolvePublicDns } from "@archwayai/connections-sdk";
import { z } from "zod";
import { resolveShadowFence, sendShadowSinkSummary } from "../shadow-fence.ts";
import type { ShadowFenceConfig } from "../shadow-fence.ts";

export const destinationTypes = [
  "meta_custom_audience",
  "google_customer_match",
  "tiktok_custom_audience",
  "pinterest_audience",
  "snapchat_audience",
  "linkedin_matched_audience",
  "hubspot_list",
  "salesforce_campaign",
  "klaviyo_list",
  "signed_webhook",
] as const;
const defaultLinkedInVersion = "202601";
/** Destinations whose spec accepts hashed email and no hashed phone. */
export const emailOnlyDestinations: ReadonlySet<string> = new Set(["pinterest_audience", "linkedin_matched_audience"]);
export type CohortDestination = typeof destinationTypes[number];
export type CohortMember = { email_hash?: string; phone_hash?: string; external_id?: string; idempotency_key: string };
type Input = {
  destination: CohortDestination;
  config: Record<string, unknown>;
  credentials: Record<string, string>;
  action: "add" | "remove";
  members: CohortMember[];
  onTikTokEmailAccepted?: () => void;
  loopbackOrigin?: string;
  shadowFence?: ShadowFenceConfig;
  /** Sends the shadow-sink summary only. Platform requests never use it. */
  fetch?: typeof fetch;
  /** Tests only: replaces the DNS-pinned transport for platform requests. */
  transport?: typeof fetch;
};

function required(obj: Record<string, unknown>, key: string): string {
  const value = obj[key];
  if (typeof value !== "string" || !value.trim() || value.length > 2048 || /[\r\n]/.test(value)) {
    throw new Error("Invalid cohort destination configuration");
  }
  return value;
}
function id(obj: Record<string, unknown>, key: string): string {
  const value = required(obj, key);
  if (!/^[a-zA-Z0-9_-]+$/.test(value)) throw new Error("Invalid cohort destination configuration");
  return value;
}
function validateLoopback(origin: string): void {
  const u = new URL(origin);
  if (u.protocol !== "http:" || u.hostname !== "127.0.0.1" || u.username || u.password || u.pathname !== "/" || u.search || u.hash) {
    throw new Error("Invalid cohort destination configuration");
  }
}
function httpsUrl(raw: string): URL {
  const url = new URL(raw);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || isBlockedHostname(url.hostname)) {
    throw new Error("Invalid cohort destination configuration");
  }
  return url;
}
export function validateCohortDestination(
  destination: CohortDestination,
  config: Record<string, unknown>,
  credentials: Record<string, string>,
  loopbackOrigin?: string,
): void {
  try {
    if (loopbackOrigin) validateLoopback(loopbackOrigin);
    switch (destination) {
      case "meta_custom_audience":
        id(config, "audience_id");
        break;
      case "google_customer_match":
        id(config, "customer_id");
        id(config, "user_list_id");
        required(credentials, "developer_token");
        break;
      case "tiktok_custom_audience":
        id(config, "audience_id");
        id(config, "advertiser_id");
        break;
      case "pinterest_audience":
        id(config, "ad_account_id");
        id(config, "customer_list_id");
        break;
      case "snapchat_audience":
        id(config, "segment_id");
        break;
      case "linkedin_matched_audience":
        id(config, "segment_id");
        if (config.linkedin_version !== undefined && !/^20\d{2}(?:0[1-9]|1[0-2])$/.test(String(config.linkedin_version))) throw new Error();
        break;
      case "hubspot_list":
        id(config, "list_id");
        break;
      case "salesforce_campaign": {
        if (!/^(?:[a-zA-Z0-9]{15}|[a-zA-Z0-9]{18})$/.test(id(config, "campaign_id"))) throw new Error();
        const url = httpsUrl(required(config, "instance_url"));
        if (!url.hostname.endsWith(".my.salesforce.com") || url.port || url.pathname !== "/" || url.search) throw new Error();
        break;
      }
      case "klaviyo_list":
        id(config, "list_id");
        break;
      case "signed_webhook": {
        const raw = required(config, "url");
        const url = new URL(raw);
        const loopback = loopbackOrigin && url.origin === new URL(loopbackOrigin).origin;
        if (!loopback) httpsUrl(raw);
        if (url.username || url.password || url.search || url.hash || url.pathname.startsWith("//")) throw new Error();
        required(credentials, "secret");
        return;
      }
      default:
        throw new Error();
    }
    required(credentials, "token");
  } catch {
    throw new Error("Invalid cohort destination configuration");
  }
}

export function validCohortMember(destination: CohortDestination, member: CohortMember) {
  const crm = ["hubspot_list", "salesforce_campaign", "klaviyo_list"].includes(destination);
  if (!member.idempotency_key || member.idempotency_key.length > 1024 || /[\r\n]/.test(member.idempotency_key)) return false;
  if (member.email_hash && !/^[a-f0-9]{64}$/.test(member.email_hash)) return false;
  if (member.phone_hash && !/^[a-f0-9]{64}$/.test(member.phone_hash)) return false;
  if (crm && (!member.external_id || !/^[a-zA-Z0-9_-]+$/.test(member.external_id))) return false;
  if (destination === "salesforce_campaign" && !/^(?:[a-zA-Z0-9]{15}|[a-zA-Z0-9]{18})$/.test(member.external_id!)) {
    return false;
  }
  if (!crm && !member.email_hash && !member.phone_hash) return false;
  // These platforms match on email only, so a phone-only member has no usable identifier.
  if (emailOnlyDestinations.has(destination) && !member.email_hash) return false;
  return true;
}

async function cohortTransport(target: string, input: Pick<Input, "transport" | "loopbackOrigin">, signal: AbortSignal) {
  const url = new URL(target);
  if (input.transport) return { url, transport: input.transport };
  if (input.loopbackOrigin) {
    validateLoopback(input.loopbackOrigin);
    const loop = new URL(input.loopbackOrigin);
    loop.pathname = url.pathname;
    loop.search = url.search;
    return { url: loop, transport: fetch };
  }
  signal.throwIfAborted();
  const aborted = Promise.withResolvers<never>();
  const onAbort = () => aborted.reject(signal.reason);
  signal.addEventListener("abort", onAbort, { once: true });
  const resolution = await Promise.race([resolvePublicDns(url.hostname), aborted.promise])
    .finally(() => signal.removeEventListener("abort", onAbort));
  if (!resolution.ok) throw new Error();
  return { url, transport: createPinnedFetch(url.hostname, resolution.addresses) };
}

function klaviyoList({ config, credentials }: Pick<Input, "config" | "credentials">) {
  return {
    target: `https://a.klaviyo.com/api/lists/${id(config, "list_id")}/relationships/profiles`,
    headers: {
      authorization: `Klaviyo-API-Key ${required(credentials, "token")}`,
      revision: klaviyoAdapter.configSchema.parse({}).revision,
      accept: "application/vnd.api+json",
    },
  };
}

const pageSize = 100;
export const klaviyoProfileId = z.string().max(2048).regex(/^[a-zA-Z0-9_-]+$/);
const relationshipPage = z.object({
  data: z.array(z.object({ type: z.literal("profile"), id: klaviyoProfileId })).max(pageSize),
  links: z.object({ self: z.string(), next: z.string().nullable().default(null) }),
  errors: z.never().optional(),
});

// A page can supply a cursor, never a new target or a filter.
function listCursor(link: string, target: string): string | null {
  const url = new URL(link);
  if (url.origin + url.pathname.replace(/\/$/, "") !== target || url.username || url.password || url.hash) throw new Error();
  const query = url.searchParams;
  const cursor = query.get("page[cursor]");
  if (query.has("page[size]") && query.get("page[size]") !== String(pageSize)) throw new Error();
  if (cursor !== null && (!cursor.trim() || cursor.length > 4096)) throw new Error();
  if (query.size !== Number(query.has("page[size]")) + Number(cursor !== null)) throw new Error();
  return cursor;
}

export async function readKlaviyoList(input: Pick<Input, "config" | "credentials" | "loopbackOrigin" | "shadowFence">, signal: AbortSignal) {
  if (resolveShadowFence(input.shadowFence).dryRunAll) return { error: "membership_unavailable" } as const;
  const { target, headers } = klaviyoList(input);
  const { url, transport } = await cohortTransport(target, input, signal);
  url.searchParams.set("page[size]", String(pageSize));
  const members = new Set<string>();
  const cursors = new Set<string>();
  for (let pages = 1; pages <= 100; pages++) {
    const response = await transport(url, { method: "GET", headers, redirect: "manual", signal });
    const mediaType = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
    if (response.status !== 200 || (mediaType !== "application/vnd.api+json" && mediaType !== "application/json")) {
      void response.body?.cancel().catch(() => {});
      throw new Error();
    }
    const { text } = await readBoundedText(response, 1024 * 1024, { throwOnOverflow: true });
    const { data, links } = relationshipPage.parse(JSON.parse(text));
    if (listCursor(links.self, target) !== url.searchParams.get("page[cursor]")) throw new Error();
    for (const profile of data) {
      if (members.has(profile.id)) throw new Error();
      members.add(profile.id);
    }
    if (links.next === null) return { members, pages };
    const cursor = listCursor(links.next, target);
    if (!cursor || cursors.has(cursor)) throw new Error();
    cursors.add(cursor);
    url.searchParams.set("page[cursor]", cursor);
  }
  return { error: "membership_limit" } as const;
}

export async function sendCohortBatch(input: Input): Promise<void> {
  validateCohortDestination(input.destination, input.config, input.credentials, input.loopbackOrigin);
  try {
    if (!input.members.length || input.members.length > 1000 || !["add", "remove"].includes(input.action)) throw new Error();
    if (!input.members.every((member) => validCohortMember(input.destination, member))) throw new Error();
    const { config, credentials, action, members } = input;
    const keyFor = (group: CohortMember[]) =>
      createHash("sha256").update(JSON.stringify([input.destination, action, group.map((m) => m.idempotency_key)])).digest("hex");
    const batchKey = keyFor(members);
    const fence = resolveShadowFence(input.shadowFence);
    if (fence.dryRunAll) {
      if (fence.shadowSinkUrl) {
        await sendShadowSinkSummary({
          baseUrl: fence.shadowSinkUrl,
          destinationKind: input.destination,
          payload: {
            shadow_mode: true,
            source: "cdp_cohort",
            destination: input.destination,
            action,
            member_count: members.length,
            batch_key: batchKey,
            recorded_at: new Date().toISOString(),
          },
          fetchImpl: input.fetch,
        });
      }
      return;
    }
    const headers: Record<string, string> = { "content-type": "application/json", "idempotency-key": batchKey };
    if (credentials.token) headers.authorization = `Bearer ${credentials.token}`;
    const signal = AbortSignal.timeout(30_000);
    const request = async (
      target: string,
      method: string,
      body?: unknown,
      extra?: Record<string, string>,
      expectedCount = members.length,
    ): Promise<Record<string, unknown>> => {
      const { url, transport } = await cohortTransport(target, input, signal);
      const requestHeaders = { ...headers, ...extra };
      let payload: string | Uint8Array<ArrayBuffer> | undefined;
      if (body instanceof FormData) {
        // The pinned transport accepts bytes, so encode the form with its matching boundary.
        const multipart = new Response(body);
        requestHeaders["content-type"] = multipart.headers.get("content-type")!;
        payload = await multipart.bytes();
      } else if (body !== undefined) {
        payload = JSON.stringify(body);
      }
      const response = await transport(url, {
        method,
        headers: requestHeaders,
        ...(payload === undefined ? {} : { body: payload }),
        redirect: "manual",
        signal,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error();
      }
      const text = (await readBoundedText(response, 1024 * 1024, { throwOnOverflow: true })).text.trim();
      if (input.destination === "signed_webhook" && !text.startsWith("{") && !text.startsWith("[")) return {};
      const result: unknown = text ? JSON.parse(text) : {};
      if (!result || typeof result !== "object") throw new Error();
      if (Array.isArray(result)) {
        if (result.length !== expectedCount || result.some((item: { success?: boolean }) => item.success !== true)) throw new Error();
        return { arraySuccess: true };
      }
      const obj = result as Record<string, unknown>;
      if (obj.error || obj.errors || obj.partialFailureError || (typeof obj.code === "number" && obj.code !== 0)) throw new Error();
      return obj;
    };
    switch (input.destination) {
      case "signed_webhook": {
        const payload = { action, members };
        const signature = createHmac("sha256", credentials.secret!).update(JSON.stringify(payload)).digest("hex");
        await request(required(config, "url"), "POST", payload, { "x-archway-signature": `sha256=${signature}`, authorization: "" });
        break;
      }
      case "meta_custom_audience": {
        const data = members.map((m) => [m.email_hash ?? "", m.phone_hash ?? ""]);
        const result = await request(
          `https://graph.facebook.com/v22.0/${id(config, "audience_id")}/users`,
          action === "add" ? "POST" : "DELETE",
          { payload: { schema: ["EMAIL", "PHONE"], data } },
        );
        if (result.num_received !== members.length || (result.num_invalid_entries ?? 0) !== 0) throw new Error();
        break;
      }
      case "google_customer_match": {
        const customer = id(config, "customer_id");
        const apiBase = "https://googleads.googleapis.com/v25";
        const base = `${apiBase}/customers/${customer}/offlineUserDataJobs`;
        const extra = { "developer-token": required(credentials, "developer_token") };
        const job = await request(`${base}:create`, "POST", {
          job: {
            type: "CUSTOMER_MATCH_USER_LIST",
            customerMatchUserListMetadata: { userList: `customers/${customer}/userLists/${id(config, "user_list_id")}` },
          },
        }, extra);
        if (
          typeof job.resourceName !== "string" || !new RegExp(`^customers/${customer}/offlineUserDataJobs/[0-9]+$`).test(job.resourceName)
        ) throw new Error();
        const resource = `${apiBase}/${job.resourceName}`;
        const operations = members.map((m) => ({
          [action === "add" ? "create" : "remove"]: {
            userIdentifiers: [
              ...(m.email_hash ? [{ hashedEmail: m.email_hash }] : []),
              ...(m.phone_hash ? [{ hashedPhoneNumber: m.phone_hash }] : []),
            ],
          },
        }));
        await request(`${resource}:addOperations`, "POST", { enablePartialFailure: true, operations }, extra);
        await request(`${resource}:run`, "POST", {}, extra);
        // The provider runs this job asynchronously. Submission is not settlement.
        break;
      }
      case "tiktok_custom_audience": {
        const base = "https://business-api.tiktok.com/open_api/v1.3/dmp/custom_audience";
        const advertiser = id(config, "advertiser_id");
        const extra = { "access-token": credentials.token!, authorization: "" };
        for (const [field, identifierType] of [["email_hash", "EMAIL_SHA256"], ["phone_hash", "PHONE_SHA256"]] as const) {
          const segment = members.filter((m) => m[field]);
          if (!segment.length) continue;
          const segmentKey = keyFor(segment);
          const contents = segment.map((m) => m[field]).join("\n") + "\n";
          const form = new FormData();
          form.set("advertiser_id", advertiser);
          form.set("file", new Blob([contents], { type: "text/plain" }), "customer-file.txt");
          form.set("file_signature", createHash("md5").update(contents).digest("hex"));
          form.set("calculate_type", identifierType);
          const upload = await request(`${base}/file/upload/`, "POST", form, {
            ...extra,
            "idempotency-key": createHash("sha256").update(`${segmentKey}:${identifierType}:upload`).digest("hex"),
          });
          const data = upload.data;
          if (
            upload.code !== 0 || !data || typeof data !== "object" || !("file_path" in data)
            || typeof data.file_path !== "string" || !data.file_path.trim()
          ) throw new Error();
          const result = await request(`${base}/update/`, "POST", {
            advertiser_id: advertiser,
            custom_audience_id: id(config, "audience_id"),
            action: action === "add" ? "APPEND" : "REMOVE",
            file_paths: [data.file_path],
          }, {
            ...extra,
            "idempotency-key": createHash("sha256").update(`${segmentKey}:${identifierType}:update`).digest("hex"),
          });
          if (result.code !== 0) throw new Error();
          if (field === "email_hash") input.onTikTokEmailAccepted?.();
        }
        break;
      }
      case "pinterest_audience": {
        const result = await request(
          `https://api.pinterest.com/v5/ad_accounts/${id(config, "ad_account_id")}/customer_lists/${id(config, "customer_list_id")}`,
          "PATCH",
          { records: members.map((m) => m.email_hash).join(","), operation_type: action === "add" ? "ADD" : "REMOVE" },
        );
        if (result.status === "FAILED" || (Array.isArray(result.exceptions) && result.exceptions.length > 0)) {
          throw new Error();
        }
        break;
      }
      case "snapchat_audience": {
        const users = ([["email_hash", "EMAIL_SHA256"], ["phone_hash", "PHONE_SHA256"]] as const).flatMap(([field, schema]) => {
          const data = members.flatMap((m) => m[field] ? [[m[field]]] : []);
          return data.length ? [{ schema: [schema], data }] : [];
        });
        const result = await request(
          `https://adsapi.snapchat.com/v1/segments/${id(config, "segment_id")}/users`,
          action === "add" ? "POST" : "DELETE",
          { users },
        );
        const results = result.users;
        if (
          result.request_status !== "SUCCESS" || !Array.isArray(results) || results.length !== users.length
          || results.some((u: { sub_request_status?: unknown }) => u?.sub_request_status !== "SUCCESS")
        ) throw new Error();
        break;
      }
      case "linkedin_matched_audience": {
        const result = await request(
          `https://api.linkedin.com/rest/dmpSegments/${id(config, "segment_id")}/users`,
          "POST",
          {
            elements: members.map((m) => ({
              action: action === "add" ? "ADD" : "REMOVE",
              userIds: [{ idType: "SHA256_EMAIL", idValue: m.email_hash }],
            })),
          },
          {
            "linkedin-version": config.linkedin_version !== undefined ? String(config.linkedin_version) : defaultLinkedInVersion,
            "x-restli-protocol-version": "2.0.0",
            "x-restli-method": "BATCH_CREATE",
          },
        );
        const elements = result.elements;
        if (
          !Array.isArray(elements) || elements.length !== members.length
          || elements.some((e: { status?: unknown }) => typeof e?.status !== "number" || e.status < 200 || e.status > 299)
        ) throw new Error();
        break;
      }
      case "hubspot_list": {
        const result = await request(
          `https://api.hubapi.com/crm/v3/lists/${id(config, "list_id")}/memberships/${action === "add" ? "add" : "remove"}`,
          "PUT",
          members.map((m) => m.external_id),
        );
        const missing = result.recordIdsMissing;
        if (action === "add" && missing !== undefined && (!Array.isArray(missing) || missing.length > 0)) throw new Error();
        break;
      }
      case "salesforce_campaign": {
        const instance = httpsUrl(required(config, "instance_url")).origin;
        if (members.length > 100) throw new Error();
        const campaign = id(config, "campaign_id");
        const contacts = members.map((m) => `'${m.external_id}'`).join(",");
        const query = `SELECT Id, ContactId FROM CampaignMember WHERE CampaignId = '${campaign}' AND ContactId IN (${contacts})`;
        const found = await request(`${instance}/services/data/v62.0/query?q=${encodeURIComponent(query)}`, "GET");
        if (found.done !== true || !Array.isArray(found.records)) throw new Error();
        const records = found.records as { Id?: string; ContactId?: string }[];
        if (
          records.some((r) =>
            !r.Id || !/^(?:[a-zA-Z0-9]{15}|[a-zA-Z0-9]{18})$/.test(r.Id) || !members.some((m) => m.external_id === r.ContactId)
          )
        ) throw new Error();
        if (action === "remove" && records.length) {
          const result = await request(
            `${instance}/services/data/v62.0/composite/sobjects?ids=${records.map((r) => r.Id).join(",")}&allOrNone=true`,
            "DELETE",
            undefined,
            undefined,
            records.length,
          );
          if (!result.arraySuccess) throw new Error();
        } else if (action === "add") {
          const missing = members.filter((m) => !records.some((r) => r.ContactId === m.external_id));
          if (missing.length) {
            const creates = missing.map((m) => ({
              attributes: { type: "CampaignMember" },
              CampaignId: campaign,
              ContactId: m.external_id,
            }));
            const result = await request(
              `${instance}/services/data/v62.0/composite/sobjects`,
              "POST",
              { allOrNone: true, records: creates },
              undefined,
              missing.length,
            );
            if (!result.arraySuccess) throw new Error();
          }
        }
        break;
      }
      case "klaviyo_list": {
        const list = klaviyoList(input);
        await request(
          list.target,
          action === "add" ? "POST" : "DELETE",
          { data: members.map((m) => ({ type: "profile", id: m.external_id })) },
          { ...list.headers, "content-type": "application/vnd.api+json" },
        );
        break;
      }
    }
  } catch {
    throw new Error("Cohort batch delivery failed");
  }
}
