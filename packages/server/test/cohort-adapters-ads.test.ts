import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { destinationTypes, sendCohortBatch, validateCohortDestination, validCohortMember } from "../src/cdp/cohort-adapters.ts";
import type { CohortMember } from "../src/cdp/cohort-adapters.ts";

const sha = (v: string) => createHash("sha256").update(v).digest("hex");
// Upstream (the cohort candidate query) hashes the normalized value; mirror that rule here.
const emailHash = (raw: string) => sha(raw.trim().toLowerCase());
const phoneHash = (digits: string) => sha(digits);

const m1: CohortMember = { email_hash: emailHash("  Ada@Example.COM "), phone_hash: phoneHash("14155550100"), idempotency_key: "k1" };
const m2: CohortMember = { email_hash: emailHash("bob@example.com"), idempotency_key: "k2" };
const m3: CohortMember = { phone_hash: phoneHash("447700900123"), idempotency_key: "k3" };
const secret = "tok-SECRET-123";

type Call = { url: string; method: string; headers: Record<string, string>; body: unknown };
function stub(respond: (call: Call) => { status?: number; body?: unknown } | string) {
  const calls: Call[] = [];
  const impl = (async (url: URL | string, init: RequestInit) => {
    const call: Call = {
      url: String(url),
      method: init.method!,
      headers: Object.fromEntries(Object.entries(init.headers as Record<string, string>)),
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    };
    calls.push(call);
    const r = respond(call);
    if (typeof r === "string") return new Response(r, { status: 200 });
    return new Response(JSON.stringify(r.body ?? {}), { status: r.status ?? 200 });
  }) as typeof fetch;
  return { calls, impl };
}
const base = { credentials: { token: secret } };

describe("pinterest_audience", () => {
  const config = { ad_account_id: "ac1", customer_list_id: "cl-2" };
  for (const action of ["add", "remove"] as const) {
    it(`sends PATCH with comma-separated email hashes (${action})`, async () => {
      const s = stub(() => ({ body: { id: "cl-2" } }));
      await sendCohortBatch({ ...base, destination: "pinterest_audience", config, action, members: [m1, m2], transport: s.impl });
      assert.equal(s.calls.length, 1);
      const c = s.calls[0]!;
      assert.equal(c.url, "https://api.pinterest.com/v5/ad_accounts/ac1/customer_lists/cl-2");
      assert.equal(c.method, "PATCH");
      assert.equal(c.headers.authorization, `Bearer ${secret}`);
      assert.deepEqual(c.body, {
        records: `${sha("ada@example.com")},${sha("bob@example.com")}`,
        operation_type: action === "add" ? "ADD" : "REMOVE",
      });
    });
  }
  it("rejects phone-only members and never leaks credentials or bodies", async () => {
    assert.equal(validCohortMember("pinterest_audience", m3), false);
    const s = stub(() => ({ status: 500, body: { message: `leaked ${secret}` } }));
    await assert.rejects(
      sendCohortBatch({ ...base, destination: "pinterest_audience", config, action: "add", members: [m1], transport: s.impl }),
      (e: Error) => e.message === "Cohort batch delivery failed" && !e.message.includes(secret),
    );
    await assert.rejects(
      sendCohortBatch({ ...base, destination: "pinterest_audience", config, action: "add", members: [m3], transport: s.impl }),
      { message: "Cohort batch delivery failed" },
    );
    assert.equal(s.calls.length, 1);
  });
  it("enforces the batch cap and body-level errors", async () => {
    const s = stub(() => ({ body: { error: "x" } }));
    const many = Array.from({ length: 1001 }, (_, i) => ({ ...m2, idempotency_key: `k${i}` }));
    await assert.rejects(sendCohortBatch({ ...base, destination: "pinterest_audience", config, action: "add", members: many, transport: s.impl }));
    assert.equal(s.calls.length, 0);
    await assert.rejects(sendCohortBatch({ ...base, destination: "pinterest_audience", config, action: "add", members: [m2], transport: s.impl }));
  });
});

describe("snapchat_audience", () => {
  const config = { segment_id: "seg-abc" };
  const ok = { request_status: "SUCCESS", users: [{ sub_request_status: "SUCCESS" }, { sub_request_status: "SUCCESS" }] };
  for (const action of ["add", "remove"] as const) {
    it(`sends ${action === "add" ? "POST" : "DELETE"} with one schema block per identifier type`, async () => {
      const s = stub(() => ({ body: ok }));
      await sendCohortBatch({ ...base, destination: "snapchat_audience", config, action, members: [m1, m2, m3], transport: s.impl });
      const c = s.calls[0]!;
      assert.equal(c.url, "https://adsapi.snapchat.com/v1/segments/seg-abc/users");
      assert.equal(c.method, action === "add" ? "POST" : "DELETE");
      assert.equal(c.headers.authorization, `Bearer ${secret}`);
      assert.deepEqual(c.body, {
        users: [
          { schema: ["EMAIL_SHA256"], data: [[sha("ada@example.com")], [sha("bob@example.com")]] },
          { schema: ["PHONE_SHA256"], data: [[sha("14155550100")], [sha("447700900123")]] },
        ],
      });
    });
  }
  it("omits the phone block when no member has a phone", async () => {
    const s = stub(() => ({ body: { request_status: "SUCCESS", users: [{ sub_request_status: "SUCCESS" }] } }));
    await sendCohortBatch({ ...base, destination: "snapchat_audience", config, action: "add", members: [m2], transport: s.impl });
    assert.deepEqual((s.calls[0]!.body as { users: unknown[] }).users.length, 1);
  });
  it("fails on request_status or sub_request_status failures", async () => {
    for (const body of [
      { request_status: "ERROR", users: ok.users },
      { request_status: "SUCCESS", users: [{ sub_request_status: "SUCCESS" }, { sub_request_status: "ERROR" }] },
      { request_status: "SUCCESS", users: [{ sub_request_status: "SUCCESS" }] },
      { request_status: "SUCCESS" },
    ]) {
      const s = stub(() => ({ body }));
      await assert.rejects(
        sendCohortBatch({ ...base, destination: "snapchat_audience", config, action: "add", members: [m1], transport: s.impl }),
        { message: "Cohort batch delivery failed" },
      );
    }
  });
  it("classifies HTTP errors without leaking the token", async () => {
    for (const status of [401, 429, 503]) {
      const s = stub(() => ({ status, body: { debug: secret } }));
      await assert.rejects(
        sendCohortBatch({ ...base, destination: "snapchat_audience", config, action: "add", members: [m1], transport: s.impl }),
        (e: Error) => e.message === "Cohort batch delivery failed" && !JSON.stringify(e).includes(secret),
      );
    }
  });
});

