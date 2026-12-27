import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";
import {
  assertNoRawSecretsInConfig,
  buildConnectionsMcpManifest,
  buildEffectiveConnectionsConfigV1,
  canonicalizeConnectionsConfigV1,
  canonicalJsonV1,
  checkConnectionsConfigTreeBounds,
  computeConnectionsConfigDigest,
  ConfigSecretRejectedError,
  containsUriCredential,
  CdpListSchema,
  ConnectionsAssetSchema,
  ConnectionsConfigOverlayError,
  CONNECTIONS_CONFIG_SCHEMA_VERSION,
  CONNECTIONS_CONFIG_V1_SCHEMA_ID,
  CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
  dbRefToSecretRef,
  DEFAULT_SOURCE_RATE_LIMIT_PER_MINUTE,
  diffConnectionsConfigs,
  diffConnectionsConfigV1,
  fromLegacyConnectionsConfig,
  getConnectionsConfigJsonSchema,
  isBlockedHostname,
  MAX_SOURCE_RATE_LIMIT_PER_MINUTE,
  mergeConnectionsConfigOverlay,
  MissingCredentials,
  revisionForConnectionsConfigV1,
  scanRawSecretsInText,
  secretRefToDbRef,
  toLegacyConnectionsConfig,
  validateConnectionsAsset,
  validateConnectionsConfig,
  validateConnectionsConfigV1,
} from "./index.ts";
import type { ConnectionsConfigV1Input, ConnectionsWorkspaceConfigInput } from "./index.ts";
import { EnvCredentialSource } from "./credentials.ts";

function sampleConfig(): ConnectionsWorkspaceConfigInput {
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
    ],
    destinations: [
      {
        type: "webhook",
        name: "Orders Webhook",
        enabled: true,
        config: { url: "https://hooks.northwind-example.test/events" },
        eventFilter: {
          include: ["purchase", "checkout_started"],
          when: 'event_name == "purchase" && properties.value_minor >= 5000',
        },
        consentCategory: "analytics",
        testMode: true,
        credentialRef: "northwind_wh",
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
        name: "VIP Profiles",
        enabled: false,
        driver: "postgres",
        connectionRef: "warehouse_ro",
        querySql: "SELECT user_id, email, ltv_tier FROM analytics.vip_customers",
        primaryKeyColumn: "user_id",
        eventName: "identify",
        eventType: "identify",
        syncMode: "diff",
        removedEventName: "vip_exited",
        columnMapping: {
          user_id: "user_id",
          email: "email",
          traits: { ltv_tier: "ltv_tier" },
        },
        defaultConsentScope: "analytics",
        scheduleMinutes: 60,
      },
    ],
    linkDomain: {
      customDomain: "go.northwind-example.test",
      brandName: "Northwind",
      appleTeamId: "TEAM123456",
      appleBundleIds: ["com.northwind.app"],
      appleAppClipIds: [],
      applePaths: ["/l/*", "/go/*"],
      iosAppStoreUrl: "https://apps.apple.com/app/id123456789",
      androidPackageName: "com.northwind.app",
      androidSha256Fingerprints: ["AA:BB:CC:DD"],
      defaultFallbackUrl: "https://northwind-example.test",
    },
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
          key: "orders_30d",
          name: "Orders (30d)",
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
          name: "High Value",
          ir: {
            version: "audience-ir/1",
            workspaceId: "00000000-0000-4000-8000-000000000099",
            root: {
              kind: "group",
              op: "and",
              children: [{ kind: "trait", trait: "orders_30d", op: "gte", value: 2 }],
            },
          },
          holdoutPct: 10,
          holdoutSalt: "salt_v1",
        },
      ],
      journeys: [
        {
          name: "Welcome Journey",
          graph: {
            journeyId: "00000000-0000-4000-8000-000000000011",
            versionId: "00000000-0000-4000-8000-000000000022",
            versionNum: 3,
            entryNodeId: "n_entry",
            nodes: [{ id: "n_entry", type: "entry", triggerKind: "event", eventName: "signed_up", next: null }],
            exitRules: [],
          },
          observedStatus: "active",
        },
      ],
    },
  };
}

