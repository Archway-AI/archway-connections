// Runs the Shopify redactions the bridge accepted. Each is a row that stays until its erasure completes, so a crash or a
// failing copy outside Postgres only delays it. Erasure is repeatable, so two processes running one row is harmless.
import { eq, sql } from "drizzle-orm";
import { runWithSystemScope, runWithWorkspaceScope } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { inTransaction, nowOf } from "../deps.ts";
import { shopifyErasures, shopifyOrderBodies, shopifyShops } from "../db/schema.ts";
import { discoverBuyerPersonKeysForOrders, eraseAnonymousVisits, eraseBrowserVisits, eraseOrders, erasePerson, eraseWorkspace, erasureGuardsForKeys, linkedOrderIds, sweepLateCheckoutEvents, type EraseOrdersDiscovered, type ErasureScope, type WarehouseEventTarget } from "../lifecycle.ts";
import { anchorsOfEvents, forgetRefused } from "../order-attribution.ts";
import { ERASURE_SWEEP_DELAY_MS } from "../worker.ts";
import { personKeysOf, type PersonSubject } from "@archwayai/connections-spec";
import { errorFacts, retryDeadlock } from "../safe-error.ts";
import { seal, unseal } from "../secrets.ts";

const LEASE_MS = 15 * 60_000;
const RETRY_BASE_MS = 30_000;
const RETRY_CAP_MS = 60 * 60_000;
export const SHOPIFY_ERASURE_POLL_MS = 5_000;

export type CustomerRedaction = { subject: PersonSubject; orderIds: string[] };

type Claimed = { id: string; shopId: string; workspaceId: string; kind: "shop" | "customer"; payloadSealed: string | null; attempts: number; swept: boolean; scopeSealed: string | null };

async function claim(deps: Deps): Promise<Claimed | undefined> {
  const now = nowOf(deps);
  const at = now.toISOString();
  // Durably pin the initial Pass-1 cutoff atomically at claim time so even a transient DB error during initial order
  // discovery (before any scope update) can never lose the original boundary or advance the cutoff on retry.
  const initialScopeSealed = seal(JSON.stringify({ personKeys: [], eventIds: [], before: at }), deps.secretKey);
  const result = await runWithSystemScope(() =>
    deps.db.execute<Claimed>(sql`
      UPDATE shopify_erasures
      SET leased_until = ${new Date(now.getTime() + LEASE_MS).toISOString()}::timestamptz,
          attempts = attempts + 1,
          scope_sealed = CASE
            WHEN kind = 'customer' AND first_pass_at IS NULL AND scope_sealed IS NULL
            THEN ${initialScopeSealed}
            ELSE scope_sealed
          END
      WHERE id = (SELECT id FROM shopify_erasures
                  WHERE run_after <= ${at}::timestamptz AND (leased_until IS NULL OR leased_until < ${at}::timestamptz)
                  ORDER BY created_at, id LIMIT 1 FOR UPDATE SKIP LOCKED)
      RETURNING id, shop_id AS "shopId", shop_workspace_id AS "workspaceId", kind, payload_sealed AS "payloadSealed", attempts,
        first_pass_at IS NOT NULL AS swept, scope_sealed AS "scopeSealed"`),
  );
  return result.rows[0];
}

function log(deps: Deps, line: Record<string, unknown>): void {
  if (deps.log) deps.log(line);
  else process.stderr.write(JSON.stringify(line) + "\n");
}

/** `orderIds` are the orders the buyer's hash named, which the request may not list. */
type SweepScope = ErasureScope & { before: string; eventTargets?: WarehouseEventTarget[]; warehouseAllowedKeys?: string[]; orderIds?: string[]; checkoutIds?: string[]; checkoutRefs?: string[]; latePersonKeys?: string[]; lateEventIds?: string[]; lateEventTargets?: WarehouseEventTarget[] };

