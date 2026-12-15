import { createHash, createHmac } from "node:crypto";
import { createPinnedFetch, isBlockedHostname, resolvePublicDns } from "@archwayai/connections-sdk";

export const destinationTypes = [
  "meta_custom_audience",
  "google_customer_match",
  "tiktok_custom_audience",
  "hubspot_list",
  "salesforce_campaign",
  "klaviyo_list",
  "signed_webhook",
] as const;
export type CohortDestination = typeof destinationTypes[number];
export type CohortMember = { email_hash?: string; phone_hash?: string; external_id?: string; idempotency_key: string };
type Input = {
  destination: CohortDestination;
  config: Record<string, unknown>;
  credentials: Record<string, string>;
  action: "add" | "remove";
  members: CohortMember[];
  loopbackOrigin?: string;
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

async function readReply(response: Response): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 1024 * 1024) {
      void reader.cancel().catch(() => {});
      throw new Error();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function sendCohortBatch(input: Input): Promise<void> {
  validateCohortDestination(input.destination, input.config, input.credentials, input.loopbackOrigin);
  try {
    if (!input.members.length || input.members.length > 1000 || !["add", "remove"].includes(input.action)) throw new Error();
    const crm = ["hubspot_list", "salesforce_campaign", "klaviyo_list"].includes(input.destination);
    for (const member of input.members) {
      if (!member.idempotency_key || member.idempotency_key.length > 1024 || /[\r\n]/.test(member.idempotency_key)) throw new Error();
      if (member.email_hash && !/^[a-f0-9]{64}$/.test(member.email_hash)) throw new Error();
      if (member.phone_hash && !/^[a-f0-9]{64}$/.test(member.phone_hash)) throw new Error();
      if (crm && (!member.external_id || !/^[a-zA-Z0-9_-]+$/.test(member.external_id))) throw new Error();
      if (input.destination === "salesforce_campaign" && !/^(?:[a-zA-Z0-9]{15}|[a-zA-Z0-9]{18})$/.test(member.external_id!)) {
        throw new Error();
      }
      if (!crm && input.destination !== "signed_webhook" && !member.email_hash && !member.phone_hash) throw new Error();
    }
    const { config, credentials, action, members } = input;
    const batchKey = createHash("sha256").update(JSON.stringify([input.destination, action, members.map((m) => m.idempotency_key)])).digest(
      "hex",
    );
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
      let url = new URL(target);
      let transport: typeof fetch = fetch;
      if (input.loopbackOrigin) {
        const loop = new URL(input.loopbackOrigin);
        loop.pathname = url.pathname;
        loop.search = url.search;
        url = loop;
      } else {
        const resolution = await resolvePublicDns(url.hostname);
        if (!resolution.ok) throw new Error();
        transport = createPinnedFetch(url.hostname, resolution.addresses);
      }
      const response = await transport(url, {
        method,
        headers: { ...headers, ...extra },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        redirect: "manual",
        signal,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new Error();
      }
      const text = (await readReply(response)).trim();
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
        const base = `https://googleads.googleapis.com/v19/customers/${customer}/offlineUserDataJobs`;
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
        const resource = `https://googleads.googleapis.com/v19/${job.resourceName}`;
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
        for (const [field, schema] of [["email_hash", "EMAIL_SHA256"], ["phone_hash", "PHONE_SHA256"]] as const) {
          const identifiers = members.flatMap((m) => m[field] ? [m[field]] : []);
          if (!identifiers.length) continue;
          const result = await request("https://business-api.tiktok.com/open_api/v1.3/dmp/custom_audience/update/", "POST", {
            advertiser_id: id(config, "advertiser_id"),
            custom_audience_id: id(config, "audience_id"),
            action: action.toUpperCase(),
            schema,
            identifiers,
          }, { "access-token": credentials.token!, authorization: "" });
          if (result.code !== 0) throw new Error();
        }
        break;
      }
      case "hubspot_list":
        await request(
          `https://api.hubapi.com/crm/v3/lists/${id(config, "list_id")}/memberships/${action === "add" ? "add" : "remove"}`,
          "PUT",
          members.map((m) => m.external_id),
        );
        break;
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
      case "klaviyo_list":
        await request(
          `https://a.klaviyo.com/api/lists/${id(config, "list_id")}/relationships/profiles/`,
          action === "add" ? "POST" : "DELETE",
          { data: members.map((m) => ({ type: "profile", id: m.external_id })) },
          { authorization: `Klaviyo-API-Key ${credentials.token!}`, revision: "2025-01-15" },
        );
        break;
    }
  } catch {
    throw new Error("Cohort batch delivery failed");
  }
}