describe("Connections Config-as-Code (Pure SDK Validation, Secret Guard & Diff)", () => {
  it("normalizes order, volatile observed fields, Filter DSL vs AST, trailing-dot domains, and workspace-bound IDs into identical digests", () => {
    const resA = validateConnectionsConfig(sampleConfig());
    assert.equal(resA.valid, true);
    assert.ok(resA.normalized);
    assert.ok(resA.digest && resA.digest.length === 64);

    const variant = sampleConfig();
    variant.sources = [...variant.sources!].reverse().map((s) => ({ ...s, observedKeyPrefix: "wk_live_abc" }));
    variant.destinations = [
      {
        ...variant.destinations![0]!,
        eventFilter: {
          include: ["checkout_started", "purchase"],
          when: {
            op: "and",
            children: [
              { op: "eq", path: "event_name", value: "purchase" },
              { op: "gte", path: "properties.value_minor", value: 5000 },
            ],
          },
        },
        observedNeedsReauth: true,
        observedPausedReason: "missing credentials",
      },
    ];
    variant.linkDomain = {
      ...variant.linkDomain!,
      customDomain: "GO.NORTHWIND-EXAMPLE.TEST.",
      androidSha256Fingerprints: ["aa:bb:cc:dd"],
      observedDomainVerified: true,
    };
    variant.cdp!.audiences![0]!.ir = {
      ...variant.cdp!.audiences![0]!.ir,
      workspaceId: "00000000-0000-4000-8000-000000000777",
    };
    variant.cdp!.journeys![0]!.graph = {
      ...variant.cdp!.journeys![0]!.graph,
      journeyId: "00000000-0000-4000-8000-000000000888",
      versionId: "00000000-0000-4000-8000-000000000999",
      versionNum: 9,
    };
    variant.cdp!.journeys![0]!.observedStatus = "draft";

    const resB = validateConnectionsConfig(variant);
    assert.equal(resB.valid, true);
    assert.ok(resB.normalized);
    assert.equal(resB.digest, resA.digest);
    assert.equal(computeConnectionsConfigDigest(resA.normalized), computeConnectionsConfigDigest(resB.normalized));

    const sameDiff = diffConnectionsConfigs(resA.normalized, resB.normalized);
    assert.equal(sameDiff.inSync, true);
    assert.equal(sameDiff.counts.create, 0);
    assert.equal(sameDiff.counts.update, 0);

    const modified = sampleConfig();
    modified.sources!.push({
      kind: "engine",
      name: "Commerce Engine",
      defaultConsentScope: "unknown",
      environment: "production",
      rateLimitPerMinute: 600,
      disabled: false,
    });
    modified.retlSyncs![0]!.scheduleMinutes = 30;
    const modRes = validateConnectionsConfig(modified);
    assert.equal(modRes.valid, true);
    const changed = diffConnectionsConfigs(resA.normalized, modRes.normalized!);
    assert.equal(changed.inSync, false);
    assert.equal(changed.counts.create, 1);
    assert.equal(changed.counts.update, 1);
  });

  it("fails closed on raw secrets, prototype keys, SSRF URLs, write SQL, multiple active plans, and incomplete link config", () => {
    const rawSecretKey = sampleConfig();
    rawSecretKey.destinations![0]!.config = { url: "https://hooks.northwind-example.test/events", api_key: "plain" };
    const r1 = validateConnectionsConfig(rawSecretKey);
    assert.equal(r1.valid, false);
    assert.ok(r1.issues.some((i) => i.code === "raw_secret_forbidden"));

    const rawSecretVal = sampleConfig();
    rawSecretVal.destinations![0]!.config = { url: "https://hooks.northwind-example.test/events", note: "sk_live_1234567890abcdef" };
    const r2 = validateConnectionsConfig(rawSecretVal);
    assert.equal(r2.valid, false);
    assert.ok(r2.issues.some((i) => i.code === "raw_secret_forbidden"));

    const ssrfWebhook = sampleConfig();
    ssrfWebhook.destinations![0]!.config = { url: "http://169.254.169.254/latest/meta-data" };
    const r3 = validateConnectionsConfig(ssrfWebhook);
    assert.equal(r3.valid, false);
    assert.ok(r3.issues.some((i) => i.code === "unsafe_destination_url"));

    const badSql = sampleConfig();
    badSql.retlSyncs![0]!.querySql = "DELETE FROM users";
    const r4 = validateConnectionsConfig(badSql);
    assert.equal(r4.valid, false);
    assert.ok(r4.issues.some((i) => i.code === "invalid_retl_sql"));

    const diffWithoutRemoved = sampleConfig();
    diffWithoutRemoved.retlSyncs![0]!.removedEventName = null;
    const r5 = validateConnectionsConfig(diffWithoutRemoved);
    assert.equal(r5.valid, false);
    assert.ok(r5.issues.some((i) => i.code === "missing_removed_event_name"));

    const twoActivePlans = sampleConfig();
    twoActivePlans.trackingPlans!.push({
      name: "Core Commerce v2",
      status: "active",
      enforcementMode: "drop",
      rules: { allow_unlisted_events: false, events: {} },
    });
    const r6 = validateConnectionsConfig(twoActivePlans);
    assert.equal(r6.valid, false);
    assert.ok(r6.issues.some((i) => i.code === "multiple_active_tracking_plans"));

    const badLink = sampleConfig();
    badLink.linkDomain!.appleBundleIds = [];
    const r7 = validateConnectionsConfig(badLink);
    assert.equal(r7.valid, false);
    assert.ok(r7.issues.some((i) => i.code === "apple_config_incomplete"));

    const polluted = JSON.parse('{"schemaVersion":"archway.connections.config/1","sources":[{"__proto__":{"polluted":true}}]}');
    const r8 = validateConnectionsConfig(polluted);
    assert.equal(r8.valid, false);
    assert.ok(r8.issues.some((i) => i.code === "forbidden_key"));

    const secretOnUnknownField = sampleConfig();
    (secretOnUnknownField.sources![0] as Record<string, unknown>).hmac_secret = "super-secret-value";
    const r9 = validateConnectionsConfig(secretOnUnknownField);
    assert.equal(r9.valid, false);
    assert.ok(r9.issues.some((i) => i.code === "raw_secret_forbidden"));

    const sealedEnvelope = sampleConfig();
    sealedEnvelope.destinations![0]!.config = {
      url: "https://hooks.northwind-example.test/events",
      note: "v2.abcdefghijklmnop.abcdefghijklmnopqrstuv.ciphertext1234",
    };
    const r10 = validateConnectionsConfig(sealedEnvelope);
    assert.equal(r10.valid, false);
    assert.ok(r10.issues.some((i) => i.code === "raw_secret_forbidden"));

    const reservedSource = sampleConfig();
    reservedSource.sources![0]!.name = "__archway_in_app_system";
    const r11 = validateConnectionsConfig(reservedSource);
    assert.equal(r11.valid, false);
    assert.ok(r11.issues.some((i) => i.code === "reserved_source_name"));

    const httpWebhook = sampleConfig();
    httpWebhook.destinations![0]!.config = { url: "http://hooks.northwind-example.test/events" };
    assert.equal(validateConnectionsConfig(httpWebhook).valid, false);
    assert.equal(validateConnectionsConfig(httpWebhook, { skipAdapterUrlChecks: true }).valid, true);

    const nulByte = sampleConfig();
    nulByte.sources![0]!.name = "Storefront\u0000Web";
    const r12 = validateConnectionsConfig(nulByte);
    assert.equal(r12.valid, false);
    assert.ok(r12.issues.some((i) => i.code === "unstorable_value"));

    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 40; i++) deep = { nested: deep };
    const r13 = validateConnectionsConfig({ schemaVersion: CONNECTIONS_CONFIG_SCHEMA_VERSION, destinations: [{ type: "webhook", name: "Deep", config: deep }] });
    assert.equal(r13.valid, false);
    assert.ok(r13.issues.some((i) => i.code === "config_too_deep"));
  });
});

it("rejects Segment endpoint overrides and inline keys offline and includes source names in the digest", () => {
  const validate = (config: object, sourceNames = ["Checkout"]) => validateConnectionsConfig({
    schemaVersion: CONNECTIONS_CONFIG_SCHEMA_VERSION,
    destinations: [{ type: "segment", name: "Relay", config, eventFilter: { sourceNames }, credentialRef: "relay" }],
  });
  const relay = { region: "eu", targets: ["Klaviyo"] };
  assert.ok(validate({ ...relay, url: "https://example.com" }).issues.some(i => i.code === "unsafe_destination_url"));
  assert.ok(validate({ ...relay, writeKey: "fixture" }).issues.some(i => i.code === "raw_secret_forbidden"));
  const checked = validate(relay);
  assert.equal(checked.valid, true);
  assert.notEqual(checked.digest, validate(relay, ["App"]).digest);
  assert.equal(validate(relay, []).valid, false);
});

it("allows the retl: prefix in addition to the 128-character source reference limit", () => {
  const reference = (name: string) => validateConnectionsConfig({
    schemaVersion: CONNECTIONS_CONFIG_SCHEMA_VERSION,
    destinations: [{ type: "klaviyo", name: "Direct", eventFilter: { sourceNames: [name] } }],
  });
  const source = (name: string) => validateConnectionsConfig({
    schemaVersion: CONNECTIONS_CONFIG_SCHEMA_VERSION,
    sources: [{ kind: "http", name }],
  });
  const name = "a".repeat(128);
  const generated = `retl:${name}`;
  assert.equal(source(name).valid, true);
  assert.equal(source(name + "x").valid, false);
  assert.equal(reference(name).valid, true);
  assert.equal(reference(name + "x").valid, false);
  assert.equal(reference(generated + "x").valid, false);
  const checked = reference(generated);
  assert.equal(checked.valid, true, JSON.stringify(checked.issues));
  assert.deepEqual(checked.normalized?.destinations[0]?.eventFilter.sourceNames, [generated]);
});

