import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";
import { it, type TestContext } from "node:test";
import { ConnectionsAdminClient, ConnectionsMcpServer, runCli } from "@archwayai/connections-mcp";
import { sql } from "drizzle-orm";
import { ADMIN_KEY, createTestApp, seedWorkspace } from "./helpers.ts";

const list = { schemaVersion: "archway.list/1", list: { name: "Preview", description: "Early access" } };
const segment = {
  schemaVersion: "archway.segment/1",
  segment: {
    name: "Repeat buyers", holdoutPct: 5, holdoutSalt: "cohort",
    ir: {
      version: "audience-ir/1", parentModel: "customers",
      root: { kind: "group", op: "and", children: [
        { kind: "event", eventName: "purchase", quantifier: { op: ">=", value: 2 }, window: { kind: "last_days", days: 30 } },
      ] },
    },
  },
};
const journey = {
  schemaVersion: "archway.journey/1",
  journey: {
    name: "Welcome",
    graph: {
      entryNodeId: "entry",
      nodes: [{ id: "entry", type: "entry", triggerKind: "event", eventName: "signup", next: null }],
      exitRules: [],
    },
  },
};

async function setup(ctx: TestContext, cdpEnabled = true) {
  const t = await createTestApp({ cdpEnabled });
  ctx.after(() => t.drop());
  const a = await seedWorkspace(t, { slug: "alpha" });
  const b = await seedWorkspace(t, { slug: "beta" });
  const request = (ws: string, path: string, body?: unknown) =>
    t.call(body === undefined ? "GET" : "POST", `/admin/v1/workspaces/${ws}/${path}`, { admin: true, body });
  const ok = async (ws: string, path: string, body?: unknown) => {
    const res = await request(ws, path, body);
    assert.equal(res.status, 200, res.text);
    return res.json;
  };
  return { ...t, a, b, request, ok };
}

it("workspace config upserts metadata without including, replacing or pruning static memberships", async ctx => {
  const { ok, a, deps } = await setup(ctx);
  const config = { schemaVersion: "archway.connections.config/1", cdp: { lists: [list.list, { name: "Keep" }] } };
  const before = await ok("alpha", "config");
  const preview = await ok("alpha", "config/apply", { config, dry_run: true });
  assert.equal(preview.result.diff.changes.filter((x: { section: string }) => x.section === "cdp.lists").length, 2);
  assert.deepEqual(await ok("alpha", "config"), before);
  const applied = await ok("alpha", "config/apply", { config });
  assert.equal(applied.result.appliedCounts.cdpLists, 2);
  const lists = await ok("alpha", "cdp/lists");
  const id = lists.lists.find((l: { name: string }) => l.name === "Preview").list_id;
  const profile = randomUUID();
  await deps.db.execute(sql`INSERT INTO cdp_profiles (workspace_id,profile_id) VALUES (${a.workspaceId},${profile})`);
  await ok("alpha", `cdp/lists/${id}/members/add`, { profile_ids: [profile] });
  const exported = await ok("alpha", "config");
  assert.equal(exported.digest, applied.result.afterDigest);
  assert.deepEqual(exported.config.cdp.lists, [{ name: "Keep", description: null }, list.list]);
  assert.ok(!JSON.stringify(exported).includes(profile));
  const next = { ...config, cdp: { lists: [{ ...list.list, description: "Revised" }] } };
  assert.equal((await ok("alpha", "config/apply", next)).result.appliedCounts.cdpLists, 1);
  assert.equal((await ok("alpha", "config/apply", next)).result.appliedCounts.cdpLists, 0);
  await ok("alpha", "config/apply", { ...config, cdp: {} });
  assert.equal((await ok("alpha", "cdp/lists")).lists.length, 2);
  assert.deepEqual((await ok("alpha", `cdp/lists/${id}/resolve`, {})).profile_ids, [profile]);
  const file = await ok("alpha", `cdp/lists/${id}/export`);
  assert.deepEqual(file.asset.list, next.cdp.lists[0]);
  assert.equal((await ok("alpha", "cdp/lists/import", { asset: list })).id, id);
  assert.deepEqual((await ok("alpha", `cdp/lists/${id}/resolve`, {})).profile_ids, [profile]);
  const target = await ok("beta", "cdp/lists/import", file);
  assert.deepEqual((await ok("beta", `cdp/lists/${target.id}/resolve`, {})).profile_ids, []);
});

