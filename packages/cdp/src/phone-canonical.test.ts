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

  it("offers the hash of the digits as every earlier spelling of the number had them, behind the canonical one", () => {
    for (const spelling of ["+1 (555) 123-4567", "+15551234567", "1-555-123-4567", "001 555 123 4567"]) {
      assert.deepEqual(legacyPhoneHashCandidates(spelling), ["15551234567", "0015551234567", "5551234567"].map(sha), spelling);
    }
    for (const spelling of ["+44 20 7946 0958", "0044 20 7946 0958", "442079460958"]) {
      assert.deepEqual(legacyPhoneHashCandidates(spelling), ["442079460958", "00442079460958"].map(sha), spelling);
      assert.deepEqual(legacyPhonePersonKeys(spelling), [`ph:${sha("00442079460958")}`], spelling);
    }
    assert.deepEqual(legacyPhoneHashCandidates("123"), []);
  });

  it("reads ten digits without a prefix both as a US/CA number and as a number with its country code", () => {
    assert.deepEqual(legacyPhoneHashCandidates("45 32 12 34 56"), ["14532123456", "0014532123456", "4532123456", "004532123456"].map(sha));
    assert.deepEqual(legacyPhoneHashCandidates("+45 32 12 34 56"), ["4532123456", "004532123456"].map(sha));
  });

  it("knows the hash of a short number behind 00, which has no canonical hash", () => {
    assert.equal(canonicalPhoneDigits("0000000"), undefined);
    assert.deepEqual(legacyPhonePersonKeys("0000000"), [`ph:${sha("0000000")}`]);
    assert.deepEqual(legacyPhonePersonKeys("123456"), []);
  });

  it("blocks a denylisted number in any spelling", () => {
    const blocked = identityDenylist({ ...DEFAULT_IDENTITY_POLICY, denylist_values: ["555-123-4567"] });
    assert.ok(blocked.has(extractNormalizedIdentities({ phone: "+1 555 123 4567" })[0]!.idValueNorm));
  });
});