it("checks both Segment migration guide examples against the documented test setup", async (t) => {
  const guide = readFileSync(new URL("../../../docs/migrate-from-segment.md", import.meta.url), "utf8");
  const example = (heading: string) => {
    const json = guide.split(heading)[1]?.split("```json")[1]?.split("```")[0];
    assert.ok(json, `Missing JSON example under ${heading}`);
    return JSON.parse(json);
  };
  const rest = example("## Set up temporary forwarding");
  const checked = validateConnectionsConfig({
    schemaVersion: CONNECTIONS_CONFIG_SCHEMA_VERSION,
    destinations: [example("### Config-as-Code")],
  });
  assert.equal(checked.valid, true);
  const config = checked.normalized!.destinations[0]!;
  await t.test("both start disabled in test mode", () => {
    assert.equal(rest.enabled, false);
    assert.equal(rest.test_mode, true);
    assert.equal(config.enabled, false);
    assert.equal(config.testMode, true);
  });
  await t.test("both resolve the migration write key", async () => {
    const credentials = new EnvCredentialSource({ CONNECTIONS_MIGRATION_SEGMENT_WRITE_KEY: "fixture" }, { singleWorkspaceId: "test" });
    for (const ref of [rest.credential_ref, config.credentialRef]) {
      const keys = await credentials.get({ workspaceId: "test", destinationId: "relay", type: "segment", ref, keys: ["write_key"] });
      assert.equal(keys.write_key, "fixture");
    }
  });
});

it("validates money settings offline and normalizes source names as a set", () => {
  const validate = (purchase: string, sourceNames: string[]) => validateConnectionsConfig({
    schemaVersion: CONNECTIONS_CONFIG_SCHEMA_VERSION,
    destinations: [{
      type: "klaviyo", name: "Direct", config: { money: { purchase, refund: "refund" } }, eventFilter: { sourceNames },
    }],
  });
  assert.equal(validate("tax", ["App"]).valid, false);
  const checked = validate("order_total", ["Web", "App", "App"]);
  assert.equal(checked.valid, true);
  assert.equal(checked.digest, validate("order_total", ["App", "Web"]).digest);
});

describe("Static list configuration", () => {
  const config = (cdp: object) => validateConnectionsConfig({ schemaVersion: CONNECTIONS_CONFIG_SCHEMA_VERSION, cdp });

  it("guards list name and description directly on create and patch", () => {    for (const value of ["wk_" + "x".repeat(20), "https://example.test/?access_token=sensitive-value"]) {
      assert.equal(CdpListSchema.shape.name.safeParse(value).success, false);
      assert.equal(CdpListSchema.shape.description.removeDefault().safeParse(value).success, false);
    }
  });

  it("preserves the original v1 digest with omitted or empty lists", () => {
    const original = config({});
    assert.equal(original.digest, "51b8375fb1d292b6551014bc21939c4d7f24219a465f10962e6e014d58b8e5bf");
    assert.deepEqual(config({ lists: [] }), original);
  });

  it("preserves non-CDP column mappings and public fallback URL parameters in v1", () => {
    const legacy = sampleConfig();
    legacy.retlSyncs![0]!.columnMapping = { properties: { token: "token_category" } };
    legacy.linkDomain!.defaultFallbackUrl = "https://example.test/article?key=home";
    assert.equal(validateConnectionsConfig(legacy).valid, true);
  });

  it("keeps public key parameters valid in v1 journeys and audiences while guarding standalone files and lists", () => {
    const url = "https://hooks.example.test/app?key=home&sort_key=price&page-key=products";
    const journey = { name: "Welcome", graph: { nodes: [{ id: "hook", type: "webhook", url, next: null }] } };
    const segment = { name: "Visitors", ir: { root: { kind: "property", property: "page_url", op: "eq", value: url } } };
    const cdp = { journeys: [journey], audiences: [segment] };
    const normalized = config(cdp).normalized?.cdp;
    assert.deepEqual(normalized?.journeys[0]?.graph, journey.graph);
    assert.deepEqual(normalized?.audiences[0]?.ir, segment.ir);
    assert.equal(config({ ...cdp, lists: [{ name: "Beta" }] }).valid, true);
    assert.equal(config({ ...cdp, lists: [{ name: "Beta", description: url }] }).valid, false);
    assert.equal(validateConnectionsAsset({ schemaVersion: "archway.journey/1", journey }).valid, false);
    assert.equal(validateConnectionsAsset({ schemaVersion: "archway.segment/1", segment }).valid, false);
    const blocked = config({ journeys: [{ name: "Welcome", graph: { access_token: "sensitive-value" } }] });
    assert.equal(blocked.issues[0]?.code, "raw_secret_forbidden");
  });

  const sensitive = "opaque-sensitive-value";
  const journeyWith = (node: object) => ({ journeys: [{ name: "Welcome", graph: { nodes: [node] } }] });
  const audienceWith = (root: object) => ({ audiences: [{ name: "Visitors", ir: { root } }] });
  for (const [label, cdp] of Object.entries({
    "journey variables": journeyWith({ type: "set_variable", key: "password", value: sensitive }),
    "journey branches": journeyWith({ type: "conditional_split", branches: [{ field: "vars.api_key", op: "eq", value: sensitive }] }),
    "audience properties": audienceWith({ kind: "property", property: "token", op: "eq", value: sensitive }),
    "audience traits": audienceWith({ kind: "trait", trait: "password", op: "eq", value: sensitive }),
    "audience filters": audienceWith({ kind: "event", propertyFilters: [{ key: "write_key", op: "eq", value: sensitive }] }),
    "nested audience values": audienceWith({ credentials: sensitive }),
    "webhook queries": journeyWith({ type: "webhook", url: `https://hooks.example.test/?key=home&api_key=${sensitive}` }),
    "hyphenated API keys": journeyWith({ type: "webhook", url: `https://hooks.example.test/?sort_key=price&api-key=${sensitive}` }),
    "prefixed API keys": journeyWith({ type: "webhook", url: `https://hooks.example.test/?service_api_key=${sensitive}` }),
    "audience URL queries": audienceWith({ kind: "property", property: "url", op: "eq", value: `https://example.test/?token=${sensitive}` }),
    "audience URL user info": audienceWith({ kind: "property", property: "url", op: "eq", value: `https://actor:${sensitive}@example.test/` }),
  })) {
    it(`rejects credentials in v1 ${label} before normalization`, () => {
      const result = config(cdp);
      assert.equal(result.valid, false);
      assert.equal(result.issues[0]?.code, "raw_secret_forbidden");
      assert.equal(result.normalized, null);
      assert.equal(result.digest, null);
      assert.equal(JSON.stringify(result).includes(sensitive), false);
    });
  }

  it("keeps existence checks without a credential literal valid in v1", () => {
    assert.equal(config(audienceWith({ kind: "property", property: "token", op: "exists" })).valid, true);
  });

  it("canonicalizes and compares list metadata by name, preserving omitted lists", () => {
    const current = config({ lists: [{ name: " Zero " }, { name: " Beta ", description: " Early access " }] });
    assert.ok(current.normalized);
    const lists = [{ name: "Beta", description: "Early access" }, { name: "Zero", description: null }];
    assert.deepEqual(current.normalized.cdp?.lists, lists);
    assert.equal(config({ lists }).digest, current.digest);
    const desired = config({ lists: [{ name: "Beta", description: "Limited" }, { name: "Alpha" }] });
    assert.ok(desired.normalized);
    assert.notEqual(desired.digest, current.digest);
    const diff = diffConnectionsConfigs(current.normalized, desired.normalized);
    assert.deepEqual(diff.changes, [
      { section: "cdp.lists", key: "Alpha", action: "create" },
      { section: "cdp.lists", key: "Beta", action: "update" },
    ]);
    assert.ok(diff.warnings.some((warning) => warning.includes("cdp.lists.Zero")));
    const again = diffConnectionsConfigs(desired.normalized, desired.normalized);
    assert.equal(again.inSync, true);
    assert.equal(again.counts.unchanged, 2);
  });

  it("rejects duplicate names, invalid metadata, runtime IDs, and membership data", () => {
    const duplicate = config({ lists: [{ name: "Beta" }, { name: " Beta " }] });
    assert.ok(duplicate.issues.some((i) => i.code === "duplicate_key" && i.path === "cdp.lists"));
    for (const field of [
      { name: " " }, { name: "x".repeat(201) }, { description: " " }, { description: "x".repeat(1001) },
      { list_id: "fixed" }, { members: [] }, { profile_ids: [] },
    ]) {
      assert.equal(config({ lists: [{ name: "Beta", ...field }] }).valid, false);
    }
  });
});

