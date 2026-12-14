import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseEvent } from "@archwayai/connections-spec";
import {
  applyInboxTransition,
  applyProfilePatch,
  CDP_JOURNEYS_INAPP_SQL,
  classifyPortabilityTier,
  ClickHouseWarehouseDriver,
  computeLineageImpact,
  DEFAULT_COMMERCE_SCHEMA_GRAPH,
  deterministicBucket,
  erasurePersonKeyForIdentity,
  erasureTombstoneHash,
  evaluateColumnAccess,
  evaluateInAppEligibility,
  extractNormalizedIdentities,
  filterRowByPrivacy,
  isErasedByTombstone,
  PostgresWarehouseDriver,
  resolveConsentState,
  signCustomerToken,
  simulateJourney,
  summarizeInboxMetadata,
  validateExternalSyncColumns,
  verifyCustomerToken,
} from "./index.ts";
import type { AudienceIR, InAppFeedMessage, JourneyGraph } from "./index.ts";

describe("5-level Privacy Firewall & 10-hop Lineage", () => {
  it("allows sync_blocked columns in internal personalization/analytics while blocking them on external ad/rETL syncs", () => {
    assert.equal(evaluateColumnAccess(DEFAULT_COMMERCE_SCHEMA_GRAPH, "customers", "child_name", "internal_personalization").allowed, true);
    assert.equal(evaluateColumnAccess(DEFAULT_COMMERCE_SCHEMA_GRAPH, "customers", "child_name", "analytics").allowed, true);
    const ext = evaluateColumnAccess(DEFAULT_COMMERCE_SCHEMA_GRAPH, "customers", "child_name", "external_sync");
    assert.equal(ext.allowed, false);
    assert.equal(ext.privacy, "sync_blocked");

    assert.equal(evaluateColumnAccess(DEFAULT_COMMERCE_SCHEMA_GRAPH, "customers", "email_hash", "external_sync").allowed, true);
    assert.equal(evaluateColumnAccess(DEFAULT_COMMERCE_SCHEMA_GRAPH, "customers", "email_hash", "analytics").allowed, false);
    assert.equal(evaluateColumnAccess(DEFAULT_COMMERCE_SCHEMA_GRAPH, "customers", "ssn_last4", "analytics").allowed, false);
    assert.equal(evaluateColumnAccess(DEFAULT_COMMERCE_SCHEMA_GRAPH, "customers", "ssn_last4", "external_sync").allowed, false);
    assert.equal(evaluateColumnAccess(DEFAULT_COMMERCE_SCHEMA_GRAPH, "catalog", "title", "external_sync").allowed, false);

    const filtered = filterRowByPrivacy(
      DEFAULT_COMMERCE_SCHEMA_GRAPH,
      "customers",
      { country: "US", child_name: "Leo", email_hash: "abc", ssn_last4: "9999", raw_email: "a@b.com" },
      "external_sync",
    );
    assert.deepEqual(filtered.row, { country: "US", email_hash: "abc" });
    assert.deepEqual([...filtered.stripped].sort(), ["child_name", "raw_email", "ssn_last4"]);

    const check = validateExternalSyncColumns(DEFAULT_COMMERCE_SCHEMA_GRAPH, "customers", ["country", "email_hash", "child_name"]);
    assert.equal(check.ok, false);
    assert.equal(check.violations.length, 1);
    assert.equal(check.violations[0]?.column, "child_name");
  });

  it("computes multi-hop downstream lineage impact including saved exclusion sets", () => {
    const report = computeLineageImpact(
      [
        { id: "col:ltv_minor", kind: "column", label: "customers.ltv_minor" },
        { id: "aud:vip", kind: "audience", label: "VIP Buyers" },
        { id: "excl:vip_protect", kind: "exclusion_set", label: "VIP Frequency Protection" },
        { id: "cmp:bfcm", kind: "campaign", label: "BFCM Promo" },
      ],
      [
        { fromId: "col:ltv_minor", toId: "aud:vip", relation: "referenced_by" },
        { fromId: "aud:vip", toId: "excl:vip_protect", relation: "excluded_by" },
        { fromId: "excl:vip_protect", toId: "cmp:bfcm", relation: "applied_to" },
      ],
      "col:ltv_minor",
    );
    assert.equal(report.truncated, false);
    assert.deepEqual(report.impacted.map((i) => `${i.node.id}@${i.depth}`), [
      "aud:vip@1",
      "excl:vip_protect@2",
      "cmp:bfcm@3",
    ]);
  });
});

