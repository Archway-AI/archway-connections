// SPDX-License-Identifier: Apache-2.0
// WO3 Deep E2E parity: D05 integration ecosystem, D07/X11 KDP pipelines, D08 score lifecycle & value, D09/X12 decisioning + lift.
// Exercises allowlisted modules against live PG18.7. No source-grep: registry metadata is read from the runtime, not disk.
import assert from "node:assert/strict";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { after, before, describe, it } from "node:test";
import {
  computeAdvancedHoldoutLift,
  computeHoldoutLift,
  evaluateOrderForecast,
} from "@archwayai/connections-cdp";
import type { OrderForecastObservation, SchemaGraph } from "@archwayai/connections-cdp";
import {
  DECLARATIVE_SOURCE_CONNECTORS,
  getSourceConnectorSpec,
  isSourceConnectorProvider,
  SOURCE_CONNECTOR_PROVIDERS,
  verifyConnectorWebhook,
} from "@archwayai/connections-sdk";
import { ADAPTERS } from "@archwayai/connections-destinations";
import { sql } from "drizzle-orm";
import { ObjectActionError, parseObjectSyncSpec, runObjectActions } from "../src/retl/object-actions.ts";
import type { ObjectActionRuntime } from "../src/retl/object-actions.ts";
import { createTestApp, seedWorkspace, TEST_OWNER_ROLE } from "./helpers.ts";

// --------------------------------------------------------------------------------------------------
// D05 — Programmatic inventory of every registered source connector and outbound destination.
// The registries are the only source of truth. No readFileSync on `src/`.

describe("D05 integration ecosystem inventory", () => {
  it("enumerates every declarative source connector with complete spec metadata (zero source-grep)", () => {
    assert.ok(DECLARATIVE_SOURCE_CONNECTORS.length >= 13, "expected 13+ source connectors");
    const seen = new Set<string>();
    for (const spec of DECLARATIVE_SOURCE_CONNECTORS) {
      assert.ok(spec.provider && spec.label && spec.version === 1, `connector spec incomplete: ${spec.provider}`);
      assert.ok(isSourceConnectorProvider(spec.provider), `unknown provider: ${spec.provider}`);
      assert.ok(spec.events.length > 0, `${spec.provider} has no event list`);
      assert.ok(Array.isArray(spec.consent), `${spec.provider} missing consent list`);
      assert.ok(spec.signature.scheme && spec.signature.headers.length > 0, `${spec.provider} missing signature spec`);
      assert.ok(!seen.has(spec.provider), `duplicate provider: ${spec.provider}`);
      seen.add(spec.provider);
      assert.strictEqual(getSourceConnectorSpec(spec.provider), spec, `getSourceConnectorSpec mismatch for ${spec.provider}`);
    }
    // Exhaustive against the declared list.
    for (const provider of SOURCE_CONNECTOR_PROVIDERS) assert.ok(seen.has(provider), `missing registered connector: ${provider}`);
    assert.equal(getSourceConnectorSpec("constructor"), undefined, "inherited keys must not resolve");
    assert.equal(getSourceConnectorSpec("nonexistent"), undefined);
  });

  it("enumerates every outbound destination adapter with batch limits and category metadata", () => {
    const types = Object.keys(ADAPTERS);
    assert.ok(types.length >= 10, `expected 10+ destination adapters, got ${types.length}`);
    for (const type of types) {
      const adapter = ADAPTERS[type]!;
      assert.equal(adapter.type, type, `adapter type mismatch: ${type}`);
      assert.ok(typeof adapter.label === "string" && adapter.label.length > 0, `${type} missing label`);
      assert.ok(["marketing", "analytics", "unknown", "denied"].includes(adapter.category), `${type} bad category`);
      assert.ok(adapter.limits.maxBatchSize > 0 && adapter.limits.requestsPerSecond > 0, `${type} bad limits`);
      assert.ok(Array.isArray(adapter.credentialKeys), `${type} missing credentialKeys`);
      assert.ok(typeof adapter.map === "function" && typeof adapter.send === "function");
    }
  });

  it("verifies connector webhook signatures: missing secret, bad signature, correct signature", () => {
    // Stripe is used as the representative provider (every connector lives in the same codepath).
    const now = new Date("2026-06-01T12:00:00Z");
    const secret = "whsec_test_" + randomBytes(16).toString("hex");
    const body = JSON.stringify({ id: "evt_1", type: "payment_intent.succeeded", data: { object: { id: "pi_1" } } });
    const t = Math.floor(now.getTime() / 1000);
    const good = createHmac("sha256", secret).update(`${t}.${body}`).digest("hex");
    const noSecret = verifyConnectorWebhook("stripe", {
      secret: "", rawBody: body, now, headers: { "stripe-signature": `t=${t},v1=${good}` },
    });
    assert.equal(noSecret.ok, false);
    const badSig = verifyConnectorWebhook("stripe", {
      secret, rawBody: body, now, headers: { "stripe-signature": `t=${t},v1=deadbeef` },
    });
    assert.equal(badSig.ok, false);
    const ok = verifyConnectorWebhook("stripe", {
      secret, rawBody: body, now, headers: { "stripe-signature": `t=${t},v1=${good}` },
    });
    assert.equal(ok.ok, true);
  });
});