describe("Portable CDP assets", () => {
  const list = { schemaVersion: "archway.list/1", list: { name: " Early access " } };
  const segment = { schemaVersion: "archway.segment/1", segment: sampleConfig().cdp!.audiences![0]! };
  const { name, graph } = sampleConfig().cdp!.journeys![0]!;
  const journey = { schemaVersion: "archway.journey/1", journey: { name, graph } };

  it("checks the last nonempty field the journey worker reads in conditional splits", () => {
    const split = (field: string, op: string, value?: unknown) => validateConnectionsAsset({
      schemaVersion: journey.schemaVersion,
      journey: { name, graph: { nodes: [{
        id: "split", type: "conditional_split", elseNext: null,
        branches: [{ label: "match", field, op, value, next: null }],
      }] } },
    });
    for (const field of ["person.email.", ".traits..user_id...", "vars.api_key.."]) {
      const result = split(field, "eq", "private-literal");
      assert.equal(result.issues[0]?.code, "private_literal");
      assert.equal(result.digest, null);
      assert.doesNotMatch(JSON.stringify(result), /private-literal/);
      assert.equal(split(field, "exists").valid, true);
    }
    assert.equal(split("person..email_subscribed.", "eq", true).valid, true);
  });

  it("rejects identity literals in variable objects and arrays without treating node IDs as identities", () => {
    const variable = (value: unknown) => validateConnectionsAsset({
      schemaVersion: journey.schemaVersion,
      journey: { name, graph: { nodes: [{ id: "set", type: "set_variable", key: "options", value, next: null }] } },
    });
    for (const value of [
      { recipient: { email: "private-literal" } },
      [{ recipients: [[{ phoneHash: "private-literal" }]] }],
      { choices: [{ profile_id: 0 }] },
    ]) {
      const result = variable(value);
      assert.equal(result.issues[0]?.code, "private_literal");
      assert.equal(result.digest, null);
      assert.doesNotMatch(JSON.stringify(result), /private-literal/);
    }
    assert.equal(variable({ choices: [{ email_subscribed: true }] }).valid, true);
  });

  it("round-trips definitions without workspace bindings or runtime version IDs", () => {
    for (const input of [list, segment, journey]) {
      const result = validateConnectionsAsset(input);
      assert.equal(result.valid, true);
      const json = JSON.stringify(result.normalized);
      assert.doesNotMatch(json, /workspaceId|journeyId|versionId|versionNum|observedStatus/);
      assert.match(result.digest, /^[a-f\d]{64}$/);
      assert.deepEqual(validateConnectionsAsset(JSON.parse(json)), result);
    }
    const normalized = { schemaVersion: "archway.list/1", list: { name: "Early access", description: null } };
    assert.deepEqual(validateConnectionsAsset(list).normalized, normalized);
    const canonical = '{"list":{"description":null,"name":"Early access"},"schemaVersion":"archway.list/1"}';
    assert.equal(validateConnectionsAsset(list).digest, createHash("sha256").update(canonical).digest("hex"));
    assert.notEqual(validateConnectionsAsset(list).digest,
      validateConnectionsAsset({ ...list, list: { ...list.list, description: "Invite only" } }).digest);
  });

  it("ignores object key order and bound IDs without losing authored settings", () => {
    const ir = Object.fromEntries(Object.entries(segment.segment.ir).reverse());
    const rebound = { ...segment, segment: { ...segment.segment, ir: { ...ir, workspaceId: "another" } } };
    assert.deepEqual(validateConnectionsAsset(rebound), validateConnectionsAsset(segment));
    assert.notEqual(validateConnectionsAsset({ ...segment, segment: { ...segment.segment, holdoutPct: 25 } }).digest,
      validateConnectionsAsset(segment).digest);
    const changed = { ...journey, journey: { name, graph: { ...graph, versionNum: 44, journeyId: "different" } } };
    assert.deepEqual(validateConnectionsAsset(changed), validateConnectionsAsset(journey));
  });

  it("requires one correctly versioned definition and excludes status and membership", () => {
    for (const input of [
      { ...list, schemaVersion: "archway.list/2" },
      { ...list, schemaVersion: segment.schemaVersion },
      { ...list, segment: segment.segment },
      { ...list, list: { ...list.list, members: ["member"] } },
      { ...journey, journey: { name, graph, observedStatus: "active" } },
      { ...segment, segment: { ...segment.segment, holdoutPct: 51 } },
    ]) {
      assert.equal(ConnectionsAssetSchema.safeParse(input).success, false);
      assert.equal(validateConnectionsAsset(input).valid, false);
    }
  });

  it("rejects forbidden keys, non-JSON data, secrets and unsafe webhook URLs before digesting", () => {
    const withGraph = (value: object) => ({ ...journey, journey: { name, graph: { ...graph, ...value } } });
    const webhook = (url: string) => withGraph({ nodes: [{ id: "hook", type: "webhook", url, next: null }] });
    let deep: object = {};
    for (let i = 0; i < 40; i++) deep = { nested: deep };
    for (const input of [
      withGraph({ data: JSON.parse('{"__proto__":{"x":true}}') }),
      withGraph({ nested: { constructor: {} } }),
      withGraph({ nested: { access_token: "sensitive-value" } }),
      withGraph({ nested: { credentials: "sensitive-value" } }),
      withGraph({ nodes: [{ type: "set_variable", key: "password", value: "sensitive-value" }] }),
      withGraph({ deep }),
      withGraph({ value: 42n }),
      withGraph({ value: Infinity }),
      { ...list, list: { name: "invalid\u0000" } },
      { ...list, list: { name: "Beta", description: "sk_live_" + "x".repeat(16) } },
      webhook("https://actor:sensitive-value@hooks.example.test/"),
      webhook("https://hooks.example.test/path?api_key=sensitive-value"),
      webhook("https://hooks.example.test/path?auth=sensitive-value"),
      webhook("https://127.0.0.1/"),
    ]) {
      const result = validateConnectionsAsset(input);
      assert.equal(result.valid, false);
      assert.equal(result.normalized, null);
      assert.equal(result.digest, null);
      assert.doesNotMatch(JSON.stringify(result.issues), /sensitive-value/);
    }
  });
});

