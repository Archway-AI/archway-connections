import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { batchToken, chQuery, chRows, clickhouseAdapter, rowVersion } from "@archwayai/connections-destinations";
import type { EventsRow } from "@archwayai/connections-destinations";
import { createTestClickHouse, SKIP_MESSAGE } from "@archwayai/connections-destinations/clickhouse/testing";
import { backfillEvents } from "../src/sinks/backfill.ts";
import { drain } from "../src/worker.ts";
import { createTestApp, evt, fixtureCredentials, seedWorkspace } from "./helpers.ts";

const command = fileURLToPath(new URL("../src/sinks/backfill-main.ts", import.meta.url));

test("restart a partially committed ClickHouse page while live traffic and withdrawals continue", async t => {
  const ch = await createTestClickHouse();
  if (!ch) return t.skip(SKIP_MESSAGE);
  t.after(() => ch.drop());
  const { target, database } = ch;
  const credentials = fixtureCredentials({ CONNECTIONS_CLICKHOUSE_USER: target.user, CONNECTIONS_CLICKHOUSE_PASSWORD: target.password });
  const app = await createTestApp({ adapters: { clickhouse: clickhouseAdapter }, credentials, fetch });
  t.after(() => app.drop());
  const workspace = await seedWorkspace(app, { scope: "analytics" });
  const other = await seedWorkspace(app, { slug: "other", scope: "analytics" });
  const track = async (event_id: string, over: Record<string, unknown> = {}, key = workspace.writeKey) => {
    const result = await app.call("POST", "/v1/track", {
      key, body: evt({ event_id, identity: { instance_id: event_id }, consent: { scope: "analytics" }, ...over }),
    });
    assert.equal(result.status, 202);
  };
  const ids = ["older_one", "older_two", "older_three", "older_four", "later_withdrawn", "older_five"];
  for (const id of ids) await track(id);
  await track("no_clickhouse", { integrations: { ClickHouse: false } });
  await track("older_three", {}, other.writeKey);
  await backfillEvents(app.runtimeDb, target, { workspaceId: other.workspaceId });
  const attached = await app.call("POST", `/admin/v1/workspaces/${workspace.slug}/destinations`, {
    admin: true, body: { type: "clickhouse", name: "live", enabled: true, config: { url: target.url, database } },
  });
  assert.equal(attached.status, 201);

  const inserts: string[][] = [];
  const readColumns: string[][] = [];
  const pending = Promise.withResolvers<void>();
  const proxy = createServer(async (req, res) => {
    try {
      let body = "";
      for await (const chunk of req.setEncoding("utf8")) body += chunk;
      const endpoint = new URL(target.url);
      endpoint.search = new URL(req.url!, endpoint).search;
      if (endpoint.searchParams.get("query")?.startsWith("INSERT INTO")) {
        const rows = body.split("\n");
        inserts.push(rows.map(row => JSON.parse(row).event_id));
        if (inserts.length === 1) {
          await chQuery(target, "INSERT INTO events FORMAT JSONEachRow", { data: rows.slice(0, 2).join("\n") });
          pending.resolve();
          return;
        }
      }
      const headers = new Headers();
      for (const name of ["x-clickhouse-user", "x-clickhouse-key"]) {
        const value = req.headers[name];
        if (typeof value === "string") headers.set(name, value);
      }
      const response = await fetch(endpoint, { method: "POST", headers, body, redirect: "error" });
      const text = await response.text();
      if (response.ok && body.startsWith("WITH [")) {
        const columns: { name: string }[] = JSON.parse(text).meta;
        readColumns.push(columns.map(column => column.name));
      }
      res.writeHead(response.status).end(text);
    } catch {
      pending.reject(new Error("local ClickHouse proxy failed"));
      res.writeHead(500).end();
    }
  }).listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => { proxy.closeAllConnections(); proxy.close(); });
  const socket = proxy.address();
  assert.ok(socket && typeof socket !== "string");
  const run = async (args: string[], signal?: AbortSignal): Promise<Record<string, unknown>[]> => {
    const child = spawn(process.execPath, [command, "--workspace", workspace.workspaceId, "--max-rows", "10", ...args], {
      timeout: 30_000, env: {
        PATH: process.env.PATH, DATABASE_URL: app.runtimeUrl, CLICKHOUSE_URL: `http://127.0.0.1:${socket.port}`,
        CLICKHOUSE_DATABASE: database, CLICKHOUSE_USER: target.user, CLICKHOUSE_PASSWORD: target.password,
      },
    });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", chunk => { stdout += chunk; });
    child.stderr.resume();
    signal?.addEventListener("abort", () => { child.kill(); }, { once: true });
    const [code, killed] = await once(child, "close");
    if (signal?.aborted) assert.equal(killed, "SIGTERM");
    else assert.equal(code, 0, "backfill command failed");
    return stdout.trim().split("\n").map(line => JSON.parse(line));
  };
  const controller = new AbortController();
  const first = run(["--batch", "4"], controller.signal);
  try {
    await Promise.race([pending.promise, first.then(() => assert.fail("expected an interrupted page"))]);
    assert.deepEqual(inserts[0], ids.slice(0, 4));
    await track("live_event");
    await track("withdrawal", { identity: { instance_id: "later_withdrawn" }, occurred_at: "2026-12-07T12:00:00Z", consent: { scope: "denied" } });
    assert.equal((await drain(app.deps)).delivered, 1);
  } finally {
    controller.abort();
  }
  const checkpoint = (await first).find(line => line.msg === "backfill attempt")?.resume;
  assert.equal(typeof checkpoint, "string");
  const resume = ["--batch", "3", "--resume", String(checkpoint)];
  const last = (await run(resume)).at(-1)!;
  assert.deepEqual(inserts.slice(1).flat(), ["older_three", "older_four", "older_five"]);
  assert.deepEqual([last.status, last.attemptedRows, last.skippedConfirmed, last.skippedConsent, last.skippedIntegration],
    ["complete", 3, 2, 1, 1]);
  const repeat = (await run(resume)).at(-1)!;
  assert.deepEqual([repeat.attemptedRows, repeat.skippedConfirmed], [0, 5]);
  assert.equal(inserts.length, 3);
  assert.ok(readColumns.length > 0);
  for (const columns of readColumns) assert.deepEqual(columns, ["seq", "version"]);
  const stored = await chRows(target, "SELECT workspace_id, event_id FROM events ORDER BY event_id");
  assert.deepEqual(stored.filter(([ws]) => ws === workspace.workspaceId).map(([, id]) => id),
    ["live_event", "older_five", "older_four", "older_one", "older_three", "older_two"]);
  assert.deepEqual(stored.filter(([ws]) => ws === other.workspaceId), [[other.workspaceId, "older_three"]]);
  t.diagnostic("Stopped a CLI process with 2 of 4 rows committed and one concurrent live delivery. Restart sent 3 missing rows. Repeating the same cursor sent none. Withdrawal, opt-out and a separate workspace were respected.");
});

