// First-party collect proxy: a Web Fetch handler for Cloudflare Workers, Vercel Edge, Deno, Bun and Node.
// Serving the collector from the site's own domain keeps the SDK first-party. The proxy forwards only collection routes,
// never forwards cookies, and refuses upstream redirects.

export interface FirstPartyCollectOptions {
  /** The Connections collector origin, such as `https://collect.archway.example`. Must be https unless it is loopback. */
  upstreamOrigin: string;
  /** Cross-origin callers allowed to use the proxy. Same-origin calls are always allowed. */
  allowedOrigins?: readonly string[];
  /** A mount prefix such as `/collect`, stripped before the route check. */
  pathPrefix?: string;
  fetch?: typeof fetch;
  /** Largest request body forwarded. Default 512 KiB, the collector's own limit. */
  maxBodyBytes?: number;
  /** Client IP for runtimes whose `Request` carries none in headers (Node). Default: `X-Real-IP`, then last `X-Forwarded-For` hop (plus `CF-Connecting-IP` only when `trustCloudflareHeaders: true`). */
  clientIp?: (request: Request) => string | undefined;
  /** Trust `CF-Connecting-IP` when running behind Cloudflare. Default false so non-Cloudflare hosts cannot spoof `CF-Connecting-IP`; supply `clientIp` on hosts without a trusted proxy stripping `X-Real-IP`/`X-Forwarded-For`. */
  trustCloudflareHeaders?: boolean;
  /** Forward incoming `Authorization` header to the collector. Default false so site session Bearer JWTs never leak upstream. */
  forwardAuthorization?: boolean;
}

const POST_PATHS = new Set(["/v1/batch", "/v1/b", "/v1/track", "/v1/t", "/v1/page", "/v1/p", "/v1/identify", "/v1/i", "/v1/consent"]);
const SETTINGS_PATH = /^\/v1\/projects\/[A-Za-z0-9_.-]{1,256}\/settings$/;
const BASE_FORWARD_HEADERS = ["content-type", "content-encoding", "x-write-key", "user-agent"];
const RETURN_HEADERS = ["content-type", "retry-after"];
const LOOPBACK = /^(localhost|127\.0\.0\.1|\[::1\])$/;
const IP = /^[0-9A-Fa-f:.]{2,45}$/;

function parseUpstream(raw: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new TypeError("upstreamOrigin must be an absolute URL");
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && LOOPBACK.test(u.hostname))) throw new TypeError("upstreamOrigin must use https (http only for loopback)");
  if (u.username || u.password || u.search || u.hash || u.pathname !== "/") throw new TypeError("upstreamOrigin must be a bare origin");
  return u.origin;
}

function defaultClientIp(req: Request, trustCf: boolean): string | undefined {
  const h = req.headers;
  const xff = h.get("x-forwarded-for");
  return (trustCf ? h.get("cf-connecting-ip") : null) ?? h.get("x-real-ip") ?? xff?.slice(xff.lastIndexOf(",") + 1);
}

async function readCapped(req: Request, max: number): Promise<Uint8Array | undefined> {
  if (!req.body) return new Uint8Array();
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      return undefined;
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.byteLength;
  }
  return out;
}

export function createFirstPartyCollectHandler(opts: FirstPartyCollectOptions): (request: Request) => Promise<Response> {
  const upstream = parseUpstream(opts.upstreamOrigin);
  const allowed = new Set((opts.allowedOrigins ?? []).map((o) => new URL(o).origin));
  const prefix = (opts.pathPrefix ?? "").replace(/\/+$/, "");
  if (prefix && !/^\/[A-Za-z0-9_\-/]+$/.test(prefix)) throw new TypeError("pathPrefix must be a plain path such as /collect");
  const doFetch = opts.fetch ?? fetch;
  const maxBody = opts.maxBodyBytes ?? 512 * 1024;
  const trustCf = opts.trustCloudflareHeaders === true;
  const forwardAuth = opts.forwardAuthorization === true;
  const forwardHeaders = forwardAuth ? [...BASE_FORWARD_HEADERS, "authorization"] : BASE_FORWARD_HEADERS;
  const clientIp = opts.clientIp ?? ((req: Request) => defaultClientIp(req, trustCf));

  return async (req) => {
    const url = new URL(req.url);
    const origin = req.headers.get("origin");
    const cors = new Headers({ Vary: "Origin" });
    const reply = (status: number, error: string) => {
      cors.set("Content-Type", "application/json");
      return new Response(JSON.stringify({ error }), { status, headers: cors });
    };

    // `new URL` resolves dot segments, so check the raw request target too.
    const rawPath = req.url.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "").split(/[?#]/)[0] ?? "";
    if (/\.\.|%2e|%2f|%5c|\\|\/\//i.test(rawPath)) return reply(404, "not_found");
    let path = url.pathname;
    if (prefix) {
      if (!path.startsWith(prefix + "/")) return reply(404, "not_found");
      path = path.slice(prefix.length);
    }
    const isSettings = SETTINGS_PATH.test(path);
    if (!POST_PATHS.has(path) && !isSettings) return reply(404, "not_found");
    const method = isSettings ? "GET" : "POST";

    if (origin && origin !== url.origin) {
      if (!allowed.has(origin)) return reply(403, "origin_not_allowed");
      cors.set("Access-Control-Allow-Origin", origin);
    }
    if (req.method === "OPTIONS") {
      cors.set("Access-Control-Allow-Methods", `${method}, OPTIONS`);
      cors.set("Access-Control-Allow-Headers", forwardAuth ? "Content-Type, Content-Encoding, X-Write-Key, Authorization" : "Content-Type, Content-Encoding, X-Write-Key");
      cors.set("Access-Control-Max-Age", "600");
      return new Response(null, { status: 204, headers: cors });
    }
    if (req.method !== method) {
      cors.set("Allow", `${method}, OPTIONS`);
      return reply(405, "method_not_allowed");
    }

    let body: Uint8Array | undefined;
    if (method === "POST") {
      if (Number(req.headers.get("content-length") ?? 0) > maxBody) return reply(413, "payload_too_large");
      body = await readCapped(req, maxBody);
      if (!body) return reply(413, "payload_too_large");
    }

    // Headers are built from an allowlist, so Cookie and site Authorization headers never leak to the collector by default.
    const headers = new Headers();
    for (const name of forwardHeaders) {
      const v = req.headers.get(name);
      if (v !== null) headers.set(name, v);
    }
    const ip = clientIp(req)?.trim();
    if (ip && IP.test(ip)) headers.set("x-forwarded-for", ip);

    let res: Response;
    try {
      res = await doFetch(upstream + path, { method, headers, body: body as BodyInit | undefined, redirect: "manual" });
    } catch {
      return reply(502, "upstream_unavailable");
    }
    if (res.type === "opaqueredirect" || (res.status >= 300 && res.status < 400)) {
      await res.body?.cancel().catch(() => {});
      return reply(502, "upstream_redirect_refused");
    }
    // Upstream Set-Cookie and every other header stay behind; the site's domain never gets collector cookies.
    for (const name of RETURN_HEADERS) {
      const v = res.headers.get(name);
      if (v !== null) cors.set(name, v);
    }
    return new Response(res.status === 204 || res.status === 205 ? null : res.body, { status: res.status, headers: cors });
  };
}