const mergeTargets = (...lists: (readonly WarehouseEventTarget[] | undefined)[]): WarehouseEventTarget[] => {
  const byKey = new Map<string, WarehouseEventTarget>();
  for (const list of lists) {
    for (const t of list ?? []) {
      if (!t?.eventId) continue;
      const k = `${t.eventId}\0${t.insertId ?? ""}`;
      const prev = byKey.get(k);
      if (!prev) {
        byKey.set(k, {
          eventId: t.eventId,
          ...(t.insertId ? { insertId: t.insertId } : {}),
          ...(typeof t.trust === "number" ? { trust: t.trust } : {}),
        });
      } else if (typeof t.trust === "number" && (prev.trust === undefined || t.trust > prev.trust)) {
        prev.trust = t.trust;
      }
    }
  }
  return [...byKey.values()];
};

const openScope = (deps: Deps, sealed: string | null): SweepScope | undefined =>
  sealed ? (JSON.parse(unseal(sealed, deps.secretKey, { previousSecretKeys: deps.previousSecretKeys })) as SweepScope) : undefined;

const reloadScope = async (deps: Deps, jobId: string): Promise<SweepScope | undefined> => {
  const [row] = await deps.db.select({ sealed: shopifyErasures.scopeSealed }).from(shopifyErasures)
    .where(eq(shopifyErasures.id, jobId));
  return row ? openScope(deps, row.sealed) : undefined;
};

/** Adds to the job's sealed scope in the transaction that deletes, so a crash cannot lose what was linked to the buyer. */
const keepScope = (jobId: string, defaultBefore?: string) => async (tx: Deps, scope: ErasureScope & { eventTargets?: WarehouseEventTarget[]; warehouseAllowedKeys?: string[]; orderIds?: string[]; checkoutIds?: string[]; checkoutRefs?: string[]; latePersonKeys?: string[]; lateEventIds?: string[]; lateEventTargets?: WarehouseEventTarget[] }) => {
  const [row] = await tx.db.select({ sealed: shopifyErasures.scopeSealed }).from(shopifyErasures)
    .where(eq(shopifyErasures.id, jobId)).for("update");
  if (!row) return;
  const kept = openScope(tx, row.sealed);
  const mergeList = (prev: readonly string[] | undefined, next: readonly string[] | undefined): string[] => {
    if (!next?.length) return prev ? [...prev] : [];
    if (!prev?.length) return [...new Set(next)];
    return [...new Set([...prev, ...next])];
  };
  const merged: SweepScope = {
    personKeys: mergeList(kept?.personKeys, scope.personKeys),
    eventIds: mergeList(kept?.eventIds, scope.eventIds),
    eventTargets: scope.eventTargets?.length ? mergeTargets(kept?.eventTargets, scope.eventTargets) : (kept?.eventTargets ?? []),
    warehouseAllowedKeys: mergeList(kept?.warehouseAllowedKeys, scope.warehouseAllowedKeys),
    orderIds: mergeList(kept?.orderIds, scope.orderIds),
    checkoutIds: mergeList(kept?.checkoutIds, scope.checkoutIds),
    checkoutRefs: mergeList(kept?.checkoutRefs, scope.checkoutRefs),
    latePersonKeys: mergeList(kept?.latePersonKeys, scope.latePersonKeys),
    lateEventIds: mergeList(kept?.lateEventIds, scope.lateEventIds),
    lateEventTargets: scope.lateEventTargets?.length ? mergeTargets(kept?.lateEventTargets, scope.lateEventTargets) : (kept?.lateEventTargets ?? []),
    // The first attempt's: what arrives between a failed attempt and its retry is not part of the sweep.
    before: kept?.before ?? defaultBefore ?? nowOf(tx).toISOString(),
  };
  await tx.db.update(shopifyErasures).set({ scopeSealed: seal(JSON.stringify(merged), tx.secretKey) })
    .where(eq(shopifyErasures.id, jobId));
};