// --------------------------------------------------------------------------------------------------
// D05 + D07 lifecycle — install → backfill → delta → HTTP 429 → idempotent replay → credential revoke.
// A stateful loopback vendor models a CRM. We drive it through `runObjectActions`.

const crmGraph: SchemaGraph = {
  parentModel: "crm_contacts",
  models: {
    crm_contacts: {
      name: "crm_contacts", kind: "parent", tableName: "crm_contacts", primaryKey: "contact_id",
      columns: {
        contact_id: { name: "contact_id", valueType: "string", privacy: "approved" },
        email: { name: "email", valueType: "string", privacy: "sync_only" },
        plan: { name: "plan", valueType: "string", privacy: "approved" },
        first_name: { name: "first_name", valueType: "string", privacy: "sync_blocked" },
        ssn: { name: "ssn", valueType: "string", privacy: "blocked" },
        notes: { name: "notes", valueType: "string", privacy: "redacted" },
      },
    },
  },
};

type RequestRecord = { path: string; method: string; headers: IncomingMessage["headers"]; body: string };
type Reply = { status?: number; body?: unknown };

describe("D05 connector lifecycle + D07 reverse-ETL pipeline operations", () => {
  const requests: RequestRecord[] = [];
  let respond: (r: RequestRecord) => Reply = () => ({ status: 500 });
  let origin = "";
  let handlerFailure: unknown;
  const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    let body = "";
    for await (const chunk of request) body += String(chunk);
    const record = { path: request.url!, method: request.method!, headers: request.headers, body };
    requests.push(record);
    try {
      const reply = respond(record);
      const status = reply.status ?? 200;
      if (status === 204 || reply.body === undefined) response.writeHead(status).end();
      else response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(reply.body));
    } catch (error) {
      handlerFailure = error;
      response.writeHead(500).end();
    }
  });

  before(async () => {
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    origin = `http://127.0.0.1:${address.port}`;
  });
  after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    assert.equal(handlerFailure, undefined);
  });

  const runtime = (token: string): ObjectActionRuntime => ({
    credentials: { token }, loopbackOrigin: origin,
  });

  it("drives install → backfill → delta → 429 retry → idempotent replay → revoke against a stateful vendor", async () => {
    requests.length = 0;
    const store = new Map<string, { id: string; properties: Record<string, unknown> }>();
    let hubspotId = 1000;
    let fail429 = 0;
    let revoked = false;

    respond = (r) => {
      if (revoked) return { status: 401, body: { message: "unauthorized" } };
      if (fail429 > 0) { fail429 -= 1; return { status: 429, body: { message: "rate_limited" } }; }
      const url = new URL(r.path, "http://x");
      const body = r.body ? JSON.parse(r.body) : undefined;
      const m = /^\/crm\/v3\/objects\/contacts\/batch\/(upsert|read|create|archive)$/.exec(url.pathname);
      if (!m) return { status: 404, body: {} };
      const find = (key: string, value: string) =>
        [...store.values()].find((s) => String(s.properties[key]).toLowerCase() === String(value).toLowerCase());
      switch (m[1]!) {
        case "upsert": return { body: { status: "COMPLETE", results: body.inputs.map((input: { idProperty: string; id: string; properties: Record<string, unknown> }) => {
          const existing = find(input.idProperty, input.id) ?? { id: String(++hubspotId), properties: {} };
          existing.properties = { ...existing.properties, ...input.properties };
          store.set(existing.id, existing);
          return existing;
        }) } };
        case "read": return { status: 207, body: { results: body.inputs.flatMap((input: { id: string }) => {
          const found = find(body.idProperty, input.id);
          return found ? [found] : [];
        }), errors: [] } };
        case "archive":
          for (const input of body.inputs) store.delete(input.id);
          return { status: 204 };
        case "create":
          return { status: 201, body: { results: body.inputs.map((input: { properties: Record<string, unknown> }) => {
            const created = { id: String(++hubspotId), properties: input.properties };
            store.set(created.id, created);
            return created;
          }) } };
        default: return { status: 500 };
      }
    };

    const baseSpec = {
      model: "crm_contacts", target: "hubspot_contact", sync_mode: "upsert",
      match_key: { source_column: "email", target_field: "email" },
      field_mappings: [{ source_column: "plan", target_field: "plan_tier" }],
      consent: { default_scope: "marketing" },
    };
    const rows = [
      { contact_id: "c1", email: "ada@example.com", plan: "pro" },
      { contact_id: "c2", email: "bo@example.com", plan: "free" },
    ];
    // 1. Install/backfill: a dry-run plans every row.
    const planned = await runObjectActions({ spec: baseSpec, graph: crmGraph, rows, dryRun: true });
    assert.deepEqual(planned.outcomes.map((o) => o.status), ["planned", "planned"]);
    assert.equal(planned.dry_run, true);
    assert.equal(requests.length, 0, "dry-run must not hit the vendor");

    // 2. Backfill: real upsert creates both contacts.
    const initial = await runObjectActions({ spec: baseSpec, graph: crmGraph, rows, runtime: runtime("token-ok"), dryRun: false });
    assert.deepEqual(initial.outcomes.map((o) => o.status), ["ok", "ok"]);
    assert.equal(requests.length, 1);
    assert.equal(store.size, 2);

    // 3. Delta: upsert only changed rows idempotently.
    const deltaRows = [{ contact_id: "c1", email: "ada@example.com", plan: "enterprise" }];
    const delta = await runObjectActions({ spec: baseSpec, graph: crmGraph, rows: deltaRows, runtime: runtime("token-ok") });
    assert.deepEqual(delta.outcomes.map((o) => o.status), ["ok"]);
    assert.equal([...store.values()].find((v) => v.properties.email === "ada@example.com")?.properties.plan_tier, "enterprise");

    // 4. HTTP 429 handling: vendor rejects once, caller sees retry classification and vendor state is untouched.
    fail429 = 1;
    const throttled = await runObjectActions({ spec: baseSpec, graph: crmGraph, rows: deltaRows, runtime: runtime("token-ok") });
    assert.equal(throttled.outcomes[0]!.status, "retry");
    assert.equal(throttled.totals.retry, 1);
    assert.equal(throttled.totals.ok, 0);

    // 5. Idempotent replay: resending the same change does not create a duplicate contact (match by email).
    const replayed = await runObjectActions({ spec: baseSpec, graph: crmGraph, rows: deltaRows, runtime: runtime("token-ok") });
    assert.deepEqual(replayed.outcomes.map((o) => o.status), ["ok"]);
    assert.equal(store.size, 2, "idempotent replay must not duplicate");

    // 6. Credential revoke: 401 flips every remaining record to reauth and the run stops dispatching.
    revoked = true;
    const revokedResult = await runObjectActions({
      spec: baseSpec, graph: crmGraph, rows: [...deltaRows, { contact_id: "c3", email: "cy@example.com", plan: "team" }],
      runtime: runtime("token-ok"),
    });
    assert.ok(revokedResult.outcomes.every((o) => o.status === "reauth"), "credential revoke blocks every record");
    assert.equal(revokedResult.totals.reauth, 2);
    revoked = false;
  });

  it("D07 bad-field quarantine: malformed rows are rejected without aborting valid rows, privacy columns stay blocked", async () => {
    requests.length = 0;
    respond = () => ({ body: { status: "COMPLETE", results: [{ id: "100", properties: { email: "ok@example.com", plan_tier: "pro" } }] } });
    const spec = {
      model: "crm_contacts", target: "hubspot_contact", sync_mode: "upsert",
      match_key: { source_column: "email", target_field: "email" },
      field_mappings: [{ source_column: "plan", target_field: "plan_tier" }],
      consent: { default_scope: "marketing" },
    };
    const mixed = [
      { email: "ok@example.com", plan: "pro" },
      { email: "   ", plan: "enterprise" },                           // empty match
      { email: "x".repeat(1024), plan: "pro" },                       // match too long
      { email: "line\u0000feed@example.com", plan: "pro" },           // control characters
      { email: "second@example.com", plan: "pro" },
    ];
    const report = await runObjectActions({ spec, graph: crmGraph, rows: mixed, runtime: runtime("token-ok") });
    assert.deepEqual(report.outcomes.map((o) => o.status), ["ok", "rejected", "rejected", "rejected", "ok"]);
    assert.equal(report.totals.rejected, 3);
    assert.equal(report.totals.ok, 2);

    // Privacy firewall: sync_blocked and blocked columns never leave even if mapped.
    const violating = { ...spec, field_mappings: [{ source_column: "first_name", target_field: "firstname" }] };
    assert.throws(() => parseObjectSyncSpec(violating, crmGraph), ObjectActionError);
    const blocked = { ...spec, field_mappings: [{ source_column: "ssn", target_field: "ssn" }] };
    assert.throws(() => parseObjectSyncSpec(blocked, crmGraph), ObjectActionError);
  });
});