for (const [resource, asset] of [["lists", list], ["segments", segment], ["journeys", journey]] as const) {
  it(`${resource} import is scoped, previewable, repeatable and portable across workspaces`, async ctx => {
    const { ok, request, call, a } = await setup(ctx);
    const path = `cdp/${resource}/import`;
    const preview = await ok("alpha", path, { asset, dry_run: true });
    assert.deepEqual([preview.action, preview.applied, preview.id], ["create", false, null]);
    const first = await ok("alpha", path, asset);
    assert.equal(first.action, "create");
    assert.equal(first.digest, preview.digest);
    assert.equal(first.applied, true);
    const exportPath = `cdp/${resource}/${first.id}/export`;
    const file = await ok("alpha", exportPath);
    assert.deepEqual(file, { asset, digest: first.digest });
    assert.match(file.digest, /^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(file).includes(a.workspaceId));
    assert.equal((await request("beta", exportPath)).status, 404);
    assert.equal((await request("beta", `cdp/${resource}/bad/export`)).status, 400);
    assert.equal((await call("GET", `/admin/v1/workspaces/alpha/${exportPath}`)).status, 401);
    assert.equal((await request("beta", path, { ...file, digest: "0".repeat(64) })).status, 409);
    const copy = await ok("beta", path, file);
    assert.equal(copy.action, "create");
    assert.notEqual(copy.id, first.id);
    assert.deepEqual(await ok("beta", `cdp/${resource}/${copy.id}/export`), file);
    const replay = await ok("beta", path, file);
    assert.equal(replay.action, "unchanged");
    assert.equal(replay.id, copy.id);
  });
}

it("rejects metadata-only violations, incorrect asset kinds, broken graphs and secrets without reflecting them", async ctx => {
  const { request, ok, deps, a } = await setup(ctx);
  const marker = "private-fixture-value";
  for (const [path, body] of [
    ["lists", { ...list, list: { ...list.list, members: [randomUUID()] } }],
    ["segments", { ...segment, segment: { ...segment.segment, ir: {} } }],
    ["segments", { asset: list }],
    ["lists", { asset: list, dry_run: "true" }],
    ["lists", { asset: list, dryRun: true }],
    ["journeys", { ...journey, journey: { ...journey.journey, graph: { ...journey.journey.graph, entryNodeId: "missing" } } }],
    ["journeys", { ...journey, journey: { ...journey.journey, graph: { ...journey.journey.graph, password: marker } } }],
  ] as const) {
    const bad = await request("alpha", `cdp/${path}/import`, body);
    assert.equal(bad.status, 400);
    assert.ok(!bad.text.includes(marker));
  }
  const saved = await ok("alpha", "cdp/journeys/import", journey);
  await deps.db.execute(sql`
    UPDATE journey_versions SET graph_json = graph_json || jsonb_build_object('apiKey', ${marker}::text)
    WHERE workspace_id = ${a.workspaceId} AND journey_id = ${saved.id}
  `);
  const blocked = await request("alpha", `cdp/journeys/${saved.id}/export`);
  assert.equal(blocked.status, 409);
  assert.ok(!blocked.text.includes(marker));
  assert.equal((await ok("alpha", "cdp/lists/import", list)).action, "create");
});

