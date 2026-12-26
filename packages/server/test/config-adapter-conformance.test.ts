// Live PostgreSQL 18 + FORCE RLS 9-invariant conformance suite for `archway.config-adapter.v1`
// exercising `createConnectionsConfigAdapter` under `connections_test_owner` (NOSUPERUSER NOBYPASSRLS).
import assert from "node:assert/strict";
import { after, before, describe, it } from "node:test";
import { inspect } from "node:util";
import { ADAPTERS } from "@archwayai/connections-destinations";
import {
  CONFIG_ADAPTER_CONFORMANCE_INVARIANT_IDS,
  CONFIG_ADAPTER_CONTRACT_VERSION,
  ConfigAdapterError,
  CONNECTIONS_CONFIG_V1_SCHEMA_ID,
  CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
  canonicalizeConnectionsConfigV1,
  isConfigAdapterError,
  runConfigAdapterConformanceSuite,
} from "@archwayai/connections-sdk";
import type {
  ConfigAdapterConformanceHarness,
  ConfigAdapterSurfaceCheck,
  ConfigPrincipal,
  ConnectionsConfigV1DiffPlan,
  ConnectionsConfigV1Input,
  TenantContext,
} from "@archwayai/connections-sdk";
import { sql } from "drizzle-orm";
import { createApp } from "../src/app.ts";
import type { ConsoleOidcVerifier, OperatorPrincipal } from "../src/console-oidc.ts";
import {
  ConfigV1ApplyError,
  applyWorkspaceConfigV1,
  createConnectionsConfigAdapter,
} from "../src/config-as-code.ts";
import type { ConnectionsConfigV1, ConnectionsConfigV1Diff } from "../src/config-as-code.ts";
import { runWithWorkspaceScope } from "../src/db/client.ts";
import { configApplyReceipts, destinations, sources } from "../src/db/schema.ts";
import { createTestApp, fakeAdapter } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const OWNER_PRINCIPAL: ConfigPrincipal = {
  actorId: "person:owner@archway.test",
  actorKind: "person",
  role: "owner",
  canWrite: true,
  canApplyDestructive: true,
};

function makeAdapters() {
  return {
    fake_marketing: fakeAdapter("fake_marketing", "marketing"),
    fake_analytics: fakeAdapter("fake_analytics", "analytics"),
    webhook: ADAPTERS.webhook!,
    segment: ADAPTERS.segment!,
  };
}

function seededConfigInput(): ConnectionsConfigV1Input {
  return {
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    resources: {
      sources: [
        {
          kind: "http",
          name: "Storefront Web",
          defaultConsentScope: "analytics",
          environment: "production",
          rateLimitPerMinute: 1200,
          disabled: false,
        },
        {
          kind: "pixel",
          name: "Checkout Pixel",
          defaultConsentScope: "unknown",
          environment: "production",
          rateLimitPerMinute: 600,
          disabled: false,
        },
      ],
      destinations: [
        {
          type: "webhook",
          name: "Partner Webhook",
          enabled: true,
          config: { url: "https://hooks.northwind.example/events" },
          eventFilter: {
            sourceNames: ["Storefront Web"],
            include: ["purchase", "checkout_started"],
          },
          consentCategory: "analytics",
          testMode: true,
          credentialRef: { $secretRef: "env:partner_webhook_secret" },
          retryWindowHours: 24,
        },
        {
          type: "fake_analytics",
          name: "Analytics Sink",
          enabled: false,
          config: {},
          eventFilter: { sourceNames: ["Checkout Pixel"] },
          consentCategory: "analytics",
          testMode: true,
          credentialRef: { $secretRef: "custody:analytics/prod" },
          retryWindowHours: 12,
        },
      ],
      trackingPlans: [
        {
          name: "Commerce Contract v1",
          status: "active",
          enforcementMode: "observe",
          rules: {
            allow_unlisted_events: true,
            events: {
              purchase: {
                strip_unknown_properties: false,
                properties: {
                  order_id: { type: "string", required: true },
                },
              },
            },
          },
        },
      ],
      retlSyncs: [
        {
          name: "VIP Sync",
          enabled: false,
          driver: "postgres",
          connectionRef: { $secretRef: "env:warehouse_ro" },
          querySql: "SELECT id, email FROM vip_customers",
          primaryKeyColumn: "id",
          eventName: "identify",
          eventType: "identify",
          syncMode: "upsert",
          columnMapping: { user_id: "id", email: "email" },
          defaultConsentScope: "analytics",
          scheduleMinutes: 60,
        },
      ],
      linkDomain: {
        customDomain: null,
        brandName: "Northwind",
        appleTeamId: null,
        appleBundleIds: [],
        appleAppClipIds: [],
        applePaths: ["/l/*"],
        iosAppStoreUrl: null,
        androidPackageName: null,
        androidSha256Fingerprints: [],
        defaultFallbackUrl: "https://northwind.example/shop",
      },
      cdp: {
        idrPolicy: {
          strictAuth: true,
          maxInstanceIds: 25,
          maxEmailHashes: 10,
          maxPhoneHashes: 10,
          denylistValues: ["bot@example.com"],
          enableAccountGraph: true,
          enableHouseholdGraph: false,
        },
        lists: [{ name: "VIP Buyers", description: "High-value shoppers" }],
        journeys: [
          {
            name: "Welcome Flow",
            graph: {
              entryNodeId: "n_entry",
              nodes: [
                { id: "n_entry", type: "entry", triggerKind: "event", eventName: "purchase", next: "n_wait" },
                { id: "n_wait", type: "time_delay", delaySec: 3600, next: null },
              ],
              exitRules: [],
            },
          },
        ],
      },
    },
  };
}