describe("AudienceIR & Dual WarehouseDriver (Postgres 18 + ClickHouse)", () => {
  const ws = "11111111-1111-4111-8111-111111111111";

  it("auto-classifies portable shopify_core vs archway_cdp tiers", () => {
    const simple: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: {
        kind: "group",
        op: "and",
        children: [
          { kind: "property", property: "country", op: "eq", value: "US" },
          { kind: "property", property: "orders_count", op: "gte", value: 2 },
          { kind: "consent", channel: "email", purpose: "marketing", status: "subscribed" },
        ],
      },
    };
    assert.equal(classifyPortabilityTier(simple), "shopify_core");

    const advanced: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: {
        kind: "completed_sequence",
        steps: [
          { eventName: "checkout_started" },
          { eventName: "purchase", negated: true },
        ],
        conversionWindowSec: 86_400,
        window: { kind: "last_days", days: 30 },
      },
    };
    assert.equal(classifyPortabilityTier(advanced), "archway_cdp");
  });

  it("compiles rename-safe sequences, Priority Lists, holdouts, and privacy firewall across Postgres 18 and ClickHouse", () => {
    const ir: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: {
        kind: "group",
        op: "and",
        children: [
          { kind: "property", property: "country", op: "eq", value: "US" },
          {
            kind: "completed_sequence",
            steps: [
              { eventName: "checkout_started" },
              { eventName: "purchase", negated: true },
            ],
            conversionWindowSec: 86_400,
            window: { kind: "last_days", days: 120 },
          },
        ],
      },
    };
    const aliases = { eventAliases: { checkout_started: ["started_checkout_v0"] } };
    const opts = {
      aliases,
      excludeAudienceIds: ["aud_higher_priority"],
      holdout: { pct: 10, salt: "cmp_bfcm", arm: "treatment" as const },
      nowIso: "2026-12-11T12:00:00.000Z",
    };

    const pg = new PostgresWarehouseDriver().compileAudience(ir, DEFAULT_COMMERCE_SCHEMA_GRAPH, opts);
    assert.equal(pg.dialect, "postgres");
    assert.equal(pg.tier, "postgres_bounded");
    assert.ok(pg.sql.includes("sha256("));
    assert.ok(pg.sql.includes("NOT EXISTS"));
    assert.ok(pg.params.some((p) => Array.isArray(p) && p.includes("started_checkout_v0")));
    assert.equal(pg.guardrails.length, 1); // clamped 120d -> 90d

    const ch = new ClickHouseWarehouseDriver().compileAudience(ir, DEFAULT_COMMERCE_SCHEMA_GRAPH, opts);
    assert.equal(ch.dialect, "clickhouse");
    assert.equal(ch.tier, "clickhouse_native");
    assert.ok(ch.sql.includes("windowFunnel(86400000)"));
    assert.ok(ch.sql.includes("reinterpretAsUInt32(reverse(substring(SHA256("));
    assert.ok(ch.params.includes("started_checkout_v0"));
    assert.equal(ch.guardrails.length, 0);

    // Privacy Firewall blocks compiling sync_blocked column when targeting external_sync!
    const blockedIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: { kind: "property", property: "child_name", op: "exists" },
    };
    assert.throws(
      () => new PostgresWarehouseDriver().compileAudience(blockedIr, DEFAULT_COMMERCE_SCHEMA_GRAPH, { context: "external_sync" }),
      /sync_blocked/,
    );
    assert.doesNotThrow(
      () => new PostgresWarehouseDriver().compileAudience(blockedIr, DEFAULT_COMMERCE_SCHEMA_GRAPH, { context: "internal_personalization" }),
    );
  });
});

describe("Profiles, IDR, 10-op Patch, Consent Ledger & Tombstones", () => {
  it("normalizes identities in priority order, rejects poison IDs, applies 10-op patches, and honors tombstones", () => {
    const ids = extractNormalizedIdentities({
      customerId: "null",
      email: " Ada@Example.com ",
      phone: "+1 (555) 010-0100",
      instanceId: "cid_99",
    });
    assert.deepEqual(ids.map((i) => i.idType), ["email_hash", "phone_hash", "instance_id"]);
    assert.equal(ids[0]!.priority < ids[1]!.priority, true);

    const patched = applyProfilePatch({ visits: 2, tags: ["new"], best: 100 }, [
      { op: "setOnce", key: "visits", value: 99 },
      { op: "add", key: "visits", delta: 3 },
      { op: "prependOnce", key: "tags", value: "vip" },
      { op: "prependOnce", key: "tags", value: "vip" },
      { op: "append", key: "tags", value: "repeat" },
      { op: "remove", key: "tags", value: "new" },
      { op: "max", key: "best", value: 250 },
      { op: "min", key: "floor", value: 40 },
      { op: "set", key: "tier", value: "gold" },
    ]);
    assert.deepEqual(patched, { visits: 5, tags: ["vip", "repeat"], best: 250, floor: 40, tier: "gold" });

    const consent = resolveConsentState([
      { channel: "email", purpose: "marketing", status: "subscribed", effectiveAt: "2026-12-01T00:00:00Z" },
      { channel: "email", purpose: "marketing", status: "unsubscribed", effectiveAt: "2026-12-10T00:00:00Z" },
      { channel: "sms", purpose: "marketing", status: "subscribed", effectiveAt: "2026-12-05T00:00:00Z" },
    ]);
    assert.deepEqual(consent, { "email:marketing": "unsubscribed", "sms:marketing": "subscribed" });

    assert.equal(isErasedByTombstone(ids, new Set([ids[0]!.idValueNorm])), true);
    assert.equal(isErasedByTombstone(ids, new Set(["other_hash"])), false);
  });
});

