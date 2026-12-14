// Fake vendor servers on loopback, answering with the shapes the vendors' docs show for success. A fetch wrapper sends each vendor host to its server,
// so the real adapters run unchanged against real HTTP.
import { createServer } from "node:http";
import type { Server } from "node:http";

export type Seen = { vendor: string; method: string; path: string; query: string; headers: Record<string, string>; body: string };

const HOSTS: Record<string, string> = {
  "graph.facebook.com": "meta",
  "www.google-analytics.com": "ga4",
  "region1.google-analytics.com": "ga4",
  "googleads.googleapis.com": "google_ads",
  "datamanager.googleapis.com": "google_ads_dm",
  "oauth2.googleapis.com": "google_oauth",
  "www.googleapis.com": "google_oauth",
  "a.klaviyo.com": "klaviyo",
};

export async function startFakeVendors() {
  const seen: Seen[] = [];
  const servers = new Map<string, { server: Server; port: number }>();
  const answer = (vendor: string, path: string, body: string): { status: number; json?: unknown } => {
    const parsed = (() => { try { return JSON.parse(body) as Record<string, any>; } catch { return {}; } })(); // eslint-disable-line @typescript-eslint/no-explicit-any
    if (vendor === "meta") return { status: 200, json: { events_received: parsed.data?.length ?? 0, messages: [], fbtrace_id: "FakeTrace123" } };
    if (vendor === "ga4") return path.includes("/debug/") ? { status: 200, json: { validationMessages: [] } } : { status: 204 };
    if (vendor === "google_oauth") return { status: 200, json: { access_token: "ya29.fake-access-token", expires_in: 3599, scope: "https://www.googleapis.com/auth/adwords", token_type: "Bearer" } };
    if (vendor === "google_ads") return { status: 200, json: { results: (parsed.conversions ?? []).map(() => ({ conversionAction: "customers/1234567890/conversionActions/1", conversionDateTime: "2026-12-06 10:00:00+00:00" })) } };
    if (vendor === "google_ads_dm") return { status: 200, json: { requestId: "fake-request-id-0001" } };
    if (vendor === "klaviyo") return { status: 202 };
    return { status: 404 };
  };
  for (const vendor of new Set(Object.values(HOSTS))) {
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const url = new URL(req.url ?? "/", "http://x");
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) headers[k] = Array.isArray(v) ? v.join(",") : (v ?? "");
        const body = Buffer.concat(chunks).toString("utf8");
        seen.push({ vendor, method: req.method ?? "GET", path: url.pathname, query: url.search, headers, body });
        const a = answer(vendor, url.pathname, body);
        res.writeHead(a.status, a.json ? { "content-type": "application/json" } : {});
        res.end(a.json ? JSON.stringify(a.json) : undefined);
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    servers.set(vendor, { server, port: (server.address() as { port: number }).port });
  }
  const routedFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const u = new URL(String(input));
    const vendor = HOSTS[u.hostname];
    if (!vendor) throw new Error(`the end-to-end run reached an unexpected host: ${u.hostname}`);
    return fetch(`http://127.0.0.1:${servers.get(vendor)!.port}${u.pathname}${u.search}`, init);
  }) as typeof fetch;
  return {
    seen, fetch: routedFetch,
    by: (vendor: string) => seen.filter((s) => s.vendor === vendor),
    reset: () => { seen.length = 0; },
    async close() { await Promise.all([...servers.values()].map((s) => new Promise<void>((r) => s.server.close(() => r())))); },
  };
}