function buildDesiredFromExport(exported: ConnectionsConfigV1): ConnectionsConfigV1 {
  const cloned = structuredClone(exported);
  return canonicalizeConnectionsConfigV1({
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    resources: {
      ...cloned.resources,
      destinations: (cloned.resources.destinations ?? []).map((d) =>
        d.name === "Partner Webhook" ? { ...d, retryWindowHours: 72 } : d,
      ),
    },
  });
}

function buildConcurrentFromExport(exported: ConnectionsConfigV1): ConnectionsConfigV1 {
  const cloned = structuredClone(exported);
  return canonicalizeConnectionsConfigV1({
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    resources: {
      ...cloned.resources,
      sources: (cloned.resources.sources ?? []).map((s) =>
        s.name === "Storefront Web" ? { ...s, rateLimitPerMinute: 1800 } : s,
      ),
      destinations: (cloned.resources.destinations ?? []).map((d) =>
        d.name === "Partner Webhook" ? { ...d, retryWindowHours: 48 } : d,
      ),
    },
  });
}

function buildDestructiveFromExport(exported: ConnectionsConfigV1): ConnectionsConfigV1 {
  const cloned = structuredClone(exported);
  return canonicalizeConnectionsConfigV1({
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    resources: {
      ...cloned.resources,
      destinations: (cloned.resources.destinations ?? []).filter((d) => d.name === "Partner Webhook"),
      cdp: cloned.resources.cdp
        ? {
            ...cloned.resources.cdp,
            lists: [],
            journeys: [],
          }
        : undefined,
    },
  });
}

function buildHttpSurfaceCheck(
  t: TestApp,
): ConfigAdapterSurfaceCheck<ConnectionsConfigV1, ConnectionsConfigV1Diff> {
  return {
    async validate(ctx, input) {
      const validateRes = await t.call("POST", "/v1/config/validate", {
        admin: true,
        headers: { "x-archway-workspace": ctx.tenantId },
        body: { config: input },
      });
      assert.equal(validateRes.status, 200, validateRes.text);

      const diffRes = await t.call("POST", "/v1/config/diff", {
        admin: true,
        headers: { "x-archway-workspace": ctx.tenantId },
        body: { config: input },
      });
      if (diffRes.status === 200) {
        assert.equal(validateRes.json.valid, true, "validate and diff must agree on valid configs");
        return { rejected: false };
      }

      assert.equal(validateRes.json.valid, false, "validate and diff must agree on invalid configs");
      const errObj = diffRes.json.error as { code?: string; message?: string } | undefined;
      return {
        rejected: true,
        code: errObj?.code,
        statusCode: diffRes.status,
      };
    },

    async export(ctx) {
      const res = await t.call("GET", "/v1/config/export", {
        admin: true,
        headers: { "x-archway-workspace": ctx.tenantId },
      });
      assert.equal(res.status, 200, res.text);
      return res.json.config as ConnectionsConfigV1;
    },

    async plan(ctx, desired, options) {
      const exportRes = await t.call("GET", "/v1/config/export", {
        admin: true,
        headers: { "x-archway-workspace": ctx.tenantId },
      });
      assert.equal(exportRes.status, 200, exportRes.text);
      const current = exportRes.json.config as ConnectionsConfigV1;

      const res = await t.call("POST", "/v1/config/diff", {
        admin: true,
        headers: { "x-archway-workspace": ctx.tenantId },
        body: { config: desired, ...(options?.prune ? { prune: true } : {}) },
      });
      assert.equal(res.status, 200, res.text);
      const plan = res.json as ConnectionsConfigV1DiffPlan;
      const canonicalDesired = canonicalizeConnectionsConfigV1(desired);
      return {
        tenantId: ctx.tenantId,
        schema: plan.schema,
        configVersion: plan.schema_version,
        observedRevision: plan.current_revision,
        desiredContentSha256: canonicalDesired.content_sha256,
        planHash: plan.plan_hash,
        prune: plan.prune,
        hasChanges: plan.has_changes,
        destructiveCount: plan.summary.delete,
        raw: {
          plan,
          desired: canonicalDesired,
          current,
        },
      };
    },

    async apply(ctx, plan, options) {
      const res = await t.call("POST", "/v1/config/apply", {
        admin: true,
        headers: {
          "x-archway-workspace": ctx.tenantId,
          "if-match": `"${plan.observedRevision}"`,
          ...(ctx.idempotencyKey ? { "idempotency-key": ctx.idempotencyKey } : {}),
        },
        body: {
          config: plan.raw.desired,
          dry_run: options?.dryRun === true,
          prune: plan.prune,
          plan_hash: plan.planHash,
          ...(options?.authorizeDestructive !== undefined
            ? { authorize_destructive: options.authorizeDestructive }
            : {}),
        },
      });
      assert.equal(res.status, 200, res.text);
      return {
        applied: Boolean(res.json.applied),
        dryRun: Boolean(res.json.dry_run),
        idempotentReplay: Boolean(res.json.idempotent_replay),
        beforeRevision: res.json.previous_revision as string,
        afterRevision: res.json.revision as string,
        planHash: res.json.plan_hash as string,
        effectiveConfig: res.json.config as ConnectionsConfigV1,
      };
    },
  };
}