async function erase(deps: Deps, job: Claimed): Promise<void> {
  if (job.kind === "shop") {
    await eraseWorkspace(deps, job.workspaceId);
    await deps.db.delete(shopifyOrderBodies).where(eq(shopifyOrderBodies.shopWorkspaceId, job.workspaceId));
    return;
  }
  // A store erased in the meantime has nothing left to redact.
  const [shop] = await deps.db.select().from(shopifyShops).where(eq(shopifyShops.workspaceId, job.workspaceId));
  if (!shop) return;
  const { subject, orderIds } = JSON.parse(unseal(job.payloadSealed!, deps.secretKey, { previousSecretKeys: deps.previousSecretKeys })) as CustomerRedaction;
  const record = keepScope(job.id);
  if (job.swept) {
    // Asked about everything the first pass deleted: Postgres may by now hold newer data of this buyer.
    const initialScope = openScope(deps, job.scopeSealed);
    let personKeys = [...(initialScope?.personKeys ?? [])];
    let eventIds = [...(initialScope?.eventIds ?? [])];
    const receivedBefore = initialScope && new Date(initialScope.before);
    // Only the buyer's own orders. The recorded event IDs also hold visits of a shared browser, another buyer's among them.
    let swept = [...new Set([...orderIds, ...(initialScope?.orderIds ?? [])])];
    let lateKeysFromRun: string[] = [];
    let lateEventIdsFromRun: string[] = [];
    let lateTargetsFromRun: WarehouseEventTarget[] = [];
    // Recover any late pre-redaction browser/contact events bound to sealed checkout IDs or keyed checkout_refs.
    // Newly discovered keys/browsers/eventIds/targets are sealed atomically inside the deleting transaction before deletion.
    if (receivedBefore && ((initialScope?.checkoutIds?.length ?? 0) > 0 || (initialScope?.checkoutRefs?.length ?? 0) > 0)) {
      const late = await sweepLateCheckoutEvents(
        deps,
        job.workspaceId,
        subject,
        swept,
        initialScope?.checkoutIds ?? [],
        initialScope?.checkoutRefs ?? [],
        receivedBefore,
        record,
      );
      if (late.eventIds.length > 0) eventIds = [...new Set([...eventIds, ...late.eventIds])];
      if (late.browsers.length > 0 || late.personKeys.length > 0) {
        personKeys = [...new Set([...personKeys, ...late.browsers, ...late.personKeys])];
      }
      lateKeysFromRun = late.personKeys;
      lateEventIdsFromRun = late.eventIds;
      lateTargetsFromRun = late.targets;
    }
    // Reload the durable scope so any late keys/browsers/eventIds/targets sealed before an earlier crash or failed sink call
    // are resumed cleanly on retry.
    const afterSweep = await reloadScope(deps, job.id);
    if (afterSweep) {
      personKeys = [...new Set([...personKeys, ...afterSweep.personKeys])];
      eventIds = [...new Set([...eventIds, ...afterSweep.eventIds])];
      swept = [...new Set([...swept, ...(afterSweep.orderIds ?? [])])];
    }
    // Sweep late anonymous pre-cutoff browser visits first so any deleted late event targets are also durably sealed
    // into `lateEventTargets` before automatic warehouse erasure runs inside `erasePerson`.
    if (receivedBefore) await eraseBrowserVisits(deps, job.workspaceId, personKeys.filter((k) => k.startsWith("iid:")), record, receivedBefore, { recordAsLate: true });
    const afterBrowsers = await reloadScope(deps, job.id);
    if (afterBrowsers) {
      personKeys = [...new Set([...personKeys, ...afterBrowsers.personKeys])];
      eventIds = [...new Set([...eventIds, ...afterBrowsers.eventIds])];
      swept = [...new Set([...swept, ...(afterBrowsers.orderIds ?? [])])];
    }
    const sealedBrowsers = [...new Set(personKeys.filter((k) => k.startsWith("iid:")))];
    const sealedOwnerKeys = [...new Set(personKeys.filter((k) => !k.startsWith("iid:")))];
    const sealedAllowedKeys = [...new Set([
      ...(initialScope?.warehouseAllowedKeys ?? []),
      ...(afterSweep?.warehouseAllowedKeys ?? []),
      ...(afterBrowsers?.warehouseAllowedKeys ?? []),
    ])];
    const pendingLateKeys = [...new Set([...(initialScope?.latePersonKeys ?? []), ...(afterSweep?.latePersonKeys ?? []), ...(afterBrowsers?.latePersonKeys ?? []), ...lateKeysFromRun])];
    // When automatic warehouse erasure is enabled, also re-sweep first-pass provenance targets on Pass 2 bounded by
    // `before: receivedBefore` (separately guarded with `trust < 2` for browser targets and `trust >= 2` for server
    // targets) so any in-flight worker delivery landing between Pass 1 and Pass 2 is erased too.
    const pass1WarehouseTargets = deps.autoWarehouseErasure
      ? mergeTargets(initialScope?.eventTargets, afterSweep?.eventTargets, afterBrowsers?.eventTargets)
        .filter((t) => Boolean(t.insertId))
      : [];
    const pendingLateTargets = mergeTargets(
      initialScope?.lateEventTargets,
      afterSweep?.lateEventTargets,
      afterBrowsers?.lateEventTargets,
      lateTargetsFromRun,
      pass1WarehouseTargets,
    );
    const targetedEventIdSet = new Set(pendingLateTargets.map((t) => t.eventId));
    const pendingBareLateEventIds = [...new Set([...(initialScope?.lateEventIds ?? []), ...(afterSweep?.lateEventIds ?? []), ...(afterBrowsers?.lateEventIds ?? []), ...lateEventIdsFromRun])]
      .filter((id) => !targetedEventIdSet.has(id));
    if (receivedBefore && (pendingLateKeys.length > 0 || pendingLateTargets.length > 0 || pendingBareLateEventIds.length > 0)) {
      // Preserve verified first-pass owner keys (`em:`, `ph:`, `uid:`) alongside late-discovered keys so replaying
      // sealed warehouse targets for an in-flight identified purchase includes all owner hashes in `allowed_person_key_hashes`.
      const pass2ExtraKeys = [...new Set([...pendingLateKeys, ...sealedOwnerKeys])];
      const lateErased = await erasePerson(deps, job.workspaceId, subject, "shopify:customers/redact", record, {
        keepOtherPeople: true,
        extraKeys: pass2ExtraKeys,
        extraBrowserKeys: sealedBrowsers,
        extraAllowedPersonKeys: sealedAllowedKeys,
        extraEventIds: pendingBareLateEventIds,
        extraEventTargets: pendingLateTargets,
        pendingSinkKey: `shopify_erasure:${job.id}`,
        before: receivedBefore,
      });
      if (lateErased.status !== "completed") throw new Error("shopify_customer_erasure_incomplete");
    }
    const finalScope = await reloadScope(deps, job.id);
    if (finalScope) {
      personKeys = [...new Set([...personKeys, ...finalScope.personKeys])];
      eventIds = [...new Set([...eventIds, ...finalScope.eventIds])];
      swept = [...new Set([...swept, ...(finalScope.orderIds ?? [])])];
    }
    for (const sink of deps.erasureSinks ?? []) {
      await sink.erase({ workspaceId: job.workspaceId, personKeys, eventIds, orderIds: swept, ...(receivedBefore ? { receivedBefore } : {}), keepOtherPeople: true });
    }
    // An order whose attribution was being written while the first pass ran could not see the redaction, and the first pass could not see it. A browser's key only says where to look: it is not erased, so another
    // buyer of the browser keeps her orders.
    await retryDeadlock(deps, () => inTransaction(deps, (tx) => forgetRefused(tx, job.workspaceId, {
      refuse: anchorsOfEvents(swept.map((orderId) => ({ eventId: "", orderId }))),
      keys: erasureGuardsForKeys(job.workspaceId, [...personKeysOf(subject), ...personKeys]).tombstoneHashes,
    })));
    return;
  }
  const priorScope = openScope(deps, job.scopeSealed);
  // Establish and durably pin the original Pass-1 cutoff BEFORE any fallible discovery query so retries ALWAYS reuse
  // the exact initial cutoff and NEVER discover or delete post-cutoff visits/orders in Postgres or warehouses.
  const pass1CutoffIso = priorScope?.before ?? nowOf(deps).toISOString();
  const pass1Cutoff = new Date(pass1CutoffIso);
  const pass1Record = keepScope(job.id, pass1CutoffIso);
  if (!priorScope?.before) {
    await inTransaction(deps, (tx) => pass1Record(tx, { personKeys: [], eventIds: [] }));
  }
  // The request's orders, any orders saved by an earlier interrupted attempt, and the others stored for this customer.
  const linked = subject.user_id ? await linkedOrderIds(deps, job.workspaceId, subject.user_id, pass1Cutoff) : [];
  const initialNamed = [...new Set([...orderIds, ...(priorScope?.orderIds ?? []), ...linked])];
  // Discover verified non-browser buyer keys (emails/phones/uids), authenticated order IDs, checkout IDs, and keyed
  // checkout_refs from the buyer's server orders, checkout-bound events, and post-retention CDP erasure_hashes BEFORE
  // `eraseOrders` deletes rows, and persist them in the sealed scope so a crash or late arrival never loses them.
  const priorCheckouts = priorScope?.checkoutIds ?? [];
  const priorCheckoutRefs = priorScope?.checkoutRefs ?? [];
  const discovered = await discoverBuyerPersonKeysForOrders(deps, job.workspaceId, subject, initialNamed, priorCheckouts, priorCheckoutRefs, pass1Cutoff);
  const named = [...new Set([...initialNamed, ...discovered.orderIds])];
  const shopifyAliasKeys = subject.user_id && !subject.user_id.startsWith("shopify:") ? [`uid:shopify:${subject.user_id}`] : [];
  const initialBrowsers = (priorScope?.personKeys ?? []).filter((k) => k.startsWith("iid:"));
  const extraKeys = [
    ...new Set([
      ...(priorScope?.personKeys ?? []).filter((k) => !k.startsWith("iid:")),
      ...discovered.personKeys,
      ...shopifyAliasKeys,
    ]),
  ];
  const verifiedCheckouts = [...new Set([...priorCheckouts, ...discovered.checkoutIds])];
  const verifiedCheckoutRefs = [...new Set([...priorCheckoutRefs, ...discovered.checkoutRefs])];
  const discoveredOrderIds = [...new Set([...linked, ...discovered.orderIds])];
  if (discoveredOrderIds.length > 0 || extraKeys.length > 0 || verifiedCheckouts.length > 0 || verifiedCheckoutRefs.length > 0) {
    await inTransaction(deps, (tx) => pass1Record(tx, {
      personKeys: extraKeys,
      eventIds: [],
      orderIds: discoveredOrderIds,
      checkoutIds: verifiedCheckouts,
      checkoutRefs: verifiedCheckoutRefs,
    }));
  }
  // Visits first, while the events that link this buyer's browsers to them still exist (bounded to `pass1Cutoff`).
  await eraseAnonymousVisits(deps, job.workspaceId, subject, named, pass1Record, [...extraKeys, ...initialBrowsers], verifiedCheckouts, pass1Cutoff);
  // Orders next: derive verified buyer keys from the final locked rows inside the deletion transaction, persist them to
  // `scope_sealed` BEFORE deleting events, and propagate any newly arrived checkout-contact keys/browsers into `erasePerson`.
  let discoveredDuringOrders: EraseOrdersDiscovered = { personKeys: [], browsers: [], orderIds: [], checkoutIds: [], checkoutRefs: [] };
  await eraseOrders(deps, job.workspaceId, named, pass1Record, {
    subject,
    checkoutIds: verifiedCheckouts,
    checkoutRefs: verifiedCheckoutRefs,
    until: pass1Cutoff,
    onDiscovered: (found) => { discoveredDuringOrders = found; },
  });
  // Sweep any browser newly discovered inside `eraseOrders` (bounded to `pass1Cutoff` so post-cutoff visits survive retries).
  if (discoveredDuringOrders.browsers.length > 0) {
    await eraseBrowserVisits(deps, job.workspaceId, discoveredDuringOrders.browsers, pass1Record, pass1Cutoff);
  }
  // Reload durable scope_sealed so first-pass provenance targets and browsers deleted by `eraseAnonymousVisits`,
  // `eraseOrders`, and `eraseBrowserVisits` are ALWAYS processed through `erasePerson` -> `privacy_erasure_pending_sinks`
  // -> automatic warehouse erasure, even for order-only redactions with empty customer identity and zero late arrivals.
  const pass1Scope = await reloadScope(deps, job.id);
  const finalExtraKeys = [...new Set([...extraKeys, ...discoveredDuringOrders.personKeys])];
  const pass1Browsers = [...new Set([
    ...initialBrowsers,
    ...discoveredDuringOrders.browsers,
    ...(pass1Scope?.personKeys ?? []).filter((k) => k.startsWith("iid:")),
  ])];
  const pass1AllowedKeys = [...new Set([
    ...(priorScope?.warehouseAllowedKeys ?? []),
    ...(pass1Scope?.warehouseAllowedKeys ?? []),
  ])];
  const pass1Targets = mergeTargets(priorScope?.eventTargets, pass1Scope?.eventTargets);
  const pass1TargetedIds = new Set(pass1Targets.map((t) => t.eventId));
  const pass1BareEventIds = [...new Set([...(priorScope?.eventIds ?? []), ...(pass1Scope?.eventIds ?? [])])]
    .filter((id) => !pass1TargetedIds.has(id));
  if (Object.values(subject).some(Boolean) || finalExtraKeys.length > 0 || pass1Targets.length > 0 || pass1BareEventIds.length > 0) {
    const erased = await erasePerson(deps, job.workspaceId, subject, "shopify:customers/redact", pass1Record, {
      keepOtherPeople: true,
      extraKeys: finalExtraKeys,
      extraBrowserKeys: pass1Browsers,
      extraAllowedPersonKeys: pass1AllowedKeys,
      extraEventIds: pass1BareEventIds,
      extraEventTargets: pass1Targets,
      pendingSinkKey: `shopify_erasure:${job.id}`,
      before: pass1Cutoff,
    });
    if (erased.status !== "completed") throw new Error("shopify_customer_erasure_incomplete");
  }
}

