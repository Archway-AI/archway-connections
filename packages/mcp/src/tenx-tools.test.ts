import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, it } from "node:test";
import { z } from "zod";
import {
  ConnectionsAdminClient, ConnectionsMcpServer, createConnectionsTools, createTenxTools, KNOWN_CONNECTIONS_MCP_TOOLS,
  MUTATING_CONNECTIONS_MCP_TOOLS,
} from "./index.ts";

const WS = "acme";
const UUID = "00000000-0000-4000-8000-000000000001";
const AGENT_PACK = resolve(import.meta.dirname, "..", "..", "..", "agent-pack");

type Call = { url: string; method: string; body: unknown };

function harness(reply: (call: Call) => Response = () => new Response(JSON.stringify({ ok: true }))) {
  const calls: Call[] = [];
  const fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    return reply(call);
  }) as typeof globalThis.fetch;
  const client = new ConnectionsAdminClient({ baseUrl: "http://localhost", adminKey: "test-admin-key", fetch });
  const call = async (name: string, args: object, allowMutations = false) => {
    const server = new ConnectionsMcpServer({ ctx: { client, allowMutations, env: {}, now: () => new Date("2026-12-01T00:00:00.000Z") } });
    const res = await server.handleMessage({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } });
    return res?.result as { isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> };
  };
  return { calls, client, call };
}

const base = `http://localhost/admin/v1/workspaces/${WS}`;

