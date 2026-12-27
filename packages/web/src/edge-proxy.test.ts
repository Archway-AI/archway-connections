import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { createFirstPartyCollectHandler } from "./edge-proxy.ts";

const SITE = "https://shop.example.com";

function recorder(reply: () => Response = () => new Response('{"accepted":1}', { status: 202, headers: { "content-type": "application/json", "set-cookie": "collector=1" } })) {
  const calls: { url: string; init: RequestInit; headers: Headers }[] = [];
  const fn = async (url: string | URL | Request, init: RequestInit = {}) => {
    calls.push({ url: String(url), init, headers: new Headers(init.headers) });
    return reply();
  };
  return Object.assign(fn as typeof fetch, { calls });
}

const post = (path: string, headers: Record<string, string> = {}, body = '{"batch":[]}') =>
  new Request(SITE + path, { method: "POST", headers: { "content-type": "application/json", "x-write-key": "wk", ...headers }, body });

describe("first-party collect handler", () => {
  it("forwards an allowed POST without cookies or auth by default, ignores spoofed CF-Connecting-IP, and refuses redirects", async () => {
    const f = recorder();
    const handle = createFirstPartyCollectHandler({ upstreamOrigin: "https://collect.archway.example", pathPrefix: "/collect", fetch: f });
    const res = await handle(post("/collect/v1/batch?x=1", { cookie: "session=secret", "cf-connecting-ip": "198.51.100.99", "x-real-ip": "203.0.113.9", "user-agent": "UA/1", authorization: "Bearer site-jwt", origin: SITE }));
    assert.equal(res.status, 202);
    assert.deepEqual(await res.json(), { accepted: 1 });
    assert.equal(res.headers.get("set-cookie"), null, "collector cookies never land on the site's domain");
    assert.equal(res.headers.get("vary"), "Origin");
    const [call] = f.calls;
    assert.equal(call!.url, "https://collect.archway.example/v1/batch", "prefix and query string are stripped");
    assert.equal(call!.init.redirect, "manual");
    assert.equal(call!.headers.get("cookie"), null);
    assert.equal(call!.headers.get("x-write-key"), "wk");
    assert.equal(call!.headers.get("authorization"), null, "site Authorization header must not leak upstream by default");
    assert.equal(call!.headers.get("user-agent"), "UA/1");
    assert.equal(call!.headers.get("x-forwarded-for"), "203.0.113.9", "CF-Connecting-IP is ignored unless trustCloudflareHeaders is true");
    assert.equal(new TextDecoder().decode(call!.init.body as Uint8Array), '{"batch":[]}');

    const cf = recorder();
    const cfHandle = createFirstPartyCollectHandler({
      upstreamOrigin: "https://collect.archway.example",
      trustCloudflareHeaders: true,
      forwardAuthorization: true,
      fetch: cf,
    });
    assert.equal((await cfHandle(post("/v1/batch", { "cf-connecting-ip": "198.51.100.77", authorization: "Bearer wk_token" }))).status, 202);
    assert.equal(cf.calls[0]!.headers.get("x-forwarded-for"), "198.51.100.77");
    assert.equal(cf.calls[0]!.headers.get("authorization"), "Bearer wk_token");
  });

  it("allows only the collection routes and the settings GET", async () => {
    const f = recorder(() => new Response("{}", { status: 200 }));
    const handle = createFirstPartyCollectHandler({ upstreamOrigin: "https://collect.archway.example", fetch: f });
    for (const p of ["/v1/batch", "/v1/b", "/v1/track", "/v1/t", "/v1/page", "/v1/p", "/v1/identify", "/v1/i", "/v1/consent"]) {
      assert.equal((await handle(post(p))).status, 200, p);
    }
    assert.equal((await handle(new Request(SITE + "/v1/projects/wk_abc/settings"))).status, 200);
    for (const p of ["/admin/v1/workspaces", "/v1/import", "/v1/batch/extra", "/v1/projects/a/b/settings", "/healthz"]) {
      assert.equal((await handle(post(p))).status, 404, p);
    }
    assert.equal((await handle(new Request(SITE + "/v1/batch"))).status, 405);
    assert.equal((await handle(post("/v1/projects/wk/settings"))).status, 405);
    assert.equal(f.calls.length, 10);
  });

  it("rejects path traversal and encoded separators", async () => {
    const f = recorder();
    const handle = createFirstPartyCollectHandler({ upstreamOrigin: "https://collect.archway.example", pathPrefix: "/collect", fetch: f });
    // A raw request target, as a runtime that does not normalize URLs would pass it.
    const raw = (target: string) => ({ url: SITE + target, method: "POST", headers: new Headers(), body: null }) as unknown as Request;
    // Each target resolves to the allowed /collect/v1/batch once URL-normalized, so only the raw-target check can refuse it.
    for (const target of ["/collect/v1/x/../batch", "/collect/v1/x/%2e%2e/batch", "/collect/v1/x/%2E./batch", "/collect/v1/x\\..\\batch"]) {
      assert.equal(new URL(SITE + target).pathname, "/collect/v1/batch", target);
      assert.equal((await handle(raw(target))).status, 404, target);
    }
    // Encoded separators an upstream might decode into traversal.
    for (const target of ["/collect//v1/batch", "/collect/v1/x%2f..%2fbatch", "/collect/v1/x%5c..%5cbatch"]) {
      assert.equal((await handle(raw(target))).status, 404, target);
    }
    assert.equal((await handle(post("/collect/v1/batch/../../admin"))).status, 404);
    assert.equal((await handle(post("/v1/batch"))).status, 404, "a prefix is required once configured");
    assert.equal(f.calls.length, 0);
  });

  it("enforces a CORS allowlist and never answers with a wildcard", async () => {
    const f = recorder();
    const handle = createFirstPartyCollectHandler({ upstreamOrigin: "https://collect.archway.example", allowedOrigins: ["https://app.example.com/"], fetch: f });
    const preflight = await handle(new Request(SITE + "/v1/batch", { method: "OPTIONS", headers: { origin: "https://app.example.com" } }));
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "https://app.example.com");
    assert.equal(preflight.headers.get("access-control-allow-methods"), "POST, OPTIONS");
    assert.match(preflight.headers.get("access-control-allow-headers")!, /X-Write-Key/);
    assert.equal(preflight.headers.get("vary"), "Origin");
    const res = await handle(post("/v1/batch", { origin: "https://app.example.com" }));
    assert.equal(res.headers.get("access-control-allow-origin"), "https://app.example.com");
    const blocked = await handle(post("/v1/batch", { origin: "https://evil.example" }));
    assert.equal(blocked.status, 403);
    assert.equal(blocked.headers.get("access-control-allow-origin"), null);
    const sameOrigin = await handle(post("/v1/batch", { origin: SITE }));
    assert.equal(sameOrigin.status, 202);
    assert.equal(sameOrigin.headers.get("access-control-allow-origin"), null);
    assert.equal(f.calls.length, 2);
  });

  it("caps the body size", async () => {
    const f = recorder();
    const handle = createFirstPartyCollectHandler({ upstreamOrigin: "https://collect.archway.example", maxBodyBytes: 16, fetch: f });
    assert.equal((await handle(post("/v1/batch", {}, "x".repeat(17)))).status, 413);
    const stream = new ReadableStream({ start: (c) => { c.enqueue(new Uint8Array(10)); c.enqueue(new Uint8Array(10)); c.close(); } });
    const chunked = new Request(SITE + "/v1/batch", { method: "POST", body: stream, duplex: "half" } as RequestInit);
    assert.equal((await handle(chunked)).status, 413, "streamed bodies are counted, not trusted by Content-Length");
    assert.equal(f.calls.length, 0);
  });

  it("answers 502 on upstream redirects and network failures", async () => {
    const redirect = createFirstPartyCollectHandler({ upstreamOrigin: "https://collect.archway.example", fetch: recorder(() => new Response(null, { status: 302, headers: { location: "https://evil.example" } })) });
    assert.equal((await redirect(post("/v1/batch"))).status, 502);
    const down = createFirstPartyCollectHandler({ upstreamOrigin: "https://collect.archway.example", fetch: (async () => { throw new TypeError("fetch failed"); }) as typeof fetch });
    assert.equal((await down(post("/v1/batch"))).status, 502);
  });

  it("accepts only an https upstream origin, or http on loopback", () => {
    for (const upstreamOrigin of ["http://collect.archway.example", "https://collect.archway.example/v1", "https://u:p@collect.archway.example", "ftp://x", "not a url"]) {
      assert.throws(() => createFirstPartyCollectHandler({ upstreamOrigin }), TypeError, upstreamOrigin);
    }
    for (const upstreamOrigin of ["http://127.0.0.1:8787", "http://localhost:8787", "http://[::1]:8787"]) {
      assert.doesNotThrow(() => createFirstPartyCollectHandler({ upstreamOrigin }));
    }
  });
});

