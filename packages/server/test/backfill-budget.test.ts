import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chRows } from "@archwayai/connections-destinations";
import { createTestClickHouse, SKIP_MESSAGE } from "@archwayai/connections-destinations/clickhouse/testing";
import { backfillEvents } from "../src/sinks/backfill.ts";
import { createTestApp, evt, seedWorkspace } from "./helpers.ts";

const command = fileURLToPath(new URL("../src/sinks/backfill-main.ts", import.meta.url));

test("estimate and pause ClickHouse backfill before the next insert, then resume within the selected range", async t => {
  const app = await createTestApp();
  t.after(() => app.drop());
  const { workspaceId, writeKey } = await seedWorkspace(app, { scope: "analytics" });
  const track = async (id: string, over: Record<string, unknown> = {}) => {
    const response = await app.call("POST", "/v1/track", {
      key: writeKey, body: evt({ event_id: id, identity: { instance_id: id }, consent: { scope: "analytics" }, ...over }),
    });
    assert.equal(response.status, 202);
  };
  const url = "http://127.0.0.1:1";
  const prior = process.env.CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS;
  process.env.CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS = url;
  t.after(() => {
    if (prior === undefined) delete process.env.CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS;
    else process.env.CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS = prior;
  });
  const requests: { ids: string[]; token: string | null; bytes: number }[] = [];
  let respond = 200;
  const target = { url, fetch: (async (input, init) => {
    const body = String(init?.body);
    if (body.startsWith("WITH [")) {
      const rows = body.slice(6, body.indexOf("]")).split(",").length;
      return Response.json({ rows, data: Array.from({ length: rows }, (_, i) => ({ seq: i + 1, version: "0" })) });
    }
    requests.push({
      ids: body.split("\n").map(line => JSON.parse(line).event_id),
      token: new URL(String(input)).searchParams.get("insert_deduplication_token"),
      bytes: Buffer.byteLength(body),
    });
    return new Response("", { status: respond });
  }) as typeof fetch };
  const run = (options: Parameters<typeof backfillEvents>[2]) => backfillEvents(app.runtimeDb, target, { workspaceId, ...options });
  const empty = await run({ estimate: true });
  assert.deepEqual([empty.eligible, empty.estimatedPayloadBytes, empty.resume], [0, 0, null]);
  await track("event_one");
  await track("event_one");
  await track("event_opted_out", { integrations: { All: false } });
  await track("event_two");
  await track("event_three");
  const preview = await run({ estimate: true });
  assert.deepEqual([preview.read, preview.eligible, preview.sent, preview.skippedIntegration, preview.attemptedRows], [4, 3, 0, 1, 0]);
  assert.equal(preview.providerCost, null);
  assert.ok(preview.resume);
  const cli = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, [command, "--", "--workspace", workspaceId, ...args], {
      env: { PATH: process.env.PATH, DATABASE_URL: app.runtimeUrl, CLICKHOUSE_URL: url },
    });
    return JSON.parse(stdout.trim().split("\n").at(-1)!);
  };
  const report = await cli("--estimate");
  assert.deepEqual([report.status, report.eligible, report.resume], ["estimated", 3, preview.resume]);
  await track("later_event");
  const zero = await cli("--max-rows", "0", "--resume", preview.resume);
  assert.deepEqual([zero.status, zero.sent, zero.attemptedRows, zero.resume], ["paused", 0, 0, preview.resume]);
  await assert.rejects(cli("--max-rows", "0", "--max-rows", "2"), /duplicate --max-rows/);
  await assert.rejects(run({ workspaceId: undefined, maxRows: 1 }), /workspace/);
  await assert.rejects(run({ maxRows: 1, estimate: true }), /estimate/);
  await assert.rejects(run({ resume: preview.resume }), /maxRows/);
  await assert.rejects(run({ resume: preview.resume, maxRows: 1, table: "other" }), /checkpoint/);
  await assert.rejects(run({ resume: preview.resume, maxRows: 1, from: new Date(0) }), /checkpoint/);
  await assert.rejects(run({ resume: preview.resume, maxRows: 1, workspaceId: "11111111-2222-4333-8444-555555555555" }), /checkpoint/);
  for (const changed of [{ database: "another_db" }, { url: "http://127.0.0.1:2" }]) {
    await assert.rejects(backfillEvents(app.runtimeDb, { ...target, ...changed }, {
      workspaceId, resume: preview.resume, maxRows: 1,
    }), /checkpoint/);
  }
  await assert.rejects(run({ estimate: true, resendConfirmed: true }), /maxRows/);
  await assert.rejects(run({ maxRows: -1 }), /maxRows/);
  await assert.rejects(run({ batchSize: 0 }), /batchSize/);
  assert.equal(requests.length, 0);

  const first = await run({ maxRows: 1, resume: preview.resume });
  assert.deepEqual([first.status, first.sent, first.attemptedRows], ["paused", 1, 1]);
  assert.ok(first.resume);
  assert.deepEqual(requests[0]?.ids, ["event_one"]);
  const attempted: Record<string, unknown>[] = [];
  respond = 503;
  await assert.rejects(run({ maxRows: 2, resume: first.resume, log: line => attempted.push(line) }), /HTTP 503/);
  const failure = attempted.find(line => line.msg === "backfill attempt");
  assert.deepEqual([failure?.attemptedRows, failure?.resume], [2, first.resume]);
  respond = 200;
  const last = await run({ maxRows: 2, resume: first.resume });
  assert.deepEqual([last.status, last.sent, last.attemptedRows, last.resume], ["complete", 2, 2, null]);
  assert.equal(requests.length, 3);
  assert.deepEqual(requests[1]?.ids, ["event_two", "event_three"]);
  assert.ok(requests[1]?.token);
  assert.deepEqual(requests[1], requests[2]);
  assert.equal(preview.estimatedPayloadBytes, requests[0]!.bytes + requests[2]!.bytes + 1);
  await track("withdrawal", { identity: { instance_id: "event_two" }, occurred_at: "2026-12-07T10:00:00Z", consent: { scope: "denied" } });
  const changed = await run({ maxRows: 2, resume: first.resume });
  assert.deepEqual([changed.sent, changed.skippedConsent], [1, 1]);
  assert.deepEqual(requests.at(-1)?.ids, ["event_three"]);
});