describe("10x MCP tools", () => {
  it("registers 21 tools, each known to the agent pack auditor, with honest annotations", () => {
    const tenx = createTenxTools();
    assert.equal(tenx.size, 21);
    const all = createConnectionsTools();
    for (const [name, tool] of tenx) {
      assert.ok(all.has(name), `${name} is registered`);
      assert.ok(KNOWN_CONNECTIONS_MCP_TOOLS.has(name), `${name} is known to the auditor`);
      const writes = MUTATING_CONNECTIONS_MCP_TOOLS.has(name);
      assert.equal(tool.annotations.readOnlyHint, !writes, name);
      assert.equal(tool.annotations.destructiveHint, false, name);
      assert.doesNotThrow(() => z.toJSONSchema(tool.inputSchema, { unrepresentable: "any" }), name);
    }
    assert.deepEqual(
      [...tenx.keys()].filter((name) => MUTATING_CONNECTIONS_MCP_TOOLS.has(name)).sort(),
      ["connections_issue_erasure_certificate", "connections_retry_erasure_fanout"],
    );
    for (const name of ["connections_dry_run_transform", "connections_list_growth_packs", "connections_preview_growth_pack"]) {
      assert.equal(tenx.get(name)?.annotations.openWorldHint, false, name);
    }
  });

  it("reads match the server routes: method, path, query and body", async () => {
    const h = harness();
    const cases: [string, object, string, string, unknown?][] = [
      ["connections_reconciliation_report", { days: 14, currency: "USD" }, "GET", "/reconciliation?days=14&currency=USD"],
      ["connections_reconciliation_report", {}, "GET", "/reconciliation"],
      ["connections_google_ads_diagnostics", { destination_id: UUID, request_id: "req.123:abc" }, "POST", `/destinations/${UUID}/diagnostics/data-manager`, { request_id: "req.123:abc" }],
      ["connections_links_attribution_report", { days: 60, currency: "EUR" }, "GET", "/links/attribution?days=60&currency=EUR"],
      ["connections_creator_credit_report", { days: 60, currency: "EUR" }, "GET", "/creator-credit?days=60&currency=EUR"],
      ["connections_creator_credit_report", {}, "GET", "/creator-credit"],
      ["cdp_journey_lift", { journey_id: UUID, currency: "USD", splitNodeId: "split_a", windowDays: 14, minProfilesPerArm: 50, asOf: "2026-11-30T00:00:00.000Z" }, "GET",
        `/cdp/journeys/${UUID}/lift?currency=USD&splitNodeId=split_a&windowDays=14&minProfilesPerArm=50&asOf=2026-11-30T00%3A00%3A00.000Z`],
      ["cdp_journey_lift", { journey_id: UUID, currency: "JPY" }, "GET", `/cdp/journeys/${UUID}/lift?currency=JPY`],
      ["cdp_evaluate_predictive_triggers", { channel: "sms", limit: 10, triggers: { reorder_window: { enabled: false } } }, "POST", "/cdp/triggers/evaluate",
        { channel: "sms", limit: 10, triggers: { reorder_window: { enabled: false } }, dry_run: true }],
      ["cdp_evaluate_predictive_triggers", {}, "POST", "/cdp/triggers/evaluate", { dry_run: true }],
      ["connections_list_erasure_certificates", { limit: 25, before_seq: 9 }, "GET", "/compliance/certificates?limit=25&before_seq=9"],
      ["connections_get_erasure_certificate", { certificate_id: UUID }, "GET", `/compliance/certificates/${UUID}`],
      ["connections_verify_erasure_chain", {}, "POST", "/compliance/certificates/verify-chain", {}],
      ["connections_verify_erasure_chain", { certificates: [{ seq: 1 }] }, "POST", "/compliance/certificates/verify-chain", { certificates: [{ seq: 1 }] }],
      ["connections_export_consent_audit", { days: 400 }, "GET", "/compliance/consent-audit?days=400"],
      ["connections_governance_attention", {}, "GET", "/governance/attention"],
      ["connections_plan_in_warehouse_retl", { sync_id: "vip", dialect: "snowflake", state_namespace: ["archway_state"], model_sql: "SELECT id FROM vip", primary_key_column: "id" }, "POST",
        "/retl/in-warehouse-plan", { sync_id: "vip", dialect: "snowflake", state_namespace: ["archway_state"], model_sql: "SELECT id FROM vip", primary_key_column: "id" }],
      ["connections_preview_retl_object_actions", { spec: { object: "contact" }, rows: [{ id: "1" }] }, "POST", "/retl/object-actions/preview", { spec: { object: "contact" }, rows: [{ id: "1" }] }],
      ["cdp_preview_warehouse_materialize", { connection_ref: "wh_main", driver: "bigquery", audience_id: "vip", ir: { version: "audience-ir/1" }, holdout: { bps: 1000, salt: "q1" } }, "POST",
        "/cdp/audiences/warehouse-materialize", { connection_ref: "wh_main", driver: "bigquery", audience_id: "vip", ir: { version: "audience-ir/1" }, holdout: { bps: 1000, salt: "q1" } }],
      ["cdp_profile_decision", { email: "person@example.com", fields: ["traits", "holdouts"], trait_keys: ["ltv_tier"], bypass_cache: true }, "POST", "/cdp/profiles/decision",
        { email: "person@example.com", fields: ["traits", "holdouts"], trait_keys: ["ltv_tier"], bypass_cache: true }],
    ];
    for (const [name, args, method, path, body] of cases) {
      const res = await h.call(name, { workspace: WS, ...args });
      assert.equal(res.isError, undefined, `${name}: ${res.content[0]?.text}`);
      assert.deepEqual(res.structuredContent, { ok: true });
      const last = h.calls.at(-1)!;
      assert.equal(last.method, method, name);
      assert.equal(last.url, `${base}${path}`, name);
      assert.deepEqual(last.body, body, name);
    }
  });

  it("rejects inputs the server would refuse before any request", async () => {
    const h = harness();
    const bad: [string, object][] = [
      ["connections_reconciliation_report", { days: 91 }],
      ["connections_reconciliation_report", { currency: "usd" }],
      ["connections_reconciliation_report", { from: "2026-01-01" }],
      ["connections_google_ads_diagnostics", { destination_id: "not-a-uuid", request_id: "r" }],
      ["cdp_journey_lift", { journey_id: UUID }],
      ["cdp_journey_lift", { journey_id: UUID, currency: "USD", windowDays: 366 }],
      ["cdp_evaluate_predictive_triggers", { dry_run: false }],
      ["connections_export_consent_audit", { days: 401 }],
      ["connections_governance_propose", { action_type: "connections.anything", risk_tier: "high", summary: "x" }],
      ["connections_governance_propose", { action_type: "connections.config.apply", risk_tier: "high", summary: "x", actor_kind: "person" }],
      ["cdp_preview_warehouse_materialize", { connection_ref: "wh", driver: "postgres", audience_id: "a", ir: {}, holdout: { bps: 1, salt: "s" } }],
      ["cdp_preview_warehouse_materialize", { connection_ref: "wh", driver: "bigquery", audience_id: "a", ir: {}, holdout: { bps: 1, salt: "s" }, dry_run: true }],
      ["cdp_profile_decision", { fields: ["traits"] }],
      ["cdp_profile_decision", { profile_id: "not-a-uuid" }],
      ["cdp_profile_decision", { customer_id: "c".repeat(129) }],
      ["cdp_profile_decision", { profile_id: UUID, trait_keys: Array.from({ length: 51 }, (_, i) => `k_${i}`) }],
      ["cdp_profile_decision", { profile_id: UUID, trait_keys: ["Bad-Key"] }],
      ["cdp_profile_decision", { profile_id: UUID, fields: ["secrets"] }],
    ];
    for (const [name, args] of bad) {
      const res = await h.call(name, { workspace: WS, ...args });
      assert.equal(res.isError, true, `${name} ${JSON.stringify(args)}`);
      assert.match(res.content[0]!.text, /invalid_arguments/);
    }
    assert.equal(h.calls.length, 0);
  });

  it("keeps identifiers and server detail out of errors on personal-data routes", async () => {
    const h = harness(() => new Response(JSON.stringify({ error: "not_found", detail: "person@example.com not found" }), { status: 404 }));
    for (const [name, args] of [
      ["cdp_profile_decision", { email: "person@example.com" }],
      ["connections_get_erasure_certificate", { certificate_id: UUID }],
      ["connections_preview_retl_object_actions", { spec: {}, rows: [{ email: "person@example.com" }] }],
    ] as const) {
      const res = await h.call(name, { workspace: WS, ...args });
      assert.equal(res.isError, true);
      assert.doesNotMatch(res.content[0]!.text, /person@example\.com|test-admin-key/);
      assert.match(res.content[0]!.text, /HTTP 404/);
    }
    const lift = harness(() => new Response(JSON.stringify({ error: "ambiguous_split_node", split_node_ids: ["a", "b"] }), { status: 409 }));
    const res = await lift.call("cdp_journey_lift", { workspace: WS, journey_id: UUID, currency: "USD" });
    assert.equal(res.isError, true);
    assert.match(res.content[0]!.text, /409: ambiguous_split_node/);
  });

  it("issues an erasure certificate only after a digest-bound approval and never shows the subject", async () => {
    const h = harness(() => new Response(JSON.stringify({ created: true, certificate: { seq: 1 }, fanout: [] }), { status: 201 }));
    const args = { workspace: WS, receipt_id: UUID, fanout: true, subject: { email: "person@example.com" } };
    const proposal = await h.call("connections_issue_erasure_certificate", args);
    const card = proposal.structuredContent as { status: string; decision_card: { risk: string; impact: Record<string, unknown>; payload: { digest: string } } };
    assert.equal(card.status, "proposal_required");
    assert.equal(card.decision_card.risk, "high");
    assert.deepEqual(card.decision_card.impact, { receipt_id: UUID, fanout: true, subject_keys: ["email"] });
    assert.doesNotMatch(proposal.content[0]!.text, /person@example\.com/);
    const digest = card.decision_card.payload.digest;
    assert.match(digest, /^[a-f0-9]{64}$/);

    const disabled = await h.call("connections_issue_erasure_certificate", { ...args, confirm: true, approval_digest: digest });
    assert.equal(disabled.structuredContent?.status, "mutations_disabled");
    const mismatch = await h.call("connections_issue_erasure_certificate", { ...args, subject: { email: "other@example.com" }, confirm: true, approval_digest: digest }, true);
    assert.equal(mismatch.structuredContent?.status, "approval_mismatch");
    const noDigest = await h.call("connections_issue_erasure_certificate", { ...args, confirm: true }, true);
    assert.equal(noDigest.structuredContent?.status, "approval_mismatch");
    assert.equal(h.calls.length, 0);

    const executed = await h.call("connections_issue_erasure_certificate", { ...args, confirm: true, approval_digest: digest }, true);
    assert.equal(executed.structuredContent?.status, "executed");
    assert.equal(h.calls.length, 1);
    assert.equal(h.calls[0]!.method, "POST");
    assert.equal(h.calls[0]!.url, `${base}/compliance/erasures/${UUID}/certificate`);
    assert.deepEqual(h.calls[0]!.body, { fanout: true, subject: { email: "person@example.com" } });

    const plain = await h.call("connections_issue_erasure_certificate", { workspace: WS, receipt_id: UUID });
    assert.equal((plain.structuredContent as { decision_card: { risk: string } }).decision_card.risk, "medium");
  });

  it("proposes a fan-out retry with its pending targets, then retries only after approval", async () => {
    const h = harness((call) => call.method === "GET"
      ? new Response(JSON.stringify({
        certificate: { seq: 4 },
        fanout: [
          { target_kind: "webhook", target_ref: "crm", status: "completed", http_status: 200, error: null, idempotency_key: "k1", updated_at: "2026-11-30T00:00:00.000Z" },
          { target_kind: "klaviyo", target_ref: "main", status: "failed", http_status: 503, error: "upstream", idempotency_key: "k2", updated_at: "2026-11-30T00:00:00.000Z" },
          { target_kind: "meta", target_ref: "pixel", status: "pending", http_status: null, error: null, idempotency_key: "k3", updated_at: "2026-11-30T00:00:00.000Z" },
        ],
      }))
      : new Response(JSON.stringify({ retried_count: 2, certificate: { seq: 4 }, fanout: [] })));
    const args = { workspace: WS, certificate_id: UUID };
    const proposal = await h.call("connections_retry_erasure_fanout", args);
    const card = (proposal.structuredContent as { decision_card: { preview: Record<string, unknown>; payload: { digest: string } } }).decision_card;
    assert.deepEqual(card.preview, {
      fanout_known: true,
      fanout_status_counts: { completed: 1, failed: 1, pending: 1 },
      pending_targets: [
        { target_kind: "klaviyo", target_ref: "main", status: "failed" },
        { target_kind: "meta", target_ref: "pixel", status: "pending" },
      ],
    });
    assert.deepEqual(h.calls.map((c) => `${c.method} ${c.url}`), [`GET ${base}/compliance/certificates/${UUID}`]);

    const executed = await h.call("connections_retry_erasure_fanout", { ...args, confirm: true, approval_digest: card.payload.digest }, true);
    assert.equal(executed.structuredContent?.status, "executed");
    assert.equal(h.calls.length, 2);
    assert.equal(h.calls[1]!.url, `${base}/compliance/certificates/${UUID}/fanout/retry`);
    assert.deepEqual(h.calls[1]!.body, {});
  });

  it("proposes a governed action with a stable idempotency key and returns the ledger's Decision Card", async () => {
    const h = harness(() => new Response(JSON.stringify({
      workspace_id: UUID, mode: "enforced", action_type: "connections.journey.go_live", risk_tier: "high", impact_preview: { holdout_bps: 1000 },
      proposed: true, action_id: "act_1", status: "pending_approval", requires_warrant: true, decision_card_url: "https://ledger.example/act_1", warnings: [],
    }), { status: 201 }));
    const args = { workspace: WS, action_type: "connections.journey.go_live", risk_tier: "high", summary: "Launch winback journey with 10% holdout", impact_preview: { holdout_bps: 1000 } };
    const first = await h.call("connections_governance_propose", args);
    await h.call("connections_governance_propose", args);
    const out = first.structuredContent as { status: string; decision_card: { action: string; payload: Record<string, unknown>; how_to_approve: string } };
    assert.equal(out.status, "proposed");
    assert.equal(out.decision_card.action, "connections.journey.go_live");
    assert.equal(out.decision_card.payload.action_id, "act_1");
    assert.equal(out.decision_card.payload.requires_warrant, true);
    assert.match(out.decision_card.how_to_approve, /warrant/);
    const [a, b] = h.calls.map((c) => c.body as Record<string, unknown>);
    assert.equal(h.calls[0]!.url, `${base}/governance/propose`);
    assert.equal(a!.idempotency_key, b!.idempotency_key);
    assert.match(String(a!.idempotency_key), /^mcp_[a-f0-9]{32}$/);
    assert.deepEqual({ ...a, idempotency_key: undefined }, {
      actor_kind: "agent", actor_id: "connections-mcp", action_type: "connections.journey.go_live", risk_tier: "high",
      summary: "Launch winback journey with 10% holdout", impact_preview: { holdout_bps: 1000 }, idempotency_key: undefined,
    });
  });
});

