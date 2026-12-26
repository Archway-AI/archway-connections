// Alerts: dead letters, lag over a threshold, a breaker that is open or probing. `evaluateAlerts` looks at the queue gauges and sends each firing alert through a Notifier,
// at most once per cooldown per alert, even with many workers evaluating (the claim is one row in Postgres). Messages hold destination names and numbers, never event data.
import { sql } from "drizzle-orm";
import { runWithSystemScope } from "./db/client.ts";
import type { Db } from "./db/client.ts";
import type { Deps } from "./deps.ts";
import { nowOf } from "./deps.ts";
import { claimQuarantines } from "./contracts/review.ts";
import { queueGauges } from "./metrics.ts";
import { errorFacts } from "./safe-error.ts";

export type Alert = { message: string; value: number; at: Date } & (
  | { kind: "dead_letters" | "lag" | "breaker_open"; destinationId: string; destination: string; type: string }
  | { kind: "contract_quarantine"; workspaceId: string; sourceId: string; planId: string; planVersion: number }
);
export type AlertKind = Alert["kind"];

/** Where alerts go. A Slack webhook is one implementation; a test collects them in memory. */
export interface Notifier {
  notify(alert: Alert): Promise<void>;
}

/** Posts to a Slack incoming webhook. Stub-level on purpose: one text message, no threading, no retries beyond the next evaluation. */
export class SlackWebhookNotifier implements Notifier {
  readonly #url: string;
  readonly #fetch: typeof fetch;
  constructor(url: string, fetchImpl: typeof fetch = fetch) { this.#url = url; this.#fetch = fetchImpl; }
  async notify(alert: Alert): Promise<void> {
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

/** SLACK_WEBHOOK_URL turns alerts on. The URL is a secret: it comes from the environment and is never logged. */
export const notifierFromEnv = (env: Record<string, string | undefined> = process.env, fetchImpl: typeof fetch = fetch): Notifier | undefined => (env.SLACK_WEBHOOK_URL ? new SlackWebhookNotifier(env.SLACK_WEBHOOK_URL, fetchImpl) : undefined);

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

/** Looks at every enabled destination and sends the alerts that fire and are not in cooldown. Returns what it sent. */
export async function evaluateAlerts(deps: Deps, cfg: AlertConfig = DEFAULT_ALERTS): Promise<Alert[]> {
  const notifier = deps.notifier;
  if (!notifier) return [];
  return runWithSystemScope(async () => {
    const now = nowOf(deps);
    const sent: Alert[] = [];
    for (const g of await queueGauges(deps.db, now)) {
      if (!g.enabled) continue;
      const base = { destinationId: g.destination_id, destination: g.destination, type: g.type, at: now };
      const firing: (Alert & { key: string })[] = [];
      if (g.breaker && g.breaker !== "closed") firing.push({ ...base, kind: "breaker_open", key: `breaker:${g.destination_id}`, value: g.breaker === "open" ? 2 : 1, message: `circuit breaker ${g.breaker.replace("_", " ")} for ${g.destination} (${g.type}): the vendor is failing, deliveries are paused and queued` });
      if (g.dead >= Math.max(1, cfg.deadLetters)) firing.push({ ...base, kind: "dead_letters", key: `dead:${g.destination_id}`, value: g.dead, message: `${g.dead} dead-letter deliveries for ${g.destination} (${g.type}): they ran out of retries and need a look or a replay` });
      if ((g.lag_s ?? 0) > cfg.lagSeconds) firing.push({ ...base, kind: "lag", key: `lag:${g.destination_id}`, value: Math.round(g.lag_s ?? 0), message: `delivery lag ${Math.round((g.lag_s ?? 0) / 60)} min for ${g.destination} (${g.type}), over the ${Math.round(cfg.lagSeconds / 60)} min limit; ${g.pending} pending` });
      for (const { key, ...alert } of firing) {
        if (!(await claimAlert(deps.db, key, now, cfg.cooldownMs, alert.value))) continue;
        try { await notifier.notify(alert); sent.push(alert); } catch (e) {
          // Not delivered: release the claim so the next evaluation tries again.
          await deps.db.execute(sql`delete from alert_state where key = ${key}`);
          deps.log?.({ level: "warn", msg: "alert not delivered", kind: alert.kind, ...errorFacts(e) });
        }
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