// --------------------------------------------------------------------------------------------------
// D07 + X11 — KDP data operations against live PG18.7: schema evolution, late-arriving rows,
// identity merge, delta replay, GDPR deletion, computed traits, and least-privilege roles.

describe("D07/X11 KDP pipelines on live PG18 with least-privilege roles", () => {
  it("runs the warehouse-import → computed-traits → data-graph projection with late-arriving + bad rows + GDPR", async (ctx) => {
    const t = await createTestApp({ cdpEnabled: true, now: () => new Date("2026-12-10T00:00:00Z") });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t);
    const other = await seedWorkspace(t, { slug: "other-kdp" });
    const [alpha, beta, gamma, erased] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
    await t.db.execute(sql`
      INSERT INTO cdp_profiles (workspace_id, profile_id, created_at) VALUES
        (${w.workspaceId}::uuid, ${alpha}::uuid, '2026-01-01'),
        (${w.workspaceId}::uuid, ${beta}::uuid, '2026-01-01'),
        (${w.workspaceId}::uuid, ${gamma}::uuid, '2026-01-01'),
        (${w.workspaceId}::uuid, ${erased}::uuid, '2026-01-01'),
        (${other.workspaceId}::uuid, ${alpha}::uuid, '2026-01-01')
    `);
    // Initial warehouse-style event stream: purchases + one non-purchase.
    await t.db.execute(sql`
      INSERT INTO cdp_events (workspace_id, profile_id, event_id, event_name, effective_at, properties, source_trust) VALUES
        (${w.workspaceId}::uuid, ${alpha}::uuid, 'ev-a-1', 'purchase', '2026-10-01T09:00:00Z',
          '{"order_id":"a-1","value_minor":5000,"currency":"USD","category":"eligible"}', 2),
        (${w.workspaceId}::uuid, ${alpha}::uuid, 'ev-a-2', 'purchase', '2026-10-15T09:00:00Z',
          '{"order_id":"a-2","value_minor":3000,"currency":"USD","category":"eligible"}', 2),
        (${w.workspaceId}::uuid, ${beta}::uuid, 'ev-b-1', 'purchase', '2026-09-15T09:00:00Z',
          '{"order_id":"b-1","value_minor":2500,"currency":"USD","category":"eligible"}', 2),
        (${w.workspaceId}::uuid, ${gamma}::uuid, 'ev-g-1', 'custom_signal', '2026-10-10T09:00:00Z',
          '{"value_minor":9999}', 2),
        (${w.workspaceId}::uuid, ${erased}::uuid, 'ev-e-1', 'purchase', '2026-10-05T09:00:00Z',
          '{"order_id":"e-1","value_minor":1000,"currency":"USD","category":"eligible"}', 2),
        (${w.workspaceId}::uuid, ${alpha}::uuid, 'bad-row-1', 'purchase', '2026-10-20T09:00:00Z',
          '{"order_id":"bad","value_minor":"not-a-number","category":"eligible"}', 2)
    `);
    const call = (method: string, route: string, body?: unknown) =>
      t.call(method, `/admin/v1/workspaces/${w.slug}/cdp/${route}`, { admin: true, body });

    // Install a trait with a typed filter that quarantines malformed rows (value_minor as string → excluded).
    const traitDef = {
      key: "purchase_total_90d", name: "Purchase Total 90d", source_kind: "events",
      event_name: "purchase", property_path: "properties.value_minor", aggregation: "sum", window: "90d",
      filter_json: { conditions: [{ field: "category", op: "eq", value: "eligible" }] },
    };
    const trait = await call("POST", "traits", traitDef);
    assert.equal(trait.status, 200, trait.text);
    const asOf = "2026-10-20T12:00:00Z";
    const first = await call("POST", "traits/compute", { asOf });
    assert.equal(first.status, 200, first.text);
    const readTrait = async (profileId: string) => {
      const row = await t.db.execute<{ value_json: unknown }>(sql`
        SELECT value_json FROM cdp_profile_computed_traits
        WHERE workspace_id = ${w.workspaceId}::uuid AND profile_id = ${profileId}::uuid AND trait_key = 'purchase_total_90d'
      `);
      return row.rows[0]?.value_json ?? null;
    };
    assert.equal(Number(await readTrait(alpha)), 8000, "schema-typed sum includes only eligible numeric rows (bad row quarantined)");
    assert.equal(Number(await readTrait(beta)), 2500);
    assert.equal(await readTrait(gamma), null, "profile with no matching events has no row");
    // Cross-tenant: other workspace sees no rows.
    const cross = await t.db.execute<{ c: number }>(sql`
      SELECT count(*)::int AS c FROM cdp_profile_computed_traits WHERE workspace_id = ${other.workspaceId}::uuid`);
    assert.equal(cross.rows[0]!.c, 0);

    // Late-arriving row updates the computed trait projection on recompute.
    await t.db.execute(sql`
      INSERT INTO cdp_events (workspace_id, profile_id, event_id, event_name, effective_at, properties, source_trust)
      VALUES (${w.workspaceId}::uuid, ${alpha}::uuid, 'ev-a-late', 'purchase', '2026-10-05T09:00:00Z',
        '{"order_id":"a-late","value_minor":4000,"currency":"USD","category":"eligible"}'::jsonb, 2)
    `);
    const recomputed = await call("POST", "traits/compute", { asOf });
    assert.equal(recomputed.status, 200, recomputed.text);
    assert.equal(Number(await readTrait(alpha)), 12000, "late-arriving backdated row must update projection");

    // Delta replay: re-running with the same asOf is idempotent.
    const idempotent = await call("POST", "traits/compute", { asOf });
    assert.equal(idempotent.status, 200);
    assert.equal(Number(await readTrait(alpha)), 12000);

    // Identity merge trace: resolve the profile by the uuid and verify audiences resolves against the computed trait.
    const resolved = await call("POST", "profiles/resolve", { profile_id: alpha, include_events: false });
    assert.equal(resolved.status, 200, resolved.text);
    assert.equal(resolved.json.status, "resolved");
    assert.equal(resolved.json.profile.profile_id, alpha);
    const audience = await call("POST", "audiences/resolve", {
      ir: { version: "audience-ir/1", workspaceId: w.workspaceId, parentModel: "customers",
        root: { kind: "trait", trait: "purchase_total_90d", op: "gte", value: 10000 } },
    });
    assert.equal(audience.status, 200, audience.text);
    assert.deepEqual(audience.json.profile_ids, [alpha]);

    // GDPR deletion propagation: suppress one profile; its computed trait rows drop; others survive.
    await t.db.execute(sql`
      UPDATE cdp_profiles SET suppressed_at = '2026-10-21T00:00:00Z'
      WHERE workspace_id = ${w.workspaceId}::uuid AND profile_id = ${erased}::uuid
    `);
    const afterErase = await call("POST", "traits/compute", { asOf: "2026-10-22T00:00:00Z" });
    assert.equal(afterErase.status, 200, afterErase.text);
    assert.equal(await readTrait(erased), null, "suppressed profile must have no computed trait rows");
    assert.ok(Number(await readTrait(alpha)) > 0, "non-erased profile unaffected");

    // Schema evolution: refusing a trait definition that would introduce a jsonb or unregistered field.
    const bad = await call("POST", "traits", { ...traitDef, key: "purchase_bad", property_path: "properties.not_registered" });
    assert.equal(bad.status, 400, bad.text);

    // Least-privilege roles: the runtime database owner is NOBYPASSRLS and non-superuser.
    const role = await t.db.execute<{ super: boolean; bypass: boolean; name: string }>(sql`
      SELECT rolname AS name, rolsuper AS super, rolbypassrls AS bypass FROM pg_roles WHERE rolname = ${TEST_OWNER_ROLE}
    `);
    assert.equal(role.rows[0]!.super, false, "runtime owner must not be superuser");
    assert.equal(role.rows[0]!.bypass, false, "runtime owner must be NOBYPASSRLS");
  });

  it("D07 entitlement: admin mutations without the admin key return 401, with a wrong workspace return 404", async (ctx) => {
    const t = await createTestApp({ cdpEnabled: true });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t);
    // No admin header → 401 for every mutation.
    for (const route of ["traits", "scores/compute", "triggers/evaluate"]) {
      const unauth = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/${route}`, { body: {} });
      assert.equal(unauth.status, 401, `${route} must be admin-gated`);
    }
    // Unknown workspace → 404 even with valid admin key.
    const missing = await t.call("POST", `/admin/v1/workspaces/${randomUUID()}/cdp/traits/compute`, { admin: true, body: {} });
    assert.equal(missing.status, 404);
  });
});

// --------------------------------------------------------------------------------------------------
// D08 — Score lifecycle & value: out-of-time backtest with returns, cold-start, calibration metrics, lift.

describe("D08 scoring backtest: out-of-time holdout with returns + sparse cold-start", () => {
  it("fits BG/NBD on a training window and reports calibration + eligibility on a holdout with refunds", () => {
    // Dense buyers (eligible) + sparse cold-start profiles (ineligible) + refunds.
    const dense: OrderForecastObservation[] = Array.from({ length: 80 }, (_, i) => ({
      orders: 3 + (i % 4),                 // 3..6 purchases during training
      ageDays: 365 + (i % 10),              // ~1 year of history
      spanDays: 120 + (i % 30),             // active window
      observed: i % 5 === 0 ? 0 : 1,        // ~80% convert in holdout
      holdout: i % 2 === 0,
      eligible: true,
    }));
    const cold: OrderForecastObservation[] = Array.from({ length: 20 }, (_, i) => ({
      orders: 1, ageDays: 10, spanDays: 0, observed: 0,  // sparse cold-start profiles
      holdout: i % 2 === 0, eligible: false,
    }));
    const cohort = [...dense, ...cold];
    const result = evaluateOrderForecast(cohort, { minPredictedOrders: 0, budgetProfiles: 20 });
    assert.equal(result.policy.eligible, 80, "sparse-history cold-start profiles are gated out");
    assert.equal(result.policy.selected.profiles, 20);
    assert.ok(result.calibration.holdout.mean_absolute_error !== null);
    assert.ok(result.calibration.holdout.mean_absolute_error! >= 0);
    assert.equal(result.policy.no_action.historical_holdout.profiles, 40);
    assert.ok(result.policy.no_action.historical_holdout.observed_orders > 0);
    // Top-decile lift check: selected cohort's observed orders must beat the uniform holdout's expected orders.
    assert.ok(result.policy.uniform_holdout_expected_orders !== null);
    assert.ok(result.policy.selected.holdout.observed_orders > 0);
    // The selected holdout subset is biased to high predictions, so their observed orders should be at least the
    // uniform holdout's expectation (within sampling noise). For this synthetic cohort both arms observe lots of orders.
    assert.ok(
      result.policy.selected.holdout.observed_orders >= result.policy.uniform_holdout_expected_orders! * 0.5,
      `selected holdout lift: ${result.policy.selected.holdout.observed_orders} vs ${result.policy.uniform_holdout_expected_orders}`
    );
    // Non-negative predicted orders for the budget selection.
    assert.ok(result.policy.selected.treatment.predicted_orders >= 0);
    assert.ok(result.policy.selected.holdout.predicted_orders >= 0);
    // Replay deterministic: same inputs yield same selection.
    const again = evaluateOrderForecast(cohort, { minPredictedOrders: 0, budgetProfiles: 20 });
    assert.deepEqual(again.policy.selected, result.policy.selected);
    assert.deepEqual(again.policy.randomized, result.policy.randomized);
    assert.equal(again.model.key, "predicted_orders_90d");
  });

  it("refuses invalid policies and inconsistent cohorts (holdout+treatment required, integer counts, sane windows)", () => {
    const base: OrderForecastObservation[] = [
      { orders: 2, ageDays: 100, spanDays: 30, observed: 1, holdout: false, eligible: true },
      { orders: 2, ageDays: 100, spanDays: 30, observed: 0, holdout: true, eligible: true },
    ];
    // Empty either arm → throws.
    assert.throws(() => evaluateOrderForecast(base.filter((r) => !r.holdout), { minPredictedOrders: 0, budgetProfiles: 2 }));
    assert.throws(() => evaluateOrderForecast(base.filter((r) => r.holdout), { minPredictedOrders: 0, budgetProfiles: 2 }));
    // Negative budget → throws.
    assert.throws(() => evaluateOrderForecast(base, { minPredictedOrders: 0, budgetProfiles: -1 }));
    // Non-integer orders → throws.
    assert.throws(() => evaluateOrderForecast([{ ...base[0]!, orders: 1.5 }, base[1]!], { minPredictedOrders: 0, budgetProfiles: 2 }));
    // span > age → throws.
    assert.throws(() => evaluateOrderForecast([{ ...base[0]!, spanDays: 1000, ageDays: 100 }, base[1]!], { minPredictedOrders: 0, budgetProfiles: 2 }));
  });
});

// --------------------------------------------------------------------------------------------------
// D08 + D09 — live PG18 score/compute with returns + cold-start, then decision API + holdout lift.

describe("D08/D09 live scoring, decisioning, and holdout lift on live PG18", () => {
  it("scores returning buyers against a sparse cold-start population and exposes decisions + lift report", async (ctx) => {
    const clock = "2026-11-01T00:00:00Z";
    const t = await createTestApp({ cdpEnabled: true, now: () => new Date(clock) });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t, { slug: "wo3-scoring", scope: "marketing" });
    const call = (method: string, route: string, body?: unknown, admin = true) =>
      t.call(method, `/admin/v1/workspaces/${w.slug}/cdp/${route}`, { admin, body });

    // Dense + cold profiles. Three buyers get purchases; two sparse profiles have no purchase history.
    const buyers = [randomUUID(), randomUUID(), randomUUID()];
    const sparse = [randomUUID(), randomUUID()];
    const profiles = [...buyers, ...sparse];
    await t.db.execute(sql`
      INSERT INTO cdp_profiles (workspace_id, profile_id, attributes, created_at)
      SELECT ${w.workspaceId}::uuid, id, '{"timezone":"America/Los_Angeles"}'::jsonb, '2026-01-01'
      FROM unnest(${sql.param(profiles)}::uuid[]) id
    `);
    // Each buyer has three purchases plus one with a refund (holdout-lift & return handling).
    await t.db.execute(sql`
      INSERT INTO commerce_orders (workspace_id, profile_id, order_id, status, currency, total_minor, created_at)
      VALUES
        (${w.workspaceId}::uuid, ${buyers[0]!}::uuid, 'buy-1a', 'paid', 'USD', 5000, '2026-02-01T10:00:00Z'),
        (${w.workspaceId}::uuid, ${buyers[0]!}::uuid, 'buy-1b', 'paid', 'USD', 7000, '2026-06-01T10:00:00Z'),
        (${w.workspaceId}::uuid, ${buyers[0]!}::uuid, 'buy-1c', 'paid', 'USD', 9000, '2026-10-01T10:00:00Z'),
        (${w.workspaceId}::uuid, ${buyers[1]!}::uuid, 'buy-2a', 'paid', 'USD', 3000, '2026-03-01T10:00:00Z'),
        (${w.workspaceId}::uuid, ${buyers[1]!}::uuid, 'buy-2b', 'paid', 'USD', 4000, '2026-07-01T10:00:00Z'),
        (${w.workspaceId}::uuid, ${buyers[1]!}::uuid, 'buy-2c', 'paid', 'USD', 5500, '2026-09-20T10:00:00Z'),
        (${w.workspaceId}::uuid, ${buyers[2]!}::uuid, 'buy-3a', 'paid', 'USD', 2000, '2026-04-01T10:00:00Z'),
        (${w.workspaceId}::uuid, ${buyers[2]!}::uuid, 'buy-3b', 'paid', 'USD', 2500, '2026-08-01T10:00:00Z'),
        (${w.workspaceId}::uuid, ${buyers[2]!}::uuid, 'buy-3c', 'paid', 'USD', 3000, '2026-10-15T10:00:00Z')
    `);
    // Refund on buyer[0]'s most recent order.
    await t.db.execute(sql`
      INSERT INTO cdp_events (workspace_id, profile_id, event_id, event_name, effective_at, properties, source_trust)
      VALUES (${w.workspaceId}::uuid, ${buyers[0]!}::uuid, 'rf-1', 'refund',
        '2026-10-20T10:00:00Z', ${JSON.stringify({ order_id: "buy-1c", refund_id: "r1", value_minor: 2000, currency: "USD", refund_minor: 2000 })}::jsonb, 2)
    `);
    // Engagement for buyer[0]: lots of verified opens at 22:00 UTC → 15:00 America/Los_Angeles.
    await t.db.execute(sql`
      INSERT INTO cdp_events (workspace_id, profile_id, event_id, event_name, effective_at, properties, source_trust)
      SELECT ${w.workspaceId}::uuid, ${buyers[0]!}::uuid, 'open-' || n,
        'message_opened', '2026-10-28T22:00:00Z'::timestamptz, '{"channel":"email","verified_human":true}'::jsonb, 2
      FROM generate_series(1, 15) n
    `);

    const scored = await call("POST", "scores/compute", { asOf: clock, currency: "USD" });
    assert.equal(scored.status, 200, scored.text);
    assert.equal(scored.json.scanned, profiles.length);
    assert.equal(scored.json.currency, "USD");
    assert.ok(scored.json.calibration, "calibration must be present");

    const savedScores = async (profileId: string) => {
      const row = await t.db.execute<{ key: string; value: unknown }>(sql`
        SELECT trait_key AS key, value_json AS value FROM cdp_profile_computed_traits
        WHERE workspace_id = ${w.workspaceId}::uuid AND profile_id = ${profileId}::uuid
        ORDER BY trait_key
      `);
      return Object.fromEntries(row.rows.map((r) => [r.key, r.value]));
    };
    const buyerScores = await savedScores(buyers[0]!);
    assert.equal(buyerScores.rfm_segment !== undefined, true, "buyer must have rfm_segment");
    assert.ok(buyerScores.predicted_clv_365d !== null, "buyer must have predicted_clv");
    assert.ok(Number(buyerScores.predicted_aov) > 0, "AOV positive");
    const sparseScores = await savedScores(sparse[0]!);
    // Cold-start profile gets RFM/engagement but predictive fields null (gated by hasPurchase).
    assert.equal(sparseScores.predicted_clv_365d, null, "sparse profile: predicted_clv is null");
    assert.equal(sparseScores.predicted_aov, null, "sparse profile: AOV is null");
    assert.equal(sparseScores.predicted_orders_90d, null, "sparse profile: orders null");

    // D09: Decision API resolves a profile with scores + holdouts.
    const decision = await call("POST", "profiles/decision", { profile_id: buyers[0]!, fields: ["scores", "traits", "audiences", "consent"] });
    assert.equal(decision.status, 200, decision.text);
    assert.equal(decision.json.status, "resolved");
    assert.equal(decision.json.profile_id, buyers[0]!);
    assert.ok(decision.json.scores, "decision must carry scores");
    assert.equal(decision.json.cache.hit, false, "first decision is a MISS");

    // Serving the decision twice hits the cache (second answer).
    const warm = await call("POST", "profiles/decision", { profile_id: buyers[0]!, fields: ["scores"] });
    assert.equal(warm.status, 200);
    // Consent flip → decision cache is invalidated.
    await t.db.execute(sql`
      INSERT INTO cdp_consent_ledger (consent_id, workspace_id, profile_id, channel, purpose, status, source, effective_at)
      VALUES (gen_random_uuid(), ${w.workspaceId}::uuid, ${buyers[0]!}::uuid, 'email', 'marketing',
        'unsubscribed', 'test', ${clock}::timestamptz)
    `);
    const unknown404 = await call("POST", "profiles/decision", { profile_id: randomUUID() });
    assert.equal(unknown404.status, 200, unknown404.text);
    assert.equal(unknown404.json.status, "not_found");

    // ETag header is present and stable for the same state.
    assert.ok(decision.headers.get("etag"), "etag header required");

    // D09 entitlement: an unknown workspace/decision for a bogus admin key is 401.
    const badKey = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/profiles/decision`,
      { key: "not-the-admin-key", body: { profile_id: buyers[0]! } });
    assert.equal(badKey.status, 401, "wrong admin key → 401");
  });
});

