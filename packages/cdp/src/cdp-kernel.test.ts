import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { isPoisonIdentityId } from "@archwayai/connections-spec";
import { validateReadOnlySql } from "@archwayai/connections-sdk";
import {
  canonicalizeJsonString,
  classifyBotUserAgentsBatch,
  classifyPoisonIdsBatch,
  deterministicBucket,
  deterministicBucketBatch,
  hashRetlRowsBatch,
  isBotUserAgentKernel,
  isCdpKernelWasmLoaded,
  isPoisonIdentityIdKernel,
  validateReadOnlySqlWasm,
} from "./index.ts";

describe("CDP Rust/WASM kernel conformance (100% parity with TS reference)", () => {
  it("loads the prebuilt Apache-2.0 WASM binary cleanly", () => {
    assert.equal(isCdpKernelWasmLoaded(), true);
  });

  it("deterministicBucketBatch matches JS deterministicBucket across 1,000 profiles & edge salts", () => {
    const salts = ["holdout_v1", "", "unicode_salt_🧪_2026", "a".repeat(200)];
    const profiles = [
      "",
      "prof_0",
      "usr_01J9XYZ",
      "emoji_🎯_user",
      ...Array.from({ length: 250 }, (_, i) => `profile_${i}_${"x".repeat(i % 20)}`),
    ];
    for (const salt of salts) {
      const wasmOut = deterministicBucketBatch(salt, profiles);
      const jsOut = deterministicBucketBatch(salt, profiles, { forceJsFallback: true });
      assert.equal(wasmOut.length, profiles.length);
      assert.deepEqual(Array.from(wasmOut), Array.from(jsOut));
      for (let i = 0; i < profiles.length; i++) {
        assert.equal(wasmOut[i], deterministicBucket(salt, profiles[i]!));
      }
    }
    // Newline-containing profile ID safely falls back without framing corruption.
    const tricky = ["prof_a\nprof_b", "prof_c"];
    assert.deepEqual(
      Array.from(deterministicBucketBatch("salt", tricky)),
      Array.from(deterministicBucketBatch("salt", tricky, { forceJsFallback: true })),
    );
  });

  it("canonicalizeJsonString and hashRetlRowsBatch match JS canonicalJson + SHA-256 bit-for-bit", () => {
    const rawCases = [
      `{"b":2,"a":1}`,
      `{"z":[1,true,false,null,-0,-0.0,1.00,19.99,0.0000001,1e20,1e21,1e-6,1e-7,"line1\\nline2\\t\\"quote\\"\\\\slash\\u0001"],"a":{"c":3,"b":2}}`,
      `{"😀":1,"\\uE000":2,"a":3,"Z":4}`, // UTF-16 code unit ordering check (surrogate 0xD83D < 0xE000)
      `{"dup":1,"other":"café 🚀","dup":2}`,
      `[{"k2":null,"k1":"v1"},{}]`,
      `"hello\\u0020world\\/"`,
      `{"amount":1000000000000000100}`, // Shortest ECMAScript round-trip float (must NOT print 1000000000000000128)
      `{"s":"\\uD800","low":"\\uDC00"}`, // Escaped lone UTF-16 surrogates (must match JS JSON.parse + JSON.stringify)
    ];
    for (const raw of rawCases) {
      const wasmCanon = canonicalizeJsonString(raw);
      const jsCanon = canonicalizeJsonString(raw, { forceJsFallback: true });
      assert.equal(wasmCanon, jsCanon, `canonical mismatch on ${raw}`);
    }
    assert.equal(canonicalizeJsonString(`{"amount":1000000000000000100}`), `{"amount":1000000000000000100}`);
    // Literal unpaired UTF-16 surrogate in JS string also routes cleanly to JS parity path.
    const literalLone = `{"s":"\uD800"}`;
    assert.equal(
      canonicalizeJsonString(literalLone),
      canonicalizeJsonString(literalLone, { forceJsFallback: true }),
    );
    assert.deepEqual(
      hashRetlRowsBatch(literalLone),
      hashRetlRowsBatch(literalLone, { forceJsFallback: true }),
    );

    // Batch NDJSON hashing vs JS fallback
    const ndjson = rawCases.join("\n");
    const wasmHashes = hashRetlRowsBatch(ndjson);
    const jsHashes = hashRetlRowsBatch(ndjson, { forceJsFallback: true });
    assert.deepEqual(wasmHashes, jsHashes);
    assert.equal(wasmHashes.length, rawCases.length);
    for (const h of wasmHashes) {
      assert.match(h, /^[0-9a-f]{64}$/);
    }

    // Batch JS objects including nested objects, Date, BigInt, undefined omission
    const objects = Array.from({ length: 120 }, (_, i) => ({
      identity: { user_id: `u_${i}`, instance_id: i % 2 === 0 ? `cid_${i}` : undefined },
      traits: { email: `user${i}@example.test`, ltv_minor: i * 1999, created: new Date(1_797_000_000_000 + i * 1000) },
      properties: { tags: ["vip", `tier_${i % 3}`], score: i * 0.25, big: BigInt(i * 1000) },
      consent: { scope: i % 3 === 0 ? "marketing" : "analytics" },
    }));
    const wasmObjHashes = hashRetlRowsBatch(objects, { forceWasm: true });
    const jsObjHashes = hashRetlRowsBatch(objects, { forceJsFallback: true });
    assert.deepEqual(wasmObjHashes, jsObjHashes);
    // Trailing-newline ClickHouse FORMAT JSONEachRow NDJSON + single empty-element batch parity!
    const chNdjson = `{"b":2,"a":0.0000001}\n{"a":1}\n`;
    assert.deepEqual(hashRetlRowsBatch(chNdjson), hashRetlRowsBatch(chNdjson, { forceJsFallback: true }));
    assert.deepEqual(
      Array.from(deterministicBucketBatch("salt", [""])),
      Array.from(deterministicBucketBatch("salt", [""], { forceJsFallback: true })),
    );
    assert.equal(deterministicBucketBatch("salt", [""]).length, 1);
    assert.deepEqual(
      Array.from(classifyBotUserAgentsBatch([null])),
      Array.from(classifyBotUserAgentsBatch([null], { forceJsFallback: true })),
    );
    assert.equal(classifyBotUserAgentsBatch([null]).length, 1);
    assert.deepEqual(
      Array.from(classifyPoisonIdsBatch([""])),
      Array.from(classifyPoisonIdsBatch([""], { forceJsFallback: true })),
    );
    assert.equal(classifyPoisonIdsBatch([""]).length, 1);
  });

  it("bot UA classifier matches JS regex across all 23 signatures and normal browsers", () => {
    const samples = [
      "",
      "   ",
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36",
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148",
      "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
      "Mozilla/5.0 (compatible; bingbot/2.0; +http://www.bing.com/bingbot.htm)",
      "Mozilla/5.0 (compatible; YandexBot/3.0)",
      "Baiduspider+(+http://www.baidu.com/search/spider.htm)",
      "DuckDuckBot/1.0",
      "Yahoo! Slurp",
      "facebookexternalhit/1.1",
      "Twitterbot/1.0",
      "LinkedInBot/1.0",
      "SemrushBot/7~bl",
      "AhrefsBot/7.0",
      "MJ12bot/v1.4.8",
      "DotBot/1.2",
      "PetalBot",
      "Bytespider",
      "Mozilla/5.0 HeadlessChrome/124.0.0.0",
      "PhantomJS/2.1.1",
      "Puppeteer-Runner",
      "Playwright/1.48",
      "Chrome-Lighthouse",
      "Uptimebot/1.0",
      "Pingdom.com_bot_version_1.4",
      "DatadogHQ-Synthetics",
      "curl/8.7.1",
      "GOOGLEBOT",
    ];
    for (const ua of samples) {
      assert.equal(
        isBotUserAgentKernel(ua),
        isBotUserAgentKernel(ua, { forceJsFallback: true }),
        `single bot UA mismatch on ${ua}`,
      );
    }
    const wasmBatch = classifyBotUserAgentsBatch(samples);
    const jsBatch = classifyBotUserAgentsBatch(samples, { forceJsFallback: true });
    assert.deepEqual(Array.from(wasmBatch), Array.from(jsBatch));
  });

  it("poison-ID classifier matches @archwayai/connections-spec isPoisonIdentityId", () => {
    const samples = [
      "",
      "   ",
      "null",
      "NULL",
      "  Undefined ",
      "none",
      "NIL",
      "NaN",
      "anonymous",
      "ANON",
      "Guest",
      "unknown",
      "N/A",
      "na",
      "-1",
      "0",
      "000000",
      "---",
      "00000000-0000-0000-0000-000000000000",
      "false",
      "TRUE",
      "usr_01J9XYZ",
      "1",
      "null_user_1",
      "anon-123",
      "00000000-0000-0000-0000-000000000001",
    ];
    for (const id of samples) {
      assert.equal(isPoisonIdentityIdKernel(id), isPoisonIdentityId(id), `poison ID mismatch on ${JSON.stringify(id)}`);
    }
    const wasmBatch = classifyPoisonIdsBatch(samples);
    const jsBatch = classifyPoisonIdsBatch(samples, { forceJsFallback: true });
    assert.deepEqual(Array.from(wasmBatch), Array.from(jsBatch));
  });

  it("validateReadOnlySqlWasm matches @archwayai/connections-sdk validateReadOnlySql across 45+ cases", () => {
    const sqlCases = [
      "",
      "   ",
      "SELECT 1",
      "SELECT 1;",
      "SELECT 1; -- trailing comment",
      "WITH active AS (SELECT id, email FROM customers WHERE total > 100) SELECT * FROM active;",
      `SELECT "update", \`set\`, 'DELETE FROM users; DROP TABLE x' AS literal FROM t`,
      `SELECT 'it''s fine', "col""name" FROM t WHERE json_col #>> '{a,b}' = 'ok'`,
      `SELECT /* safe comment */ id FROM customers`,
      "INSERT INTO users VALUES (1)",
      "UPDATE users SET name = 'x'",
      "DELETE FROM users",
      "WITH x AS (DELETE FROM users RETURNING *) SELECT * FROM x",
      "SELECT 1; SELECT 2",
      "SELECT 1; DROP TABLE users",
      "SELECT pg_sleep(10)",
      `SELECT "pg_sleep"(10)`,
      `SELECT "PG_READ_FILE"  ('/etc/passwd')`,
      "SELECT `url`('https://evil.test')",
      "SELECT s3('s3://bucket/key')",
      "SELECT dblink('host=evil')",
      "SELECT * FROM users INTO OUTFILE '/tmp/x'",
      "SELECT // c-style comment\n 1",
      "SELECT 1 # hash comment",
      "SELECT 1 #! shebang",
      "SELECT /* outer /* inner */ */ 1",
      "SELECT /* unterminated",
      "SELECT 1 */",
      "SELECT E'escaped\\'' FROM t",
      "SELECT U&'unicode' FROM t",
      `SELECT U&"ident" FROM t`,
      "SELECT 'bad\\'quote' FROM t",
      `SELECT "bad\\"ident" FROM t`,
      "SELECT `bad\\`ident` FROM t",
      "SELECT 'unterminated",
      `SELECT "unterminated`,
      "SELECT `unterminated",
      "SELECT $$dollar$$",
      "SELECT $tag$body$tag$",
      "SELECT $é$'$é$, pg_read_file('/etc/passwd') -- '",
      "   -- comment only",
      "EXPLAIN SELECT 1",
      "SELECT 1 FROM " + "a".repeat(16_400),
      "SELECT col1e2, update_at, set_name FROM orders WHERE status = 'paid'",
      "SELECT 1e2update FROM orders",
    ];
    for (const sql of sqlCases) {
      const wasmVerdict = validateReadOnlySqlWasm(sql);
      assert.ok(wasmVerdict !== null);
      const jsVerdict = validateReadOnlySql(sql);
      assert.deepEqual(wasmVerdict, jsVerdict, `SQL guard mismatch on: ${sql.slice(0, 80)}`);
    }
  });
});
