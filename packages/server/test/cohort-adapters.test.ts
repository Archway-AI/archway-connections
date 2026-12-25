import assert from "node:assert/strict";
import { createHash, createHmac } from "node:crypto";
import dns from "node:dns/promises";
import { getEventListeners } from "node:events";
import { createServer, type IncomingMessage, request as httpRequest } from "node:http";
import https, { type RequestOptions } from "node:https";
import { syncBuiltinESMExports } from "node:module";
import { after, before, describe, it, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { destinationTypes, sendCohortBatch, validateCohortDestination } from "../src/cdp/cohort-adapters.ts";

let origin: string;
const calls: { method: string; url: string; headers: Record<string, string | string[] | undefined>; body: string }[] = [];
let status = 200;
let reply: string | undefined;
let requestAction: "add" | "remove" = "add";
const tiktokUpload = "/open_api/v1.3/dmp/custom_audience/file/upload/";
const tiktokUpdate = "/open_api/v1.3/dmp/custom_audience/update/";
const server = createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.from(chunk));
  calls.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString() });
  res.writeHead(status, { "content-type": "application/json" });
  if (reply !== undefined) {
    res.end(reply);
    return;
  }
  res.end(
    JSON.stringify(
      req.url?.endsWith("offlineUserDataJobs:create")
        ? { resourceName: "customers/123/offlineUserDataJobs/1" }
        : req.url?.startsWith("/services/data/v62.0/query")
        ? { done: true, records: requestAction === "remove" ? [{ Id: "00v000000000001", ContactId: "003000000000001" }] : [] }
        : req.url?.endsWith("googleAds:search")
        ? { results: [{ offlineUserDataJob: { status: "SUCCESS" } }] }
        : req.url?.includes("graph.facebook.com")
        ? { num_received: 1 }
        : req.url?.startsWith("/v1/segments/")
        ? { request_status: "SUCCESS", users: [{ sub_request_status: "SUCCESS" }, { sub_request_status: "SUCCESS" }] }
        : req.url?.startsWith("/rest/dmpSegments/")
        ? { elements: [{ status: 200 }] }
        : req.url?.startsWith("/v5/ad_accounts/")
        ? { id: "456", status: "PROCESSING" }
        : req.url?.includes("/users")
        ? { num_received: 1 }
        : req.url === tiktokUpload
        ? { code: 0, data: { file_path: `uploads/customer-${calls.filter((call) => call.url === tiktokUpload).length}.txt` } }
        : req.url === tiktokUpdate
        ? { code: 0 }
        : req.url?.startsWith("/crm/v3/lists/")
        ? { recordIdsMissing: [] }
        : req.url?.includes("composite/sobjects")
        ? [{ success: true }]
        : {},
    ),
  );
});
before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error();
  origin = `http://127.0.0.1:${addr.port}`;
});
after(async () => {
  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
});
const configs = {
  meta_custom_audience: { audience_id: "123" },
  google_customer_match: { customer_id: "123", user_list_id: "456" },
  tiktok_custom_audience: { advertiser_id: "123", audience_id: "456" },
  pinterest_audience: { ad_account_id: "123", customer_list_id: "456" },
  snapchat_audience: { segment_id: "seg-1" },
  linkedin_matched_audience: { segment_id: "789" },
  hubspot_list: { list_id: "123" },
  salesforce_campaign: { instance_url: "https://example.my.salesforce.com", campaign_id: "701000000000001" },
  klaviyo_list: { list_id: "123" },
  signed_webhook: { url: "https://example.com/hook" },
};
const members = [{ email_hash: "a".repeat(64), phone_hash: "b".repeat(64), external_id: "003000000000001", idempotency_key: "row-1" }];

function mockDns(t: TestContext, lookup: () => Promise<{ address: string; family: number }[]>) {
  const mock = t.mock.method(dns, "lookup", lookup);
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return mock;
}

function routePinnedHttpsToLoopback(t: TestContext, beforeRequest = () => {}) {
  const loopback = new URL(origin);
  const mock = t.mock.method(https, "request", (options: RequestOptions, callback: (response: IncomingMessage) => void) => {
    beforeRequest();
    return httpRequest({
      hostname: loopback.hostname,
      port: loopback.port,
      method: options.method,
      path: options.path,
      headers: options.headers,
      signal: options.signal,
    }, callback);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });
  return mock;
}

