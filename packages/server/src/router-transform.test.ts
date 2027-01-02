import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { describe, it } from "node:test";
import { ADAPTERS, discordAdapter, ga4Adapter, webhookAdapter } from "@archwayai/connections-destinations";
import { compileTransformPipeline } from "@archwayai/connections-sdk";
import { applyConsentGate, effectiveScope, parseEvent } from "@archwayai/connections-spec";
import type { ArchwayEvent } from "@archwayai/connections-spec";
import { applyDestinationTransform, decide, planBatchDeliveries } from "./router.ts";
import type { DestinationRow } from "./router.ts";
import { chunkPreparedByLockCap, JS_TRIM_WHITESPACE, MARK_SENDING_MAX_LOCK_KEYS, partitionChunkGroups, withdrawalKeysForEvent } from "./worker.ts";

const NOW = new Date("2026-12-23T12:00:00Z");

function makeEvent(over: Record<string, unknown> = {}): ArchwayEvent {
  const parsed = parseEvent(
    {
      event_id: "evt_transform_unit_1",
      event_name: "signup_completed",
      occurred_at: "2026-12-23T11:55:00Z",
      source: "web",
      environment: "production",
      identity: { instance_id: "iid_1", session_id: "sess_1", user_id: "usr_42" },
      traits: { email: "  Alice@Example.COM ", phone: "+1 (512) 555-0199" },
      context: {
        page_url: "https://shop.example/signup?gclid=secret_gclid&utm_source=news",
        page_path: "/signup",
        user_agent: "Mozilla/5.0",
        ip: "198.51.100.10",
        click_ids: { gclid: "secret_gclid", ga: "GA1.1.123.456" },
      },
      consent: { scope: "marketing" },
      properties: {
        value_minor: 4995,
        plan: "pro-annual",
        internal_debug: "drop-me",
      },
      ...over,
    },
    { now: NOW, source: "web", environment: "production" },
  );
  assert.equal(parsed.ok, true);
  return parsed.event;
}

function makeDestination(config: Record<string, unknown>, over: Partial<DestinationRow> = {}): DestinationRow {
  return {
    id: "dest_1",
    workspaceId: "ws_1",
    type: "webhook",
    name: "Hook",
    enabled: true,
    config,
    eventFilter: {},
    consentCategory: null,
    testMode: false,
    credentialRef: "hook",
    retryWindowHours: 24,
    maxConcurrency: null,
    requestsPerSecond: null,
    needsReauthAt: null,
    pausedAt: null,
    pausedReason: null,
    deliveriesPrunedThrough: null,
    createdAt: NOW,
    updatedAt: NOW,
    ...over,
  };
}

