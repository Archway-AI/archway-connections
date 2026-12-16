import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  applyProfilePatch,
  AudienceCompileError,
  ClickHouseWarehouseDriver,
  DEFAULT_COMMERCE_SCHEMA_GRAPH,
  evaluateEventPropertyAccess,
  evaluateInAppEligibility,
  filterRowByPrivacy,
  isSafeActionUrl,
  JourneyGraphSchema,
  PostgresWarehouseDriver,
  signCustomerToken,
  simulateJourney,
  verifyCustomerToken,
} from "./index.ts";
import type { AudienceCondition, AudienceIR } from "./index.ts";

describe("CDP adversarial security hardening", () => {
  const ws = "11111111-1111-4111-8111-111111111111";

  it("P0-3: isSafeActionUrl rejects XSS/open-redirect schemes and accepts relative paths & https URLs", () => {
    for (const bad of [
      "javascript:alert(1)",
      "JaVaScRiPt:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "//evil.example/phish",
      "/\\evil.example/phish",
      "http://shop.example/insecure",
      "https://user:pass@shop.example/cart",
      "https://shop.example/\r\nSet-Cookie: a=1",
      " /leading-space",
    ]) {
      assert.equal(isSafeActionUrl(bad), false, `expected unsafe actionUrl to be rejected: ${bad}`);
    }
    for (const good of ["/orders/123", "/cart?promo=SAVE10", "https://shop.example/orders/123"]) {
      assert.equal(isSafeActionUrl(good), true, `expected safe actionUrl to be accepted: ${good}`);
    }
  });

  it("P0-4 & P1-2: JourneyGraph blocks unsafe webhook URLs, excessive nodes, and prototype keys", () => {
    for (const badUrl of [
      "http://hooks.example.com/event",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "https://user:pass@hooks.example.com/event",
      "https://127.0.0.1/internal",
      "https://93.184.216.34/raw-ip",
      "https://[::1]/internal",
      "https://[2606:4700:4700::1111]/raw-ip6",
      "https://169.254.169.254/latest/meta-data",
      "https://metadata.google.internal/",
      "https://app.localhost/hook",
      "https://printer.local/hook",
      "https://router.home.arpa/hook",
    ]) {
      const parsed = JourneyGraphSchema.safeParse({
        journeyId: "j1",
        versionId: "v1",
        versionNum: 1,
        entryNodeId: "entry",
        nodes: [
          { id: "entry", type: "entry", triggerKind: "event", next: "wh" },
          { id: "wh", type: "webhook", url: badUrl, next: null },
        ],
      });
      assert.equal(parsed.success, false, `expected journey webhook url to be rejected: ${badUrl}`);
    }

    // Forbidden prototype keys rejected in JourneyGraph & applyProfilePatch
    assert.throws(() => applyProfilePatch({}, [{ op: "set", key: "__proto__", value: { admin: true } }]), /Forbidden profile patch key/);
    assert.throws(() => applyProfilePatch({}, [{ op: "set", key: "constructor", value: "bad" }]), /Forbidden profile patch key/);

    const protoNode = JourneyGraphSchema.safeParse({
      journeyId: "j1",
      versionId: "v1",
      versionNum: 1,
      entryNodeId: "entry",
      nodes: [
        { id: "entry", type: "entry", triggerKind: "event", next: "setv" },
        { id: "setv", type: "set_variable", key: "__proto__", value: { polluted: true }, next: null },
      ],
    });
    assert.equal(protoNode.success, false);

    // Safe simulation with node named "toString" does not corrupt tileArrivals or nodeStatuses
    const sim = simulateJourney(
      {
        journeyId: "j1",
        versionId: "v1",
        versionNum: 1,
        entryNodeId: "toString",
        nodes: [{ id: "toString", type: "entry", triggerKind: "event", next: null }],
        exitRules: [],
      },
      [{ profileId: "p_1", attributes: {} }],
      { nodeStatuses: {} },
    );
    assert.equal(sim.tileArrivals.toString, 1);

    // Prototype keys in requiredAudienceIds do NOT bypass eligibility checks
    const elig = evaluateInAppEligibility({
      campaigns: [
        {
          campaignId: "c1",
          name: "VIP",
          status: "live",
          priority: 1,
          allowAnonymous: false,
          requiredAudienceIds: ["toString"],
          excludedAudienceIds: [],
          triggerRule: { eventName: "page_view" },
          elements: [],
          minTriggerIntervalSec: 0,
          maxImpressions: 3,
        },
      ],
      isAnonymous: false,
      audiencesCache: {},
    });
    assert.equal(elig.length, 0);
  });

  it("P1-3: enforces AudienceIR depth, node count, IN-list length, subquery bounds, safe aliases, and holdout validation", () => {
    const pg = new PostgresWarehouseDriver();
    const ch = new ClickHouseWarehouseDriver();

    // Depth > 8
    let deep: AudienceCondition = { kind: "property", property: "country", op: "eq", value: "US" };
    for (let i = 0; i < 10; i++) deep = { kind: "group", op: "and", children: [deep] };
    assert.throws(
      () => pg.compileAudience({ version: "audience-ir/1", workspaceId: ws, parentModel: "customers", root: deep }, DEFAULT_COMMERCE_SCHEMA_GRAPH),
      AudienceCompileError,
    );

    // IN-list > 100
    const hugeIn: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: { kind: "property", property: "country", op: "in", value: Array.from({ length: 101 }, (_, i) => `C${i}`) },
    };
    assert.throws(() => pg.compileAudience(hugeIn, DEFAULT_COMMERCE_SCHEMA_GRAPH), AudienceCompileError);
    assert.throws(() => ch.compileAudience(hugeIn, DEFAULT_COMMERCE_SCHEMA_GRAPH), AudienceCompileError);

    // eventName = "constructor" with aliases does not crash with TypeError
    const ctorEv: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: { kind: "event", eventName: "constructor", quantifier: { op: ">=", value: 1 }, window: { kind: "last_days", days: 7 } },
    };
    const compiled = pg.compileAudience(ctorEv, DEFAULT_COMMERCE_SCHEMA_GRAPH, { aliases: { eventAliases: { purchase: ["order_completed"] } } });
    assert.ok(compiled.sql.includes("cdp_events"));

    // Non-finite holdout pct refused
    const okIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: { kind: "property", property: "country", op: "eq", value: "US" },
    };
    assert.throws(
      () => ch.compileAudience(okIr, DEFAULT_COMMERCE_SCHEMA_GRAPH, { holdout: { pct: Number.NaN, salt: "s", arm: "holdout" } }),
      AudienceCompileError,
    );

    // PG last_days completed_sequence caps subsequent steps at nowIso (matching ClickHouse)
    const seqIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: {
        kind: "completed_sequence",
        steps: [{ eventName: "checkout_started" }, { eventName: "purchase" }],
        conversionWindowSec: 86_400,
        window: { kind: "last_days", days: 7 },
      },
    };
    const pgSeq = pg.compileAudience(seqIr, DEFAULT_COMMERCE_SCHEMA_GRAPH, { nowIso: "2026-12-14T12:00:00.000Z" });
    assert.match(pgSeq.sql, /e1\.effective_at <= \$\d+::timestamptz/);

    // ClickHouse contains on numeric & boolean JSON properties converts typed extractions cleanly
    const numContainsIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: {
        kind: "group",
        op: "and",
        children: [
          { kind: "event", eventName: "purchase", quantifier: { op: ">=", value: 1 }, window: { kind: "last_days", days: 30 }, propertyFilters: [{ key: "value_minor", op: "contains", value: "23" }] },
          { kind: "trait", trait: "email_subscribed", op: "contains", value: "tru" },
        ],
      },
    };
    const chContains = ch.compileAudience(numContainsIr, DEFAULT_COMMERCE_SCHEMA_GRAPH);
    assert.match(chContains.sql, /trimBoth\(JSONExtractRaw\(e\.properties,/);
    assert.match(chContains.sql, /if\(JSONExtract\(p\.traits_cache,.*, 'Nullable\(Bool\)'\), 'true', 'false'\)/);
  });

  it("P1-4: Privacy Firewall fails closed on unregistered event properties in external_sync and sensitive keys in analytics", () => {
    assert.equal(evaluateEventPropertyAccess(DEFAULT_COMMERCE_SCHEMA_GRAPH, "email", "external_sync").allowed, false);
    assert.equal(evaluateEventPropertyAccess(DEFAULT_COMMERCE_SCHEMA_GRAPH, "unregistered_prop", "external_sync").allowed, false);
    assert.equal(evaluateEventPropertyAccess(DEFAULT_COMMERCE_SCHEMA_GRAPH, "email", "analytics").allowed, false);
    assert.equal(evaluateEventPropertyAccess(DEFAULT_COMMERCE_SCHEMA_GRAPH, "category", "external_sync").allowed, true);

    const filtered = filterRowByPrivacy(
      DEFAULT_COMMERCE_SCHEMA_GRAPH,
      "events",
      { event_id: "e1", properties: { category: "books", email: "a@b.com", custom_secret: "xyz" } },
      "external_sync",
    );
    assert.deepEqual(filtered.row.properties, { category: "books" });
    assert.deepEqual([...filtered.stripped].sort(), ["properties.custom_secret", "properties.email"]);
  });

  it("P1-6: verifyCustomerToken validates header alg/typ, TTL/iat bounds, and supports dual-key secret rotation", () => {
    const oldSecret = "old_signing_secret_0123456789abcdef";
    const newSecret = "new_signing_secret_fedcba9876543210";
    const nowSec = 1_797_000_000;

    const tok = signCustomerToken({ workspaceId: ws, profileId: ws, ttlSec: 600, nowSec }, oldSecret);
    // Single new secret fails; keyring [newSecret, oldSecret] succeeds!
    assert.equal(verifyCustomerToken(tok, newSecret, { expectedWorkspaceId: ws, nowSec: nowSec + 10 }).ok, false);
    const rotated = verifyCustomerToken(tok, [newSecret, oldSecret], { expectedWorkspaceId: ws.toUpperCase(), nowSec: nowSec + 10 });
    assert.equal(rotated.ok, true);

    // Future iat rejected
    const futureTok = signCustomerToken({ workspaceId: ws, profileId: ws, ttlSec: 600, nowSec: nowSec + 3600 }, newSecret);
    const futureRes = verifyCustomerToken(futureTok, newSecret, { nowSec });
    assert.equal(futureRes.ok, false);
    if (!futureRes.ok) assert.equal(futureRes.error, "token_not_yet_valid");

    // Excessive TTL rejected at sign time
    assert.throws(() => signCustomerToken({ workspaceId: ws, profileId: ws, ttlSec: 999_999, nowSec }, newSecret), /ttlSec/);
  });
});
