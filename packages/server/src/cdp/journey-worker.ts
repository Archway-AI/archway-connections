// Live Postgres 18 JourneyEngine Timer & Execution Worker:
// Claims due `journey_runs` via `PostgresJourneyRunner.claimDueBatch()` (`FOR UPDATE SKIP LOCKED` + fenced claimToken),
// advances each run through its pinned `journey_versions.graph_json` respecting per-node `draft|live|manual|disabled`
// overlays, dispatches channel actions via `ChannelActionPort` (Campaigns HTTP + local Bell Inbox),
// handles deferred retries, and retries any pending exit retractions.
import { createHmac, randomUUID } from "node:crypto";
import {
  deterministicBucket,
  JourneyGraphSchema,
  PostgresJourneyRunner,
} from "@archwayai/connections-cdp";
import type { ChannelActionPort, JourneyNode, JourneyNodeStatus } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { isProfileTombstoned } from "../lifecycle.ts";

const MAX_NODES_PER_CLAIM = 32;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export interface JourneyWorkerCycleSummary {
  readonly claimed: number;
  readonly completed: number;
  readonly waiting: number;
  readonly deferred: number;
  readonly exited: number;
  readonly failed: number;
  readonly messagesSent: number;
  readonly retractionsRetried: number;
}

function readSafePath(scope: Record<string, unknown>, path: string): unknown {
  let cur: unknown = scope;
  for (const part of path.split(".").filter(Boolean)) {
    if (FORBIDDEN_KEYS.has(part) || cur === null || cur === undefined || typeof cur !== "object") return undefined;
    const obj = cur as Record<string, unknown>;
    if (!Object.hasOwn(obj, part)) return undefined;
    cur = obj[part];
  }
  return cur;
}

function evalSplitOp(op: "eq" | "neq" | "gt" | "gte" | "lt" | "lte" | "exists", actual: unknown, expected: unknown): boolean {
  switch (op) {
    case "exists":
      return actual !== undefined && actual !== null && actual !== "";
    case "eq":
      return actual === expected;
    case "neq":
      return actual !== expected;
    case "gt":
      return typeof actual === "number" && typeof expected === "number" && actual > expected;
    case "gte":
      return typeof actual === "number" && typeof expected === "number" && actual >= expected;
    case "lt":
      return typeof actual === "number" && typeof expected === "number" && actual < expected;
    case "lte":
      return typeof actual === "number" && typeof expected === "number" && actual <= expected;
  }
}