/** Runs every due redaction once. A failure is logged without buyer data and tried again later. */
export async function runShopifyErasures(deps: Deps): Promise<{ done: number; failed: number }> {
  const result = { done: 0, failed: 0 };
  for (let job = await claim(deps); job; job = await claim(deps)) {
    await runWithWorkspaceScope(job.workspaceId, async () => {
      try {
        await erase(deps, job);
        // A customer's browsers can send late, so Postgres is swept again even with no other copy to ask.
        if (!job.swept && (job.kind === "customer" || deps.erasureSinks?.length)) {
          const now = nowOf(deps);
          await deps.db.update(shopifyErasures)
            .set({ firstPassAt: now, attempts: 0, leasedUntil: null, runAfter: new Date(now.getTime() + ERASURE_SWEEP_DELAY_MS) })
            .where(eq(shopifyErasures.id, job.id));
        } else {
          await deps.db.delete(shopifyErasures).where(eq(shopifyErasures.id, job.id));
        }
        result.done++;
      } catch (err) {
        const delay = Math.min(RETRY_CAP_MS, RETRY_BASE_MS * 2 ** Math.min(job.attempts - 1, 12));
        await deps.db.update(shopifyErasures)
          .set({ leasedUntil: null, runAfter: new Date(nowOf(deps).getTime() + delay) })
          .where(eq(shopifyErasures.id, job.id));
        const facts = errorFacts(err);
        log(deps, { level: "error", msg: "shopify_erasure_failed", shopId: job.shopId, kind: job.kind, attempts: job.attempts, ...facts });
        result.failed++;
      }
    });
  }
  return result;
}

/** Polls in the server process, so an accepted redaction resumes after a restart. The returned function stops it. */
export function startShopifyErasureRunner(deps: Deps, everyMs = SHOPIFY_ERASURE_POLL_MS): () => Promise<void> {
  let running: Promise<unknown> | undefined;
  const timer = setInterval(() => {
    running ??= runShopifyErasures(deps)
      .catch((err) => log(deps, { level: "error", msg: "shopify_erasure_runner_failed", ...errorFacts(err) }))
      .finally(() => { running = undefined; });
  }, everyMs);
  timer.unref();
  return async () => {
    clearInterval(timer);
    await running;
  };
}
