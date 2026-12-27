import type { AudienceIR, ExternalWarehouseKind, WarehouseQuery } from "@archwayai/connections-cdp";
import { MissingCredentials } from "@archwayai/connections-sdk";
import { z } from "zod";
import { loadDataGraph } from "../cdp/data-graph.ts";
import { runWithWorkspaceScope } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { seal, unseal } from "../secrets.ts";
import { malformed, type WarehouseReadControl, WarehouseSafeError } from "./common.ts";
import { warehouseDriver } from "./drivers.ts";

export const WarehouseConnectionRefSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_-]+$/);
const workspaceUuid = z.uuid();

type ConnectionIdentity = {
  workspaceId: string;
  kind: ExternalWarehouseKind;
  ref: string;
};

function connectionAad({ workspaceId, kind, ref }: ConnectionIdentity): string {
  if (!workspaceUuid.safeParse(workspaceId).success || !WarehouseConnectionRefSchema.safeParse(ref).success) {
    throw new WarehouseSafeError("invalid warehouse connection identity");
  }
  return JSON.stringify(["warehouse-connection", workspaceId.toLowerCase(), kind, ref]);
}

/** Provision offline, then store the sealed result in CredentialSource under retl_<kind>/sealed_credentials. */
export function sealWarehouseConnection(identity: ConnectionIdentity & { config: unknown }, secretKey: string): string {
  const aad = connectionAad(identity);
  warehouseDriver(identity.kind, identity.config, {});
  return seal(JSON.stringify(identity.config), secretKey, { aad });
}

async function openWarehouseConnection(deps: Deps, identity: ConnectionIdentity, callerId: string) {
  const aad = connectionAad(identity);
  let config: unknown;
  try {
    const credentials = await deps.credentials.get({
      workspaceId: identity.workspaceId, destinationId: callerId, type: `retl_${identity.kind}`, ref: identity.ref,
      keys: ["sealed_credentials"],
    });
    const sealed = credentials.sealed_credentials;
    if (!sealed?.startsWith("v2.") || sealed.length > 65_536) throw new Error("invalid envelope");
    config = JSON.parse(unseal(sealed, deps.secretKey, { previousSecretKeys: deps.previousSecretKeys, aad }));
  } catch {
    throw new MissingCredentials(["sealed_credentials"], "warehouse credential is unavailable");
  }
  return warehouseDriver(identity.kind, config, {
    fetch: deps.fetch,
    now: () => nowOf(deps),
    loopbackOrigin: deps.warehouseLoopbackOrigin,
  });
}

export async function queryWarehouseConnection(
  deps: Deps, identity: ConnectionIdentity, syncId: string, query: WarehouseQuery, maxRows: number, control?: WarehouseReadControl,
) {
  const driver = await openWarehouseConnection(deps, identity, syncId);
  return driver.query(query, { maxRows, control });
}

export class WarehouseAudienceExecutor {
  readonly #deps: Deps;

  constructor(deps: Deps) {
    this.#deps = deps;
  }

  async execute(identity: ConnectionIdentity, ir: unknown, { maxRows }: { maxRows: number }) {
    if (this.#deps.cdpEnabled !== true) throw new WarehouseSafeError("CDP is disabled");
    // Bounds must be checked before parsing the recursive AudienceIR schema.
    const input = ir && typeof ir === "object" ? { ...ir, workspaceId: identity.workspaceId } : ir;
    const { graph } = await runWithWorkspaceScope(identity.workspaceId, () => loadDataGraph(this.#deps.db, identity.workspaceId));
    const driver = await openWarehouseConnection(this.#deps, identity, identity.workspaceId);
    const compiled = driver.compileAudience(input as AudienceIR, graph, { nowIso: nowOf(this.#deps).toISOString() });
    const rows = await driver.query(compiled, { maxRows });
    const profileIds = new Set<string>();
    for (const { profile_id: id } of rows) {
      if (typeof id !== "string" || id.length === 0 || id.length > 512 || profileIds.has(id)) throw malformed();
      profileIds.add(id);
    }
    return [...profileIds];
  }
}
