import { LEGACY_MONEY, MONEY_EVENT_NAMES, MoneyMappingSchema, selectDestinationMoney, type MoneyMapping } from "@archwayai/connections-sdk";
import { and, count, desc, eq, inArray } from "drizzle-orm";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";
import { loadWithdrawalSnapshot } from "../consent-withdrawal.ts";
import { runWithWorkspaceScope } from "../db/client.ts";
import { deliveries, destinations, events, workspaces } from "../db/schema.ts";
import { nowOf, type AnyAdapter, type Deps } from "../deps.ts";
import { hasActiveEngineSource, planDelivery, storedEvent, type DestinationRow } from "../router.ts";
import { sha256Hex } from "../secrets.ts";
import { changeDestinations } from "./segment-bridge.ts";

export const MoneyRequest = z.strictObject({
  money: MoneyMappingSchema,
  revision: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});

export function supportsMoney(adapter: AnyAdapter | undefined) {
  return adapter?.configSchema instanceof z.ZodObject && Object.hasOwn(adapter.configSchema.shape, "money");
}

function currentMoney(d: Pick<DestinationRow, "config">): MoneyMapping {
  return d.config.money === undefined ? LEGACY_MONEY : MoneyMappingSchema.parse(d.config.money);
}

function fail(status: 400 | 404 | 409, error: string): never {
  throw new HTTPException(status, { res: Response.json({ error }, { status }) });
}

// A settings edit from an older client must neither reset a live mapping nor bypass preview.
export function preserveMoney(before: Pick<DestinationRow, "config">, config: Record<string, unknown>) {
  const previous = currentMoney(before);
  if (config.money !== undefined) {
    const next = MoneyMappingSchema.parse(config.money);
    if (next.purchase !== previous.purchase || next.refund !== previous.refund) fail(409, "money_preview_required");
  }
  return before.config.money === undefined ? config : { ...config, money: previous };
}

export async function listMoneyDestinations(deps: Deps, workspaceId: string) {
  const rows = await runWithWorkspaceScope(workspaceId, () =>
    deps.db.select().from(destinations).where(eq(destinations.workspaceId, workspaceId)).orderBy(destinations.name),
  );
  return rows.filter(d => supportsMoney(deps.adapters[d.type])).map(d => ({
    id: d.id, name: d.name, type: d.type, enabled: d.enabled, money: currentMoney(d),
  }));
}

async function sampleImpact(tx: Deps, d: DestinationRow, before: MoneyMapping, after: MoneyMapping) {
  const ids = d.eventFilter.source_ids;
  const recent = await tx.db.select().from(events).where(and(
    eq(events.workspaceId, d.workspaceId),
    inArray(events.eventName, [...MONEY_EVENT_NAMES]),
    ids && inArray(events.sourceId, ids),
  )).orderBy(desc(events.receivedAt), desc(events.id)).limit(100);
  const withdrawals = await loadWithdrawalSnapshot(tx, d.workspaceId, recent.flatMap(row => row.personKeys));
  const paired = await hasActiveEngineSource(tx, d.workspaceId);
  const sample = { examined: 0, changed: 0, missing: 0, unchanged: 0 };
  const now = nowOf(tx);
  const adapter = tx.adapters[d.type]!;
  const proposed = { ...d, config: { ...d.config, money: after } };
  const baseline = { ...d, config: { ...d.config, money: LEGACY_MONEY } };
  for (const row of recent) {
    const event = storedEvent(row.payload);
    const withdrawn = withdrawals.forEvent(row.personKeys, row.occurredAt);
    const hold = paired && row.trust < 2 && ["purchase", "purchase_observed"].includes(row.eventName);
    // A required vendor field can become available or disappear when the choice changes.
    const eligible = (route: DestinationRow) =>
      planDelivery(adapter, route, row, event, now, withdrawn, hold).decision.kind === "pending";
    const wasEligible = eligible(d);
    const willBeEligible = eligible(proposed);
    if (!wasEligible && !willBeEligible && !eligible(baseline)) continue;
    sample.examined++;
    if (!willBeEligible) {
      sample.missing++;
      continue;
    }
    const prior = selectDestinationMoney(event, before);
    const next = selectDestinationMoney(event, after);
    const sameAmount = prior.kind === "event" && next.kind === "event" &&
      prior.event.properties.value_minor === next.event.properties.value_minor;
    if (wasEligible && sameAmount) sample.unchanged++;
    else sample.changed++;
  }
  return sample;
}

export function destinationMoney(deps: Deps, workspaceId: string, id: string, input: z.infer<typeof MoneyRequest>) {
  return changeDestinations(deps, workspaceId, async (tx, rows) => {
    const dest = rows.find(row => row.id === id);
    if (!dest) fail(404, "not_found");
    const adapter = tx.adapters[dest.type];
    if (!adapter || !supportsMoney(adapter)) fail(400, "unsupported_money_destination");
    const config: Record<string, unknown> = { ...dest.config, money: input.money };
    const { transform: _ignoredTransform, ...adapterConfigRaw } = config;
    if (!adapter.configSchema.safeParse(adapterConfigRaw).success) fail(400, "invalid_config");
    const before = currentMoney(dest);
    const applied = input.revision !== undefined;
    if (applied) {
      // Event inserts and commerce batches hold workspace KEY SHARE through enqueue.
      // Never wait for ingress while holding destination locks. A busy workspace can retry after preview.
      const [idle] = await tx.db.select({ id: workspaces.id }).from(workspaces)
        .where(eq(workspaces.id, workspaceId)).for("update", { skipLocked: true });
      if (!idle) fail(409, "ingest_in_progress");
    }
    const [queue] = await tx.db.select({ n: count() }).from(deliveries).where(and(
      eq(deliveries.destinationId, id), inArray(deliveries.status, ["pending", "in_flight", "maybe_delivered"]),
    ));
    const unsettled = queue!.n;
    if (applied && unsettled) fail(409, "unsettled_deliveries");
    const sample = await sampleImpact(tx, dest, before, input.money);
    const revision = sha256Hex(JSON.stringify([dest, input.money, sample, unsettled]));
    if (applied) {
      if (input.revision !== revision) fail(409, "stale_preview");
      await tx.db.update(destinations).set({ config, updatedAt: nowOf(tx) }).where(eq(destinations.id, id));
    }
    return { destination_id: id, type: dest.type, name: dest.name, enabled: dest.enabled, before, after: input.money, revision, unsettled, applied, sample };
  });
}
