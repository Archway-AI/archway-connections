import assert from "node:assert/strict";
import test from "node:test";
import { evaluateAlerts, notifierFromEnv } from "../src/alerts.ts";
import { runDueRetlSyncs } from "../src/retl/scheduler.ts";
import { runWorkerOnce } from "../src/worker.ts";
import { createTestApp, evt, fakeAdapter, seedWorkspace } from "./helpers.ts";

const hookName = (id: string) => "CONNECTIONS_WS_" + id.replaceAll("-", "_").toUpperCase() + "_ALERTS_SLACK_WEBHOOK_URL";

test("workspace owners receive one redacted opening and recovery while another tenant keeps delivering", async ctx => {
  let now = new Date("2026-12-06T10:00:00Z");
  const t = await createTestApp({ now: () => now, adapters: { fake_analytics: fakeAdapter("fake_analytics", "analytics") } });
  ctx.after(() => t.drop());
  const workspace = (slug: string) => seedWorkspace(t, {
    slug, scope: "analytics", destinations: [{ name: "private_label", type: "fake_analytics" }],
  });
  const limited = await workspace("limited");
  const stopped = await workspace("stopped");
  const healthy = await workspace("healthy");
  const deliveries = new Map<string, string[]>();
  const hooks = [limited, stopped, healthy].map(w => {
    const url = "https://hooks.example.test/" + w.slug;
    deliveries.set(url, []);
    return [hookName(w.workspaceId), url];
  });
  const capture: typeof fetch = async (url, options) => {
    const messages = deliveries.get(String(url));
    assert.ok(messages);
    messages.push(JSON.parse(String(options?.body)).text);
    return new Response("ok");
  };
  const deps = { ...t.deps, notifier: notifierFromEnv(Object.fromEntries(hooks), capture)! };
  const send = async (w: typeof healthy, id: string) => {
    const res = await t.call("POST", "/v1/track", { key: w.writeKey, body: evt({
      event_id: id, traits: { email: "private_person@example.test" }, occurred_at: now.toISOString(),
    }) });
    assert.equal(res.status, 202);
  };
  const enable = async (enabled: boolean) => {
    const path = "/admin/v1/workspaces/stopped/destinations/" + stopped.dests.private_label;
    assert.equal((await t.call("PATCH", path, { admin: true, body: { enabled } })).status, 200);
  };
  const sync = async (name: string, depends_on_sync_id?: string) => {
    const res = await t.call("POST", "/admin/v1/workspaces/stopped/retl/syncs", { admin: true, body: {
      name, enabled: true, driver: "postgres", connection_ref: "private_warehouse",
      query_sql: "SELECT user_id FROM private_people", primary_key_column: "user_id", column_mapping: { user_id: "user_id" },
      default_consent_scope: "analytics", schedule_minutes: 15, depends_on_sync_id,
    } });
    assert.equal(res.status, 201);
    return res.json.id as string;
  };
  const model = await sync("private_model");
  const child = await sync("private_consumer", model);
  let fail = true;
  const queried: string[] = [];
  const poll = () => runDueRetlSyncs(deps, { driver: { query: async sync => {
    queried.push(sync.id);
    if (fail) throw new Error("private_sql_error@example.test");
    return [];
  } } });
  const evaluate = async () => (await Promise.all([evaluateAlerts(deps), evaluateAlerts(deps)])).flat();
  const owner = (w: typeof healthy) => deliveries.get("https://hooks.example.test/" + w.slug)!;

  await send(limited, "private_limit_01");
  await send(stopped, "private_stop_01");
  await enable(false);
  t.vendor.respond = (_request, items) => fail && items[0]?.id === "private_limit_01"
    ? { status: 429, headers: { "retry-after": "120" } } : { status: 200 };
  assert.equal((await runWorkerOnce(deps)).retried, 1);
  const failure = await poll();
  assert.equal(failure.failed, 1);
  assert.equal(failure.blocked[0]?.sync_id, child);
  assert.deepEqual(queried, [model]);
  const opened = await evaluate();
  assert.deepEqual(opened.map(a => a.kind).sort(), ["delivery_throttled", "destination_stopped", "sync_failed"]);
  assert.ok(owner(limited)[0]?.includes(limited.dests.private_label!));
  assert.ok(owner(stopped).some(text => text.includes(model)));
  assert.ok(owner(stopped).some(text => text.includes(stopped.dests.private_label!)));
  for (let i = 0; i < 5; i++) {
    now = new Date(+now + 10_000);
    await send(healthy, "unrelated_0" + i);
    assert.equal((await runWorkerOnce(deps)).delivered, 1);
    assert.deepEqual(await evaluate(), []);
  }
  assert.equal(t.vendor.received.size, 5);
  assert.equal(t.vendor.requests.length, 6);

  fail = false;
  await enable(true);
  now = new Date(+now + 15 * 60_000);
  assert.equal((await runWorkerOnce(deps)).delivered, 2);
  assert.equal((await poll()).executed, 2);
  assert.equal((await poll()).executed, 0);
  assert.deepEqual(queried, [model, model, child]);
  const recovered = await evaluate();
  assert.equal(recovered.length, 3);
  assert.deepEqual(await evaluate(), []);
  assert.equal(owner(limited).length, 2);
  assert.equal(owner(stopped).length, 4);
  assert.deepEqual(owner(healthy), []);
  assert.ok(owner(limited).every(text => text.includes(limited.workspaceId)));
  assert.ok(owner(stopped).every(text => text.includes(stopped.workspaceId)));
  assert.equal([...deliveries.values()].flat().filter(s => s.includes("Recovered")).length, 3);
  assert.doesNotMatch(JSON.stringify([opened, recovered, ...deliveries.values()]), /private_|@|SELECT/);
  assert.equal(t.vendor.received.size, 7);
  assert.ok([...t.vendor.received.values()].every(count => count === 1));
  ctx.diagnostic("A 429, a disabled destination with backlog and a failed model produced three owner alerts, then three recoveries. Five unrelated events and both held events arrived once. No blocked child reads.");
});