describe("linkedin_matched_audience", () => {
  const config = { segment_id: "9001" };
  for (const action of ["add", "remove"] as const) {
    it(`sends BATCH_CREATE with SHA256_EMAIL elements (${action})`, async () => {
      const s = stub(() => ({ body: { elements: [{ status: 200 }, { status: 201 }] } }));
      await sendCohortBatch({ ...base, destination: "linkedin_matched_audience", config, action, members: [m1, m2], transport: s.impl });
      const c = s.calls[0]!;
      assert.equal(c.url, "https://api.linkedin.com/rest/dmpSegments/9001/users");
      assert.equal(c.method, "POST");
      assert.equal(c.headers.authorization, `Bearer ${secret}`);
      assert.equal(c.headers["linkedin-version"], "202601");
      assert.equal(c.headers["x-restli-protocol-version"], "2.0.0");
      assert.equal(c.headers["x-restli-method"], "BATCH_CREATE");
      const act = action === "add" ? "ADD" : "REMOVE";
      assert.deepEqual(c.body, {
        elements: [
          { action: act, userIds: [{ idType: "SHA256_EMAIL", idValue: sha("ada@example.com") }] },
          { action: act, userIds: [{ idType: "SHA256_EMAIL", idValue: sha("bob@example.com") }] },
        ],
      });
    });
  }
  it("honours a configured LinkedIn-Version", async () => {
    const s = stub(() => ({ body: { elements: [{ status: 200 }] } }));
    await sendCohortBatch({
      ...base,
      destination: "linkedin_matched_audience",
      config: { ...config, linkedin_version: "202511" },
      action: "add",
      members: [m1],
      transport: s.impl,
    });
    assert.equal(s.calls[0]!.headers["linkedin-version"], "202511");
  });
  it("fails the batch when any element is not 2xx or the count mismatches", async () => {
    for (const body of [
      { elements: [{ status: 200 }, { status: 400 }] },
      { elements: [{ status: 200 }] },
      { elements: [{ status: 200 }, {}] },
      {},
    ]) {
      const s = stub(() => ({ body }));
      await assert.rejects(
        sendCohortBatch({ ...base, destination: "linkedin_matched_audience", config, action: "add", members: [m1, m2], transport: s.impl }),
        { message: "Cohort batch delivery failed" },
      );
    }
  });
  it("does not send phone-only members", async () => {
    assert.equal(validCohortMember("linkedin_matched_audience", m3), false);
  });
});

describe("validation", () => {
  it("registers the three kinds", () => {
    for (const k of ["pinterest_audience", "snapchat_audience", "linkedin_matched_audience"]) {
      assert.ok((destinationTypes as readonly string[]).includes(k));
    }
  });
  it("accepts good configs and rejects bad ids, missing token and bad version", () => {
    const t = { token: "t" };
    validateCohortDestination("pinterest_audience", { ad_account_id: "1", customer_list_id: "2" }, t);
    validateCohortDestination("snapchat_audience", { segment_id: "a-b_c" }, t);
    validateCohortDestination("linkedin_matched_audience", { segment_id: "1", linkedin_version: "202601" }, t);
    const bad = (d: Parameters<typeof validateCohortDestination>[0], c: Record<string, unknown>, cr = t) =>
      assert.throws(() => validateCohortDestination(d, c, cr), { message: "Invalid cohort destination configuration" });
    bad("pinterest_audience", { ad_account_id: "1/../x", customer_list_id: "2" });
    bad("pinterest_audience", { ad_account_id: "1" });
    bad("pinterest_audience", { ad_account_id: "1", customer_list_id: "2" }, {} as never);
    bad("snapchat_audience", { segment_id: "a/b" });
    bad("snapchat_audience", { segment_id: "a?x=1" });
    bad("linkedin_matched_audience", { segment_id: "1 2" });
    bad("linkedin_matched_audience", { segment_id: "1", linkedin_version: "2026-01" });
    bad("linkedin_matched_audience", { segment_id: "1", linkedin_version: "202613" });
  });
});