test("a partial or invalid confirmation never authorizes insertion and a late withdrawal still wins", async t => {
  const app = await createTestApp();
  t.after(() => app.drop());
  const { workspaceId, writeKey } = await seedWorkspace(app, { scope: "analytics" });
  const track = async (event_id: string, subject = event_id, scope = "analytics") => {
    const response = await app.call("POST", "/v1/track", {
      key: writeKey, body: evt({ event_id, identity: { instance_id: subject }, consent: { scope },
        occurred_at: scope === "denied" ? "2026-12-08T00:00:00Z" : "2026-12-07T00:00:00Z" }),
    });
    assert.equal(response.status, 202);
  };
  await track("fixture_first");
  await track("fixture_second");
  await track("fixture_denied", "fixture_denied", "denied");
  const url = "http://127.0.0.1:1";
  const prior = process.env.CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS;
  process.env.CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS = url;
  t.after(() => {
    if (prior === undefined) delete process.env.CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS;
    else process.env.CONNECTIONS_CLICKHOUSE_ALLOWED_ORIGINS = prior;
  });
  const inserts: string[] = [];
  const run = (read: () => Promise<Response>, origin = url) => backfillEvents(app.runtimeDb, {
    url: origin, fetch: async (input, init) => {
      if (new URL(String(input)).searchParams.has("query")) {
        inserts.push(String(init?.body));
        return new Response("");
      }
      assert.doesNotMatch(String(init?.body), /fixture_denied/);
      return read();
    },
  }, { workspaceId, maxRows: 2 });
  const row = { seq: 1, version: "0" };
  for (const response of [
    new Response("provider message with private values", { status: 500 }),
    new Response('{"rows":2,"data":['),
    Response.json({ rows: 1, data: [row] }),
    Response.json({ rows: 2, data: [row, row] }),
    Response.json({ rows: 2, data: [row, { seq: 2, version: "0" }], exception: "private failure" }),
    Response.json({ rows: 2, data: [row, { seq: 2, version: "bad" }] }),
  ]) {
    await assert.rejects(run(async () => response), { message: "ClickHouse backfill confirmation unavailable or incomplete. No insert attempted for this page." });
  }
  await assert.rejects(run(async () => assert.fail("unapproved sink queried"), "http://127.0.0.1:2"), /not allowed/);
  assert.equal(inserts.length, 0);
  const result = await run(async () => {
    await track("fixture_revoke", "fixture_first", "denied");
    return Response.json({ rows: 2, data: [row, { seq: 2, version: "1" }] });
  });
  assert.equal(result.skippedConsent, 2);
  assert.deepEqual(inserts.map(line => JSON.parse(line).event_id), ["fixture_second"]);
});

