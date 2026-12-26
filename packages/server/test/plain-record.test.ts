import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isPlainRecord } from "../src/plain-record.ts";

class CustomBox {
  readonly a = 1;
}

describe("isPlainRecord", () => {
  it("accepts object literals and null-prototype objects", () => {
    assert.equal(isPlainRecord({}), true);
    assert.equal(isPlainRecord({ a: 1, nested: [true] }), true);
    const nullProto = Object.create(null) as Record<string, unknown>;
    nullProto.k = "v";
    assert.equal(isPlainRecord(nullProto), true);
  });

  it("rejects null, undefined, primitives, arrays, functions, and non-plain object instances", () => {
    const rejected: unknown[] = [
      null,
      undefined,
      false,
      true,
      0,
      42,
      Number.NaN,
      "",
      "{}",
      10n,
      Symbol("x"),
      [],
      [1, 2],
      () => ({}),
      new Date(),
      new Map(),
      new Set(),
      /abc/,
      new URL("https://example.test"),
      new Error("boom"),
      new Uint8Array([1, 2]),
      new CustomBox(),
      Object.create({ inherited: true }),
    ];
    for (const sample of rejected) {
      assert.equal(isPlainRecord(sample), false, `expected false for ${Object.prototype.toString.call(sample)}`);
    }
  });
});
