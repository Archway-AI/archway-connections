// The four fake vendors, in ONE separate process, so killing workers never loses the count of what a vendor received.
// For every vendor it keeps, per event index, how many times a request carrying that event was PROCESSED (raw receipts), and when. A real vendor also deduplicates on event id,
// so "effective" delivery is receipts > 0. Faults are injected per request:
//   500 before processing, 429 with Retry-After, a timeout where the vendor never processed, a timeout AFTER processing (the response is lost), a 500 AFTER processing.
// A vendor can also be put in an outage or a 429 storm for a while. The ordered vendor counts events processed before their person's profile.
import { createServer } from "node:http";
import type { IncomingMessage } from "node:http";
import { VENDORS } from "./common.ts";
import type { ChaosItem } from "./common.ts";

const N = Number(process.env.CHAOS_EVENTS);
const PEOPLE = Number(process.env.CHAOS_PEOPLE_TOTAL);
const BASE = Number(process.env.CHAOS_VENDOR_BASE_PORT);
const rates = JSON.parse(process.env.CHAOS_FAULTS ?? "{}") as { p500?: number; p429?: number; pTimeoutLost?: number; pTimeoutProcessed?: number; pAfter500?: number };
const R = { p500: 0.03, p429: 0.02, pTimeoutLost: 0.005, pTimeoutProcessed: 0.005, pAfter500: 0.005, ...rates };
const t0 = Date.now();

type V = { counts: Uint8Array; lastAt: Uint32Array; profiles: Uint8Array; violations: number; outage: { mode: "500" | "429"; until: number } | null; stats: Record<string, number> };
const vendors: V[] = VENDORS.map(() => ({ counts: new Uint8Array(N), lastAt: new Uint32Array(N), profiles: new Uint8Array(PEOPLE), violations: 0, outage: null, stats: { requests: 0, ok: 0, f500: 0, f429: 0, timeout_lost: 0, timeout_processed: 0, after500: 0, outage_responses: 0, items_processed: 0 } }));

const readBody = (req: IncomingMessage) => new Promise<string>((resolve) => { const c: Buffer[] = []; req.on("data", (d: Buffer) => c.push(d)); req.on("end", () => resolve(Buffer.concat(c).toString("utf8"))); });

function process_(v: V, vi: number, items: ChaosItem[]) {
  const now = Date.now() - t0;
  for (const it of items) {
    const idx = Number(it.id.slice(6));
    if (VENDORS[vi]!.ordered) {
      if (it.kind === "profile") v.profiles[it.person] = 1;
      else if (!v.profiles[it.person]) v.violations++;
    }
    if (v.counts[idx]! < 255) v.counts[idx]!++;
    v.lastAt[idx] = now;
  }
  v.stats.items_processed! += items.length;
}

const servers = VENDORS.map((_, vi) => createServer(async (req, res) => {
  const v = vendors[vi]!;
  const url = new URL(req.url ?? "/", "http://x");
  if (url.pathname === "/stats") { res.end(JSON.stringify({ ...v.stats, violations: v.violations })); return; }
  if (url.pathname === "/outage") { const mode = url.searchParams.get("mode"); const ms = Number(url.searchParams.get("ms") ?? 0); v.outage = mode && ms > 0 ? { mode: mode as "500" | "429", until: Date.now() + ms } : null; res.end("{}"); return; }
  if (url.pathname === "/ledger") {
    // Everything the reconciliation needs, without sending 4M numbers: how many events were never processed, and the ones processed more than once.
    let lost = 0; let effective = 0; let rawExtra = 0; const dups: number[][] = [];
    for (let i = 0; i < N; i++) { const c = v.counts[i]!; if (c === 0) lost++; else { effective++; if (c > 1) { rawExtra += c - 1; dups.push([i, c, v.lastAt[i]!]); } } }
    res.end(JSON.stringify({ t0, lost, effective, rawExtra, dupEvents: dups.length, dups: url.searchParams.get("dups") === "1" ? dups : undefined, violations: v.violations, stats: v.stats }));
    return;
  }
  if (url.pathname !== "/ingest") { res.statusCode = 404; res.end(); return; }
  const body = await readBody(req);
  v.stats.requests!++;
  const items = (JSON.parse(body) as { items: ChaosItem[] }).items;
  await new Promise((r) => setTimeout(r, 5 + Math.random() * 30)); // network and vendor time
  if (v.outage && Date.now() < v.outage.until) {
    v.stats.outage_responses!++;
    if (v.outage.mode === "429") { res.writeHead(429, { "retry-after": "1" }); res.end("{}"); } else { res.writeHead(500); res.end("{}"); }
    return;
  }
  const roll = Math.random();
  let edge = R.p429;
  if (roll < edge) { v.stats.f429!++; res.writeHead(429, { "retry-after": "1" }); res.end("{}"); return; }
  if (roll < (edge += R.p500)) { v.stats.f500!++; res.writeHead(500); res.end("{}"); return; }
  if (roll < (edge += R.pTimeoutLost)) { v.stats.timeout_lost!++; setTimeout(() => req.socket.destroy(), 3500); return; } // never processed, never answered
  process_(v, vi, items);
  if (roll < (edge += R.pTimeoutProcessed)) { v.stats.timeout_processed!++; setTimeout(() => req.socket.destroy(), 3500); return; } // processed, answer lost
  if (roll < edge + R.pAfter500) { v.stats.after500!++; res.writeHead(500); res.end("{}"); return; } // processed, then failed
  v.stats.ok!++;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ accepted: items.length }));
}));
for (const [i, s] of servers.entries()) s.listen(BASE + i, "127.0.0.1");
console.log(JSON.stringify({ msg: "vendors listening", base: BASE, rates: R }));