test("a newer event from a second source survives a bounded replay with the same event ID and trust", async t => {
  const ch = await createTestClickHouse();
  if (!ch) return t.skip(SKIP_MESSAGE);
  t.after(() => ch.drop());
  let now = new Date("2026-12-07T10:00:00Z");
  const app = await createTestApp({ now: () => now });
  t.after(() => app.drop());
  const { workspaceId, writeKey, slug } = await seedWorkspace(app, { scope: "analytics" });
  const other = await app.call("POST", `/admin/v1/workspaces/${slug}/sources`, {
    admin: true, body: { kind: "http", name: "second", default_consent_scope: "analytics" },
  });
  assert.equal(other.status, 201);
  const track = async (key: string) => {
    const response = await app.call("POST", "/v1/track", {
      key, body: evt({ event_id: "two_sources", occurred_at: now.toISOString(), consent: { scope: "analytics" } }),
    });
    assert.equal(response.status, 202);
  };
  const inserts: { token: string; row: EventsRow }[] = [];
  const target = { ...ch.target, fetch: (async (input, init) => {
    const token = new URL(String(input)).searchParams.get("insert_deduplication_token");
    if (token) inserts.push({ token, row: JSON.parse(String(init?.body)) });
    return fetch(input, init);
  }) as typeof fetch };
  const bounded = { workspaceId, maxRows: 2 };
  await track(writeKey);
  assert.equal((await backfillEvents(app.runtimeDb, target, bounded)).sent, 1);

  const second = new Date("2026-12-07T11:00:00Z");
  now = second;
  await track(other.json.write_key);
  const replay = await backfillEvents(app.runtimeDb, target, bounded);
  assert.deepEqual([replay.sent, replay.skippedConfirmed], [1, 1]);
  const [older, newer] = inserts;
  assert.ok(older && newer);
  assert.equal(newer.row.trust, older.row.trust);
  const version = rowVersion(older.row.trust, second);
  assert.equal(newer.row.version, version);
  assert.deepEqual(await chRows(target, "SELECT event_id, version FROM events FINAL"), [["two_sources", String(version)]]);
  assert.notEqual(newer.token, older.token);
  assert.equal((await backfillEvents(app.runtimeDb, target, bounded)).skippedConfirmed, 2);

  now = new Date("2026-12-08T10:00:00Z");
  await backfillEvents(app.runtimeDb, target, { ...bounded, from: second, resendConfirmed: true });
  assert.equal(inserts[2]!.row.version, version);
  assert.equal(inserts[2]!.token, newer.token);
  assert.equal((await chRows(target, "SELECT count() FROM events WHERE version = " + version))[0]![0], "1");
  await backfillEvents(app.runtimeDb, target, { workspaceId, from: second });
  assert.equal(inserts[3]!.token, batchToken([newer.row]));
  t.diagnostic("ClickHouse FINAL returned the second source's version. A later retry kept its stored timestamp and token. Unbounded replay kept its existing token.");
});
