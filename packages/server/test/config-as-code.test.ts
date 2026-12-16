import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it, type TestContext } from "node:test";
import { DEFAULT_COMMERCE_SCHEMA_GRAPH } from "@archwayai/connections-cdp";
import { klaviyoAdapter, segmentAdapter, webhookAdapter } from "@archwayai/connections-destinations";
import { ConnectionsAdminClient, ConnectionsMcpServer, runCli } from "@archwayai/connections-mcp";
import { CONNECTIONS_CONFIG_SCHEMA_VERSION } from "@archwayai/connections-sdk";
import type { ConnectionsWorkspaceConfigInput } from "@archwayai/connections-sdk";
import { and, eq, sql } from "drizzle-orm";
import { destinations, linkDomainConfigs, sources } from "../src/db/schema.ts";
import { hasActiveEngineSource } from "../src/router.ts";
import { ADMIN_KEY, createTestApp, fakeAdapter } from "./helpers.ts";

function coreConfig(customDomain: string | null = "go.northwind-stage.example"): ConnectionsWorkspaceConfigInput {
  return {
    schemaVersion: CONNECTIONS_CONFIG_SCHEMA_VERSION,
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
      {
        kind: "engine",
        name: "Commerce Engine",
        defaultConsentScope: "unknown",
        environment: "production",
        rateLimitPerMinute: 600,
        disabled: false,
      },
    ],
    destinations: [
      {
        type: "fake_marketing",
        name: "Paid Media Mock",
        enabled: true,
        config: { eventMap: { purchase: "OrderCompleted" } },
        eventFilter: {
          include: ["purchase"],
          when: 'event_name == "purchase" && properties.value_minor >= 1000',
        },
        consentCategory: "marketing",
        testMode: true,
        credentialRef: "northwind_mkt",
        retryWindowHours: 48,
        maxConcurrency: 4,
        requestsPerSecond: 25,
      },
      {
        type: "webhook",
        name: "Partner Webhook",
        enabled: false,
        config: { url: "https://hooks.northwind-example.test/v1/events" },
        eventFilter: {},
        consentCategory: "analytics",
        testMode: true,
        credentialRef: "northwind_wh",
        retryWindowHours: 24,
      },
    ],
    trackingPlans: [
      {
        name: "Draft Plan",
        status: "draft",
        enforcementMode: "observe",
        rules: { allow_unlisted_events: true, events: {} },
      },
      {
        name: "Prod Plan",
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
        name: "VIP Tier Sync",
        enabled: false,
        driver: "postgres",
        connectionRef: "warehouse_ro",
        querySql: "SELECT user_id, email FROM analytics.vip_users",
        primaryKeyColumn: "user_id",
        eventName: "identify",
        eventType: "identify",
        syncMode: "diff",
        removedEventName: "vip_removed",
        columnMapping: { user_id: "user_id", email: "email" },
        defaultConsentScope: "analytics",
        scheduleMinutes: 60,
      },
    ],
    linkDomain: {
      customDomain,
      brandName: "Northwind",
      appleTeamId: "TEAM123456",
      appleBundleIds: ["com.northwind.app"],
      appleAppClipIds: [],
      applePaths: ["/l/*", "/go/*"],
      iosAppStoreUrl: "https://apps.apple.com/app/id123456789",
      androidPackageName: "com.northwind.app",
      androidSha256Fingerprints: ["AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99"],
      defaultFallbackUrl: "https://northwind-example.test",
    },
  };
}

function cdpSection(): NonNullable<ConnectionsWorkspaceConfigInput["cdp"]> {
  return {
    idrPolicy: {
      strictAuth: true,
      maxInstanceIds: 20,
      maxEmailHashes: 4,
      maxPhoneHashes: 4,
      denylistValues: ["bot@example.com"],
      enableAccountGraph: true,
      enableHouseholdGraph: true,
    },
    dataGraph: null,
    computedTraits: [
      {
        key: "purchases_30d",
        name: "Purchases 30d",
        sourceKind: "events",
        eventName: "purchase",
        propertyPath: null,
        aggregation: "count",
        window: "30d",
        filterJson: {},
        enabled: true,
      },
    ],
    audiences: [
      {
        name: "Repeat Buyers",
        ir: {
          version: "audience-ir/1",
          workspaceId: "00000000-0000-4000-8000-000000000001",
          root: {
            kind: "group",
            op: "and",
            children: [
              {
                kind: "event",
                eventName: "purchase",
                quantifier: { op: ">=", value: 2 },
                window: { kind: "last_days", days: 30 },
              },
            ],
          },
        },
        holdoutPct: 10,
        holdoutSalt: "repeat_v1",
      },
    ],
    journeys: [
      {
        name: "Post Purchase Onboarding",
        graph: {
          entryNodeId: "n_entry",
          nodes: [
            { id: "n_entry", type: "entry", triggerKind: "event", eventName: "purchase", next: "n_wait" },
            { id: "n_wait", type: "time_delay", delaySec: 3600, next: null },
          ],
          exitRules: [{ eventName: "order_refunded", matchCorrelationKey: false, reason: "refunded" }],
        },
      },
    ],
  };
}