describe("connections_dry_run_transform", () => {
  const h = harness();
  const event = { event_name: "purchase", anonymous_id: "anon-1", properties: { order_id: "o-1", value_minor: 4200, currency: "USD", coupon: "SECRET-COUPON" } };

  it("re-gates consent after the transform and returns paths, never values", async () => {
    const res = await h.call("connections_dry_run_transform", {
      transform: { version: "archway.transform/1", ops: [
        { op: "set", target: "properties.tier", value: "growth" },
        { op: "set", target: "properties.email", value: "leak@example.com" },
        { op: "delete", target: "properties.coupon" },
      ] },
      event,
      consent_scope: "unknown",
    });
    const out = res.structuredContent as Record<string, unknown>;
    assert.equal(out.verdict, "pass");
    assert.equal(out.effective_consent_scope, "unknown");
    assert.deepEqual(out.consent_regate_removed, ["email"]);
    assert.deepEqual(out.changes, { added: ["properties.tier"], removed: ["properties.coupon"], changed: [] });
    // order_id links identity, so the gate removes it under unknown consent before any step runs.
    assert.deepEqual(out.property_keys, { before: ["coupon", "currency", "value_minor"], after: ["currency", "tier", "value_minor"] });
    assert.doesNotMatch(res.content[0]!.text, /leak@example\.com|SECRET-COUPON|anon-1|growth/);
    assert.equal(h.calls.length, 0);
  });

  it("keeps an identity property when consent allows it", async () => {
    const res = await h.call("connections_dry_run_transform", {
      transform: { version: "archway.transform/1", ops: [{ op: "set", target: "properties.email", value: "ok@example.com" }] },
      event,
      consent_scope: "analytics",
    });
    const out = res.structuredContent as Record<string, unknown>;
    assert.equal(out.verdict, "pass");
    assert.deepEqual(out.consent_regate_removed, []);
    assert.doesNotMatch(res.content[0]!.text, /ok@example\.com/);
  });

  it("reports drop, invalid spec and invalid event verdicts", async () => {
    const drop = await h.call("connections_dry_run_transform", {
      transform: { version: "archway.transform/1", ops: [{ op: "drop_event", reason: "test_orders", when: { op: "eq", path: "properties.currency", value: "USD" } }] },
      event,
    });
    assert.equal(drop.structuredContent?.verdict, "drop");
    assert.equal(drop.structuredContent?.drop_reason, "test_orders");
    const invalid = await h.call("connections_dry_run_transform", { transform: { version: "archway.transform/1", ops: [{ op: "explode" }] }, event });
    assert.equal(invalid.isError, true);
    assert.equal(invalid.structuredContent?.verdict, "invalid");
    assert.equal(invalid.structuredContent?.error, "invalid_transform");
    const wasm = await h.call("connections_dry_run_transform", { transform: { version: "archway.transform/1", ops: [{ op: "wasm", module_sha256: "a".repeat(64) }] }, event });
    assert.equal(wasm.structuredContent?.error, "invalid_transform");
    const badEvent = await h.call("connections_dry_run_transform", { transform: { version: "archway.transform/1", ops: [] }, event: { properties: {} } });
    assert.equal(badEvent.structuredContent?.error, "invalid_sample_event");
  });
});

