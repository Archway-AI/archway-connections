import assert from "node:assert/strict";
import { ga4Adapter } from "@archwayai/connections-destinations";
import { createDb } from "../../src/db/client.ts";
import { runWorkerOnce } from "../../src/worker.ts";
import { fixtureCredentials } from "../helpers.ts";

assert.ok(process.send && process.env.TEST_RUNTIME_URL && process.env.TEST_CLOCK && process.env.TEST_APP_KEY);
const clock = new Date(process.env.TEST_CLOCK);
const { db, pool } = createDb(process.env.TEST_RUNTIME_URL);
try {
  await runWorkerOnce({
    db, pool, now: () => clock, secretKey: process.env.TEST_APP_KEY,
    adapters: { ga4: ga4Adapter },
    credentials: fixtureCredentials({ CONNECTIONS_SHOP_GA4_API_SECRET: "local-fixture" }),
    fetch: async (input, init) => {
      const endpoint = new URL(input instanceof Request ? input.url : String(input));
      process.send!({ method: init?.method, endpoint: endpoint.origin + endpoint.pathname, body: init?.body });
      // The receiver lives in the parent process and never acknowledges this request.
      return new Promise<Response>(() => {});
    },
  });
} finally {
  await pool.end();
}
