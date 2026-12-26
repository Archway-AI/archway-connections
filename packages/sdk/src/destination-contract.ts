import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import type { DestinationManifest } from "./actions.ts";

/** Release metadata lives outside the runtime catalog. Supply [] for adapters without OAuth. */
export type DestinationContract = {
  readonly revision: string;
  readonly manifest: DestinationManifest;
  readonly oauthScopes: readonly string[];
};

export type DestinationBinding = {
  readonly workspaceId: string;
  readonly destinationId: string;
  readonly type: DestinationManifest["type"];
};

export type DestinationContractChange =
  | { code: "type" | "credential_keys" | "oauth_scopes" | "category" | "ordering" | "limits" | "config_schema" }
  | { code: "action_added" | "action_removed" | "action_order" | "action_category" | "default_trigger" | "dynamic_fields" | "fields_schema"; action: string };

/** A new fallback can turn a previously skipped event into a send. */
export function compareDestinationContracts(
  previous: DestinationContract,
  candidate: DestinationContract,
  bindings: readonly DestinationBinding[],
) {
  for (const contract of [previous, candidate]) {
    assert.ok(contract.revision.trim(), "Missing destination revision");
    assert.ok(Array.isArray(contract.oauthScopes), "Missing OAuth scope declaration");
    const keys = contract.manifest.actions.map(({ key }) => key);
    assert.equal(new Set(keys).size, keys.length, "Duplicate destination action key");
  }
  const before = previous.manifest;
  const after = candidate.manifest;
  const changes: DestinationContractChange[] = [];
  for (const code of ["type", "category", "ordering", "limits", "config_schema"] as const) {
    if (!isDeepStrictEqual(before[code], after[code])) changes.push({ code });
  }
  if (!isDeepStrictEqual(new Set(before.credential_keys), new Set(after.credential_keys))) changes.push({ code: "credential_keys" });
  if (!isDeepStrictEqual(new Set(previous.oauthScopes), new Set(candidate.oauthScopes))) changes.push({ code: "oauth_scopes" });

  const actions = new Map(after.actions.map((action) => [action.key, action]));
  const existing = new Set(before.actions.map(action => action.key));
  for (const action of actions.keys()) {
    if (!existing.has(action)) changes.push({ code: "action_added", action });
  }
  for (const [index, prior] of before.actions.entries()) {
    const action = prior.key;
    const next = actions.get(action);
    if (!next) {
      changes.push({ code: "action_removed", action });
      continue;
    }
    if (after.actions[index]?.key !== action) changes.push({ code: "action_order", action });
    if (prior.category !== next.category) changes.push({ code: "action_category", action });
    if (prior.default_trigger !== next.default_trigger) changes.push({ code: "default_trigger", action });
    if (!isDeepStrictEqual(new Set(prior.dynamic_fields), new Set(next.dynamic_fields))) changes.push({ code: "dynamic_fields", action });
    if (!isDeepStrictEqual(prior.fields_schema, next.fields_schema)) changes.push({ code: "fields_schema", action });
  }

  // The router binds a whole adapter. Even paused destinations can resume against this revision.
  const affected = changes.length === 0 ? [] : bindings
    .filter(({ type }) => type === before.type)
    .map(({ workspaceId, destinationId }) => ({ workspaceId, destinationId }));
  return { from: previous.revision, to: candidate.revision, compatible: changes.length === 0, changes, affected };
}

export function assertDestinationCompatibility(
  previous: DestinationContract,
  candidate: DestinationContract,
  bindings: readonly DestinationBinding[],
): void {
  const report = compareDestinationContracts(previous, candidate, bindings);
  if (!report.compatible) assert.fail(`Destination contract changed: ${JSON.stringify(report)}`);
}
