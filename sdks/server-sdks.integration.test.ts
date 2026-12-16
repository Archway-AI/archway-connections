import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { createRequire } from "node:module";
import { test } from "node:test";
import { promisify } from "node:util";
import { signWebhookBody, verifyWebhookSignature } from "../packages/spec/src/index.ts";
import { createTestApp, seedWorkspace } from "../packages/server/test/helpers.ts";

const execFileAsync = promisify(execFile);

test("Rust, Python, and Go server SDKs deliver orders, screen, alias, consent, and deduplicate against live Connections", async (t) => {
  const fixture = await createTestApp();
  t.after(() => fixture.drop());
  const workspace = await seedWorkspace(fixture, { scope: "marketing" });
  const requireServer = createRequire(new URL("../packages/server/package.json", import.meta.url));
  const { serve } = requireServer("@hono/node-server");
  const server = serve({ fetch: fixture.app.fetch, hostname: "127.0.0.1", port: 0 });
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");

  const sharedEnv = {
    ...process.env,
    CONNECTIONS_SDK_TEST_HOST: `http://127.0.0.1:${address.port}`,
    CONNECTIONS_SDK_TEST_WRITE_KEY: workspace.writeKey,
  };

  const rustOut = await execFileAsync(
    "cargo",
    ["test", "--locked", "--test", "delivery", "real_connections_accepts_and_deduplicates_when_configured", "--", "--ignored"],
    { cwd: new URL("../crates/archway-connections-sdk/", import.meta.url), env: sharedEnv },
  );
  assert.match(rustOut.stdout, /1 passed; 0 failed/);

  const pyOut = await execFileAsync(
    "python3",
    ["-B", "-m", "unittest", "-v", "tests.test_client.DeliveryTests.test_real_connections_loopback_when_configured"],
    { cwd: new URL("../sdks/python/", import.meta.url), env: sharedEnv },
  );
  assert.match(pyOut.stderr, /Ran 1 test[\s\S]*OK/);

  const goOut = await execFileAsync(
    "go",
    ["test", "-v", "-run", "TestRealConnectionsLoopbackWhenConfigured", "./..."],
    { cwd: new URL("../sdks/go/", import.meta.url), env: sharedEnv },
  );
  assert.match(goOut.stdout, /PASS: TestRealConnectionsLoopbackWhenConfigured/);

  const body = JSON.stringify({ event_id: "purchase_cross_sdk_1", value_minor: 4995 });
  const secret = "whsec_cross_sdk_interop_secret";
  const ts = 1765900000;
  const specSig = signWebhookBody(body, secret, ts);
  assert.equal(verifyWebhookSignature(body, specSig, secret, { nowSec: ts + 10 }).ok, true);

  const webhookEnv = {
    ...process.env,
    CONNECTIONS_WEBHOOK_TEST_BODY: body,
    CONNECTIONS_WEBHOOK_TEST_SECRET: secret,
    CONNECTIONS_WEBHOOK_TEST_TS: String(ts),
    CONNECTIONS_WEBHOOK_TEST_SIG: specSig,
  };

  const rustWebhook = await execFileAsync(
    "cargo",
    ["test", "--locked", "--test", "delivery", "cross_sdk_webhook_matches_spec_when_configured", "--", "--ignored"],
    { cwd: new URL("../crates/archway-connections-sdk/", import.meta.url), env: webhookEnv },
  );
  assert.match(rustWebhook.stdout, /1 passed; 0 failed/);

  const goWebhook = await execFileAsync(
    "go",
    ["test", "-v", "-run", "TestCrossSDKWebhookMatchesSpecWhenConfigured", "./..."],
    { cwd: new URL("../sdks/go/", import.meta.url), env: webhookEnv },
  );
  assert.match(goWebhook.stdout, /PASS: TestCrossSDKWebhookMatchesSpecWhenConfigured/);

  const pyVerify = await execFileAsync(
    "python3",
    [
      "-B",
      "-c",
      `import sys; from archway_connections import sign_webhook_body, verify_webhook_signature; ` +
        `assert sign_webhook_body(sys.argv[1], sys.argv[2], int(sys.argv[3])) == sys.argv[4]; ` +
        `assert verify_webhook_signature(sys.argv[1], sys.argv[4], sys.argv[2], now_sec=int(sys.argv[3])+10).ok`,
      body,
      secret,
      String(ts),
      specSig,
    ],
    { cwd: new URL("../sdks/python/", import.meta.url) },
  );
  assert.equal(pyVerify.stderr, "");
});