it("serializes concurrent journey imports, preserves the active graph and never starts a run", async ctx => {
  const { ok, deps, a } = await setup(ctx);
  const save = (asset: unknown) => ok("alpha", "cdp/journeys/import", { asset });
  const created = await Promise.all([save(journey), save(journey)]);
  assert.deepEqual(created.map(r => r.action).sort(), ["create", "unchanged"]);
  const id = created[0].id;
  const active = await deps.db.execute(sql`
    UPDATE journeys SET status = 'active' WHERE workspace_id = ${a.workspaceId} AND journey_id = ${id} RETURNING active_version_id
  `);
  const revised = { ...journey, journey: { ...journey.journey, graph: {
    ...journey.journey.graph, nodes: [{ ...journey.journey.graph.nodes[0], eventName: "registered" }],
  } } };
  assert.equal((await save(revised)).action, "update");
  assert.equal((await save(revised)).action, "unchanged");
  assert.deepEqual((await ok("alpha", `cdp/journeys/${id}/export`)).asset, revised);
  const state = await deps.db.execute(sql`
    SELECT j.active_version_id, j.status, v.version_num, v.published_at IS NULL AS unpublished,
      (SELECT count(*)::int FROM journey_runs WHERE workspace_id = j.workspace_id) AS runs
    FROM journeys j JOIN journey_versions v USING (workspace_id, journey_id)
    WHERE j.workspace_id = ${a.workspaceId} AND j.journey_id = ${id} ORDER BY v.version_num
  `);
  assert.deepEqual(state.rows, [1, 2].map(version_num => ({
    ...active.rows[0], status: "active", version_num, unpublished: version_num === 2, runs: 0,
  })));
});

it("keeps portable CDP routes and tables out of routing-only installations", async ctx => {
  const { request, deps } = await setup(ctx, false);
  for (const resource of ["lists", "segments", "journeys"]) {
    assert.equal((await request("alpha", `cdp/${resource}/import`, list)).status, 404);
    assert.equal((await request("alpha", `cdp/${resource}/${randomUUID()}/export`)).status, 404);
  }
  assert.equal((await deps.db.execute(sql`SELECT to_regclass('cdp_lists') AS name`)).rows[0]?.name, null);
});

function dependentSegment(name: string, ref: string) {
  return { ...segment, segment: { ...segment.segment, name, ir: { ...segment.segment.ir, root: {
    kind: "group", op: "and", children: [{ kind: "audience_ref", audienceId: ref, member: true }],
  } } } };
}

it("rebinds saved segment dependencies by name, including names up to 200 characters", async ctx => {
  const { ok, request, deps, b } = await setup(ctx);
  const path = "cdp/segments/import";
  const base = { ...segment, segment: { ...segment.segment, name: "B".repeat(200) } };
  const source = await ok("alpha", path, base);
  const child = dependentSegment("Dependent", `name:${base.segment.name}`);
  const saved = await ok("alpha", path, child);
  const file = await ok("alpha", `cdp/segments/${saved.id}/export`);
  assert.deepEqual(file.asset, child);
  assert.equal((await request("beta", path, file)).status, 400);
  assert.equal((await request("beta", path, dependentSegment("Dependent", source.id))).status, 400);
  const local = await ok("beta", path, base);
  const imported = await ok("beta", path, file);
  const ir = await deps.db.execute(sql`
    SELECT ir_json FROM cdp_audiences WHERE workspace_id = ${b.workspaceId} AND audience_id = ${imported.id}
  `);
  assert.deepEqual(ir.rows[0]?.ir_json, { ...dependentSegment("Dependent", local.id).segment.ir, workspaceId: b.workspaceId });
});

it("shares the approval and export contract across CLI, MCP and the PostgreSQL-backed admin API", async ctx => {
  const { app, ok } = await setup(ctx);
  const env = { CONNECTIONS_URL: "http://127.0.0.1", CONNECTIONS_ADMIN_KEY: ADMIN_KEY, CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" };
  const fetch: typeof globalThis.fetch = async (input, init) => app.fetch(new Request(input, init));
  const client = new ConnectionsAdminClient({ baseUrl: env.CONNECTIONS_URL, adminKey: ADMIN_KEY, fetch });
  const server = new ConnectionsMcpServer({ ctx: { client, allowMutations: true, env, now: () => new Date() } });
  async function cli(...args: string[]) {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let result = "";
    let diagnostic = "";
    stdout.on("data", chunk => { result += String(chunk); });
    stderr.on("data", chunk => { diagnostic += String(chunk); });
    const code = await runCli(["cdp", ...args], { stdin: new PassThrough(), stdout, stderr, env, fetch });
    assert.equal(code, 0, diagnostic || result);
    return JSON.parse(result);
  }
  for (const [kind, asset] of [["list", list], ["segment", segment], ["journey", journey]] as const) {
    const saved = await ok("alpha", `cdp/${kind}s/import`, asset);
    const file = await cli(`export-${kind}`, "alpha", saved.id);
    assert.deepEqual(file.asset, asset);
    const command = [`import-${kind}`, "beta", "--asset-json", JSON.stringify(file)];
    assert.equal((await cli(...command, "--dry-run")).action, "create");
    const proposal = await cli(...command);
    const response = await server.handleMessage({
      jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: `cdp_import_${kind}`,
        arguments: { workspace: "beta", ...file, confirm: true, approval_digest: proposal.decision_card.payload.digest },
      },
    });
    const executed = response?.result as { structuredContent: { status: string; result: { id: string } } };
    assert.equal(executed.structuredContent.status, "executed");
    assert.deepEqual(await cli(`export-${kind}`, "beta", executed.structuredContent.result.id), file);
    assert.equal((await cli(...command, "--dry-run")).action, "unchanged");
  }
});

