import { isIP } from "node:net";
import type { HttpBindings } from "@hono/node-server";
import type { Context } from "hono";

export function proxyClientIp(c: Context, trustProxy: boolean): string | undefined {
  if (!trustProxy) return undefined;
  // Only the rightmost hop is appended by our proxy. Never search earlier hops for a valid IP.
  const xff = c.req.header("x-forwarded-for");
  const ip = xff === undefined ? c.req.header("x-real-ip")?.trim() : xff.slice(xff.lastIndexOf(",") + 1).trim();
  return ip && isIP(ip) !== 0 ? ip : undefined;
}

export function rateLimitIp(c: Context, trustProxy: boolean): string {
  // Socket addresses are used for throttling only. In-memory app.request calls may have no bindings.
  const bindings: HttpBindings | undefined = c.env;
  return proxyClientIp(c, trustProxy) ?? bindings?.incoming?.socket.remoteAddress ?? "unknown";
}
