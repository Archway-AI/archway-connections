import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { loadCases, recordingFetch, runContractCase } from "@archwayai/connections-sdk/testing";
import type { MappedItem } from "@archwayai/connections-sdk";
import { parseEvent } from "@archwayai/connections-spec";
import {
  mapWebhook,
  signWebhookBody,
  verifyWebhookSignature,
  webhookAdapter,
  webhookConfig,
  webhookDeliveryId,
  webhookUrlProblem,
} from "./index.ts";

const FIXTURES = fileURLToPath(new URL("../../fixtures/webhook", import.meta.url));
const NOW = new Date("2026-12-11T12:00:00Z");

describe("webhook contract fixtures", () => {
  for (const { file, case: c } of loadCases(FIXTURES)) {
    it(`${file}: ${c.name}`, () => runContractCase(webhookAdapter, c));
  }
});

describe("webhook signature sign & verify", () => {
  const secret = "whsec_test_signing_secret_0123456789";
  const body = JSON.stringify({ delivery_id: "whd_1", events: [{ event_id: "evt_1" }] });
  const ts = 1797000000;

  it("signs and verifies a valid payload in constant time", () => {
    const header = signWebhookBody(body, secret, ts);
    assert.match(header, /^t=1797000000,v1=[0-9a-f]{64}$/);
    const res = verifyWebhookSignature(body, header, secret, { nowSec: ts + 30 });
    assert.deepEqual(res, { ok: true, timestampSec: ts });
  });

  it("supports multiple v1 signatures for key rotation", () => {
    const oldSig = createHmac("sha256", "whsec_old").update(`${ts}.${body}`).digest("hex");
    const newSig = createHmac("sha256", secret).update(`${ts}.${body}`).digest("hex");
    const res = verifyWebhookSignature(body, `t=${ts},v1=${oldSig},v1=${newSig}`, secret, { nowSec: ts });
    assert.deepEqual(res, { ok: true, timestampSec: ts });
  });

  it("rejects tampered body, wrong secret, stale timestamp, and malformed header", () => {
    const header = signWebhookBody(body, secret, ts);
    assert.equal(verifyWebhookSignature(`${body} `, header, secret, { nowSec: ts }).ok, false);
    assert.equal(verifyWebhookSignature(body, header, "whsec_wrong", { nowSec: ts }).ok, false);
    assert.equal(verifyWebhookSignature(body, header, secret, { nowSec: ts + 301 }).ok, false);
    assert.equal(verifyWebhookSignature(body, header, secret, { nowSec: ts - 301 }).ok, false);
    assert.equal(verifyWebhookSignature(body, undefined, secret, { nowSec: ts }).ok, false);
    assert.equal(verifyWebhookSignature(body, "v1=nothex", secret, { nowSec: ts }).ok, false);
  });
});

describe("webhook SSRF URL guard", () => {
  it("allows public HTTPS URLs", () => {
    assert.equal(webhookUrlProblem("https://hooks.example.com/v1/archway", {}), undefined);
    assert.equal(webhookUrlProblem("https://api.partner.io:8443/ingest?v=1", {}), undefined);
  });

  it("blocks plaintext http, embedded credentials, loopback, RFC1918, CGNAT, metadata, and private IPv6", () => {
    const blocked = [
      "http://hooks.example.com/ingest",
      "https://user:pass@hooks.example.com/ingest",
      "https://localhost/hook",
      "https://localhost./hook",
      "https://sub.localhost/hook",
      "https://service.internal/hook",
      "https://printer.local/hook",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://127.0.0.1/hook",
      "https://10.0.0.5/hook",
      "https://172.16.0.1/hook",
      "https://192.168.1.10/hook",
      "https://169.254.169.254/latest/meta-data/",
      "https://100.64.0.1/hook",
      "https://0.0.0.0/hook",
      "https://[::1]/hook",
      "https://[::ffff:127.0.0.1]/hook",
      "https://[::ffff:169.254.169.254]/hook",
      "https://[fe80::1]/hook",
      "https://[fc00::1]/hook",
      "ftp://hooks.example.com/file",
      "not-a-url",
    ];
    for (const url of blocked) {
      assert.ok(webhookUrlProblem(url, {}), `expected blocked: ${url}`);
    }
  });

  it("permits explicitly allowlisted origins (including local dev http) and enforces strict allowlist mode", () => {
    const env = { CONNECTIONS_WEBHOOK_ALLOWED_ORIGINS: "http://127.0.0.1:9999, https://internal.corp:8443" };
    assert.equal(webhookUrlProblem("http://127.0.0.1:9999/events", env), undefined);
    assert.equal(webhookUrlProblem("https://internal.corp:8443/hook", env), undefined);
    assert.ok(webhookUrlProblem("http://127.0.0.1:9998/events", env));
    assert.equal(webhookUrlProblem("https://hooks.example.com/events", env), undefined);

    const strict = { ...env, CONNECTIONS_WEBHOOK_STRICT_ALLOWLIST: "1" };
    assert.equal(webhookUrlProblem("http://127.0.0.1:9999/events", strict), undefined);
    assert.ok(webhookUrlProblem("https://hooks.example.com/events", strict));
  });
});