function routedJourney(name: string) {
  return {
    ...journey, journey: { ...journey.journey, graph: {
      ...journey.journey.graph,
      nodes: [
        { ...journey.journey.graph.nodes[0], next: "notify" },
        { id: "notify", type: "send_to_destination", destinationId: `name:${name}`, mode: "message", next: null },
      ],
    } },
  };
}

it("binds journey destinations in the receiving workspace and rejects unresolved references", async ctx => {
  const { ok, request, deps, a, b } = await setup(ctx);
  const name = "Order follow-up";
  const routed = routedJourney(name);
  const createDestination = async (workspaceId: string) => {
    const { rows } = await deps.db.execute<{ id: string }>(sql`
      INSERT INTO destinations (workspace_id, type, name) VALUES (${workspaceId}, 'webhook', ${name}) RETURNING id
    `);
    return rows[0]!.id;
  };
  const src = await createDestination(a.workspaceId);
  const saved = await ok("alpha", "cdp/journeys/import", routed);
  const file = await ok("alpha", `cdp/journeys/${saved.id}/export`);
  assert.deepEqual(file.asset, routed);
  assert.equal((await request("beta", "cdp/journeys/import", file)).status, 400);
  const dst = await createDestination(b.workspaceId);
  await ok("beta", "cdp/journeys/import", file);
  const { rows } = await deps.db.execute<{ workspace_id: string; destination: string }>(sql`
    SELECT workspace_id, graph_json #>> '{nodes,1,destinationId}' AS destination FROM journey_versions
  `);
  assert.deepEqual(Object.fromEntries(rows.map(r => [r.workspace_id, r.destination])), {
    [a.workspaceId]: src, [b.workspaceId]: dst,
  });
});

it("refuses personal segment literals on export and import without disclosing values", async ctx => {
  const { request, call, a } = await setup(ctx);
  const profile = randomUUID();
  const ir = { ...segment.segment.ir, root: { kind: "property", property: "profile_id", op: "eq", value: profile } };
  const saved = await call("POST", "/admin/v1/workspaces/alpha/cdp/audiences", {
    admin: true, body: { name: "Local", ir: { ...ir, workspaceId: a.workspaceId } },
  });
  assert.equal(saved.status, 201);
  const exported = await request("alpha", `cdp/segments/${saved.json.audience_id}/export`);
  assert.equal(exported.status, 409);
  const rejected = await request("beta", "cdp/segments/import", { ...segment, segment: { name: "Local", ir } });
  assert.equal(rejected.status, 400);
  assert.ok(!(exported.text + rejected.text).includes(profile));
  assert.deepEqual((await request("beta", "cdp/audiences")).json.audiences, []);
});

it("refuses a transitive dependency cycle in preview and apply, preserving the saved rules", async ctx => {
  const { ok, request } = await setup(ctx);
  const path = "cdp/segments/import";
  const first = await ok("alpha", path, segment);
  await ok("alpha", path, dependentSegment("Second", "name:Repeat buyers"));
  await ok("alpha", path, dependentSegment("Third", "name:Second"));
  const cycle = dependentSegment(segment.segment.name, "name:Third");
  for (const dry_run of [true, false]) {
    assert.equal((await request("alpha", path, { asset: cycle, dry_run })).status, 400);
    assert.deepEqual((await ok("alpha", `cdp/segments/${first.id}/export`)).asset, segment);
  }
});

