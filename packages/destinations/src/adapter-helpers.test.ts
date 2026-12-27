import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { normalized, scalarProps } from "./adapter-helpers.ts";

describe("destination adapter-helpers", () => {
  describe("scalarProps", () => {
    it("keeps strings, finite numbers, booleans, and null while dropping non-scalars and non-finite numbers", () => {
      const input: Record<string, unknown> = {
        str: "hello",
        empty: "",
        zero: 0,
        negZero: -0,
        float: 42.5,
        boolT: true,
        boolF: false,
        nil: null,
        undef: undefined,
        nan: Number.NaN,
        inf: Number.POSITIVE_INFINITY,
        negInf: Number.NEGATIVE_INFINITY,
        obj: { nested: 1 },
        arr: [1, 2, 3],
        fn: () => "x",
        big: 10n,
        sym: Symbol("s"),
        date: new Date("2026-01-01T00:00:00Z"),
      };
      const out = scalarProps(input);
      assert.deepEqual(out, {
        str: "hello",
        empty: "",
        zero: 0,
        negZero: -0,
        float: 42.5,
        boolT: true,
        boolF: false,
        nil: null,
      });
      assert.equal(Object.hasOwn(out, "undef"), false);
      assert.equal(Object.hasOwn(out, "nan"), false);
      assert.equal(Object.hasOwn(out, "inf"), false);
      assert.equal(Object.hasOwn(out, "negInf"), false);
      assert.equal(Object.hasOwn(out, "obj"), false);
      assert.equal(Object.hasOwn(out, "arr"), false);
    });

    it("ignores inherited properties and defines own __proto__ safely without prototype mutation", () => {
      const proto = { inherited: "should-not-copy" };
      const src = Object.create(proto) as Record<string, unknown>;
      src.own = "yes";
      Object.defineProperty(src, "__proto__", {
        value: "literal-value",
        enumerable: true,
        configurable: true,
        writable: true,
      });
      const out = scalarProps(src);
      assert.equal(Object.getPrototypeOf(out), Object.prototype);
      assert.equal(out.own, "yes");
      assert.equal(Object.hasOwn(out, "inherited"), false);
      assert.equal(Object.hasOwn(out, "__proto__"), true);
      assert.equal(Object.getOwnPropertyDescriptor(out, "__proto__")?.value, "literal-value");
    });
  });

  describe("normalized", () => {
    const lowerEmail = (v: string): string | undefined => {
      const l = v.toLowerCase();
      return l.includes("@") ? l : undefined;
    };

    it("returns undefined for null, undefined, empty, or whitespace-only inputs without invoking normalise", () => {
      let called = 0;
      const track = (v: string) => {
        called += 1;
        return v;
      };
      assert.equal(normalized(null, track), undefined);
      assert.equal(normalized(undefined, track), undefined);
      assert.equal(normalized("", track), undefined);
      assert.equal(normalized("   \t\n ", track), undefined);
      assert.equal(called, 0);
    });

    it("passes through 64-character SHA-256 hex digests lowercased (trimming surrounding whitespace) without calling normalise", () => {
      const upperHash = "A".repeat(64);
      const mixedHash = "0123456789ABCDEF".repeat(4);
      let called = 0;
      const track = (v: string) => {
        called += 1;
        return v;
      };
      assert.equal(normalized(`  ${upperHash}  `, track), "a".repeat(64));
      assert.equal(normalized(mixedHash, track), mixedHash.toLowerCase());
      assert.equal(called, 0);
    });

    it("delegates trimmed non-SHA256 values (including 63-hex, 65-hex, and non-hex) to normalise", () => {
      assert.equal(normalized("  Ada@Example.COM  ", lowerEmail), "ada@example.com");
      assert.equal(normalized("not-an-email", lowerEmail), undefined);
      const seen: string[] = [];
      const capture = (v: string) => {
        seen.push(v);
        return `norm:${v}`;
      };
      assert.equal(normalized("a".repeat(63), capture), `norm:${"a".repeat(63)}`);
      assert.equal(normalized("a".repeat(65), capture), `norm:${"a".repeat(65)}`);
      assert.equal(normalized("g".repeat(64), capture), `norm:${"g".repeat(64)}`);
      assert.deepEqual(seen, ["a".repeat(63), "a".repeat(65), "g".repeat(64)]);
    });
  });
});
