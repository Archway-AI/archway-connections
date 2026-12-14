// The worker's small HTTP surface for the platform: /healthz (is the loop alive), /readyz (can it reach the database and is it taking work), /metrics (Prometheus text).
// It binds to loopback unless told otherwise. No secrets and no personal data are served.
import { createServer } from "node:http";
import type { Server } from "node:http";
import { sql } from "drizzle-orm";
import type { Deps } from "./deps.ts";
import { errorFacts } from "./safe-error.ts";
import { safeEqual } from "./secrets.ts";
import { renderMetrics } from "./metrics.ts";
import type { Metrics } from "./metrics.ts";
import type { WorkerState } from "./worker.ts";

export type OpsOptions = { port: number; host?: string; pollMs?: number; metricsCacheMs?: number };

export function startOpsServer(deps: Deps, state: WorkerState, metrics: Metrics, o: OpsOptions): Promise<Server> {
  const poll = o.pollMs ?? 500;
  let cache: { at: number; text: string } | undefined;
  const alive = () => state.lastCycleAt !== null && Date.now() - state.lastCycleAt.getTime() < Math.max(30_000, poll * 20);
  const bindHost = o.host ?? "127.0.0.1";
  const isLoopback = bindHost === "127.0.0.1" || bindHost === "::1" || bindHost === "localhost";
  const server = createServer(async (req, res) => {
    const send = (code: number, body: string, type = "application/json") => { res.writeHead(code, { "content-type": type }); res.end(body); };
    try {
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (path === "/healthz") {
        const ok = alive();
        return send(ok ? 200 : 503, JSON.stringify({ ok, stopping: state.stopping, destinations: state.activeDestinations, cycles: state.cycles, last_work_at: state.lastWorkAt, last_error: state.lastError, last_error_at: state.lastErrorAt }));
      }
      if (path === "/readyz") {
        let db = true;
        try { await Promise.race([deps.db.execute(sql`select 1`), new Promise((_, rej) => setTimeout(() => rej(new Error("timeout")), 2000))]); } catch { db = false; }
        const ready = db && !state.stopping && alive();
        return send(ready ? 200 : 503, JSON.stringify({ ready, database: db, stopping: state.stopping }));
      }
      if (path === "/metrics") {
        if (!isLoopback) {
          const auth = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
          if (!deps.adminKey || !safeEqual(auth, `Bearer ${deps.adminKey}`)) {
            return send(401, JSON.stringify({ error: "unauthorized" }));
          }
        }
        // One scrape at a time reads Postgres; a burst of scrapes shares the answer for a moment.
        if (!cache || Date.now() - cache.at > (o.metricsCacheMs ?? 2000)) cache = { at: Date.now(), text: await renderMetrics(deps.db, metrics) };
        return send(200, cache.text, "text/plain; version=0.0.4");
      }
      send(404, JSON.stringify({ error: "not_found" }));
    } catch (e) { send(500, JSON.stringify({ error: "scrape_failed", detail: errorFacts(e).error })); }
  });
  return new Promise((resolve, reject) => { server.once("error", reject); server.listen(o.port, bindHost, () => resolve(server)); });
}
