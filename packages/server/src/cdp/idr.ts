import { createHmac } from "node:crypto";
import { DEFAULT_IDENTITY_POLICY, erasurePersonKeyForIdentity, identityConflict, identityDenylist } from "@archwayai/connections-cdp";
import type { IdentityConflict, IdentityPolicy, IdentityType, NormalizedIdentityKey } from "@archwayai/connections-cdp";
import { isPoisonIdentityId } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { sql } from "drizzle-orm";
import type { SQL } from "drizzle-orm";
import { cdpIdrConflicts } from "../db/cdp-schema.ts";
import { currentRlsScope, runWithWorkspaceScope } from "../db/client.ts";
import type { Deps } from "../deps.ts";

export type PoisonIdentity = Pick<NormalizedIdentityKey, "idType" | "idValueNorm">;
type GraphType = "person" | "account" | "household";
type Conflict = { reason: IdentityConflict["reason"]; idType: string; idValueNorm: string };

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/** Preserve a sentinel only until the audit write. Normalization removes it from the stored event. */
export function poisonIdentityFromRaw(raw: unknown): PoisonIdentity | undefined {
  const r = record(raw);
  const identity = record(r.identity);
  const keys: [IdentityType, unknown][] = [
    ["customer_id", identity.user_id ?? r.userId ?? r.user_id ?? r.customer_id],
    ["instance_id", identity.instance_id ?? r.clientId ?? r.client_id ?? r.anonymous_id ?? r.anonymousId ?? r.instance_id ?? identity.anonymous_id ?? identity.anonymousId],
    ["external_id", r.external_id],
    ["instance_id", record(r.properties).previous_id ?? r.previousId ?? r.previous_id],
  ];
  for (const [idType, value] of keys) {
    if (typeof value === "string" && value.trim() && isPoisonIdentityId(value)) return { idType, idValueNorm: value.trim() };
  }
  return undefined;
}

export async function loadPolicy(tx: Deps, workspaceId: string): Promise<IdentityPolicy> {
  const exec = async (): Promise<IdentityPolicy> => {
    const { rows } = await tx.db.execute<IdentityPolicy & Record<string, unknown>>(sql`
      SELECT strict_auth, max_instance_ids, max_email_hashes, max_phone_hashes, denylist_values,
             enable_account_graph, enable_household_graph
      FROM cdp_idr_policies WHERE workspace_id = ${workspaceId}::uuid`);
    return rows[0] ?? DEFAULT_IDENTITY_POLICY;
  };
  return currentRlsScope() ? exec() : runWithWorkspaceScope(workspaceId, exec);
}

const conflictDigest = (secretKey: string, workspaceId: string, value: string): string =>
  createHmac("sha256", secretKey).update(workspaceId).update("\0").update(value).digest("hex");

/**
 * The conflict log's rows that name these identity values or event IDs, whichever profile they were logged against. It
 * holds only keyed digests, so a row is found by making them again, with each key in use.
 */
export async function deleteConflicts(tx: Deps, workspaceId: string, values: readonly string[], eventIds: readonly string[]): Promise<void> {
  const exec = async (): Promise<void> => {
    const exists = await tx.db.execute(sql`SELECT 1 WHERE to_regclass('cdp_idr_conflicts') IS NOT NULL`);
    if (!exists.rowCount || (!values.length && !eventIds.length)) return;
    const keys = [tx.secretKey, ...(tx.previousSecretKeys ?? [])];
    const digests = (list: readonly string[]) => sql`${sql.param(keys.flatMap((key) => list.map((v) => conflictDigest(key, workspaceId, v))))}::text[]`;
    await tx.db.execute(sql`DELETE FROM cdp_idr_conflicts WHERE workspace_id = ${workspaceId}::uuid AND graph_type = 'person'
      AND (id_value_hash = ANY(${digests(values)}) OR incoming_event_id = ANY(${digests(eventIds)}))`);
  };
  return currentRlsScope() ? exec() : runWithWorkspaceScope(workspaceId, exec);
}

