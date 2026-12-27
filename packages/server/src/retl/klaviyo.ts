import { randomUUID } from "node:crypto";
import { Traits } from "@archwayai/connections-spec";
import { and, eq, inArray } from "drizzle-orm";
import { z } from "zod";
import { changeDestinations } from "../admin/segment-bridge.ts";
import { deliveries, destinations, retlSyncs, retlSyncState, sources } from "../db/schema.ts";
import { nowOf, type Deps } from "../deps.ts";
import { sha256Hex } from "../secrets.ts";
import {
  canonicalJson, checkTestWarehouse, OptionalProfileColumns, RetlColumnName, DEFAULT_RETL_MAX_ROWS, defaultRetlDriver,
  projectRetlRows, RetlSafeError, type RetlSyncRow, runRetlSync,
} from "./runner.ts";

const reservedNames = new Set([
  ...Object.keys(Traits.shape), "id", "identity", "external_id", "profile_id", "customer_id", "anonymous_id",
  "user_id", "session_id", "instance_id", "group_id", "klaviyo_id", "kx", "phone_number", "organization", "title",
  "address", "location", "zip", "latitude", "longitude", "timezone", "properties", "subscriptions", "subscription",
  "opt_in", "opt_out", "scope", "prototype", ...Object.getOwnPropertyNames(Object.prototype),
].map(name => name.toLowerCase().replaceAll("_", "")));

// Inspect the input keys before the record parser discards __proto__.
const profileProperties = z.unknown().refine(value => {
  if (!value || typeof value !== "object") return false;
  const names = Object.keys(value);
  if (!names.length || names.length > 32 || new Set(names.map(name => name.toLowerCase())).size !== names.length) return false;
  return names.every(name => {
    const key = name.toLowerCase().replace(/[ _-]/g, "");
    return /^[A-Za-z][A-Za-z0-9 _-]{0,63}$/.test(name) && !name.endsWith(" ") &&
      !reservedNames.has(key) && !key.includes("consent");
  });
}, { abort: true }).pipe(z.record(z.string(), RetlColumnName));

const definition = z.strictObject({
  name: z.string().trim().min(1).max(96),
  driver: z.enum(["postgres", "bigquery"]),
  connection_ref: z.literal("test_warehouse"),
  query_sql: z.string().trim().min(1).max(16_384),
  primary_key_column: RetlColumnName,
  column_mapping: z.strictObject({
    user_id: RetlColumnName.optional(), email: RetlColumnName,
    ...OptionalProfileColumns.shape, consent_scope: RetlColumnName,
    traits: profileProperties.optional(),
  }),
  schedule_minutes: z.number().int().min(1).max(10_080).nullable(),
}).refine(({ primary_key_column, column_mapping: { consent_scope, traits, ...profile } }) => {
  const columns = [primary_key_column, ...Object.values(profile)];
  if (columns.includes(consent_scope)) return false;
  const protectedColumns = new Set([...columns, consent_scope].map(name => name?.toLowerCase()));
  return Object.values(traits ?? {}).every(name => !protectedColumns.has(name.toLowerCase()));
}, "Keep custom properties separate from consent, the row key and profile columns.");
const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const KlaviyoSyncAction = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("preview"), definition }),
  z.strictObject({ action: z.literal("start"), definition, revision }),
  z.strictObject({ action: z.literal("run"), id: z.uuid() }),
  z.strictObject({ action: z.literal("pause"), id: z.uuid(), revision }),
]);

export function syncRevision(sync: RetlSyncRow) {
  // Existing test syncs cannot have a prerequisite. Keep their review tokens valid across the additive migration.
  const { dependsOnSyncId, ...previous } = sync;
  return sha256Hex(canonicalJson(dependsOnSyncId === null ? previous : sync));
}

export function testProfileSync(deps: Deps, workspaceId: string, id: string) {
  return deps.db.select({ sync: retlSyncs }).from(retlSyncs)
    .innerJoin(sources, eq(sources.id, retlSyncs.sourceId))
    .where(and(eq(retlSyncs.workspaceId, workspaceId), eq(retlSyncs.id, id),
      eq(sources.workspaceId, workspaceId), eq(sources.environment, "test"), eq(sources.kind, "reverse_etl")))
    .limit(1);
}