it("can repair a segment after its referenced audience is deleted", async ctx => {
  const { ok, request, call } = await setup(ctx);
  const path = "cdp/segments/import";
  const first = await ok("alpha", path, segment);
  const second = await ok("alpha", path, dependentSegment("Second", "name:Repeat buyers"));
  const removed = await call("DELETE", `/admin/v1/workspaces/alpha/cdp/audiences/${first.id}`, { admin: true });
  assert.equal(removed.status, 200);
  assert.equal((await request("alpha", `cdp/segments/${second.id}/export`)).status, 409);
  const repair = { ...segment, segment: { ...segment.segment, name: "Second" } };
  assert.equal((await ok("alpha", path, { asset: repair, dry_run: true })).action, "update");
  assert.equal((await ok("alpha", path, repair)).id, second.id);
  assert.deepEqual((await ok("alpha", `cdp/segments/${second.id}/export`)).asset, repair);
});

it("rejects stale create and update previews without reverting another operator's work", async ctx => {
  const { ok, request } = await setup(ctx);
  const path = "cdp/lists/import";
  const preview = await ok("alpha", path, { asset: list, dry_run: true });
  assert.match(preview.revision, /^[a-f0-9]{64}$/);
  const changed = (description: string) => ({ ...list, list: { ...list.list, description } });
  const first = await ok("alpha", path, changed("Another operator"));
  const propose = () => ok("alpha", path, { asset: list, dry_run: true });
  const apply = (expected_revision: string) => request("alpha", path, { asset: list, expected_revision });
  assert.equal((await apply(preview.revision)).status, 409);
  const update = await propose();
  assert.equal(update.action, "update");
  await ok("alpha", path, changed("New revision"));
  assert.equal((await apply(update.revision)).status, 409);
  assert.equal((await ok("alpha", `cdp/lists/${first.id}`)).description, "New revision");
  const latest = await propose();
  assert.equal((await apply(latest.revision)).json.action, "update");
  assert.equal((await apply(latest.revision)).json.action, "unchanged");
});

it("acknowledges static selectors explicitly and rejects misspelled exclusions", async ctx => {
  const { ok, request } = await setup(ctx);
  const { id } = await ok("alpha", "cdp/lists/import", list);
  const path = "cdp/audiences/resolve";
  const historical = "2000-01-01T00:00:00.000Z";
  const resolved = await ok("alpha", path, { exclude_list_ids: [id], now_iso: historical });
  assert.equal(resolved.lists_resolved, true);
  assert.notEqual(resolved.as_of, historical);
  assert.equal((await request("alpha", path, { include_list_ids: [id], exclude_lists_ids: [id] })).status, 400);
});

it("reports unapplicable definitions at preview time", async ctx => {
  const { call, request, ok } = await setup(ctx);
  const created = await call("POST", "/admin/v1/workspaces/alpha/cdp/journeys", {
    admin: true, body: { name: journey.journey.name, status: "paused" },
  });
  assert.equal(created.status, 201, created.text);
  await ok("alpha", "cdp/segments/import", segment);
  for (const dry_run of [true, false]) {
    assert.equal((await request("alpha", "cdp/journeys/import", { asset: journey, dry_run })).status, 409);
    const asset = dependentSegment("Second", "name: Repeat buyers ");
    assert.equal((await request("alpha", "cdp/segments/import", { asset, dry_run })).status, 400);
  }
});

