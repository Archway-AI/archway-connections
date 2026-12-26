// Cooldowns limit queue warnings. Incidents send once per state change across all workers.
import { EnvCredentialSource } from "@archwayai/connections-sdk";
import { sql } from "drizzle-orm";
import { runWithSystemScope } from "./db/client.ts";
import type { Db } from "./db/client.ts";
import type { Deps } from "./deps.ts";
import { nowOf } from "./deps.ts";
import { claimQuarantines } from "./contracts/review.ts";
import { queueGauges } from "./metrics.ts";
import { errorFacts } from "./safe-error.ts";

type IncidentKind = "delivery_throttled" | "destination_stopped" | "sync_failed";
export type Alert = { workspaceId: string; message: string; value: number; at: Date } & (
  | { kind: "dead_letters" | "lag" | "breaker_open"; destinationId: string; destination: string; type: string }
  | { kind: IncidentKind; resourceId: string; phase: "firing" | "recovered" }
  | { kind: "contract_quarantine"; sourceId: string; planId: string; planVersion: number }
);
export type AlertKind = Alert["kind"];

/** Where alerts go. A Slack webhook is one implementation; a test collects them in memory. */
export interface Notifier {
  readonly workspaceScoped?: boolean;
  notify(alert: Alert): Promise<void>;
}

