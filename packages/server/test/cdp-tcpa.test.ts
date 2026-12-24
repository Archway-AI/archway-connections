import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { z } from "zod";
import { requireTcpaEvidence, TcpaEvidenceSchema } from "../src/cdp/tcpa.ts";

const minimum = { opt_in_method: "import", sender_id: "SHOP", disclosure_copy_hash: "c".repeat(64) };
const web = { ip: "203.0.113.7", user_agent: "Mozilla/5.0" };
const missing = (input: unknown) => {
  const result = TcpaEvidenceSchema.safeParse(input);
  return result.success ? [] : result.error.issues.map((issue) => issue.path.join("."));
};

describe("TCPA evidence", () => {
  it("needs the opt-in method, the sender and the disclosure hash on every row", () => {
    assert.deepEqual(missing(minimum), []);
    assert.deepEqual(missing({ ...minimum, sender_id: " " }), ["sender_id"]);
    assert.deepEqual(missing({ ...minimum, disclosure_copy_hash: "C".repeat(64) }), ["disclosure_copy_hash"]);
    assert.deepEqual(missing({ sender_id: "SHOP", disclosure_copy_hash: "c".repeat(64) }), ["opt_in_method"]);
  });

  it("needs the device for a web opt-in, the form for a form, and the keyword for a keyword", () => {
    assert.deepEqual(missing({ ...minimum, opt_in_method: "checkout" }), ["ip", "user_agent"]);
    assert.deepEqual(missing({ ...minimum, ...web, opt_in_method: "checkout" }), []);
    assert.deepEqual(missing({ ...minimum, ...web, opt_in_method: "popup" }), ["form_id"]);
    assert.deepEqual(missing({ ...minimum, ...web, opt_in_method: "web_form", form_id: "footer" }), []);
    assert.deepEqual(missing({ ...minimum, ...web, ip: "not an ip", opt_in_method: "checkout" }), ["ip"]);
    assert.deepEqual(missing({ ...minimum, opt_in_method: "keyword" }), ["keyword"]);
    assert.deepEqual(missing({ ...minimum, opt_in_method: "keyword", keyword: "JOIN" }), []);
    assert.deepEqual(missing({ ...minimum, doi_confirmed_at: "2026-12-15T12:00:00Z" }), ["doi_sent_at"]);
  });

  it("is required only where an SMS marketing row grants or starts a grant", () => {
    const Row = z.object({
      channel: z.string(), purpose: z.string().default("marketing"), status: z.string(), tcpa_evidence: TcpaEvidenceSchema.optional(),
    }).superRefine(requireTcpaEvidence);
    const issues = (row: Record<string, unknown>) => {
      const result = Row.safeParse(row);
      return result.success ? [] : result.error.issues.map((issue) => issue.path.join("."));
    };
    assert.deepEqual(issues({ channel: "sms", status: "subscribed" }), ["tcpa_evidence"]);
    assert.deepEqual(issues({ channel: "sms", status: "subscribed", tcpa_evidence: minimum }), []);
    assert.deepEqual(issues({ channel: "sms", status: "pending_double_opt_in", tcpa_evidence: minimum }), ["tcpa_evidence.doi_sent_at"]);
    assert.deepEqual(issues({ channel: "sms", status: "pending_double_opt_in", tcpa_evidence: { ...minimum, doi_sent_at: "2026-12-15T12:00:00Z" } }), []);
    for (const row of [
      { channel: "sms", status: "unsubscribed" },
      { channel: "sms", purpose: "transactional", status: "subscribed" },
      { channel: "email", status: "subscribed" },
    ]) assert.deepEqual(issues(row), [], JSON.stringify(row));
  });
});
