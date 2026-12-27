import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import { MAX_CLICK_TOKEN_LENGTH, MAX_CLICK_TOKEN_TTL_SEC, signClickToken, signCustomerToken, verifyClickToken, verifyCustomerToken } from "./index.ts";

const secret = "click-secret-0123456789abcdef";
const ws = "6f1c1f0e-4c1a-4f61-9d65-0b6e1c3f9a10";
const profile = "0b3e5c4a-9a7e-4f0c-8f43-2f7d1c9b8e21";
const link = "9a0e8c55-11f2-4b9d-a7f6-5c8d6e2b1f30";
const nowSec = 1_800_000_000;

/** A token with this payload, signed with the real key, so only the claims are wrong. */
function forge(payload: unknown, key = secret): string {
  const body = `k1.${Buffer.from(JSON.stringify(payload)).toString("base64url")}`;
  return `${body}.${createHmac("sha256", key).update(body).digest("base64url")}`;
}

describe("Archway click token (_kx)", () => {
  it("round-trips workspace, profile, link and campaign, and fits in a URL", () => {
    const token = signClickToken({ workspaceId: ws, profileId: profile, linkId: link, campaignId: "cmp_spring", ttlSec: 3600, nowSec }, secret);
    assert.match(token, /^k1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    assert.ok(token.length < MAX_CLICK_TOKEN_LENGTH);
    assert.deepEqual(verifyClickToken(token, secret, { expectedWorkspaceId: ws, expectedLinkId: link, nowSec: nowSec + 10 }), {
      ok: true,
      claims: { workspaceId: ws, profileId: profile, linkId: link, campaignId: "cmp_spring", iat: nowSec, exp: nowSec + 3600 },
    });
  });

  it("rejects an expired token, one from the future, and a wrong workspace or link", () => {
    const token = signClickToken({ workspaceId: ws, profileId: profile, linkId: link, ttlSec: 60, nowSec }, secret);
    assert.deepEqual(verifyClickToken(token, secret, { nowSec: nowSec + 60 }), { ok: false, error: "expired" });
    assert.deepEqual(verifyClickToken(token, secret, { nowSec: nowSec - 3600 }), { ok: false, error: "not_yet_valid" });
    assert.deepEqual(verifyClickToken(token, secret, { expectedWorkspaceId: link, nowSec }), { ok: false, error: "workspace_mismatch" });
    assert.deepEqual(verifyClickToken(token, secret, { expectedLinkId: ws, nowSec }), { ok: false, error: "link_mismatch" });
    // UUIDs compare without case.
    assert.equal(verifyClickToken(token, secret, { expectedWorkspaceId: ws.toUpperCase(), expectedLinkId: link.toUpperCase(), nowSec }).ok, true);
  });

  it("accepts an unbound token on any link", () => {
    const token = signClickToken({ workspaceId: ws, profileId: profile, nowSec }, secret);
    assert.equal(verifyClickToken(token, secret, { expectedWorkspaceId: ws, expectedLinkId: link, nowSec }).ok, true);
  });

  it("rejects a tampered payload or signature, another key, and a customer token", () => {
    const token = signClickToken({ workspaceId: ws, profileId: profile, nowSec }, secret);
    const [v, payload, sig] = token.split(".") as [string, string, string];
    const swapped = Buffer.from(JSON.stringify({ w: ws, p: link, i: nowSec, e: nowSec + 60 })).toString("base64url");
    assert.deepEqual(verifyClickToken(`${v}.${swapped}.${sig}`, secret, { nowSec }), { ok: false, error: "invalid_signature" });
    assert.deepEqual(verifyClickToken(`${v}.${payload}.${sig.slice(0, -2)}AA`, secret, { nowSec }), { ok: false, error: "invalid_signature" });
    assert.deepEqual(verifyClickToken(token, "another-secret-0123456789", { nowSec }), { ok: false, error: "invalid_signature" });
    const customer = signCustomerToken({ workspaceId: ws, profileId: profile, nowSec }, secret);
    assert.deepEqual(verifyClickToken(customer, secret, { nowSec }), { ok: false, error: "malformed" });
    assert.equal(verifyCustomerToken(token, secret, { nowSec }).ok, false);
  });

  it("verifies with a rotated keyring", () => {
    const token = signClickToken({ workspaceId: ws, profileId: profile, nowSec }, secret);
    assert.equal(verifyClickToken(token, ["new-secret-0123456789abcd", secret], { nowSec }).ok, true);
    assert.deepEqual(verifyClickToken(token, ["short", ""], { nowSec }), { ok: false, error: "invalid_signing_secret" });
  });

  it("rejects malformed and oversized input before any HMAC", () => {
    for (const bad of [undefined, null, "", "k1", "k1.a", "k1.a.b.c", "k2.e30.AAAA", "k1.e30=.AAAA", "k1.e3 0.AAAA"]) {
      assert.deepEqual(verifyClickToken(bad, secret, { nowSec }), { ok: false, error: "malformed" }, String(bad));
    }
    assert.deepEqual(verifyClickToken(`k1.${"a".repeat(MAX_CLICK_TOKEN_LENGTH)}.b`, secret, { nowSec }), { ok: false, error: "oversized" });
  });

  it("rejects signed payloads whose claims are invalid", () => {
    const good = { w: ws, p: profile, i: nowSec, e: nowSec + 60 };
    for (const payload of [
      [],
      "string",
      { ...good, w: "" },
      { ...good, p: 42 },
      { ...good, p: "x".repeat(129) },
      { ...good, l: "" },
      { ...good, c: "bad\u0000id" },
      { ...good, i: "1" },
      { ...good, e: nowSec },
      { ...good, e: nowSec + MAX_CLICK_TOKEN_TTL_SEC + 1 },
      { ...good, e: 1.5 },
    ]) {
      assert.deepEqual(verifyClickToken(forge(payload), secret, { nowSec }), { ok: false, error: "invalid_claims" }, JSON.stringify(payload));
    }
    assert.deepEqual(verifyClickToken(`k1.${Buffer.from("{not json").toString("base64url")}.${createHmac("sha256", secret).update(`k1.${Buffer.from("{not json").toString("base64url")}`).digest("base64url")}`, secret, { nowSec }), { ok: false, error: "invalid_claims" });
  });

  it("refuses to mint with a weak secret, bad ids or an out-of-range TTL", () => {
    assert.throws(() => signClickToken({ workspaceId: ws, profileId: profile }, "short"), /secret/);
    assert.throws(() => signClickToken({ workspaceId: "", profileId: profile }, secret), /workspaceId/);
    assert.throws(() => signClickToken({ workspaceId: ws, profileId: "a\nb" }, secret), /profileId/);
    assert.throws(() => signClickToken({ workspaceId: ws, profileId: profile, linkId: "" }, secret), /linkId/);
    assert.throws(() => signClickToken({ workspaceId: ws, profileId: profile, campaignId: "c".repeat(129) }, secret), /campaignId/);
    assert.throws(() => signClickToken({ workspaceId: ws, profileId: profile, ttlSec: 0 }, secret), /ttlSec/);
    assert.throws(() => signClickToken({ workspaceId: ws, profileId: profile, ttlSec: MAX_CLICK_TOKEN_TTL_SEC + 1 }, secret), /ttlSec/);
  });
});
