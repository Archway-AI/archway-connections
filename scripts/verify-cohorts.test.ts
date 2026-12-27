import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, createHmac } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { destinationTypes } from "../packages/server/src/cdp/cohort-adapters.ts";
import type { CohortDestination } from "../packages/server/src/cdp/cohort-adapters.ts";
import { COHORT_ENV, main, parseMode, readCohortEnv, sentinelMember, verifyCohort } from "./verify-cohorts.ts";

const SCRIPT = new URL("./verify-cohorts.ts", import.meta.url).pathname;
const HASH = createHash("sha256").update("archway-cohort-verify@invalid.example").digest("hex");

/** A full, valid env for every destination. Values are fake; the webhook URL is filled in per test. */
function fullEnv(webhookUrl = "https://hooks.example.com/cohorts"): Record<string, string> {
  return {
    CONNECTIONS_COHORT_META_AUDIENCE_ID: "23850000000000001",
    CONNECTIONS_COHORT_META_TOKEN: "meta_fake_token_123456",
    CONNECTIONS_COHORT_GOOGLE_CUSTOMER_ID: "1234567890",
    CONNECTIONS_COHORT_GOOGLE_USER_LIST_ID: "9876543210",
    CONNECTIONS_COHORT_GOOGLE_TOKEN: "google_fake_token_123456",
    CONNECTIONS_COHORT_GOOGLE_DEVELOPER_TOKEN: "google_fake_devtoken_123456",
    CONNECTIONS_COHORT_TIKTOK_AUDIENCE_ID: "7100000000000000001",
    CONNECTIONS_COHORT_TIKTOK_ADVERTISER_ID: "7000000000000000001",
    CONNECTIONS_COHORT_TIKTOK_TOKEN: "tiktok_fake_token_123456",
    CONNECTIONS_COHORT_PINTEREST_AD_ACCOUNT_ID: "549755885175",
    CONNECTIONS_COHORT_PINTEREST_CUSTOMER_LIST_ID: "2542620905473",
    CONNECTIONS_COHORT_PINTEREST_TOKEN: "pinterest_fake_token_123456",
    CONNECTIONS_COHORT_SNAPCHAT_SEGMENT_ID: "5678901234",
    CONNECTIONS_COHORT_SNAPCHAT_TOKEN: "snapchat_fake_token_123456",
    CONNECTIONS_COHORT_LINKEDIN_SEGMENT_ID: "9001",
    CONNECTIONS_COHORT_LINKEDIN_TOKEN: "linkedin_fake_token_123456",
    CONNECTIONS_COHORT_HUBSPOT_LIST_ID: "77",
    CONNECTIONS_COHORT_HUBSPOT_TOKEN: "hubspot_fake_token_123456",
    CONNECTIONS_COHORT_SALESFORCE_CAMPAIGN_ID: "701000000000001AAA",
    CONNECTIONS_COHORT_SALESFORCE_INSTANCE_URL: "https://archway-dev.my.salesforce.com/",
    CONNECTIONS_COHORT_SALESFORCE_TOKEN: "salesforce_fake_token_123456",
    CONNECTIONS_COHORT_KLAVIYO_LIST_ID: "AbC123",
    CONNECTIONS_COHORT_KLAVIYO_TOKEN: "klaviyo_fake_token_123456",
    CONNECTIONS_COHORT_WEBHOOK_URL: webhookUrl,
    CONNECTIONS_COHORT_WEBHOOK_SECRET: "webhook_fake_secret_123456",
  };
}

/** Swaps global fetch for one that records and refuses, so a test can prove nothing left the process. */
async function withNoNetwork<T>(run: () => Promise<T>): Promise<{ value: T; calls: number }> {
  const original = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls++;
    throw new Error("network is not allowed in this test");
  }) as typeof fetch;
  try {
    return { value: await run(), calls };
  } finally {
    globalThis.fetch = original;
  }
}

describe("verify-cohorts env and modes", () => {
  it("covers exactly the registered cohort destinations", () => {
    assert.deepEqual(Object.keys(COHORT_ENV).sort(), [...destinationTypes].sort());
  });

  it("reads a destination only when every one of its env vars is set", () => {
    const env = fullEnv();
    assert.deepEqual(readCohortEnv("hubspot_list", env), { config: { list_id: "77" }, credentials: { token: "hubspot_fake_token_123456" } });
    const { CONNECTIONS_COHORT_GOOGLE_DEVELOPER_TOKEN: _dropped, ...partial } = env;
    assert.equal(readCohortEnv("google_customer_match", partial), undefined);
    assert.equal(readCohortEnv("hubspot_list", { ...env, CONNECTIONS_COHORT_HUBSPOT_TOKEN: "  " }), undefined);
  });

  it("parses dry-run (default), loopback and live", () => {
    assert.deepEqual(parseMode([]), { kind: "dry-run" });
    assert.deepEqual(parseMode(["--loopback", "http://127.0.0.1:9/"]), { kind: "loopback", origin: "http://127.0.0.1:9/" });
    assert.deepEqual(parseMode(["--live"]), { kind: "live" });
    assert.throws(() => parseMode(["--loopback"]));
  });

  it("uses sentinel members that the cohort validator accepts", async () => {
    const { validCohortMember } = await import("../packages/server/src/cdp/cohort-adapters.ts");
    for (const d of destinationTypes) assert.ok(validCohortMember(d, sentinelMember(d)), d);
  });
});