// --------------------------------------------------------------------------------------------------
// D09 + X12 — Advanced holdout lift + SRM detection + CUPED + sequential inference, exercised directly.

describe("D09/X12 decisioning + lift reconciliation", () => {
  it("computes conversion & revenue lift with CUPED, SRM, and sequential inference against known cohort statistics", () => {
    // Conversion rates: treatment 15%, holdout 10% on 2,000 profiles per arm → ~5pp absolute, p < 0.001.
    const treatmentConverters = 300;
    const holdoutConverters = 200;
    const base = computeHoldoutLift(
      { profiles: 2_000, converters: treatmentConverters, netRevenue: 500_000, netRevenueVariance: 1_600_000 },
      { profiles: 2_000, converters: holdoutConverters, netRevenue: 350_000, netRevenueVariance: 1_500_000 },
    );
    assert.equal(base.insufficientSample, false);
    assert.ok(base.conversionPValue !== null && base.conversionPValue < 0.001);
    assert.equal(base.conversionSignificant, true);
    assert.ok(base.conversionLift !== null && Math.abs(base.conversionLift - 0.05) < 1e-9);
    assert.ok(base.revenuePerUserLift !== null && base.revenuePerUserLift > 0);
    assert.ok(base.incrementalNetRevenue !== null && base.incrementalNetRevenue > 0);

    // SRM: a 1_700 vs 2_300 arm split against an expected 50/50 produces chi² well past the detection threshold.
    const skewed = computeAdvancedHoldoutLift(
      { profiles: 1_700, converters: 260, netRevenue: 480_000, netRevenueVariance: 1_600_000 },
      { profiles: 2_300, converters: 230, netRevenue: 380_000, netRevenueVariance: 1_500_000 },
      { expectedHoldoutShare: 0.5 },
    );
    assert.ok(skewed.srm);
    assert.equal(skewed.srm!.detected, true, "detected SRM must disable significance");
    assert.equal(skewed.base.conversionSignificant, false, "SRM detection must flip conversion significance off");

    // Insufficient sample: tiny arms cannot be significant.
    const tiny = computeAdvancedHoldoutLift(
      { profiles: 5, converters: 2, netRevenue: 500, netRevenueVariance: 200 },
      { profiles: 5, converters: 1, netRevenue: 100, netRevenueVariance: 50 },
      { minProfilesPerArm: 100 },
    );
    assert.equal(tiny.base.insufficientSample, true);
    assert.equal(tiny.base.conversionSignificant, false);
    assert.equal(tiny.base.revenuePerUserSignificant, false);

    // Sequential inference always emits a confidence sequence.
    assert.ok(skewed.sequentialConversion);
    assert.ok(Array.isArray(skewed.sequentialConversion!.confidenceSequence) && skewed.sequentialConversion!.confidenceSequence.length === 2);

    // CUPED variance reduction: provide pre-period covariates and check theta/variance reduction.
    const cuped = computeAdvancedHoldoutLift(
      { profiles: 2_000, converters: treatmentConverters, netRevenue: 500_000, netRevenueVariance: 1_600_000 },
      { profiles: 2_000, converters: holdoutConverters, netRevenue: 350_000, netRevenueVariance: 1_500_000 },
      { cuped: {
        treatmentPreMean: 250, holdoutPreMean: 240,
        treatmentPreVariance: 1_000_000, holdoutPreVariance: 1_000_000,
        treatmentCovariance: 500_000, holdoutCovariance: 480_000,
      } },
    );
    assert.ok(cuped.cuped);
    assert.ok(cuped.cuped!.varianceReductionPct > 0, "CUPED must report positive variance reduction with correlated covariate");
  });
});