it("invalidates a journey create preview when its destination is replaced under the same name", async ctx => {
  const { ok, request, deps, a } = await setup(ctx);
  const path = "cdp/journeys/import";
  const asset = routedJourney("Alerts");
  const add = async () => {
    const { rows } = await deps.db.execute<{ id: string }>(sql`
      INSERT INTO destinations (workspace_id, type, name) VALUES (${a.workspaceId}, 'webhook', 'Alerts') RETURNING id
    `);
    return rows[0]!.id;
  };
  const original = await add();
  const preview = () => ok("alpha", path, { asset, dry_run: true });
  const before = await preview();
  await deps.db.execute(sql`UPDATE destinations SET name = 'Former' WHERE id = ${original}`);
  const replacement = await add();
  const after = await preview();
  assert.equal(before.digest, after.digest);
  const stale = await request("alpha", path, { asset, expected_revision: before.revision });
  assert.equal(stale.status, 409, stale.text);
  assert.equal(stale.json.error, "asset_revision_conflict");
  assert.notEqual(before.revision, after.revision);
  assert.deepEqual(await preview(), after);
  const saved = await ok("alpha", path, { asset, expected_revision: after.revision });
  assert.equal(saved.action, "create");
  const { rows } = await deps.db.execute(sql`
    SELECT graph_json #>> '{nodes,1,destinationId}' AS destination FROM journey_versions
    WHERE workspace_id = ${a.workspaceId} AND journey_id = ${saved.id}
  `);
  assert.deepEqual(rows, [{ destination: replacement }]);
  assert.deepEqual(await ok("alpha", `cdp/journeys/${saved.id}/export`), { asset, digest: before.digest });
});

it("invalidates a segment update preview when a referenced segment is recreated", async ctx => {
  const { ok, call, request, deps, a } = await setup(ctx);
  const path = "cdp/segments/import";
  const base = await ok("alpha", path, segment);
  const target = { ...segment, segment: { ...segment.segment, name: "Dependent" } };
  const saved = await ok("alpha", path, target);
  const asset = dependentSegment("Dependent", "name:Repeat buyers");
  const preview = () => ok("alpha", path, { asset, dry_run: true });
  const before = await preview();
  assert.equal(before.action, "update");
  const removed = await call("DELETE", `/admin/v1/workspaces/alpha/cdp/audiences/${base.id}`, { admin: true });
  assert.equal(removed.status, 200);
  const replacement = await ok("alpha", path, segment);
  assert.notEqual(replacement.id, base.id);
  const after = await preview();
  assert.equal(after.digest, before.digest);
  const stale = await request("alpha", path, { asset, expected_revision: before.revision });
  assert.equal(stale.status, 409, stale.text);
  assert.equal(stale.json.error, "asset_revision_conflict");
  assert.notEqual(after.revision, before.revision);
  assert.deepEqual((await ok("alpha", `cdp/segments/${saved.id}/export`)).asset, target);
  assert.equal((await ok("alpha", path, { asset, expected_revision: after.revision })).id, saved.id);
  const { rows } = await deps.db.execute(sql`
    SELECT ir_json #>> '{root,children,0,audienceId}' AS ref FROM cdp_audiences
    WHERE workspace_id = ${a.workspaceId} AND audience_id = ${saved.id}
  `);
  assert.deepEqual(rows, [{ ref: replacement.id }]);
});

it("matches journey names with the same whitespace rules in export, preview and locked apply", async ctx => {
  const { call, ok, request } = await setup(ctx);
  const path = "cdp/journeys/import";
  const { id } = await ok("alpha", path, journey);
  const patch = async (name: string) => {
    const res = await call("PATCH", `/admin/v1/workspaces/alpha/cdp/journeys/${id}`, { admin: true, body: { name } });
    assert.equal(res.status, 200, res.text);
  };
  await patch("\t\uFEFFWelcome\u00a0\n");
  const file = await ok("alpha", `cdp/journeys/${id}/export`);
  assert.deepEqual(file.asset, journey);
  const preview = await ok("alpha", path, { ...file, dry_run: true });
  assert.equal(preview.action, "unchanged");
  assert.equal(preview.id, id);
  const updated = await ok("alpha", path, { ...journey, journey: { name: "Welcome", graph: {
    ...journey.journey.graph, nodes: [{ ...journey.journey.graph.nodes[0], eventName: "registered" }],
  } } });
  assert.equal(updated.action, "update");
  assert.equal(updated.id, id);
  await ok("alpha", path, { ...journey, journey: { ...journey.journey, name: "Other" } });
  await patch("\tOther\u2028");
  const ambiguous = { ...journey, journey: { ...journey.journey, name: "Other" } };
  for (const dry_run of [true, false]) {
    const res = await request("alpha", path, { asset: ambiguous, dry_run });
    assert.equal(res.status, 409);
    assert.equal(res.json.error, "ambiguous_asset_name");
  }
});