/** Posts to a Slack incoming webhook. Stub-level on purpose: one text message, no threading, no retries beyond the next evaluation. */
export class SlackWebhookNotifier implements Notifier {
  readonly #url: string;
  readonly #fetch: typeof fetch;
  constructor(url: string, fetchImpl: typeof fetch = fetch) { this.#url = url; this.#fetch = fetchImpl; }
  async notify<T extends { message: string }>(alert: T): Promise<void> {
    const res = await this.#fetch(this.#url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: `[connections] ${alert.message}` }),
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel().catch(() => {});
    if (res.status >= 300 && res.status < 400) throw new Error(`slack webhook refused redirect (${res.status})`);
    if (!res.ok) throw new Error(`slack webhook answered ${res.status}`);
  }
}

export class MemoryNotifier implements Notifier {
  readonly alerts: Alert[] = [];
  async notify(alert: Alert): Promise<void> { this.alerts.push(alert); }
}

/** Once workspace routing is configured, a missing owner must never fall back to a shared channel. */
export function notifierFromEnv(env: Record<string, string | undefined> = process.env, fetchImpl: typeof fetch = fetch): Notifier | undefined {
  if (!Object.keys(env).some(name => /^CONNECTIONS_WS_.+_ALERTS_SLACK_WEBHOOK_URL$/.test(name))) {
    return env.SLACK_WEBHOOK_URL ? new SlackWebhookNotifier(env.SLACK_WEBHOOK_URL, fetchImpl) : undefined;
  }
  const credentials = new EnvCredentialSource(env, { requireRef: true });
  return {
    workspaceScoped: true,
    async notify(alert) {
      const { webhook_url } = await credentials.get({
        workspaceId: alert.workspaceId, destinationId: "alerts", ref: "alerts", type: "slack", keys: ["webhook_url"],
      });
      // Existing queue warnings contain user-defined names. Owner channels only receive IDs and measurements.
      const message = "destination" in alert
        ? `Workspace ${alert.workspaceId} destination ${alert.destinationId} ${alert.kind} (${alert.value})`
        : alert.message;
      await new SlackWebhookNotifier(webhook_url!, fetchImpl).notify({ message });
    },
  };
}

export type AlertConfig = { lagSeconds: number; deadLetters: number; cooldownMs: number };
export const DEFAULT_ALERTS: AlertConfig = { lagSeconds: 300, deadLetters: 1, cooldownMs: 30 * 60_000 };
export function alertConfigFromEnv(env: Record<string, string | undefined> = process.env): AlertConfig {
  const n = (name: string, d: number) => { const v = Number(env[name]); return env[name] && Number.isFinite(v) && v >= 0 ? v : d; };
  return { lagSeconds: n("ALERT_LAG_SECONDS", DEFAULT_ALERTS.lagSeconds), deadLetters: n("ALERT_DEAD_LETTERS", DEFAULT_ALERTS.deadLetters), cooldownMs: n("ALERT_COOLDOWN_MS", DEFAULT_ALERTS.cooldownMs) };
}

/** True for the one evaluator that wins the right to send this alert now. */
async function claimAlert(db: Db, key: string, now: Date, cooldownMs: number, value: number): Promise<boolean> {
  const res = await db.execute(sql`
    insert into alert_state (key, last_sent_at, last_value) values (${key}, ${now}, ${value})
    on conflict (key) do update set last_sent_at = ${now}, last_value = ${value} where alert_state.last_sent_at <= ${new Date(now.getTime() - cooldownMs)}
    returning key`);
  return (res.rowCount ?? 0) > 0;
}

type Incident = { kind: IncidentKind; workspaceId: string; resourceId: string; firing: boolean };
const incidentKey = (i: Incident) => `incident:${i.kind}:${i.workspaceId}:${i.resourceId}`;

/** Incident rows hold the acknowledged phase (0 closed, 1 open). While sending, last_sent_at
 * is a 60-second lease. A crash before acknowledgment leaves the previous phase intact. */
async function notifyIncident(deps: Deps, notifier: Notifier, incident: Incident, now: Date): Promise<Alert | undefined> {
  const key = incidentKey(incident);
  const { kind, workspaceId, resourceId, firing } = incident;
  const prior = firing ? 0 : 1;
  const lease = new Date(+nowOf(deps) + 60_000);
  const claim = await deps.db.execute(sql`
    INSERT INTO alert_state (key, last_sent_at, last_value) VALUES (${key}, ${lease}, ${prior})
    ON CONFLICT (key) DO UPDATE SET last_sent_at = ${lease}
     WHERE alert_state.last_value = ${prior} AND alert_state.last_sent_at <= ${now}
    RETURNING key`);
  if (!claim.rowCount) return;
  const alert: Alert = {
    kind, workspaceId, resourceId, at: now, value: firing ? 1 : 0, phase: firing ? "firing" : "recovered",
    message: `${firing ? "Incident" : "Recovered"} ${kind} in workspace ${workspaceId}, ${kind === "sync_failed" ? "sync" : "destination"} ${resourceId}.`,
  };
  let delivered = false;
  try {
    await notifier.notify(alert);
    delivered = true;
  } catch (e) {
    deps.log?.({ level: "warn", msg: "incident not delivered", workspaceId, kind, ...errorFacts(e) });
  }
  await deps.db.execute(sql`UPDATE alert_state SET last_value = ${delivered ? alert.value : prior}, last_sent_at = ${nowOf(deps)}
    WHERE key = ${key} AND last_sent_at = ${lease} AND last_value = ${prior}`);
  if (delivered) return alert;
}

/** Evaluate the same workspace-scoped conditions after a worker restart. Only drained queues and fresh syncs recover. */
export async function evaluateAlerts(deps: Deps, cfg: AlertConfig = DEFAULT_ALERTS): Promise<Alert[]> {
  const notifier = deps.notifier;
  if (!notifier) return [];
  return runWithSystemScope(async () => {
    const now = nowOf(deps);
    const sent: Alert[] = [];
    const open = await deps.db.execute<{ key: string }>(sql`
      SELECT key FROM alert_state WHERE key LIKE 'incident:%' AND last_value = 1`);
    const active = new Set(open.rows.map(r => r.key));
    const changes: Incident[] = [];
    const warnings: (Alert & { key: string })[] = [];
    for (const g of await queueGauges(deps.db, now)) {
      const drained = g.enabled && !g.paused && !g.pending && !g.in_flight && !g.dead;
      for (const kind of ["delivery_throttled", "destination_stopped"] as const) {
        const firing = g.pending > 0 && (kind === "delivery_throttled" ? g.enabled && g.paused : !g.enabled);
        const incident = { kind, workspaceId: g.workspace_id, resourceId: g.destination_id, firing };
        if ((firing || drained) && firing !== active.has(incidentKey(incident))) changes.push(incident);
      }
      if (!g.enabled) continue;
      const base = { workspaceId: g.workspace_id, destinationId: g.destination_id, destination: g.destination, type: g.type, at: now };
      if (g.breaker && g.breaker !== "closed") warnings.push({ ...base, kind: "breaker_open", key: `breaker:${g.destination_id}`, value: g.breaker === "open" ? 2 : 1, message: `circuit breaker ${g.breaker.replace("_", " ")} for ${g.destination} (${g.type}): the vendor is failing, deliveries are paused and queued` });
      if (g.dead >= Math.max(1, cfg.deadLetters)) warnings.push({ ...base, kind: "dead_letters", key: `dead:${g.destination_id}`, value: g.dead, message: `${g.dead} dead-letter deliveries for ${g.destination} (${g.type}): they ran out of retries and need a look or a replay` });
      if ((g.lag_s ?? 0) > cfg.lagSeconds) warnings.push({ ...base, kind: "lag", key: `lag:${g.destination_id}`, value: Math.round(g.lag_s ?? 0), message: `delivery lag ${Math.round((g.lag_s ?? 0) / 60)} min for ${g.destination} (${g.type}), over the ${Math.round(cfg.lagSeconds / 60)} min limit; ${g.pending} pending` });
    }
    const syncs = await deps.db.execute<{ id: string; workspace_id: string; firing: boolean }>(sql`
      SELECT id, workspace_id, last_run_status = 'error' AS firing FROM retl_syncs
      WHERE enabled AND (last_run_status = 'error' OR (
        last_run_status = 'ok' AND last_run_at >= updated_at AND EXISTS (
          SELECT 1 FROM alert_state a WHERE a.key = 'incident:sync_failed:' || workspace_id || ':' || id
            AND a.last_value = 1)))`);
    for (const sync of syncs.rows) {
      const incident: Incident = { kind: "sync_failed", workspaceId: sync.workspace_id, resourceId: sync.id, firing: sync.firing };
      if (sync.firing !== active.has(incidentKey(incident))) changes.push(incident);
    }
    // Dispatch observed phase changes before cooldown warnings. Keep each owner in order
    // and allow up to four independent routes to progress when a webhook is slow.
    const owners = Map.groupBy(changes, change => change.workspaceId);
    const pending = owners.values();
    const sendNextOwner = async () => {
      for (const batch of pending) {
        for (const change of batch) {
          const alert = await notifyIncident(deps, notifier, change, now);
          if (alert) sent.push(alert);
        }
      }
    };
    const concurrency = notifier.workspaceScoped ? Math.min(4, owners.size) : 1;
    const results = await Promise.allSettled(Array.from({ length: concurrency }, sendNextOwner));
    for (const result of results) if (result.status === "rejected") throw result.reason;
    for (const { key, ...alert } of warnings) {
      if (!(await claimAlert(deps.db, key, now, cfg.cooldownMs, alert.value))) continue;
      try { await notifier.notify(alert); sent.push(alert); } catch (e) {
        // Not delivered: release the claim so the next evaluation tries again.
        await deps.db.execute(sql`delete from alert_state where key = ${key}`);
        deps.log?.({ level: "warn", msg: "alert not delivered", kind: alert.kind, ...errorFacts(e) });
      }
    }
    for (const incident of await claimQuarantines(deps, now)) {
      const { workspace_id: workspaceId, source_id: sourceId, plan_id: planId, plan_version: planVersion, events: value } = incident;
      const alert: Alert = {
        kind: "contract_quarantine", workspaceId, sourceId, planId, planVersion, value, at: now,
        message: `Tracking plan ${planId} revision ${planVersion} quarantined ${value} event(s) from source ${sourceId} in workspace ${workspaceId}. Review contract violations in Studio.`,
      };
      try {
        await notifier.notify(alert);
      } catch (e) {
        await deps.db.execute(sql`UPDATE tracking_plan_violations SET alert_claim = NULL, alert_claim_until = NULL
          WHERE workspace_id = ${workspaceId} AND source_id = ${sourceId} AND alert_claim = ${incident.claim}`);
        deps.log?.({ level: "warn", msg: "quarantine alert not delivered", ...errorFacts(e) });
        continue;
      }
      await deps.db.execute(sql`UPDATE tracking_plan_violations SET alert_claim_until = NULL
        WHERE workspace_id = ${workspaceId} AND source_id = ${sourceId} AND alert_claim = ${incident.claim}`);
      sent.push(alert);
    }
    return sent;
  });
}
