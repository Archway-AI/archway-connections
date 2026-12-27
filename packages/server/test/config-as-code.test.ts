import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, it, type TestContext } from "node:test";
import { DEFAULT_COMMERCE_SCHEMA_GRAPH } from "@archwayai/connections-cdp";
import { klaviyoAdapter, segmentAdapter, webhookAdapter } from "@archwayai/connections-destinations";
import { ConnectionsAdminClient, ConnectionsMcpServer, runCli } from "@archwayai/connections-mcp";
import {
  CONNECTIONS_CONFIG_SCHEMA_VERSION,
  CONNECTIONS_CONFIG_V1_SCHEMA_ID,
  CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
} from "@archwayai/connections-sdk";
import type { ConnectionsConfigV1Input, ConnectionsWorkspaceConfigInput } from "@archwayai/connections-sdk";
import { and, eq, sql } from "drizzle-orm";
import { applyWorkspaceConfigV1, ConfigV1ApplyError, validateWorkspaceConfigV1 } from "../src/config-as-code.ts";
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

const renewalLanguagePlan = {
  sourceLanguage: "en", defaultLanguage: "en", languageProperty: "preferred_language",
  translations: [{ channel: "sms", locale: "fr", smsBody: "Votre abonnement est actif" }],
};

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
            { id: "n_wait", type: "time_delay", delaySec: 3600, next: "n_sms" },
            { id: "n_sms", type: "send_message", channel: "sms", templateVersionId: "4983b768-16c9-4d14-acbd-1afb880994f4", languagePlan: renewalLanguagePlan, next: null },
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

      await t.db.insert(sources).values({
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

      const [beforeBadRotate] = await t.db.select().from(sources).where(eq(sources.id, httpSrc.id));
      const badJsonRotate = await t.call("POST", `/admin/v1/workspaces/stage-ws/sources/${httpSrc.id}/credentials`, {
        admin: true,
        raw: "{malformed",
      });
      assert.equal(badJsonRotate.status, 400);
      const [afterBadRotate] = await t.db.select().from(sources).where(eq(sources.id, httpSrc.id));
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
      await t.db
        .update(linkDomainConfigs)
        .set({ domainVerifiedAt: verifiedAt })
        .where(eq(linkDomainConfigs.workspaceId, stageId));

      const sameDomainBrandEdit = coreConfig("go.northwind-stage.example");
      sameDomainBrandEdit.linkDomain!.brandName = "Northwind Updated";
      await admin("POST", "/workspaces/stage-ws/config/apply", { config: sameDomainBrandEdit });
      const [afterSameDomain] = await t.db
        .select()
        .from(linkDomainConfigs)
        .where(eq(linkDomainConfigs.workspaceId, stageId));
      assert.equal(afterSameDomain?.domainVerifiedAt?.toISOString(), verifiedAt.toISOString());

      const sameDomainAasaEdit = coreConfig("go.northwind-stage.example");
      sameDomainAasaEdit.linkDomain!.appleBundleIds = ["com.northwind.app", "com.northwind.beta"];
      await admin("POST", "/workspaces/stage-ws/config/apply", { config: sameDomainAasaEdit });
      const [afterAasaEdit] = await t.db
        .select()
        .from(linkDomainConfigs)
        .where(eq(linkDomainConfigs.workspaceId, stageId));
      assert.equal(afterAasaEdit?.domainVerifiedAt, null);

      await t.db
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
      const traitAudRow = await t.db.execute<{ graph_usable: boolean }>(sql`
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

      const journeyRows = await t.db.execute<{ journey_id: string; status: string; active_version_id: string }>(sql`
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
      assert.partialDeepStrictEqual(prodExport, {
        config: { cdp: { journeys: [{ graph: { nodes: [{ id: "n_sms", languagePlan: renewalLanguagePlan }] } }] } },
      });

      const prodAuds = await t.db.execute<{ audience_id: string; name: string; ir_json: { root: { children: { audienceId?: string }[] } } }>(sql`
        SELECT audience_id, name, ir_json FROM cdp_audiences WHERE workspace_id = ${prodId}::uuid
      `);
      const prodRepeat = prodAuds.rows.find((a) => a.name === "Repeat Buyers")!;
      const prodDependent = prodAuds.rows.find((a) => a.name === "VIP Dependent Segment")!;
      assert.equal(prodDependent.ir_json.root.children[0]?.audienceId, prodRepeat.audience_id);

      await t.db.execute(sql`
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

      const afterActiveUpdate = await t.db.execute<{ status: string; active_version_id: string }>(sql`
        SELECT status, active_version_id FROM journeys WHERE workspace_id = ${stageId}::uuid AND journey_id = ${journeyId}::uuid
      `);
      assert.equal(afterActiveUpdate.rows[0]?.status, "active");
      assert.equal(afterActiveUpdate.rows[0]?.active_version_id, v1Id);

      const versions = await t.db.execute<{ version_num: number; published_at: string | null }>(sql`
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
        ["config", "export", "cdp-stage", "--legacy", "--out", exportedPath],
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
    await t.db.insert(sources).values({ workspaceId: shopId, kind: "http", name: " retl:vip " });
    await conflict("ambiguous name", config, "invalid_source_reference");
  });

  it("does not bind a destination or a new sync to a retained source from a deleted sync", async ctx => {
    const { t, shopId, conflict } = await setup(ctx);
    const name = "deleted:00000000-0000-4000-8000-000000000001";
    const ref = `retl:${name}`;
    await t.db.insert(sources).values({ workspaceId: shopId, kind: "reverse_etl", name: ref, disabledAt: new Date() });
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
    const localSources = await t.db.select().from(sources);
    const rows = await t.db.select().from(destinations);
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
    const [saved] = await t.db.select().from(destinations).where(eq(destinations.id, route.id));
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

describe("Estate Config-as-Code v1 (4-surface HTTP, JSON+overlay, CLI, MCP, durable receipts & safe prune)", () => {
  function v1CoreFixture(customDomain: string | null = "go.v1-northwind.example"): ConnectionsConfigV1Input {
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
            type: "fake_marketing",
            name: "Paid Media Mock",
            enabled: true,
            config: { eventMap: { purchase: "OrderCompleted" } },
            eventFilter: {
              sourceNames: ["Storefront Web"],
              include: ["purchase"],
              when: 'event_name == "purchase" && properties.value_minor >= 1000',
            },
            consentCategory: "marketing",
            testMode: true,
            credentialRef: { $secretRef: "env:northwind_mkt" },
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
            credentialRef: { $secretRef: "custody:northwind/webhook" },
            retryWindowHours: 24,
          },
        ],
        trackingPlans: [
          {
            name: "Core Commerce v1",
            status: "active",
            enforcementMode: "observe",
            rules: {
              allow_unlisted_events: true,
              events: {
                purchase: {
                  strip_unknown_properties: false,
                  properties: { order_id: { type: "string", required: true } },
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
            connectionRef: { $secretRef: "env:warehouse_ro" },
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
          appleTeamId: null,
          appleBundleIds: [],
          appleAppClipIds: [],
          applePaths: ["/l/*", "/go/*"],
          iosAppStoreUrl: null,
          androidPackageName: null,
          androidSha256Fingerprints: [],
          defaultFallbackUrl: "https://northwind-example.test",
        },
      },
    };
  }

  function v1CdpOverlay(): Record<string, unknown> {
    return {
      resources: {
        cdp: {
          idrPolicy: {
            strictAuth: true,
            maxInstanceIds: 25,
            maxEmailHashes: 5,
            maxPhoneHashes: 5,
            denylistValues: ["unknown@example.com"],
            enableAccountGraph: true,
            enableHouseholdGraph: false,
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
          lists: [{ name: "VIP List", description: "Early access shoppers" }],
          audiences: [
            {
              name: "Repeat Buyers",
              ir: {
                version: "audience-ir/1",
                root: {
                  kind: "group",
                  op: "and",
                  children: [{ kind: "trait", trait: "purchases_30d", op: "gte", value: 2 }],
                },
              },
              holdoutPct: 10,
              holdoutSalt: "repeat_v1",
            },
          ],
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

  it("counts only reviewed writes when a graph update recompiles an unchanged trait during prune", async ctx => {
    const t = await createTestApp({ cdpEnabled: true });
    ctx.after(() => t.drop());
    const headers = { "x-archway-workspace": "shop" };
    const created = await t.call("POST", "/admin/v1/workspaces", { admin: true, body: { slug: "shop", name: "Shop" } });
    assert.equal(created.status, 201);
    const read = async () => (await t.call("GET", "/v1/config/export", { admin: true, headers })).json.config;
    const apply = async (config: ConnectionsConfigV1Input, prune: boolean) => {
      const diff = await t.call("POST", "/v1/config/diff", { admin: true, headers, body: { config, prune } });
      assert.equal(diff.status, 200, diff.text);
      const result = await t.call("POST", "/v1/config/apply", {
        admin: true, headers,
        body: {
          config, prune, dry_run: false, authorize_destructive: prune,
          expected_revision: diff.json.current_revision, plan_hash: diff.json.plan_hash,
        },
      });
      assert.equal(result.status, 200, result.text);
      return result.json;
    };

    const seed = await read();
    seed.resources.cdp.computedTraits = [{
      key: "purchases_30d", name: "Purchases 30d", sourceKind: "events", eventName: "purchase",
      propertyPath: null, aggregation: "count", window: "30d", filterJson: {}, enabled: true,
    }];
    seed.resources.cdp.lists = [{ name: "Retired" }];
    const first = await apply(seed, false);
    assert.equal(first.applied_counts.cdpComputedTraits, 1);

    const config = await read();
    config.resources.cdp.lists = [];
    const field = (name: string, valueType: string) => ({
      name, valueType, sensitivity: "public", allowed_uses: ["segmentation", "personalization"],
    });
    config.resources.cdp.dataGraph = {
      parentModel: "person",
      traits: { purchases_30d: field("purchases_30d", "number") },
      models: {
        person: {
          name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
          columns: { profile_id: field("profile_id", "uuid") },
        },
        events: {
          name: "events", kind: "event", tableName: "cdp_events", primaryKey: "event_id",
          columns: {
            event_id: field("event_id", "string"), profile_id: field("profile_id", "uuid"),
            event_name: field("event_name", "string"), effective_at: field("effective_at", "timestamp"),
          },
        },
      },
    };
    const changed = await apply(config, true);
    assert.equal(changed.plan.summary.update, 1);
    assert.equal(changed.plan.summary.delete, 1);
    assert.equal(changed.applied_counts.pruned, 1);
    assert.equal(changed.applied_counts.cdpDataGraph, 1);
    assert.equal(changed.applied_counts.cdpComputedTraits, 0);
    const saved = await read();
    assert.deepEqual(saved.resources.cdp.computedTraits, config.resources.cdp.computedTraits);
    assert.equal(saved.resources.cdp.computedTraits[0].enabled, true);
    assert.deepEqual(saved.resources.cdp.lists, []);
  });

  it("proves identical fixture across HTTP (/v1/config/* & /admin/v1/*), JSON+overlay, CLI, and MCP with durable idempotency, CAS, isolation, rollback, and safe prune", async () => {
    const t = await createTestApp({
      cdpEnabled: true,
      adapters: {
        fake_marketing: fakeAdapter("fake_marketing", "marketing"),
        webhook: webhookAdapter,
        segment: segmentAdapter,
        klaviyo: klaviyoAdapter,
      },
    });
    const tmpDir = mkdtempSync(join(tmpdir(), "connections-v1-4surface-"));
    try {
      // Create workspaces ws-a (source), ws-b (clean target), ws-c (isolated tenant)
      for (const slug of ["ws-a", "ws-b", "ws-c"]) {
        const created = await t.call("POST", "/admin/v1/workspaces", { admin: true, body: { slug, name: slug } });
        assert.equal(created.status, 201, created.text);
      }

      // 1. Discovery endpoints: schema.json & MCP manifest
      for (const path of ["/v1/config/schema.json", "/mcp/manifest"]) {
        const res = await t.call("GET", path);
        assert.equal(res.status, 200, `${path}: ${res.text}`);
      }
      for (const path of ["/admin/v1/config/schema.json", "/admin/v1/workspaces/ws-a/config/schema.json"]) {
        const res = await t.call("GET", path, { admin: true });
        assert.equal(res.status, 200, res.text);
        assert.equal(res.json.$schema, "https://json-schema.org/draft/2020-12/schema");
      }
      const manifestRes = await t.call("GET", "/admin/v1/mcp/manifest", { admin: true });
      assert.equal(manifestRes.status, 200);
      assert.equal(manifestRes.json.schema, "archway.mcp.v1");
      assert.ok(manifestRes.json.tools.some((tool: { name: string }) => tool.name === "connections_config_apply"));

      // 2. /v1/config/* requires Admin Bearer auth and explicit X-Archway-Workspace or ?workspace= (never body!)
      assert.equal((await t.call("GET", "/v1/config/export", { headers: { "x-archway-workspace": "ws-a" } })).status, 401);
      assert.equal((await t.call("GET", "/v1/config/export", { admin: true })).status, 400);
      assert.equal(
        (
          await t.call("GET", "/v1/config/export?workspace=ws-b", {
            admin: true,
            headers: { "x-archway-workspace": "ws-a" },
          })
        ).status,
        400,
      );

      const baseFixture = v1CoreFixture(null);
      const cdpOverlay = v1CdpOverlay();

      // Baseline export on ws-a and ws-c (isolated tenant)
      const wsABaseline = await t.call("GET", "/v1/config/export", {
        admin: true,
        headers: { "x-archway-workspace": "ws-a" },
      });
      assert.equal(wsABaseline.status, 200, wsABaseline.text);
      assert.equal(wsABaseline.headers.get("cache-control"), "private, no-store");
      assert.equal(wsABaseline.headers.get("etag"), `"${wsABaseline.json.revision}"`);
      assert.equal(wsABaseline.headers.get("x-archway-config-sha256"), wsABaseline.json.content_sha256);

      const wsCBaseline = await t.call("GET", "/admin/v1/workspaces/ws-c/config/export", { admin: true });
      assert.equal(wsCBaseline.status, 200);
      const wsCInitialHash = wsCBaseline.json.content_sha256 as string;

      // 3. Validate endpoint: accepts v1 + overlay, adapts legacy config/1, rejects unknown fields & raw secrets
      const valOk = await t.call("POST", "/v1/config/validate", {
        admin: true,
        headers: { "x-archway-workspace": "ws-a" },
        body: { config: baseFixture, overlay: cdpOverlay },
      });
      assert.equal(valOk.status, 200, valOk.text);
      assert.equal(valOk.json.valid, true, valOk.text);
      assert.match(valOk.json.content_sha256, /^[0-9a-f]{64}$/);

      const legacyAdapt = await t.call("POST", "/v1/config/validate", {
        admin: true,
        headers: { "x-archway-workspace": "ws-a" },
        body: { config: coreConfig(null) },
      });
      assert.equal(legacyAdapt.status, 200, legacyAdapt.text);
      assert.equal(legacyAdapt.json.valid, true);
      assert.equal(legacyAdapt.json.adapted_from, CONNECTIONS_CONFIG_SCHEMA_VERSION);

      const badUnknown = await t.call("POST", "/v1/config/validate", {
        admin: true,
        body: { config: { ...baseFixture, unexpected: 1 } },
      });
      assert.equal(badUnknown.status, 200);
      assert.equal(badUnknown.json.valid, false);

      const synthSecret = ["sk", "live", "abcdef1234567890"].join("_");
      const badSecretInRef = structuredClone(baseFixture);
      badSecretInRef.resources.destinations![0]!.credentialRef = { $secretRef: `env:${synthSecret}` };
      const valSecret = await t.call("POST", "/v1/config/validate", {
        admin: true,
        body: { config: badSecretInRef },
      });
      assert.equal(valSecret.status, 200);
      assert.equal(valSecret.json.valid, false);
      assert.ok(valSecret.json.issues.some((i: { code: string }) => i.code === "raw_secret_forbidden"));

      // 4. HTTP Diff & Default Dry-Run Apply on ws-a
      const diffA = await t.call("POST", "/v1/config/diff", {
        admin: true,
        headers: { "x-archway-workspace": "ws-a" },
        body: { config: baseFixture, overlay: cdpOverlay },
      });
      assert.equal(diffA.status, 200, diffA.text);
      assert.equal(diffA.json.has_changes, true);
      assert.match(diffA.json.plan_hash, /^sha256:[0-9a-f]{64}$/);
      const planHashA = diffA.json.plan_hash as string;
      const revA0 = diffA.json.current_revision as string;

      // Apply defaults to dry_run: true (zero writes!)
      const defaultDryApply = await t.call("POST", "/v1/config/apply", {
        admin: true,
        headers: { "x-archway-workspace": "ws-a" },
        body: { config: baseFixture, overlay: cdpOverlay },
      });
      assert.equal(defaultDryApply.status, 200, defaultDryApply.text);
      assert.equal(defaultDryApply.json.dry_run, true);
      assert.equal(defaultDryApply.json.applied, false);

      // Stale If-Match / expected_revision -> 409 REVISION_MISMATCH
      const staleRev = await t.call("POST", "/v1/config/apply", {
        admin: true,
        headers: {
          "x-archway-workspace": "ws-a",
          "if-match": `"sha256:${"0".repeat(64)}"`,
        },
        body: { config: baseFixture, overlay: cdpOverlay, dry_run: false, plan_hash: planHashA },
      });
      assert.equal(staleRev.status, 409, staleRev.text);
      assert.equal(staleRev.json.code, "REVISION_MISMATCH");

      // Stale plan_hash -> 409 PLAN_HASH_MISMATCH
      const stalePlan = await t.call("POST", "/v1/config/apply", {
        admin: true,
        headers: {
          "x-archway-workspace": "ws-a",
          "if-match": `"${revA0}"`,
        },
        body: {
          config: baseFixture,
          overlay: cdpOverlay,
          dry_run: false,
          plan_hash: `sha256:${"f".repeat(64)}`,
        },
      });
      assert.equal(stalePlan.status, 409, stalePlan.text);
      assert.equal(stalePlan.json.code, "PLAN_HASH_MISMATCH");

      // 5. Live HTTP Apply on ws-a with If-Match + plan_hash + Idempotency-Key
      const liveApplyA = await t.call("POST", "/v1/config/apply", {
        admin: true,
        headers: {
          "x-archway-workspace": "ws-a",
          "if-match": `"${revA0}"`,
          "idempotency-key": "idem-ws-a-001",
        },
        body: {
          config: baseFixture,
          overlay: cdpOverlay,
          dry_run: false,
          plan_hash: planHashA,
        },
      });
      assert.equal(liveApplyA.status, 200, liveApplyA.text);
      assert.equal(liveApplyA.json.applied, true);
      assert.equal(liveApplyA.json.dry_run, false);
      assert.equal(liveApplyA.json.idempotent_replay, false);
      const revA1 = liveApplyA.json.revision as string;
      const hashA1 = liveApplyA.json.content_sha256 as string;
      const rollbackSnapshotA0 = liveApplyA.json.rollback_snapshot as Record<string, unknown>;
      assert.equal(rollbackSnapshotA0.content_sha256, wsABaseline.json.content_sha256);

      // Durable Idempotency-Key replay returns stored receipt with idempotent_replay: true (even though rev is now revA1!)
      const replayApplyA = await t.call("POST", "/v1/config/apply", {
        admin: true,
        headers: {
          "x-archway-workspace": "ws-a",
          "if-match": `"${revA0}"`,
          "idempotency-key": "idem-ws-a-001",
        },
        body: {
          config: baseFixture,
          overlay: cdpOverlay,
          dry_run: false,
          plan_hash: planHashA,
        },
      });
      assert.equal(replayApplyA.status, 200, replayApplyA.text);
      assert.equal(replayApplyA.json.idempotent_replay, true);
      assert.equal(replayApplyA.json.revision, revA1);

      // Reusing same Idempotency-Key with different payload -> 409 IDEMPOTENCY_CONFLICT
      const conflictIdem = await t.call("POST", "/v1/config/apply", {
        admin: true,
        headers: {
          "x-archway-workspace": "ws-a",
          "idempotency-key": "idem-ws-a-001",
        },
        body: {
          config: { ...baseFixture, resources: { sources: [] } },
          dry_run: false,
        },
      });
      assert.equal(conflictIdem.status, 409, conflictIdem.text);
      assert.equal(conflictIdem.json.code, "IDEMPOTENCY_CONFLICT");

      // Second diff on ws-a is empty!
      const secondDiffA = await t.call("POST", "/v1/config/diff", {
        admin: true,
        headers: { "x-archway-workspace": "ws-a" },
        body: { config: baseFixture, overlay: cdpOverlay },
      });
      assert.equal(secondDiffA.status, 200);
      assert.equal(secondDiffA.json.has_changes, false);
      assert.equal(secondDiffA.json.risk.level, "none");

      // Tenant isolation: ws-c is untouched
      const wsCAfter = await t.call("GET", "/admin/v1/workspaces/ws-c/config/export", { admin: true });
      assert.equal(wsCAfter.json.content_sha256, wsCInitialHash);

      // 6. Export from ws-a -> Apply to clean tenant ws-b via CLI & MCP -> Identical content_sha256!
      const fetchViaApp: typeof fetch = async (input, init) => t.app.fetch(new Request(input, init));
      const execCli = async (argv: string[], env: Record<string, string> = {}) => {
        const stdout = new PassThrough();
        const stderr = new PassThrough();
        let out = "";
        let err = "";
        stdout.on("data", (d) => { out += String(d); });
        stderr.on("data", (d) => { err += String(d); });
        const code = await runCli(argv, { stdin: new PassThrough(), stdout, stderr, env, fetch: fetchViaApp });
        return { code, out, err };
      };
      const cliEnv = {
        CONNECTIONS_URL: "http://127.0.0.1",
        CONNECTIONS_ADMIN_KEY: ADMIN_KEY,
        CONNECTIONS_MCP_ALLOW_MUTATIONS: "1",
      };

      const exportedFile = join(tmpDir, "ws-a-export.json");
      const cliExportRes = await execCli(["config", "export", "ws-a", "--out", exportedFile], cliEnv);
      assert.equal(cliExportRes.code, 0, cliExportRes.err);
      const exportedDoc = JSON.parse(readFileSync(exportedFile, "utf8")) as Record<string, unknown>;
      assert.equal(exportedDoc.schema, CONNECTIONS_CONFIG_V1_SCHEMA_ID);
      assert.equal(exportedDoc.content_sha256, hashA1);

      // CLI drift on clean ws-b exits 2 (drift detected)
      const cliDriftB = await execCli(["config", "drift", "ws-b", "--config-file", exportedFile], cliEnv);
      assert.equal(cliDriftB.code, 2, cliDriftB.err);
      const planHashB = (JSON.parse(cliDriftB.out) as { plan_hash: string; current_revision: string }).plan_hash;
      const revB0 = (JSON.parse(cliDriftB.out) as { current_revision: string }).current_revision;

      // Apply exported file to clean ws-b via CLI with --confirm --plan-hash --expected-revision --idempotency-key
      const cliApplyB = await execCli(
        [
          "config", "apply", "ws-b",
          "--config-file", exportedFile,
          "--confirm",
          "--plan-hash", planHashB,
          "--expected-revision", revB0,
          "--idempotency-key", "idem-cli-ws-b-1",
        ],
        cliEnv,
      );
      assert.equal(cliApplyB.code, 0, cliApplyB.err);
      const cliApplyJson = JSON.parse(cliApplyB.out) as { status: string; content_sha256: string };
      assert.equal(cliApplyJson.status, "executed");
      assert.equal(cliApplyJson.content_sha256, hashA1);

      // Export ws-b via MCP and verify identical content_sha256 & zero CLI drift!
      const mcpClient = new ConnectionsAdminClient({
        baseUrl: "http://127.0.0.1",
        adminKey: ADMIN_KEY,
        fetch: fetchViaApp,
      });
      const mcp = new ConnectionsMcpServer({
        ctx: { client: mcpClient, allowMutations: true, env: { CONNECTIONS_MCP_ALLOW_MUTATIONS: "1" }, now: () => new Date() },
      });
      const mcpExportB = (await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "connections_config_export", arguments: { workspace: "ws-b" } },
      }))?.result as { structuredContent: { content_sha256: string; config: Record<string, unknown> } };
      assert.equal(mcpExportB.structuredContent.content_sha256, hashA1);

      const cliDriftClean = await execCli(["config", "drift", "ws-b", "--config-file", exportedFile], cliEnv);
      assert.equal(cliDriftClean.code, 0, cliDriftClean.err);
      assert.equal(JSON.parse(cliDriftClean.out).has_changes, false);

      // 7. Partial edit via MCP preserves all unmentioned sources, trackingPlans, retlSyncs, linkDomain, and CDP!
      const partialUpdate: ConnectionsConfigV1Input = {
        schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
        schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
        resources: {
          destinations: [
            {
              ...baseFixture.resources.destinations![1]!,
              retryWindowHours: 72,
            },
          ],
        },
      };
      const partialDiffMcp = (await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "connections_config_diff", arguments: { workspace: "ws-b", config: partialUpdate } },
      }))?.result as { structuredContent: { plan_hash: string; current_revision: string; summary: { update: number; delete: number } } };
      assert.equal(partialDiffMcp.structuredContent.summary.update, 1);
      assert.equal(partialDiffMcp.structuredContent.summary.delete, 0);

      const partialApplyMcp = (await mcp.handleMessage({
        jsonrpc: "2.0",
        id: 12,
        method: "tools/call",
        params: {
          name: "connections_config_apply",
          arguments: {
            workspace: "ws-b",
            config: partialUpdate,
            dry_run: false,
            confirm: true,
            plan_hash: partialDiffMcp.structuredContent.plan_hash,
            expected_revision: partialDiffMcp.structuredContent.current_revision,
            idempotency_key: "idem-mcp-partial-1",
          },
        },
      }))?.result as { isError?: boolean; structuredContent: { status: string; config: { resources: { sources: unknown[]; trackingPlans: unknown[]; retlSyncs: unknown[]; cdp: { lists: unknown[] }; destinations: Array<{ name: string; retryWindowHours: number }> } } } };
      assert.equal(partialApplyMcp.isError, undefined);
      assert.equal(partialApplyMcp.structuredContent.status, "executed");
      assert.equal(partialApplyMcp.structuredContent.config.resources.sources.length, 2);
      assert.equal(partialApplyMcp.structuredContent.config.resources.trackingPlans.length, 1);
      assert.equal(partialApplyMcp.structuredContent.config.resources.retlSyncs.length, 1);
      assert.equal(partialApplyMcp.structuredContent.config.resources.cdp.lists.length, 1);
      assert.equal(
        partialApplyMcp.structuredContent.config.resources.destinations.find((d) => d.name === "Partner Webhook")?.retryWindowHours,
        72,
      );

      // 8. Rollback via rollback_snapshot restores pre-apply content_sha256 on ws-a (with prune: true!)
      const rollbackDiff = await t.call("POST", "/v1/config/diff", {
        admin: true,
        headers: { "x-archway-workspace": "ws-a" },
        body: { config: rollbackSnapshotA0, prune: true },
      });
      assert.equal(rollbackDiff.status, 200, rollbackDiff.text);
      assert.equal(rollbackDiff.json.has_changes, true);
      assert.equal(rollbackDiff.json.risk.level, "high");

      // Live deleting prune without explicit authorize_destructive: true fails closed with 403 DESTRUCTIVE_NOT_AUTHORIZED
      const rollbackUnconfirmed = await t.call("POST", "/v1/config/apply", {
        admin: true,
        headers: {
          "x-archway-workspace": "ws-a",
          "if-match": `"${revA1}"`,
        },
        body: {
          config: rollbackSnapshotA0,
          dry_run: false,
          prune: true,
          plan_hash: rollbackDiff.json.plan_hash,
        },
      });
      assert.equal(rollbackUnconfirmed.status, 403, rollbackUnconfirmed.text);
      assert.equal(rollbackUnconfirmed.json.code, "DESTRUCTIVE_NOT_AUTHORIZED");

      const rollbackApply = await t.call("POST", "/v1/config/apply", {
        admin: true,
        headers: {
          "x-archway-workspace": "ws-a",
          "if-match": `"${revA1}"`,
          "idempotency-key": "idem-ws-a-rollback",
        },
        body: {
          config: rollbackSnapshotA0,
          dry_run: false,
          prune: true,
          authorize_destructive: true,
          plan_hash: rollbackDiff.json.plan_hash,
        },
      });
      assert.equal(rollbackApply.status, 200, rollbackApply.text);
      assert.equal(rollbackApply.json.content_sha256, wsABaseline.json.content_sha256);

      // 9. Safe prune refuses active journey AND unhanded-off Segment relay!
      // Activate Welcome Flow on ws-b
      const wsBRow = await t.call("GET", "/admin/v1/workspaces", { admin: true });
      const wsBId = (wsBRow.json as Array<{ id: string; slug: string }>).find((w) => w.slug === "ws-b")!.id;
      await t.db.execute(sql`
        UPDATE journeys SET status = 'active' WHERE workspace_id = ${wsBId}::uuid AND name = 'Welcome Flow'
      `);
      const pruneActiveJourney = await t.call("POST", "/v1/config/diff", {
        admin: true,
        headers: { "x-archway-workspace": "ws-b" },
        body: { config: rollbackSnapshotA0, prune: true },
      });
      assert.equal(pruneActiveJourney.status, 409, pruneActiveJourney.text);
      assert.equal(pruneActiveJourney.json.code, "PRUNE_REFUSED_ACTIVE_JOURNEY");

      // Create an activated Segment relay on ws-c and verify prune refuses removing it before handoff
      const segSetup: ConnectionsConfigV1Input = {
        schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
        schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
        resources: {
          sources: [{ kind: "http", name: "App" }],
          destinations: [
            {
              type: "segment",
              name: "Segment Relay",
              enabled: true,
              testMode: true,
              credentialRef: { $secretRef: "env:seg_relay" },
              config: { region: "us", targets: ["Klaviyo"] },
              eventFilter: { sourceNames: ["App"] },
            },
          ],
        },
      };
      const segDiff = await t.call("POST", "/v1/config/diff", {
        admin: true,
        headers: { "x-archway-workspace": "ws-c" },
        body: { config: segSetup },
      });
      assert.equal(segDiff.status, 200, segDiff.text);
      const segApply = await t.call("POST", "/v1/config/apply", {
        admin: true,
        headers: { "x-archway-workspace": "ws-c" },
        body: { config: segSetup, dry_run: false, plan_hash: segDiff.json.plan_hash },
      });
      assert.equal(segApply.status, 200, segApply.text);

      const pruneSegRelay = await t.call("POST", "/v1/config/diff", {
        admin: true,
        headers: { "x-archway-workspace": "ws-c" },
        body: {
          config: { schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID, schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION, resources: { destinations: [] } },
          prune: true,
        },
      });
      assert.equal(pruneSegRelay.status, 409, pruneSegRelay.text);
      assert.equal(pruneSegRelay.json.code, "PRUNE_REFUSED_UNHANDED_OFF_SEGMENT_RELAY");

      // Verify CLI overlay support end-to-end against real server
      const basePath = join(tmpDir, "base.json");
      const overlayPath = join(tmpDir, "overlay.json");
      writeFileSync(basePath, JSON.stringify(baseFixture, null, 2));
      writeFileSync(overlayPath, JSON.stringify(cdpOverlay, null, 2));
      const cliValidateOverlay = await execCli(["config", "validate", "--config-file", basePath, "--overlay", overlayPath, "--workspace", "ws-a"], cliEnv);
      assert.equal(cliValidateOverlay.code, 0, cliValidateOverlay.err);
      assert.equal(JSON.parse(cliValidateOverlay.out).valid, true);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
      await t.drop();
    }
  });

  it("round-trips core-only Estate v1 config with cdpEnabled=false and rejects resources.cdp with 404 CDP_DISABLED", async () => {
    const t = await createTestApp({
      cdpEnabled: false,
      adapters: {
        fake_marketing: fakeAdapter("fake_marketing", "marketing"),
        webhook: webhookAdapter,
      },
    });
    try {
      for (const slug of ["core-a", "core-b"]) {
        assert.equal((await t.call("POST", "/admin/v1/workspaces", { admin: true, body: { slug, name: slug } })).status, 201);
      }
      const fixture = v1CoreFixture(null);

      // cdp block rejected with 404 when cdpEnabled=false
      const cdpRejected = await t.call("POST", "/v1/config/validate", {
        admin: true,
        headers: { "x-archway-workspace": "core-a" },
        body: { config: fixture, overlay: v1CdpOverlay() },
      });
      assert.equal(cdpRejected.status, 404, cdpRejected.text);

      // Apply core-only fixture to core-a, export, apply to clean core-b, verify identical content_sha256
      const diffA = await t.call("POST", "/v1/config/diff", {
        admin: true,
        headers: { "x-archway-workspace": "core-a" },
        body: { config: fixture },
      });
      assert.equal(diffA.status, 200, diffA.text);
      const applyA = await t.call("POST", "/v1/config/apply", {
        admin: true,
        headers: { "x-archway-workspace": "core-a", "idempotency-key": "idem-core-a" },
        body: { config: fixture, dry_run: false, plan_hash: diffA.json.plan_hash },
      });
      assert.equal(applyA.status, 200, applyA.text);

      const exportA = await t.call("GET", "/v1/config/export?workspace=core-a", { admin: true });
      assert.equal(exportA.status, 200);
      assert.equal(exportA.json.cdp_enabled, false);
      assert.equal(exportA.json.config.resources.cdp, undefined);

      const diffB = await t.call("POST", "/v1/config/diff?workspace=core-b", {
        admin: true,
        body: { config: exportA.json.config },
      });
      assert.equal(diffB.status, 200, diffB.text);
      const applyB = await t.call("POST", "/v1/config/apply?workspace=core-b", {
        admin: true,
        body: { config: exportA.json.config, dry_run: false, plan_hash: diffB.json.plan_hash },
      });
      assert.equal(applyB.status, 200, applyB.text);

      const exportB = await t.call("GET", "/v1/config/export?workspace=core-b", { admin: true });
      assert.equal(exportB.status, 200);
      assert.equal(exportB.json.content_sha256, exportA.json.content_sha256);
    } finally {
      await t.drop();
    }
  });

  it("enforces security review hardening across HTTP, DB prune invalidation, ambiguous names, and legacy-on-v1 client routing", async () => {
    const t = await createTestApp({
      cdpEnabled: true,
      adapters: {
        fake_marketing: fakeAdapter("fake_marketing", "marketing"),
        webhook: webhookAdapter,
      },
    });
    try {
      for (const slug of ["sec-a", "sec-b"]) {
        assert.equal((await t.call("POST", "/admin/v1/workspaces", { admin: true, body: { slug, name: slug } })).status, 201);
      }
      const wsRows = (await t.call("GET", "/admin/v1/workspaces", { admin: true })).json as Array<{ id: string; slug: string }>;
      const secAId = wsRows.find((w) => w.slug === "sec-a")!.id;

      const fixture = v1CoreFixture(null);
      const overlay = v1CdpOverlay();

      // P1-1: empty/malformed If-Match, expected_revision, plan_hash, idempotency_key fail closed with 400 INVALID_BODY
      for (const badIfMatch of ["", "   ", '""', 'W/""', "*", "not-a-revision"]) {
        const res = await t.call("POST", "/v1/config/apply", {
          admin: true,
          headers: { "x-archway-workspace": "sec-a", "if-match": badIfMatch },
          body: { config: fixture, dry_run: true },
        });
        assert.equal(res.status, 400, `If-Match=${JSON.stringify(badIfMatch)} got ${res.status}: ${res.text}`);
        assert.equal(res.json.error.code, "INVALID_BODY");
      }

      // P1-1 on dual-mode /admin/v1/workspaces/:ws/config/apply with empty If-Match header also fails closed (400)
      const emptyIfMatchAdmin = await t.call("POST", "/admin/v1/workspaces/sec-a/config/apply", {
        admin: true,
        headers: { "if-match": "" },
        body: { config: coreConfig(null), dry_run: true },
      });
      assert.equal(emptyIfMatchAdmin.status, 400, emptyIfMatchAdmin.text);

      for (const badBody of [
        { config: fixture, expected_revision: "" },
        { config: fixture, expected_revision: "   " },
        { config: fixture, plan_hash: "" },
        { config: fixture, expected_plan_hash: "bad" },
        { config: fixture, idempotency_key: "   " },
        { dry_run: false }, // P2-5: missing config
      ]) {
        const res = await t.call("POST", "/v1/config/apply", {
          admin: true,
          headers: { "x-archway-workspace": "sec-a" },
          body: badBody,
        });
        assert.equal(res.status, 400, `body=${JSON.stringify(badBody)} got ${res.status}: ${res.text}`);
        assert.equal(res.json.error.code, "INVALID_BODY");
      }

      // P2-5: whitespace-only Idempotency-Key header returns 400 INVALID_BODY
      const wsIdemHeader = await t.call("POST", "/v1/config/apply", {
        admin: true,
        headers: { "x-archway-workspace": "sec-a", "idempotency-key": "   " },
        body: { config: fixture, dry_run: false },
      });
      assert.equal(wsIdemHeader.status, 400, wsIdemHeader.text);
      assert.equal(wsIdemHeader.json.error.code, "INVALID_BODY");

      // P1-1: direct applyWorkspaceConfigV1 fails closed on empty string expectedRevision / expectedPlanHash
      await assert.rejects(
        () => applyWorkspaceConfigV1(t.deps, secAId, fixture, { dryRun: true, expectedRevision: "" }),
        (err: unknown) => err instanceof ConfigV1ApplyError && err.code === "REVISION_MISMATCH",
      );
      await assert.rejects(
        () => applyWorkspaceConfigV1(t.deps, secAId, fixture, { dryRun: true, expectedPlanHash: "" }),
        (err: unknown) => err instanceof ConfigV1ApplyError && err.code === "PLAN_HASH_MISMATCH",
      );

      // P2-4: multiple distinct ?workspace= query parameters return 400 WORKSPACE_CONFLICT
      const multiWs = await t.call("GET", "/v1/config/export?workspace=sec-a&workspace=sec-b", { admin: true });
      assert.equal(multiWs.status, 400, multiWs.text);
      assert.equal(multiWs.json.error.code, "WORKSPACE_CONFLICT");

      // P1-4: depth-35 payload and __proto__ payload on live POST /v1/config/apply return 400 (never 500!)
      let deepObj: Record<string, unknown> = { leaf: true };
      for (let i = 0; i < 35; i++) deepObj = { next: deepObj };
      const deepRes = await t.call("POST", "/v1/config/apply", {
        admin: true,
        headers: { "x-archway-workspace": "sec-a" },
        body: { config: deepObj, dry_run: false },
      });
      assert.equal(deepRes.status, 400, deepRes.text);

      const protoRes = await t.app.fetch(
        new Request("http://127.0.0.1/v1/config/apply", {
          method: "POST",
          headers: {
            authorization: `Bearer ${ADMIN_KEY}`,
            "content-type": "application/json",
            "x-archway-workspace": "sec-a",
          },
          body: '{"config":{"schema":"archway.connections.config.v1","schema_version":"1","resources":{"__proto__":{"polluted":true}}},"dry_run":false}',
        }),
      );
      assert.equal(protoRes.status, 400);

      // P1-7: ConnectionsAdminClient.*V1 with a LEGACY archway.connections.config/1 payload executes the v1 engine via /v1/config/*
      const fetchViaApp: typeof fetch = async (input, init) => t.app.fetch(new Request(input, init));
      const v1Client = new ConnectionsAdminClient({
        baseUrl: "http://127.0.0.1",
        adminKey: ADMIN_KEY,
        fetch: fetchViaApp,
      });
      const legacyPayload = coreConfig(null) as unknown as Record<string, unknown>;
      const legacyDiff = (await v1Client.diffWorkspaceConfigV1("sec-b", legacyPayload)) as Record<string, unknown>;
      assert.equal(legacyDiff.schema, CONNECTIONS_CONFIG_V1_SCHEMA_ID);
      assert.equal(legacyDiff.adapted_from, CONNECTIONS_CONFIG_SCHEMA_VERSION);
      const legacyDryApply = (await v1Client.applyWorkspaceConfigV1("sec-b", legacyPayload, {
        dryRun: true,
      })) as Record<string, unknown>;
      assert.equal(legacyDryApply.schema, CONNECTIONS_CONFIG_V1_SCHEMA_ID);
      assert.equal(legacyDryApply.adapted_from, CONNECTIONS_CONFIG_SCHEMA_VERSION);
      assert.equal(legacyDryApply.dry_run, true);

      // P2-5: trimmed Idempotency-Key header matches body idempotency_key cleanly
      const diffA = await t.call("POST", "/v1/config/diff", {
        admin: true,
        headers: { "x-archway-workspace": "sec-a" },
        body: { config: fixture, overlay },
      });
      assert.equal(diffA.status, 200, diffA.text);
      const applyA = await t.call("POST", "/v1/config/apply", {
        admin: true,
        headers: { "x-archway-workspace": "sec-a", "idempotency-key": "  idem-trim-001  " },
        body: {
          config: fixture,
          overlay,
          dry_run: false,
          plan_hash: diffA.json.plan_hash,
          idempotency_key: "idem-trim-001",
        },
      });
      assert.equal(applyA.status, 200, applyA.text);

      // P1-5: prune: true refuses pruning a computedTrait referenced by a surviving audience (409 PRUNE_REFUSED_REFERENCED_TRAIT)
      const traitRefConfig: ConnectionsConfigV1Input = {
        schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
        schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
        resources: {
          ...fixture.resources,
          cdp: {
            computedTraits: [],
            audiences: (overlay.resources as { cdp: { audiences: NonNullable<ConnectionsConfigV1Input["resources"]["cdp"]>["audiences"] } }).cdp.audiences,
          },
        },
      };
      const valPruneTrait = await validateWorkspaceConfigV1(t.deps, traitRefConfig, { workspaceId: secAId, prune: true });
      assert.equal(valPruneTrait.ok, false);

      const pruneRefTraitDiff = await t.call("POST", "/v1/config/diff", {
        admin: true,
        headers: { "x-archway-workspace": "sec-a" },
        body: { config: traitRefConfig, prune: true },
      });
      assert.equal(pruneRefTraitDiff.status, 409, pruneRefTraitDiff.text);
      assert.equal(pruneRefTraitDiff.json.code, "PRUNE_REFUSED_REFERENCED_TRAIT");

      // P1-5: seed profile caches, ready flags, and prune BOTH audience + computedTrait -> verify complete CDP cache & readiness invalidation!
      const audRow = (
        await t.db.execute<{ audience_id: string }>(sql`
          SELECT audience_id FROM cdp_audiences WHERE workspace_id = ${secAId}::uuid AND name = 'Repeat Buyers' LIMIT 1
        `)
      ).rows[0]!;
      const profileId = "11111111-1111-4111-8111-111111111111";
      await t.db.execute(sql`
        INSERT INTO cdp_data_graphs (workspace_id, version, graph_json, updated_at, updated_by, audiences_ready)
        VALUES (${secAId}::uuid, 1, ${JSON.stringify(DEFAULT_COMMERCE_SCHEMA_GRAPH)}::jsonb, now(), 'test', true)
        ON CONFLICT (workspace_id) DO UPDATE SET audiences_ready = true
      `);
      await t.db.execute(sql`
        INSERT INTO cdp_managed_trait_keys (workspace_id, key, ready)
        VALUES (${secAId}::uuid, 'purchases_30d', true)
        ON CONFLICT (workspace_id, key) DO UPDATE SET ready = true
      `);
      await t.db.execute(sql`
        INSERT INTO cdp_profiles (workspace_id, profile_id, traits_cache, audiences_cache, previous_audiences_cache)
        VALUES (
          ${secAId}::uuid,
          ${profileId}::uuid,
          '{"purchases_30d": 5, "other": 1}'::jsonb,
          ${JSON.stringify({ [audRow.audience_id]: true })}::jsonb,
          ${JSON.stringify({ [audRow.audience_id]: true })}::jsonb
        )
      `);

      const pruneBothCfg: ConnectionsConfigV1Input = {
        schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
        schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
        resources: {
          ...fixture.resources,
          cdp: { computedTraits: [], audiences: [], lists: [], journeys: [] },
        },
      };
      const pruneBothDiff = await t.call("POST", "/v1/config/diff", {
        admin: true,
        headers: { "x-archway-workspace": "sec-a" },
        body: { config: pruneBothCfg, prune: true },
      });
      assert.equal(pruneBothDiff.status, 200, pruneBothDiff.text);
      const pruneBothUnconfirmed = await t.call("POST", "/v1/config/apply", {
        admin: true,
        headers: { "x-archway-workspace": "sec-a" },
        body: { config: pruneBothCfg, dry_run: false, prune: true, plan_hash: pruneBothDiff.json.plan_hash },
      });
      assert.equal(pruneBothUnconfirmed.status, 403, pruneBothUnconfirmed.text);
      assert.equal(pruneBothUnconfirmed.json.code, "DESTRUCTIVE_NOT_AUTHORIZED");

      const pruneBothApply = await t.call("POST", "/v1/config/apply", {
        admin: true,
        headers: { "x-archway-workspace": "sec-a" },
        body: {
          config: pruneBothCfg,
          dry_run: false,
          prune: true,
          authorize_destructive: true,
          plan_hash: pruneBothDiff.json.plan_hash,
        },
      });
      assert.equal(pruneBothApply.status, 200, pruneBothApply.text);

      const traitReadyRow = (
        await t.db.execute<{ ready: boolean }>(sql`
          SELECT ready FROM cdp_managed_trait_keys WHERE workspace_id = ${secAId}::uuid AND key = 'purchases_30d'
        `)
      ).rows[0]!;
      assert.equal(traitReadyRow.ready, false);

      const graphReadyRow = (
        await t.db.execute<{ audiences_ready: boolean }>(sql`
          SELECT audiences_ready FROM cdp_data_graphs WHERE workspace_id = ${secAId}::uuid
        `)
      ).rows[0]!;
      assert.equal(graphReadyRow.audiences_ready, false);

      const profRow = (
        await t.db.execute<{
          traits_cache: Record<string, unknown>;
          audiences_cache: Record<string, unknown>;
          previous_audiences_cache: Record<string, unknown>;
        }>(sql`
          SELECT traits_cache, audiences_cache, previous_audiences_cache
          FROM cdp_profiles WHERE workspace_id = ${secAId}::uuid AND profile_id = ${profileId}::uuid
        `)
      ).rows[0]!;
      assert.equal("purchases_30d" in profRow.traits_cache, false);
      assert.equal(profRow.traits_cache.other, 1);
      assert.equal(audRow.audience_id in profRow.audiences_cache, false);
      assert.equal(audRow.audience_id in profRow.previous_audiences_cache, false);

      // P2-8: whitespace-colliding duplicate names refuse prune (409 PRUNE_REFUSED_AMBIGUOUS_NAME) instead of deleting arbitrarily
      await t.db.insert(destinations).values([
        { workspaceId: secAId, type: "fake_marketing", name: "Dup Dest", enabled: false, config: {}, eventFilter: {}, testMode: true },
        { workspaceId: secAId, type: "fake_marketing", name: " Dup Dest ", enabled: false, config: {}, eventFilter: {}, testMode: true },
      ]);
      const ambigPrune = await t.call("POST", "/v1/config/diff", {
        admin: true,
        headers: { "x-archway-workspace": "sec-a" },
        body: {
          config: { schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID, schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION, resources: { destinations: [] } },
          prune: true,
        },
      });
      assert.equal(ambigPrune.status, 409, ambigPrune.text);
      assert.equal(ambigPrune.json.code, "PRUNE_REFUSED_AMBIGUOUS_NAME");
    } finally {
      await t.drop();
    }
  });
});