describe("JourneyEngine 30-day Simulator & Deterministic Holdouts", () => {
  const abandonedCartJourney: JourneyGraph = {
    journeyId: "jrn_abandoned_cart",
    versionId: "jv_1",
    versionNum: 1,
    entryNodeId: "entry",
    exitRules: [{ eventName: "purchase", matchCorrelationKey: false, reason: "ordered" }],
    nodes: [
      { id: "entry", type: "entry", triggerKind: "event", eventName: "checkout_started", next: "wait_1h" },
      { id: "wait_1h", type: "time_delay", delaySec: 3600, next: "split_holdout" },
      {
        id: "split_holdout",
        type: "random_split",
        salt: "abandoned_v1",
        arms: [
          { key: "holdout", weightPct: 20, isHoldout: true, next: null },
          { key: "treatment", weightPct: 80, isHoldout: false, next: "coupon" },
        ],
      },
      { id: "coupon", type: "assign_coupon", poolId: "pool_save10", contextKey: "coupon_code", next: "email_1" },
      { id: "email_1", type: "send_message", channel: "email", templateVersionId: "tv_1", next: "inapp_1" },
      { id: "inapp_1", type: "send_message", channel: "in_app_feed", templateVersionId: "tv_card_1", next: null },
    ],
  };

  it("simulates exit rules during wait, manual review holds, consent skips, and deterministic holdout arms", () => {
    // Pick one deterministic treatment profile id and one holdout profile id.
    let treatmentId = "";
    let holdoutId = "";
    for (let i = 0; i < 200 && (!treatmentId || !holdoutId); i++) {
      const id = `prof_${i}`;
      const b = deterministicBucket("abandoned_v1", id);
      if (b < 2000 && !holdoutId) holdoutId = id;
      if (b >= 2000 && !treatmentId) treatmentId = id;
    }

    const report = simulateJourney(abandonedCartJourney, [
      {
        profileId: "prof_buyer",
        attributes: { tier: "gold" },
        consentEmailSubscribed: true,
        futureEvents: [{ eventName: "purchase", atOffsetSec: 1200 }],
      },
      { profileId: treatmentId, attributes: { tier: "silver" }, consentEmailSubscribed: true },
      { profileId: holdoutId, attributes: { tier: "silver" }, consentEmailSubscribed: true },
    ]);

    const buyer = report.profiles.find((p) => p.profileId === "prof_buyer")!;
    assert.equal(buyer.finalStatus, "exited");
    assert.equal(buyer.exitReason, "exit_event:purchase");
    assert.equal(buyer.messagesWouldSend.length, 0);

    const treated = report.profiles.find((p) => p.profileId === treatmentId)!;
    assert.equal(treated.finalStatus, "completed");
    assert.deepEqual(treated.messagesWouldSend.map((m) => m.channel), ["email", "in_app_feed"]);

    const held = report.profiles.find((p) => p.profileId === holdoutId)!;
    assert.equal(held.finalStatus, "completed");
    assert.equal(held.holdoutArms[0]?.isHoldout, true);
    assert.equal(held.messagesWouldSend.length, 0);

    // Per-node manual review status halts execution before sending.
    const manual = simulateJourney(abandonedCartJourney, [{ profileId: treatmentId, attributes: {}, consentEmailSubscribed: true }], {
      nodeStatuses: { email_1: "manual" },
    });
    assert.equal(manual.profiles[0]?.finalStatus, "awaiting_review");
    assert.equal(manual.profiles[0]?.messagesWouldSend.length, 0);
  });
});

