// Review 6 Dec 2026, Lows: the gmail "+" rule differs between vendors because their pages differ. Each adapter follows its own page (all read 6 Dec 2026), and this test pins the difference.
//   GA4 (ga4/uid-data):      lower-case, remove spaces, remove periods before the @ for gmail.com and googlemail.com. No plus rule.
//   Google Ads, Data Manager: for gmail.com and googlemail.com remove the periods AND the "+" and every character after it. Other domains keep both.
//   Meta:                    trim and lower-case only.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalizeEmail as ga4 } from "./ga4/user-data.ts";
import { normalizeDataManagerEmail as dataManager } from "./google-ads-data-manager/index.ts";
import { normalizeEmail as ads } from "./google-ads/index.ts";
import * as meta from "./meta/normalize.ts";
import { normalizeRedditEmail as reddit } from "./reddit-ads/index.ts";
import { normalizeXEmail as xAds } from "./x-ads/index.ts";

describe("email normalisation per vendor", () => {
  const input = " Jane.Doe+Shop@GMail.com ";
  it("GA4 removes the periods and keeps the +suffix", () => assert.equal(ga4(input), "janedoe+shop@gmail.com"));
  it("Google Ads removes the periods and the +suffix", () => assert.equal(ads(input), "janedoe@gmail.com"));
  it("Data Manager removes the periods and the +suffix", () => assert.equal(dataManager(input), "janedoe@gmail.com"));
  it("Meta only trims and lower-cases", () => assert.equal(meta.email(input), "jane.doe+shop@gmail.com"));
  it("X Ads only trims and lower-cases", () => assert.equal(xAds(input), "jane.doe+shop@gmail.com"));
  it("Reddit removes the periods and +suffix on ALL domains", () => {
    assert.equal(reddit(input), "janedoe@gmail.com");
    assert.equal(reddit(" A.B+C@Example.com "), "ab@example.com");
  });
  it("another domain keeps periods and +suffix everywhere except Reddit", () => {
    for (const f of [ga4, ads, dataManager, meta.email, xAds]) assert.equal(f(" A.B+C@Example.com "), "a.b+c@example.com");
  });
});
