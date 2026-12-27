// Shared SSRF guard: full 128-bit IPv6 + IPv4 private/reserved classification, hostname blocking, and DNS lookup validation.
import { lookup as dnsLookup } from "node:dns/promises";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { Agent as HttpsAgent, request as httpsRequest } from "node:https";
import { isIP } from "node:net";
import { Readable } from "node:stream";

/** Returns true if an IPv4 dotted-quad string falls in any private, loopback, link-local, metadata, CGNAT, documentation, or multicast/reserved range. */
export function isPrivateIpv4(ip: string): boolean {
  const parts = ip.split(".").map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b, c] = parts as [number, number, number, number];
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT / Tailscale (100.64.0.0/10)
  if (a === 169 && b === 254) return true; // Link-local / cloud metadata (169.254.0.0/16)
  if (a === 172 && b >= 16 && b <= 31) return true; // RFC1918
  if (a === 192 && b === 168) return true; // RFC1918
  if (a === 192 && b === 0 && (c === 0 || c === 2)) return true; // IETF protocol / TEST-NET-1
  if (a === 198 && (b === 18 || b === 19)) return true; // Benchmarking
  if (a === 198 && b === 51 && c === 100) return true; // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true; // TEST-NET-3
  if (a >= 224) return true; // Multicast & reserved (224.0.0.0/4+)
  return false;
}