describe("Signed Customer Tokens, Triggered In-App Eligibility & Bell Inbox Feed", () => {
  const secret = "test-signing-secret-at-least-32-chars";

  it("mints and verifies HMAC customer tokens and fails closed on missing, forged, expired, or wrong-workspace tokens", () => {
    const token = signCustomerToken({ workspaceId: "ws_a", profileId: "prof_1", ttlSec: 300, nowSec: 1000 }, secret);
    const ok = verifyCustomerToken(token, secret, { expectedWorkspaceId: "ws_a", nowSec: 1100 });
    assert.equal(ok.ok, true);
    if (ok.ok) assert.equal(ok.claims.profileId, "prof_1");

    const wrongWs = verifyCustomerToken(token, secret, { expectedWorkspaceId: "ws_b", nowSec: 1100 });
    assert.deepEqual(wrongWs, { ok: false, status: 403, error: "workspace_mismatch" });

    const expired = verifyCustomerToken(token, secret, { expectedWorkspaceId: "ws_a", nowSec: 1400 });
    assert.deepEqual(expired, { ok: false, status: 401, error: "token_expired" });

    const forged = verifyCustomerToken(`${token.slice(0, -4)}xxxx`, secret, { expectedWorkspaceId: "ws_a", nowSec: 1100 });
    assert.deepEqual(forged, { ok: false, status: 401, error: "invalid_signature" });

    assert.deepEqual(verifyCustomerToken(undefined, secret), { ok: false, status: 401, error: "missing_customer_token" });
  });

  it("evaluates anonymous vs known Triggered In-App eligibility and emits canonical archway.event.v1 inbox events", () => {
    const eligibleAnon = evaluateInAppEligibility({
      isAnonymous: true,
      nowIso: "2026-12-11T12:00:00Z",
      campaigns: [
        {
          campaignId: "c_vip",
          name: "VIP Only",
          status: "live",
          priority: 10,
          allowAnonymous: false,
          requiredAudienceIds: ["aud_vip"],
          excludedAudienceIds: [],
          triggerRule: { eventName: "page_view" },
          elements: [],
          minTriggerIntervalSec: 3600,
          maxImpressions: 3,
        },
        {
          campaignId: "c_welcome",
          name: "Welcome 10%",
          status: "live",
          priority: 20,
          allowAnonymous: true,
          requiredAudienceIds: [],
          excludedAudienceIds: [],
          triggerRule: { eventName: "page_view", delaySec: 5 },
          elements: [{ type: "heading", text: "10% off" }],
          minTriggerIntervalSec: 86_400,
          maxImpressions: 2,
        },
      ],
    });
    assert.deepEqual(eligibleAnon.map((c) => c.campaignId), ["c_welcome"]);

    const msg: InAppFeedMessage = {
      workspaceId: "ws_a",
      messageId: "msg_1",
      profileId: "prof_1",
      feedId: "default",
      sourceModule: "campaigns",
      campaignId: "cmp_1",
      journeyRunId: null,
      payload: { title: "Your cart is waiting" },
      actionUrl: "https://shop.example/cart",
      priority: 50,
      deliveryStatus: "delivered",
      expiresAt: null,
      seenAt: null,
      readAt: null,
      interactedAt: null,
      archivedAt: null,
      retractedAt: null,
      createdAt: "2026-12-11T12:00:00Z",
    };
    assert.deepEqual(summarizeInboxMetadata([msg], "2026-12-11T12:01:00Z"), {
      total_count: 1,
      unread_count: 1,
      unseen_count: 1,
    });

    const t1 = applyInboxTransition(msg, "seen", "2026-12-11T12:01:00.000Z");
    const t2 = applyInboxTransition(t1.message, "read", "2026-12-11T12:02:00.000Z");
    const t3 = applyInboxTransition(t2.message, "interacted", "2026-12-11T12:03:00.000Z");
    const t4 = applyInboxTransition(t3.message, "archive", "2026-12-11T12:04:00.000Z");

    assert.deepEqual(summarizeInboxMetadata([t2.message], "2026-12-11T12:02:30Z"), {
      total_count: 1,
      unread_count: 0,
      unseen_count: 0,
    });
    assert.deepEqual(summarizeInboxMetadata([t4.message], "2026-12-11T12:04:30Z"), {
      total_count: 0,
      unread_count: 0,
      unseen_count: 0,
    });

    assert.equal(t1.changed, true);
    assert.equal(t2.changed, true);
    assert.equal(t3.changed, true);
    assert.equal(t4.changed, true);

    // Repeating an already-applied transition is an idempotent no-op (zero duplicate events!).
    const t1Repeat = applyInboxTransition(t1.message, "seen", "2026-12-11T12:05:00.000Z");
    assert.equal(t1Repeat.changed, false);
    assert.equal(t1Repeat.event, null);

    // Queued and explicitly expired messages are excluded from live inbox metadata counts.
    assert.deepEqual(
      summarizeInboxMetadata(
        [
          { ...msg, deliveryStatus: "queued" },
          { ...msg, messageId: "msg_exp", deliveryStatus: "expired" },
          msg,
        ],
        "2026-12-11T12:01:00Z",
      ),
      { total_count: 1, unread_count: 1, unseen_count: 1 },
    );

    // Every emitted inbox event parses cleanly through @archwayai/connections-spec EventEnvelope!
    for (const ev of [t1.event, t2.event, t3.event, t4.event]) {
      assert.ok(ev !== null);
      const parsed = parseEvent(ev);
      assert.ok(parsed.ok, JSON.stringify(!parsed.ok && parsed.issues));
    }
    assert.deepEqual(
      [t1.event?.event_name, t2.event?.event_name, t3.event?.event_name, t4.event?.event_name],
      ["message_impression", "message_opened", "message_clicked", "message_dismissed"],
    );
    assert.ok(CDP_JOURNEYS_INAPP_SQL.includes("CREATE TABLE IF NOT EXISTS in_app_messages"));
    assert.ok(CDP_JOURNEYS_INAPP_SQL.includes("CREATE TABLE IF NOT EXISTS cdp_events"));
    assert.ok(CDP_JOURNEYS_INAPP_SQL.includes("CREATE TABLE IF NOT EXISTS commerce_orders"));
  });

  it("enforces secret checks, physical profile_id, trait/event privacy, CH parity, holdout 0%, LIKE escape, and graph validation", () => {
    // 1. Empty/short signing secret fails closed on verification.
    assert.equal(verifyCustomerToken("a.b.c", "").ok, false);
    assert.equal(verifyCustomerToken("a.b.c", "short").ok, false);

    const pg = new PostgresWarehouseDriver();
    const ch = new ClickHouseWarehouseDriver();
    const ws = "11111111-1111-4111-8111-111111111111";

    // 2. Physical profile_id column (not attributes JSON) in both PG and CH.
    const pidIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: { kind: "property", property: "profile_id", op: "eq", value: "22222222-2222-4222-8222-222222222222" },
    };
    const pgPid = pg.compileAudience(pidIr, DEFAULT_COMMERCE_SCHEMA_GRAPH);
    const chPid = ch.compileAudience(pidIr, DEFAULT_COMMERCE_SCHEMA_GRAPH);
    assert.ok(pgPid.sql.includes("p.profile_id::text ="));
    assert.ok(!pgPid.sql.includes("p.attributes ->>"));
    assert.ok(chPid.sql.includes("toString(p.profile_id) ="));
    assert.ok(!chPid.sql.includes("JSONExtractString(p.attributes"));

    // 3. Trait privacy firewall blocks unregistered and sync_blocked traits in both PG and CH.
    const blockedTraitIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: { kind: "trait", trait: "child_birthday_month", op: "eq", value: "June" },
    };
    assert.throws(() => pg.compileAudience(blockedTraitIr, DEFAULT_COMMERCE_SCHEMA_GRAPH, { context: "external_sync" }), /blocked from external syncs/i);
    assert.throws(() => ch.compileAudience(blockedTraitIr, DEFAULT_COMMERCE_SCHEMA_GRAPH, { context: "external_sync" }), /blocked from external syncs/i);
    assert.throws(
      () => pg.compileAudience({ version: "audience-ir/1", workspaceId: ws, parentModel: "customers", root: { kind: "trait", trait: "unregistered_secret", op: "exists" } }, DEFAULT_COMMERCE_SCHEMA_GRAPH),
      /not registered/i,
    );

    // 4. Event property privacy firewall blocks sensitive event properties & blocked events.properties column.
    const blockedEvPropIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: {
        kind: "event",
        eventName: "purchase",
        quantifier: { op: ">=", value: 1 },
        window: { kind: "last_days", days: 30 },
        propertyFilters: [{ key: "child_name", op: "exists" }],
      },
    };
    assert.throws(() => pg.compileAudience(blockedEvPropIr, DEFAULT_COMMERCE_SCHEMA_GRAPH, { context: "external_sync" }), /blocked from external syncs/i);
    assert.throws(() => ch.compileAudience(blockedEvPropIr, DEFAULT_COMMERCE_SCHEMA_GRAPH, { context: "external_sync" }), /blocked from external syncs/i);

    // 5. Holdout pct=0 with arm="holdout" compiles to empty arm (FALSE / 0), never full audience.
    const pgH0 = pg.compileAudience(pidIr, DEFAULT_COMMERCE_SCHEMA_GRAPH, { holdout: { pct: 0, salt: "s", arm: "holdout" } });
    const chH0 = ch.compileAudience(pidIr, DEFAULT_COMMERCE_SCHEMA_GRAPH, { holdout: { pct: 0, salt: "s", arm: "holdout" } });
    assert.ok(pgH0.sql.includes("AND FALSE"));
    assert.ok(chH0.sql.includes("AND 0"));

    // 6. PG LIKE escaping for `%` and `_` in `contains`.
    const likeIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: { kind: "property", property: "tier", op: "contains", value: "50%_off" },
    };
    const pgLike = pg.compileAudience(likeIr, DEFAULT_COMMERCE_SCHEMA_GRAPH);
    assert.ok(pgLike.sql.includes("ESCAPE '\\'"));
    assert.ok(pgLike.params.includes("%50\\%\\_off%"));

    // 7. ClickHouse full parity: trait gte, relation.where, event propertyFilters + zero-count, per-purpose consent, correlated sequence negation.
    const chParityIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: {
        kind: "group",
        op: "and",
        children: [
          { kind: "trait", trait: "vip_score", op: "gte", value: 10 },
          { kind: "relation", relation: "orders", quantifier: { op: "at_least", count: 1 }, where: { kind: "property", property: "status", op: "eq", value: "paid" } },
          { kind: "event", eventName: "purchase", quantifier: { op: "=", value: 0 }, window: { kind: "last_days", days: 30 }, propertyFilters: [{ key: "category", op: "eq", value: "shoes" }] },
          { kind: "consent", channel: "email", status: "subscribed" },
          { kind: "completed_sequence", steps: [{ eventName: "checkout_started" }, { eventName: "purchase", negated: true }], conversionWindowSec: 86_400, window: { kind: "last_days", days: 30 } },
        ],
      },
    };
    const chParity = ch.compileAudience(chParityIr, DEFAULT_COMMERCE_SCHEMA_GRAPH);
    assert.ok(chParity.sql.includes("JSONExtract(p.traits_cache,") && chParity.sql.includes("'Nullable(Float64)'") && chParity.sql.includes(">= 10"));
    assert.ok(chParity.sql.includes("r1.status ="));
    assert.ok(chParity.sql.includes("(SELECT count() FROM cdp_events e FINAL") && chParity.sql.includes("JSONExtract(e.properties,") && chParity.sql.includes(") = 0"));
    assert.ok(chParity.sql.includes("GROUP BY c.profile_id, c.purpose"));
    assert.ok(chParity.sql.includes("arrayExists(e0 -> NOT arrayExists(e1 -> e1.2 >= e0.2 AND e1.2 <= e0.2 + 86400000, s1), s0)"));

    // 8. Journey graph validation rejects duplicate node IDs, dangling targets, and flags step_limit_exceeded on cycles.
    assert.throws(
      () =>
        simulateJourney(
          {
            journeyId: "j1",
            versionId: "v1",
            versionNum: 1,
            entryNodeId: "entry",
            exitRules: [],
            nodes: [
              { id: "entry", type: "entry", triggerKind: "event", next: "missing_node" },
            ],
          },
          [{ profileId: "p1", attributes: {} }],
        ),
      /missing target node/i,
    );
    const cyc = simulateJourney(
      {
        journeyId: "j2",
        versionId: "v2",
        versionNum: 1,
        entryNodeId: "entry",
        exitRules: [],
        nodes: [
          { id: "entry", type: "entry", triggerKind: "event", next: "loop" },
          { id: "loop", type: "path_join", next: "loop" },
        ],
      },
      [{ profileId: "p1", attributes: {} }],
    );
    assert.equal(cyc.profiles[0]?.finalStatus, "step_limit_exceeded");
  });

  it("enforces nested event privacy, server tombstone hashes, unsupported parentModel, CH nullable/bool/between/bound-chain, distinct event_id, split weights, and correlated simulation exits", () => {
    const pg = new PostgresWarehouseDriver();
    const ch = new ClickHouseWarehouseDriver();
    const ws = "11111111-1111-4111-8111-111111111111";

    // 1. Nested events.properties filtered via evaluateEventPropertyAccess (object AND JSON string).
    const evFiltered = filterRowByPrivacy(
      DEFAULT_COMMERCE_SCHEMA_GRAPH,
      "events",
      {
        event_id: "ev_1",
        event_name: "purchase",
        properties: { category: "shoes", child_name: "Leo", raw_email: "ada@example.com" },
      },
      "external_sync",
    );
    assert.deepEqual(evFiltered.row.properties, { category: "shoes" });
    assert.deepEqual([...evFiltered.stripped].sort(), ["properties.child_name", "properties.raw_email"]);

    const evStrFiltered = filterRowByPrivacy(
      DEFAULT_COMMERCE_SCHEMA_GRAPH,
      "events",
      {
        event_id: "ev_2",
        properties: JSON.stringify({ category: "boots", child_name: "Mia" }),
      },
      "external_sync",
    );
    assert.equal(evStrFiltered.row.properties, JSON.stringify({ category: "boots" }));
    assert.deepEqual(evStrFiltered.stripped, ["properties.child_name"]);

    // 2. isErasedByTombstone matches server's `sha256("erasure:" + personKey)` format (`em:`, `ph:`, `uid:`, `iid:`).
    const ids = extractNormalizedIdentities({
      customerId: "cust_42",
      email: "Ada@Example.com",
      phone: "+15550100100",
      instanceId: "cid_99",
    });
    const emailId = ids.find((i) => i.idType === "email_hash")!;
    const custId = ids.find((i) => i.idType === "customer_id")!;
    assert.equal(erasurePersonKeyForIdentity(emailId), `em:${emailId.idValueNorm}`);
    assert.equal(erasurePersonKeyForIdentity(custId), "uid:cust_42");
    assert.equal(isErasedByTombstone(ids, new Set([erasureTombstoneHash(`em:${emailId.idValueNorm}`)])), true);
    assert.equal(isErasedByTombstone(ids, new Set([erasureTombstoneHash("uid:cust_42")])), true);
    assert.equal(isErasedByTombstone(ids, new Set([erasureTombstoneHash("uid:someone_else")])), false);

    // 3. Reject unsupported parentModel (`orders`) in both PG and CH instead of emitting invalid `p.order_id` against `cdp_profiles`.
    const ordersParentIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "orders",
      root: { kind: "property", property: "order_id", op: "exists" },
    };
    assert.throws(() => pg.compileAudience(ordersParentIr, DEFAULT_COMMERCE_SCHEMA_GRAPH), /unsupported parentModel/i);
    assert.throws(() => ch.compileAudience(ordersParentIr, DEFAULT_COMMERCE_SCHEMA_GRAPH), /unsupported parentModel/i);

    // 4. Boolean trait extraction uses Nullable(Bool) in CH and ::boolean in PG, and null/missing JSON returns SQL NULL for 3-valued NOT (...) parity.
    const boolAndNegIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: {
        kind: "group",
        op: "and",
        children: [
          { kind: "trait", trait: "email_subscribed", op: "eq", value: true },
          {
            kind: "group",
            op: "and",
            negated: true,
            children: [{ kind: "property", property: "orders_count", op: "eq", value: 0 }],
          },
          { kind: "property", property: "tier", op: "exists" },
        ],
      },
    };
    const chBool = ch.compileAudience(boolAndNegIr, DEFAULT_COMMERCE_SCHEMA_GRAPH);
    assert.ok(chBool.sql.includes("JSONExtract(p.traits_cache,") && chBool.sql.includes("'Nullable(Bool)') = true"));
    assert.ok(chBool.sql.includes("CAST(NULL, 'Nullable(UInt8)')"));
    assert.ok(chBool.sql.includes("JSONType(p.attributes,") && chBool.sql.includes("!= 'Null'"));
    const pgBool = pg.compileAudience(boolAndNegIr, DEFAULT_COMMERCE_SCHEMA_GRAPH);
    assert.ok(pgBool.sql.includes("(p.traits_cache ->>") && pgBool.sql.includes("::boolean ="));

    // 5. Distinct event_id for `[purchase, purchase]` and bound chain + extended between scan window in CH.
    const dupSeqIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: {
        kind: "completed_sequence",
        steps: [
          { eventName: "purchase" },
          { eventName: "purchase" },
          { eventName: "refund", negated: true },
        ],
        conversionWindowSec: 3600,
        window: { kind: "between", startIso: "2026-12-11T10:00:00Z", endIso: "2026-12-11T11:00:00Z" },
      },
    };
    const pgDup = pg.compileAudience(dupSeqIr, DEFAULT_COMMERCE_SCHEMA_GRAPH);
    assert.ok(pgDup.sql.includes("e1.event_id <> e0.event_id"));
    const chDup = ch.compileAudience(dupSeqIr, DEFAULT_COMMERCE_SCHEMA_GRAPH);
    assert.ok(chDup.sql.includes("+ INTERVAL 3600 SECOND"));
    assert.ok(chDup.sql.includes("e1.1 != e0.1"));
    assert.ok(chDup.sql.includes("arrayExists(e0 -> arrayExists(e1 -> (e1.2 >= e0.2 AND e1.2 <= e0.2 + 3600000 AND e1.1 != e0.1 AND NOT arrayExists(e2 -> e2.2 >= e1.2 AND e2.2 <= e0.2 + 3600000, s2)), s1), s0)"));

    // 6. Reject random_split weights not totaling 100%.
    assert.throws(
      () =>
        simulateJourney(
          {
            journeyId: "j_bad_split",
            versionId: "v1",
            versionNum: 1,
            entryNodeId: "entry",
            exitRules: [],
            nodes: [
              { id: "entry", type: "entry", triggerKind: "event", next: "split" },
              {
                id: "split",
                type: "random_split",
                salt: "s",
                arms: [
                  { key: "a", weightPct: 30, isHoldout: false, next: null },
                  { key: "b", weightPct: 30, isHoldout: true, next: null },
                ],
              },
            ],
          },
          [{ profileId: "p1", attributes: {} }],
        ),
      /must total 100%/i,
    );

    // 7. simulateJourney honors matchCorrelationKey on exit rules.
    const corrGraph: JourneyGraph = {
      journeyId: "j_corr",
      versionId: "v1",
      versionNum: 1,
      entryNodeId: "entry",
      exitRules: [{ eventName: "purchase", matchCorrelationKey: true, reason: "cart_bought" }],
      nodes: [
        { id: "entry", type: "entry", triggerKind: "event", eventName: "checkout_started", next: "wait" },
        { id: "wait", type: "time_delay", delaySec: 3600, next: "send" },
        { id: "send", type: "send_message", channel: "email", templateVersionId: "tv_1", next: null },
      ],
    };
    const corrSim = simulateJourney(corrGraph, [
      {
        profileId: "p_other_cart",
        attributes: {},
        correlationKey: "cart_A",
        consentEmailSubscribed: true,
        futureEvents: [{ eventName: "purchase", atOffsetSec: 600, correlationKey: "cart_B" }],
      },
      {
        profileId: "p_same_cart",
        attributes: {},
        correlationKey: "cart_A",
        consentEmailSubscribed: true,
        futureEvents: [{ eventName: "purchase", atOffsetSec: 600, correlationKey: "cart_A" }],
      },
    ]);
    assert.equal(corrSim.profiles[0]?.finalStatus, "completed");
    assert.equal(corrSim.profiles[0]?.messagesWouldSend.length, 1);
    assert.equal(corrSim.profiles[1]?.finalStatus, "exited");
    assert.equal(corrSim.profiles[1]?.messagesWouldSend.length, 0);
  });

  it("enforces nested relation aliases, PG event property types, CH empty IN & typed ordered comparisons, and hold_until event consumption", () => {
    const pg = new PostgresWarehouseDriver();
    const ch = new ClickHouseWarehouseDriver();
    const ws = "11111111-1111-4111-8111-111111111111";

    // 1. Nested relation.where carries enclosing parent alias (`r1` -> `r2`) in both PG and CH.
    const nestedGraph = {
      ...DEFAULT_COMMERCE_SCHEMA_GRAPH,
      models: {
        ...DEFAULT_COMMERCE_SCHEMA_GRAPH.models,
        orders: {
          ...DEFAULT_COMMERCE_SCHEMA_GRAPH.models.orders!,
          relations: [
            { name: "order_items", targetModel: "order_items", foreignKey: "order_id", parentKey: "order_id", cardinality: "one_to_many" as const },
          ],
        },
        order_items: {
          name: "order_items",
          kind: "related" as const,
          tableName: "commerce_order_items",
          primaryKey: "item_id",
          columns: {
            item_id: { name: "item_id", valueType: "string" as const, privacy: "approved" as const },
            order_id: { name: "order_id", valueType: "string" as const, privacy: "approved" as const },
            sku: { name: "sku", valueType: "string" as const, privacy: "approved" as const },
          },
        },
      },
    };
    const nestedIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: {
        kind: "relation",
        relation: "orders",
        quantifier: { op: "at_least", count: 1 },
        where: {
          kind: "group",
          op: "and",
          children: [
            { kind: "property", property: "created_at", op: "gte", value: "2026-12-01T00:00:00Z" },
            {
              kind: "relation",
              relation: "order_items",
              quantifier: { op: "at_least", count: 1 },
              where: { kind: "property", property: "sku", op: "eq", value: "MUG-01" },
            },
          ],
        },
      },
    };
    const pgNested = pg.compileAudience(nestedIr, nestedGraph);
    assert.ok(pgNested.sql.includes("FROM commerce_orders r1 WHERE r1.workspace_id = p.workspace_id AND r1.profile_id = p.profile_id"));
    assert.ok(pgNested.sql.includes("FROM commerce_order_items r2 WHERE r2.workspace_id = r1.workspace_id AND r2.order_id = r1.order_id"));
    assert.ok(pgNested.sql.includes("r2.sku ="));
    const chNested = ch.compileAudience(nestedIr, nestedGraph);
    assert.ok(chNested.sql.includes("FROM commerce_orders r1 FINAL WHERE r1.workspace_id = p.workspace_id AND r1.profile_id = p.profile_id"));
    assert.ok(chNested.sql.includes("r1.created_at >= parseDateTime64BestEffort("));
    assert.ok(chNested.sql.includes("FROM commerce_order_items r2 FINAL WHERE r2.workspace_id = r1.workspace_id AND r2.order_id = r1.order_id"));
    assert.ok(chNested.sql.includes("r2.sku ="));

    // 2. PG event property filter uses registered integer type even when value is string `"100"`.
    const evTypedIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: {
        kind: "event",
        eventName: "purchase",
        quantifier: { op: ">=", value: 1 },
        window: { kind: "last_days", days: 30 },
        propertyFilters: [{ key: "value_minor", op: "gte", value: "100" }],
      },
    };
    const pgEvTyped = pg.compileAudience(evTypedIr, DEFAULT_COMMERCE_SCHEMA_GRAPH);
    assert.ok(pgEvTyped.sql.includes("(e.properties ->>") && pgEvTyped.sql.includes(")::numeric >="));
    assert.ok(pgEvTyped.params.includes(100));

    // 3. CH empty IN / NOT IN produces valid constant 0 / 1 (never `IN ()` / `NOT IN ()`), and string ordered filter compiles cleanly.
    const emptyInIr: AudienceIR = {
      version: "audience-ir/1",
      workspaceId: ws,
      parentModel: "customers",
      root: {
        kind: "group",
        op: "and",
        children: [
          { kind: "property", property: "country", op: "in", value: [] },
          { kind: "property", property: "tier", op: "not_in", value: [] },
          { kind: "property", property: "tier", op: "gte", value: "gold" },
        ],
      },
    };
    const chEmpty = ch.compileAudience(emptyInIr, DEFAULT_COMMERCE_SCHEMA_GRAPH);
    assert.ok(!chEmpty.sql.includes("IN ()"));
    assert.ok(chEmpty.sql.includes("(0) AND (1)"));

    // 4. Two consecutive hold_until nodes listening for the same event consume the matched event so a single click does NOT advance both!
    const doubleHoldGraph: JourneyGraph = {
      journeyId: "j_double_hold",
      versionId: "v1",
      versionNum: 1,
      entryNodeId: "entry",
      exitRules: [],
      nodes: [
        { id: "entry", type: "entry", triggerKind: "event", eventName: "signup", next: "hold1" },
        { id: "hold1", type: "hold_until", timeoutSec: 3600, timeoutNext: null, branches: [{ eventName: "click", next: "hold2" }] },
        { id: "hold2", type: "hold_until", timeoutSec: 3600, timeoutNext: null, branches: [{ eventName: "click", next: "send" }] },
        { id: "send", type: "send_message", channel: "email", templateVersionId: "tv_1", next: null },
      ],
    };
    const holdSim = simulateJourney(doubleHoldGraph, [
      {
        profileId: "p_one_click",
        attributes: {},
        consentEmailSubscribed: true,
        futureEvents: [{ eventName: "click", atOffsetSec: 100 }],
      },
      {
        profileId: "p_two_clicks",
        attributes: {},
        consentEmailSubscribed: true,
        futureEvents: [
          { eventName: "click", atOffsetSec: 100 },
          { eventName: "click", atOffsetSec: 200 },
        ],
      },
    ]);
    assert.equal(holdSim.profiles[0]?.messagesWouldSend.length, 0);
    assert.equal(holdSim.profiles[1]?.messagesWouldSend.length, 1);

    // 5. Round-4: Shared unsigned uint32be SHA-256 holdout vectors across JS, PG, and CH + canonical UUID tombstone matching.
    const vecA = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const vecB = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    assert.equal(deterministicBucket("cmp_bfcm", vecA), 7634);
    assert.equal(deterministicBucket("cmp_bfcm", vecB), 1986);
    const pgHold = pg.compileAudience(
      { version: "audience-ir/1", workspaceId: ws, parentModel: "customers", root: { kind: "property", property: "country", op: "eq", value: "US" } },
      DEFAULT_COMMERCE_SCHEMA_GRAPH,
      { holdout: { pct: 20, salt: "cmp_bfcm", arm: "holdout" } },
    );
    const chHold = ch.compileAudience(
      { version: "audience-ir/1", workspaceId: ws, parentModel: "customers", root: { kind: "property", property: "country", op: "eq", value: "US" } },
      DEFAULT_COMMERCE_SCHEMA_GRAPH,
      { holdout: { pct: 20, salt: "cmp_bfcm", arm: "holdout" } },
    );
    assert.ok(pgHold.sql.includes("::bit(64)::bigint % 10000"));
    assert.ok(chHold.sql.includes("reinterpretAsUInt32(reverse(substring(SHA256("));

    // Uppercase UUID customerId matches lowercase server `erasure:uid:<lower>` and `erasure:profile:<lower>` tombstones.
    const upperIds = extractNormalizedIdentities({ customerId: vecA.toUpperCase() });
    assert.equal(isErasedByTombstone(upperIds, new Set([erasureTombstoneHash(`uid:${vecA}`)])), true);
    assert.equal(isErasedByTombstone(upperIds, new Set([erasureTombstoneHash(`profile:${vecA}`)])), true);

    // 6. Registered string columns honor string type even when given a numeric literal (e.g. country eq 100 never emits ::numeric).
    const pgStrNum = pg.compileAudience(
      { version: "audience-ir/1", workspaceId: ws, parentModel: "customers", root: { kind: "property", property: "country", op: "eq", value: 100 } },
      DEFAULT_COMMERCE_SCHEMA_GRAPH,
    );
    assert.ok(!pgStrNum.sql.includes("::numeric"), "registered string column must never emit ::numeric cast");
    assert.ok(pgStrNum.params.includes("100"), "numeric literal for registered string column must be bound as string");
    const chStrNum = ch.compileAudience(
      { version: "audience-ir/1", workspaceId: ws, parentModel: "customers", root: { kind: "property", property: "country", op: "eq", value: 100 } },
      DEFAULT_COMMERCE_SCHEMA_GRAPH,
    );
    assert.ok(chStrNum.sql.includes("Nullable(String)"), "ClickHouse must extract registered string column as Nullable(String)");
    assert.ok(chStrNum.params.includes("100"));

    // 7. last_days event window enforces upper bound <= nowIso in both Postgres and ClickHouse so future-dated events cannot qualify.
    const futureIr = {
      version: "audience-ir/1" as const,
      workspaceId: ws,
      parentModel: "customers",
      root: {
        kind: "event" as const,
        eventName: "purchase",
        window: { kind: "last_days" as const, days: 30 },
        quantifier: { op: ">=" as const, value: 1 },
      },
    };
    const pgLastDays = pg.compileAudience(futureIr, DEFAULT_COMMERCE_SCHEMA_GRAPH, { nowIso: "2026-12-13T12:00:00.000Z" });
    const chLastDays = ch.compileAudience(futureIr, DEFAULT_COMMERCE_SCHEMA_GRAPH, { nowIso: "2026-12-13T12:00:00.000Z" });
    assert.match(pgLastDays.sql, /effective_at <= \$\d+::timestamptz/, "Postgres last_days must cap effective_at <= nowIso");
    assert.match(chLastDays.sql, /effective_at <= parseDateTime64BestEffort\(/, "ClickHouse last_days must cap effective_at <= nowIso");
  });
});