function buildConformanceHarness(
  t: TestApp,
): ConfigAdapterConformanceHarness<ConnectionsConfigV1, ConnectionsConfigV1Diff> {
  let seq = 0;
  return {
    setup: async () => {
      seq += 1;
      const createWs = async (prefix: string): Promise<string> => {
        const slug = `${prefix}-${seq}`;
        const res = await t.call("POST", "/admin/v1/workspaces", {
          admin: true,
          body: { slug, name: `${prefix} ${seq}`, shop_domain: `${slug}.example.test` },
        });
        assert.equal(res.status, 201, res.text);
        return res.json.id as string;
      };

      const tenantAId = await createWs("tenant-a");
      const tenantBId = await createWs("tenant-b");
      const cleanTenantId = await createWs("tenant-clean");

      const adapter = createConnectionsConfigAdapter(t.deps);
      const seedCtx: TenantContext = {
        tenantId: tenantAId,
        surface: "console",
        principal: OWNER_PRINCIPAL,
      };

      const canonicalSeed = adapter.validate(seededConfigInput());
      const seedPlan = await adapter.plan(seedCtx, canonicalSeed, { prune: false });
      const seedApplied = await adapter.apply(seedCtx, seedPlan, { dryRun: false });
      assert.equal(seedApplied.applied, true);

      const exportedA = await adapter.export(seedCtx);
      const desiredConfig = buildDesiredFromExport(exportedA);
      const concurrentDesiredConfig = buildConcurrentFromExport(exportedA);
      const destructiveDesiredConfig = buildDestructiveFromExport(exportedA);

      return {
        adapter,
        tenantAId,
        tenantBId,
        cleanTenantId,
        desiredConfig,
        concurrentDesiredConfig,
        destructiveDesiredConfig,
        surfaceCheck: buildHttpSurfaceCheck(t),
      };
    },
    extraInvalidInputs: [
      {
        schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
        schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
        unexpected_top_level: true,
        resources: {},
      },
    ],
    // Connections' existing /v1/config/{diff,apply} and /admin/v1/workspaces/:ws/config/{diff,apply}
    // HTTP contract returns 400 for validation, schema-version, and secret rejections.
    permittedStatusCodes: {
      VALIDATION_FAILED: [400],
      UNSUPPORTED_SCHEMA_VERSION: [400],
      SECRET_DETECTED: [400],
    },
  };
}