it("rejects personal literal predicates in portable files, including nested conditions and event filters", () => {
  for (const condition of [
    { kind: "property", property: "profile_id", op: "in", value: ["local"] },
    { kind: "trait", trait: "customer_id", op: "eq", value: "local" },
    { kind: "relation", where: { kind: "property", property: "email", op: "eq", value: "local" } },
    { kind: "event", propertyFilters: [{ key: "phone_hash", op: "eq", value: "local" }] },
  ]) {
    const ir = { root: { kind: "group", children: [condition] } };
    const result = validateConnectionsAsset({ schemaVersion: "archway.segment/1", segment: { name: "Local", ir } });
    assert.equal(result.valid, false);
    assert.ok(!JSON.stringify(result.issues).includes("local"));
  }
});

it("blocks keyed personal and credential values in journey branches, variables and segment filters", () => {
  const asset = (node: object) => validateConnectionsAsset({
    schemaVersion: "archway.journey/1", journey: { name: "Welcome", graph: { nodes: [node] } },
  });
  const branch = (field: string, op: string, value?: unknown) => asset({
    type: "conditional_split", branches: [{ field, op, value }],
  });
  for (const field of ["profile.id", "profile.userId", "profile.phone_number", "profile.emailHash", "context_vars.api_key"]) {
    const result = branch(field, "eq", "private-literal");
    assert.equal(result.valid, false);
    assert.equal(result.digest, null);
    assert.doesNotMatch(JSON.stringify(result.issues), /private-literal/);
    assert.equal(branch(field, "exists").valid, true);
  }
  assert.equal(branch("profile.email_subscribed", "eq", true).valid, true);
  assert.equal(asset({ type: "set_variable", key: "anonymousId", value: "private-literal" }).valid, false);
  const filtered = { kind: "event", propertyFilters: [{ key: "write_key", op: "eq", value: "private-literal" }] };
  const segment = (root: object) => ({ name: "Trial", ir: { root } });
  assert.equal(validateConnectionsAsset({ schemaVersion: "archway.segment/1", segment: segment(filtered) }).valid, false);
  const present = segment({ kind: "property", property: "email", op: "exists" });
  assert.equal(validateConnectionsAsset({ schemaVersion: "archway.segment/1", segment: present }).valid, true);
  const legacy = segment({ kind: "property", property: "customer_id", op: "eq", value: "legacy" });
  assert.equal(validateConnectionsConfig({
    schemaVersion: CONNECTIONS_CONFIG_SCHEMA_VERSION, cdp: { audiences: [legacy] },
  }).valid, true);
});