test("unconfigured owners never fall back, failed notifications retry, and a new incident can reopen", async ctx => {
  let now = new Date("2026-12-06T12:00:00Z");
  const t = await createTestApp({ now: () => now, adapters: { fake_analytics: fakeAdapter("fake_analytics", "analytics") } });
  ctx.after(() => t.drop());
  const w = await seedWorkspace(t, {
    slug: "retries", scope: "analytics", destinations: [{ name: "private_label", type: "fake_analytics" }],
  });
  const enable = async (enabled: boolean) => {
    const path = "/admin/v1/workspaces/retries/destinations/" + w.dests.private_label;
    assert.equal((await t.call("PATCH", path, { admin: true, body: { enabled } })).status, 200);
  };
  const enqueueAndStop = async (id: string) => {
    assert.equal((await t.call("POST", "/v1/track", { key: w.writeKey, body: evt({ event_id: id, occurred_at: now.toISOString() }) })).status, 202);
    await enable(false);
  };
  const urls: string[] = [];
  let fail = false;
  const capture: typeof fetch = async url => {
    urls.push(String(url));
    return new Response(null, { status: fail ? 503 : 200 });
  };
  const env: Record<string, string> = {
    SLACK_WEBHOOK_URL: "https://hooks.example.test/shared",
    [hookName("00000000-0000-0000-0000-000000000001")]: "https://hooks.example.test/other",
  };
  const owner = "https://hooks.example.test/owner";
  const check = () => evaluateAlerts({ ...t.deps, notifier: notifierFromEnv(env, capture)! }, {
    lagSeconds: 7200, deadLetters: 1, cooldownMs: 60_000,
  });

  await enable(false);
  assert.deepEqual(await check(), [], "idle disabled destination");
  await enable(true);
  await enqueueAndStop("first_hold");
  assert.deepEqual(await check(), []);
  assert.deepEqual(urls, []);
  env[hookName(w.workspaceId)] = owner;
  fail = true;
  assert.deepEqual(await check(), []);
  fail = false;
  assert.equal((await check())[0]?.kind, "destination_stopped");
  now = new Date(+now + 3_600_000);
  assert.deepEqual(await check(), [], "same incident beyond cooldown");
  await enable(true);
  assert.deepEqual(await check(), [], "still queued");
  assert.equal((await runWorkerOnce(t.deps)).delivered, 1);
  fail = true;
  assert.deepEqual(await check(), []);
  fail = false;
  assert.match((await check())[0]!.message, /Recovered/);
  await enqueueAndStop("second_hold");
  assert.equal((await check())[0]?.kind, "destination_stopped");
  assert.deepEqual(urls, Array<string>(5).fill(owner));
});

test("workspace queue warnings omit destination names and preserve the owner route", async () => {
  const id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
  const posts: { url: string; body: string }[] = [];
  const owner = "https://hooks.example.test/owner";
  const notifier = notifierFromEnv({ [hookName(id)]: owner }, async (url, options) => {
    posts.push({ url: String(url), body: String(options?.body) });
    return new Response("ok");
  });
  assert.ok(notifier);
  await notifier.notify({
    workspaceId: id, destinationId: "d", kind: "lag", type: "fake_analytics", value: 1200,
    destination: "private_label", message: "private_label@example.test", at: new Date(),
  });
  assert.deepEqual(posts, [{ url: owner, body: JSON.stringify({ text: `[connections] Workspace ${id} destination d lag (1200)` }) }]);
});

test("one slow owner does not hold up another workspace's incident", async ctx => {
  const t = await createTestApp({ adapters: { fake_analytics: fakeAdapter("fake_analytics", "analytics") } });
  ctx.after(() => t.drop());
  const routes: Record<string, string> = {};
  for (const slug of ["north", "south"]) {
    const workspace = await seedWorkspace(t, {
      slug, scope: "analytics", destinations: [{ name: "warehouse", type: "fake_analytics" }],
    });
    routes[hookName(workspace.workspaceId)] = "https://hooks.example.test/" + slug;
    const res = await t.call("POST", "/v1/track", { key: workspace.writeKey, body: evt({ event_id: "backlog_" + slug }) });
    assert.equal(res.status, 202);
    const path = "/admin/v1/workspaces/" + slug + "/destinations/" + workspace.dests.warehouse;
    assert.equal((await t.call("PATCH", path, { admin: true, body: { enabled: false } })).status, 200);
  }
  const release = Promise.withResolvers<void>();
  const received = new Set<string>();
  let timeout: NodeJS.Timeout | undefined;
  const notifier = notifierFromEnv(routes, async url => {
    received.add(String(url));
    timeout ??= setTimeout(() => release.reject(new Error("Second owner never reached")), 5000);
    if (received.size === 2) release.resolve();
    await release.promise;
    return new Response("ok");
  })!;
  try {
    const sent = await evaluateAlerts({ ...t.deps, notifier });
    assert.equal(sent.length, 2);
    assert.deepEqual(received, new Set(Object.values(routes)));
  } finally {
    clearTimeout(timeout);
  }
});
