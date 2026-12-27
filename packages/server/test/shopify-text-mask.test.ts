import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { SHOPIFY_PIXEL_SOURCE_NAME } from "../src/sources/shopify-source-names.ts";
import { restrictShopifyAppEvent } from "../src/sources/shopify-source-privacy.ts";

/** What the pixel source stores of a page title. */
function stored(title: string): unknown {
  const event = { event_id: "view_1", event_name: "page_viewed", type: "track", properties: { title }, traits: {}, context: {}, identity: {}, consent: { scope: "unknown" } };
  return restrictShopifyAppEvent(SHOPIFY_PIXEL_SOURCE_NAME, event as unknown as ArchwayEvent, "unknown").properties.title;
}

describe("email addresses in the text of the Shopify app's sources", () => {
  it("replaces each address and keeps the text around it", () => {
    for (const [title, expected] of [
      ["Gifts for buyer@example.com today", "Gifts for redacted today"],
      ["<a.b+c@mail.example.co.uk>, x@y.zz; (Q@R.ST.)", "<redacted>, redacted; (redacted)"],
      ["buyer%40example.com/x%40y.zz", "redacted/redacted"],
      ["@shop@example.com", "redacted"],
      [`${"n".repeat(300)}@example.com`, "redacted"],
    ] as const) assert.equal(stored(title), expected, title);
  });

  it("keeps text that holds no address", () => {
    for (const title of ["", "@", "@shop", "@example.com", "2 @ 5.00", "a@b", "a@.b", "a@b.", "50%40", "v1.2.3", "Hat 20% off"]) assert.equal(stored(title), title);
  });

  it("handles a text as long as a request may be without delay", () => {
    for (const part of ["a@", "a%40", "a.", "a@b "]) {
      const title = part.repeat(Math.floor((450 * 1024) / part.length));
      const start = performance.now();
      stored(title);
      const took = performance.now() - start;
      assert.ok(took < 1000, `${JSON.stringify(part)} took ${Math.round(took)} ms`);
    }
  });
});
