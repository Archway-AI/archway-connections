// SPDX-License-Identifier: Apache-2.0
import { and, eq, isNull } from "drizzle-orm";
import type { Context, Env, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { runWithSystemScope, runWithWorkspaceScope } from "../db/client.ts";
import { sources } from "../db/schema.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import type { SourceRateLimiter } from "../ratelimit.ts";
import { sha256Hex } from "../secrets.ts";
import { DECISION_CACHE_TTL_MS, DecisionChangedError, decideProfile, ProfileDecisionRequestSchema } from "./decision-api.ts";
import type { ProfileDecision } from "./decision-api.ts";

const MAX_DECISION_BODY_BYTES = 16 * 1024;

/** True when `If-None-Match` names the current ETag. A weak tag matches too; wildcard `*` is refused so erased/missing states never short-circuit to 304. */
function ifNoneMatchHits(header: string | undefined, etag: string): boolean {
  if (!header) return false;
  return header.split(",").some((raw) => {
    const tag = raw.trim();
    return tag !== "*" && tag.replace(/^W\//, "") === etag;
  });
}

function respond(c: Context, decision: ProfileDecision): Response {
  const resolved = decision.state.status === "resolved";
  let cacheControl = "no-store";
  if (decision.state.status === "resolved") {
    cacheControl = decision.state.consent === undefined ? `private, max-age=${DECISION_CACHE_TTL_MS / 1000}` : "private, no-store";
  }
  const headers = {
    etag: decision.etag,
    "cache-control": cacheControl,
    "x-decision-cache": decision.cache,
    vary: "Authorization, X-Write-Key",
  };
  if (resolved && ifNoneMatchHits(c.req.header("if-none-match"), decision.etag)) return c.body(null, 304, headers);
  const { status, ...rest } = decision.state;
  const body = resolved
    ? { status, as_of: decision.as_of, ...rest, cache: { hit: decision.cache === "HIT" } }
    : { status, as_of: decision.as_of, ...rest };
  return c.json(body, 200, headers);
}

async function respondToDecision(c: Context, ...args: Parameters<typeof decideProfile>) {
  try {
    return respond(c, await decideProfile(...args));
  } catch (error) {
    if (error instanceof DecisionChangedError) return c.json({ error: "decision_changed" }, 503, { "Retry-After": "1" });
    throw error;
  }
}

/** `POST /admin/v1/workspaces/:ws/cdp/profiles/decision`. Honors `bypass_cache`. */
export function mountAdminProfileDecisionRoute(
  admin: Hono,
  deps: Deps,
  workspaceOf: (ref: string) => Promise<{ id: string } | undefined>,
): void {
  admin.post("/workspaces/:ws/cdp/profiles/decision", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const body = ProfileDecisionRequestSchema.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
    return respondToDecision(c, deps, w.id, body.data);
  });
}

/**
 * `POST /v1/profiles/decision` for server-side personalization. Only an `http` (server) source key may call it: a
 * pixel key lives in browsers, and a browser must not look up people by email or phone. The call spends the source's
 * per-minute allowance and runs in the source's workspace scope. `bypass_cache` is ignored here.
 */
export function mountPublicProfileDecisionRoute<E extends Env>(
  app: Hono<E>,
  deps: Deps,
  sourceLimiter: SourceRateLimiter,
  writeKeyOf: (c: Context) => string | undefined,
): void {
  app.post(
    "/v1/profiles/decision",
    bodyLimit({ maxSize: MAX_DECISION_BODY_BYTES, onError: (c) => c.json({ error: "payload_too_large" }, 413) }),
    async (c) => {
      const key = writeKeyOf(c)?.trim();
      if (!key) return c.json({ error: "unauthorized" }, 401);
      const [source] = await runWithSystemScope(() =>
        deps.db
          .select({ id: sources.id, workspaceId: sources.workspaceId, kind: sources.kind, limit: sources.rateLimitPerMinute })
          .from(sources)
          .where(and(eq(sources.keyHash, sha256Hex(key)), isNull(sources.disabledAt)))
          .limit(1),
      );
      if (!source) return c.json({ error: "unauthorized" }, 401);
      if (source.kind === "pixel") {
        return c.json({ error: "pixel_key_not_allowed", message: "Decision API requires a server source key" }, 403);
      }
      if (source.kind !== "http") return c.json({ error: "unauthorized" }, 401);
      return runWithWorkspaceScope(source.workspaceId, async () => {
        const gate = await sourceLimiter.take(deps.db, source.id, source.limit, nowOf(deps));
        if (gate.disabled) return c.json({ error: "unauthorized" }, 401);
        if (!gate.ok) return c.json({ error: "rate_limited" }, 429, { "retry-after": String(gate.retryAfterSec) });
        const body = ProfileDecisionRequestSchema.safeParse(await c.req.json().catch(() => null));
        if (!body.success) return c.json({ error: "invalid_body", issues: body.error.issues }, 400);
        return respondToDecision(c, deps, source.workspaceId, { ...body.data, bypass_cache: false });
      });
    },
  );
}