describe("webhook config & send behavior", () => {
  const sampleEvent = (id: string, email = "buyer@example.com") => {
    const r = parseEvent({
      event_id: id,
      event_name: "purchase",
      occurred_at: "2026-12-11T11:55:00Z",
      source: "server",
      identity: { instance_id: "cid_1", user_id: "u_1" },
      traits: { email },
      context: { ip: "203.0.113.10", page_url: "https://shop.example.com/thanks" },
      consent: { scope: "marketing" },
      properties: { order_id: "ord_1", currency: "USD", value_minor: 4200 },
    });
    assert.equal(r.ok, true);
    return { ...r.event, tenant_id: "ws_1" };
  };

  it("rejects reserved or auth headers in config", () => {
    for (const bad of ["Authorization", "cookie", "Host", "x-archway-timestamp", "x-archway-signature"]) {
      const parsed = webhookConfig.safeParse({ url: "https://hooks.example.com/in", headers: { [bad]: "x" } });
      assert.equal(parsed.success, false, `expected rejection for header ${bad}`);
    }
    const ok = webhookConfig.safeParse({ url: "https://hooks.example.com/in", headers: { "X-Tenant-Env": "prod" } });
    assert.equal(ok.success, true);
  });

  it("omits raw ip always and omits traits unless includeTraits is enabled", () => {
    const cfgDefault = webhookConfig.parse({ url: "https://hooks.example.com/in" });
    const m1 = mapWebhook(sampleEvent("evt_no_traits"), { config: cfgDefault, testMode: false, now: NOW });
    assert.equal(m1.kind, "item");
    const p1 = m1.item as Record<string, unknown>;
    assert.equal("traits" in p1, false);
    assert.equal("ip" in (p1.context as Record<string, unknown>), false);

    const cfgTraits = webhookConfig.parse({ url: "https://hooks.example.com/in", includeTraits: true });
    const m2 = mapWebhook(sampleEvent("evt_with_traits"), { config: cfgTraits, testMode: false, now: NOW });
    assert.equal(m2.kind, "item");
    const p2 = m2.item as { traits?: { email?: string } };
    assert.equal(p2.traits?.email, "buyer@example.com");
  });

  it("single mode sends one signed request per event with per-item outcomes", async () => {
    const cfg = webhookConfig.parse({ url: "https://hooks.example.com/single", mode: "single" });
    const items: MappedItem[] = [sampleEvent("evt_single_1"), sampleEvent("evt_single_2")].map((e) => {
      const m = mapWebhook(e, { config: cfg, testMode: false, now: NOW });
      assert.equal(m.kind, "item");
      return { eventId: e.event_id, item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName };
    });
    const secret = "whsec_single_mode_secret_999";
    const { fetch: fake, requests } = recordingFetch([{ status: 200, body: { ok: true } }, { status: 503, body: "busy" }]);
    const res = await webhookAdapter.send(items, { config: cfg, credentials: { signing_secret: secret }, testMode: false, fetch: fake, now: NOW });
    assert.equal(requests.length, 2);
    assert.equal(res.outcomes[0]?.ok, true);
    assert.equal(res.outcomes[1]?.ok, false);
    if (res.outcomes[1] && !res.outcomes[1].ok) assert.equal(webhookAdapter.classify(res.outcomes[1].error), "retry");

    // Both requests carry verifiable HMAC signatures and deterministic delivery IDs.
    const ts = Math.floor(NOW.getTime() / 1000);
    for (const req of requests) {
      const sig = req.headers["x-archway-signature"];
      assert.deepEqual(verifyWebhookSignature(req.bodyText, sig, secret, { nowSec: ts }), { ok: true, timestampSec: ts });
      assert.ok(!JSON.stringify(res.http).includes(secret));
    }
  });

  it("refuses 302 redirects and classifies them as drop without following", async () => {
    const cfg = webhookConfig.parse({ url: "https://hooks.example.com/redirect" });
    const m = mapWebhook(sampleEvent("evt_redir_1"), { config: cfg, testMode: false, now: NOW });
    assert.equal(m.kind, "item");
    const { fetch: fake } = recordingFetch([{ status: 302, headers: { location: "http://169.254.169.254/latest/meta-data" } }]);
    const res = await webhookAdapter.send([{ eventId: "evt_redir_1", item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName }], {
      config: cfg,
      credentials: { signing_secret: "whsec_secret_123456" },
      testMode: false,
      fetch: fake,
      now: NOW,
    });
    assert.equal(res.outcomes[0]?.ok, false);
    if (res.outcomes[0] && !res.outcomes[0].ok) {
      assert.equal(res.outcomes[0].error.code, "redirect_refused");
      assert.equal(webhookAdapter.classify(res.outcomes[0].error), "drop");
    }
  });

  it("webhookDeliveryId is deterministic regardless of item order", () => {
    const a = webhookDeliveryId([{ workspaceId: "ws1", eventId: "e1", trust: 2 }, { workspaceId: "ws1", eventId: "e2", trust: 1 }]);
    const b = webhookDeliveryId([{ workspaceId: "ws1", eventId: "e2", trust: 1 }, { workspaceId: "ws1", eventId: "e1", trust: 2 }]);
    assert.equal(a, b);
  });

  it("single mode assigns distinct groupKey per event and batch mode groups by workspace", () => {
    const singleCfg = webhookConfig.parse({ url: "https://hooks.example.com/single", mode: "single" });
    const batchCfg = webhookConfig.parse({ url: "https://hooks.example.com/batch", mode: "batch" });
    const e1 = sampleEvent("evt_grp_1");
    const e2 = sampleEvent("evt_grp_2");
    const s1 = mapWebhook(e1, { config: singleCfg, testMode: false, now: NOW });
    const s2 = mapWebhook(e2, { config: singleCfg, testMode: false, now: NOW });
    assert.equal(s1.kind, "item");
    assert.equal(s2.kind, "item");
    const gk1 = webhookAdapter.groupKey!({ eventId: e1.event_id, item: s1.item, matchInputs: s1.matchInputs, vendorEventName: s1.vendorEventName });
    const gk2 = webhookAdapter.groupKey!({ eventId: e2.event_id, item: s2.item, matchInputs: s2.matchInputs, vendorEventName: s2.vendorEventName });
    assert.notEqual(gk1, gk2);

    const b1 = mapWebhook(e1, { config: batchCfg, testMode: false, now: NOW });
    const b2 = mapWebhook(e2, { config: batchCfg, testMode: false, now: NOW });
    assert.equal(b1.kind, "item");
    assert.equal(b2.kind, "item");
    assert.equal(
      webhookAdapter.groupKey!({ eventId: e1.event_id, item: b1.item, matchInputs: b1.matchInputs, vendorEventName: b1.vendorEventName }),
      webhookAdapter.groupKey!({ eventId: e2.event_id, item: b2.item, matchInputs: b2.matchInputs, vendorEventName: b2.vendorEventName }),
    );
    // Non-idempotent by default so ambiguous lost answers record maybe_delivered instead of risking regrouped double-delivery.
    assert.equal(webhookAdapter.idempotent, undefined);
  });

  it("dry-run testMode redacts query secrets from logged URL", async () => {
    const cfg = webhookConfig.parse({ url: "https://hooks.example.com/in?api_key=super_secret_token_99&env=prod" });
    const m = mapWebhook(sampleEvent("evt_dry_redact"), { config: cfg, testMode: true, now: NOW });
    assert.equal(m.kind, "item");
    const res = await webhookAdapter.send([{ eventId: "evt_dry_redact", item: m.item, matchInputs: m.matchInputs, vendorEventName: m.vendorEventName }], {
      config: cfg,
      credentials: { signing_secret: "whsec_secret_123456" },
      testMode: true,
      fetch: recordingFetch([]).fetch,
      now: NOW,
    });
    assert.equal(res.dryRun, true);
    assert.equal(res.http[0]?.url.includes("super_secret_token_99"), false);
    assert.ok(res.http[0]?.url.includes("api_key=REDACTED"));
  });

  it("advertises WebhookEventPayload (not webhookConfig) in actions[0].fields_schema", () => {
    const action = webhookAdapter.actions[0];
    assert.ok(action);
    const props = (action.fields_schema as { properties?: Record<string, unknown> }).properties ?? {};
    for (const key of ["event_id", "event_name", "type", "occurred_at", "consent_scope", "identity", "context", "properties", "traits"]) {
      assert.ok(key in props, `expected ${key} in deliver_events fields_schema`);
    }
    assert.equal("signatureHeader" in props, false);
    assert.equal("includeTraits" in props, false);
    const ctxProps = ((props.context as { properties?: Record<string, unknown> } | undefined)?.properties) ?? {};
    assert.equal("ip" in ctxProps, false, "webhook payload context schema must omit raw ip");
  });
});