const tiktokMembers = [...members, { email_hash: "c".repeat(64), phone_hash: "d".repeat(64), idempotency_key: "row-2" }];
async function tiktokKeys(action: "add" | "remove") {
  assert.deepEqual(calls.map((call) => call.url), [tiktokUpload, tiktokUpdate, tiktokUpload, tiktokUpdate]);
  const identifierTypes = [["email_hash", "EMAIL_SHA256"], ["phone_hash", "PHONE_SHA256"]] as const;
  for (const [index, [field, type]] of identifierTypes.entries()) {
    const upload = calls[index * 2]!;
    const update = calls[index * 2 + 1]!;
    const contentType = upload.headers["content-type"];
    assert.ok(typeof contentType === "string");
    assert.match(contentType, /^multipart\/form-data;\s*boundary=/);
    const form = await new Response(upload.body, { headers: { "content-type": contentType } }).formData();
    assert.equal(form.get("advertiser_id"), "123");
    assert.equal(form.get("calculate_type"), type);
    const file = form.get("file");
    assert.ok(file instanceof File);
    assert.match(file.name, /\.txt$/);
    const bytes = Buffer.from(await file.arrayBuffer());
    assert.deepEqual(bytes.toString().trimEnd().split("\n"), tiktokMembers.map((member) => member[field]));
    assert.equal(form.get("file_signature"), createHash("md5").update(bytes).digest("hex"));
    assert.deepEqual(JSON.parse(update.body), {
      advertiser_id: "123",
      custom_audience_id: "456",
      action: action === "add" ? "APPEND" : "REMOVE",
      file_paths: [`uploads/customer-${index + 1}.txt`],
    });
  }
  const keys = calls.map((call) => {
    assert.equal(call.method, "POST");
    assert.equal(call.headers["access-token"], "secret-token");
    const key = call.headers["idempotency-key"];
    assert.ok(typeof key === "string");
    assert.match(key, /^[a-f0-9]{64}$/);
    return key;
  });
  assert.equal(new Set(keys).size, 4);
  return keys;
}

