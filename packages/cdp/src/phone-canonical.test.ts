import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { canonicalPhoneDigits, legacyPhoneHashCandidates, legacyPhonePersonKeys, personKeysOf } from "@archwayai/connections-spec";
import { DEFAULT_IDENTITY_POLICY, erasurePersonKeyForIdentity, extractNormalizedIdentities, identityDenylist } from "./profiles.ts";

const sha = (s: string) => createHash("sha256").update(s, "utf8").digest("hex");

describe("canonical phone digits", () => {
  it("writes every spelling of one number as E.164 without the plus", () => {
    for (const spelling of ["+1 (555) 123-4567", "5551234567", "(555) 123-4567", "555.123.4567", "1-555-123-4567", "+15551234567", "0015551234567"]) {
      assert.equal(canonicalPhoneDigits(spelling), "15551234567", spelling);
    }
    assert.equal(canonicalPhoneDigits("+44 20 7946 0958"), "442079460958");
    assert.equal(canonicalPhoneDigits("0044 20 7946 0958"), "442079460958");
  });

  it("leaves numbers it cannot complete as their digits", () => {
    assert.equal(canonicalPhoneDigits("555-1234"), "5551234");
    assert.equal(canonicalPhoneDigits("06 12 34 56 78"), "0612345678", "a 10-digit number that cannot be North American gets no country code");
    assert.equal(canonicalPhoneDigits("123456"), undefined);
    assert.equal(canonicalPhoneDigits("  "), undefined);
    assert.equal(canonicalPhoneDigits(null), undefined);
  });

  it("gives the person key and the CDP phone identity the same hash", () => {
    const key = personKeysOf({ phone: "+1 (555) 123-4567" }).find((k) => k.startsWith("ph:"));
    const [identity] = extractNormalizedIdentities({ phone: "5551234567" });
    assert.equal(identity?.idType, "phone_hash");
    assert.equal(key, erasurePersonKeyForIdentity(identity!));
  });

  it("keeps the hash of a number already written as E.164", () => {
    assert.deepEqual(personKeysOf({ phone: "+15551234567" }), [`ph:${sha("15551234567")}`]);
    assert.equal(extractNormalizedIdentities({ phone: "+15551234567" })[0]?.idValueNorm, sha("15551234567"));
  });

  it("offers the legacy bare 10-digit hash beside the canonical one for US/CA numbers only", () => {
    for (const spelling of ["+1 (555) 123-4567", "5551234567", "+15551234567", "1-555-123-4567"]) {
      assert.deepEqual(legacyPhoneHashCandidates(spelling), [sha("15551234567"), sha("5551234567")], spelling);
      assert.deepEqual(legacyPhonePersonKeys(spelling), [`ph:${sha("5551234567")}`], spelling);
    }
    assert.deepEqual(legacyPhoneHashCandidates("+44 20 7946 0958"), [sha("442079460958")]);
    assert.deepEqual(legacyPhonePersonKeys("+44 20 7946 0958"), []);
    assert.deepEqual(legacyPhoneHashCandidates("123"), []);
  });

  it("blocks a denylisted number in any spelling", () => {
    const blocked = identityDenylist({ ...DEFAULT_IDENTITY_POLICY, denylist_values: ["555-123-4567"] });
    assert.ok(blocked.has(extractNormalizedIdentities({ phone: "+1 555 123 4567" })[0]!.idValueNorm));
  });
});
