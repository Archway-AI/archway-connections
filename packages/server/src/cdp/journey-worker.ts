// Live Postgres 18 JourneyEngine Timer & Execution Worker:
// Claims due `journey_runs` via `PostgresJourneyRunner.claimDueBatch()` (`FOR UPDATE SKIP LOCKED` + fenced claimToken),
// advances each run through its pinned `journey_versions.graph_json` respecting per-node `draft|live|manual|disabled`
// overlays, dispatches channel actions via `ChannelActionPort` (Campaigns HTTP + local Bell Inbox),
// handles deferred retries, and retries any pending exit retractions.
import { createHmac, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import type { LookupFunction } from "node:net";
import {
  evaluateColumnAccess,
  filterRowByPrivacy,
  filterTraitsByPrivacy,
  JourneyGraphSchema,
  pickRandomSplitArm,
  PostgresJourneyRunner,
} from "@archwayai/connections-cdp";
import type { ChannelActionPort, ColumnAccessContext, JourneyNode, JourneyNodeStatus } from "@archwayai/connections-cdp";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { acquireErasureLocks, canonicalUuid, erasureGuardsForKeys, isProfileTombstoned, profileLockKey } from "../lifecycle.ts";
import { deterministicInAppMessageId } from "./campaigns-channel-port.ts";
import { loadDataGraph } from "./data-graph.ts";

const MAX_NODES_PER_CLAIM = 32;
const MAX_TOTAL_NODES_PER_RUN = 250;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function isPublicIpv4(ip: string): boolean {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127 || a >= 224) return false;
  if (a === 100 && b >= 64 && b <= 127) return false;
  if (a === 169 && b === 254) return false;
  if (a === 172 && b >= 16 && b <= 31) return false;
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return false;
  if (a === 192 && b === 168) return false;
  if (a === 198 && (b === 18 || b === 19)) return false;
  if (a === 198 && b === 51 && c === 100) return false;
  if (a === 203 && b === 0 && c === 113) return false;
  return true;
}

function isPublicIpAddress(raw: string): boolean {
  const ip = raw.toLowerCase().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const v = isIP(ip);
  if (v === 4) return isPublicIpv4(ip);
  if (v !== 6) return false;
  if (ip === "::" || ip === "::1") return false;
  const mappedDotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mappedDotted) return isPublicIpv4(mappedDotted[1]!);
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(ip);
  if (mappedHex) {
    const hi = parseInt(mappedHex[1]!, 16);
    const lo = parseInt(mappedHex[2]!, 16);
    return isPublicIpv4(`${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`);
  }
  const firstHextet = parseInt(ip.split(":")[0] || "0", 16);
  if (!Number.isFinite(firstHextet)) return false;
  if ((firstHextet & 0xfe00) === 0xfc00) return false; // fc00::/7 ULA
  if ((firstHextet & 0xffc0) === 0xfe80) return false; // fe80::/10 link-local
  if ((firstHextet & 0xff00) === 0xff00) return false; // ff00::/8 multicast
  if (ip.startsWith("2001:db8:") || ip.startsWith("2001:0db8:")) return false;
  if (ip.startsWith("64:ff9b:")) return false; // NAT64 well-known prefix
  return true;
}

interface PinnedWebhookTarget {
  readonly url: URL;
  readonly pinnedAddress: string;
  readonly pinnedFamily: 4 | 6;
}

async function resolveSafePublicWebhookTarget(rawUrl: string): Promise<PinnedWebhookTarget | null> {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.origin === "null") return null;
  const host = u.hostname.toLowerCase().replace(/\.+$/, "");
  if (!host || host === "localhost" || host === "metadata" || host === "metadata.google.internal") return null;
  if (host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa")) return null;
  const unbracketed = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (isIP(unbracketed) !== 0) return null;
  try {
    const records = await dnsLookup(host, { all: true });
    if (records.length === 0 || !records.every((r) => isPublicIpAddress(r.address))) return null;
    const first = records[0]!;
    return {
      url: u,
      pinnedAddress: first.address,
      pinnedFamily: first.family === 6 ? 6 : 4,
    };
  } catch {
    return null;
  }
}

