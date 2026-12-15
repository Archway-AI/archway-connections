import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { test } from "node:test";
import { promisify } from "node:util";
import { createTestApp, seedWorkspace } from "../../../packages/server/test/helpers.ts";

test("Rust batches reach real Connections with CDP disabled", async (t) => {
  const fixture = await createTestApp();
  t.after(() => fixture.drop());
  const workspace = await seedWorkspace(fixture, { scope: "analytics" });
  const requireServer = createRequire(new URL("../../../packages/server/package.json", import.meta.url));
  const { serve } = requireServer("@hono/node-server");
  const server = serve({ fetch: fixture.app.fetch, hostname: "127.0.0.1", port: 0 });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { stdout } = await promisify(execFile)("cargo", ["test", "--offline", "--test", "delivery", "real_connections_accepts_and_deduplicates_when_configured", "--", "--ignored"], {
    cwd: new URL("../", import.meta.url),
    env: {
      ...process.env,
      CONNECTIONS_SDK_TEST_HOST: `http://127.0.0.1:${address.port}`,
      CONNECTIONS_SDK_TEST_WRITE_KEY: workspace.writeKey,
    },
  });
  assert.match(stdout, /1 passed; 0 failed/);
});
