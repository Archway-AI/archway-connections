import assert from "node:assert/strict";
import { it } from "node:test";
import { createApp } from "../src/app.ts";
import { depsFromEnv } from "../src/config.ts";
import { ADMIN_KEY, SECRET_KEY, createTestApp, seedWorkspace } from "./helpers.ts";

const origin = "https://store.example";
const preflight = (from = origin) => ({
  method: "OPTIONS",
  headers: { origin: from, "access-control-request-method": "POST", "access-control-request-headers": "content-type, x-write-key" },
});

it("allows configured browser origins on collection routes only, without relaxing write-key checks", async (ctx) => {
  const t = await createTestApp();
  const workspace = await seedWorkspace(t);
  const header = "access-control-allow-origin";
  assert.equal((await t.app.request("/v1/t", preflight())).headers.has(header), false);
  const env = { DATABASE_URL: t.url, CONNECTIONS_MIGRATE: "0", CONNECTIONS_SECRET_KEY: SECRET_KEY, CONNECTIONS_ADMIN_KEY: ADMIN_KEY };
  const { deps, close } = await depsFromEnv({ ...env, CONNECTIONS_COLLECTOR_ORIGINS: "https://other.example, " + origin });
  ctx.after(async () => {
    await close();
    await t.drop();
  });
  const app = createApp(deps);
  for (const path of ["t", "track", "b", "batch", "identify", "i", "p", "page", "screen", "s", "g", "group", "a", "alias", "consent"]) {
    const response = await app.request("/v1/" + path, preflight());
    assert.equal(response.status, 204);
    assert.equal(response.headers.get(header), origin);
    assert.equal(response.headers.get("access-control-allow-methods"), "POST");
    assert.match(response.headers.get("access-control-allow-headers")!, /x-write-key/i);
    assert.equal(response.headers.has("access-control-allow-credentials"), false);
    assert.match(response.headers.get("vary")!, /Origin/);
  }
  for (const from of ["null", origin + ".other.example", origin + ":8080", "http://store.example"]) {
    assert.equal((await app.request("/v1/t", preflight(from))).headers.has(header), false);
  }
  for (const path of ["/admin/v1/workspaces", "/v1/sources/engine", "/v1/inbox", "/v1/in-app/eligible", "/v1/unrelated"]) {
    assert.equal((await app.request(path, preflight())).headers.has(header), false);
  }
  const post = (writeKey?: string) => app.request("/v1/t", {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ writeKey, messageId: "browser_123", event: "Book Viewed", anonymousId: "browser" }),
  });
  const unauthorized = await post();
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get(header), origin);
  const accepted = await post(workspace.writeKey);
  assert.equal(accepted.status, 202);
  assert.equal(accepted.headers.get(header), origin);
  assert.equal(accepted.headers.has("access-control-allow-credentials"), false);
  for (const value of ["*", "null", "https://*.example", origin + "/path", "ftp://store.example"]) {
    await assert.rejects(depsFromEnv({ ...env, CONNECTIONS_COLLECTOR_ORIGINS: value }), /CONNECTIONS_COLLECTOR_ORIGINS/);
  }
});

it("permits Analytics.js retry headers without adding Links or webhook origins", async (ctx) => {
  const t = await createTestApp();
  ctx.after(() => t.drop());
  const app = createApp({ ...t.deps, collectorOrigins: [origin] });
  const res = await app.request("/v1/b", preflight());
  assert.match(res.headers.get("access-control-allow-headers")!, /x-retry-count/i);
  for (const path of ["/v1/links/deferred/resolve", "/v1/sources/stripe"]) {
    assert.equal((await app.request(path, preflight())).headers.has("access-control-allow-origin"), false);
  }
});