export async function logConflict(
  tx: Deps, workspaceId: string, conflict: Conflict, eventId?: string, profileId?: string, graph: GraphType = "person",
) {
  const exec = async () => {
    const digest = (value: string) => conflictDigest(tx.secretKey, workspaceId, value);
    // Even an event ID is producer-controlled and may contain an address or another personal identifier.
    await tx.db.insert(cdpIdrConflicts).values({
      workspaceId, graphType: graph, reason: conflict.reason, idType: conflict.idType,
      idValueHash: digest(conflict.idValueNorm), existingProfileId: profileId,
      incomingEventId: eventId ? digest(eventId) : null,
    });
  };
  return currentRlsScope() ? exec() : runWithWorkspaceScope(workspaceId, exec);
}

/** Both sides of an operator split are excluded from automatic absorption. */
export function splitProtected(workspaceId: string, profile: SQL) {
  return sql`EXISTS (SELECT 1 FROM cdp_profile_splits s WHERE s.workspace_id=${workspaceId}::uuid
    AND (s.split_profile_id=${profile} OR s.source_profile_id=${profile}))`;
}

/** Call with all owner locks held. Non-mergeable known siblings never contribute to a cap. */
export async function refuseUnsafeLink(
  tx: Deps, workspaceId: string, profileIds: readonly string[], incoming: readonly PoisonIdentity[],
  options: { policy?: IdentityPolicy; blocked?: ReadonlySet<string>; eventId?: string; merge?: "anonymous" | "all"; separate?: boolean; poison?: PoisonIdentity } = {},
): Promise<boolean> {
  const policy = options.policy ?? await loadPolicy(tx, workspaceId);
  const blocked = options.blocked ?? identityDenylist(policy);
  let conflict: IdentityConflict | undefined = options.poison && { ...options.poison, reason: "denylisted_identifier" };
  if (!conflict && profileIds.length) {
    const protectedOwner = options.merge === "anonymous" && profileIds.length > 1
      ? splitProtected(workspaceId, sql`i.profile_id`) : sql`false`;
    const { rows } = await tx.db.execute<{ profile_id: string; id_type: IdentityType; id_value_norm: string; priority: number; protected: boolean }>(
      sql`SELECT profile_id, id_type, id_value_norm, priority, ${protectedOwner} AS protected FROM cdp_identities i
          WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ANY(${sql.param(profileIds)}::uuid[])
          ORDER BY profile_id, id_type, id_value_norm`);
    const known = new Set(rows.filter(r => r.priority < 40).map(r => r.profile_id));
    const owner = options.separate ? undefined : profileIds[0];
    const affected = rows.filter(r => r.profile_id === owner || options.merge === "all" ||
      (options.merge === "anonymous" && !r.protected && !known.has(r.profile_id)) || (policy.strict_auth && r.id_type === "customer_id"));
    const keyOf = (type: string, value: string) => type + ":" + value;
    const owned = new Set(rows.map(r => keyOf(r.id_type, r.id_value_norm)));
    const additions = incoming.filter(id => !owned.has(keyOf(id.idType, id.idValueNorm)));
    // Refreshing an existing key changes neither its owner nor the cardinality. Match the passive batch path.
    const merging = affected.some(r => r.profile_id !== owner);
    conflict = identityConflict(policy, incoming, blocked);
    if (!conflict && (additions.length || merging)) {
      const ids = affected.map(r => ({ idType: r.id_type, idValueNorm: r.id_value_norm }));
      conflict = identityConflict(policy, [...ids, ...additions], blocked);
    }
  } else if (!conflict) {
    conflict = identityConflict(policy, incoming, blocked);
  }
  if (!conflict) return false;
  await logConflict(tx, workspaceId, conflict, options.eventId, profileIds[0]);
  return true;
}

/** The same identity handles determine effective consent and which grants a split invalidates. */
export async function profileConsentKeys(tx: Deps, workspaceId: string, profileId: string): Promise<string[]> {
  const keys = new Set([`uid:${profileId.toLowerCase()}`]);
  const identities = await tx.db.execute<{ idType: IdentityType; idValueNorm: string; priority: number }>(
    sql`SELECT id_type AS "idType", id_value_norm AS "idValueNorm", priority FROM cdp_identities
        WHERE workspace_id = ${workspaceId}::uuid AND profile_id = ${profileId}::uuid`,
  );
  for (const identity of identities.rows) {
    const key = erasurePersonKeyForIdentity(identity);
    keys.add(key);
    if (/^uid:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(key)) keys.add(key.toLowerCase());
  }
  return [...keys];
}