describe("first-party collect handler on Node's own fetch", () => {
  const seen: { path: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
  let server: http.Server;
  let origin = "";
  before(async () => {
    server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        seen.push({ path: req.url ?? "", headers: req.headers, body });
        if (req.url === "/v1/t") {
          res.writeHead(307, { location: "http://127.0.0.1:1/steal" }).end();
          return;
        }
        res.writeHead(202, { "content-type": "application/json", "set-cookie": "c=1" }).end('{"accepted":1}');
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  after(() => new Promise<void>((r) => server.close(() => r())));

  it("forwards to a real upstream and refuses its redirect", async () => {
    const handle = createFirstPartyCollectHandler({ upstreamOrigin: origin, clientIp: () => "198.51.100.4" });
    const ok = await handle(post("/v1/batch", { cookie: "session=secret" }));
    assert.equal(ok.status, 202);
    assert.equal(ok.headers.get("set-cookie"), null);
    assert.equal(seen[0]!.path, "/v1/batch");
    assert.equal(seen[0]!.headers.cookie, undefined);
    assert.equal(seen[0]!.headers["x-write-key"], "wk");
    assert.equal(seen[0]!.headers["x-forwarded-for"], "198.51.100.4");
    assert.equal(seen[0]!.body, '{"batch":[]}');
    assert.equal((await handle(post("/v1/t"))).status, 502);
    assert.equal(seen.length, 2, "the redirect target was never requested");
  });
});