describe("cohort destinations", () => {
  for (const destination of destinationTypes) {
    for (const action of ["add", "remove"] as const) {
      it(`${destination} ${action} sends a batch`, async (t) => {
        calls.length = 0;
        status = 200;
        requestAction = action;
        const input = {
          destination,
          config: destination === "signed_webhook" ? { url: `${origin}/diff` } : configs[destination],
          credentials: { token: "secret-token", secret: "secret-key", developer_token: "dev" },
          action,
          members: destination === "tiktok_custom_audience" ? tiktokMembers : members,
        };
        await sendCohortBatch({ ...input, loopbackOrigin: origin });
        assert.ok(calls.length > 0);
        assert.ok(calls.every((c) => !c.url.includes("secret-token")));
        const first = calls[0]!;
        const body = first.body && destination !== "tiktok_custom_audience" ? JSON.parse(first.body) : {};
        if (destination === "meta_custom_audience") {
          assert.equal(first.method, action === "add" ? "POST" : "DELETE");
          assert.equal(first.url, "/v22.0/123/users");
          assert.deepEqual(body.payload.schema, ["EMAIL", "PHONE"]);
          assert.deepEqual(body.payload.data, [[members[0]!.email_hash, members[0]!.phone_hash]]);
        }
        if (destination === "google_customer_match") {
          assert.deepEqual(calls.map((call) => call.url), [
            "/v25/customers/123/offlineUserDataJobs:create",
            "/v25/customers/123/offlineUserDataJobs/1:addOperations",
            "/v25/customers/123/offlineUserDataJobs/1:run",
          ]);
          assert.ok(JSON.parse(calls[1]!.body).operations[0][action === "add" ? "create" : "remove"]);
        }
        if (destination === "tiktok_custom_audience") {
          const keys = await tiktokKeys(action);
          calls.length = 0;
          mockDns(t, async () => [{ address: "1.1.1.1", family: 4 }]);
          routePinnedHttpsToLoopback(t);
          await sendCohortBatch(input);
          assert.deepEqual(await tiktokKeys(action), keys);
        }
        if (destination === "hubspot_list") {
          assert.equal(first.method, "PUT");
          assert.equal(first.url, `/crm/v3/lists/123/memberships/${action}`);
          assert.deepEqual(body, ["003000000000001"]);
        }
        if (destination === "salesforce_campaign") {
          assert.equal(first.method, "GET");
          assert.equal(calls[1]!.method, action === "add" ? "POST" : "DELETE");
        }
        if (destination === "klaviyo_list") {
          assert.equal(first.method, action === "add" ? "POST" : "DELETE");
          assert.deepEqual(body.data, [{ type: "profile", id: "003000000000001" }]);
        }
        if (destination === "signed_webhook") {
          assert.equal(
            calls[0]!.headers["x-archway-signature"],
            `sha256=${createHmac("sha256", "secret-key").update(calls[0]!.body).digest("hex")}`,
          );
          assert.equal(JSON.parse(calls[0]!.body).action, action);
        }
      });
    }
  }
  it("rejects a successful TikTok upload without a usable file path before updating the audience", async () => {
    const input = {
      destination: "tiktok_custom_audience" as const,
      config: configs.tiktok_custom_audience,
      credentials: { token: "secret-token" },
      action: "add" as const,
      members,
      loopbackOrigin: origin,
    };
    try {
      for (const data of [undefined, { file_path: 123 }, { file_path: " " }]) {
        calls.length = 0;
        reply = JSON.stringify({ code: 0, data });
        await assert.rejects(sendCohortBatch(input), { message: "Cohort batch delivery failed" });
        assert.deepEqual(calls.map((call) => call.url), [tiktokUpload]);
      }
    } finally {
      reply = undefined;
    }
  });
  for (const action of ["add", "remove"] as const) {
    it(`handles missing HubSpot record IDs on ${action}`, async () => {
      calls.length = 0;
      reply = JSON.stringify({ recordIdsMissing: [members[0]!.external_id] });
      try {
        const delivery = sendCohortBatch({
          destination: "hubspot_list",
          config: configs.hubspot_list,
          credentials: { token: "secret-token" },
          action,
          members,
          loopbackOrigin: origin,
        });
        if (action === "add") {
          await assert.rejects(delivery, { message: "Cohort batch delivery failed" });
        } else {
          await delivery;
        }
        assert.deepEqual(calls.map((call) => call.url), [`/crm/v3/lists/123/memberships/${action}`]);
      } finally {
        reply = undefined;
      }
    });
  }
  for (const outcome of ["abort", "resolve", "reject"] as const) {
    it(`cleans up the cohort DNS deadline listener on ${outcome}`, { timeout: 1000 }, async (t) => {
      const controller = new AbortController();
      const dnsResult = Promise.withResolvers<{ address: string; family: number }[]>();
      const dnsStarted = Promise.withResolvers<void>();
      const lookup = mockDns(t, () => {
        dnsStarted.resolve();
        return dnsResult.promise;
      });
      const pinned = routePinnedHttpsToLoopback(t, () => assert.deepEqual(getEventListeners(controller.signal, "abort"), []));
      t.mock.method(AbortSignal, "timeout", (ms: number) => {
        assert.equal(ms, 30_000);
        return controller.signal;
      });
      const delivery = sendCohortBatch({
        destination: "signed_webhook",
        config: configs.signed_webhook,
        credentials: { secret: "secret-key" },
        action: "add",
        members,
      });
      const result = delivery.then(() => "delivered", (error: Error) => error.message);
      try {
        await dnsStarted.promise;
        await setImmediate();
        assert.equal(lookup.mock.callCount(), 1);
        const pendingListenerCount = getEventListeners(controller.signal, "abort").length;
        if (outcome === "abort") {
          controller.abort();
          const aborted = await Promise.race([result, setImmediate("still waiting on DNS")]);
          assert.equal(aborted, "Cohort batch delivery failed");
        } else if (outcome === "resolve") {
          dnsResult.resolve([{ address: "1.1.1.1", family: 4 }]);
          assert.equal(await result, "delivered");
        } else {
          dnsResult.reject(new Error("synthetic DNS error"));
          assert.equal(await result, "Cohort batch delivery failed");
        }
        assert.equal(pendingListenerCount, 1);
        assert.deepEqual(getEventListeners(controller.signal, "abort"), []);
        assert.equal(pinned.mock.callCount(), outcome === "resolve" ? 1 : 0);
      } finally {
        dnsResult.resolve([]);
        await result;
      }
    });
  }
  it("rejects failures without leaking response or credentials", async () => {
    status = 500;
    await assert.rejects(
      sendCohortBatch({
        destination: "signed_webhook",
        config: configs.signed_webhook,
        credentials: { secret: "secret-key" },
        action: "add",
        members,
        loopbackOrigin: origin,
      }),
      (err: Error) => !err.message.includes("secret-key") && !err.message.includes("003000000000001"),
    );
    status = 200;
  });
  it("rejects partial acceptance, handles plain webhook acknowledgements and caps response bytes", async () => {
    const input = { credentials: { secret: "secret-key", token: "fake" }, action: "add" as const, members, loopbackOrigin: origin };
    const webhook = { ...input, destination: "signed_webhook" as const, config: configs.signed_webhook };
    try {
      reply = '{"num_received":1,"num_invalid_entries":1}';
      await assert.rejects(sendCohortBatch({ ...input, destination: "meta_custom_audience", config: configs.meta_custom_audience }));
      reply = '{"partialFailureError":{"message":"redacted"}}';
      await assert.rejects(sendCohortBatch({ ...input, destination: "hubspot_list", config: configs.hubspot_list }));
      reply = "accepted";
      await sendCohortBatch(webhook);
      reply = JSON.stringify({ payload: "☀".repeat(360000) });
      await assert.rejects(sendCohortBatch(webhook));
    } finally {
      reply = undefined;
    }
  });
  it("rejects unsafe webhooks and invalid hashes", async () => {
    assert.throws(() => validateCohortDestination("signed_webhook", { url: "http://127.0.0.1/" }, { secret: "s" }));
    await assert.rejects(
      sendCohortBatch({
        destination: "meta_custom_audience",
        config: configs.meta_custom_audience,
        credentials: { token: "s" },
        action: "add",
        members: [{ email_hash: "not-a-hash", idempotency_key: "x" }],
        loopbackOrigin: origin,
      }),
    );
  });
});