describe("Estate archway.connections.config.v1 engine, overlays, adapters, diff & JSON Schema", () => {
  function sampleV1(): ConnectionsConfigV1Input {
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
        ],
        destinations: [
          {
            type: "webhook",
            name: "Orders Webhook",
            enabled: true,
            config: { url: "https://hooks.northwind-example.test/events" },
            eventFilter: { include: ["purchase"] },
            consentCategory: "analytics",
            testMode: true,
            credentialRef: { $secretRef: "env:northwind_wh" },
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
              events: { purchase: { properties: { order_id: { type: "string", required: true } } } },
            },
          },
        ],
        retlSyncs: [
          {
            name: "VIP Profiles",
            enabled: false,
            driver: "postgres",
            connectionRef: { $secretRef: "env:warehouse_ro" },
            querySql: "SELECT user_id, email FROM analytics.vip_customers",
            primaryKeyColumn: "user_id",
            eventName: "identify",
            eventType: "identify",
            syncMode: "diff",
            removedEventName: "vip_exited",
            columnMapping: { user_id: "user_id", email: "email" },
            defaultConsentScope: "analytics",
            scheduleMinutes: 60,
          },
        ],
        linkDomain: {
          customDomain: "go.northwind-example.test",
          brandName: "Northwind",
          appleTeamId: "TEAM123456",
          appleBundleIds: ["com.northwind.app"],
          appleAppClipIds: [],
          applePaths: ["/l/*", "/go/*"],
          iosAppStoreUrl: "https://apps.apple.com/app/id123456789",
          androidPackageName: "com.northwind.app",
          androidSha256Fingerprints: ["AA:BB:CC:DD"],
          defaultFallbackUrl: "https://northwind-example.test",
        },
      },
    };
  }

  it("canonicalizes deterministically, rejects unknown keys, rejects raw secrets even inside $secretRef, and maps secret refs cleanly", async () => {
    const res = validateConnectionsConfigV1(sampleV1());
    assert.equal(res.valid, true, JSON.stringify(res.issues));
    assert.ok(res.canonical);
    assert.match(res.content_sha256!, /^[0-9a-f]{64}$/);
    assert.equal(res.revision, `sha256:${res.content_sha256}`);
    assert.equal(revisionForConnectionsConfigV1(res.canonical), res.revision);

    // Stale content_sha256 produces warning while re-computing canonical hash
    const stale = validateConnectionsConfigV1({ ...sampleV1(), content_sha256: "0".repeat(64) });
    assert.equal(stale.valid, true);
    assert.equal(stale.content_sha256, res.content_sha256);
    assert.ok(stale.warnings.some((w) => w.code === "stale_content_hash"));

    // Unknown top-level and resource keys are rejected strictly
    assert.equal(validateConnectionsConfigV1({ ...sampleV1(), unexpected: true }).valid, false);
    assert.equal(
      validateConnectionsConfigV1({ ...sampleV1(), resources: { ...sampleV1().resources, extraSection: [] } }).valid,
      false,
    );

    // Plain string credentialRef rejected in v1 (must use structured $secretRef)
    const plainRef = sampleV1();
    (plainRef.resources.destinations![0] as Record<string, unknown>).credentialRef = "northwind_wh";
    assert.equal(validateConnectionsConfigV1(plainRef).valid, false);

    // Raw secret smuggled INSIDE $secretRef rejected
    const syntheticLiveKey = ["sk", "live", "1234567890abcdef"].join("_");
    const secretInsideRef = sampleV1();
    secretInsideRef.resources.destinations![0]!.credentialRef = { $secretRef: `env:${syntheticLiveKey}` };
    const rSecretRef = validateConnectionsConfigV1(secretInsideRef);
    assert.equal(rSecretRef.valid, false);
    assert.ok(rSecretRef.issues.some((i) => i.code === "raw_secret_forbidden"));

    // Bidirectional DB ref mapping preserves EnvCredentialSource parity and non-env schemes
    assert.equal(secretRefToDbRef({ $secretRef: "env:northwind_wh" }), "northwind_wh");
    assert.deepEqual(dbRefToSecretRef("northwind_wh"), { $secretRef: "env:northwind_wh" });
    assert.equal(secretRefToDbRef({ $secretRef: "custody:northwind/prod" }), "custody:northwind/prod");
    assert.deepEqual(dbRefToSecretRef("custody:northwind/prod"), { $secretRef: "custody:northwind/prod" });
    assert.equal(secretRefToDbRef(null), null);
    assert.equal(dbRefToSecretRef(null), null);

    // EnvCredentialSource works seamlessly with both slug and env:<slug>
    const creds = new EnvCredentialSource({ CONNECTIONS_NORTHWIND_WH_WEBHOOK_SIGNING_SECRET: "ok-val" }, { requireRef: true, singleWorkspaceId: "w" });
    assert.equal((await creds.get({ workspaceId: "w", destinationId: "d", type: "webhook", ref: "northwind_wh", keys: ["signing_secret"] })).signing_secret, "ok-val");
    assert.equal((await creds.get({ workspaceId: "w", destinationId: "d", type: "webhook", ref: "env:northwind_wh", keys: ["signing_secret"] })).signing_secret, "ok-val");
  });

  it("adapts legacy archway.connections.config/1 bidirectionally with adapted_from metadata", () => {
    const legacyInput = sampleConfig();
    const adapted = validateConnectionsConfigV1(legacyInput);
    assert.equal(adapted.valid, true, JSON.stringify(adapted.issues));
    assert.equal(adapted.adapted_from, CONNECTIONS_CONFIG_SCHEMA_VERSION);
    assert.deepEqual(adapted.canonical?.resources.destinations?.[0]?.credentialRef, { $secretRef: "env:northwind_wh" });
    assert.deepEqual(adapted.canonical?.resources.retlSyncs?.[0]?.connectionRef, { $secretRef: "env:warehouse_ro" });

    const directAdapt = fromLegacyConnectionsConfig(legacyInput);
    assert.equal(directAdapt.content_sha256, adapted.content_sha256);

    const backToLegacy = toLegacyConnectionsConfig(adapted.canonical!);
    assert.equal(backToLegacy.schemaVersion, CONNECTIONS_CONFIG_SCHEMA_VERSION);
    assert.equal(backToLegacy.destinations[0]?.credentialRef, "northwind_wh");
    assert.equal(backToLegacy.retlSyncs[0]?.connectionRef, "warehouse_ro");
    assert.equal(computeConnectionsConfigDigest(backToLegacy), validateConnectionsConfig(legacyInput).digest);
  });

  it("merges overlays with keyed array upserts, atomic $secretRef replacement, and prototype-key guards", () => {
    const base = validateConnectionsConfigV1(sampleV1()).canonical!;
    const merged = mergeConnectionsConfigOverlay(base, {
      resources: {
        sources: [{ name: "Storefront Web", environment: "preview", rateLimitPerMinute: 300 }],
        destinations: [
          {
            name: "Orders Webhook",
            credentialRef: { $secretRef: "custody:staging/webhook" },
            config: { url: "https://staging.northwind-example.test/events" },
          },
        ],
        linkDomain: { customDomain: "go.staging.northwind-example.test" },
      },
    });
    const checked = validateConnectionsConfigV1(merged);
    assert.equal(checked.valid, true, JSON.stringify(checked.issues));
    assert.equal(checked.canonical?.resources.sources?.[0]?.environment, "preview");
    assert.equal(checked.canonical?.resources.sources?.[0]?.kind, "http");
    assert.deepEqual(checked.canonical?.resources.destinations?.[0]?.credentialRef, { $secretRef: "custody:staging/webhook" });
    assert.equal(checked.canonical?.resources.destinations?.[0]?.type, "webhook");
    assert.equal(checked.canonical?.resources.linkDomain?.customDomain, "go.staging.northwind-example.test");
    assert.equal(checked.canonical?.resources.linkDomain?.brandName, "Northwind");

    const pollutedOverlay = JSON.parse('{"resources":{"linkDomain":{"__proto__":{"p":1}}}}');
    assert.throws(() => mergeConnectionsConfigOverlay(base, pollutedOverlay), ConnectionsConfigOverlayError);
  });

  it("preserves omitted sections on partial edits and classifies high-risk changes accurately", () => {
    const current = canonicalizeConnectionsConfigV1(sampleV1());
    const partialDesired = canonicalizeConnectionsConfigV1({
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
      resources: {
        destinations: [
          {
            ...current.resources.destinations![0]!,
            retryWindowHours: 48,
          },
        ],
      },
    });

    const partialPlan = diffConnectionsConfigV1(current, partialDesired, { prune: false });
    assert.equal(partialPlan.has_changes, true);
    assert.deepEqual(partialPlan.summary, { create: 0, update: 1, delete: 0, unchanged: 0 });
    assert.equal(partialPlan.risk.level, "low");
    assert.ok(partialPlan.unmanaged.includes("sources.Storefront Web"));
    assert.ok(partialPlan.unmanaged.includes("linkDomain.workspace"));

    // Effective post-apply preserves unmentioned sources/trackingPlans/retlSyncs/linkDomain
    const effective = buildEffectiveConnectionsConfigV1(current, partialDesired, false);
    assert.equal(effective.resources.sources?.length, 1);
    assert.equal(effective.resources.trackingPlans?.length, 1);
    assert.equal(effective.resources.destinations?.[0]?.retryWindowHours, 48);
    assert.equal(revisionForConnectionsConfigV1(effective), partialPlan.desired_revision);

    // Second diff after apply is empty
    const secondPlan = diffConnectionsConfigV1(effective, partialDesired, { prune: false });
    assert.equal(secondPlan.has_changes, false);
    assert.equal(secondPlan.risk.level, "none");
    assert.equal(secondPlan.current_revision, secondPlan.desired_revision);

    // High-risk checks: consent weakening, live destination enablement, tracking plan drop, customDomain change, prune delete
    const risky = structuredClone(sampleV1());
    risky.resources.sources![0]!.defaultConsentScope = "marketing";
    risky.resources.destinations![0]!.testMode = false;
    risky.resources.destinations![0]!.consentCategory = null;
    risky.resources.trackingPlans![0]!.enforcementMode = "drop";
    risky.resources.linkDomain!.customDomain = "links.northwind-example.test";
    const riskyPlan = diffConnectionsConfigV1(current, canonicalizeConnectionsConfigV1(risky));
    assert.equal(riskyPlan.risk.level, "high");
    assert.ok(riskyPlan.risk.reasons.some((r) => r.includes("defaultConsentScope")));
    assert.ok(riskyPlan.risk.reasons.some((r) => r.includes("consentCategory")));
    assert.ok(riskyPlan.risk.reasons.some((r) => r.includes("live non-testMode")));
    assert.ok(riskyPlan.risk.reasons.some((r) => r.includes('enforcementMode "drop"')));
    assert.ok(riskyPlan.risk.reasons.some((r) => r.includes("customDomain")));

    const staged = structuredClone(sampleV1());
    const stagedPlan = staged.resources.trackingPlans![0]!;
    stagedPlan.enforcementMode = "observe";
    stagedPlan.rules.versions = { v1: { allow_unlisted_events: true, events: {} } };
    stagedPlan.rules.sources = [{ name: "web", version: "v1", enforcement_mode: "drop" }];
    assert.equal(diffConnectionsConfigV1(current, canonicalizeConnectionsConfigV1(staged)).risk.level, "high");

    // Prune delete plan
    const prunePlan = diffConnectionsConfigV1(current, partialDesired, { prune: true });
    assert.equal(prunePlan.summary.delete, 4);
    assert.equal(prunePlan.risk.level, "high");
    assert.ok(prunePlan.risk.reasons.some((r) => r.includes("prune deletes 4")));
  });

  it("emits Draft 2020-12 JSON Schema and static MCP manifest", () => {
    const schema = getConnectionsConfigJsonSchema();
    assert.equal(schema.$schema, "https://json-schema.org/draft/2020-12/schema");
    assert.equal((schema.properties as Record<string, { const?: string }>).schema?.const, CONNECTIONS_CONFIG_V1_SCHEMA_ID);
    assert.equal(schema.additionalProperties, false);

    const manifest = buildConnectionsMcpManifest();
    assert.equal(manifest.schema, "archway.mcp.v1");
    assert.equal(manifest.server.configSchema, CONNECTIONS_CONFIG_V1_SCHEMA_ID);
    assert.ok(manifest.tools.some((t) => t.name === "connections_config_apply" && t.approvalRequired === true));
  });

  it("enforces security hardening: EnvCredentialSource scheme isolation, URI/key secret checks, prototype/depth bounds, duplicate overlay keys, and strict CDP IR/graph schemas", async () => {
    // P1-2: EnvCredentialSource must fail closed on non-env schemes and nested colons/paths
    const creds = new EnvCredentialSource(
      {
        CONNECTIONS_CUSTODY_PROD_WEBHOOK_SIGNING_SECRET: "wrong-fallback",
        CONNECTIONS_VAULT_FOO_WEBHOOK_SIGNING_SECRET: "wrong-fallback",
        CONNECTIONS_NORTHWIND_WH_WEBHOOK_SIGNING_SECRET: "good-val",
      },
      { requireRef: true, singleWorkspaceId: "w" },
    );
    for (const badRef of ["custody:prod", "vault:foo", "env:custody:prod", "env:northwind/wh", "env:bad.slug"]) {
      await assert.rejects(
        () => creds.get({ workspaceId: "w", destinationId: "d", type: "webhook", ref: badRef, keys: ["signing_secret"] }),
        MissingCredentials,
        `EnvCredentialSource must fail closed for ref "${badRef}"`,
      );
    }
    const okCreds = await creds.get({ workspaceId: "w", destinationId: "d", type: "webhook", ref: "env:northwind_wh", keys: ["signing_secret"] });
    assert.equal(okCreds.signing_secret, "good-val");

    // P1-2: validateConnectionsConfigV1 rejects nested colons / slashes inside env: refs
    for (const badEnvRef of ["env:custody:prod", "env:foo/bar", "env:bad.ref"]) {
      const badRefDoc = sampleV1();
      badRefDoc.resources.destinations![0]!.credentialRef = { $secretRef: badEnvRef };
      assert.equal(validateConnectionsConfigV1(badRefDoc).valid, false, `Should reject ${badEnvRef}`);
    }

    // P1-3: reject non-HTTP URI credentials, HTTP query secret params, token/credentials keys, and keyed trait filter literals
    const synthUserPass = ["usr", "pw998877"].join(":");
    for (const badUrl of [
      `postgres://${synthUserPass}@db.example.test:5432/analytics`,
      `clickhouse://${synthUserPass}@ch.example.test:8443/default`,
      `https://hooks.northwind-example.test/in?api_key=${["k", "998877"].join("_")}`,
      `https://hooks.northwind-example.test/in?token=${["t", "998877"].join("_")}`,
      `https://hooks.northwind-example.test/in?sig=${["s", "998877"].join("_")}`,
    ]) {
      const urlDoc = sampleV1();
      urlDoc.resources.destinations![0]!.config = { url: badUrl };
      const r = validateConnectionsConfigV1(urlDoc);
      assert.equal(r.valid, false, `Should reject credential URI ${badUrl}`);
      assert.ok(r.issues.some((i) => i.code === "raw_secret_forbidden"));
    }

    for (const forbiddenKey of ["token", "credentials"]) {
      const keyDoc = sampleV1();
      keyDoc.resources.destinations![0]!.config = { url: "https://hooks.northwind-example.test/in", [forbiddenKey]: "plain-val" };
      const r = validateConnectionsConfigV1(keyDoc);
      assert.equal(r.valid, false, `Should reject key ${forbiddenKey}`);
      assert.ok(r.issues.some((i) => i.code === "raw_secret_forbidden"));
    }

    const traitSecretDoc: ConnectionsConfigV1Input = {
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
      resources: {
        cdp: {
          computedTraits: [
            {
              key: "bad_trait",
              name: "Bad Trait",
              sourceKind: "events",
              eventName: "Order Completed",
              aggregation: "count",
              window: "30d",
              filterJson: {
                conditions: [{ field: "properties.api_key", op: "eq", value: "plain-secret-val" }],
              },
            },
          ],
        },
      },
    };
    const rTraitSecret = validateConnectionsConfigV1(traitSecretDoc);
    assert.equal(rTraitSecret.valid, false);
    assert.ok(rTraitSecret.issues.some((i) => i.code === "raw_secret_forbidden"));

    // P1-4: stableSortValue / canonicalJsonV1 rejects prototype keys and tree bounds catch depth > 32
    const protoObj = JSON.parse('{"__proto__":{"polluted":true},"a":1}');
    assert.throws(() => canonicalJsonV1(protoObj), ConnectionsConfigOverlayError);
    let deep: Record<string, unknown> = { leaf: 1 };
    for (let i = 0; i < 36; i++) deep = { nested: deep };
    const bounds = checkConnectionsConfigTreeBounds(deep, "config");
    assert.equal(bounds.ok, false);
    assert.equal(bounds.code, "config_too_deep");

    // P2-1: mergeConnectionsConfigOverlay rejects duplicate keys in overlay arrays
    const base = validateConnectionsConfigV1(sampleV1()).canonical!;
    assert.throws(
      () =>
        mergeConnectionsConfigOverlay(base, {
          resources: {
            sources: [
              { name: "Storefront Web", rateLimitPerMinute: 100 },
              { name: "Storefront Web", rateLimitPerMinute: 200 },
            ],
          },
        }),
      (err: unknown) => err instanceof ConnectionsConfigOverlayError && err.code === "duplicate_key",
    );

    // P2-6: strict unknown-key rejection on cdp.audiences[].ir and cdp.journeys[].graph
    const badAudienceIr = validateConnectionsConfigV1({
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
      resources: {
        cdp: {
          audiences: [
            {
              name: "VIP",
              ir: {
                version: "audience-ir/1",
                root: { kind: "property", property: "tier", op: "eq", value: "vip" },
                unexpectedIrKey: true,
              },
            },
          ],
        },
      },
    });
    assert.equal(badAudienceIr.valid, false);

    const badJourneyGraph = validateConnectionsConfigV1({
      schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
      schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
      resources: {
        cdp: {
          journeys: [
            {
              name: "Welcome",
              graph: {
                entryNodeId: "start",
                nodes: [{ id: "start", type: "exit" }],
                unexpectedGraphKey: true,
              },
            },
          ],
        },
      },
    });
    assert.equal(badJourneyGraph.valid, false);
  });
});

