import assert from "node:assert/strict";
import { request } from "node:http";
import { it } from "node:test";
import { gzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { createApp, MAX_BODY_BYTES } from "../src/app.ts";
import { startConnectionsServer } from "../src/http-server.ts";
import { events, sources } from "../src/db/schema.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";

it("serves local SDK settings only for active public sources and never includes destination settings", async (ctx) => {
  const t = await createTestApp();
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t);
  const pixel = await t.call("POST", "/admin/v1/workspaces/shop/sources", { admin: true, body: { kind: "pixel", name: "mobile" } });
  const key = pixel.json.write_key;
  const origin = "https://example.test";
  const app = createApp({ ...t.deps, collectorOrigins: [origin] });
  const settings = (k: string) => app.request("/v1/projects/" + k + "/settings", { headers: { origin } });
  const result = await settings(key);
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("access-control-allow-origin"), origin);
  assert.match(result.headers.get("cache-control")!, /no-store/);
  assert.deepEqual(await result.json(), { integrations: { "Segment.io": { apiKey: key } }, metrics: { sampleRate: 0 } });
  await t.db.update(sources).set({ disabledAt: new Date() }).where(eq(sources.id, pixel.json.id));
  for (const k of [key, w.writeKey, "unknown"]) assert.equal((await settings(k)).status, 401);
});

it("decodes bounded gzip mobile batches before body-key authentication and preserves original tracking names", async (ctx) => {
  const t = await createTestApp();
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, { scope: "marketing" });
  const batch = [{ type: "track", event: "Trial: Button Clicked", messageId: "mobile-12345", anonymousId: "visitor",
    context: { library: { name: "analytics-kotlin", version: "1.27.0" } } }];
  const post = (body: Uint8Array<ArrayBuffer>, encoding = "gzip") => t.app.request("/v1/b", {
    method: "POST", headers: { "content-encoding": encoding, "content-type": "text/plain" }, body,
  });
  const bytes = gzipSync(JSON.stringify({ writeKey: w.writeKey, batch }));
  const ok = await post(bytes);
  assert.equal(ok.status, 202);
  assert.equal((await post(bytes)).status, 202);
  assert.equal((await post(bytes, "br")).status, 415);
  assert.equal((await post(bytes.subarray(0, 15))).status, 400);
  assert.equal((await post(gzipSync("a".repeat(MAX_BODY_BYTES + 1)))).status, 413);
  assert.equal((await post(gzipSync(JSON.stringify({ batch })))).status, 401);
  const stored = await t.db.select().from(events);
  assert.equal(stored.length, 1);
  assert.equal(stored[0]!.eventName, "trial_button_clicked");
  assert.equal(stored[0]!.payload.segment_event, "Trial: Button Clicked");
  assert.equal(stored[0]!.payload.source, "android");
  assert.ok(!JSON.stringify(stored).includes(w.writeKey));
});

it("accepts a resized batch after refusing an oversized HTTP upload", async (ctx) => {
  const t = await createTestApp();
  ctx.after(() => t.drop());
  const server = await startConnectionsServer({ deps: t.deps, host: "127.0.0.1", port: 0, env: {} });
  ctx.after(() => server.close());
  const w = await seedWorkspace(t, { scope: "analytics" });
  const batch = [{ type: "track", event: "Button Clicked", anonymousId: "visitor", messageId: "resized_batch_01" }];
  const body = JSON.stringify({ writeKey: w.writeKey, batch });
  const post = (bytes: number, encoding: "identity" | "gzip" = "identity") => {
    const payload = body.padEnd(bytes);
    return fetch(server.url + "/v1/batch", {
      method: "POST",
      headers: { "content-type": "application/json", "content-encoding": encoding },
      body: encoding === "gzip" ? new Uint8Array(gzipSync(payload)) : payload,
    });
  };

  const refused = await post(MAX_BODY_BYTES + 1);
  assert.equal(refused.status, 413);
  assert.deepEqual(await refused.json(), { error: "payload_too_large", max_bytes: MAX_BODY_BYTES });
  assert.equal(refused.headers.get("connection"), "close");
  const resized = await post(MAX_BODY_BYTES);
  assert.equal(resized.status, 202);
  assert.equal(resized.headers.get("connection"), "keep-alive");
  assert.equal((await resized.json()).accepted, 1);

  // The entire compressed request was read before the decoded limit fired.
  const inflated = await post(MAX_BODY_BYTES + 1, "gzip");
  assert.equal(inflated.status, 413);
  await inflated.arrayBuffer();
  assert.equal(inflated.headers.get("connection"), "keep-alive");
  const retry = await post(MAX_BODY_BYTES, "gzip");
  assert.equal(retry.status, 202);
  assert.equal((await retry.json()).results[0].status, "duplicate");
  assert.equal((await t.db.select().from(events)).length, 1);
});

it("returns 413 even if a client stops sending after its upload headers", async (ctx) => {
  const t = await createTestApp();
  ctx.after(() => t.drop());
  const server = await startConnectionsServer({ deps: t.deps, host: "127.0.0.1", port: 0, env: {} });
  ctx.after(() => server.close());

  const status = await new Promise<number | undefined>((resolve, reject) => {
    const upload = request(server.url + "/v1/batch", {
      method: "POST",
      headers: { "content-length": MAX_BODY_BYTES + 1, "content-type": "application/json" },
      signal: AbortSignal.timeout(3_000),
    }, (response) => {
      response.on("error", reject);
      response.on("end", () => resolve(response.statusCode));
      response.resume();
    });
    upload.on("error", reject);
    upload.flushHeaders();
  });
  assert.equal(status, 413);
  assert.equal((await t.db.select().from(events)).length, 0);
});