export async function manageKlaviyoSync(deps: Deps, workspaceId: string, input: z.infer<typeof KlaviyoSyncAction>) {
  if (input.action === "run") {
    const [current] = await testProfileSync(deps, workspaceId, input.id);
    if (!current?.sync.enabled) throw new RetlSafeError("Choose an active test sync.");
    return runRetlSync(deps, input.id, { workspaceId, testProfileOnly: true });
  }

  if (input.action === "pause") {
    return changeDestinations(deps, workspaceId, async (tx, routes) => {
      const [current] = await testProfileSync(tx, workspaceId, input.id).for("update");
      const now = nowOf(tx);
      if (!current?.sync.enabled || (current.sync.runningUntil && current.sync.runningUntil > now) ||
          syncRevision(current.sync) !== input.revision) {
        throw new RetlSafeError("The sync changed or is running. Refresh before pausing.");
      }
      // An unrelated source added since setup can stop new runs. It must not prevent a safe pause.
      const [direct, extra] = routes.filter(d => d.eventFilter.rehearsal === "warehouse" &&
        d.eventFilter.source_ids?.length === 1 && d.eventFilter.source_ids[0] === current.sync.sourceId);
      if (!direct?.testMode || direct.type !== "klaviyo" || extra) throw new RetlSafeError("Check the test destination.");
      const [open] = await tx.db.select({ id: deliveries.id }).from(deliveries).where(and(
        eq(deliveries.destinationId, direct.id), inArray(deliveries.status, ["pending", "in_flight", "maybe_delivered"]),
      )).limit(1);
      if (open) throw new RetlSafeError("Settle outstanding deliveries before pausing this sync.");
      await tx.db.update(retlSyncs).set({
        enabled: false, runningToken: null, runningUntil: null, updatedAt: now,
      }).where(eq(retlSyncs.id, input.id));
      await tx.db.update(destinations).set({ enabled: false, updatedAt: now }).where(eq(destinations.id, direct.id));
      return { paused: true };
    });
  }

  await checkTestWarehouse(deps, workspaceId);
  const started = performance.now();
  const d = input.definition;
  const now = nowOf(deps);
  const sync: RetlSyncRow = {
    id: randomUUID(), workspaceId, sourceId: randomUUID(), name: d.name, enabled: true,
    driver: d.driver, connectionRef: d.connection_ref, querySql: d.query_sql,
    primaryKeyColumn: d.primary_key_column, columnMapping: d.column_mapping, defaultConsentScope: "unknown",
    eventType: "identify", eventName: "identify", syncMode: "upsert", removedEventName: null,
    scheduleMinutes: d.schedule_minutes, dependsOnSyncId: null, runningToken: null, runningUntil: null, createdAt: now, updatedAt: now,
    lastRunAt: now, lastRunStatus: "ok", lastRunError: null, lastRunSummary: null,
  };
  const rows = await defaultRetlDriver.query(sync, deps, DEFAULT_RETL_MAX_ROWS, true);
  if (!rows.length || rows.length > DEFAULT_RETL_MAX_ROWS) {
    throw new RetlSafeError("Preview between 1 and 10,000 rows to establish the baseline.");
  }
  const projected = [...projectRetlRows(rows, sync, true).values()];
  if (projected.some(row => !Traits.safeParse(row.traits).success)) {
    throw new RetlSafeError("Check the lengths of the mapped profile fields before starting the sync.");
  }
  const marketing = projected.filter(r => r.effectiveConsentScope === "marketing").length;
  const receipt = {
    rows: projected.length, marketing, held: projected.length - marketing,
    revision: sha256Hex(canonicalJson([workspaceId, d, projected.map(r => canonicalJson([r.rowKey, r.rowHash])).sort()])),
  };
  if (input.action === "preview") return receipt;
  if (receipt.revision !== input.revision) throw new RetlSafeError("The model or rows changed. Preview profiles again.");

  // Install the exact reviewed snapshot and its only route in one commit. No baseline event enters the outbox.
  return changeDestinations(deps, workspaceId, async tx => {
    await checkTestWarehouse(tx, workspaceId);
    const [duplicate] = await tx.db.select({ id: retlSyncs.id }).from(retlSyncs).where(and(
      eq(retlSyncs.workspaceId, workspaceId), eq(retlSyncs.enabled, true), eq(retlSyncs.driver, sync.driver),
      eq(retlSyncs.connectionRef, sync.connectionRef), eq(retlSyncs.querySql, sync.querySql),
    )).limit(1);
    if (duplicate) throw new RetlSafeError("This model already has an active sync. Pause it before replacing it.");
    const [source] = await tx.db.insert(sources).values({
      id: sync.sourceId, workspaceId, kind: "reverse_etl", name: `retl:${sync.name}`, environment: "test",
    }).onConflictDoNothing().returning();
    if (!source) throw new RetlSafeError("This sync name already exists. Refresh to view it.");
    const baseline = {
      as_of: now.toISOString(),
      phase: "Silent baseline", dry_run: false, rows_scanned: projected.length, marketing, held_by_consent: receipt.held,
      added: 0, updated: 0, removed: 0, unchanged: projected.length, events_emitted: 0, events_accepted: 0, events_rejected: 0,
      duration_ms: Math.round(performance.now() - started),
    };
    await tx.db.insert(retlSyncs).values({ ...sync, lastRunSummary: baseline });
    const [direct] = await tx.db.insert(destinations).values({
      workspaceId, type: "klaviyo", name: `Klaviyo · ${sync.name}`, enabled: true, testMode: true,
      credentialRef: "test_klaviyo", consentCategory: "marketing", eventFilter: { source_ids: [source.id], include: ["identify"], rehearsal: "warehouse" },
    }).onConflictDoNothing().returning();
    if (!direct) throw new RetlSafeError("Choose another name for this Klaviyo destination.");
    for (let offset = 0; offset < projected.length; offset += 500) {
      await tx.db.insert(retlSyncState).values(projected.slice(offset, offset + 500).map(r => ({
        syncId: sync.id, rowKey: r.rowKey, rowHash: r.rowHash, lastConsentScope: r.effectiveConsentScope,
        lastIdentity: r.storedIdentity, lastSeenAt: now,
      })));
    }
    return { ...receipt, id: sync.id, events_emitted: 0 };
  });
}