export async function moveMemberships(tx: Deps, workspaceId: string, from: string, to: string) {
  // Deleting the absorbed profile cascades only its old membership rows.
  for (const [table, key] of [
    ["cdp_account_memberships", "account_id"],
    ["cdp_household_memberships", "household_id"],
    ["cdp_list_memberships", "list_id"],
  ] as const) {
    await tx.db.execute(sql`INSERT INTO ${sql.identifier(table)} (workspace_id, ${sql.identifier(key)}, profile_id, linked_at)
      SELECT workspace_id, ${sql.identifier(key)}, ${to}::uuid, linked_at FROM ${sql.identifier(table)}
      WHERE workspace_id=${workspaceId}::uuid AND profile_id=${from}::uuid ON CONFLICT DO NOTHING`);
  }
  // Custom-object records are keyed by record, not by profile, so they move rather than copy.
  await tx.db.execute(sql`UPDATE cdp_custom_object_records SET profile_id=${to}::uuid
    WHERE workspace_id=${workspaceId}::uuid AND profile_id=${from}::uuid`);
}

function groupIdentifiers(event: ArchwayEvent) {
  const props = event.properties ?? {};
  const account = props.account_id ?? props.group_id ?? props.groupId ?? props.organization_id ?? props.domain;
  return [
    { graph: "account", external: typeof account === "string" ? account.trim() : undefined },
    { graph: "household", external: typeof props.household_id === "string" ? props.household_id.trim() : undefined },
  ] as const;
}

function validGroupId(external: string): boolean {
  return external.length <= 256 && !isPoisonIdentityId(external);
}

/** Include every potential upsert in the batch lock order, before any membership is written. */
export function groupLockKeys(workspaceId: string, event: ArchwayEvent): string[] {
  const keys: string[] = [];
  for (const { graph, external } of groupIdentifiers(event)) {
    if (external !== undefined && validGroupId(external)) {
      keys.push(`${workspaceId.toLowerCase()}:group:${graph}:${external}`);
    }
  }
  return keys;
}

export async function linkGroups(tx: Deps, workspaceId: string, profileId: string, event: ArchwayEvent, policy: IdentityPolicy, blocked: ReadonlySet<string>) {
  const provenance = createHmac("sha256", tx.secretKey).update(workspaceId).update("\0group-event\0").update(event.event_id).digest("hex");
  for (const { graph, external } of groupIdentifiers(event)) {
    const enabled = graph === "account" ? policy.enable_account_graph : policy.enable_household_graph;
    if (!enabled || external === undefined) continue;
    const idType = graph + "_id";
    if (!validGroupId(external) || blocked.has(external.toLowerCase())) {
      await logConflict(tx, workspaceId, { reason: "denylisted_identifier", idType, idValueNorm: external }, event.event_id, profileId, graph);
      continue;
    }
    const key = sql.identifier(idType);
    const table = sql.identifier("cdp_" + graph + "s");
    const membership = sql.identifier("cdp_" + graph + "_memberships");
    await tx.db.execute(sql`WITH entity AS (
      INSERT INTO ${table} (workspace_id,external_id) VALUES (${workspaceId}::uuid,${external})
      ON CONFLICT (workspace_id,external_id) DO UPDATE SET external_id=EXCLUDED.external_id RETURNING ${key}
    ), edge AS (
      INSERT INTO cdp_identity_edges (workspace_id,graph_type,profile_id,id_type,id_value_norm,source_event_id)
      SELECT ${workspaceId}::uuid,${graph},${key},${idType},${external},${provenance} FROM entity
      ON CONFLICT (workspace_id,graph_type,id_type,id_value_norm) WHERE revoked_at IS NULL DO NOTHING
    ) INSERT INTO ${membership} (workspace_id,${key},profile_id)
      SELECT ${workspaceId}::uuid,${key},${profileId}::uuid FROM entity ON CONFLICT DO NOTHING`);
  }
}
