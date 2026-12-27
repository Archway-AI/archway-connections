// Run separately from the HTTP server so cancellation must travel through the database.
import assert from "node:assert/strict";
import { once } from "node:events";
import { klaviyoAdapter } from "@archwayai/connections-destinations";
import { createDb } from "../packages/server/src/db/client.ts";
import { RetlCancelled, runRetlSync } from "../packages/server/src/retl/runner.ts";
import { SECRET_KEY } from "../packages/server/test/helpers.ts";

assert.ok(process.connected);
const [{ runtime, warehouse, workspaceId, syncId }] = await once(process, "message");
for (const connection of [runtime, warehouse]) {
  const url = new URL(connection);
  assert.ok(["postgresql:", "postgres:"].includes(url.protocol) && url.hostname === "127.0.0.1" && !url.search);
  assert.match(url.pathname, /^\/connections_test_[0-9a-f]{10}$/);
}
const { db, pool } = createDb(runtime);
try {
  const deps = {
    db, pool, secretKey: SECRET_KEY, adapters: { klaviyo: klaviyoAdapter },
    credentials: {
      async get(request) {
        assert.equal(request.workspaceId, workspaceId);
        assert.equal(request.destinationId, syncId);
        assert.equal(request.type, "retl_postgres");
        assert.equal(request.ref, "test_warehouse");
        return { url: warehouse };
      },
    },
    fetch: () => assert.fail("No HTTP expected in a PostgreSQL read"),
  };
  await assert.rejects(runRetlSync(deps, syncId, { workspaceId, testProfileOnly: true }), RetlCancelled);
} finally {
  await pool.end();
  process.disconnect();
}