describe("Connections Config-as-Code (Live PG18 + Admin API + CLI/MCP)", () => {
  it("supports core export/diff/dry-run/apply, idempotency, webhook warning, link verification rules, cdp_disabled 404, and cross-workspace portability", async () => {
    const t = await createTestApp({
      cdpEnabled: false,
      adapters: {
        fake_marketing: fakeAdapter("fake_marketing", "marketing"),
        webhook: webhookAdapter,
      },
    });
    const admin = (method: string, path: string, body?: unknown) =>
      t.call(method, `/admin/v1${path}`, { admin: true, ...(body !== undefined ? { body } : {}) });
    try {
      const wsStage = await admin("POST", "/workspaces", { slug: "stage-ws", name: "Stage" });
      assert.equal(wsStage.status, 201);
      const stageId = (wsStage.json as { id: string }).id;
      const wsProd = await admin("POST", "/workspaces", { slug: "prod-ws", name: "Prod" });
      assert.equal(wsProd.status, 201);

      const initialExport = await admin("GET", "/workspaces/stage-ws/config");
      assert.equal(initialExport.status, 200);
      assert.equal((initialExport.json as { cdp_enabled: boolean }).cdp_enabled, false);
      assert.equal((initialExport.json as { config: { cdp?: unknown } }).config.cdp, undefined);

      const cdpRejected = await admin("POST", "/workspaces/stage-ws/config/diff", {
        config: { ...coreConfig(), cdp: cdpSection() },
      });
      assert.equal(cdpRejected.status, 404);
      assert.equal((cdpRejected.json as { error: string }).error, "cdp_disabled");

      const unknownAdapter = await admin("POST", "/workspaces/stage-ws/config/diff", {
        config: {
          ...coreConfig(),
          destinations: [{ type: "nonexistent_adapter", name: "Bad", config: {} }],
        },
      });
      assert.equal(unknownAdapter.status, 400);

      const desired = coreConfig(null);
      const badDryRunString = await admin("POST", "/workspaces/stage-ws/config/apply", {
        config: desired,
        dry_run: "true",
      });
      assert.equal(badDryRunString.status, 400);
      const badDryRunCamel = await admin("POST", "/workspaces/stage-ws/config/apply", {
        config: desired,
        dryRun: true,
      });
      assert.equal(badDryRunCamel.status, 400);

      const dryRun = await admin("POST", "/workspaces/stage-ws/config/apply", {
        config: desired,
        dry_run: true,
      });
      assert.equal(dryRun.status, 200);
      const dryResult = (dryRun.json as { result: { applied: boolean; dryRun: boolean; diff: { counts: { create: number } } } }).result;
      assert.equal(dryResult.applied, false);
      assert.equal(dryResult.dryRun, true);
      assert.equal(dryResult.diff.counts.create, 9);
      const sourcesAfterDry = await admin("GET", "/workspaces/stage-ws/sources");
      assert.equal((sourcesAfterDry.json as unknown[]).length, 0);

      await t.deps.db.insert(sources).values({
        workspaceId: stageId,
        kind: "engine",
        name: "__archway_in_app_system",
        defaultConsentScope: "analytics",
        environment: "production",
      });

      const withWebhookSource: ConnectionsWorkspaceConfigInput = {
        ...desired,
        sources: [
          ...desired.sources!,
          {
            kind: "shopify",
            name: "Shopify Store",
            defaultConsentScope: "unknown",
            environment: "production",
            rateLimitPerMinute: 600,
            disabled: false,
          },
        ],
      };
      const firstApply = await admin("POST", "/workspaces/stage-ws/config/apply", {
        config: withWebhookSource,
      });
      assert.equal(firstApply.status, 200);
      const firstRes = (firstApply.json as { result: { applied: boolean; appliedCounts: Record<string, number>; warnings: string[] } }).result;
      assert.equal(firstRes.applied, true);
      assert.equal(firstRes.appliedCounts.sources, 4);
      assert.equal(firstRes.appliedCounts.destinations, 2);
      assert.equal(firstRes.appliedCounts.trackingPlans, 2);
      assert.equal(firstRes.appliedCounts.retlSyncs, 1);
      assert.equal(firstRes.appliedCounts.linkDomain, 1);
      assert.ok(firstRes.warnings.some((w) => w.includes("sources.Shopify Store") && w.includes("/credentials")));
      assert.equal(await hasActiveEngineSource(t.deps, stageId), false);

      const listedSources = (await admin("GET", "/workspaces/stage-ws/sources")).json as { id: string; name: string; kind: string }[];
      const httpSrc = listedSources.find((s) => s.name === "Storefront Web")!;
      const provHttp = await admin("POST", `/workspaces/stage-ws/sources/${httpSrc.id}/credentials`, {});
      assert.equal(provHttp.status, 200);
      assert.ok((provHttp.json as { write_key?: string }).write_key);

      const [beforeBadRotate] = await t.deps.db.select().from(sources).where(eq(sources.id, httpSrc.id));
      const badJsonRotate = await t.call("POST", `/admin/v1/workspaces/stage-ws/sources/${httpSrc.id}/credentials`, {
        admin: true,
        raw: "{malformed",
      });
      assert.equal(badJsonRotate.status, 400);
      const [afterBadRotate] = await t.deps.db.select().from(sources).where(eq(sources.id, httpSrc.id));
      assert.equal(afterBadRotate?.keyHash, beforeBadRotate?.keyHash);

      const postDiff = await admin("POST", "/workspaces/stage-ws/config/diff", { config: withWebhookSource });
      assert.equal(postDiff.status, 200);
      const diffBody = (postDiff.json as { diff: { inSync: boolean; counts: { create: number; update: number } } }).diff;
      assert.equal(diffBody.inSync, true);
      assert.equal(diffBody.counts.create, 0);
      assert.equal(diffBody.counts.update, 0);

      const secondApply = await admin("POST", "/workspaces/stage-ws/config/apply", { config: withWebhookSource });
      const secondRes = (secondApply.json as { result: { beforeDigest: string; afterDigest: string; appliedCounts: Record<string, number> } }).result;
      assert.equal(secondRes.beforeDigest, secondRes.afterDigest);
      assert.equal(Object.values(secondRes.appliedCounts).reduce((a, b) => a + b, 0), 0);

      const stageExport = await admin("GET", "/workspaces/stage-ws/config");
      const stageExportBody = stageExport.json as { config: { sources: { name: string }[] }; digest: string };
      assert.equal(stageExportBody.config.sources.some((s) => s.name === "__archway_in_app_system"), false);
      const prodApply = await admin("POST", "/workspaces/prod-ws/config/apply", {
        config: stageExportBody.config,
      });
      assert.equal(prodApply.status, 200);
      const prodExport = await admin("GET", "/workspaces/prod-ws/config");
      assert.equal((prodExport.json as { digest: string }).digest, stageExportBody.digest);

      const withDomain = coreConfig("go.northwind-stage.example");
      await admin("POST", "/workspaces/stage-ws/config/apply", { config: withDomain });
      const verifiedAt = new Date("2026-12-16T00:00:00.000Z");
      await t.deps.db
        .update(linkDomainConfigs)
        .set({ domainVerifiedAt: verifiedAt })
        .where(eq(linkDomainConfigs.workspaceId, stageId));

      const sameDomainBrandEdit = coreConfig("go.northwind-stage.example");
      sameDomainBrandEdit.linkDomain!.brandName = "Northwind Updated";
      await admin("POST", "/workspaces/stage-ws/config/apply", { config: sameDomainBrandEdit });
      const [afterSameDomain] = await t.deps.db
        .select()
        .from(linkDomainConfigs)
        .where(eq(linkDomainConfigs.workspaceId, stageId));
      assert.equal(afterSameDomain?.domainVerifiedAt?.toISOString(), verifiedAt.toISOString());

      const sameDomainAasaEdit = coreConfig("go.northwind-stage.example");
      sameDomainAasaEdit.linkDomain!.appleBundleIds = ["com.northwind.app", "com.northwind.beta"];
      await admin("POST", "/workspaces/stage-ws/config/apply", { config: sameDomainAasaEdit });
      const [afterAasaEdit] = await t.deps.db
        .select()
        .from(linkDomainConfigs)
        .where(eq(linkDomainConfigs.workspaceId, stageId));
      assert.equal(afterAasaEdit?.domainVerifiedAt, null);

      await t.deps.db
        .update(destinations)
        .set({ config: { url: "https://hooks.northwind-example.test/v1/events", headers: { "X-API-Key": "leaked-header-val" } } })
        .where(and(eq(destinations.workspaceId, stageId), eq(destinations.name, "Partner Webhook")));
      const blockedExport = await admin("GET", "/workspaces/stage-ws/config");
      assert.equal(blockedExport.status, 409);
      assert.equal((blockedExport.json as { error: string }).error, "export_blocked_raw_secret");
    } finally {
      await t.drop();
    }
  });

  it("supports optional CDP config-as-code, active-journey version safety, cross-workspace digest parity, and CLI/MCP Decision Card gating", async () => {
    const t = await createTestApp({
      cdpEnabled: true,
      adapters: {
        fake_marketing: fakeAdapter("fake_marketing", "marketing"),
        webhook: webhookAdapter,
      },
    });
    const admin = (method: string, path: string, body?: unknown) =>
      t.call(method, `/admin/v1${path}`, { admin: true, ...(body !== undefined ? { body } : {}) });
    const tmpDir = mkdtempSync(join(tmpdir(), "conn-cfg-cli-"));
    try {
      const wsA = await admin("POST", "/workspaces", { slug: "cdp-stage", name: "CDP Stage" });
      assert.equal(wsA.status, 201);
      const stageId = (wsA.json as { id: string }).id;
      const wsB = await admin("POST", "/workspaces", { slug: "cdp-prod", name: "CDP Prod" });
      assert.equal(wsB.status, 201);

      const fullDesired: ConnectionsWorkspaceConfigInput = {
        ...coreConfig(null),
        cdp: {
          ...cdpSection(),
          dataGraph: DEFAULT_COMMERCE_SCHEMA_GRAPH as unknown as Record<string, unknown>,
          computedTraits: [
            ...cdpSection().computedTraits!,
            {
              key: "legacy_disabled_trait",
              name: "Legacy Disabled Trait",
              sourceKind: "events",
              eventName: "purchase",
              propertyPath: "nonexistent_removed_prop",
              aggregation: "sum",
              window: "30d",
              filterJson: {},
              enabled: false,
            },
          ],
          audiences: [
            ...cdpSection().audiences!,
            {
              name: "Frequent Trait Buyers",
              ir: {
                version: "audience-ir/1",
                workspaceId: "00000000-0000-4000-8000-000000000001",
                root: {
                  kind: "group",
                  op: "and",
                  children: [{ kind: "trait", trait: "purchases_30d", op: "gte", value: 2 }],
                },
              },
              holdoutPct: 0,
              holdoutSalt: null,
            },
            {
              name: "VIP Dependent Segment",
              ir: {
                version: "audience-ir/1",
                workspaceId: "00000000-0000-4000-8000-000000000001",
                root: {
                  kind: "group",
                  op: "and",
                  children: [{ kind: "audience_ref", audienceId: "name:Repeat Buyers", member: true }],
                },
              },
              holdoutPct: 0,
              holdoutSalt: null,
            },
          ],
        },
      };

      const fetchViaApp: typeof fetch = async (input, init) => t.app.fetch(new Request(input, init));
      const client = new ConnectionsAdminClient({
        baseUrl: "http://127.0.0.1",
        adminKey: ADMIN_KEY,
        fetch: fetchViaApp,
      });

      const applied = (await client.applyWorkspaceConfig("cdp-stage", fullDesired as unknown as Record<string, unknown>)) as {
        result: { applied: boolean; appliedCounts: Record<string, number>; warnings: string[] };
      };
      assert.equal(applied.result.applied, true);
      assert.equal(applied.result.appliedCounts.cdpIdrPolicy, 1);
      assert.equal(applied.result.appliedCounts.cdpComputedTraits, 2);
      assert.equal(applied.result.appliedCounts.cdpAudiences, 3);
      assert.equal(applied.result.appliedCounts.cdpJourneys, 1);
      assert.ok(applied.result.warnings.some((w) => w.includes("Frequent Trait Buyers") && w.includes("pending trait computation")));

      const prodId = (wsB.json as { id: string }).id;
      const traitAudRow = await t.deps.db.execute<{ graph_usable: boolean }>(sql`
        SELECT graph_usable FROM cdp_audiences WHERE workspace_id = ${stageId}::uuid AND name = 'Frequent Trait Buyers'
      `);
      assert.equal(traitAudRow.rows[0]?.graph_usable, false);

      const audienceOnlyDiff = await admin("POST", "/workspaces/cdp-stage/config/diff", {
        config: {
          schemaVersion: CONNECTIONS_CONFIG_SCHEMA_VERSION,
          cdp: {
            audiences: [
              {
                name: "Existing Trait Dependent",
                ir: {
                  version: "audience-ir/1",
                  workspaceId: "00000000-0000-4000-8000-000000000001",
                  root: {
                    kind: "group",
                    op: "and",
                    children: [{ kind: "trait", trait: "purchases_30d", op: "gte", value: 1 }],
                  },
                },
              },
            ],
          },
        },
      });
      assert.equal(audienceOnlyDiff.status, 200);

      const journeyRows = await t.deps.db.execute<{ journey_id: string; status: string; active_version_id: string }>(sql`
        SELECT journey_id, status, active_version_id FROM journeys WHERE workspace_id = ${stageId}::uuid
      `);
      assert.equal(journeyRows.rows[0]?.status, "draft");
      const journeyId = journeyRows.rows[0]!.journey_id;
      const v1Id = journeyRows.rows[0]!.active_version_id;

      const stageExport = (await client.exportWorkspaceConfig("cdp-stage")) as {
        config: Record<string, unknown>;
        digest: string;
        cdp_enabled: boolean;
      };
      assert.equal(stageExport.cdp_enabled, true);

      await client.applyWorkspaceConfig("cdp-prod", stageExport.config);
      const prodExport = (await client.exportWorkspaceConfig("cdp-prod")) as { digest: string };
      assert.equal(prodExport.digest, stageExport.digest);

      const prodAuds = await t.deps.db.execute<{ audience_id: string; name: string; ir_json: { root: { children: { audienceId?: string }[] } } }>(sql`
        SELECT audience_id, name, ir_json FROM cdp_audiences WHERE workspace_id = ${prodId}::uuid
      `);
      const prodRepeat = prodAuds.rows.find((a) => a.name === "Repeat Buyers")!;
      const prodDependent = prodAuds.rows.find((a) => a.name === "VIP Dependent Segment")!;
      assert.equal(prodDependent.ir_json.root.children[0]?.audienceId, prodRepeat.audience_id);

      await t.deps.db.execute(sql`
        UPDATE journeys SET status = 'active' WHERE workspace_id = ${stageId}::uuid AND journey_id = ${journeyId}::uuid
      `);

      const updatedJourneyConfig: ConnectionsWorkspaceConfigInput = {
        ...fullDesired,
        cdp: {
          ...fullDesired.cdp!,
          journeys: [
            {
              name: "Post Purchase Onboarding",
              graph: {
                entryNodeId: "n_entry",
                nodes: [
                  { id: "n_entry", type: "entry", triggerKind: "event", eventName: "purchase", next: "n_wait" },
                  { id: "n_wait", type: "time_delay", delaySec: 7200, next: null },
                ],
                exitRules: [{ eventName: "order_refunded", matchCorrelationKey: false, reason: "refunded" }],
              },
            },
          ],
        },
      };
      await client.applyWorkspaceConfig("cdp-stage", updatedJourneyConfig as unknown as Record<string, unknown>);

      const afterActiveUpdate = await t.deps.db.execute<{ status: string; active_version_id: string }>(sql`
        SELECT status, active_version_id FROM journeys WHERE workspace_id = ${stageId}::uuid AND journey_id = ${journeyId}::uuid
      `);
      assert.equal(afterActiveUpdate.rows[0]?.status, "active");
      assert.equal(afterActiveUpdate.rows[0]?.active_version_id, v1Id);

      const versions = await t.deps.db.execute<{ version_num: number; published_at: string | null }>(sql`
        SELECT version_num, published_at FROM journey_versions WHERE workspace_id = ${stageId}::uuid AND journey_id = ${journeyId}::uuid ORDER BY version_num
      `);
      assert.equal(versions.rows.length, 2);
      assert.equal(versions.rows[1]?.version_num, 2);
      assert.equal(versions.rows[1]?.published_at, null);

      const postDiff = (await client.diffWorkspaceConfig(
        "cdp-stage",
        updatedJourneyConfig as unknown as Record<string, unknown>,
      )) as { diff: { inSync: boolean } };
      assert.equal(postDiff.diff.inSync, true);

      const execCli = async (argv: string[], env: Record<string, string> = {}) => {
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        let out = "";
        let err = "";
        stdout.on("data", (d) => { out += String(d); });
        stderr.on("data", (d) => { err += String(d); });
        const code = await runCli(argv, {
          stdin: new PassThrough(),
          stdout,
          stderr,
          env,
          fetch: fetchViaApp,
        });
        return { code, out, err };
      };

      const exportedPath = join(tmpDir, "exported.json");
      const cliExport = await execCli(
        ["config", "export", "cdp-stage", "--out", exportedPath],
        { CONNECTIONS_URL: "http://127.0.0.1", CONNECTIONS_ADMIN_KEY: ADMIN_KEY },
      );
      assert.equal(cliExport.code, 0);
      assert.equal(JSON.parse(readFileSync(exportedPath, "utf8")).schemaVersion, CONNECTIONS_CONFIG_SCHEMA_VERSION);

      const cliValidate = await execCli(["config", "validate", "--config-file", exportedPath]);
      assert.equal(cliValidate.code, 0);
      assert.equal(JSON.parse(cliValidate.out).valid, true);

      const cliDryRun = await execCli(
        ["config", "apply", "cdp-prod", "--config-file", exportedPath, "--dry-run"],
        { CONNECTIONS_URL: "http://127.0.0.1", CONNECTIONS_ADMIN_KEY: ADMIN_KEY },
      );
      assert.equal(cliDryRun.code, 0);
      assert.equal(JSON.parse(cliDryRun.out).result.dryRun, true);

      const cliProposal = await execCli(
        ["config", "apply", "cdp-prod", "--config-file", exportedPath],
        { CONNECTIONS_URL: "http://127.0.0.1", CONNECTIONS_ADMIN_KEY: ADMIN_KEY },
      );
      assert.equal(cliProposal.code, 0);
      const proposalJson = JSON.parse(cliProposal.out) as {
        status: string;
        decision_card: { payload: { digest: string } };
      };
      assert.equal(proposalJson.status, "proposal_required");
      const digest = proposalJson.decision_card.payload.digest;
      assert.equal(digest.length, 64);

      const cliMissingDigest = await execCli(
        ["config", "apply", "cdp-prod", "--config-file", exportedPath, "--confirm"],
        { CONNECTIONS_URL: "http://127.0.0.1", CONNECTIONS_ADMIN_KEY: ADMIN_KEY, CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" },
      );
      assert.equal(cliMissingDigest.code, 1);
      assert.equal(JSON.parse(cliMissingDigest.out).status, "approval_mismatch");

      const cliExecuted = await execCli(
        ["config", "apply", "cdp-prod", "--config-file", exportedPath, "--confirm", "--approval-digest", digest],
        { CONNECTIONS_URL: "http://127.0.0.1", CONNECTIONS_ADMIN_KEY: ADMIN_KEY, CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" },
      );
      assert.equal(cliExecuted.code, 0);
      assert.equal(JSON.parse(cliExecuted.out).status, "executed");
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      await t.drop();
    }
  });
});

describe("Config-as-Code with Segment and destination amounts", () => {
  const version = { schemaVersion: CONNECTIONS_CONFIG_SCHEMA_VERSION };
  const money = { purchase: "revenue", refund: "refund" };
  const direct = { type: "klaviyo", name: "Direct", testMode: true, credentialRef: "direct", config: { money } };
  const relay = {
    type: "segment", name: "Relay", testMode: true, enabled: true, credentialRef: "relay",
    config: { region: "eu", targets: ["Klaviyo"] }, eventFilter: { sourceNames: ["App"] },
  };

  async function setup(ctx: TestContext) {
    const t = await createTestApp({ adapters: { segment: segmentAdapter, klaviyo: klaviyoAdapter, webhook: webhookAdapter } });
    ctx.after(() => t.drop());
    const root = "/admin/v1/workspaces";
    const get = (path: string) => t.call("GET", root + path, { admin: true });
    const post = (path: string, body: object) => t.call("POST", root + path, { admin: true, body });
    const shop = await post("", { slug: "shop", name: "shop" });
    assert.equal(shop.status, 201);
    assert.equal((await post("", { slug: "copy", name: "copy" })).status, 201);
    const apply = (config: object, slug = "shop") => post("/" + slug + "/config/apply", { config });
    const read = (slug = "shop") => get("/" + slug + "/config");
    const conflict = (name: string, config: object, error: string) => ctx.test(name, async () => {
      const before = await read();
      assert.equal(before.status, 200);
      const diff = await post("/shop/config/diff", { config });
      const preview = await post("/shop/config/apply", { config, dry_run: true });
      assert.deepEqual((await read()).json, before.json);
      const write = await apply(config);
      assert.deepEqual((await read()).json, before.json);
      const client = new ConnectionsAdminClient({
        baseUrl: "http://127.0.0.1", adminKey: ADMIN_KEY,
        fetch: async (input, init) => t.app.fetch(new Request(input, init)),
      });
      const mcp = new ConnectionsMcpServer({ ctx: { client, allowMutations: false, env: {}, now: () => new Date() } });
      const proposal = await mcp.handleMessage({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "connections_apply_config", arguments: { workspace: "shop", config } },
      });
      const outcome = (res: typeof diff) => [res.status, res.json.error];
      const expected = [409, error];
      assert.deepEqual({ diff: outcome(diff), preview: outcome(preview), write: outcome(write) },
        { diff: expected, preview: expected, write: expected });
      assert.equal((proposal?.result as { isError?: boolean }).isError, true);
      assert.ok(JSON.stringify(proposal).includes(error));
    });
    return { t, get, post, apply, read, conflict, shopId: shop.json.id as string };
  }

  for (const name of ["vip", "v".repeat(128)]) {
    it(`round-trips a generated source for a ${name.length}-character sync name`, async ctx => {
      const { get, post, apply, read } = await setup(ctx);
      const sync = { ...coreConfig().retlSyncs![0], name };
      assert.equal((await apply({ ...version, retlSyncs: [sync] })).status, 200);
      const [source] = (await get("/shop/sources")).json;
      const created = await post("/shop/destinations", {
        type: direct.type, name: direct.name, enabled: false, test_mode: true,
        credential_ref: direct.credentialRef, event_filter: { source_ids: [source.id] },
      });
      assert.equal(created.status, 201, created.text);
      const { config, digest } = (await read()).json;
      assert.deepEqual(config.sources, []);
      assert.equal(config.retlSyncs[0].name, name);
      assert.deepEqual(config.destinations[0].eventFilter, { sourceNames: [`retl:${name}`] });
      for (const slug of ["shop", "copy"]) {
        await ctx.test(slug, async () => {
          const path = `/${slug}/config`;
          const before = (await read(slug)).json;
          const diff = await post(path + "/diff", { config });
          const preview = await post(path + "/apply", { config, dry_run: true });
          assert.deepEqual((await read(slug)).json, before);
          const write = await apply(config, slug);
          for (const res of [diff, preview, write]) assert.equal(res.status, 200, res.text);
          assert.equal(diff.json.diff.inSync, slug === "shop");
          assert.equal(preview.json.result.dryRun, true);
          assert.equal(write.json.result.appliedCounts.destinations, slug === "shop" ? 0 : 1);
          assert.equal(write.json.result.appliedCounts.retlSyncs, slug === "shop" ? 0 : 1);
          const [local] = (await get(`/${slug}/sources`)).json;
          const [route] = (await get(`/${slug}/destinations`)).json;
          assert.equal(local.kind, "reverse_etl");
          assert.equal(local.id === source.id, slug === "shop");
          assert.deepEqual(route.event_filter.source_ids, [local.id]);
          assert.equal((await read(slug)).json.digest, digest);
          assert.equal((await post(path + "/diff", { config })).json.diff.inSync, true);
          const patch = { ...config.destinations[0], retryWindowHours: 12 };
          assert.equal((await apply({ ...version, destinations: [patch] }, slug)).status, 200);
          assert.deepEqual((await get(`/${slug}/destinations`)).json[0].event_filter.source_ids, [local.id]);
        });
      }
    });
  }

  it("rejects missing, ineligible and ambiguous generated sources", async ctx => {
    const { t, shopId, apply, conflict } = await setup(ctx);
    const eventFilter = { sourceNames: ["retl:vip"] };
    const config = { ...version, destinations: [{ ...direct, eventFilter }] };
    const sync = { ...version, retlSyncs: [{ ...coreConfig().retlSyncs![0], name: "vip" }] };
    await conflict("missing sync", config, "invalid_source_reference");
    await conflict("Segment cannot use a generated source", {
      ...sync, destinations: [{ ...relay, eventFilter }],
    }, "invalid_source_reference");
    assert.equal((await apply(sync)).status, 200);
    await conflict("Segment cannot use an existing generated source", {
      ...version, destinations: [{ ...relay, eventFilter }],
    }, "invalid_source_reference");
    await t.deps.db.insert(sources).values({ workspaceId: shopId, kind: "http", name: " retl:vip " });
    await conflict("ambiguous name", config, "invalid_source_reference");
  });

  it("does not bind a destination or a new sync to a retained source from a deleted sync", async ctx => {
    const { t, shopId, conflict } = await setup(ctx);
    const name = "deleted:00000000-0000-4000-8000-000000000001";
    const ref = `retl:${name}`;
    await t.deps.db.insert(sources).values({ workspaceId: shopId, kind: "reverse_etl", name: ref, disabledAt: new Date() });
    await conflict("retired source", {
      ...version, destinations: [{ ...direct, eventFilter: { sourceNames: [ref] } }],
    }, "invalid_source_reference");
    await conflict("reserved generated name", {
      ...version, retlSyncs: [{ ...coreConfig().retlSyncs![0], name }],
    }, "invalid_source_reference");
  });

  it("can repair an existing route after its sync is deleted without exporting a retired source ID", async ctx => {
    const { t, get, post, apply, read } = await setup(ctx);
    const sync = { ...coreConfig().retlSyncs![0], name: "vip" };
    const route = { ...direct, eventFilter: { sourceNames: ["retl:vip"] } };
    assert.equal((await apply({ ...version, retlSyncs: [sync], destinations: [route] })).status, 200);
    const [created] = (await get("/shop/retl/syncs")).json;
    const removed = await t.call("DELETE", "/admin/v1/workspaces/shop/retl/syncs/" + created.id, { admin: true });
    assert.equal(removed.status, 200);
    const stale = await read();
    assert.equal(stale.status, 409);
    assert.ok(!stale.text.includes(created.id));
    assert.equal((await apply({ ...version, sources: [{ kind: "http", name: "App" }] })).status, 200);
    const repair = { ...version, destinations: [{ ...direct, eventFilter: { sourceNames: ["App"] } }] };
    assert.equal((await post("/shop/config/diff", { config: repair })).status, 200);
    assert.equal((await post("/shop/config/apply", { config: repair, dry_run: true })).status, 200);
    assert.equal((await apply(repair)).status, 200);
    assert.deepEqual((await read()).json.config.destinations[0].eventFilter.sourceNames, ["App"]);
    assert.equal((await post("/shop/config/diff", { config: repair })).json.diff.inSync, true);
  });

  it("preserves the approved amount during unrelated edits and requires a preview to change it", async ctx => {
    const { apply, read } = await setup(ctx);
    const write = (config: object) => apply({ ...version, destinations: [{ ...direct, config }] });
    assert.equal((await write({ money })).status, 200);
    assert.equal((await write({ defaultCountry: "US" })).status, 200);
    assert.deepEqual((await read()).json.config.destinations[0].config.money, money);
    assert.equal((await write({ defaultCountry: "US" })).json.result.appliedCounts.destinations, 0);
    const change = await write({ money: { ...money, purchase: "order_total" } });
    assert.equal(change.status, 409);
    assert.equal(change.json.error, "money_preview_required");
    assert.deepEqual((await read()).json.config.destinations[0].config.money, money);
    const unsupported = { name: "Hook", type: "webhook", config: { url: "https://hooks.example.com", money } };
    assert.equal((await apply({ ...version, destinations: [unsupported] })).status, 400);
  });

  it("maps source names to local IDs, keeps activation and handoff state private, and rejects overlapping writers", async ctx => {
    const { t, post, apply, read, conflict, shopId } = await setup(ctx);
    const config = { ...version, sources: [{ kind: "http", name: "App" }], destinations: [relay, { ...direct, eventFilter: relay.eventFilter }] };
    const first = await apply(config);
    assert.equal(first.status, 200, first.text);
    const exported = await read();
    assert.equal(exported.status, 200, exported.text);
    const portable = exported.json.config;
    const routes = portable.destinations;
    assert.deepEqual(routes.map((d: { eventFilter: object }) => d.eventFilter), [relay.eventFilter, relay.eventFilter]);
    assert.equal(routes[1].credentialRef, "relay");
    assert.deepEqual(routes[0].config.money, money);
    assert.equal((await apply(portable)).json.result.appliedCounts.destinations, 0);
    assert.equal((await apply(portable, "copy")).status, 200);
    assert.equal((await read("copy")).json.digest, exported.json.digest);
    const localSources = await t.deps.db.select().from(sources);
    const rows = await t.deps.db.select().from(destinations);
    assert.equal(rows.length, 4);
    for (const row of rows) {
      assert.deepEqual(row.eventFilter.source_ids, [localSources.find(s => s.workspaceId === row.workspaceId)!.id]);
      if (row.type === "segment") assert.ok(row.eventFilter.segment_since);
    }
    assert.equal((await post("/shop/sources", { kind: "http", name: "Web" })).status, 201);
    const change = (item: object) => ({ ...version, destinations: [item] });
    await conflict("unknown source on a skipped type change", change({
      ...direct, name: relay.name, eventFilter: { sourceNames: ["missing"] },
    }), "invalid_source_reference");
    await conflict("move activated relay", change({ ...relay, eventFilter: { sourceNames: ["Web"] } }), "fixed_collection_source");
    await conflict("change activated targets", change({ ...relay, config: { targets: ["Amplitude"] } }), "handoff_required");
    await conflict("enable overlapping direct writer", change({ ...routes[0], enabled: true }), "overlapping_segment_route");
    await conflict("remove relay credential", change({ ...relay, credentialRef: null }), "credential_ref_required");
    await conflict("add a second relay", change({ ...relay, name: "Other" }), "duplicate_relay");
    const route = rows.find(d => d.type === "segment" && d.workspaceId === shopId)!;
    const peer = rows.find(d => d.type === "klaviyo" && d.workspaceId === shopId)!;
    const path = "/shop/destinations/" + route.id + "/segment-handoff";
    const request = { to: "direct", direct_id: peer.id, target: "Klaviyo" };
    const preview = await post(path, request);
    assert.equal(preview.status, 200, preview.text);
    assert.equal((await post(path, { ...request, revision: preview.json.revision })).status, 200);
    const after = (await read()).json.config;
    assert.deepEqual(after.destinations[1].eventFilter, relay.eventFilter);
    await conflict("restore pre-handoff manifest", portable, "handoff_required");
    const update = { ...after.destinations[1], retryWindowHours: 12, eventFilter: { include: ["purchase"] } };
    assert.equal((await apply({ ...version, destinations: [update] })).status, 200);
    const [saved] = await t.deps.db.select().from(destinations).where(eq(destinations.id, route.id));
    assert.deepEqual(saved!.eventFilter.source_ids, route.eventFilter.source_ids);
    assert.equal(saved!.eventFilter.segment_since, route.eventFilter.segment_since);
    assert.equal(saved!.eventFilter.handoff?.empty, true);
    assert.equal((await apply({ ...version, destinations: [{ ...update, enabled: true }] })).status, 409);
  });

  it("can activate a relay and move the direct writer to another source in the same plan", async ctx => {
    const { apply, post, read } = await setup(ctx);
    const writer = { ...direct, name: "Writer", enabled: true, eventFilter: relay.eventFilter };
    const initial = { ...version, sources: [{ kind: "http", name: "App" }], destinations: [writer] };
    assert.equal((await apply(initial)).status, 200);
    const moved = { ...writer, eventFilter: { sourceNames: ["Web"] } };
    const config = { ...version, sources: [{ kind: "pixel", name: "Web" }], destinations: [relay, moved] };
    assert.equal((await post("/shop/config/diff", { config })).status, 200);
    assert.equal((await post("/shop/config/apply", { config, dry_run: true })).status, 200);
    assert.equal((await apply(config)).status, 200);
    const routes = (await read()).json.config.destinations;
    assert.deepEqual(routes.map((d: { eventFilter: object }) => d.eventFilter), [relay.eventFilter, moved.eventFilter]);
  });

  it("rejects unscoped relays and unresolved names in dry runs and live applies", async ctx => {
    const { post, read } = await setup(ctx);
    for (const item of [{ ...relay, eventFilter: {} }, relay]) {
      for (const dry_run of [true, false]) {
        const res = await post("/shop/config/apply", { config: { ...version, destinations: [item] }, dry_run });
        assert.equal(res.status, 409, res.text);
      }
    }
    assert.deepEqual((await read()).json.config.destinations, []);
  });

  it("rejects inline keys and custom endpoints without reflecting input values", async ctx => {
    const { apply, read } = await setup(ctx);
    for (const extra of [{ url: "https://fixture.example.com" }, { write_key: "fixture" }]) {
      const item = { ...relay, config: { ...relay.config, ...extra } };
      const res = await apply({ ...version, sources: [{ kind: "http", name: "App" }], destinations: [item] });
      assert.equal(res.status, 400, res.text);
      assert.ok(!res.text.includes("fixture"));
    }
    assert.deepEqual((await read()).json.config.destinations, []);
  });
});