/** Parses an IPv6 literal (with optional `::` compression and/or embedded dotted IPv4 tail) into 8 16-bit big-endian groups. */
function parseIpv6Groups(rawHost: string): number[] | null {
  const withoutZone = rawHost.split("%")[0]!.toLowerCase();
  const doubleColonParts = withoutZone.split("::");
  if (doubleColonParts.length > 2) return null;

  const expandHalf = (part: string): number[] | null => {
    if (!part) return [];
    const tokens = part.split(":");
    const out: number[] = [];
    for (let idx = 0; idx < tokens.length; idx++) {
      const tok = tokens[idx]!;
      if (tok.includes(".")) {
        if (idx !== tokens.length - 1) return null;
        const v4 = tok.split(".").map(Number);
        if (v4.length !== 4 || v4.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
        out.push(((v4[0]! << 8) | v4[1]!) >>> 0, ((v4[2]! << 8) | v4[3]!) >>> 0);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null;
        out.push(parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = expandHalf(doubleColonParts[0]!);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = expandHalf(doubleColonParts[0]!);
  const right = expandHalf(doubleColonParts[1]!);
  if (!left || !right) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...Array<number>(missing).fill(0), ...right];
}

function ipv4FromTwoGroups(hi: number, lo: number): string {
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Returns true if an IPv6 literal is private, loopback, link-local, multicast, NAT64, 6to4, Teredo, discard, documentation,
 * or embeds any IPv4 address via IPv4-mapped (`::ffff:0:0/96`), IPv4-compatible (`::/96`), or SIIT IPv4-translated (`::ffff:0:0:0/96`).
 */
export function isPrivateIpv6(rawHost: string): boolean {
  const g = parseIpv6Groups(rawHost);
  if (!g) return true; // Fail closed on unparseable IPv6
  const [g0, g1, g2, g3, g4, g5, g6, g7] = g as [number, number, number, number, number, number, number, number];
  const zero0to4 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  // ::/128 (unspecified), ::1/128 (loopback), ::/96 (deprecated IPv4-compatible IPv6 such as ::7f00:1 / ::127.0.0.1)
  if (zero0to4 && g5 === 0) return true;
  // ::ffff:0:0/96 (IPv4-mapped IPv6)
  if (zero0to4 && g5 === 0xffff) return isPrivateIpv4(ipv4FromTwoGroups(g6, g7));
  // ::ffff:0:0:0/96 (SIIT IPv4-translated IPv6)
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) {
    return isPrivateIpv4(ipv4FromTwoGroups(g6, g7));
  }
  // 64:ff9b::/96 and 64:ff9b:1::/48 (NAT64 well-known and local-use prefixes)
  if (g0 === 0x0064 && g1 === 0xff9b && ((g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) || g2 === 0x0001)) return true;
  // 100::/64 (RFC 6666 discard-only)
  if (g0 === 0x0100 && g1 === 0 && g2 === 0 && g3 === 0) return true;
  // 2001::/32 (Teredo tunneling — embeds IPv4 addresses)
  if (g0 === 0x2001 && g1 === 0x0000) return true;
  // 2001:db8::/32 (documentation)
  if (g0 === 0x2001 && g1 === 0x0db8) return true;
  // 2002::/16 (6to4 — embeds IPv4 in groups 1..2; block all 6to4 or embedded private IPv4)
  if (g0 === 0x2002) return true;
  // fc00::/7 (Unique Local Addresses)
  if ((g0 & 0xfe00) === 0xfc00) return true;
  // fe80::/10 (Link-local)
  if ((g0 & 0xffc0) === 0xfe80) return true;
  // ff00::/8 (Multicast)
  if ((g0 & 0xff00) === 0xff00) return true;
  return false;
}

/** Returns true if a literal IPv4 or IPv6 address is private, loopback, link-local, or reserved. */
export function isPrivateIp(ip: string): boolean {
  const unbracketed = ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
  const v = isIP(unbracketed);
  if (v === 4) return isPrivateIpv4(unbracketed);
  if (v === 6) return isPrivateIpv6(unbracketed);
  return true;
}

/** Returns true if a hostname or literal IP is localhost, metadata, local/internal DNS, or a private/reserved IP. */
export function isBlockedHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/(?<!\.)\.+$/, "");
  if (!host) return true;
  if (host === "localhost" || host === "metadata" || host === "metadata.google.internal") return true;
  if (host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".home.arpa")) return true;
  const unbracketed = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const ipVersion = isIP(unbracketed);
  if (ipVersion === 4) return isPrivateIpv4(unbracketed);
  if (ipVersion === 6) return isPrivateIpv6(unbracketed);
  return false;
}

export type DnsLookupFn = (hostname: string) => Promise<readonly { address: string; family: number }[]>;

const defaultDnsLookup: DnsLookupFn = async (hostname) => dnsLookup(hostname, { all: true, verbatim: true });

export type ResolvedAddress = { readonly address: string; readonly family: 4 | 6 };

export type PublicDnsResolution =
  | { readonly ok: true; readonly address: string; readonly family: 4 | 6; readonly addresses: readonly ResolvedAddress[] }
  | { readonly ok: false; readonly kind: "blocked" | "lookup_failed"; readonly error: string };

/**
 * Resolves `hostname` via DNS, verifies EVERY returned A/AAAA record is a public unicast IP,
 * and returns all validated addresses so pinned sockets support dual-stack Happy Eyeballs without DNS rebinding.
 */
export async function resolvePublicDns(hostname: string, lookupFn: DnsLookupFn = defaultDnsLookup): Promise<PublicDnsResolution> {
  const host = hostname.toLowerCase().replace(/(?<!\.)\.+$/, "");
  if (isBlockedHostname(host)) return { ok: false, kind: "blocked", error: `host ${hostname} is private or reserved` };
  const unbracketed = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  const ipVer = isIP(unbracketed);
  if (ipVer === 4 || ipVer === 6) {
    const rec: ResolvedAddress = { address: unbracketed, family: ipVer };
    return { ok: true, address: rec.address, family: rec.family, addresses: [rec] };
  }
  let records: readonly { address: string; family: number }[];
  try {
    records = await lookupFn(host);
  } catch {
    return { ok: false, kind: "lookup_failed", error: `host ${hostname} could not be resolved` };
  }
  if (!records || records.length === 0) return { ok: false, kind: "lookup_failed", error: `host ${hostname} resolved to no addresses` };
  const validated: ResolvedAddress[] = [];
  for (const rec of records) {
    if (isPrivateIp(rec.address)) {
      return { ok: false, kind: "blocked", error: `host ${hostname} resolved to private or reserved address` };
    }
    validated.push({ address: rec.address, family: rec.family === 6 ? 6 : 4 });
  }
  const first = validated[0]!;
  return { ok: true, address: first.address, family: first.family, addresses: validated };
}

/**
 * Resolves `hostname` via DNS and verifies every returned A/AAAA record is a public unicast IP.
 * Returns an error string when any resolved IP is private/reserved (or DNS returns no addresses), else `undefined`.
 */
export async function publicDnsProblem(hostname: string, lookupFn: DnsLookupFn = defaultDnsLookup): Promise<string | undefined> {
  const res = await resolvePublicDns(hostname, lookupFn);
  return res.ok ? undefined : res.error;
}

export type PinnedFetch = typeof fetch & {
  /** Destroys all sockets held by this pinned transport's scoped connection pool. */
  close(): void;
};

/**
 * Returns a `fetch`-compatible transport that pins every socket connection for `expectedHostname` directly
 * to pre-validated public IP(s) via Node's native `http`/`https` `lookup` hook while preserving
 * the `Host` header, Happy Eyeballs multi-address fallback, RFC 6066 TLS SNI (`servername` for DNS names only),
 * certificate hostname verification, `AbortSignal`, manual redirects, and per-pin keep-alive pooling
 * isolated from Node's shared `globalAgent`.
 */
export function createPinnedFetch(
  expectedHostname: string,
  target: string | readonly ResolvedAddress[],
  family?: 4 | 6,
): PinnedFetch {
  const normalizedHost = expectedHostname.toLowerCase().replace(/(?<!\.)\.+$/, "");
  const pinnedRecords: readonly ResolvedAddress[] =
    typeof target === "string"
      ? [{ address: target, family: family ?? (isIP(target) === 6 ? 6 : 4) }]
      : target;
  if (pinnedRecords.length === 0) {
    throw new Error("createPinnedFetch requires at least one validated address");
  }
  const primary = pinnedRecords[0]!;
  const pinnedLookup = (
    _host: string,
    opts: { all?: boolean } | ((err: NodeJS.ErrnoException | null, addr: string, fam: number) => void),
    cb?: (err: NodeJS.ErrnoException | null, addr: string | { address: string; family: number }[], fam?: number) => void,
  ) => {
    if (typeof opts === "function") {
      opts(null, primary.address, primary.family);
      return;
    }
    if (opts?.all) {
      cb?.(null, pinnedRecords.map((r) => ({ address: r.address, family: r.family })));
    } else {
      cb?.(null, primary.address, primary.family);
    }
  };

  // Lazy per-pin agents isolate keep-alive sockets strictly to this validated target tuple while allowing
  // safe TCP/TLS reuse across sequential requests on the same PinnedFetch instance (never globalAgent).
  // Idle sockets are unref'd and reaped after IDLE_SOCKET_TTL_MS so single-shot callers never leak FDs.
  const IDLE_SOCKET_TTL_MS = 2_000;
  let scopedHttpAgent: HttpAgent | undefined;
  let scopedHttpsAgent: HttpsAgent | undefined;
  const idleTimers = new WeakMap<object, ReturnType<typeof setTimeout>>();
  const closeHookedSockets = new WeakSet<object>();
  const clearIdleTimer = (socket: object) => {
    const timer = idleTimers.get(socket);
    if (timer) {
      clearTimeout(timer);
      idleTimers.delete(socket);
    }
  };
  const attachIdleReaper = (agent: HttpAgent) => {
    agent.on("free", (socket) => {
      socket.unref();
      clearIdleTimer(socket);
      const timer = setTimeout(() => {
        idleTimers.delete(socket);
        if (!socket.destroyed) socket.destroy();
      }, IDLE_SOCKET_TTL_MS);
      timer.unref();
      idleTimers.set(socket, timer);
      if (!closeHookedSockets.has(socket)) {
        closeHookedSockets.add(socket);
        socket.once("close", () => clearIdleTimer(socket));
      }
    });
  };
  const getAgent = (isHttps: boolean): HttpAgent => {
    if (isHttps) {
      if (!scopedHttpsAgent) {
        scopedHttpsAgent = new HttpsAgent({
          keepAlive: true,
          keepAliveMsecs: 1_000,
          maxSockets: 16,
          maxFreeSockets: 4,
          scheduling: "fifo",
          lookup: pinnedLookup as never,
        });
        attachIdleReaper(scopedHttpsAgent);
      }
      return scopedHttpsAgent;
    }
    if (!scopedHttpAgent) {
      scopedHttpAgent = new HttpAgent({
        keepAlive: true,
        keepAliveMsecs: 1_000,
        maxSockets: 16,
        maxFreeSockets: 4,
        scheduling: "fifo",
        lookup: pinnedLookup as never,
      });
      attachIdleReaper(scopedHttpAgent);
    }
    return scopedHttpAgent;
  };

  const fn = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const url = new URL(rawUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      throw new Error(`Pinned fetch refused unsupported protocol ${url.protocol}`);
    }
    if (url.hostname.toLowerCase().replace(/(?<!\.)\.+$/, "") !== normalizedHost) {
      throw new Error("Pinned fetch refused mismatched hostname");
    }
    const isHttps = url.protocol === "https:";
    const unbracketedHost = url.hostname.startsWith("[") && url.hostname.endsWith("]") ? url.hostname.slice(1, -1) : url.hostname;
    const isIpLiteral = isIP(unbracketedHost) !== 0;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      headers[k] = v;
    });
    if (!Object.keys(headers).some((k) => k.toLowerCase() === "host")) {
      headers.host = url.host;
    }
    const bodyBuf =
      init?.body == null
        ? undefined
        : typeof init.body === "string"
          ? Buffer.from(init.body, "utf8")
          : init.body instanceof Uint8Array
            ? Buffer.from(init.body)
            : Buffer.from(String(init.body), "utf8");
    if (bodyBuf && !Object.keys(headers).some((k) => k.toLowerCase() === "content-length")) {
      headers["content-length"] = String(bodyBuf.byteLength);
    }

    return new Promise<Response>((resolve, reject) => {
      const reqFn = isHttps ? httpsRequest : httpRequest;
      const req = reqFn(
        {
          protocol: url.protocol,
          hostname: unbracketedHost,
          port: url.port ? Number(url.port) : isHttps ? 443 : 80,
          path: `${url.pathname}${url.search}`,
          method: init?.method ?? "GET",
          headers,
          signal: init?.signal ?? undefined,
          // Scoped per-pin agent: never shares sockets with globalAgent (whose pool key ignores `lookup`)
          // or with any other createPinnedFetch instance.
          agent: getAgent(isHttps),
          // RFC 6066 forbids IP addresses in TLS SNI; set servername only for DNS hostnames.
          ...(isHttps && !isIpLiteral ? { servername: unbracketedHost } : {}),
          lookup: pinnedLookup as never,
        },
        (res) => {
          const respHeaders = new Headers();
          for (const [k, v] of Object.entries(res.headers)) {
            if (Array.isArray(v)) {
              for (const item of v) respHeaders.append(k, item);
            } else if (v !== undefined) {
              respHeaders.set(k, v);
            }
          }
          const status = res.statusCode ?? 500;
          const bodyless = status === 204 || status === 205 || status === 304 || (status >= 300 && status < 400);
          const stream = bodyless ? null : (Readable.toWeb(res) as unknown as BodyInit);
          if (bodyless) res.resume();
          resolve(new Response(stream, { status, headers: respHeaders }));
        },
      );
      req.once("socket", (socket) => {
        clearIdleTimer(socket);
        socket.ref();
      });
      req.once("error", reject);
      if (bodyBuf) req.end(bodyBuf);
      else req.end();
    });
  }) as PinnedFetch;

  fn.close = () => {
    scopedHttpAgent?.destroy();
    scopedHttpsAgent?.destroy();
    scopedHttpAgent = undefined;
    scopedHttpsAgent = undefined;
  };
  return fn;
}