describe("growth pack tools", () => {
  const h = harness();

  it("lists the three canonical packs as valid from the committed agent pack", async () => {
    const res = await h.call("connections_list_growth_packs", {});
    const packs = (res.structuredContent as { growth_packs: { name: string; valid: boolean; content_sha256: string; file: string }[] }).growth_packs;
    assert.deepEqual(packs.map((p) => [p.name, p.valid, p.file]), [
      ["dtc-commerce", true, "growth-packs/dtc-commerce.json"],
      ["subscriptions-retention", true, "growth-packs/subscriptions-retention.json"],
      ["b2b-plg", true, "growth-packs/b2b-plg.json"],
    ]);
    for (const p of packs) {
      const committed = JSON.parse(readFileSync(join(AGENT_PACK, p.file), "utf8")) as { content_sha256: string };
      assert.equal(p.content_sha256, committed.content_sha256);
    }
  });

  it("previews a pack as a Decision Card with secret slots, disabled destinations and draft journeys", async () => {
    const res = await h.call("connections_preview_growth_pack", { name: "dtc-commerce", workspace: WS });
    const out = res.structuredContent as {
      status: string;
      summary: { destinations: { enabled: boolean }[]; journeys: { template_slots: string[] }[]; required_secret_slots: { secret_ref: string }[]; live_destinations: string[] };
      decision_card: { action: string; risk: string; workspace: string; payload: { required_secret_slots: string[] } };
    };
    assert.equal(out.status, "proposal_ready");
    assert.equal(out.decision_card.action, "connections_config_apply");
    assert.equal(out.decision_card.risk, "medium");
    assert.equal(out.decision_card.workspace, WS);
    assert.ok(out.summary.destinations.length >= 4);
    assert.ok(out.summary.destinations.every((d) => d.enabled === false));
    assert.deepEqual(out.summary.live_destinations, []);
    assert.ok(out.summary.journeys[0]!.template_slots.includes("template:abandoned-cart-reminder"));
    assert.ok(out.decision_card.payload.required_secret_slots.includes("env:dtc_meta_capi"));
    assert.ok(out.summary.required_secret_slots.every((s) => s.secret_ref.startsWith("env:")));
  });

  it("reads from a caller's pack directory, refuses symlinks and never echoes a local path", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "connections-growth-"));
    try {
      const missing = await h.call("connections_preview_growth_pack", { name: "b2b-plg", dir: join(tmp, "nowhere") });
      assert.equal(missing.structuredContent?.error, "growth_pack_not_found");
      assert.ok(!missing.content[0]!.text.includes(tmp));

      cpSync(join(AGENT_PACK, "growth-packs"), join(tmp, "copy", "growth-packs"), { recursive: true });
      const copied = await h.call("connections_preview_growth_pack", { name: "b2b-plg", dir: join(tmp, "copy") });
      assert.equal(copied.structuredContent?.status, "proposal_ready");
      assert.ok(!copied.content[0]!.text.includes(tmp));

      cpSync(join(AGENT_PACK, "growth-packs", "dtc-commerce.json"), join(tmp, "linked", "growth-packs", "dtc-commerce.json"));
      symlinkSync(join(AGENT_PACK, "growth-packs", "b2b-plg.json"), join(tmp, "linked", "growth-packs", "b2b-plg.json"));
      const linked = await h.call("connections_list_growth_packs", { dir: join(tmp, "linked") });
      const packs = (linked.structuredContent as { growth_packs: { name: string; available: boolean; error?: string }[] }).growth_packs;
      assert.deepEqual(packs.map((p) => [p.name, p.available, p.error ?? null]), [
        ["dtc-commerce", true, null],
        ["subscriptions-retention", false, "growth_pack_not_found"],
        ["b2b-plg", false, "growth_pack_symlink"],
      ]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
