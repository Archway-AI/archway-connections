// Review 6 Dec 2026, H3: phone numbers reach each vendor as that vendor documents them.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { regionOf, toDigits, toE164 } from "./phone.ts";

describe("toE164", () => {
  it("drops the UK trunk zero in brackets: +44 (0)20 7946 0958 and 020 7946 0958 are the same number", () => {
    assert.equal(toE164("+44 (0)20 7946 0958"), "+442079460958");
    assert.equal(toE164("(0)20 7946 0958", { region: "GB" }), "+442079460958");
    assert.equal(toE164("020 7946 0958", { region: "gb" }), "+442079460958");
    assert.equal(toE164("0044 20 7946 0958"), "+442079460958");
  });
  it("keeps the leading 0 of an Italian number and does not treat it as a trunk prefix", () => {
    assert.equal(toE164("06 6988 2209", { region: "IT" }), "+390669882209");
    assert.equal(toE164("+39 06 6988 2209"), "+390669882209");
  });
  it("a national number that starts with the country's calling-code digits still gets the code", () => {
    // Italian mobiles start 3xx: 393 123 4567 begins with "39" and is NOT already +39.
    assert.equal(toE164("393 123 4567", { region: "IT" }), "+393931234567");
    assert.equal(toE164("3931234567", { region: "IT" }), "+393931234567");
    assert.equal(toE164("+39 393 123 4567"), "+393931234567");
  });
  it("US numbers in the usual spellings", () => {
    for (const raw of ["(650) 555-1212", "650-555-1212", "650.555.1212", "1 (650) 555-1212", "+1 650 555 1212", "1-650-555-1212"]) assert.equal(toE164(raw, { region: "US" }), "+16505551212", raw);
    assert.equal(toE164("+15005550006"), "+15005550006");
  });
  it("a number with + or 00 ignores the default region", () => {
    assert.equal(toE164("+44 20 7946 0958", { region: "US" }), "+442079460958");
  });
  it("a national number with no region (and no calling code) is left out rather than guessed", () => {
    assert.equal(toE164("020 7946 0958"), undefined);
    assert.equal(toE164("(650) 555-1212"), undefined);
  });
  it("uses a configured calling code when no region is known", () => {
    assert.equal(toE164("(650) 555-1212", { callingCode: "1" }), "+16505551212");
  });
  it("rejects what cannot be a phone number", () => {
    for (const raw of ["", "  ", "abc", "12345", "+0123456", "+1", "+1234567890123456789"]) assert.equal(toE164(raw, { region: "US" }), undefined, raw);
    assert.equal(toE164(undefined), undefined);
  });
  it("keeps a possible number from an unassigned range (the 555-01xx test numbers in the fixtures)", () => {
    assert.equal(toE164("+15555550123"), "+15555550123");
  });
});

describe("vendor spellings", () => {
  it("Meta takes the digits with the country code and no plus", () => {
    assert.equal(toDigits("(650) 555-1212", { region: "US" }), "16505551212");
    assert.equal(toDigits("+44 (0)20 7946 0958"), "442079460958");
  });
});

describe("regionOf", () => {
  it("takes the first two-letter code and upper-cases it; names and blanks are not regions", () => {
    assert.equal(regionOf("it"), "IT");
    assert.equal(regionOf("United States", " gb "), "GB");
    assert.equal(regionOf(undefined, null, ""), undefined);
  });
});
