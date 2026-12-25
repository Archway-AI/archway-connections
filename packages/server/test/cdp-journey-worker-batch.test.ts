import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { after, before, describe, it } from "node:test";
import { erasureTombstoneHash, PostgresJourneyRunner } from "@archwayai/connections-cdp";
import type { ChannelActionPort, JourneyGraph } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import { runJourneyWorkerCycle } from "../src/cdp/journey-worker.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { countPoolSql, createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

describe("CDP Journey Worker batching, concurrency, and fail-closed safety (Live Postgres 18)", () => {
  let t: TestApp;
  let clock = new Date("2026-12-16T12:00:00.000Z");

  before(async () => {
    t = await createTestApp({ cdpEnabled: true, now: () => clock });
  });

  after(async () => {
    await t.drop();
  });

  async function seedActiveJourney(
    slug: string,
    workspaceId: string,
    graph: JourneyGraph,
    nodeStatuses: Record<string, "draft" | "live" | "manual" | "disabled">,
  ) {
    const res = await t.call("POST", `/admin/v1/workspaces/${slug}/cdp/journeys`, {
      admin: true,
      body: {
        journey_id: graph.journeyId,
        name: `Journey ${slug}`,
        status: "active",
        graph,
        node_statuses: nodeStatuses,
      },
    });
    assert.equal(res.status, 201, res.text);
  }

  async function seedProfilesAndEnroll(
    workspaceId: string,
    graph: JourneyGraph,
    count: number,
    attributes: Record<string, unknown> = { tier: "gold" },
  ): Promise<{ profileIds: string[]; runIds: string[] }> {
    const profileIds = Array.from({ length: count }, () => randomUUID());
    await t.db.$client.query(
      `INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, created_at, updated_at)
       SELECT $1::uuid, pid, $2::jsonb, $3::timestamptz, $3::timestamptz
       FROM unnest($4::uuid[]) AS pid`,
      [workspaceId, JSON.stringify(attributes), clock.toISOString(), profileIds],
    );
    const runner = new PostgresJourneyRunner({
      sql: t.db.$client,
      channelPort: {
        send: async () => ({ sendId: "noop", status: "sent" }),
        retract: async () => {},
      },
      now: () => clock,
    });
    const runIds: string[] = [];
    for (const profileId of profileIds) {
      const { runId } = await runner.enroll({ workspaceId, graph, profileId });
      runIds.push(runId);
    }
    return { profileIds, runIds };
  }

  it("completes 100 due runs with bounded SQL (<=120), exact steps, isolated failures, and explicit action tiles", async () => {
    const w = await seedWorkspace(t, { slug: "jw-batch-100", scope: "marketing" });
    const journeyId = randomUUID();
    const versionId = randomUUID();
    const graph: JourneyGraph = {
      journeyId,
      versionId,
      versionNum: 1,
      entryNodeId: "n_entry",
      exitRules: [{ eventName: "purchase", matchCorrelationKey: false, reason: "purchased" }],
      nodes: [
        { id: "n_entry", type: "entry", triggerKind: "event", eventName: "cart_updated", next: "n_split" },
        {
          id: "n_split",
          type: "conditional_split",
          branches: [{ label: "vip", field: "person.tier", op: "eq", value: "gold", next: "n_send" }],
          elseNext: null,
        },
        { id: "n_send", type: "send_message", channel: "email", templateVersionId: randomUUID(), next: null },
      ],
    };
    await seedActiveJourney(w.slug, w.workspaceId, graph, { n_send: "live" });
    const { profileIds, runIds } = await seedProfilesAndEnroll(w.workspaceId, graph, 100);

    const sentProfiles: string[] = [];
    const sentKeys = new Set<string>();
    const channelPort: ChannelActionPort = {
      send: async (req) => {
        sentProfiles.push(req.profileId);
        sentKeys.add(req.idempotencyKey);
        return { sendId: `snd_${req.journeyRunId}`, status: "sent" };
      },
      retract: async () => {},
    };

    const counter = countPoolSql(t.deps.db.$client);
    let summary: Awaited<ReturnType<typeof runJourneyWorkerCycle>>;
    try {
      counter.reset();
      summary = await runJourneyWorkerCycle(t.deps, {
        workerId: "jw-batch-100",
        channelPort,
        limit: 100,
      });
      assert.ok(counter.dataCount <= 120, `expected <=120 SQL data queries for 100 due runs, got ${counter.dataCount}`);
    } finally {
      counter.restore();
    }

    assert.deepEqual(summary, {
      claimed: 100,
      completed: 100,
      waiting: 0,
      deferred: 0,
      exited: 0,
      failed: 0,
      messagesSent: 100,
      retractionsRetried: 0,
    });
    assert.equal(sentProfiles.length, 100);
    assert.equal(sentKeys.size, 100);
    assert.deepEqual([...sentProfiles].sort(), [...profileIds].sort());

    const dbState = await t.db.execute<{ completed: number; steps: number; subs: number }>(sql`
      SELECT
        (SELECT count(*)::int FROM journey_runs WHERE workspace_id = ${w.workspaceId}::uuid AND status = 'completed') AS completed,
        (SELECT count(*)::int FROM journey_run_steps WHERE workspace_id = ${w.workspaceId}::uuid) AS steps,
        (SELECT count(*)::int FROM journey_exit_subscriptions WHERE workspace_id = ${w.workspaceId}::uuid) AS subs`);
    assert.deepEqual(dbState.rows[0], { completed: 100, steps: 300, subs: 0 });

    const outcomes = await t.db.execute<{ outcome: string; c: number }>(sql`
      SELECT outcome, count(*)::int AS c
      FROM journey_run_steps
      WHERE workspace_id = ${w.workspaceId}::uuid
      GROUP BY outcome
      ORDER BY outcome`);
    assert.deepEqual(outcomes.rows, [
      { outcome: "advanced", c: 100 },
      { outcome: "sent", c: 100 },
      { outcome: "split", c: 100 },
    ]);
    assert.equal(runIds.length, 100);

    const tilesWs = await seedWorkspace(t, { slug: "jw-action-tiles", scope: "marketing" });
    const tilesGraph: JourneyGraph = {
      journeyId: randomUUID(),
      versionId: randomUUID(),
      versionNum: 1,
      entryNodeId: "entry",
      exitRules: [],
      nodes: [
        { id: "entry", type: "entry", triggerKind: "event", eventName: "start", next: "dest" },
        { id: "dest", type: "send_to_destination", destinationId: "dest_1", mode: "message", next: "coupon" },
        { id: "coupon", type: "assign_coupon", poolId: "pool_1", contextKey: "coupon_code", next: "gov" },
        { id: "gov", type: "invoke_governed_action", actionType: "grant_credit", next: "join" },
        { id: "join", type: "path_join", next: "send" },
        { id: "send", type: "send_message", channel: "email", templateVersionId: randomUUID(), next: null },
      ],
    };
    await seedActiveJourney(tilesWs.slug, tilesWs.workspaceId, tilesGraph, { send: "live" });
    const tileBatch = await seedProfilesAndEnroll(tilesWs.workspaceId, tilesGraph, 3);
    const failProfile = tileBatch.profileIds[1]!;

    const tileSummary = await runJourneyWorkerCycle(t.deps, {
      workerId: "jw-tiles",
      limit: 10,
      concurrency: 3,
      channelPort: {
        send: async (req) => {
          if (req.profileId === failProfile) throw new Error("provider_400");
          return { sendId: `tile_${req.journeyRunId}`, status: "sent" };
        },
        retract: async () => {},
      },
    });
    assert.equal(tileSummary.claimed, 3);
    assert.equal(tileSummary.completed, 2);
    assert.equal(tileSummary.failed, 1);
    assert.equal(tileSummary.messagesSent, 2);

    const tileSteps = await t.db.execute<{ node_id: string; outcome: string; tile_type: string | null }>(sql`
      SELECT node_id, outcome, detail ->> 'type' AS tile_type
      FROM journey_run_steps
      WHERE workspace_id = ${tilesWs.workspaceId}::uuid AND run_id = ${tileBatch.runIds[0]!}::uuid
      ORDER BY step_log_id ASC`);
    assert.deepEqual(tileSteps.rows, [
      { node_id: "entry", outcome: "advanced", tile_type: null },
      { node_id: "dest", outcome: "advanced", tile_type: "send_to_destination" },
      // A coupon tile allocates only when live; this one has no status, so it is a draft.
      { node_id: "coupon", outcome: "skipped_draft", tile_type: null },
      { node_id: "gov", outcome: "advanced", tile_type: "invoke_governed_action" },
      { node_id: "join", outcome: "advanced", tile_type: null },
      { node_id: "send", outcome: "sent", tile_type: null },
    ]);
  });

  it("blocks external sends fail-closed on mid-flight erasure, suppression, and consent withdrawal under batched prefetch and concurrency", async (ctx) => {
    const w = await seedWorkspace(t, { slug: "jw-midflight-safety", scope: "marketing" });
    const graph: JourneyGraph = {
      journeyId: randomUUID(),
      versionId: randomUUID(),
      versionNum: 1,
      entryNodeId: "n_entry",
      exitRules: [{ eventName: "consent_updated", matchCorrelationKey: false, reason: "consent_withdrawn" }],
      nodes: [
        { id: "n_entry", type: "entry", triggerKind: "event", eventName: "cart_updated", next: "n_split" },
        {
          id: "n_split",
          type: "conditional_split",
          branches: [{ label: "vip", field: "person.tier", op: "eq", value: "gold", next: "n_send" }],
          elseNext: null,
        },
        { id: "n_send", type: "send_message", channel: "email", templateVersionId: randomUUID(), next: null },
      ],
    };
    await seedActiveJourney(w.slug, w.workspaceId, graph, { n_send: "live" });

    const controlWave = await seedProfilesAndEnroll(w.workspaceId, graph, 2);
    clock = new Date(clock.getTime() + 1_000);
    const secondWave = await seedProfilesAndEnroll(w.workspaceId, graph, 5);
    const [pControl1, pControl2] = controlWave.profileIds as [string, string];
    const [pErased, pSuppressed, pConsentWithdrawn, pRawTombstone, pControl3] = secondWave.profileIds as [
      string,
      string,
      string,
      string,
      string,
    ];
    const [rErased, rSuppressed, rConsentWithdrawn, rRawTombstone] = secondWave.runIds as [
      string,
      string,
      string,
      string,
      string,
    ];

    const firstWaveStarted = Promise.withResolvers<void>();
    const mutationsDone = Promise.withResolvers<void>();
    let firstWaveCount = 0;
    const sentProfiles: string[] = [];
    const summary = await runJourneyWorkerCycle(t.deps, {
      workerId: "jw-midflight",
      limit: 10,
      concurrency: 2,
      channelPort: {
        send: async (req) => {
          sentProfiles.push(req.profileId);
          if (req.profileId === pControl1 || req.profileId === pControl2) {
            firstWaveCount += 1;
            if (firstWaveCount === 2) firstWaveStarted.resolve();
            await firstWaveStarted.promise;
            if (req.profileId === pControl1) {
              await erasePerson(t.deps, w.workspaceId, { user_id: pErased }, "midflight-erasure");
              const supRes = await t.call("PATCH", `/admin/v1/workspaces/${w.slug}/cdp/profiles/${pSuppressed}`, {
                admin: true,
                body: { suppressed: true },
              });
              assert.equal(supRes.status, 200, supRes.text);
              const wdRes = await t.call("POST", "/v1/consent", {
                key: w.writeKey,
                body: {
                  event_id: "midflight_consent_withdraw_1",
                  occurred_at: clock.toISOString(),
                  identity: { user_id: pConsentWithdrawn },
                  consent: { scope: "analytics" },
                },
              });
              assert.equal(wdRes.status, 202, wdRes.text);
              await t.db.execute(sql`
                INSERT INTO privacy_erasure_tombstones (workspace_id, person_key_hash, request_id)
                VALUES (${w.workspaceId}::uuid, ${erasureTombstoneHash(`profile:${pRawTombstone.toLowerCase()}`)}, 'midflight-raw-tomb')`);
              mutationsDone.resolve();
            } else {
              await mutationsDone.promise;
            }
          }
          return { sendId: `snd_${req.journeyRunId}`, status: "sent" };
        },
        retract: async () => {},
      },
    });

    assert.equal(summary.claimed, 7);
    assert.deepEqual([...sentProfiles].sort(), [pControl1, pControl2, pControl3].sort());
    assert.equal(summary.messagesSent, 3);
    assert.equal(summary.completed, 4);
    assert.equal(summary.exited, 1);

    const erasedSteps = await t.db.execute<{ c: number }>(sql`
      SELECT count(*)::int AS c FROM journey_run_steps WHERE workspace_id = ${w.workspaceId}::uuid AND run_id = ${rErased}::uuid`);
    assert.equal(erasedSteps.rows[0]?.c, 0);

    const supStep = await t.db.execute<{ outcome: string; reason: string | null }>(sql`
      SELECT outcome, detail ->> 'reason' AS reason
      FROM journey_run_steps
      WHERE workspace_id = ${w.workspaceId}::uuid AND run_id = ${rSuppressed}::uuid AND node_id = 'n_send'`);
    assert.deepEqual(supStep.rows, [{ outcome: "suppressed", reason: "profile_suppressed" }]);

    const statuses = await t.db.execute<{ run_id: string; status: string }>(sql`
      SELECT run_id, status FROM journey_runs
      WHERE workspace_id = ${w.workspaceId}::uuid AND run_id IN (${rSuppressed}::uuid, ${rConsentWithdrawn}::uuid, ${rRawTombstone}::uuid)`);
    const statusMap = new Map(statuses.rows.map((r) => [r.run_id, r.status]));
    assert.equal(statusMap.get(rSuppressed), "completed");
    assert.equal(statusMap.get(rConsentWithdrawn), "exited");
    assert.equal(statusMap.get(rRawTombstone), "exited");

    const webhookUrls: string[] = [];
    const lookup = ctx.mock.method(dns, "lookup", async (host: string) => {
      assert.equal(host, "hooks.midflight.example");
      return [{ address: "1.1.1.1", family: 4 }];
    });
    syncBuiltinESMExports();
    ctx.after(() => {
      lookup.mock.restore();
      syncBuiltinESMExports();
    });

    const whWs = await seedWorkspace(t, { slug: "jw-midflight-wh", scope: "marketing" });
    const whGraph: JourneyGraph = {
      journeyId: randomUUID(),
      versionId: randomUUID(),
      versionNum: 1,
      entryNodeId: "entry",
      exitRules: [],
      nodes: [
        { id: "entry", type: "entry", triggerKind: "event", eventName: "start", next: "email" },
        { id: "email", type: "send_message", channel: "email", templateVersionId: randomUUID(), next: "hook" },
        { id: "hook", type: "webhook", url: "https://hooks.midflight.example/notify", next: null },
      ],
    };
    await seedActiveJourney(whWs.slug, whWs.workspaceId, whGraph, { email: "live", hook: "live" });
    const whBatch = await seedProfilesAndEnroll(whWs.workspaceId, whGraph, 1);
    const whProfile = whBatch.profileIds[0]!;

    const whDeps = {
      ...t.deps,
      fetch: (async (url: string | URL | Request) => {
        webhookUrls.push(String(url));
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    };
    const whSummary = await runJourneyWorkerCycle(whDeps, {
      workerId: "jw-wh-erasure",
      limit: 5,
      channelPort: {
        send: async (req) => {
          await erasePerson(t.deps, whWs.workspaceId, { user_id: whProfile }, "midflight-before-webhook");
          return { sendId: `snd_${req.journeyRunId}`, status: "sent" };
        },
        retract: async () => {},
      },
    });
    assert.equal(whSummary.claimed, 1);
    assert.equal(webhookUrls.length, 0);
  });

  it("prevents duplicate sends across concurrent SKIP LOCKED worker cycles and overlapping expired-lease reclaims", async () => {
    const w = await seedWorkspace(t, { slug: "jw-concurrent-skip", scope: "marketing" });
    const graph: JourneyGraph = {
      journeyId: randomUUID(),
      versionId: randomUUID(),
      versionNum: 1,
      entryNodeId: "n_entry",
      exitRules: [],
      nodes: [
        { id: "n_entry", type: "entry", triggerKind: "event", eventName: "start", next: "n_send" },
        { id: "n_send", type: "send_message", channel: "email", templateVersionId: randomUUID(), next: null },
      ],
    };
    await seedActiveJourney(w.slug, w.workspaceId, graph, { n_send: "live" });
    const { runIds } = await seedProfilesAndEnroll(w.workspaceId, graph, 40);

    const sentRunIds: string[] = [];
    const concurrentPort: ChannelActionPort = {
      send: async (req) => {
        await new Promise((r) => setTimeout(r, 5));
        sentRunIds.push(req.journeyRunId);
        return { sendId: `snd_${req.journeyRunId}`, status: "sent" };
      },
      retract: async () => {},
    };

    const cycles = await Promise.all([
      runJourneyWorkerCycle(t.deps, { workerId: "jw-c1", channelPort: concurrentPort, limit: 15, concurrency: 8 }),
      runJourneyWorkerCycle(t.deps, { workerId: "jw-c2", channelPort: concurrentPort, limit: 15, concurrency: 8 }),
      runJourneyWorkerCycle(t.deps, { workerId: "jw-c3", channelPort: concurrentPort, limit: 15, concurrency: 8 }),
      runJourneyWorkerCycle(t.deps, { workerId: "jw-c4", channelPort: concurrentPort, limit: 15, concurrency: 8 }),
    ]);

    const totalClaimed = cycles.reduce((a, c) => a + c.claimed, 0);
    const totalCompleted = cycles.reduce((a, c) => a + c.completed, 0);
    const totalMessages = cycles.reduce((a, c) => a + c.messagesSent, 0);
    const totalFailed = cycles.reduce((a, c) => a + c.failed, 0);

    assert.equal(totalClaimed, 40);
    assert.equal(totalCompleted, 40);
    assert.equal(totalMessages, 40);
    assert.equal(totalFailed, 0);
    assert.equal(sentRunIds.length, 40);
    assert.deepEqual([...new Set(sentRunIds)].sort(), [...runIds].sort());

    const stepCount = await t.db.execute<{ c: number }>(sql`
      SELECT count(*)::int AS c FROM journey_run_steps WHERE workspace_id = ${w.workspaceId}::uuid`);
    assert.equal(stepCount.rows[0]?.c, 80);

    const overlapWs = await seedWorkspace(t, { slug: "jw-lease-overlap", scope: "marketing" });
    const twoStepGraph: JourneyGraph = {
      journeyId: randomUUID(),
      versionId: randomUUID(),
      versionNum: 1,
      entryNodeId: "entry",
      exitRules: [],
      nodes: [
        { id: "entry", type: "entry", triggerKind: "event", eventName: "start", next: "send_1" },
        { id: "send_1", type: "send_message", channel: "email", templateVersionId: randomUUID(), next: "send_2" },
        { id: "send_2", type: "send_message", channel: "email", templateVersionId: randomUUID(), next: null },
      ],
    };
    await seedActiveJourney(overlapWs.slug, overlapWs.workspaceId, twoStepGraph, { send_1: "live", send_2: "live" });
    const { runIds: overlapRuns } = await seedProfilesAndEnroll(overlapWs.workspaceId, twoStepGraph, 1);
    const targetRunId = overlapRuns[0]!;

    const workerAPaused = Promise.withResolvers<void>();
    const releaseWorkerA = Promise.withResolvers<void>();
    const send2Calls: string[] = [];

    const workerAPromise = runJourneyWorkerCycle(t.deps, {
      workerId: "jw-stale-owner",
      leaseSec: 15,
      limit: 5,
      channelPort: {
        send: async (req) => {
          if (req.nodeId === "send_1") {
            workerAPaused.resolve();
            await releaseWorkerA.promise;
          } else if (req.nodeId === "send_2") {
            send2Calls.push("worker-a");
          }
          return { sendId: `a_${req.nodeId}`, status: "sent" };
        },
        retract: async () => {},
      },
    });

    await workerAPaused.promise;
    clock = new Date(clock.getTime() + 20_000);

    const workerBResult = await runJourneyWorkerCycle(t.deps, {
      workerId: "jw-reclaimer",
      leaseSec: 60,
      limit: 5,
      channelPort: {
        send: async (req) => {
          if (req.nodeId === "send_2") send2Calls.push("worker-b");
          return { sendId: `b_${req.nodeId}`, status: "sent" };
        },
        retract: async () => {},
      },
    });
    assert.equal(workerBResult.claimed, 1);
    assert.equal(workerBResult.completed, 1);
    assert.equal(workerBResult.messagesSent, 2);

    releaseWorkerA.resolve();
    const workerAResult = await workerAPromise;
    assert.equal(workerAResult.claimed, 1);
    assert.equal(workerAResult.completed, 0);
    assert.deepEqual(send2Calls, ["worker-b"]);

    const finalRun = await t.db.execute<{ status: string }>(sql`
      SELECT status FROM journey_runs WHERE workspace_id = ${overlapWs.workspaceId}::uuid AND run_id = ${targetRunId}::uuid`);
    assert.equal(finalRun.rows[0]?.status, "completed");
  });

  it("batches journey_node_status upserts with O(1) SQL queries as node count grows from 2 to 25", async () => {
    const w = await seedWorkspace(t, { slug: "jw-node-status-batch", scope: "marketing" });

    const createWithNodes = async (nodeCount: number) => {
      const journeyId = randomUUID();
      const versionId = randomUUID();
      const nodes: JourneyGraph["nodes"] = [
        { id: "n_0", type: "entry", triggerKind: "event", eventName: "signup", next: nodeCount > 1 ? "n_1" : null },
      ];
      const nodeStatuses: Record<string, "draft" | "live" | "manual" | "disabled"> = { n_0: "draft" };
      for (let i = 1; i < nodeCount; i++) {
        nodes.push({
          id: `n_${i}`,
          type: "send_message",
          channel: "email",
          templateVersionId: randomUUID(),
          next: i + 1 < nodeCount ? `n_${i + 1}` : null,
        });
        nodeStatuses[`n_${i}`] = i % 2 === 0 ? "draft" : "manual";
      }
      const graph: JourneyGraph = {
        journeyId,
        versionId,
        versionNum: 1,
        entryNodeId: "n_0",
        exitRules: [],
        nodes,
      };
      const counter = countPoolSql(t.deps.db.$client);
      try {
        counter.reset();
        const res = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/journeys`, {
          admin: true,
          body: { journey_id: journeyId, name: `Batch ${nodeCount}`, status: "draft", graph, node_statuses: nodeStatuses },
        });
        assert.equal(res.status, 201, res.text);
        return { journeyId, sqlCount: counter.dataCount };
      } finally {
        counter.restore();
      }
    };

    const small = await createWithNodes(2);
    const large = await createWithNodes(25);
    assert.equal(
      large.sqlCount,
      small.sqlCount,
      `creating a 25-node journey (${large.sqlCount} SQL queries) must use the same query count as a 2-node journey (${small.sqlCount} SQL queries)`,
    );

    // Verify all 25 rows persisted with exact expected statuses and can be updated cleanly in a single statement.
    const rows = await t.db.execute<{ node_id: string; status: string }>(sql`
      SELECT node_id, status FROM journey_node_status
      WHERE workspace_id = ${w.workspaceId}::uuid AND journey_id = ${large.journeyId}::uuid
      ORDER BY node_id`);
    assert.equal(rows.rows.length, 25);
    assert.equal(rows.rows.find((r) => r.node_id === "n_0")?.status, "draft");
    assert.equal(rows.rows.find((r) => r.node_id === "n_1")?.status, "manual");
    assert.equal(rows.rows.find((r) => r.node_id === "n_24")?.status, "draft");

    // Re-upsert without graph (the second code path) updating all 25 statuses to disabled in O(1) queries.
    const updates = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`n_${i}`, "disabled"]));
    const counter = countPoolSql(t.deps.db.$client);
    try {
      counter.reset();
      const res = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/journeys`, {
        admin: true,
        body: { journey_id: large.journeyId, name: "Batch 25 Updated", status: "draft", node_statuses: updates },
      });
      assert.equal(res.status, 201, res.text);
      assert.ok(counter.dataCount <= small.sqlCount, `expected <=${small.sqlCount} SQL queries on 25-node update, got ${counter.dataCount}`);
    } finally {
      counter.restore();
    }
    const after = await t.db.execute<{ status: string }>(sql`
      SELECT DISTINCT status FROM journey_node_status
      WHERE workspace_id = ${w.workspaceId}::uuid AND journey_id = ${large.journeyId}::uuid`);
    assert.deepEqual(after.rows.map((r) => r.status), ["disabled"]);
  });
});