describe("secret values next to other text", () => {
  const part = (letter: string) => letter.repeat(12);
  const jwt = [`${["ey", "J"].join("")}${part("a")}`, part("b"), part("c")].join(".");
  const found = (text: string) => scanRawSecretsInText(text) !== null;
  const olderFinds = (text: string) => {
    try {
      assertNoRawSecretsInConfig({ list: { note: text } });
      return false;
    } catch (err) {
      assert.ok(err instanceof ConfigSecretRejectedError);
      return true;
    }
  };

  it("finds a signed token at the start, in the middle and after dots, and needs all three parts", () => {
    for (const text of [jwt, `see ${jwt} now`, `x.y.${jwt}`, `(${jwt})`]) {
      assert.equal(found(text), true);
      assert.equal(olderFinds(text), true);
    }
    for (const text of [jwt.split(".").slice(0, 2).join("."), `a${jwt}`]) {
      assert.equal(found(text), false);
      assert.equal(olderFinds(text), false);
    }
  });

  it("finds credentials in an address wherever they are, and leaves ordinary addresses alone", () => {
    const shop = "https://shop.example/";
    for (const text of [
      `see ${["https://user", "pass@shop.example"].join(":")},`,
      [`x${"1".repeat(40)}://user`, "pass@shop.example"].join(":"),
      `${shop}?a&b=1&a&to%6Ben=1`,
      `${shop}?a=1#x ${shop}?api_key=1`,
    ]) assert.equal(containsUriCredential(text), true, text);
    for (const text of [`${shop}?a&a&b=token`, `(${shop}path,,.;)`, "mailto:user@shop.example"]) {
      assert.equal(containsUriCredential(text), false, text);
    }
    assert.equal(olderFinds(`${shop}?a&b=1&a&to%6Ben=1`), true);
    assert.equal(olderFinds(`${shop}?a&a&b=token`), false);
  });

  it("ignores trailing dots of a host name only", () => {
    assert.equal(isBlockedHostname("localhost..."), true);
    assert.equal(isBlockedHostname("shop..example"), isBlockedHostname("shop..example."));
  });
});