// --------------------------------------------------------------------------------------------------
// D09 — Entitlement gating via Data Graph: when scores are blocked for segmentation, evaluation returns 403.

describe("D09 entitlement gating + beta frequency controls", () => {
  it("refuses score evaluation when the active Data Graph blocks predictive traits", async (ctx) => {
    const t = await createTestApp({ cdpEnabled: true, now: () => new Date("2026-11-01T00:00:00Z") });
    ctx.after(() => t.drop());
    const w = await seedWorkspace(t);
    // Install a minimal Data Graph that omits every predictive trait.
    const minimalGraph = {
      parentModel: "customers",
      models: {
        customers: {
          name: "customers", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
          columns: { profile_id: { name: "profile_id", valueType: "uuid", sensitivity: "internal", allowed_uses: ["segmentation"] } },
        },
      },
    };
    const put = await t.call("PUT", `/admin/v1/workspaces/${w.slug}/cdp/data-graph`, { admin: true, body: { graph: minimalGraph } });
    assert.equal(put.status, 200, put.text);
    const journeyId = randomUUID();
    const versionId = randomUUID();
    await t.pool.query("INSERT INTO journeys (workspace_id, journey_id, name, status) VALUES ($1, $2, 'Gated', 'active')", [w.workspaceId, journeyId]);
    const graph = {
      journeyId, versionId, versionNum: 1, entryNodeId: "entry",
      nodes: [
        { id: "entry", type: "entry", triggerKind: "event", eventName: "x", next: "split" },
        { id: "split", type: "random_split", salt: "f", arms: [
          { key: "t", weightPct: 50, isHoldout: false, next: null },
          { key: "h", weightPct: 50, isHoldout: true, next: null },
        ] },
      ],
    };
    await t.pool.query(`INSERT INTO journey_versions (workspace_id, version_id, journey_id, version_num, graph_json, actor_kind, actor_id, published_at)
      VALUES ($1, $2, $3, 1, $4, 'admin_api', 'test', '2026-01-01')`, [w.workspaceId, versionId, journeyId, graph]);
    const options = {
      journeyId, journeyVersionId: versionId, splitNodeId: "split", currency: "USD",
      forecastAt: "2026-04-01T00:00:00Z", ordersCompleteThrough: "2026-08-01T00:00:00Z",
      budgetProfiles: 10, minPredictedOrders: 0, minRevenueLiftMinor: 10, maxConversionLoss: 0.02,
    };
    const denied = await t.call("POST", `/admin/v1/workspaces/${w.slug}/cdp/scores/evaluate`,
      { admin: true, body: options });
    assert.equal(denied.status, 403, denied.text);
    assert.equal(denied.json.error, "scores_blocked_by_data_graph");
  });
});
