import assert from "node:assert/strict";
import { it } from "node:test";
import { gzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { createApp, MAX_BODY_BYTES } from "../src/app.ts";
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