export async function runJourneyWorkerCycle(
  deps: Deps,
  options: {
    readonly workerId: string;
    readonly channelPort: ChannelActionPort;
    readonly limit?: number;
    readonly leaseSec?: number;
    readonly deferRetrySec?: number;
  },
): Promise<JourneyWorkerCycleSummary> {
  if (!deps.cdpEnabled) {
    return { claimed: 0, completed: 0, waiting: 0, deferred: 0, exited: 0, failed: 0, messagesSent: 0, retractionsRetried: 0 };
  }
  const pgClient = (deps.db as unknown as { $client: ConstructorParameters<typeof PostgresJourneyRunner>[0]["sql"] }).$client;
  const runner = new PostgresJourneyRunner({
    sql: pgClient,
    channelPort: options.channelPort,
    now: () => nowOf(deps),
  });

  const claimed = await runner.claimDueBatch(options.workerId, options.limit ?? 25, options.leaseSec ?? 60);
  let completed = 0;
  let waiting = 0;
  let deferred = 0;
  let exited = 0;
  let failed = 0;
  let messagesSent = 0;
  const deferRetrySec = Math.max(10, options.deferRetrySec ?? 60);

  for (const item of claimed) {
    const now = nowOf(deps);
    const nowIso = now.toISOString();
    try {
      // Re-check erasure tombstone fail-closed before executing any step!
      if (await isProfileTombstoned(deps.db, item.workspaceId, item.profileId)) {
        const ok = await runner.advanceClaimedRun({
          workspaceId: item.workspaceId,
          runId: item.runId,
          claimToken: item.claimToken,
          nextNodeId: item.currentNodeId,
          nextStatus: "exited",
          nextWakeAt: null,
        });
        if (ok) {
          await deps.db.execute(
            sql`DELETE FROM journey_exit_subscriptions WHERE workspace_id = ${item.workspaceId}::uuid AND run_id = ${item.runId}::uuid`,
          );
          exited += 1;
        }
        continue;
      }

      const [verRes, runRes, statusRes, profRes] = await Promise.all([
        deps.db.execute<{ graph_json: unknown }>(
          sql`SELECT graph_json FROM journey_versions
              WHERE workspace_id = ${item.workspaceId}::uuid AND version_id = ${item.journeyVersionId}::uuid
              LIMIT 1`,
        ),
        deps.db.execute<{ context_vars: Record<string, unknown>; trigger_payload: Record<string, unknown>; correlation_key: string; timeout_at: Date | string | null }>(
          sql`SELECT context_vars, trigger_payload, correlation_key, timeout_at FROM journey_runs
              WHERE workspace_id = ${item.workspaceId}::uuid AND run_id = ${item.runId}::uuid
              LIMIT 1`,
        ),
        deps.db.execute<{ node_id: string; status: JourneyNodeStatus }>(
          sql`SELECT node_id, status FROM journey_node_status
              WHERE workspace_id = ${item.workspaceId}::uuid AND journey_id = ${item.journeyId}::uuid`,
        ),
        deps.db.execute<{ attributes: Record<string, unknown>; traits_cache: Record<string, unknown>; suppressed_at: Date | string | null }>(
          sql`SELECT attributes, traits_cache, suppressed_at FROM cdp_profiles
              WHERE workspace_id = ${item.workspaceId}::uuid AND profile_id = ${item.profileId}::uuid
              LIMIT 1`,
        ),
      ]);

      const parsedGraph = JourneyGraphSchema.safeParse(verRes.rows[0]?.graph_json);
      if (!parsedGraph.success) {
        await runner.advanceClaimedRun({
          workspaceId: item.workspaceId,
          runId: item.runId,
          claimToken: item.claimToken,
          nextNodeId: item.currentNodeId,
          nextStatus: "failed",
          nextWakeAt: null,
        });
        failed += 1;
        continue;
      }
      const graph = parsedGraph.data;
      const nodeMap = new Map<string, JourneyNode>(graph.nodes.map((n) => [n.id, n]));
      const nodeStatuses = new Map<string, JourneyNodeStatus>(statusRes.rows.map((r) => [r.node_id, r.status]));
      const contextVars: Record<string, unknown> = { ...(runRes.rows[0]?.context_vars ?? {}) };
      const triggerPayload: Record<string, unknown> = runRes.rows[0]?.trigger_payload ?? {};
      const profileAttrs: Record<string, unknown> = profRes.rows[0]?.attributes ?? {};
      const profileTraits: Record<string, unknown> = profRes.rows[0]?.traits_cache ?? {};

      const logStep = async (nodeId: string, outcome: string, detail: Record<string, unknown> = {}) => {
        await deps.db.execute(
          sql`INSERT INTO journey_run_steps (workspace_id, run_id, node_id, outcome, detail, executed_at)
              VALUES (${item.workspaceId}::uuid, ${item.runId}::uuid, ${nodeId}, ${outcome}, ${JSON.stringify(detail)}::jsonb, ${nowIso}::timestamptz)`,
        );
      };

      let curId: string | null = item.currentNodeId;
      let steps = 0;
      let settled = false;

      while (curId && steps < MAX_NODES_PER_CLAIM) {
        const node = nodeMap.get(curId);
        if (!node) {
          await runner.advanceClaimedRun({
            workspaceId: item.workspaceId,
            runId: item.runId,
            claimToken: item.claimToken,
            nextNodeId: curId,
            nextStatus: "failed",
            nextWakeAt: null,
          });
          failed += 1;
          settled = true;
          break;
        }
        steps += 1;

        if (node.type === "entry" || node.type === "path_join") {
          await logStep(node.id, "advanced");
          curId = node.next;
          continue;
        }

        if (node.type === "time_delay") {
          const alreadySleptKey = `__slept:${node.id}`;
          if (contextVars[alreadySleptKey] === true) {
            await logStep(node.id, "delay_resumed");
            curId = node.next;
            continue;
          }
          const wakeAt = new Date(now.getTime() + node.delaySec * 1000).toISOString();
          contextVars[alreadySleptKey] = true;
          await deps.db.execute(
            sql`UPDATE journey_runs SET context_vars = ${JSON.stringify(contextVars)}::jsonb
                WHERE workspace_id = ${item.workspaceId}::uuid AND run_id = ${item.runId}::uuid AND lease_owner = ${item.claimToken}`,
          );
          const ok = await runner.advanceClaimedRun({
            workspaceId: item.workspaceId,
            runId: item.runId,
            claimToken: item.claimToken,
            nextNodeId: node.id,
            nextStatus: "waiting_time",
            nextWakeAt: wakeAt,
          });
          if (ok) {
            await logStep(node.id, "waiting_time", { wake_at: wakeAt });
            waiting += 1;
          }
          settled = true;
          break;
        }

        if (node.type === "hold_until") {
          const waitingKey = `__hold_started:${node.id}`;
          if (contextVars[waitingKey] === true) {
            await logStep(node.id, "hold_timed_out");
            curId = node.timeoutNext;
            continue;
          }
          const wakeAt = new Date(now.getTime() + node.timeoutSec * 1000).toISOString();
          contextVars[waitingKey] = true;
          await deps.db.execute(
            sql`UPDATE journey_runs SET context_vars = ${JSON.stringify(contextVars)}::jsonb, timeout_at = ${wakeAt}::timestamptz
                WHERE workspace_id = ${item.workspaceId}::uuid AND run_id = ${item.runId}::uuid AND lease_owner = ${item.claimToken}`,
          );
          const ok = await runner.advanceClaimedRun({
            workspaceId: item.workspaceId,
            runId: item.runId,
            claimToken: item.claimToken,
            nextNodeId: node.id,
            nextStatus: "waiting_event",
            nextWakeAt: wakeAt,
          });
          if (ok) {
            await logStep(node.id, "waiting_event", { timeout_at: wakeAt });
            waiting += 1;
          }
          settled = true;
          break;
        }

        if (node.type === "conditional_split") {
          const evalScope: Record<string, unknown> = {
            ...profileAttrs,
            person: profileAttrs,
            traits: profileTraits,
            trigger: triggerPayload,
            vars: contextVars,
          };
          let matchedNext: string | null = node.elseNext;
          let matchedLabel = "else";
          for (const br of node.branches) {
            const actual = readSafePath(evalScope, br.field);
            if (evalSplitOp(br.op, actual, br.value)) {
              matchedNext = br.next;
              matchedLabel = br.label;
              break;
            }
          }
          await logStep(node.id, "split", { branch: matchedLabel });
          curId = matchedNext;
          continue;
        }

        if (node.type === "random_split") {
          const bucket = deterministicBucket(`${node.salt}:${item.journeyId}:${node.id}`, item.profileId);
          const total = node.arms.reduce((s, a) => s + a.weightPct, 0);
          let cum = 0;
          let chosen = node.arms[node.arms.length - 1]!;
          for (const arm of node.arms) {
            cum += total > 0 ? (arm.weightPct / total) * 10_000 : 0;
            if (bucket < cum) {
              chosen = arm;
              break;
            }
          }
          if (chosen.isHoldout) {
            await deps.db.execute(
              sql`INSERT INTO cdp_holdout_logs (workspace_id, experiment_id, profile_id, arm, assigned_at)
                  VALUES (${item.workspaceId}::uuid, ${item.journeyId}::uuid, ${item.profileId}::uuid, 'holdout', ${nowIso}::timestamptz)
                  ON CONFLICT DO NOTHING`,
            );
          }
          await logStep(node.id, "random_split", { arm: chosen.key, is_holdout: chosen.isHoldout });
          curId = chosen.next;
          continue;
        }

        if (node.type === "set_variable") {
          if (!FORBIDDEN_KEYS.has(node.key)) {
            contextVars[node.key] = node.value;
            await deps.db.execute(
              sql`UPDATE journey_runs SET context_vars = ${JSON.stringify(contextVars)}::jsonb
                  WHERE workspace_id = ${item.workspaceId}::uuid AND run_id = ${item.runId}::uuid AND lease_owner = ${item.claimToken}`,
            );
          }
          await logStep(node.id, "set_variable", { key: node.key });
          curId = node.next;
          continue;
        }

        if (node.type === "send_message") {
          const nodeStatus = nodeStatuses.get(node.id) ?? "live";
          if (nodeStatus === "draft" || nodeStatus === "disabled") {
            await logStep(node.id, `skipped_${nodeStatus}`);
            curId = node.next;
            continue;
          }
          const sendRes = await options.channelPort.send({
            workspaceId: item.workspaceId,
            journeyId: item.journeyId,
            journeyRunId: item.runId,
            nodeId: node.id,
            profileId: item.profileId,
            channel: node.channel,
            templateVersionId: node.templateVersionId,
            idempotencyKey: `journey:${item.journeyId}:run:${item.runId}:node:${node.id}`,
            contextVars: {
              ...contextVars,
              ...triggerPayload,
              __journey_version_id: item.journeyVersionId,
              ...(graph.exitRules[0]?.eventName ? { __exit_event: graph.exitRules[0].eventName } : {}),
            },
          });
          if (sendRes.status === "deferred") {
            const wakeAt = new Date(now.getTime() + deferRetrySec * 1000).toISOString();
            const ok = await runner.advanceClaimedRun({
              workspaceId: item.workspaceId,
              runId: item.runId,
              claimToken: item.claimToken,
              nextNodeId: node.id,
              nextStatus: "waiting_time",
              nextWakeAt: wakeAt,
            });
            if (ok) {
              await logStep(node.id, "deferred_retry", { wake_at: wakeAt });
              deferred += 1;
            }
            settled = true;
            break;
          }
          if (sendRes.status === "sent" || sendRes.status === "delivered" || sendRes.status === "queued") {
            messagesSent += 1;
          }
          await logStep(node.id, sendRes.status, { send_id: sendRes.sendId, channel: node.channel });
          curId = node.next;
          continue;
        }

        if (node.type === "webhook") {
          const bodyStr = JSON.stringify({
            workspace_id: item.workspaceId,
            journey_id: item.journeyId,
            run_id: item.runId,
            node_id: node.id,
            profile_id: item.profileId,
            occurred_at: nowIso,
            context: contextVars,
          });
          const ts = Math.floor(now.getTime() / 1000);
          const sig = createHmac("sha256", deps.secretKey).update(`${ts}.${bodyStr}`, "utf8").digest("hex");
          const resp = await deps.fetch(node.url, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-archway-timestamp": String(ts),
              "x-archway-signature": `t=${ts},v1=${sig}`,
            },
            body: bodyStr,
            signal: AbortSignal.timeout(5_000),
          });
          await resp.body?.cancel().catch(() => {});
          await logStep(node.id, resp.ok ? "webhook_sent" : "webhook_failed", { status: resp.status });
          curId = node.next;
          continue;
        }

        // Remaining action tiles (`send_to_destination`, `assign_coupon`, `invoke_governed_action`): log cleanly & advance.
        await logStep(node.id, "advanced", { type: node.type });
        curId = node.next;
      }

      if (!settled) {
        const finalStatus = curId === null ? "completed" : "failed";
        const ok = await runner.advanceClaimedRun({
          workspaceId: item.workspaceId,
          runId: item.runId,
          claimToken: item.claimToken,
          nextNodeId: curId ?? item.currentNodeId,
          nextStatus: finalStatus,
          nextWakeAt: null,
        });
        if (ok) {
          await deps.db.execute(
            sql`DELETE FROM journey_exit_subscriptions WHERE workspace_id = ${item.workspaceId}::uuid AND run_id = ${item.runId}::uuid`,
          );
          if (finalStatus === "completed") completed += 1;
          else failed += 1;
        }
      }
    } catch {
      await runner
        .advanceClaimedRun({
          workspaceId: item.workspaceId,
          runId: item.runId,
          claimToken: item.claimToken,
          nextNodeId: item.currentNodeId,
          nextStatus: "failed",
          nextWakeAt: null,
        })
        .catch(() => {});
      failed += 1;
    }
  }

  // Retry any pending exit retractions across workspaces with pending rows.
  const pendingWsRes = await deps.db.execute<{ workspace_id: string }>(
    sql`SELECT DISTINCT workspace_id FROM journey_run_steps WHERE outcome = 'retraction_pending' LIMIT 25`,
  );
  let retractionsRetried = 0;
  for (const row of pendingWsRes.rows) {
    const r = await runner.retryPendingRetractions(String(row.workspace_id), 25);
    retractionsRetried += r.retried.length;
  }

  return {
    claimed: claimed.length,
    completed,
    waiting,
    deferred,
    exited,
    failed,
    messagesSent,
    retractionsRetried,
  };
}

/** Convenience helper returning a fresh workerId for a Connections Journey worker process. */
export const newJourneyWorkerId = (prefix = "conn-journey"): string => `${prefix}:${process.pid}:${randomUUID().slice(0, 8)}`;