/** Pins the exact DNS-validated public IP in the TLS/TCP dial while retaining original SNI + Host validation. */
async function postPinnedWebhook(
  target: PinnedWebhookTarget,
  headers: Record<string, string>,
  bodyStr: string,
  timeoutMs: number,
): Promise<{ ok: boolean; status: number }> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        protocol: "https:",
        hostname: target.url.hostname,
        port: target.url.port ? Number(target.url.port) : 443,
        path: `${target.url.pathname}${target.url.search}`,
        method: "POST",
        servername: target.url.hostname,
        headers: {
          ...headers,
          host: target.url.host,
          "content-length": String(Buffer.byteLength(bodyStr, "utf8")),
        },
        lookup: ((
          _hostname: string,
          opts: unknown,
          cb?: (err: NodeJS.ErrnoException | null, address: string | { address: string; family: number }[], family?: number) => void,
        ) => {
          const callback = typeof opts === "function" ? (opts as NonNullable<typeof cb>) : cb!;
          const wantAll = typeof opts === "object" && opts !== null && (opts as { all?: boolean }).all === true;
          if (wantAll) {
            callback(null, [{ address: target.pinnedAddress, family: target.pinnedFamily }]);
          } else {
            callback(null, target.pinnedAddress, target.pinnedFamily);
          }
        }) as unknown as LookupFunction,
        timeout: timeoutMs,
      },
      (res) => {
        const status = res.statusCode ?? 0;
        res.resume();
        resolve({ ok: status >= 200 && status < 300, status });
      },
    );
    req.on("timeout", () => {
      req.destroy(new Error("webhook request timed out"));
    });
    req.on("error", reject);
    req.end(bodyStr);
  });
}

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

  const leaseSec = Math.max(15, options.leaseSec ?? 60);
  const claimed = await runner.claimDueBatch(options.workerId, options.limit ?? 25, leaseSec);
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
      const profileRow = profRes.rows[0];
      const isSuppressed = !profileRow || profileRow.suppressed_at !== null;
      const profileAttrs: Record<string, unknown> = profileRow?.attributes ?? {};
      const profileTraits: Record<string, unknown> = profileRow?.traits_cache ?? {};

      const graphView = async (context: ColumnAccessContext) => {
        const { graph: dataGraph, isDefault } = await loadDataGraph(deps.db, item.workspaceId);
        return {
          allowProfileId: isDefault || evaluateColumnAccess(dataGraph, dataGraph.parentModel, "profile_id", context).allowed,
          attributes: (row: Record<string, unknown>) => isDefault && context !== "external_sync"
            ? row : filterRowByPrivacy(dataGraph, dataGraph.parentModel, row, context).row,
          traits: (row: Record<string, unknown>) => isDefault ? row : filterTraitsByPrivacy(dataGraph, row, context),
          trigger: isDefault ? triggerPayload : filterRowByPrivacy(dataGraph, "events", { properties: triggerPayload }, context).row.properties ?? {},
        };
      };

      const logStep = async (nodeId: string, outcome: string, detail: Record<string, unknown> = {}) => {
        await deps.db.execute(
          sql`INSERT INTO journey_run_steps (workspace_id, run_id, node_id, outcome, detail, executed_at)
              VALUES (${item.workspaceId}::uuid, ${item.runId}::uuid, ${nodeId}, ${outcome}, ${JSON.stringify(detail)}::jsonb, ${nowIso}::timestamptz)`,
        );
      };

      const renewAndVerifyLease = async (): Promise<boolean> => {
        const leaseNow = nowOf(deps);
        const leaseUntil = new Date(leaseNow.getTime() + leaseSec * 1000).toISOString();
        const r = await deps.db.execute<{ run_id: string }>(
          sql`UPDATE journey_runs
              SET lease_expires_at = ${leaseUntil}::timestamptz, updated_at = ${leaseNow.toISOString()}::timestamptz
              WHERE workspace_id = ${item.workspaceId}::uuid
                AND run_id = ${item.runId}::uuid
                AND lease_owner = ${item.claimToken}
                AND status = 'running'
              RETURNING run_id`,
        );
        return r.rows.length > 0;
      };

      let curId: string | null = item.currentNodeId;
      let steps = 0;
      let totalSteps =
        typeof contextVars.__total_steps === "number" && Number.isFinite(contextVars.__total_steps)
          ? contextVars.__total_steps
          : 0;
      let settled = false;

      while (curId && steps < MAX_NODES_PER_CLAIM && totalSteps < MAX_TOTAL_NODES_PER_RUN) {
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
        totalSteps += 1;

        if (node.type === "entry" || node.type === "path_join") {
          await logStep(node.id, "advanced");
          curId = node.next;
          continue;
        }

        if (node.type === "time_delay") {
          const alreadySleptKey = `__slept:${node.id}`;
          if (contextVars[alreadySleptKey] === true) {
            delete contextVars[alreadySleptKey];
            const resumed = await deps.db.execute<{ run_id: string }>(
              sql`UPDATE journey_runs SET context_vars = ${JSON.stringify(contextVars)}::jsonb
                  WHERE workspace_id = ${item.workspaceId}::uuid AND run_id = ${item.runId}::uuid AND lease_owner = ${item.claimToken} AND status = 'running'
                  RETURNING run_id`,
            );
            if (!resumed.rows[0]) {
              settled = true;
              break;
            }
            await logStep(node.id, "delay_resumed");
            curId = node.next;
            continue;
          }
          const wakeAt = new Date(now.getTime() + node.delaySec * 1000).toISOString();
          contextVars[alreadySleptKey] = true;
          contextVars.__total_steps = totalSteps;
          // Persist sleep marker, target node, waiting status, wake time, and lease release in ONE fenced atomic update.
          const parked = await deps.db.execute<{ run_id: string }>(
            sql`UPDATE journey_runs
                SET context_vars = ${JSON.stringify(contextVars)}::jsonb,
                    current_node_id = ${node.id},
                    status = 'waiting_time',
                    next_wake_at = ${wakeAt}::timestamptz,
                    lease_owner = NULL,
                    lease_expires_at = NULL,
                    updated_at = ${nowIso}::timestamptz
                WHERE workspace_id = ${item.workspaceId}::uuid
                  AND run_id = ${item.runId}::uuid
                  AND lease_owner = ${item.claimToken}
                  AND status = 'running'
                RETURNING run_id`,
          );
          if (parked.rows[0]) {
            await logStep(node.id, "waiting_time", { wake_at: wakeAt });
            waiting += 1;
          }
          settled = true;
          break;
        }

        if (node.type === "hold_until") {
          const waitingKey = `__hold_started:${node.id}`;
          const matchedKey = `__hold_matched:${node.id}`;
          const matchedEvent = typeof contextVars[matchedKey] === "string" ? String(contextVars[matchedKey]) : null;
          if (matchedEvent) {
            const matchedBranch = node.branches.find((b) => b.eventName === matchedEvent);
            delete contextVars[matchedKey];
            delete contextVars[waitingKey];
            delete contextVars.__hold_branches;
            const resumed = await deps.db.execute<{ run_id: string }>(
              sql`UPDATE journey_runs SET context_vars = ${JSON.stringify(contextVars)}::jsonb, timeout_at = NULL
                  WHERE workspace_id = ${item.workspaceId}::uuid AND run_id = ${item.runId}::uuid AND lease_owner = ${item.claimToken} AND status = 'running'
                  RETURNING run_id`,
            );
            if (!resumed.rows[0]) {
              settled = true;
              break;
            }
            await logStep(node.id, "hold_matched", { event_name: matchedEvent });
            curId = matchedBranch ? matchedBranch.next : node.timeoutNext;
            continue;
          }
          if (contextVars[waitingKey] === true) {
            delete contextVars[waitingKey];
            delete contextVars.__hold_branches;
            const resumed = await deps.db.execute<{ run_id: string }>(
              sql`UPDATE journey_runs SET context_vars = ${JSON.stringify(contextVars)}::jsonb, timeout_at = NULL
                  WHERE workspace_id = ${item.workspaceId}::uuid AND run_id = ${item.runId}::uuid AND lease_owner = ${item.claimToken} AND status = 'running'
                  RETURNING run_id`,
            );
            if (!resumed.rows[0]) {
              settled = true;
              break;
            }
            await logStep(node.id, "hold_timed_out");
            curId = node.timeoutNext;
            continue;
          }
          const wakeAt = new Date(now.getTime() + node.timeoutSec * 1000).toISOString();
          contextVars[waitingKey] = true;
          contextVars.__hold_branches = node.branches.map((b) => b.eventName);
          contextVars.__total_steps = totalSteps;
          // Register hold context and transition to waiting_event in ONE fenced atomic update (zero missed wake window).
          const parked = await deps.db.execute<{ run_id: string }>(
            sql`UPDATE journey_runs
                SET context_vars = ${JSON.stringify(contextVars)}::jsonb,
                    timeout_at = ${wakeAt}::timestamptz,
                    current_node_id = ${node.id},
                    status = 'waiting_event',
                    next_wake_at = ${wakeAt}::timestamptz,
                    lease_owner = NULL,
                    lease_expires_at = NULL,
                    updated_at = ${nowIso}::timestamptz
                WHERE workspace_id = ${item.workspaceId}::uuid
                  AND run_id = ${item.runId}::uuid
                  AND lease_owner = ${item.claimToken}
                  AND status = 'running'
                RETURNING run_id`,
          );
          if (parked.rows[0]) {
            await logStep(node.id, "waiting_event", { timeout_at: wakeAt });
            waiting += 1;
          }
          settled = true;
          break;
        }

        if (node.type === "conditional_split") {
          const view = await graphView("segmentation");
          const attributes = view.attributes(profileAttrs);
          const evalScope: Record<string, unknown> = {
            ...attributes,
            person: attributes,
            traits: view.traits(profileTraits),
            trigger: view.trigger,
            vars: view.attributes(contextVars),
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
          const picked = pickRandomSplitArm(node, item.profileId);
          await deps.db.execute(
            sql`INSERT INTO cdp_holdout_logs (workspace_id, audience_id, profile_id, arm, bucket, assigned_at)
                VALUES (${item.workspaceId}::uuid, ${item.journeyId}::uuid, ${item.profileId}::uuid, ${picked.isHoldout ? "holdout" : "treatment"}, ${picked.bucket}, ${nowIso}::timestamptz)
                ON CONFLICT DO NOTHING`,
          );
          await logStep(node.id, "random_split", { arm: picked.key, is_holdout: picked.isHoldout, bucket: picked.bucket });
          curId = picked.next;
          continue;
        }

        if (node.type === "set_variable") {
          if (!FORBIDDEN_KEYS.has(node.key)) {
            contextVars[node.key] = node.value;
            const updated = await deps.db.execute<{ run_id: string }>(
              sql`UPDATE journey_runs SET context_vars = ${JSON.stringify(contextVars)}::jsonb
                  WHERE workspace_id = ${item.workspaceId}::uuid AND run_id = ${item.runId}::uuid AND lease_owner = ${item.claimToken} AND status = 'running'
                  RETURNING run_id`,
            );
            if (!updated.rows[0]) {
              settled = true;
              break;
            }
          }
          await logStep(node.id, "set_variable", { key: node.key });
          curId = node.next;
          continue;
        }

        if (node.type === "send_message") {
          // Fail closed: unconfigured send nodes default to `draft` until explicitly promoted to `live` or `manual`.
          const nodeStatus = nodeStatuses.get(node.id) ?? "draft";
          if (nodeStatus === "draft" || nodeStatus === "disabled") {
            await logStep(node.id, `skipped_${nodeStatus}`);
            curId = node.next;
            continue;
          }
          if (isSuppressed) {
            await logStep(node.id, "suppressed", { channel: node.channel, reason: "profile_suppressed" });
            curId = node.next;
            continue;
          }
          // Renew and verify lease ownership + tombstone fresh right before any send side effect.
          if ((await isProfileTombstoned(deps.db, item.workspaceId, item.profileId)) || !(await renewAndVerifyLease())) {
            settled = true;
            break;
          }
          const idempotencyKey = `journey:${item.journeyId}:run:${item.runId}:node:${node.id}`;
          const view = await graphView("personalization");
          const personalContext = view.attributes(contextVars);
          if (nodeStatus === "manual" && (node.channel === "in_app_feed" || node.channel === "in_app_modal")) {
            const profileId = canonicalUuid(item.profileId);
            const messageId = deterministicInAppMessageId(item.workspaceId, idempotencyKey);
            const payloadJson = JSON.stringify({
              template_version_id: node.templateVersionId,
              node_id: node.id,
              ...(typeof personalContext.title === "string" ? { title: personalContext.title } : {}),
              ...(typeof personalContext.body === "string" ? { body: personalContext.body } : {}),
            });
            const lockKeys = [
              ...new Set([
                ...erasureGuardsForKeys(item.workspaceId, [`uid:${profileId}`]).lockKeys,
                profileLockKey(item.workspaceId, profileId),
              ]),
            ];
            const queued = await deps.db.transaction(async (rawTx) => {
              const txDb = rawTx as unknown as Db;
              await acquireErasureLocks(txDb, lockKeys);
              if (await isProfileTombstoned(txDb, item.workspaceId, profileId)) return false;
              const parked = await txDb.execute<{ run_id: string }>(
                sql`UPDATE journey_runs
                    SET current_node_id = ${node.id},
                        status = 'awaiting_review',
                        next_wake_at = NULL,
                        lease_owner = NULL,
                        lease_expires_at = NULL,
                        updated_at = ${nowIso}::timestamptz
                    WHERE workspace_id = ${item.workspaceId}::uuid
                      AND run_id = ${item.runId}::uuid
                      AND lease_owner = ${item.claimToken}
                      AND status = 'running'
                    RETURNING run_id`,
              );
              if (!parked.rows[0]) return false;
              await txDb.execute(
                sql`INSERT INTO in_app_messages (
                      workspace_id, message_id, profile_id, feed_id, source_module, journey_run_id, payload_json, delivery_status, created_at
                    ) VALUES (
                      ${item.workspaceId}::uuid, ${messageId}::uuid, ${profileId}::uuid, 'default', 'journeys', ${item.runId}::uuid, ${payloadJson}::jsonb, 'queued', ${nowIso}::timestamptz
                    )
                    ON CONFLICT (workspace_id, message_id) DO NOTHING`,
              );
              return true;
            });
            if (queued) {
              await logStep(node.id, "held_for_review", { send_id: `inapp:${messageId}`, channel: node.channel });
              waiting += 1;
            }
            settled = true;
            break;
          }
          const sendRes = await options.channelPort.send({
            workspaceId: item.workspaceId,
            journeyId: item.journeyId,
            journeyRunId: item.runId,
            nodeId: node.id,
            profileId: item.profileId,
            channel: node.channel,
            templateVersionId: node.templateVersionId,
            idempotencyKey,
            contextVars: {
              ...personalContext,
              trigger: view.trigger,
              ...(typeof contextVars.__cycle_id === "string" ? { __cycle_id: contextVars.__cycle_id } : {}),
              __journey_version_id: item.journeyVersionId,
              __node_mode: nodeStatus,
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
          if (sendRes.status === "held_for_review") {
            const ok = await runner.advanceClaimedRun({
              workspaceId: item.workspaceId,
              runId: item.runId,
              claimToken: item.claimToken,
              nextNodeId: node.id,
              nextStatus: "awaiting_review",
              nextWakeAt: null,
            });
            if (ok) {
              await logStep(node.id, "held_for_review", { send_id: sendRes.sendId, channel: node.channel });
              waiting += 1;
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
          const nodeStatus = nodeStatuses.get(node.id) ?? "draft";
          if (nodeStatus === "draft" || nodeStatus === "disabled") {
            await logStep(node.id, `skipped_${nodeStatus}`);
            curId = node.next;
            continue;
          }
          if (nodeStatus === "manual") {
            await logStep(node.id, "skipped_manual_review_required");
            curId = node.next;
            continue;
          }
          if (isSuppressed) {
            await logStep(node.id, "suppressed", { reason: "profile_suppressed" });
            curId = node.next;
            continue;
          }
          if ((await isProfileTombstoned(deps.db, item.workspaceId, item.profileId)) || !(await renewAndVerifyLease())) {
            settled = true;
            break;
          }
          const target = await resolveSafePublicWebhookTarget(node.url);
          if (!target) {
            await logStep(node.id, "webhook_blocked_ssrf");
            curId = node.next;
            continue;
          }
          const publicContext: Record<string, unknown> = {};
          for (const [k, v] of Object.entries(contextVars)) {
            if (!k.startsWith("__") && !FORBIDDEN_KEYS.has(k)) publicContext[k] = v;
          }
          const view = await graphView("external_sync");
          const safeContext = view.attributes(publicContext);
          const bodyStr = JSON.stringify({
            workspace_id: item.workspaceId,
            journey_id: item.journeyId,
            run_id: item.runId,
            node_id: node.id,
            ...(view.allowProfileId ? { profile_id: item.profileId } : {}),
            occurred_at: nowIso,
            context: safeContext,
          });
          const ts = Math.floor(now.getTime() / 1000);
          const derivedKey = createHmac("sha256", deps.secretKey)
            .update(`archway:cdp:journey-webhook-v1:${item.workspaceId}`, "utf8")
            .digest();
          const sig = createHmac("sha256", derivedKey).update(`${ts}.${bodyStr}`, "utf8").digest("hex");
          const webhookHeaders = {
            "content-type": "application/json",
            "x-archway-timestamp": String(ts),
            "x-archway-signature": `t=${ts},v1=${sig}`,
          };
          let webhookResp: { ok: boolean; status: number };
          if (deps.fetch === globalThis.fetch) {
            webhookResp = await postPinnedWebhook(target, webhookHeaders, bodyStr, 5_000);
          } else {
            const resp = await deps.fetch(node.url, {
              method: "POST",
              redirect: "error",
              headers: webhookHeaders,
              body: bodyStr,
              signal: AbortSignal.timeout(5_000),
            });
            await resp.body?.cancel().catch(() => {});
            webhookResp = { ok: resp.ok, status: resp.status };
          }
          await logStep(node.id, webhookResp.ok ? "webhook_sent" : "webhook_failed", { status: webhookResp.status });
          curId = node.next;
          continue;
        }

        // Remaining action tiles (`send_to_destination`, `assign_coupon`, `invoke_governed_action`): log cleanly & advance.
        await logStep(node.id, "advanced", { type: node.type });
        curId = node.next;
      }

      if (!settled) {
        if (curId !== null && totalSteps < MAX_TOTAL_NODES_PER_RUN) {
          // Per-claim step budget reached on a valid multi-node graph (>32 immediate nodes):
          // checkpoint current_node_id + total step count and yield immediately for the next worker cycle.
          contextVars.__total_steps = totalSteps;
          const yielded = await deps.db.execute<{ run_id: string }>(
            sql`UPDATE journey_runs
                SET context_vars = ${JSON.stringify(contextVars)}::jsonb,
                    current_node_id = ${curId},
                    status = 'waiting_time',
                    next_wake_at = ${nowIso}::timestamptz,
                    lease_owner = NULL,
                    lease_expires_at = NULL,
                    updated_at = ${nowIso}::timestamptz
                WHERE workspace_id = ${item.workspaceId}::uuid
                  AND run_id = ${item.runId}::uuid
                  AND lease_owner = ${item.claimToken}
                  AND status = 'running'
                RETURNING run_id`,
          );
          if (yielded.rows[0]) {
            waiting += 1;
          }
        } else {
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
