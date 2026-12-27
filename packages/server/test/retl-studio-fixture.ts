import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { TestContext } from "node:test";
import { ADAPTERS } from "@archwayai/connections-destinations";
import { createApp } from "../src/app.ts";
import { destinations, retlSyncs, retlSyncState, sources, workspaces } from "../src/db/schema.ts";
import { createActionLedgerBridge, type GovernedMutationRequest } from "../src/governance/action-ledger-bridge.ts";
import { createTestApp } from "./helpers.ts";

export async function setup(ctx: TestContext) {
  const now = new Date("2026-12-01T00:00:00Z");
  const t = await createTestApp({ adapters: ADAPTERS, now: () => now });
  ctx.after(() => t.drop());
  const workspaceId = randomUUID();
  await t.db.insert(workspaces).values({ id: workspaceId, name: "Draft studio", slug: "drafts" });
  const seed = async (name: string) => {
    const sourceId = randomUUID(), id = randomUUID();
    await t.db.insert(sources).values({ id: sourceId, workspaceId, kind: "reverse_etl", environment: "test", name });
    await t.db.insert(retlSyncs).values({
      id, sourceId, workspaceId, name, driver: "postgres", connectionRef: "test_warehouse",
      querySql: "SELECT id, email, scope FROM private_profiles", primaryKeyColumn: "id", scheduleMinutes: 15,
      columnMapping: { email: "email", consent_scope: "scope" }, enabled: true, createdAt: now, updatedAt: now,
    });
    await t.db.insert(retlSyncState).values({ syncId: id, rowKey: "private_customer", rowHash: "unchanged" });
    await t.db.insert(destinations).values({
      workspaceId, name, enabled: true, type: "klaviyo", testMode: true, consentCategory: "marketing",
      credentialRef: "test_klaviyo", eventFilter: { source_ids: [sourceId], include: ["identify"], rehearsal: "warehouse" },
    });
    return id;
  };
  const id = await seed("First");
  const actions: GovernedMutationRequest[] = [];
  function server(enforce = false, deps = t.deps) {
    const { adminKey: _key, ...common } = deps;
    return createApp({
      ...common,
      ...(enforce && { actionLedgerBridge: {
        ...createActionLedgerBridge({ mode: "off" }), mode: "enforced" as const,
        async govern(request: GovernedMutationRequest) {
          actions.push(request);
          return { status: "refused" as const, code: "warrant_required" as const, httpStatus: 428 as const, actionId: null, decisionCardUrl: null };
        },
      } }),
      consoleOidcVerifier: {
        async verify(token) {
          const actor = token === "same-author" ? "author" : token === "viewer-author" ? "admin-author" : token;
          return { ok: true, principal: {
            authSource: "console_oidc", actorKind: "person", actor: "console:" + actor, subject: actor,
            orgId: "draft-org", orgRole: token.startsWith("viewer") ? "viewer" : token.startsWith("admin-") ? "admin" : "owner",
            localRole: token === "viewer" || token === "viewer-author" ? "read_only" : "operator",
            scope: "org", tenantId: workspaceId, allowedTenantIds: [workspaceId],
            storeId: null, storeRole: null, commerceOrgId: null, jti: null, issuedAt: 1, expiresAt: 2,
          } };
        },
      },
    });
  }
  const base = "/admin/v1/workspaces/drafts/retl";
  const path = "/syncs/" + id + "/drafts";
  const app = server();
  const call = async (actor: string, suffix: string, body?: object, instance = app) => {
    const res = await instance.request(base + suffix, {
      method: body ? "POST" : "GET",
      headers: { authorization: "Bearer " + actor, "content-type": "application/json" },
      body: body && JSON.stringify(body),
    });
    const text = await res.text();
    if (res.ok && (suffix.includes("/drafts") || suffix.startsWith("/triggers"))) {
      assert.match(res.headers.get("cache-control") ?? "", /no-store/);
      assert.doesNotMatch(text, /private_customer|private_profiles|test_warehouse|test_klaviyo|console:|author_hash|reviewer_hash/);
    }
    return { status: res.status, json: JSON.parse(text) };
  };
  const sync = async (syncId = id) => (await call("author", "/syncs")).json.find((row: { id: string }) => row.id === syncId);
  const proposal = async (schedule_minutes: number | null, syncId = id) =>
    ({ schedule_minutes, revision: (await sync(syncId)).klaviyo_test_revision });
  return { t, id, now, workspaceId, server, base, path, call, sync, proposal, actions, seed };
}