describe("verify-cohorts makes zero network calls in skip and dry-run modes", () => {
  it("prints skipped: no credentials for every destination when env is empty", async () => {
    const lines: string[] = [];
    const { value: code, calls } = await withNoNetwork(() => main([], {}, (l) => lines.push(l)));
    assert.equal(code, 0);
    assert.equal(calls, 0);
    assert.deepEqual(lines.map((l) => JSON.parse(l).status), destinationTypes.map(() => "skipped: no credentials"));
  });

  it("validates every configured destination without sending anything", async () => {
    const lines: string[] = [];
    const { value: code, calls } = await withNoNetwork(() => main([], fullEnv(), (l) => lines.push(l)));
    assert.equal(code, 0);
    assert.equal(calls, 0);
    for (const l of lines) assert.equal(JSON.parse(l).status, "ok", l);
    const printed = lines.join("\n");
    for (const value of Object.values(fullEnv())) if (value.includes("fake")) assert.ok(!printed.includes(value), "a secret was printed");
  });

  it("reports an invalid configuration with exit code 1 and no network", async () => {
    const lines: string[] = [];
    const env = { ...fullEnv(), CONNECTIONS_COHORT_SALESFORCE_INSTANCE_URL: "https://169.254.169.254/" };
    const { value: code, calls } = await withNoNetwork(() => main([], env, (l) => lines.push(l)));
    assert.equal(code, 1);
    assert.equal(calls, 0);
    assert.equal(lines.map((l) => JSON.parse(l)).find((r) => r.destination === "salesforce_campaign").status, "invalid configuration");
  });

  it("runs as a script: no env means one skipped line per destination and exit 0", () => {
    const out = execFileSync(process.execPath, [SCRIPT], { env: { PATH: process.env.PATH ?? "" }, encoding: "utf8" });
    const lines = out.trim().split("\n");
    assert.equal(lines.length, destinationTypes.length);
    for (const l of lines) assert.equal(JSON.parse(l).status, "skipped: no credentials");
  });
});

type Seen = { method: string; path: string; headers: Record<string, string | string[] | undefined>; body: string };

