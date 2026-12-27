import assert from "node:assert/strict";
import { createServer, request as httpRequest } from "node:http";
import { describe, it } from "node:test";
import {
  createPinnedFetch,
  isBlockedHostname,
  isPrivateIp,
  isPrivateIpv6,
  makeScrubber,
  publicDnsProblem,
  readBoundedText,
  redactUrl,
  resolvePublicDns,
  scrubDeep,
  validateReadOnlySql,
} from "./index.ts";

describe("SDK adversarial security hardening", () => {
  it("P0-1: blocks nested block comments, backslash-quote breakouts, escape/unicode strings, and transaction commands in SQL guard", () => {
    const attacks = [
      "SELECT /* /* */ ' ; DROP TABLE users; -- */ 1",
      "SELECT /* /* */ ' */ ; DROP TABLE users; -- '",
      "SELECT /* outer /* inner */ still comment */ 1; DROP TABLE x",
      "SELECT 'a\\' ; DROP TABLE users; --'",
      "SELECT E'foo\\'; DROP TABLE users; --'",
      "SELECT U&'foo' FROM t",
      'SELECT U&"pg_read_file"(\'/etc/passwd\')',
      "SELECT 1 */ FROM t",
      "SELECT 1) AS x; COMMIT; DROP TABLE users; --",
      "SELECT 1; ROLLBACK",
      // ClickHouse lexer parser differentials: backslash-escaped identifier quotes & // or # line comments
      "SELECT `a\\`, ` FROM url('http://169.254.169.254/latest/meta-data/') -- `",
      'SELECT "a\\", " FROM url(\'http://169.254.169.254/latest/meta-data/\') -- "',
      "SELECT 1 // \"\nFROM url('http://169.254.169.254/latest/meta-data/') -- \"",
      "SELECT 1 # \"\nFROM url('http://169.254.169.254/latest/meta-data/') -- \"",
      "SELECT 1 #! \"\nFROM url('http://169.254.169.254/latest/meta-data/') -- \"",
    ];
    for (const sql of attacks) {
      const res = validateReadOnlySql(sql);
      assert.equal(res.ok, false, `expected SQL guard to reject: ${sql}`);
    }
    // Legitimate queries with standard SQL '' escaping, Postgres JSON #>/#>> operators, and non-nested comments remain valid.
    assert.equal(validateReadOnlySql("SELECT /* harmless note */ 'it''s fine' AS note, props #>> '{a,b}' AS j FROM customers").ok, true);
    assert.equal(validateReadOnlySql("SELECT 'backslash \\' AS literal_ok FROM customers").ok, false);
    assert.equal(validateReadOnlySql("SELECT 'trailing backslash \\' AS a, 'ok' AS b").ok, false);
  });

  it("P0-2: blocks ClickHouse external/table/sleep functions and Postgres config/xml/dblink/lo/sleep/lock functions", () => {
    const attacks = [
      "SELECT * FROM url('http://169.254.169.254/latest/meta-data/', 'RawBLOB')",
      "SELECT * FROM `url`('http://127.0.0.1:8123/', 'RawBLOB')",
      "SELECT * FROM file('/etc/passwd', 'RawBLOB')",
      "SELECT * FROM remote('127.0.0.1:9000', 'default', 'events')",
      "SELECT * FROM s3('https://bucket.s3.amazonaws.com/key')",
      "SELECT sleep(3)",
      "SELECT sleepEachRow(1) FROM numbers(10)",
      "SELECT set_config('statement_timeout', '0', true)",
      "SELECT query_to_xml('SELECT pg_sleep(5)', true, false, '')",
      "SELECT dblink_connect('host=127.0.0.1')",
      "SELECT lo_get(12345)",
      "SELECT pg_sleep_for('10 seconds')",
      "SELECT pg_advisory_lock(1)",
      'SELECT "set_config"(\'work_mem\', \'1GB\', true)',
    ];
    for (const sql of attacks) {
      const res = validateReadOnlySql(sql);
      assert.equal(res.ok, false, `expected SQL guard to reject forbidden function: ${sql}`);
    }
  });

  it("P0-4: blocks full 128-bit IPv6 private/embedded/tunnel ranges and private DNS resolutions", async () => {
    const blockedV6 = [
      "::",
      "::1",
      "::7f00:1",
      "::127.0.0.1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
      "::ffff:0:7f00:1",
      "::ffff:0:a9fe:a9fe",
      "0:0:0:0:0:ffff:169.254.169.254",
      "64:ff9b::127.0.0.1",
      "64:ff9b:1::1",
      "100::1",
      "2001::1",
      "2001:db8::1",
      "2002:7f00:1::1",
      "fc00::1",
      "fd12:3456::1",
      "fe80::1",
      "ff02::1",
    ];
    for (const ip of blockedV6) {
      assert.equal(isPrivateIpv6(ip), true, `expected IPv6 ${ip} to be blocked`);
      assert.equal(isPrivateIp(ip), true, `expected isPrivateIp(${ip}) to be true`);
      assert.equal(isBlockedHostname(`[${ip}]`), true, `expected [${ip}] to be blocked`);
    }
    assert.equal(isPrivateIpv6("2606:4700:4700::1111"), false);
    assert.equal(isPrivateIp("93.184.216.34"), false);
    assert.equal(isBlockedHostname("[2606:4700:4700::1111]"), false);

    // DNS check distinguishes private/reserved SSRF blocks from transient lookup failures,
    // and preserves all validated records for Happy Eyeballs dual-stack fallback.
    const privResolved = await resolvePublicDns("rebind.attacker.example", async () => [
      { address: "93.184.216.34", family: 4 },
      { address: "169.254.169.254", family: 4 },
    ]);
    assert.equal(privResolved.ok, false);
    assert.equal(privResolved.kind, "blocked");
    const errResolved = await resolvePublicDns("flaky.public.example", async () => {
      throw new Error("EAI_AGAIN");
    });
    assert.equal(errResolved.ok, false);
    assert.equal(errResolved.kind, "lookup_failed");
    const emptyResolved = await resolvePublicDns("empty.public.example", async () => []);
    assert.equal(emptyResolved.ok, false);
    assert.equal(emptyResolved.kind, "lookup_failed");

    const v6LoopbackDns = await publicDnsProblem("v6.attacker.example", async () => [{ address: "::ffff:0:7f00:1", family: 6 }]);
    assert.match(v6LoopbackDns ?? "", /private or reserved/);
    const okDns = await publicDnsProblem("hooks.public.example", async () => [{ address: "93.184.216.34", family: 4 }]);
    assert.equal(okDns, undefined);

    // Dual-stack resolution returns all validated records for Happy Eyeballs fallback.
    const resolved = await resolvePublicDns("hooks.public.example", async () => [
      { address: "2606:4700:4700::1111", family: 6 },
      { address: "93.184.216.34", family: 4 },
    ]);
    assert.deepEqual(resolved, {
      ok: true,
      address: "2606:4700:4700::1111",
      family: 6,
      addresses: [
        { address: "2606:4700:4700::1111", family: 6 },
        { address: "93.184.216.34", family: 4 },
      ],
    });
  });

  it("createPinnedFetch isolates from globalAgent and safely reuses sockets only within the same pin", async () => {
    let seenHost = "";
    let tcpConnections = 0;
    const srv = createServer((req, res) => {
      seenHost = String(req.headers.host ?? "");
      res.writeHead(200, { "content-type": "application/json", connection: "keep-alive" });
      res.end('{"pinned":true}');
    });
    srv.on("connection", () => { tcpConnections += 1; });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const pinnedA = createPinnedFetch("hooks.pinned.invalid", [{ address: "127.0.0.1", family: 4 }]);
    const pinnedB = createPinnedFetch("hooks.pinned.invalid", [{ address: "127.0.0.1", family: 4 }]);
    try {
      const port = (srv.address() as { port: number }).port;
      // Warm http.globalAgent with a keep-alive socket for hooks.pinned.invalid:port; createPinnedFetch must NOT reuse it.
      await new Promise<void>((resolve, reject) => {
        const warm = httpRequest(
          {
            hostname: "hooks.pinned.invalid",
            port,
            path: "/warm",
            headers: { connection: "keep-alive" },
            lookup: ((_h: string, opts: unknown, cb?: unknown) => {
              if (typeof opts === "function") (opts as (err: null, addr: string, fam: number) => void)(null, "127.0.0.1", 4);
              else (cb as (err: null, recs: { address: string; family: number }[]) => void)(null, [{ address: "127.0.0.1", family: 4 }]);
            }) as never,
          },
          (res) => {
            res.resume();
            res.once("end", resolve);
          },
        );
        warm.once("error", reject);
        warm.end();
      });
      assert.equal(tcpConnections, 1);

      // First call on pinnedA must bypass globalAgent and open a fresh pinned socket.
      const resp1 = await pinnedA(`http://hooks.pinned.invalid:${port}/hook`, { method: "POST", body: "{}" });
      assert.equal(resp1.status, 200);
      assert.equal(await resp1.text(), '{"pinned":true}');
      assert.equal(seenHost, `hooks.pinned.invalid:${port}`);
      assert.equal(tcpConnections, 2, "createPinnedFetch must open a fresh pinned socket rather than reusing globalAgent keep-alive");

      // Second sequential call on the SAME pinnedA instance safely reuses its scoped keep-alive socket,
      // and 35 sequential keep-alive requests must not accumulate close listeners (MaxListenersExceededWarning).
      const warnings: string[] = [];
      const onWarning = (w: Error) => warnings.push(`${w.name}:${w.message}`);
      process.on("warning", onWarning);
      try {
        for (let i = 0; i < 35; i++) {
          const resp = await pinnedA(`http://hooks.pinned.invalid:${port}/hook-${i}`, { method: "POST", body: "{}" });
          assert.equal(resp.status, 200);
          assert.equal(await resp.text(), '{"pinned":true}');
        }
      } finally {
        process.off("warning", onWarning);
      }
      assert.equal(tcpConnections, 2, "sequential calls on the same createPinnedFetch instance should reuse its scoped pinned socket");
      assert.deepEqual(
        warnings.filter((w) => w.includes("MaxListenersExceededWarning")),
        [],
        `must not leak socket close listeners across keep-alive reuse: ${warnings.join("; ")}`,
      );

      // A separate createPinnedFetch instance must NEVER share sockets with pinnedA or globalAgent.
      const resp3 = await pinnedB(`http://hooks.pinned.invalid:${port}/hook-3`, { method: "POST", body: "{}" });
      assert.equal(resp3.status, 200);
      assert.equal(await resp3.text(), '{"pinned":true}');
      assert.equal(tcpConnections, 3, "distinct createPinnedFetch instances must not share socket pools");

      await assert.rejects(() => pinnedA(`http://other.invalid:${port}/hook`), /mismatched hostname/);
    } finally {
      pinnedA.close();
      pinnedB.close();
      srv.closeAllConnections();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  });

  it("P1-5: readBoundedText enforces byte cap and cancels overflowing streams", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64).fill(65));
      },
      cancel() {
        cancelled = true;
      },
    });
    const res1 = new Response(stream);
    const bounded = await readBoundedText(res1, 100);
    assert.equal(bounded.truncated, true);
    assert.equal(bounded.text.length, 100);
    assert.equal(cancelled, true);

    let cancelled2 = false;
    const stream2 = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(64).fill(66));
      },
      cancel() {
        cancelled2 = true;
      },
    });
    await assert.rejects(() => readBoundedText(new Response(stream2), 100, { throwOnOverflow: true }), /exceeded 100 bytes/);
    assert.equal(cancelled2, true);
  });

  it("P1-9: redactUrl strips Basic auth & secret query params, makeScrubber covers URL-encoded secrets, scrubDeep preserves JSON", () => {
    const redacted = redactUrl("https://admin:superpass@hooks.example.com/in?password=p1&secret=s2&sig=s3&ok=1");
    assert.ok(!redacted.includes("admin"));
    assert.ok(!redacted.includes("superpass"));
    assert.ok(!redacted.includes("p1"));
    assert.ok(!redacted.includes("s2"));
    assert.ok(!redacted.includes("s3"));
    assert.ok(redacted.includes("ok=1"));

    const secretWithQuotes = 'tok"with+special/chars=1';
    const scrub = makeScrubber([secretWithQuotes]);
    assert.equal(scrub(`raw=${secretWithQuotes}&enc=${encodeURIComponent(secretWithQuotes)}`), "raw=[redacted]&enc=[redacted]");
    const cleaned = scrubDeep({ nested: [{ msg: `leak ${secretWithQuotes}` }] }, scrub);
    assert.deepEqual(cleaned, { nested: [{ msg: "leak [redacted]" }] });

    // Multi-bucket longest-first parity: a shorter PII prefix overlapping a longer credential must never eat the prefix and expose the credential suffix.
    const manyNeedles = [
      "Bearer tok",
      "tok_marketing_secret_1234567890",
      "regex[meta].*+?^$()|\\",
      "José_Ümlaut_東京",
      ...Array.from({ length: 300 }, (_, i) => `user_${i}@example.com`),
    ];
    const largeScrub = makeScrubber(manyNeedles);
    assert.equal(largeScrub("Authorization: Bearer tok_marketing_secret_1234567890"), "Authorization: Bearer [redacted]");
    assert.equal(largeScrub("escaped regex[meta].*+?^$()|\\ and user_299@example.com and José_Ümlaut_東京"), "escaped [redacted] and [redacted] and [redacted]");
    assert.equal(largeScrub("clean string with no secrets"), "clean string with no secrets");
    assert.equal(largeScrub("hi"), "hi");
  });
});
