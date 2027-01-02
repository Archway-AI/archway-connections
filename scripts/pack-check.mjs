import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const TSC = join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
const PACKAGES = [
  { dir: "spec", name: "@archwayai/connections-spec" },
  { dir: "sdk", name: "@archwayai/connections-sdk" },
  { dir: "destinations", name: "@archwayai/connections-destinations" },
  { dir: "node", name: "@archwayai/connections-node" },
  { dir: "mcp", name: "@archwayai/connections-mcp" },
  { dir: "cdp", name: "@archwayai/connections-cdp" },
  { dir: "links", name: "@archwayai/connections-links" },
  { dir: "studio", name: "@archwayai/connections-studio" },
  { dir: "web", name: "@archwayai/connections-web" },
];

const FORBIDDEN_PATTERNS = [
  { label: "private scope", re: /@archway-ai\// },
  { label: "macOS local filesystem path", re: /\/Users\/[A-Za-z0-9._-]+(?:\/|$|["'\s])/ },
  { label: "Linux local filesystem path", re: /\/home\/[A-Za-z0-9._-]+(?:\/|$|["'\s])/i },
  { label: "internal ticket id", re: /\bARC-\d+\b/ },
];

function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

const workDir = mkdtempSync(join(tmpdir(), "archway-connections-pack-"));
try {
  const tarDir = join(workDir, "tarballs");
  const consumerDir = join(workDir, "consumer");
  const scopeDir = join(consumerDir, "node_modules", "@archwayai");
  mkdirSync(tarDir, { recursive: true });
  mkdirSync(scopeDir, { recursive: true });

  for (const pkg of PACKAGES) {
    const pkgDir = join(ROOT, "packages", pkg.dir);
    execFileSync("pnpm", ["pack", "--pack-destination", tarDir], {
      cwd: pkgDir,
      stdio: "pipe",
      encoding: "utf8",
    });

    const tarballs = readdirSync(tarDir).filter((f) => f.startsWith(`archwayai-connections-${pkg.dir}-`) && f.endsWith(".tgz"));
    assert.equal(tarballs.length, 1, `expected 1 tarball for ${pkg.name}, got ${tarballs.join(", ")}`);
    const tgzPath = join(tarDir, tarballs[0]);

    const extractDir = join(workDir, "extract", pkg.dir);
    mkdirSync(extractDir, { recursive: true });
    execFileSync("tar", ["-xzf", tgzPath, "-C", extractDir]);

    const pkgRoot = join(extractDir, "package");
    const files = walkFiles(pkgRoot).map((full) => full.slice(pkgRoot.length + 1));

    // Required OSS metadata files
    for (const required of ["package.json", "LICENSE", "NOTICE", "README.md", "dist/index.js", "dist/index.d.ts"]) {
      assert.ok(files.includes(required), `${pkg.name} tarball missing ${required}`);
    }
    if (pkg.dir === "mcp") {
      for (const bin of ["dist/cli-main.js", "dist/mcp-main.js"]) {
        assert.ok(files.includes(bin), `${pkg.name} tarball missing binary ${bin}`);
      }
    }

    // No raw .ts source files (only .d.ts declarations) and no tests
    for (const rel of files) {
      if (rel.endsWith(".ts") && !rel.endsWith(".d.ts")) {
        assert.fail(`${pkg.name} tarball contains raw TypeScript source: ${rel}`);
      }
      if (rel.includes(".test.")) {
        assert.fail(`${pkg.name} tarball contains test file: ${rel}`);
      }
    }

    // Rewritten package.json checks
    const manifest = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
    assert.equal(manifest.name, pkg.name);
    assert.equal(manifest.license, "Apache-2.0");
    assert.equal(manifest.main, "./dist/index.js");
    assert.equal(manifest.types, "./dist/index.d.ts");
    assert.equal(manifest.exports["."].import, "./dist/index.js");
    assert.equal(manifest.exports["."].types, "./dist/index.d.ts");
    if (pkg.dir === "mcp") {
      assert.equal(manifest.mcpName, "io.github.Archway-AI/connections-mcp");
      assert.equal(manifest.bin?.["archway-connections"], "./dist/cli-main.js");
      assert.equal(manifest.bin?.["archway-connections-mcp"], "./dist/mcp-main.js");
      assert.equal(manifest.bin?.["connections-mcp"], "./dist/mcp-main.js");
      const mcpServerMeta = JSON.parse(readFileSync(join(pkgDir, "server.json"), "utf8"));
      assert.equal(mcpServerMeta.version, manifest.version, "packages/mcp/server.json version mismatch");
      assert.equal(mcpServerMeta.packages?.[0]?.version, manifest.version, "packages/mcp/server.json package version mismatch");
    }
    for (const [dep, range] of Object.entries(manifest.dependencies ?? {})) {
      assert.ok(!String(range).startsWith("workspace:"), `${pkg.name} leaked workspace protocol for ${dep}: ${range}`);
    }

    // Scan every shipped file for forbidden internal/client references
    for (const rel of files) {
      const content = readFileSync(join(pkgRoot, rel), "utf8");
      for (const { label, re } of FORBIDDEN_PATTERNS) {
        assert.ok(!re.test(content), `${pkg.name} file ${rel} matched forbidden pattern (${label})`);
      }
    }

    // Install unpacked tarball into isolated consumer node_modules
    cpSync(pkgRoot, join(scopeDir, `connections-${pkg.dir}`), { recursive: true });
    console.log(`✔ ${pkg.name}@${manifest.version} (${files.length} files verified)`);
  }

  // Symlink runtime dependencies from workspace node_modules into the isolated consumer
  const rootNodeModules = join(ROOT, "node_modules");
  const consumerNodeModules = join(consumerDir, "node_modules");
  for (const dep of ["zod", "libphonenumber-js", "@types"]) {
    const target = join(rootNodeModules, dep);
    if (existsSync(target)) {
      symlinkSync(target, join(consumerNodeModules, dep));
    }
  }
  // Link transitive runtime deps inside pnpm virtual store if needed via package directories
  for (const pkg of ["sdk", "destinations", "node", "mcp", "cdp", "links", "studio", "web"]) {
    const pkgNodeModules = join(ROOT, "packages", pkg, "node_modules");
    if (!existsSync(pkgNodeModules)) continue;
    for (const entry of readdirSync(pkgNodeModules)) {
      if (entry.startsWith(".") || entry === "@archwayai") continue;
      const dest = join(consumerNodeModules, entry);
      if (!existsSync(dest)) symlinkSync(join(pkgNodeModules, entry), dest);
    }
  }

  writeFileSync(
    join(consumerDir, "package.json"),
    JSON.stringify({ name: "consumer-smoke", private: true, type: "module" }, null, 2),
  );

  // Runtime ESM smoke check against unpacked tarballs (no src/ exists in consumerDir)
  const smokeMjs = join(consumerDir, "smoke.mjs");
  writeFileSync(
    smokeMjs,
    `
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { qualifyEventSession, parseEvent, applyConsentGate, hasStatedConsent, lookupEventFields, EVENT_FIELD_CATALOG, moneyView } from "@archwayai/connections-spec";
import schema from "@archwayai/connections-spec/schema.json" with { type: "json" };
import { parseUniqueJson } from "@archwayai/connections-spec/unique-json";
import { compareMatchRates, EnvCredentialSource, MoneyMappingSchema, selectDestinationMoney, sha256Hex, parseFilterExpression, evaluateFilter, describeAdapter, validateReadOnlySql, validateConnectionsConfig, validateConnectionsConfigV1, getConnectionsConfigJsonSchema, validateConnectionsAsset, compileTransformPipeline, previewTransform, verifyConnectorWebhook, diffDualRunEvents, synthesizeCutoverPlan } from "@archwayai/connections-sdk";
import { compareDestinationContracts, recordingFetch } from "@archwayai/connections-sdk/testing";
import { ADAPTERS, SCHEMA_DIR, signWebhookBody, verifyWebhookSignature, retrieveDataManagerRequestStatus, encodeWarehouseParquet, buildIcebergTableMetadata } from "@archwayai/connections-destinations";
import { TEST_CLICKHOUSE_URL } from "@archwayai/connections-destinations/clickhouse/testing";
import { ConnectionsClient, LIBRARY_VERSION, verifyWebhookSignature as verifyFromNode } from "@archwayai/connections-node";
import { ConnectionsMcpServer, MCP_SERVER_VERSION } from "@archwayai/connections-mcp";
import { scoreProfilesBatch, createCohortScorer, computeHoldoutLift, computeAdvancedHoldoutLift, evaluateFrequencyCap, PostgresWarehouseDriver, ClickHouseWarehouseDriver, DEFAULT_COMMERCE_SCHEMA_GRAPH, DataGraphSchema, signCustomerToken, verifyCustomerToken } from "@archwayai/connections-cdp";
import { buildAppleAppSiteAssociation, buildAndroidAssetLinks, generateShortCode, renderQrSvg, buildPlayStoreDeferredUrl, validateSafeLinkUrl } from "@archwayai/connections-links";
import { renderStudioHtml, createStudioRouter } from "@archwayai/connections-studio";
import { createConnectionsWebClient, createFirstPartyCollectHandler, createStaticConsentAdapter, LIBRARY_VERSION as WEB_LIBRARY_VERSION } from "@archwayai/connections-web";

assert.equal(parseUniqueJson('{"interval":15}').interval, 15);
assert.throws(() => parseUniqueJson('{"interval":15,"interval":60}'));
assert.equal(scoreProfilesBatch([]).engine, "wasm");
assert.equal(createCohortScorer().engine, "wasm");
assert.equal(computeHoldoutLift({ profiles: 100, converters: 20, netRevenue: 2000, netRevenueVariance: 500 }, { profiles: 100, converters: 10, netRevenue: 1000, netRevenueVariance: 200 }).engine, "wasm");
assert.equal(computeAdvancedHoldoutLift({ profiles: 100, converters: 20, netRevenue: 2000, netRevenueVariance: 500 }, { profiles: 100, converters: 10, netRevenue: 1000, netRevenueVariance: 200 }, { expectedHoldoutShare: 0.5 }).engine, "wasm");
assert.equal(typeof evaluateFrequencyCap, "function");
const parsed = parseEvent({
  protocol_version: "archway.event.v1",
  event_id: "evt_smoke_0001",
  event_name: "page_view",
  occurred_at: "2026-12-11T12:00:00Z",
  identity: { instance_id: "cid_smoke" },
  consent: { consent_scope: "analytics" },
});
assert.equal(parsed.ok, true);
assert.equal(hasStatedConsent({ context: { consent: { categoryPreferences: { Analytics: true } } } }), true);
assert.equal(applyConsentGate(parsed.event).event_name, "page_view");
assert.equal(schema.title, "ArchwayEvent");
assert.deepEqual(schema["x-archway-fields"], EVENT_FIELD_CATALOG);
assert.equal(lookupEventFields({field:"anonymousId"})[0].path, "identity.instance_id");
assert.deepEqual(moneyView({event_name:"purchase", properties:{revenue_minor:12345, currency:"KWD"}}), {revenue:"12.345"});
const money = MoneyMappingSchema.parse({ purchase: "revenue", refund: "refund" });
const order = { ...parsed.event, event_name: "purchase", properties: { value_minor: 3100, revenue_minor: 2900, currency: "USD" } };
assert.equal(selectDestinationMoney(order, money).event.properties.value_minor, 2900);
assert.equal(selectDestinationMoney(order).event.properties.value_minor, 3100);
assert.deepEqual(Object.keys(ADAPTERS).filter(key => Object.hasOwn(ADAPTERS[key].configSchema.shape ?? {}, "money")).sort(),
  ["amplitude", "braze", "customer_io", "discord", "ga4", "google_ads", "google_ads_data_manager", "klaviyo", "linkedin_ads", "meta", "microsoft_ads", "mixpanel", "pinterest_ads", "reddit_ads", "slack", "snapchat_ads", "tiktok", "x_ads"]);
assert.equal(typeof sha256Hex("test"), "string");
assert.equal(typeof recordingFetch([]).fetch, "function");
assert.ok(new EnvCredentialSource({}) instanceof EnvCredentialSource);
assert.ok(Object.keys(ADAPTERS).includes("meta"));
assert.ok(Object.keys(ADAPTERS).includes("reddit_ads"));
assert.ok(Object.keys(ADAPTERS).includes("x_ads"));
assert.ok(Object.keys(ADAPTERS).includes("clickhouse"));
assert.ok(Object.keys(ADAPTERS).includes("webhook"));
assert.ok(Object.keys(ADAPTERS).includes("discord"));
assert.ok(Object.keys(ADAPTERS).includes("tiktok"));
assert.ok(Object.keys(ADAPTERS).includes("braze"));
assert.ok(Object.keys(ADAPTERS).includes("bigquery_sink"));
assert.ok(Object.keys(ADAPTERS).includes("snowflake_sink"));
assert.ok(Object.keys(ADAPTERS).includes("object_storage_sink"));
assert.ok(Object.keys(ADAPTERS).includes("databricks_sink"));
assert.equal(typeof retrieveDataManagerRequestStatus, "function");
assert.equal(typeof compileTransformPipeline, "function");
assert.equal(typeof previewTransform, "function");
assert.equal(typeof verifyConnectorWebhook, "function");
assert.equal(typeof diffDualRunEvents, "function");
assert.equal(typeof synthesizeCutoverPlan, "function");
assert.equal(typeof encodeWarehouseParquet, "function");
assert.equal(typeof buildIcebergTableMetadata, "function");
assert.ok(renderStudioHtml().html.includes("Connections Studio"));
assert.equal(typeof createStudioRouter().fetch, "function");
assert.equal(typeof createConnectionsWebClient, "function");
assert.equal(typeof createFirstPartyCollectHandler, "function");
assert.equal(typeof createStaticConsentAdapter, "function");
assert.equal(WEB_LIBRARY_VERSION, JSON.parse(readFileSync("./node_modules/@archwayai/connections-web/package.json", "utf8")).version);
const filterAst = parseFilterExpression('event_name == "page_view" && consent.scope == "analytics"');
assert.equal(evaluateFilter(filterAst, parsed.event), true);
assert.equal(describeAdapter(ADAPTERS.webhook).actions.length, 1);
assert.equal(validateReadOnlySql("SELECT 1; -- ok").ok, true);
assert.equal(validateConnectionsConfig({ schemaVersion: "archway.connections.config/1" }).valid, true);
assert.equal(validateConnectionsConfigV1({ schema: "archway.connections.config.v1", schema_version: "1", resources: {} }).valid, true);
assert.equal(getConnectionsConfigJsonSchema().$schema, "https://json-schema.org/draft/2020-12/schema");
const sig = signWebhookBody("{}", "whsec_smoke_secret", 1797000000);
assert.equal(verifyWebhookSignature("{}", sig, "whsec_smoke_secret", { nowSec: 1797000010 }).ok, true);
assert.equal(verifyFromNode("{}", sig, "whsec_smoke_secret", { nowSec: 1797000010 }).ok, true);
const nodeSdk = new ConnectionsClient({ host: "https://collect.example.com", writeKey: "", dryRun: true, flushIntervalMs: 0 });
assert.equal(nodeSdk.trackOrder({ orderId: "smoke_1", currency: "USD", total: 19.99, userId: "u_1" }).queued, true);
const flushed = await nodeSdk.close();
assert.equal(flushed.accepted, 1);
const mcp = new ConnectionsMcpServer({ ctx: { allowMutations: false, env: {}, now: () => new Date("2026-12-11T12:00:00Z") } });
const listRes = await mcp.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/list" });
assert.equal(listRes.result.tools.length, 133);
assert.ok(listRes.result.tools.some(t => t.name === "connections_get_retl_draft_query" && t.annotations.readOnlyHint));
assert.ok(listRes.result.tools.some(t => t.name === "connections_propose_retl_query" && !t.annotations.readOnlyHint));
assert.ok(listRes.result.tools.some(t => t.name === "connections_withdraw_retl_draft"));
assert.ok(listRes.result.tools.some(t => t.name === "connections_export_retl_draft"));
assert.ok(listRes.result.tools.some(t => t.name === "connections_preview_retl_promotion"));
assert.ok(listRes.result.tools.some(t => t.name === "connections_submit_retl_promotion"));
assert.ok(listRes.result.tools.some(t => t.name === "connections_review_retl_deletion"));
assert.ok(listRes.result.tools.some(t => t.name === "connections_delete_retl_sync"));
assert.ok(listRes.result.tools.some(t => t.name === "connections_explain_retl_sync"));
assert.equal(typeof compareDestinationContracts, "function");
assert.equal(typeof qualifyEventSession, "function");
assert.equal(typeof compareMatchRates, "function");
for (const kind of ["list", "segment", "journey"]) {
  assert.equal(listRes.result.tools.find(t => t.name === "cdp_export_" + kind)?.annotations.readOnlyHint, true);
  assert.equal(listRes.result.tools.find(t => t.name === "cdp_import_" + kind)?.annotations.readOnlyHint, false);
}
assert.equal(validateConnectionsAsset({ schemaVersion: "archway.list/1", list: { name: "Newsletter" } }).valid, true);
for (const name of [
  "connections_describe_fields", "connections_money", "connections_analytics_overview", "connections_update_destination_money", "connections_get_tracking_plan", "connections_list_contract_violations", "connections_put_tracking_plan",
  "connections_validate_config", "connections_export_config", "connections_diff_config", "connections_apply_config",
  "connections_config_schema", "connections_config_export", "connections_config_validate", "connections_config_diff", "connections_config_apply", "connections_permissions_audit", "connections_pack_verify",
  "connections_import_segment_plan", "connections_import_rudderstack_config", "connections_import_elevar_config", "connections_shadow_parity_report",
  "connections_dual_run_parity_diff", "connections_synthesize_cutover",
  "cdp_list_lists", "cdp_get_list", "cdp_list_members", "cdp_resolve_list", "cdp_resolve_audiences",
  "cdp_create_list", "cdp_update_list", "cdp_delete_list", "cdp_add_list_members", "cdp_remove_list_members",
  "cdp_get_data_graph", "cdp_put_data_graph", "cdp_get_idr_policy", "cdp_put_idr_policy",
  "cdp_list_idr_conflicts", "cdp_list_accounts", "cdp_get_account", "cdp_split_profile",
  "cdp_list_traits", "cdp_upsert_trait", "cdp_delete_trait", "cdp_compute_traits", "cdp_compute_scores",
  "cdp_list_audience_syncs", "cdp_klaviyo_membership", "cdp_create_audience_sync", "cdp_patch_audience_sync", "cdp_delete_audience_sync", "cdp_run_audience_sync", "cdp_list_cohort_outbox",
  "connections_reconciliation_report", "connections_google_ads_diagnostics", "cdp_journey_lift", "cdp_evaluate_predictive_triggers",
  "connections_list_erasure_certificates", "connections_verify_erasure_chain", "connections_export_consent_audit",
  "connections_links_attribution_report", "connections_creator_credit_report", "connections_governance_attention", "connections_dry_run_transform",
  "connections_list_growth_packs", "connections_preview_growth_pack", "cdp_profile_decision",
]) assert.ok(listRes.result.tools.some((tool) => tool.name === name), name);
assert.equal(DataGraphSchema.safeParse({}).success, false);
const cliVer = execFileSync(process.execPath, ["./node_modules/@archwayai/connections-mcp/dist/cli-main.js", "--version"], { encoding: "utf8" }).trim();
assert.equal(cliVer, MCP_SERVER_VERSION);
const mcpVer = execFileSync(process.execPath, ["./node_modules/@archwayai/connections-mcp/dist/mcp-main.js", "--version"], { encoding: "utf8" }).trim();
assert.equal(mcpVer, MCP_SERVER_VERSION);
const mcpHelp = execFileSync(process.execPath, ["./node_modules/@archwayai/connections-mcp/dist/mcp-main.js", "--help"], { encoding: "utf8" });
assert.match(mcpHelp, /connections-mcp/);
assert.match(mcpHelp, /archway-connections/);
const mcpPkgVer = JSON.parse(readFileSync("./node_modules/@archwayai/connections-mcp/package.json", "utf8")).version;
const nodePkgVer = JSON.parse(readFileSync("./node_modules/@archwayai/connections-node/package.json", "utf8")).version;
assert.equal(MCP_SERVER_VERSION, mcpPkgVer);
assert.equal(LIBRARY_VERSION, nodePkgVer);
const sqlFiles = readdirSync(SCHEMA_DIR).filter((f) => f.endsWith(".sql")).sort();
assert.deepEqual(sqlFiles, ["delivery_log.sql", "events.sql"]);
assert.ok(TEST_CLICKHOUSE_URL.startsWith("http"));
const tok = signCustomerToken({ workspaceId: "ws_1", profileId: "p_1", nowSec: 1797000000 }, "super_secret_key_for_smoke_test");
assert.equal(verifyCustomerToken(tok, "super_secret_key_for_smoke_test", { expectedWorkspaceId: "ws_1", nowSec: 1797000010 }).ok, true);
assert.equal(new PostgresWarehouseDriver().capabilities.tier, "postgres_bounded");
assert.equal(new ClickHouseWarehouseDriver().capabilities.tier, "clickhouse_native");
assert.equal(DEFAULT_COMMERCE_SCHEMA_GRAPH.parentModel, "customers");
assert.equal(buildAppleAppSiteAssociation({ teamId: "AB12CD34EF", bundleIds: ["com.example.app"] }).applinks.details[0].appIDs[0], "AB12CD34EF.com.example.app");
assert.equal(buildAndroidAssetLinks({ packageName: "com.example.app", sha256CertFingerprints: ["AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99"] })[0].target.package_name, "com.example.app");
assert.equal(generateShortCode(8).length, 8);
assert.equal(validateSafeLinkUrl("https://shop.example/p/1").ok, true);
assert.ok(buildPlayStoreDeferredUrl("com.example.app", "dl_smoke_123456").includes("archway_dl%3Ddl_smoke_123456"));
assert.ok(renderQrSvg("https://go.example.com/l/abc12345").startsWith("<svg "));
console.log("✔ unpacked npm tarballs runtime smoke passed");
`,
  );
  execFileSync(process.execPath, [smokeMjs], { cwd: consumerDir, stdio: "inherit" });

  // TypeScript declaration consumer check against unpacked tarballs
  writeFileSync(
    join(consumerDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        noEmit: true,
        strict: true,
        target: "esnext",
        module: "nodenext",
        moduleResolution: "nodenext",
        resolveJsonModule: true,
        skipLibCheck: true,
        types: ["node"],
      },
      include: ["consumer.ts"],
    }, null, 2),
  );
  writeFileSync(
    join(consumerDir, "consumer.ts"),
    `
import type { ArchwayEvent, ConsentCategory } from "@archwayai/connections-spec";
import { parseEvent } from "@archwayai/connections-spec";
import type { DestinationAdapter, CredentialSource } from "@archwayai/connections-sdk";
import { EnvCredentialSource, validateReadOnlySql } from "@archwayai/connections-sdk";
import type { ContractCase } from "@archwayai/connections-sdk/testing";
import { ADAPTERS, applySchema } from "@archwayai/connections-destinations";
import type { TestClickHouse } from "@archwayai/connections-destinations/clickhouse/testing";
import { ConnectionsClient, verifyWebhookSignature } from "@archwayai/connections-node";
import type { ConnectionsClientOptions } from "@archwayai/connections-node";
import { ConnectionsAdminClient, ConnectionsMcpServer, runCli } from "@archwayai/connections-mcp";
import type { DecisionCard } from "@archwayai/connections-mcp";
import { PostgresWarehouseDriver, ClickHouseWarehouseDriver, DataGraphSchema } from "@archwayai/connections-cdp";
import type { AudienceIR, WarehouseDriver } from "@archwayai/connections-cdp";
import { buildAppleAppSiteAssociation, buildAndroidAssetLinks, renderQrSvg } from "@archwayai/connections-links";
import type { AppleAppSiteAssociationDocument, DomainVerificationResult } from "@archwayai/connections-links";
import { renderStudioHtml, createStudioRouter } from "@archwayai/connections-studio";
import type { RenderedStudio, StudioRouterOptions } from "@archwayai/connections-studio";
import { createConnectionsWebClient, createFirstPartyCollectHandler, createOneTrustAdapter } from "@archwayai/connections-web";
import type { ConnectionsWebOptions, FirstPartyCollectOptions, ConsentAdapter } from "@archwayai/connections-web";

export type Check = {
  event: ArchwayEvent;
  category: ConsentCategory;
  adapter: DestinationAdapter<unknown>;
  creds: CredentialSource;
  fixture: ContractCase;
  ch: TestClickHouse | null;
  nodeOpts: ConnectionsClientOptions;
  card: DecisionCard;
  ir: AudienceIR;
  driver: WarehouseDriver;
  aasa: AppleAppSiteAssociationDocument;
  domainCheck: DomainVerificationResult;
  studioDoc: RenderedStudio;
  studioOpts: StudioRouterOptions;
  webOpts: ConnectionsWebOptions;
  edgeOpts: FirstPartyCollectOptions;
  cmpAdapter: ConsentAdapter;
};

export const runtimeRef = {
  parseEvent,
  EnvCredentialSource,
  validateReadOnlySql,
  ADAPTERS,
  applySchema,
  ConnectionsClient,
  verifyWebhookSignature,
  ConnectionsAdminClient,
  ConnectionsMcpServer,
  runCli,
  DataGraphSchema,
  PostgresWarehouseDriver,
  ClickHouseWarehouseDriver,
  buildAppleAppSiteAssociation,
  buildAndroidAssetLinks,
  renderQrSvg,
  renderStudioHtml,
  createStudioRouter,
  createConnectionsWebClient,
  createFirstPartyCollectHandler,
  createOneTrustAdapter,
};
`,
  );
  execFileSync(TSC, ["-p", join(consumerDir, "tsconfig.json")], { cwd: consumerDir, stdio: "inherit" });
  console.log("✔ unpacked npm tarballs TypeScript .d.ts consumer check passed");

  // Standalone SDK license & publish metadata checks
  const rnManifest = JSON.parse(readFileSync(join(ROOT, "sdks", "react-native", "package.json"), "utf8"));
  assert.equal(rnManifest.publishConfig?.access, "public", "sdks/react-native missing publishConfig.access=public");
  for (const sdkDir of [
    join("crates", "archway-connections-sdk"),
    join("sdks", "react-native"),
    join("sdks", "python"),
    join("sdks", "go"),
    join("sdks", "ios"),
    join("sdks", "android"),
  ]) {
    for (const file of ["LICENSE", "NOTICE", "README.md"]) {
      assert.ok(existsSync(join(ROOT, sdkDir, file)), `${sdkDir} missing ${file}`);
    }
  }
  console.log("✔ standalone SDK license and publish metadata checks passed");
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