describe("verify-cohorts loopback contract checks", () => {
  const seen: Seen[] = [];
  const failFor = new Set<string>();
  let origin = "";
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const entry: Seen = { method: req.method ?? "", path: url.pathname + url.search, headers: req.headers, body: Buffer.concat(chunks).toString("utf8") };
      seen.push(entry);
      const reply = (status: number, body?: unknown) => {
        res.writeHead(status, { "content-type": "application/json" });
        res.end(body === undefined ? undefined : JSON.stringify(body));
      };
      if (failFor.has(url.pathname)) return reply(401, { error: { message: "bad token meta_fake_token_123456" } });
      const p = url.pathname;
      if (p.endsWith("/users")) return reply(200, { num_received: 1, num_invalid_entries: 0 });
      if (p.endsWith("offlineUserDataJobs:create")) return reply(200, { resourceName: "customers/1234567890/offlineUserDataJobs/555" });
      if (p.endsWith(":addOperations") || p.endsWith(":run")) return reply(200, {});
      if (p.endsWith("/file/upload/")) return reply(200, { code: 0, data: { file_path: "fp/sentinel" } });
      if (p.endsWith("/update/")) return reply(200, { code: 0 });
      if (p.includes("/memberships/")) return reply(200, {});
      if (p.endsWith("/query")) return reply(200, { done: true, records: [] });
      if (p.includes("/relationships/profiles/")) return reply(204);
      if (p === "/hook") return reply(200, { ok: true });
      return reply(404, {});
    });
  });

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  });
  after(() => new Promise<void>((resolve) => server.close(() => resolve())));

  async function run(destination: CohortDestination): Promise<{ status: string; requests: Seen[] }> {
    seen.length = 0;
    const result = await verifyCohort(destination, fullEnv(`${origin}hook`), { kind: "loopback", origin });
    return { status: result.status, requests: [...seen] };
  }
  const json = (s: Seen): unknown => JSON.parse(s.body);

  it("meta_custom_audience: DELETE /v22.0/{audience}/users with the EMAIL/PHONE schema", async () => {
    const { status, requests } = await run("meta_custom_audience");
    assert.equal(status, "ok");
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.method, "DELETE");
    assert.equal(requests[0]!.path, "/v22.0/23850000000000001/users");
    assert.equal(requests[0]!.headers.authorization, "Bearer meta_fake_token_123456");
    assert.match(String(requests[0]!.headers["idempotency-key"]), /^[a-f0-9]{64}$/);
    assert.deepEqual(json(requests[0]!), { payload: { schema: ["EMAIL", "PHONE"], data: [[HASH, ""]] } });
  });

  it("google_customer_match: create, addOperations (remove) and run an offline user data job", async () => {
    const { status, requests } = await run("google_customer_match");
    assert.equal(status, "ok");
    assert.deepEqual(requests.map((r) => `${r.method} ${r.path}`), [
      "POST /v25/customers/1234567890/offlineUserDataJobs:create",
      "POST /v25/customers/1234567890/offlineUserDataJobs/555:addOperations",
      "POST /v25/customers/1234567890/offlineUserDataJobs/555:run",
    ]);
    for (const r of requests) assert.equal(r.headers["developer-token"], "google_fake_devtoken_123456");
    assert.deepEqual(json(requests[0]!), { job: { type: "CUSTOMER_MATCH_USER_LIST", customerMatchUserListMetadata: { userList: "customers/1234567890/userLists/9876543210" } } });
    assert.deepEqual(json(requests[1]!), { enablePartialFailure: true, operations: [{ remove: { userIdentifiers: [{ hashedEmail: HASH }] } }] });
  });

  it("tiktok_custom_audience: upload a hashed file, then REMOVE it from the audience", async () => {
    const { status, requests } = await run("tiktok_custom_audience");
    assert.equal(status, "ok");
    assert.deepEqual(requests.map((r) => `${r.method} ${r.path}`), [
      "POST /open_api/v1.3/dmp/custom_audience/file/upload/",
      "POST /open_api/v1.3/dmp/custom_audience/update/",
    ]);
    assert.equal(requests[0]!.headers["access-token"], "tiktok_fake_token_123456");
    assert.match(String(requests[0]!.headers["content-type"]), /^multipart\/form-data; boundary=/);
    assert.ok(requests[0]!.body.includes(`${HASH}\n`));
    assert.ok(requests[0]!.body.includes("EMAIL_SHA256"));
    assert.deepEqual(json(requests[1]!), { advertiser_id: "7000000000000000001", custom_audience_id: "7100000000000000001", action: "REMOVE", file_paths: ["fp/sentinel"] });
  });

  it("hubspot_list: PUT memberships/remove with the record ids", async () => {
    const { status, requests } = await run("hubspot_list");
    assert.equal(status, "ok");
    assert.equal(`${requests[0]!.method} ${requests[0]!.path}`, "PUT /crm/v3/lists/77/memberships/remove");
    assert.deepEqual(json(requests[0]!), ["0"]);
  });

  it("salesforce_campaign: query CampaignMember first and delete nothing when the sentinel is absent", async () => {
    const { status, requests } = await run("salesforce_campaign");
    assert.equal(status, "ok");
    assert.equal(requests.length, 1);
    assert.equal(requests[0]!.method, "GET");
    const q = new URL(requests[0]!.path, "http://x").searchParams.get("q");
    assert.equal(q, "SELECT Id, ContactId FROM CampaignMember WHERE CampaignId = '701000000000001AAA' AND ContactId IN ('003000000000000AAA')");
  });

  it("klaviyo_list: DELETE list relationships with the revision header", async () => {
    const { status, requests } = await run("klaviyo_list");
    assert.equal(status, "ok");
    assert.equal(`${requests[0]!.method} ${requests[0]!.path}`, "DELETE /api/lists/AbC123/relationships/profiles/");
    assert.equal(requests[0]!.headers.authorization, "Klaviyo-API-Key klaviyo_fake_token_123456");
    assert.equal(requests[0]!.headers.revision, "2025-01-15");
    assert.deepEqual(json(requests[0]!), { data: [{ type: "profile", id: "ARCHWAY_VERIFY_SENTINEL" }] });
  });

  it("signed_webhook: POST the remove with an HMAC-SHA256 signature over the exact body", async () => {
    const { status, requests } = await run("signed_webhook");
    assert.equal(status, "ok");
    const r = requests[0]!;
    assert.equal(`${r.method} ${r.path}`, "POST /hook");
    const expected = createHmac("sha256", "webhook_fake_secret_123456").update(r.body).digest("hex");
    assert.equal(r.headers["x-archway-signature"], `sha256=${expected}`);
    assert.deepEqual(json(r), { action: "remove", members: [sentinelMember("signed_webhook")] });
  });

  it("a vendor 401 reports failed with a generic detail and no secret", async () => {
    failFor.add("/v22.0/23850000000000001/users");
    try {
      const lines: string[] = [];
      const code = await main(["--loopback", origin], fullEnv(`${origin}hook`), (l) => lines.push(l));
      assert.equal(code, 1);
      const meta = lines.map((l) => JSON.parse(l)).find((r) => r.destination === "meta_custom_audience");
      assert.deepEqual(meta, { destination: "meta_custom_audience", mode: "loopback", status: "failed", detail: "Cohort batch delivery failed" });
      assert.ok(!lines.join("\n").includes("meta_fake_token_123456"));
    } finally {
      failFor.clear();
    }
  });
});