describe("router & delivery transform pipeline", () => {
  it("registers discordAdapter in ADAPTERS", () => {
    assert.equal(ADAPTERS.discord, discordAdapter);
  });

  it("shapes delivered payloads via rename_event, rename, hash_sha256, and allowlist_properties", async () => {
    const spec = {
      version: "archway.transform/1",
      name: "signup shaping",
      ops: [
        { op: "rename_event", to: "sign_up", when: 'event_name == "signup_completed"' },
        { op: "rename", from: "properties.value_minor", target: "properties.value_cents" },
        { op: "hash_sha256", from: "traits.email", target: "properties.email_sha256" },
        { op: "allowlist_properties", keys: ["value_cents", "email_sha256"] },
      ],
    };
    const dest = makeDestination({ url: "https://hooks.example.com/events", transform: spec });
    const event = makeEvent();

    const decision = decide(webhookAdapter, dest, event, NOW);
    assert.equal(decision.kind, "pending");

    const pipeline = compileTransformPipeline(spec);
    try {
      const transformed = await applyDestinationTransform(event, pipeline, "analytics");
      assert.equal(transformed.kind, "keep");
      assert.equal(transformed.event.event_name, "sign_up");
      const expectedHash = createHash("sha256").update("alice@example.com").digest("hex");
      assert.deepEqual(transformed.event.properties, {
        value_cents: 4995,
        email_sha256: expectedHash,
      });

      const mapped = webhookAdapter.map(transformed.event, {
        config: webhookAdapter.configSchema.parse({ url: "https://hooks.example.com/events" }),
        testMode: false,
        now: NOW,
      });
      assert.equal(mapped.kind, "item");
      assert.equal(mapped.vendorEventName, "sign_up");
      assert.deepEqual((mapped.item as { properties: Record<string, unknown> }).properties, {
        value_cents: 4995,
        email_sha256: expectedHash,
      });
    } finally {
      await pipeline.dispose();
    }
  });

  it("suppresses delivery cleanly when drop_event triggers", async () => {
    const pipeline = compileTransformPipeline({
      version: "archway.transform/1",
      ops: [{ op: "drop_event", reason: "internal_traffic", when: "properties.internal == true" }],
    });
    try {
      const event = makeEvent({ properties: { internal: true } });
      const res = await applyDestinationTransform(event, pipeline, "analytics");
      assert.equal(res.kind, "drop");
      if (res.kind === "drop") {
        assert.equal(res.reason, "internal_traffic");
        assert.equal(res.trace.at(-1)?.outcome, "dropped");
      }
    } finally {
      await pipeline.dispose();
    }
  });

  it("enforces protected-field immutability and post-transform consent re-gating (including GPC)", async () => {
    // 1. Under unknown consent (e.g. offline/preview), a transform writing blocked PII properties has them re-stripped.
    const piiSpec = {
      version: "archway.transform/1",
      ops: [
        { op: "set", target: "properties.email", value: "injected@example.com" },
        { op: "set", target: "properties.order_id", value: "ord_leaked_1" },
        { op: "set", target: "properties.safe_tag", value: "kept" },
      ],
    };
    const piiPipeline = compileTransformPipeline(piiSpec);
    try {
      const unknownEvent = makeEvent({ consent: { scope: "unknown" } });
      const res = await applyDestinationTransform(unknownEvent, piiPipeline);
      assert.equal(res.kind, "keep");
      if (res.kind === "keep") {
        assert.equal(Object.hasOwn(res.event.properties, "email"), false);
        assert.equal(Object.hasOwn(res.event.properties, "order_id"), false);
        assert.equal(res.event.properties.safe_tag, "kept");
        const gatedRef = applyConsentGate(unknownEvent);
        assert.deepEqual(res.event.consent, gatedRef.consent);
        assert.deepEqual(res.event.identity, gatedRef.identity);
        assert.deepEqual(res.event.traits, gatedRef.traits);
        assert.deepEqual(res.event.context, gatedRef.context);
        assert.equal(res.event.event_id, gatedRef.event_id);
        assert.equal(res.event.source, gatedRef.source);
        assert.equal(res.event.tenant_id, gatedRef.tenant_id);
      }

      // 2. GPC caps marketing -> analytics: marketing destination is blocked, and analytics/GA4 destinations cap ad grants & strip user_data and gclid with or without a transform.
      const gpcEvents = [
        makeEvent({ event_name: "sign_up", consent: { scope: "marketing", gpc: true } }),
        makeEvent({
          event_name: "sign_up",
          consent: {
            scope: "marketing",
            gpc: true,
            analytics_storage: "granted",
            ad_storage: "granted",
            ad_user_data: "granted",
            ad_personalization: "granted",
          },
        }),
      ];
      const ga4UserDataDest = makeDestination(
        { measurementId: "G-TEST1234", includeUserData: true },
        { type: "ga4", name: "GA4 UserData" },
      );
      for (const gpcEvent of gpcEvents) {
        const blockedMarketing = await applyDestinationTransform(gpcEvent, piiPipeline, "marketing");
        assert.equal(blockedMarketing.kind, "blocked_consent");
        if (blockedMarketing.kind === "blocked_consent") {
          assert.equal(blockedMarketing.category, "marketing");
          assert.equal(blockedMarketing.scope, "analytics");
        }

        const routeDecision = decide(ga4Adapter, ga4UserDataDest, gpcEvent, NOW);
        assert.equal(routeDecision.kind, "pending");
        if (routeDecision.kind === "pending") {
          assert.deepEqual(routeDecision.matchInputs, ["ga", "user_id"]);
        }

        for (const pipe of [piiPipeline, undefined] as const) {
          const analyticsGpc = await applyDestinationTransform(gpcEvent, pipe, "analytics");
          assert.equal(analyticsGpc.kind, "keep");
          if (analyticsGpc.kind === "keep") {
            assert.deepEqual(analyticsGpc.event.context.click_ids, { ga: "GA1.1.123.456" });
            assert.equal(analyticsGpc.event.context.page_url?.includes("gclid"), false);
            assert.equal(analyticsGpc.event.consent.gpc, true);
            assert.equal(analyticsGpc.event.consent.scope, "analytics");
            assert.equal(analyticsGpc.event.consent.ad_storage, "denied");
            assert.equal(analyticsGpc.event.consent.ad_user_data, "denied");
            assert.equal(analyticsGpc.event.consent.ad_personalization, "denied");

            const ga4Mapped = ga4Adapter.map(analyticsGpc.event, {
              config: ga4Adapter.configSchema.parse({ measurementId: "G-TEST1234", includeUserData: true }),
              testMode: false,
              now: NOW,
            });
            assert.equal(ga4Mapped.kind, "item");
            const ga4Req = (ga4Mapped.item as { request: { consent?: Record<string, string>; user_data?: unknown } }).request;
            assert.deepEqual(ga4Req.consent, { ad_user_data: "DENIED", ad_personalization: "DENIED" });
            assert.equal(ga4Req.user_data, undefined);
          }
        }
      }

      // 3. Withdrawal from marketing -> analytics lowers the delivery-only consent block and ad purposes for both webhook and GA4,
      //    and preserves analytics_storage = "granted" when absent so effectiveScope stays "analytics" (never "denied") with or without a transform.
      const optedInMarketingEvent = makeEvent({
        event_name: "sign_up",
        consent: {
          scope: "marketing",
          analytics_storage: "granted",
          ad_storage: "granted",
          ad_user_data: "granted",
          ad_personalization: "granted",
        },
      });
      const implicitAnalyticsMarketingEvent = makeEvent({
        event_name: "sign_up",
        consent: { scope: "marketing" },
      });
      for (const [ev, pipe] of [
        [optedInMarketingEvent, undefined],
        [implicitAnalyticsMarketingEvent, piiPipeline],
        [implicitAnalyticsMarketingEvent, undefined],
      ] as const) {
        const withdrawnAnalytics = await applyDestinationTransform(ev, pipe, "analytics", "analytics");
        assert.equal(withdrawnAnalytics.kind, "keep");
        if (withdrawnAnalytics.kind === "keep") {
          assert.equal(effectiveScope(withdrawnAnalytics.event.consent), "analytics");
          assert.equal(withdrawnAnalytics.event.consent.scope, "analytics");
          assert.equal(withdrawnAnalytics.event.consent.analytics_storage, "granted");
          assert.equal(withdrawnAnalytics.event.consent.ad_storage, "denied");
          assert.equal(withdrawnAnalytics.event.consent.ad_user_data, "denied");
          assert.equal(withdrawnAnalytics.event.consent.ad_personalization, "denied");
          assert.deepEqual(withdrawnAnalytics.event.context.click_ids, { ga: "GA1.1.123.456" });

          const webhookMapped = webhookAdapter.map(withdrawnAnalytics.event, {
            config: webhookAdapter.configSchema.parse({ url: "https://hooks.example.com/events" }),
            testMode: false,
            now: NOW,
          });
          assert.equal(webhookMapped.kind, "item");
          assert.equal((webhookMapped.item as { consent_scope: string }).consent_scope, "analytics");

          const ga4Mapped = ga4Adapter.map(withdrawnAnalytics.event, {
            config: ga4Adapter.configSchema.parse({ measurementId: "G-TEST1234", includeUserData: true }),
            testMode: false,
            now: NOW,
          });
          assert.equal(ga4Mapped.kind, "item");
          const ga4Req = (ga4Mapped.item as { request: { consent?: Record<string, string>; user_data?: unknown } }).request;
          assert.deepEqual(ga4Req.consent, { ad_user_data: "DENIED", ad_personalization: "DENIED" });
          assert.equal(ga4Req.user_data, undefined);
        }
      }
    } finally {
      await piiPipeline.dispose();
    }
  });

  it("bounds distinct advisory lock keys per HTTP chunk and per markSendingSubWave group", () => {
    const wsId = "00000000-0000-4000-8000-000000000001";
    const items = Array.from({ length: 1_200 }, (_, i) => ({
      row: { personKeys: [`iid:inst_${i}`, `uid:user_${i}`] },
    }));
    const boundedChunks = chunkPreparedByLockCap(wsId, items, 2_000);
    assert.ok(boundedChunks.length >= 5, `expected lock-bounded chunks, got ${boundedChunks.length}`);
    assert.equal(boundedChunks.reduce((acc, c) => acc + c.length, 0), items.length);

    const subWaves = partitionChunkGroups(wsId, boundedChunks);
    assert.ok(subWaves.length >= 5);
    let totalItems = 0;
    for (const sw of subWaves) {
      assert.ok(sw.lockKeys.length <= MARK_SENDING_MAX_LOCK_KEYS, `sub-wave exceeded lock cap: ${sw.lockKeys.length}`);
      for (const c of sw.chunks) totalItems += c.length;
    }
    assert.equal(totalItems, items.length);

    // Verify legacy phone-hash aliases are derived for non-group events and included in advisory lock keys.
    const legacyBareHash = createHash("sha256").update("5551234567", "utf8").digest("hex");
    const phoneEvent = makeEvent({ traits: { phone: "+1 (555) 123-4567" } });
    const phoneKeys = withdrawalKeysForEvent(["iid:inst_phone"], phoneEvent as unknown as Record<string, unknown>);
    assert.ok(phoneKeys.includes(`ph:${legacyBareHash}`));
    const phoneSubWaves = partitionChunkGroups(wsId, [[{ row: { personKeys: ["iid:inst_phone"], withdrawalKeys: phoneKeys } }]]);
    assert.ok(phoneSubWaves[0]!.lockKeys.some((lk) => lk.includes(legacyBareHash)));

    const groupEvent = makeEvent({ type: "group", event_name: "group", traits: { phone: "+1 (555) 123-4567" } });
    const groupKeys = withdrawalKeysForEvent(["iid:inst_group"], groupEvent as unknown as Record<string, unknown>);
    assert.equal(groupKeys.includes(`ph:${legacyBareHash}`), false);

    // Verify JS_TRIM_WHITESPACE used in SQL ltrim() matches String.prototype.trim() across all Unicode code points.
    const jsTrimChars: string[] = [];
    for (let cp = 0; cp <= 0x10ffff; cp++) {
      const ch = String.fromCodePoint(cp);
      if (ch.trim() === "") jsTrimChars.push(ch);
    }
    assert.equal(JS_TRIM_WHITESPACE, jsTrimChars.join(""));
  });

  it("short-circuits only on consent-invariant no-op predicates and defers consent-dependent predicates to the worker", () => {
    const ga4Dest = makeDestination(
      {
        measurementId: "G-FANOUT123",
        transform: {
          version: "archway.transform/1",
          ops: [
            {
              op: "wasm",
              module_sha256: "a".repeat(64),
              timeout_ms: 25,
              when: 'event_name == "purchase" && consent.scope == "analytics"',
            },
          ],
        },
      },
      { type: "ga4", name: "GA4 Conditional WASM" },
    );
    // Missing _ga client_id and invariant conjunct event_name != "purchase" -> guaranteed no-op even after re-gating, so router skips directly.
    const unmappablePageView = makeEvent({
      event_name: "page_view",
      context: { click_ids: {} },
    });
    const skipped = decide(ga4Adapter, ga4Dest, unmappablePageView, NOW);
    assert.equal(skipped.kind, "skipped");

    // Matching purchase event -> transform may mutate, so router queues pending for worker execution.
    const matchingPurchase = makeEvent({
      event_name: "purchase",
      context: { click_ids: {} },
      properties: { order_id: "ord_fanout_1", currency: "USD", value_minor: 1000 },
    });
    const pending = decide(ga4Adapter, ga4Dest, matchingPurchase, NOW);
    assert.equal(pending.kind, "pending");

    // A predicate on consent.scope can flip from false -> true under a covering withdrawal in the worker,
    // so an event whose original name GA4 rejects MUST NOT be skipped at routing time.
    const consentConditionalGa4 = makeDestination(
      {
        measurementId: "G-CONSENT123",
        transform: {
          version: "archway.transform/1",
          ops: [
            { op: "rename_event", to: "sign_up", when: 'consent.scope == "analytics"' },
          ],
        },
      },
      { type: "ga4", name: "GA4 Consent Rename" },
    );
    const marketingCustomEvent = makeEvent({
      event_name: "raw_signup",
      consent: { scope: "marketing" },
    });
    const deferredToWorker = decide(ga4Adapter, consentConditionalGa4, marketingCustomEvent, NOW);
    assert.equal(deferredToWorker.kind, "pending");
  });

  it("fails closed in router decide() and planBatchDeliveries() on invalid transform configs", () => {
    const badTransforms: unknown[] = [
      { version: "archway.transform/999", ops: [] },
      { version: "archway.transform/1", ops: [{ op: "set", target: "consent.scope", value: "marketing" }] },
      { version: "archway.transform/1", ops: [{ op: "set", target: "traits.email", value: "leak@example.com" }] },
      { version: "archway.transform/1", ops: [{ op: "set", target: "properties.__proto__.polluted", value: true }] },
      { version: "archway.transform/1", ops: [{ op: "copy", from: "context.click_ids.gclid", target: "properties.g" }] },
      null,
    ];
    const event = makeEvent();
    for (const transform of badTransforms) {
      const dest = makeDestination({ url: "https://hooks.example.com/events", transform });
      const decision = decide(webhookAdapter, dest, event, NOW);
      assert.deepEqual(
        decision,
        { kind: "skipped", reason: "invalid destination transform config" },
        `expected fail-closed skip for ${JSON.stringify(transform)}`,
      );

      const planned = planBatchDeliveries(
        { adapters: { webhook: webhookAdapter } },
        [
          {
            sourceId: "src_1",
            eventId: event.event_id,
            trust: 2,
            personKeys: ["uid:usr_42"],
            payload: event as unknown as Record<string, unknown>,
            withdrawn: null,
          },
        ],
        [dest],
        NOW,
      );
      assert.equal(planned.routed[0]?.[dest.id], "skipped");
      assert.equal(planned.deliveries[0]?.status, "skipped");
      assert.equal(planned.deliveries[0]?.lastError, "invalid destination transform config");
    }
  });
});
