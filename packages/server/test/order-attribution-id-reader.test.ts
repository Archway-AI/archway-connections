// The one reader of an id (src/attribution-id.ts): what it accepts, and the one normal form of each.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { idForms, idText } from "../src/attribution-id.ts";

describe("the one reader of an id", () => {
  const cases: [string, unknown, string | undefined][] = [
    ["a string", "o5", "o5"], ["a padded string", "  o5 ", "o5"], ["an integer", 12345, "12345"], ["zero", 0, "0"], ["a negative integer", -5, "-5"],
    ["an integer above 2^53", Number("9007199254740993"), "9007199254740992"], ["a fraction", 1.5, "1.5"],
    ["an empty string", "", undefined], ["a blank string", "   ", undefined], ["a boolean", true, "true"], ["the boolean false", false, "false"], ["an object", { a: 1 }, undefined], ["an array", ["a"], undefined], ["null", null, undefined],
  ];
  for (const [name, value, text] of cases) it(`${name} gives ${JSON.stringify(text)}`, () => assert.equal(idText(value), text));
  it("a Shopify gid is read as the gid and as its bare id", () => assert.deepEqual(idForms("gid://shopify/Order/12345"), ["gid://shopify/Order/12345", "12345"]));
  it("a value that is no id has no form", () => assert.deepEqual(idForms({ a: 1 }), []));
});

