import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { createServer } from "node:http";
import { after, before, describe, it } from "node:test";
import { destinationTypes, sendCohortBatch, validateCohortDestination } from "../src/cdp/cohort-adapters.ts";

let origin: string;
const calls: { method: string; url: string; headers: Record<string, string | string[] | undefined>; body: string }[] = [];
let status = 200;
let reply: string | undefined;
let requestAction: "add" | "remove" = "add";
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
        : req.url?.includes("/users")
        ? { num_received: 1 }
        : req.url?.includes("custom_audience")
        ? { code: 0 }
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
  hubspot_list: { list_id: "123" },
  salesforce_campaign: { instance_url: "https://example.my.salesforce.com", campaign_id: "701000000000001" },
  klaviyo_list: { list_id: "123" },
  signed_webhook: { url: "https://example.com/hook" },
};
const members = [{ email_hash: "a".repeat(64), phone_hash: "b".repeat(64), external_id: "003000000000001", idempotency_key: "row-1" }];
describe("cohort destinations", () => {
  for (const destination of destinationTypes) {
    for (const action of ["add", "remove"] as const) {
      it(`${destination} ${action} sends a batch`, async () => {
        calls.length = 0;
        status = 200;
        requestAction = action;
        await sendCohortBatch({
          destination,
          config: destination === "signed_webhook" ? { url: `${origin}/diff` } : configs[destination],
          credentials: { token: "secret-token", secret: "secret-key", developer_token: "dev" },
          action,
          members,
          loopbackOrigin: origin,
        });
        assert.ok(calls.length > 0);
        assert.ok(calls.every((c) => !c.url.includes("secret-token")));
        const first = calls[0]!;
        const body = first.body ? JSON.parse(first.body) : {};
        if (destination === "meta_custom_audience") {
          assert.equal(first.method, action === "add" ? "POST" : "DELETE");
          assert.equal(first.url, "/v22.0/123/users");
          assert.deepEqual(body.payload.schema, ["EMAIL", "PHONE"]);
          assert.deepEqual(body.payload.data, [[members[0]!.email_hash, members[0]!.phone_hash]]);
        }
        if (destination === "google_customer_match") {
          assert.equal(calls.length, 3);
          assert.equal(calls[1]!.url, "/v19/customers/123/offlineUserDataJobs/1:addOperations");
          assert.ok(JSON.parse(calls[1]!.body).operations[0][action === "add" ? "create" : "remove"]);
        }
        if (destination === "tiktok_custom_audience") {
          assert.equal(calls.length, 2);
          assert.equal(body.action, action.toUpperCase());
          assert.notEqual(calls[0]!.headers["idempotency-key"], calls[1]!.headers["idempotency-key"]);
          assert.equal(body.schema, "EMAIL_SHA256");
          assert.equal(JSON.parse(calls[1]!.body).schema, "PHONE_SHA256");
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
