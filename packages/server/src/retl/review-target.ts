import { and, eq } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { lockDestinations } from "../admin/segment-bridge.ts";
import type { ConnectionsAdminPrincipal } from "../console-oidc.ts";
import { destinations, retlSyncs, sources } from "../db/schema.ts";
import { nowOf, type Deps } from "../deps.ts";
import { sha256Hex } from "../secrets.ts";
import { isIsolatedTestWorkspace } from "../test-workspace.ts";
import { isKlaviyoProfileSync } from "./klaviyo.ts";
import { canonicalJson, testWarehouseRoute } from "./runner.ts";

export type Actor = { hash: string | null; operator: boolean };

export function fail(status: 400 | 403 | 404 | 409, error: string): never {
  throw new HTTPException(status, { res: Response.json({ error }, { status, headers: { "cache-control": "no-store" } }) });
}

export function actorOf(principal: ConnectionsAdminPrincipal | undefined, workspaceId: string): Actor {
  if (principal?.authSource !== "console_oidc" || principal.actorKind !== "person" || !principal.actor.trim()) {
    return { hash: null, operator: false };
  }
  return {
    hash: sha256Hex(canonicalJson(["schedule-review", workspaceId, principal.actor])),
    operator: principal.localRole === "operator" && (principal.orgRole === "owner" || principal.orgRole === "admin"),
  };
}

export const syncFields = {
  sync: retlSyncs,
  environment: sources.environment,
  kind: sources.kind,
  consent: sources.defaultConsentScope,
  disabled: sources.disabledAt,
};
export const sourceJoin = and(eq(sources.id, retlSyncs.sourceId), eq(sources.workspaceId, retlSyncs.workspaceId));

function profile(deps: Deps, workspaceId: string, syncId: string) {
  return deps.db.select(syncFields).from(retlSyncs).innerJoin(sources, sourceJoin)
    .where(and(eq(retlSyncs.workspaceId, workspaceId), eq(retlSyncs.id, syncId)));
}

export type Current = Awaited<ReturnType<typeof profile>>[number];

export async function routing(deps: Deps, workspaceId: string, lock: boolean) {
  const routes = lock ? await lockDestinations(deps, workspaceId)
    : await deps.db.select().from(destinations).where(eq(destinations.workspaceId, workspaceId));
  const isolated = Boolean(deps.adapters.klaviyo) && await isIsolatedTestWorkspace(deps, workspaceId, routes);
  return { routes, isolated };
}

export type Routing = Awaited<ReturnType<typeof routing>>;

export function resource({ sync, environment, kind, disabled, consent }: Current, { routes, isolated }: Routing, now: Date) {
  const direct = testWarehouseRoute(routes, sync);
  const eligible = isolated && environment === "test" && kind === "reverse_etl" && !disabled && consent === "unknown" &&
    sync.enabled && isKlaviyoProfileSync(sync) && direct && !direct.needsReauthAt && !direct.pausedAt;
  // Routine runs refresh updatedAt and the last result. Neither changes the reviewed schedule or mapping.
  const configuration = {
    ...sync, updatedAt: undefined, runningToken: undefined, runningUntil: undefined,
    lastRunAt: undefined, lastRunStatus: undefined, lastRunSummary: undefined, lastRunError: undefined,
  };
  const destination = direct && { ...direct, deliveriesPrunedThrough: undefined };
  return {
    version: sha256Hex(canonicalJson([configuration, environment, kind, disabled, consent, destination, isolated])),
    eligible: Boolean(eligible),
    busy: Boolean(sync.runningUntil && sync.runningUntil > now),
  };
}

export async function inspectProfile(deps: Deps, workspaceId: string, syncId: string, lock: boolean) {
  const routes = await routing(deps, workspaceId, lock);
  const query = profile(deps, workspaceId, syncId);
  const [current] = await (lock ? query.for("update") : query);
  if (!current) fail(404, "not_found");
  return { current, routes, state: resource(current, routes, nowOf(deps)) };
}