test("backfill CLI counts an explicit resend again while ClickHouse keeps one copy", async t => {
  const ch = await createTestClickHouse();
  if (!ch) return t.skip(SKIP_MESSAGE);
  t.after(() => ch.drop());
  const app = await createTestApp();
  t.after(() => app.drop());
  const { workspaceId, writeKey } = await seedWorkspace(app, { scope: "analytics" });
  for (const event_id of ["event_duplicate", "event_duplicate", "event_second", "event_third"]) {
    const response = await app.call("POST", "/v1/track", { key: writeKey, body: evt({ event_id }) });
    assert.equal(response.status, 202);
  }
  const count = async () => Number((await chRows(ch.target, "SELECT count() FROM events"))[0]![0]);
  const cli = async (...args: string[]) => {
    const { stdout } = await promisify(execFile)(process.execPath, [command, "--workspace", workspaceId, "--batch", "1", ...args], {
      env: {
        PATH: process.env.PATH, DATABASE_URL: app.runtimeUrl, CLICKHOUSE_URL: ch.target.url,
        CLICKHOUSE_DATABASE: ch.database, CLICKHOUSE_USER: ch.target.user, CLICKHOUSE_PASSWORD: ch.target.password,
      },
    });
    return JSON.parse(stdout.trim().split("\n").at(-1)!);
  };
  const estimate = await cli("--estimate");
  assert.equal(estimate.eligible, 3);
  assert.equal(await count(), 0);
  const first = await cli("--max-rows", "1", "--resume", estimate.resume);
  assert.equal(first.status, "paused");
  assert.equal(await count(), 1);
  const retry = await cli("--max-rows", "1", "--resume", estimate.resume, "--resend-confirmed");
  assert.equal(retry.attemptedRows, 1);
  assert.equal(retry.resume, first.resume);
  assert.equal(await count(), 1);
  const final = await cli("--max-rows", "2", "--resume", retry.resume);
  assert.deepEqual([final.status, final.sent, final.batches, final.resume], ["complete", 2, 2, null]);
  assert.equal(await count(), 3);
});
