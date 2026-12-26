// Real Pixel, isolated browser origin, and real first-party proxy. No provider traffic.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import ts from "typescript";
import { createFirstPartyCollectHandler } from "../packages/web/src/edge-proxy.ts";

const product = { product_id: "sku-17", name: "Canvas tote", quantity: 1, price_minor: 2400 };
const checkout = { products: [product], currency: "USD", value_minor: 2400 };
const examples = {
  product_added: { product, currency: "USD" },
  product_viewed: { product, currency: "USD" },
  checkout_started: checkout,
  purchase_observed: { ...checkout, order_id: "order-17", conversion_key: "order:order-17" },
};

export async function createStorefront({ browser, apiBaseUrl, writeKey }) {
  const pixelDist = process.env.ARCHWAY_PIXEL_DIST;
  assert.ok(pixelDist, "Set ARCHWAY_PIXEL_DIST to the built @archwayai/pixel ESM directory");
  assert.equal(new URL(apiBaseUrl).hostname, "127.0.0.1", "Storefront proof requires loopback");
  const collect = createFirstPartyCollectHandler({ upstreamOrigin: apiBaseUrl, pathPrefix: "/collect" });
  const bridge = ts.transpileModule(await readFile(new URL("../packages/web/src/pixel.ts", import.meta.url), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ESNext, module: ts.ModuleKind.ESNext },
  }).outputText;

  const receipts = [];
  let loseResponse = false;
  const server = createServer(async (req, res) => {
    try {
      if (req.url === "/") {
        res.writeHead(200, { "Content-Type": "text/html" });
        return res.end("<!doctype html><title>Test shop</title><h1>Canvas tote</h1>");
      }
      if (req.url === "/connections.js" || /^\/(index|chunk-[A-Za-z0-9_-]+)\.js$/.test(req.url)) {
        const source = req.url === "/connections.js" ? bridge : await readFile(join(pixelDist, req.url.slice(1)));
        res.writeHead(200, { "Content-Type": "text/javascript" });
        return res.end(source);
      }
      if (req.method !== "POST" || req.url !== "/collect/v1/batch") {
        return res.writeHead(404).end();
      }
      const upstream = await collect(new Request(origin + req.url, {
        method: "POST", headers: req.headers, body: req, duplex: "half",
      }));
      const body = await upstream.text();
      receipts.push({ status: upstream.status, body: JSON.parse(body) });
      if (loseResponse) {
        loseResponse = false;
        return res.writeHead(503).end();
      }
      res.writeHead(upstream.status, Object.fromEntries(upstream.headers));
      res.end(body);
    } catch {
      if (req.method === "POST") receipts.push({ status: 500 });
      res.writeHead(500).end();
    }
  });
  const page = await browser.newPage();
  const close = async () => {
    await page.close();
    await new Promise(resolve => server.close(resolve));
  };
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  async function boot() {
    await page.evaluate(async key => {
      const { capGpc, consentScope, createPixel, manualConsent } = await import("/index.js");
      const { createPixelCollector } = await import("/connections.js");
      const bridge = createPixelCollector({ writeKey: key, withdrawalStore: sessionStorage });
      const consent = manualConsent();
      const pixel = createPixel({
        environment: "test", build: "storefront-fixture-7", collector: bridge.collector, encode: bridge.encode, consent,
      });
      globalThis.storefront = async ({ method, args }) => {
        let event;
        if (method === "consent") {
          const [choice] = args;
          const marketing = choice === "marketing" || choice === "gpc";
          const snapshot = capGpc({
            decided: choice !== "unknown", source: "cmp", policyRevision: "test-marketing-v3", gpc: choice === "gpc",
            categories: { analytics: marketing || choice === "analytics", marketing, saleOfData: marketing, preferences: false },
          }, globalThis);
          const effective = consentScope(snapshot);
          if (effective === "marketing") await bridge.retryWithdrawal();
          consent.set(snapshot);
          if (effective !== "marketing") await bridge.withdraw(effective);
        } else {
          event = pixel[method](...args);
          if (!event.sequence) throw new Error("Pixel rejected " + event.event_name);
        }
        await pixel.flush();
        return event?.event_id;
      };
    }, writeKey);
  }
  try {
    await page.goto(origin);
    await boot();
  } catch (error) {
    await close();
    throw error;
  }

  async function run(method, ...args) {
    const eventId = await page.evaluate(action => globalThis.storefront(action), { method, args });
    const results = receipts.splice(0).flatMap(({ status, body }) => {
      assert.equal(status, 202, "Unexpected collector status");
      assert.equal(body.rejected, 0, "Collector rejected a Pixel event");
      return body.results;
    });
    return { eventId, results };
  }

  return {
    page, close,
    loseNextResponse() { loseResponse = true; },
    async reload() {
      await page.reload();
      await boot();
    },
    consent: scope => run("consent", scope),
    identify: (userId, email) => run("identify", userId, { email }),
    track: (name, properties, options) => {
      const eventName = name === "product_view" ? "product_viewed" : name;
      return run("track", eventName, { ...examples[eventName], ...properties }, options);
    },
  };
}