describe("Connections ConfigAdapter (`archway.config-adapter.v1`) live PG18 + FORCE RLS conformance", () => {
  let t: TestApp;
  const capturedLogs: Record<string, unknown>[] = [];

  before(async () => {
    t = await createTestApp({ adapters: makeAdapters(), cdpEnabled: true });
    t.deps.log = (line) => {
      capturedLogs.push(line);
    };
  });

  after(async () => {
    await t.drop();
  });

  it("passes all 9 canonical invariants via runConfigAdapterConformanceSuite against live PG18 + FORCE RLS + HTTP surface", async () => {
    const report = await runConfigAdapterConformanceSuite(buildConformanceHarness(t), {
      throwOnFailure: true,
      allowPartialWithoutSurface: false,
    });

    assert.equal(report.passed, true);
    assert.equal(report.partial, false);
    assert.equal(report.appSlug, "connections");
    assert.equal(report.schema, CONNECTIONS_CONFIG_V1_SCHEMA_ID);
    assert.equal(report.configVersion, CONNECTIONS_CONFIG_V1_SCHEMA_VERSION);
    assert.equal(report.results.length, CONFIG_ADAPTER_CONFORMANCE_INVARIANT_IDS.length);
    for (const id of CONFIG_ADAPTER_CONFORMANCE_INVARIANT_IDS) {
      const entry = report.results.find((r) => r.id === id);
      assert.ok(entry, `missing invariant result for ${id}`);
      assert.equal(entry.ok, true, `invariant ${id} failed: ${entry.error ?? "unknown"}`);
      assert.notEqual(entry.skipped, true, `invariant ${id} must not be skipped`);
    }
  });

  it("enforces live PG18 FORCE RLS isolation and zero plaintext secrets in config_apply_receipts and server logs", async () => {
    const createWs = async (slug: string) => {
      const res = await t.call("POST", "/admin/v1/workspaces", {
        admin: true,
        body: { slug, name: slug, shop_domain: `${slug}.example.test` },
      });
      assert.equal(res.status, 201, res.text);
      return res.json.id as string;
    };

    const tenantAId = await createWs("rls-a");
    const tenantBId = await createWs("rls-b");
    const adapter = createConnectionsConfigAdapter(t.deps);
    const ctxA: TenantContext = {
      tenantId: tenantAId,
      surface: "console",
      principal: OWNER_PRINCIPAL,
      idempotencyKey: "rls-seed-1",
    };

    const seed = adapter.validate(seededConfigInput());
    const plan = await adapter.plan(ctxA, seed, { prune: false });
    await adapter.apply(ctxA, plan, { dryRun: false });

    // Confirm FORCE RLS is active on all 8 core + config + CDP tables
    const rlsRows = await t.pool.query<{
      tablename: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(`
      SELECT t.tablename, c.relrowsecurity, c.relforcerowsecurity
      FROM pg_tables t
      JOIN pg_class c ON c.relname = t.tablename
      JOIN pg_namespace n ON n.oid = c.relnamespace AND n.nspname = t.schemaname
      WHERE t.schemaname = 'public'
        AND t.tablename IN (
          'sources', 'destinations', 'tracking_plans', 'retl_syncs',
          'link_domain_configs', 'config_apply_receipts', 'cdp_lists', 'journeys'
        )
    `);
    assert.equal(rlsRows.rows.length, 8);
    for (const row of rlsRows.rows) {
      assert.equal(row.relrowsecurity, true, `${row.tablename} must have RLS enabled`);
      assert.equal(row.relforcerowsecurity, true, `${row.tablename} must have FORCE RLS enabled`);
    }

    // Tenant B's FORCE RLS scope sees 0 rows of Tenant A
    const leakedSources = await runWithWorkspaceScope(tenantBId, () => t.runtimeDb.select().from(sources));
    const leakedDests = await runWithWorkspaceScope(tenantBId, () => t.runtimeDb.select().from(destinations));
    assert.equal(leakedSources.length, 0);
    assert.equal(leakedDests.length, 0);

    // Direct cross-tenant INSERT under Tenant B's FORCE RLS scope fails with SQLSTATE 42501
    await assert.rejects(
      () =>
        runWithWorkspaceScope(tenantBId, () =>
          t.runtimeDb.insert(sources).values({
            workspaceId: tenantAId,
            kind: "http",
            name: "Cross Tenant Escape",
            defaultConsentScope: "unknown",
            environment: "production",
            rateLimitPerMinute: 600,
          }),
        ),
      (err: unknown) => {
        const e = err as { code?: string; cause?: { code?: string } };
        return (e.cause?.code ?? e.code) === "42501";
      },
    );

    // Trigger secret rejection and verify zero leakage in config_apply_receipts or captured logs
    const probeSecret = ["sk", "live", "AuditZeroEchoToken0123456789"].join("_");
    const secretDoc = structuredClone(seededConfigInput());
    (secretDoc.resources.destinations![0]!.config as Record<string, unknown>).webhookSecret = probeSecret;
    assert.throws(
      () => adapter.validate(secretDoc),
      (err: unknown) => isConfigAdapterError(err) && err.code === "SECRET_DETECTED",
    );

    const receipts = await runWithWorkspaceScope(tenantAId, () =>
      t.runtimeDb.select().from(configApplyReceipts),
    );
    assert.ok(receipts.length >= 1);
    const auditCorpus = [
      ...receipts.map((r) => JSON.stringify(r)),
      ...capturedLogs.map((l) => JSON.stringify(l)),
    ].join("\n");
    assert.equal(auditCorpus.includes(probeSecret), false);
  });

  it("serializes concurrent apply() calls under PG18 workspace lock and rejects the loser with STALE_PLAN", async () => {
    const ws = await t.call("POST", "/admin/v1/workspaces", {
      admin: true,
      body: { slug: "race-ws", name: "Race WS", shop_domain: "race.example.test" },
    });
    assert.equal(ws.status, 201, ws.text);
    const ctx: TenantContext = {
      tenantId: ws.json.id as string,
      surface: "http",
      principal: OWNER_PRINCIPAL,
    };
    const adapter = createConnectionsConfigAdapter(t.deps);
    assert.equal(adapter.contractVersion, CONFIG_ADAPTER_CONTRACT_VERSION);

    const canonicalSeed = adapter.validate(seededConfigInput());
    const plan1 = await adapter.plan(ctx, canonicalSeed);
    const plan2 = await adapter.plan(ctx, buildDesiredFromExport(canonicalSeed));

    const settled = await Promise.allSettled([
      adapter.apply(ctx, plan1, { dryRun: false }),
      adapter.apply(ctx, plan2, { dryRun: false }),
    ]);
    const fulfilled = settled.filter((r) => r.status === "fulfilled");
    const rejected = settled.filter((r) => r.status === "rejected");

    assert.equal(fulfilled.length, 1, "exactly one concurrent apply must commit");
    assert.equal(rejected.length, 1, "exactly one concurrent apply must fail closed");
    const err = (rejected[0] as PromiseRejectedResult).reason;
    assert.ok(isConfigAdapterError(err) && err.code === "STALE_PLAN", `expected STALE_PLAN, got ${String(err)}`);
  });

  it("enforces durable idempotencyKey replay and IDEMPOTENCY_CONFLICT via ConfigAdapter", async () => {
    const ws = await t.call("POST", "/admin/v1/workspaces", {
      admin: true,
      body: { slug: "idem-ws", name: "Idem WS", shop_domain: "idem.example.test" },
    });
    assert.equal(ws.status, 201, ws.text);
    const baseCtx: TenantContext = {
      tenantId: ws.json.id as string,
      surface: "cli",
      principal: OWNER_PRINCIPAL,
      idempotencyKey: "adapter-idem-key-1",
    };
    const adapter = createConnectionsConfigAdapter(t.deps);

    const canonicalSeed = adapter.validate(seededConfigInput());
    const plan = await adapter.plan(baseCtx, canonicalSeed);
    const first = await adapter.apply(baseCtx, plan, { dryRun: false });
    assert.equal(first.applied, true);
    assert.equal(first.idempotentReplay, false);

    // Replaying the exact same plan + idempotencyKey succeeds with idempotentReplay: true
    const replay = await adapter.apply(baseCtx, plan, { dryRun: false });
    assert.equal(replay.applied, true);
    assert.equal(replay.idempotentReplay, true);
    assert.equal(replay.afterRevision, first.afterRevision);

    // Reusing the same idempotencyKey with a different payload fails closed with IDEMPOTENCY_CONFLICT
    const exported = await adapter.export(baseCtx);
    const otherPlan = await adapter.plan(baseCtx, buildDesiredFromExport(exported));
    await assert.rejects(
      () => adapter.apply(baseCtx, otherPlan, { dryRun: false }),
      (err: unknown) => isConfigAdapterError(err) && err.code === "IDEMPOTENCY_CONFLICT",
    );
  });

  it("preserves safe-prune guards (active journey and unhanded-off Segment relay) even for authorized persons", async () => {
    const ws = await t.call("POST", "/admin/v1/workspaces", {
      admin: true,
      body: { slug: "safe-prune-ws", name: "Safe Prune WS", shop_domain: "safe-prune.example.test" },
    });
    assert.equal(ws.status, 201, ws.text);
    const wsId = ws.json.id as string;
    const ctx: TenantContext = {
      tenantId: wsId,
      surface: "console",
      principal: OWNER_PRINCIPAL,
    };
    const adapter = createConnectionsConfigAdapter(t.deps);

    const journeySeed = adapter.validate({
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
      resources: {
        sources: [{ kind: "http", name: "App Source" }],
        cdp: {
          journeys: [
            {
              name: "Live Journey",
              graph: {
                entryNodeId: "n_entry",
                nodes: [
                  { id: "n_entry", type: "entry", triggerKind: "event", eventName: "purchase", next: "n_wait" },
                  { id: "n_wait", type: "time_delay", delaySec: 3600, next: null },
                ],
                exitRules: [],
              },
            },
          ],
        },
      },
    });
    const seedPlan = await adapter.plan(ctx, journeySeed);
    await adapter.apply(ctx, seedPlan, { dryRun: false });

    const pruneJourneyDoc = adapter.validate({
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
      resources: {
        sources: [{ kind: "http", name: "App Source" }],
        cdp: { journeys: [] },
      },
    });
    const preActivationPrunePlan = await adapter.plan(ctx, pruneJourneyDoc, { prune: true });

    await t.db.execute(sql`
      UPDATE journeys SET status = 'active'
      WHERE workspace_id = ${wsId}::uuid AND name = 'Live Journey'
    `);

    await assert.rejects(
      () => adapter.plan(ctx, pruneJourneyDoc, { prune: true }),
      (err: unknown) => err instanceof ConfigV1ApplyError && err.code === "PRUNE_REFUSED_ACTIVE_JOURNEY",
    );
    await assert.rejects(
      () => adapter.apply(ctx, preActivationPrunePlan, { dryRun: false, authorizeDestructive: true }),
      (err: unknown) => err instanceof ConfigV1ApplyError && err.code === "PRUNE_REFUSED_ACTIVE_JOURNEY",
    );

    // Pause Live Journey, add an activated Segment relay, and prove prune refuses unhanded-off relay
    await t.db.execute(sql`
      UPDATE journeys SET status = 'paused'
      WHERE workspace_id = ${wsId}::uuid AND name = 'Live Journey'
    `);
    const relaySeed = adapter.validate({
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
      resources: {
        sources: [{ kind: "http", name: "App Source" }],
        destinations: [
          {
            type: "segment",
            name: "Active Segment Relay",
            enabled: true,
            testMode: true,
            credentialRef: { $secretRef: "env:seg_relay_key" },
            config: { region: "us", targets: ["Klaviyo"] },
            eventFilter: { sourceNames: ["App Source"] },
          },
        ],
      },
    });
    const relayPlan = await adapter.plan(ctx, relaySeed);
    await adapter.apply(ctx, relayPlan, { dryRun: false });

    const pruneRelayDoc = adapter.validate({
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
      resources: { destinations: [] },
    });
    await assert.rejects(
      () => adapter.plan(ctx, pruneRelayDoc, { prune: true }),
      (err: unknown) => err instanceof ConfigV1ApplyError && err.code === "PRUNE_REFUSED_UNHANDED_OFF_SEGMENT_RELAY",
    );
  });

  it("enforces unconditional destructive authorization in applyWorkspaceConfigV1 and HTTP /v1 + /admin config/apply routes (CON-01)", async () => {
    const ws = await t.call("POST", "/admin/v1/workspaces", {
      admin: true,
      body: { slug: "oidc-ws", name: "OIDC WS", shop_domain: "oidc.example.test" },
    });
    assert.equal(ws.status, 201, ws.text);
    const wsId = ws.json.id as string;

    // Seed workspace via HTTP /v1/config/apply
    const seedDiff = await t.call("POST", "/v1/config/diff", {
      admin: true,
      headers: { "x-archway-workspace": wsId },
      body: { config: seededConfigInput() },
    });
    assert.equal(seedDiff.status, 200, seedDiff.text);
    const seedApply = await t.call("POST", "/v1/config/apply", {
      admin: true,
      headers: { "x-archway-workspace": wsId },
      body: { config: seededConfigInput(), dry_run: false, plan_hash: seedDiff.json.plan_hash },
    });
    assert.equal(seedApply.status, 200, seedApply.text);

    const exported = (
      await t.call("GET", "/v1/config/export", {
        admin: true,
        headers: { "x-archway-workspace": wsId },
      })
    ).json.config as ConnectionsConfigV1;
    const destructiveCfg = buildDestructiveFromExport(exported);

    // 1. Direct authoritative service call WITHOUT destructiveAuthorization fails closed unconditionally
    await assert.rejects(
      () =>
        runWithWorkspaceScope(wsId, () =>
          applyWorkspaceConfigV1(t.deps, wsId, destructiveCfg, {
            dryRun: false,
            prune: true,
          }),
        ),
      (err: unknown) =>
        err instanceof ConfigV1ApplyError &&
        err.status === 403 &&
        err.code === "DESTRUCTIVE_NOT_AUTHORIZED",
    );

    const pruneDiff = await t.call("POST", "/v1/config/diff", {
      admin: true,
      headers: { "x-archway-workspace": wsId },
      body: { config: destructiveCfg, prune: true },
    });
    assert.equal(pruneDiff.status, 200, pruneDiff.text);

    // 2. HTTP static admin key OMITTING authorize_destructive on live deleting prune -> 403 DESTRUCTIVE_NOT_AUTHORIZED
    const staticOmitted = await t.call("POST", "/v1/config/apply", {
      admin: true,
      headers: { "x-archway-workspace": wsId },
      body: {
        config: destructiveCfg,
        dry_run: false,
        prune: true,
        plan_hash: pruneDiff.json.plan_hash,
      },
    });
    assert.equal(staticOmitted.status, 403, staticOmitted.text);
    assert.equal(staticOmitted.json.code, "DESTRUCTIVE_NOT_AUTHORIZED");

    // 3. HTTP static admin key with authorize_destructive: false -> 403 DESTRUCTIVE_NOT_AUTHORIZED
    const staticDenied = await t.call("POST", "/v1/config/apply", {
      admin: true,
      headers: { "x-archway-workspace": wsId },
      body: {
        config: destructiveCfg,
        dry_run: false,
        prune: true,
        authorize_destructive: false,
        plan_hash: pruneDiff.json.plan_hash,
      },
    });
    assert.equal(staticDenied.status, 403, staticDenied.text);
    assert.equal(staticDenied.json.code, "DESTRUCTIVE_NOT_AUTHORIZED");

    // 4. Non-mutating dry_run: true without authorize_destructive still succeeds with applied: false
    const dryRunAllowed = await t.call("POST", "/v1/config/apply", {
      admin: true,
      headers: { "x-archway-workspace": wsId },
      body: {
        config: destructiveCfg,
        dry_run: true,
        prune: true,
        plan_hash: pruneDiff.json.plan_hash,
      },
    });
    assert.equal(dryRunAllowed.status, 200, dryRunAllowed.text);
    assert.equal(dryRunAllowed.json.dry_run, true);
    assert.equal(dryRunAllowed.json.applied, false);

    // 5. Console OIDC principals (owner vs member)
    const mkPrincipal = (orgRole: "owner" | "member", actor: string): OperatorPrincipal => ({
      authSource: "console_oidc",
      actor,
      subject: actor,
      actorKind: "person",
      orgId: "org_wave5",
      orgRole,
      localRole: "operator",
      scope: "store",
      storeId: "store_wave5",
      storeRole: orgRole,
      commerceOrgId: null,
      tenantId: wsId,
      allowedTenantIds: [wsId],
      jti: "jti-1",
      issuedAt: Math.floor(Date.now() / 1000) - 10,
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    });

    const verifier: ConsoleOidcVerifier = {
      storeScope: "optional",
      async verify(token) {
        if (token === "tok-owner") return { ok: true, principal: mkPrincipal("owner", "person:owner@test") };
        if (token === "tok-member") return { ok: true, principal: mkPrincipal("member", "person:member@test") };
        return { ok: false, status: 401, error: "unauthorized" };
      },
    };

    const oidcApp = createApp({
      ...t.deps,
      adminKey: undefined,
      consoleOidcVerifier: verifier,
    });

    const callOidc = async (path: string, token: string, body: unknown) => {
      const res = await oidcApp.request(path, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "x-archway-workspace": wsId,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, json: JSON.parse(text), text };
    };

    // Console OIDC owner WITHOUT authorize_destructive -> 403
    const ownerUnconfirmed = await callOidc("/v1/config/apply", "tok-owner", {
      config: destructiveCfg,
      dry_run: false,
      prune: true,
      plan_hash: pruneDiff.json.plan_hash,
    });
    assert.equal(ownerUnconfirmed.status, 403, ownerUnconfirmed.text);
    assert.equal(ownerUnconfirmed.json.code, "DESTRUCTIVE_NOT_AUTHORIZED");

    // Console OIDC member WITH authorize_destructive: true on /admin/v1/workspaces/:ws/config/apply -> 403
    const memberDenied = await callOidc(`/admin/v1/workspaces/${wsId}/config/apply`, "tok-member", {
      config: destructiveCfg,
      dry_run: false,
      prune: true,
      authorize_destructive: true,
      plan_hash: pruneDiff.json.plan_hash,
    });
    assert.equal(memberDenied.status, 403, memberDenied.text);
    assert.equal(memberDenied.json.code, "DESTRUCTIVE_NOT_AUTHORIZED");

    // Console OIDC owner WITH authorize_destructive: true -> 200 applied: true
    const ownerAuthorized = await callOidc("/v1/config/apply", "tok-owner", {
      config: destructiveCfg,
      dry_run: false,
      prune: true,
      authorize_destructive: true,
      plan_hash: pruneDiff.json.plan_hash,
    });
    assert.equal(ownerAuthorized.status, 200, ownerAuthorized.text);
    assert.equal(ownerAuthorized.json.applied, true);
    assert.ok(ownerAuthorized.json.applied_counts.pruned >= 3);
  });

  it("never interpolates or echoes secrets placed in plan.tenantId, plan.schema, plan.observedRevision, ctx.surface, actorId, or error.cause (CON-02)", async () => {
    const ws = await t.call("POST", "/admin/v1/workspaces", {
      admin: true,
      body: { slug: "no-echo-ws", name: "No Echo WS", shop_domain: "no-echo.example.test" },
    });
    assert.equal(ws.status, 201, ws.text);
    const wsId = ws.json.id as string;

    const adapter = createConnectionsConfigAdapter(t.deps);
    const ctx: TenantContext = {
      tenantId: wsId,
      surface: "console",
      principal: OWNER_PRINCIPAL,
    };
    const validPlan = await adapter.plan(ctx, adapter.validate(seededConfigInput()));

    const secretProbes = [
      ["sk", "live", "Con02RawTokenProbe0123456789"].join("_"),
      "plain-unprefixed-secret-value-never-echo-con02",
    ];

    const assertZeroEcho = (error: unknown, secret: string, label: string) => {
      assert.ok(isConfigAdapterError(error), `${label}: expected ConfigAdapterError`);
      const serialized = JSON.stringify({
        name: error.name,
        code: error.code,
        statusCode: error.statusCode,
        message: error.message,
        stack: error.stack ?? "",
        details: error.details ?? null,
        cause: error.cause ?? null,
      });
      assert.equal(serialized.includes(secret), false, `${label}: secret leaked into error serialization`);
    };

    for (const secret of secretProbes) {
      // 1. Secret inside plan.tenantId -> TENANT_MISMATCH with zero echo
      await assert.rejects(
        () => adapter.apply(ctx, { ...validPlan, tenantId: secret }),
        (err: unknown) => {
          assertZeroEcho(err, secret, "plan.tenantId");
          assert.equal((err as ConfigAdapterError).code, "TENANT_MISMATCH");
          return true;
        },
      );

      // 2. Lone UTF-16 surrogate inside plan.tenantId -> TENANT_MISMATCH with zero echo
      await assert.rejects(
        () => adapter.apply(ctx, { ...validPlan, tenantId: `${secret}\ud800` }),
        (err: unknown) => {
          assertZeroEcho(err, secret, "plan.tenantId lone surrogate");
          assert.equal((err as ConfigAdapterError).code, "TENANT_MISMATCH");
          return true;
        },
      );

      // 3. Secret inside plan.schema -> UNSUPPORTED_SCHEMA_VERSION with zero echo
      await assert.rejects(
        () => adapter.apply(ctx, { ...validPlan, schema: secret }),
        (err: unknown) => {
          assertZeroEcho(err, secret, "plan.schema");
          assert.equal((err as ConfigAdapterError).code, "UNSUPPORTED_SCHEMA_VERSION");
          return true;
        },
      );

      // 4. Secret inside validate(input.schema) -> UNSUPPORTED_SCHEMA_VERSION with zero echo
      assert.throws(
        () => adapter.validate({ schema: secret, schema_version: "1", resources: {} }),
        (err: unknown) => {
          assertZeroEcho(err, secret, "validate(input.schema)");
          assert.equal((err as ConfigAdapterError).code, "UNSUPPORTED_SCHEMA_VERSION");
          return true;
        },
      );

      // 5. Secret inside plan.observedRevision -> STALE_PLAN with zero echo
      await assert.rejects(
        () => adapter.apply(ctx, { ...validPlan, observedRevision: secret }),
        (err: unknown) => {
          assertZeroEcho(err, secret, "plan.observedRevision");
          assert.equal((err as ConfigAdapterError).code, "STALE_PLAN");
          return true;
        },
      );

      // 6. Secret inside ctx.surface -> VALIDATION_FAILED with zero echo
      await assert.rejects(
        () => adapter.apply({ ...ctx, surface: secret as TenantContext["surface"] }, validPlan),
        (err: unknown) => {
          assertZeroEcho(err, secret, "ctx.surface");
          assert.equal((err as ConfigAdapterError).code, "VALIDATION_FAILED");
          return true;
        },
      );

      // 7. Secret inside ctx.principal.actorId when canWrite: false -> WRITE_FORBIDDEN with zero echo
      await assert.rejects(
        () =>
          adapter.apply(
            {
              ...ctx,
              principal: { ...OWNER_PRINCIPAL, actorId: secret, canWrite: false },
            },
            validPlan,
          ),
        (err: unknown) => {
          assertZeroEcho(err, secret, "ctx.principal.actorId");
          assert.equal((err as ConfigAdapterError).code, "WRITE_FORBIDDEN");
          return true;
        },
      );

      // 8. Secret inside ConfigAdapterError cause (SECRET_DETECTED strips cause completely; vendor token scrubbed in all codes)
      const secretDetectedErr = new ConfigAdapterError("SECRET_DETECTED", "Secret rejected", {
        cause: new Error(secret),
      });
      assertZeroEcho(secretDetectedErr, secret, "error.cause (SECRET_DETECTED)");
    }

    // Also prove vendor token inside cause of non-SECRET_DETECTED error is scrubbed
    const vendorToken = secretProbes[0]!;
    const wrappedCauseErr = new ConfigAdapterError("VALIDATION_FAILED", "Validation failed", {
      cause: new Error(`wrapped ${vendorToken}`),
    });
    assertZeroEcho(wrappedCauseErr, vendorToken, "error.cause (VALIDATION_FAILED)");
  });

  it("never interpolates caller-supplied expectedPlanHash, expectedRevision, or idempotencyKey in direct applyWorkspaceConfigV1() live and dry-run mismatch errors (CON-02-R1)", async () => {
    const ws = await t.call("POST", "/admin/v1/workspaces", {
      admin: true,
      body: { slug: "con02-r1-ws", name: "CON-02-R1 WS", shop_domain: "con02-r1.example.test" },
    });
    assert.equal(ws.status, 201, ws.text);
    const wsId = ws.json.id as string;

    const adapter = createConnectionsConfigAdapter(t.deps);
    const ctx: TenantContext = {
      tenantId: wsId,
      surface: "http",
      principal: OWNER_PRINCIPAL,
    };

    const canonicalSeed = adapter.validate(seededConfigInput());
    const seedPlan = await adapter.plan(ctx, canonicalSeed, { prune: false });
    const seedApplied = await adapter.apply(ctx, seedPlan, { dryRun: false });
    assert.equal(seedApplied.applied, true);

    const beforeExport = await adapter.export(ctx);
    const desiredUpdate = buildDesiredFromExport(beforeExport);

    const mismatchPlanHash = `sha256:${"deadbeef".repeat(8)}`;
    const mismatchRevision = `sha256:${"cafebabe".repeat(8)}`;
    const idempotencyProbe = "idem-secret-probe-con02-r1-99887766";

    const assertNoValueLeak = (err: unknown, forbiddenValue: string, expectedCode: string, label: string) => {
      assert.ok(err instanceof ConfigV1ApplyError, `${label}: expected ConfigV1ApplyError`);
      assert.equal(err.status, 409, `${label}: expected HTTP 409`);
      assert.equal(err.code, expectedCode, `${label}: expected ${expectedCode}`);
      const inspected = inspect(err, { depth: null, showHidden: true });
      const errWithMeta = err as ConfigV1ApplyError & { details?: unknown; cause?: unknown };
      const fields = [
        err.message,
        err.stack ?? "",
        JSON.stringify(errWithMeta.details ?? null),
        JSON.stringify(errWithMeta.cause ?? null),
        inspected,
      ];
      for (const field of fields) {
        assert.equal(
          field.includes(forbiddenValue),
          false,
          `${label}: caller-supplied value "${forbiddenValue}" leaked into error`,
        );
      }
    };

    for (const dryRun of [true, false] as const) {
      await assert.rejects(
        () =>
          applyWorkspaceConfigV1(t.deps, wsId, desiredUpdate, {
            dryRun,
            expectedPlanHash: mismatchPlanHash,
          }),
        (err: unknown) => {
          assertNoValueLeak(err, mismatchPlanHash, "PLAN_HASH_MISMATCH", `expectedPlanHash dryRun=${dryRun}`);
          return true;
        },
      );

      await assert.rejects(
        () =>
          applyWorkspaceConfigV1(t.deps, wsId, desiredUpdate, {
            dryRun,
            expectedRevision: mismatchRevision,
          }),
        (err: unknown) => {
          assertNoValueLeak(err, mismatchRevision, "REVISION_MISMATCH", `expectedRevision dryRun=${dryRun}`);
          return true;
        },
      );
    }

    // Confirm zero DB mutation occurred after all live and dry-run rejections
    const afterRejectExport = await adapter.export(ctx);
    assert.equal(afterRejectExport.content_sha256, beforeExport.content_sha256);

    // Also prove direct applyWorkspaceConfigV1() IDEMPOTENCY_CONFLICT never echoes caller idempotencyKey
    const firstIdem = await applyWorkspaceConfigV1(t.deps, wsId, beforeExport, {
      dryRun: false,
      idempotencyKey: idempotencyProbe,
    });
    assert.equal(firstIdem.ok, true);
    await assert.rejects(
      () =>
        applyWorkspaceConfigV1(t.deps, wsId, desiredUpdate, {
          dryRun: false,
          idempotencyKey: idempotencyProbe,
        }),
      (err: unknown) => {
        assertNoValueLeak(err, idempotencyProbe, "IDEMPOTENCY_CONFLICT", "idempotencyKey conflict");
        return true;
      },
    );

    const afterIdemConflictExport = await adapter.export(ctx);
    assert.equal(afterIdemConflictExport.content_sha256, beforeExport.content_sha256);
  });
});