it("rejects credential variables in workspace preview, apply and export but preserves public URL parameters", async ctx => {
  const { a, deps, ok, request } = await setup(ctx);
  const value = "fixture-only-value";
  const url = "https://hooks.example.test/notify?key=home&sort_key=price&page-key=products";
  const config = (step: object) => ({
    schemaVersion: "archway.connections.config/1",
    cdp: { journeys: [{ name: "Alerts", graph: {
      ...journey.journey.graph,
      nodes: [{ ...journey.journey.graph.nodes[0], next: "step" }, { id: "step", next: null, ...step }],
    } }] },
  });
  const safe = config({ type: "webhook", url });
  await ok("alpha", "config/apply", { config: safe });
  const before = await ok("alpha", "config");
  assert.equal(before.config.cdp.journeys[0].graph.nodes[1].url, url);
  const unsafe = config({ type: "set_variable", key: "password", value });
  for (const [path, body] of [
    ["config/diff", unsafe],
    ["config/apply", { config: unsafe, dry_run: true }],
    ["config/apply", { config: unsafe }],
  ] as const) {
    const denied = await request("alpha", path, body);
    assert.equal(denied.status, 400, path);
    assert.equal(denied.json.validation.issues[0].code, "raw_secret_forbidden");
    assert.ok(!denied.text.includes(value));
  }
  assert.deepEqual(await ok("alpha", "config"), before);
  await deps.db.execute(sql`
    UPDATE journey_versions SET graph_json = jsonb_set(graph_json, '{nodes,1}',
      ${JSON.stringify(unsafe.cdp.journeys[0]!.graph.nodes[1])}::jsonb)
    WHERE workspace_id = ${a.workspaceId}
  `);
  const blocked = await request("alpha", "config");
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.error, "export_blocked_raw_secret");
  assert.ok(!blocked.text.includes(value));
});

it("serializes journey preview and import with a workspace apply already waiting on the destination", async ctx => {
  const { db, request, ok, a } = await setup(ctx);
  const asset = routedJourney("Alerts");
  await db.$client.query(
    "INSERT INTO destinations (workspace_id, type, name) VALUES ($1, 'fake_marketing', 'Alerts')", [a.workspaceId],
  );
  const gate = await db.$client.connect();
  async function waitForBlockedRequest(blockers: number[]) {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const { rows } = await gate.query<{ pid: number }>(`
        SELECT pid FROM pg_locks WHERE NOT granted
          AND pid <> ALL($1::int[]) AND pg_blocking_pids(pid) && $1::int[]`, [blockers]);
      if (rows[0]) return rows[0].pid;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail("Expected a request waiting for the locked destination");
  }
  try {
    const owner = (await gate.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
    for (const dry_run of [true, false]) {
      await gate.query("BEGIN");
      await gate.query("SELECT id FROM destinations WHERE workspace_id = $1 FOR NO KEY UPDATE", [a.workspaceId]);
      const apply = request("alpha", "config/apply", {
        config: { schemaVersion: "archway.connections.config/1", cdp: { lists: [list.list] } },
      });
      const writer = await waitForBlockedRequest([owner]);
      const importing = request("alpha", "cdp/journeys/import", { asset, dry_run });
      await waitForBlockedRequest([owner, writer]);
      await gate.query("COMMIT");
      const [workspace, imported] = await Promise.all([apply, importing]);
      assert.equal(workspace.status, 200, workspace.text);
      assert.equal(imported.status, 200, imported.text);
      assert.equal(imported.json.action, "create");
      assert.equal(imported.json.applied, !dry_run);
      if (!dry_run) {
        const file = await ok("alpha", `cdp/journeys/${imported.json.id}/export`);
        assert.deepEqual(file.asset, asset);
      }
    }
  } finally {
    await gate.query("ROLLBACK");
    gate.release();
  }
});