describe("source and tracking-rule minute limits", () => {
  const source = (rateLimitPerMinute?: number) => ({ kind: "http", name: "web", ...(rateLimitPerMinute === undefined ? {} : { rateLimitPerMinute }) });
  const plan = (max_per_minute: number) => ({ name: "core", status: "active", enforcementMode: "observe", rules: { events: { purchase: { max_per_minute } } } });
  const legacy = (rate?: number, rule = 1) => validateConnectionsConfig({ schemaVersion: CONNECTIONS_CONFIG_SCHEMA_VERSION, sources: [source(rate)], trackingPlans: [plan(rule)] });
  const v1 = (rate?: number, rule = 1) => validateConnectionsConfigV1({ schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID, schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION, resources: { sources: [source(rate)], trackingPlans: [plan(rule)] } });

  it("defaults an omitted source limit to 60,000 per minute in both formats", () => {
    assert.equal(DEFAULT_SOURCE_RATE_LIMIT_PER_MINUTE, 60_000);
    assert.equal(legacy().normalized?.sources[0]?.rateLimitPerMinute, 60_000);
    assert.equal(v1().canonical?.resources.sources?.[0]?.rateLimitPerMinute, 60_000);
  });

  it("accepts limits up to 10,000,000 per minute and rejects zero, negative, fractional and larger values", () => {
    assert.equal(MAX_SOURCE_RATE_LIMIT_PER_MINUTE, 10_000_000);
    for (const value of [600_000, 10_000_000]) {
      assert.equal(legacy(value, value).valid, true, `legacy ${value}`);
      assert.equal(v1(value, value).valid, true, `v1 ${value}`);
    }
    for (const value of [0, -1, 1.5, 10_000_001]) {
      for (const result of [legacy(value), legacy(600, value), v1(value), v1(600, value)]) assert.equal(result.valid, false, `${value}`);
    }
  });

  it("publishes the same ceiling in the JSON Schema", () => {
    const defs = getConnectionsConfigJsonSchema().$defs as { Source: { properties: { rateLimitPerMinute: { maximum: number } } } };
    assert.equal(defs.Source.properties.rateLimitPerMinute.maximum, 10_000_000);
  });
});
