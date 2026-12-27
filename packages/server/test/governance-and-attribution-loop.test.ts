// Strengthener #5, end to end, on a real PostgreSQL and a loopback HTTP Action Ledger.
//   1. The Action Ledger v2 bridge: enforced mode refuses a high-risk mutation without a warrant, runs it with a warrant that the ledger redeems once, settles a signed receipt that
//      verifies offline, settles outcome_unknown and failed, and fails closed (or, in advisory mode, open with a warning) when the ledger is down. No PII reaches the ledger.
//   2. The three growth packs pass `validateConnectionsConfigV1` and the server's own validation with the real adapters, hold no raw secret or personal data, and carry their digest.
//   3. The links loop: a short link, its clicks and a deferred resolve, verified paid orders with cart touches, a partial refund, then a withdrawal and an erasure that hide orders at once.
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { ADAPTERS } from "@archwayai/connections-destinations";
import { assertNoRawSecretsInConfigV1, isSecretRefObject, validateConnectionsConfigV1 } from "@archwayai/connections-sdk";
import { eq, sql } from "drizzle-orm";
import { Hono } from "hono";
import { validateWorkspaceConfigV1 } from "../src/config-as-code.ts";
import { workspaces } from "../src/db/schema.ts";
import {
  ACTION_LEDGER_API_VERSION, actionLedgerConfigFromEnv, ActionLedgerConfigError, createActionLedgerBridge, GovernedMutationRequestSchema, ledgerOrigin, memoryReceiptStore,
  OutcomeUnknownError, receiptSigningBytes, verifyActionReceipt,
} from "../src/governance/action-ledger-bridge.ts";
import type { ActionReceipt, GovernedMutationRequest } from "../src/governance/action-ledger-bridge.ts";
import { mountGovernanceRoutes } from "../src/governance/routes.ts";
import { mountLinkAttributionRoutes } from "../src/links/attribution-loop-routes.ts";
import type { LinkAttributionReport } from "../src/links/attribution-loop.ts";
import { mountAdminLinkRoutes } from "../src/links/routes.ts";
import { erasePerson } from "../src/lifecycle.ts";
import { signShopifyBody } from "../src/sources/engine.ts";
import { createTestApp, seedWorkspace } from "./helpers.ts";
import type { TestApp } from "./helpers.ts";

const LEDGER_TOKEN = "ledger-token-0123456789abcdef";
const WS_ID = "0190a0b0-0000-7000-8000-000000000001";

// ---------------------------------------------------------------------------------------------------------------------------------------------
// A loopback Action Ledger v2: proposals by idempotency key, single-use warrants, Ed25519-signed receipts, and the attention count.

type Seen = { method: string; path: string; headers: Record<string, string | string[] | undefined>; body: string };
async function startLedger() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const seen: Seen[] = [];
  const actions = new Map<string, { id: string; workspace: string; type: string; status: string; settled?: string }>();
  const byKey = new Map<string, string>();
  const warrants = new Map<string, { actionId: string; redeemed: boolean }>();
  let next = 0;
  let origin = "";
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const url = new URL(req.url ?? "/", "http://ledger.test");
      seen.push({ method: req.method ?? "", path: url.pathname, headers: req.headers, body });
      const reply = (status: number, json: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(json)); };
      if (req.headers["x-archway-version"] !== ACTION_LEDGER_API_VERSION) return reply(400, { error: "version_required" });
      if (req.headers.authorization !== `Bearer ${LEDGER_TOKEN}`) return reply(401, { error: "unauthorized" });
      const b = body ? JSON.parse(body) as Record<string, unknown> : {};
      if (req.method === "POST" && url.pathname === "/v1/actions/propose") {
        const key = String(b.idempotency_key);
        let id = byKey.get(key);
        if (!id) {
          id = `act_${++next}`;
          byKey.set(key, id);
          const status = key.includes("reject") ? "rejected" : b.risk_tier === "high" ? "pending_approval" : "approved";
          actions.set(id, { id, workspace: String(b.workspace_id), type: String(b.action_type), status });
        }
        const a = actions.get(id)!;
        return reply(201, { action_id: id, status: a.status, decision_card_url: key.includes("phish") ? "https://evil.example/phish" : `${origin}/actions/${id}?card=1` });
      }
      if (req.method === "POST" && url.pathname === "/v1/warrants/redeem") {
        const w = warrants.get(String(b.warrant_token));
        if (!w || w.actionId !== b.action_id) return reply(403, { error: "warrant_invalid" });
        if (w.redeemed) return reply(409, { error: "warrant_already_redeemed" });
        w.redeemed = true;
        return reply(200, { warrant_id: `wrt_${w.actionId}`, action_id: w.actionId });
      }
      const settle = /^\/v1\/actions\/([^/]+)\/settle$/.exec(url.pathname);
      if (req.method === "POST" && settle) {
        const a = actions.get(decodeURIComponent(settle[1]!));
        if (!a) return reply(404, { error: "unknown_action" });
        a.settled = String(b.outcome);
        const unsigned = {
          version: "action-ledger.receipt.v2" as const, action_id: a.id, workspace_id: String(b.workspace_id), action_type: String(b.action_type), idempotency_key: String(b.idempotency_key),
          outcome: b.outcome as ActionReceipt["outcome"], warrant_id: (b.warrant_id as string | null) ?? null, settled_at: String(b.settled_at), key_id: "ledger-key-1",
        };
        return reply(200, { receipt: { ...unsigned, signature: sign(null, receiptSigningBytes(unsigned), privateKey).toString("base64url") } });
      }
      if (req.method === "GET" && url.pathname === "/v1/attention") {
        const pending = [...actions.values()].filter((a) => a.workspace === url.searchParams.get("workspace_id") && a.status === "pending_approval" && !a.settled);
        return reply(200, { pending_count: pending.length, action_types: pending.map((a) => a.type) });
      }
      return reply(404, { error: "not_found" });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin, publicKey, seen, actions,
    /** An approver's warrant for one action at the ledger. */
    approve(actionId: string): string { const token = `wt_${actionId}_${Math.random().toString(36).slice(2, 10)}`; warrants.set(token, { actionId, redeemed: false }); return token; },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

const request = (over: Partial<GovernedMutationRequest> = {}): GovernedMutationRequest => GovernedMutationRequestSchema.parse({
  workspaceId: WS_ID, actorKind: "agent", actorId: "agent_growth_ops", actionType: "connections.config.apply", idempotencyKey: `idem_${Math.random().toString(36).slice(2, 12)}`,
  riskTier: "high", summary: "Apply growth pack dtc-commerce", impactPreview: { destinations_created: 4, tracking_plan: "DTC Storefront v1", revision: "sha256:9eae4f55" }, ...over,
});

describe("Action Ledger v2 bridge", () => {
  let ledger: Awaited<ReturnType<typeof startLedger>>;
  const logs: Record<string, unknown>[] = [];
  const enforced = () => createActionLedgerBridge(
    { mode: "enforced", origin: "https://ledger.archway.example", token: LEDGER_TOKEN, receiptPublicKey: ledger.publicKey },
    { loopbackOrigin: ledger.origin, log: (l) => logs.push(l) },
  );
  before(async () => { ledger = await startLedger(); });
  after(async () => { await ledger.close(); });

  it("enforced: refuses a high-risk mutation without a warrant, before it runs, with the Decision Card on the ledger's origin", async () => {
    const bridge = enforced();
    let ran = 0;
    const out = await bridge.govern(request(), undefined, async () => { ran++; });
    assert.equal(out.status, "refused");
    assert.equal(out.status === "refused" && out.code, "warrant_required");
    assert.equal(out.status === "refused" && out.httpStatus, 428);
    assert.equal(ran, 0, "the mutation did not run");
    assert.ok(out.status === "refused" && out.decisionCardUrl?.startsWith(`${ledger.origin}/actions/`));
  });

  it("enforced: runs with a warrant, settles a receipt that verifies offline, and refuses the same warrant a second time", async () => {
    const bridge = enforced();
    const r = request();
    const first = await bridge.govern(r, undefined, async () => "never");
    assert.equal(first.status, "refused");
    const actionId = first.status === "refused" ? first.actionId! : "";
    const warrant = ledger.approve(actionId);
    let ran = 0;
    const out = await bridge.govern(r, warrant, async () => { ran++; return { revision: "sha256:abc" }; });
    assert.equal(out.status, "executed");
    assert.equal(ran, 1);
    if (out.status !== "executed") return;
    assert.equal(out.outcome, "succeeded");
    assert.deepEqual(out.result, { revision: "sha256:abc" });
    assert.equal(out.actionId, actionId, "the same idempotency key is the same action at the ledger");
    assert.deepEqual(out.warnings, []);
    assert.equal(out.receipt?.state, "settled");
    assert.equal(out.receipt?.verified, true);
    const receipt = out.receipt!.receipt!;
    assert.equal(receipt.outcome, "succeeded");
    assert.equal(receipt.warrant_id, `wrt_${actionId}`);
    assert.equal(verifyActionReceipt(receipt, ledger.publicKey), true, "offline: only the public key");
    assert.equal(verifyActionReceipt({ ...receipt, outcome: "failed" }, ledger.publicKey), false, "a changed receipt does not verify");
    assert.equal(verifyActionReceipt(receipt, generateKeyPairSync("ed25519").publicKey), false, "another key does not verify");
    assert.deepEqual(await bridge.receipts.get(WS_ID, actionId), out.receipt);

    const replay = await bridge.govern(r, warrant, async () => { ran++; });
    assert.equal(replay.status === "refused" && replay.code, "warrant_already_redeemed");
    assert.equal(replay.status === "refused" && replay.httpStatus, 409);
    assert.equal(ran, 1, "a used warrant runs nothing");

    const stranger = await bridge.govern(request(), "wt_forged_000000", async () => { ran++; });
    assert.equal(stranger.status === "refused" && stranger.code, "warrant_invalid");
    assert.equal(ran, 1);
  });

  it("enforced: settles outcome_unknown and failed, each with a verified receipt", async () => {
    const bridge = enforced();
    for (const [thrown, outcome] of [[new OutcomeUnknownError(new Error("commit answer lost")), "outcome_unknown"], [new Error("constraint violated"), "failed"]] as const) {
      const r = request({ actionType: "connections.journey.go_live" });
      const refused = await bridge.govern(r, undefined, async () => undefined);
      const warrant = ledger.approve(refused.status === "refused" ? refused.actionId! : "");
      const out = await bridge.govern(r, warrant, async () => { throw thrown; });
      assert.equal(out.status, "executed");
      if (out.status !== "executed") continue;
      assert.equal(out.outcome, outcome);
      assert.equal(out.error, thrown);
      assert.equal(out.receipt?.receipt?.outcome, outcome);
      assert.equal(out.receipt?.verified, true);
      assert.equal(ledger.actions.get(out.actionId!)?.settled, outcome);
    }
  });

  it("enforced: a medium-risk mutation that the ledger approves runs without a warrant; a rejected proposal never runs", async () => {
    const bridge = enforced();
    const ok = await bridge.govern(request({ riskTier: "medium", actionType: "connections.tracking_plan.put" }), undefined, async () => 7);
    assert.equal(ok.status === "executed" && ok.outcome, "succeeded");
    assert.equal(ok.status === "executed" && ok.receipt?.receipt?.warrant_id, null);
    let ran = 0;
    const rejected = await bridge.govern(request({ riskTier: "medium", idempotencyKey: "idem_reject_000001" }), undefined, async () => { ran++; });
    assert.equal(rejected.status === "refused" && rejected.code, "proposal_rejected");
    assert.equal(ran, 0);
  });

  it("enforced fails closed and advisory fails open with a warning when the ledger is down or slow; error paths never carry the token", async () => {
    const down = (async () => { throw new Error(`connect ECONNREFUSED while sending Bearer ${LEDGER_TOKEN}`); }) as typeof fetch;
    const hang = ((_: unknown, init?: RequestInit) => new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(init.signal!.reason)))) as typeof fetch;
    const base = { origin: "https://ledger.archway.example", token: LEDGER_TOKEN, receiptPublicKey: ledger.publicKey } as const;
    for (const fetchImpl of [down, hang]) {
      logs.length = 0;
      let ran = 0;
      const strict = createActionLedgerBridge({ mode: "enforced", ...base, timeoutMs: 50 }, { fetch: fetchImpl, log: (l) => logs.push(l) });
      const refused = await strict.govern(request(), "wt_any_00000000", async () => { ran++; });
      assert.equal(refused.status === "refused" && refused.code, "ledger_unavailable");
      assert.equal(refused.status === "refused" && refused.httpStatus, 503);
      assert.equal(ran, 0, "enforced: nothing runs without the ledger");
      const loose = createActionLedgerBridge({ mode: "advisory", ...base, timeoutMs: 50 }, { fetch: fetchImpl, log: (l) => logs.push(l) });
      const open = await loose.govern(request(), undefined, async () => { ran++; return "applied"; });
      assert.equal(open.status === "executed" && open.outcome, "succeeded");
      assert.deepEqual(open.status === "executed" && open.warnings, ["ledger_unavailable"]);
      assert.equal(ran, 1, "advisory: the mutation runs");
      assert.ok(logs.length > 0);
      assert.ok(!JSON.stringify(logs).includes(LEDGER_TOKEN), "the scrubber removed the token from every log line");
      const attention = await loose.attention(WS_ID);
      assert.deepEqual(attention, { mode: "advisory", ledger: "unavailable", pendingCount: null, actionTypes: [] });
    }
  });

  it("off mode is a passthrough that sends nothing", async () => {
    const before = ledger.seen.length;
    const bridge = createActionLedgerBridge({ mode: "off" });
    const out = await bridge.govern(request(), undefined, async () => "done");
    assert.deepEqual(out, { status: "executed", mode: "off", outcome: "succeeded", result: "done", actionId: null, receipt: null, warnings: [] });
    assert.equal(ledger.seen.length, before);
  });

  it("every request carries the API version and the token, follows the protocol paths, and holds no personal data", () => {
    assert.ok(ledger.seen.length > 0);
    for (const s of ledger.seen) {
      assert.equal(s.headers["x-archway-version"], ACTION_LEDGER_API_VERSION);
      assert.match(s.path, /^\/v1\/(actions\/propose|warrants\/redeem|actions\/[^/]+\/settle|attention)$/);
      assert.ok(!/@/.test(s.body), `no email in ${s.path}`);
    }
    const proposal = JSON.parse(ledger.seen.find((s) => s.path === "/v1/actions/propose")!.body);
    assert.deepEqual(Object.keys(proposal).sort(), ["action_type", "actor", "idempotency_key", "impact", "risk_tier", "source", "workspace_id"]);
    assert.deepEqual(proposal.impact.items[0], { label: "destinations_created", value: 4 }, "ImpactPreview-ready: label and value");
  });

  it("refuses personal data and raw secrets in a request, naming the path and never the value", () => {
    const bad = [
      { impactPreview: { contact: "ana@example.com" } },
      { impactPreview: { profiles: [{ email: "x" }] } },
      { summary: "Split profile of +1 (415) 555-0100" },
      { impactPreview: { key: "sk_live_0123456789abcdefgh" } },
      { actorId: "ana@example.com" },
    ];
    for (const over of bad) {
      const parsed = GovernedMutationRequestSchema.safeParse({ ...request(), ...over });
      assert.equal(parsed.success, false, JSON.stringify(Object.keys(over)));
      assert.ok(!JSON.stringify(parsed.error?.issues.map((i) => [i.path, i.message])).match(/ana@|555-0100|sk_live/), "the issue never echoes the value");
    }
    assert.equal(GovernedMutationRequestSchema.safeParse({ ...request(), impactPreview: { applied_at: "2026-12-12T10:00:00Z", orders: 1234567890123 } }).success, true, "dates and numbers are not personal data");
  });

  it("configuration: https public origins only, loopback only by injection, and enforced mode needs a receipt key", () => {
    assert.equal(ledgerOrigin("https://ledger.archway.example"), "https://ledger.archway.example");
    for (const raw of ["http://ledger.archway.example", "https://127.0.0.1", "https://ledger.internal", "https://u:p@ledger.archway.example", "https://ledger.archway.example/v1"]) {
      assert.throws(() => ledgerOrigin(raw), ActionLedgerConfigError, raw);
    }
    assert.equal(ledgerOrigin("http://127.0.0.1:9", { allowLoopback: true }), "http://127.0.0.1:9");
    assert.throws(() => ledgerOrigin("http://10.0.0.1:9", { allowLoopback: true }), ActionLedgerConfigError);
    assert.deepEqual(actionLedgerConfigFromEnv({}), { mode: "off" });
    assert.throws(() => actionLedgerConfigFromEnv({ CONNECTIONS_ACTION_LEDGER_CONFIG_REVIEW: "independent" }), ActionLedgerConfigError);
    assert.throws(() => actionLedgerConfigFromEnv({ CONNECTIONS_ACTION_LEDGER_CONFIG_REVIEW: "unknown" }), ActionLedgerConfigError);
    assert.throws(() => actionLedgerConfigFromEnv({ CONNECTIONS_ACTION_LEDGER_MODE: "strict" }), ActionLedgerConfigError);
    assert.throws(() => actionLedgerConfigFromEnv({ CONNECTIONS_ACTION_LEDGER_MODE: "advisory" }), ActionLedgerConfigError);
    assert.throws(() => actionLedgerConfigFromEnv({ CONNECTIONS_ACTION_LEDGER_MODE: "enforced", CONNECTIONS_ACTION_LEDGER_URL: "https://ledger.archway.example" }), ActionLedgerConfigError);
    const pem = ledger.publicKey.export({ format: "pem", type: "spki" }).toString();
    const cfg = actionLedgerConfigFromEnv({ CONNECTIONS_ACTION_LEDGER_MODE: "enforced", CONNECTIONS_ACTION_LEDGER_URL: "https://ledger.archway.example", CONNECTIONS_ACTION_LEDGER_RECEIPT_PUBLIC_KEY: pem, CONNECTIONS_ACTION_LEDGER_TOKEN: LEDGER_TOKEN });
    assert.equal(cfg.mode, "enforced");
    assert.throws(() => createActionLedgerBridge({ mode: "enforced", origin: "https://ledger.archway.example" }), ActionLedgerConfigError);
    const store = memoryReceiptStore(2);
    for (const id of ["a", "b", "c"]) void store.put({ workspaceId: WS_ID, actionId: id, actionType: "connections.config.apply", outcome: "succeeded", state: "unsettled", receipt: null, verified: false, recordedAt: "2026-12-12T00:00:00Z" });
    assert.equal(store.size, 2, "the memory store keeps the latest receipts only");
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------------------
// Growth packs, and the two routes on a real database.

const PACKS = ["dtc-commerce", "subscriptions-retention", "b2b-plg"] as const;
const packOf = (name: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(`../../../agent-pack/growth-packs/${name}.json`, import.meta.url), "utf8"));
/** Every string of a value with its path. */
const stringsOf = (v: unknown, at = "$"): [string, string][] =>
  typeof v === "string" ? [[at, v]] : Array.isArray(v) ? v.flatMap((x, i) => stringsOf(x, `${at}[${i}]`)) : v && typeof v === "object" ? Object.entries(v).flatMap(([k, x]) => stringsOf(x, `${at}.${k}`)) : [];
/** The same value with every object's keys in reverse order. */
const reversed = (v: unknown): unknown => Array.isArray(v) ? v.map(reversed) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).reverse().map(([k, x]) => [k, reversed(x)])) : v;

describe("growth packs, governance routes and the links attribution loop on PostgreSQL", () => {
  let t: TestApp;
  let clock = new Date("2026-12-06T08:00:00Z");
  const at = (hhmm: string) => new Date(`2026-12-06T${hhmm}:00Z`);
  let w: Awaited<ReturnType<typeof seedWorkspace>>;
  let admin: Hono;
  let ledger: Awaited<ReturnType<typeof startLedger>>;
  const workspaceOf = async (ref: string) => (await t.db.select().from(workspaces).where(eq(workspaces.slug, ref)).limit(1))[0];

  before(async () => {
    t = await createTestApp({ cdpEnabled: true, now: () => clock });
    w = await seedWorkspace(t, { slug: "loop", scope: "unknown" });
    ledger = await startLedger();
    admin = new Hono();
    // The attribution route first: the links module's `/links/:id` would answer 404 for "attribution".
    mountLinkAttributionRoutes(admin, t.deps, workspaceOf);
    mountAdminLinkRoutes(admin, t.deps, workspaceOf);
    mountGovernanceRoutes(admin, t.deps, workspaceOf, createActionLedgerBridge(
      { mode: "enforced", origin: "https://ledger.archway.example", token: LEDGER_TOKEN, receiptPublicKey: ledger.publicKey }, { loopbackOrigin: ledger.origin },
    ));
  });
  after(async () => { await ledger.close(); await t.drop(); });

  const get = async (path: string) => { const r = await admin.request(path); return { status: r.status, json: await r.json() as Record<string, unknown> }; };
  const report = async (q = "days=30&currency=USD"): Promise<LinkAttributionReport> => {
    const r = await get(`/workspaces/${w.slug}/links/attribution?${q}`);
    assert.equal(r.status, 200, JSON.stringify(r.json));
    return r.json as unknown as LinkAttributionReport;
  };

  it("each pack passes validateConnectionsConfigV1 cleanly, carries its own deterministic digest, and holds no raw secret or personal data", () => {
    const digests = new Set<string>();
    for (const name of PACKS) {
      const pack = packOf(name);
      const result = validateConnectionsConfigV1(pack);
      assert.equal(result.valid, true, `${name}: ${JSON.stringify(result.issues)}`);
      assert.deepEqual(result.warnings, [], `${name}: the embedded content_sha256 is current`);
      assert.equal(result.content_sha256, pack.content_sha256);
      assert.equal(validateConnectionsConfigV1(reversed(pack)).content_sha256, pack.content_sha256, `${name}: the digest does not depend on key order`);
      digests.add(result.content_sha256!);
      assert.doesNotThrow(() => assertNoRawSecretsInConfigV1(pack));
      const destinations = (result.canonical!.resources.destinations ?? []);
      assert.ok(destinations.length >= 3);
      for (const d of destinations) {
        assert.ok(isSecretRefObject(d.credentialRef), `${name}/${d.name}: a $secretRef slot`);
        assert.equal(d.enabled, false, `${name}/${d.name}: nothing sends before its secret exists`);
      }
      for (const [path, value] of stringsOf(pack)) {
        assert.ok(!/[^\s@]+@[^\s@]+\.[^\s@]+/.test(value), `${name} ${path}: no email`);
        assert.ok(!/^\+?[0-9 ().-]{10,}$/.test(value) || path.includes("pixelId") || path.includes("customerId") || path.includes("conversionActions"), `${name} ${path}: no phone number`);
      }
    }
    assert.equal(digests.size, 3);
    const dtc = validateConnectionsConfigV1(packOf("dtc-commerce")).canonical!.resources;
    // The canonical form lists destinations by name.
    assert.deepEqual(dtc.destinations!.map((d) => [d.type, d.config.money]), [
      ["ga4", { purchase: "revenue", refund: "refund" }], ["google_ads_data_manager", { purchase: "revenue", refund: "refund" }],
      ["klaviyo", { purchase: "revenue", refund: "refund" }], ["meta", { purchase: "revenue", refund: "refund" }],
    ]);
    assert.deepEqual(Object.keys(dtc.trackingPlans![0]!.rules.events).sort(), ["checkout_started", "page_view", "product_added", "product_view", "purchase", "refund"]);
    assert.deepEqual(dtc.cdp!.journeys![0]!.graph.exitRules, [{ eventName: "purchase", matchCorrelationKey: false, reason: "purchase_retraction" }]);
    const plg = validateConnectionsConfigV1(packOf("b2b-plg")).canonical!.resources;
    assert.ok(plg.destinations!.find((d) => d.type === "slack")!.eventFilter.when, "the Slack alert is filtered to high-value events");
  });

  it("each pack passes the server's validation with the real adapters, audience compiler and journey checks, against a live workspace", async () => {
    const deps = { ...t.deps, adapters: ADAPTERS, cdpEnabled: true };
    for (const name of PACKS) {
      const result = await validateWorkspaceConfigV1(deps, packOf(name), { workspaceId: w.workspaceId });
      assert.equal(result.ok, true, `${name}: ${JSON.stringify(result)}`);
      assert.ok("issues" in result);
      assert.deepEqual(result.issues, []);
    }
  });

  it("governance routes: a proposal returns its Decision Card, the attention inbox counts it, and personal data is refused without an echo", async () => {
    const body = { actor_kind: "agent", actor_id: "agent_growth_ops", action_type: "connections.audience_sync.activate", idempotency_key: "idem_route_000001", risk_tier: "high", summary: "Activate VIP Customers sync to Klaviyo", impact_preview: { audience: "VIP Customers", estimated_profiles: 1200 } };
    const proposed = await admin.request(`/workspaces/${w.slug}/governance/propose`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    assert.equal(proposed.status, 201);
    const p = await proposed.json() as Record<string, unknown>;
    assert.equal(p.proposed, true);
    assert.equal(p.status, "pending_approval");
    assert.equal(p.requires_warrant, true);
    assert.equal(p.decision_card_url, `${ledger.origin}/actions/${p.action_id}?card=1`);
    const phish = await admin.request(`/workspaces/${w.slug}/governance/propose`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, idempotency_key: "idem_phish_000001" }) });
    assert.equal((await phish.json() as Record<string, unknown>).decision_card_url, `${ledger.origin}/actions/act_${ledger.actions.size}`, "a card on another origin is replaced by the ledger's own page");

    const attention = await get(`/workspaces/${w.slug}/governance/attention`);
    assert.equal(attention.status, 200);
    assert.deepEqual(attention.json, { workspace_id: w.workspaceId, mode: "enforced", ledger: "ok", pending_count: 2, action_types: ["connections.audience_sync.activate"] });

    const leak = await admin.request(`/workspaces/${w.slug}/governance/propose`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...body, impact_preview: { owner: "ana@example.com" } }) });
    assert.equal(leak.status, 400);
    const text = await leak.text();
    assert.ok(!text.includes("ana@"), text);
    assert.match(text, /pii_value/);
    assert.equal((await get("/workspaces/nope/governance/attention")).status, 404);
  });

  it("links → pixel touch → verified order: exact net revenue per link, and a withdrawal or an erasure hides an order at once", async () => {
    const api = async (method: string, path: string, body?: unknown) => {
      const r = await t.call(method, path, { admin: true, ...(body !== undefined ? { body } : {}) });
      return r;
    };
    // The links. The second sets other UTM values and must stay at zero.
    clock = at("08:00");
    const link = await api("POST", `/admin/v1/workspaces/${w.slug}/links`, { code: "spring-qr", target_url: "https://shop.example/products/rocket", campaign_id: "cmp_spring", utm_params: { utm_source: "qr", utm_medium: "print", utm_campaign: "spring_drop", utm_content: "spring-qr" } });
    assert.equal(link.status, 201, link.text);
    const other = await api("POST", `/admin/v1/workspaces/${w.slug}/links`, { code: "summer-ig", target_url: "https://shop.example/summer", utm_params: { utm_source: "instagram", utm_campaign: "summer" } });
    assert.equal(other.status, 201, other.text);

    // Two clicks, each landing on the target with the link's UTM values (what the Pixel's `context.touch` records).
    for (const hhmm of ["08:30", "08:31"]) {
      clock = at(hhmm);
      const click = await t.app.request("http://localhost/l/spring-qr?platform=web");
      assert.equal(click.status, 302);
      const landing = new URL(click.headers.get("location")!);
      assert.deepEqual([landing.searchParams.get("utm_source"), landing.searchParams.get("utm_campaign"), landing.searchParams.get("utm_content")], ["qr", "spring_drop", "spring-qr"]);
    }
    await t.app.flushLinks();
    // A deferred deep link, resolved once by the app after install.
    clock = at("08:40");
    const intent = await api("POST", `/admin/v1/workspaces/${w.slug}/links/${link.json.id}/deferred-intents`, { mechanism: "play_install_referrer" });
    assert.equal(intent.status, 201, intent.text);
    const resolved = await t.call("POST", "/v1/links/deferred/resolve", { key: w.writeKey, body: { mechanism: "play_install_referrer", deferred_token: intent.json.deferred_token, instance_id: "app_dev_loop" } });
    assert.equal(resolved.status, 200, resolved.text);

    // Verified (engine, trust 2) paid orders whose carts carry the touches.
    clock = at("12:00");
    const post = async (topic: string, payload: Record<string, unknown>) => {
      const raw = JSON.stringify(payload);
      const r = await t.call("POST", "/v1/sources/engine", { raw, headers: { "x-shopify-topic": topic, "x-shopify-shop-domain": `${w.slug}.example.com`, "x-shopify-hmac-sha256": signShopifyBody(raw, w.engineSecret), "x-shopify-webhook-id": `wh_${Math.random().toString(36).slice(2)}` } });
      assert.equal(r.status, 202, r.text);
    };
    const touch = (ts: string, o: { us: string; um?: string; uc?: string; ux?: string }) => ({ ts, dir: 0, lp: "/products/rocket", ...o });
    const spring = { us: "qr", um: "print", uc: "spring_drop", ux: "spring-qr" };
    const cart = (cid: string, items: unknown[]) => [
      { name: "__archway_consent", value: "marketing" }, { name: "__archway_cid", value: cid },
      { name: "__archway_touches", value: JSON.stringify({ v: 1, items }) },
    ];
    const order = (id: string, cid: string, items: unknown[], extra: Record<string, unknown> = {}) =>
      post("orders/paid", { id, currency: "USD", totalMinor: "4250", processed_at: "2026-12-06T11:00:00Z", note_attributes: cart(cid, items), ...extra });
    await order("9001", "v_loop_a", [touch("2026-12-06T08:00:00Z", { us: "newsletter" }), touch("2026-12-06T08:31:00Z", spring)]);
    await order("9002", "v_loop_b", [touch("2026-12-06T09:00:00Z", spring)], { totalMinor: "6000", email: "loop.b@example.test" });
    await order("9003", "v_loop_c", [touch("2026-12-06T09:30:00Z", { us: "newsletter", uc: "weekly" })]);
    await order("9004", "v_loop_d", [touch("2026-12-06T07:00:00Z", spring)]);
    await order("9005", "v_loop_e", [touch("2026-12-06T10:00:00Z", spring)], { currency: "EUR", totalMinor: "3100" });
    // Two partial refunds of the first order, one sent twice.
    for (const [refundId, minor] of [["re_a1", "1000"], ["re_a1", "1000"], ["re_a2", "250"]] as const) {
      await post("refunds/create", { order_id: "9001", refundId, amountMinor: minor, currency: "USD", processed_at: "2026-12-06T11:30:00Z" });
    }

    const row = (r: LinkAttributionReport, code: string) => r.links.find((l) => l.code === code)!;
    const full = await report();
    assert.equal(full.currency, "USD");
    assert.deepEqual(full.privacy, { order_source: "order_attribution_readable" });
    assert.deepEqual(row(full, "spring-qr"), {
      link_id: link.json.id, code: "spring-qr", campaign_id: "cmp_spring", utm_source: "qr", utm_medium: "print", utm_campaign: "spring_drop",
      clicks: 2, deferred_resolves: 1, attributed_orders: 2, attributed_gross_revenue_minor: 10_250, attributed_refunds_minor: 1250, attributed_net_revenue_minor: 9000,
      other_currency_orders: 1, conversion_rate: 1,
    });
    assert.deepEqual(row(full, "summer-ig"), {
      link_id: other.json.id, code: "summer-ig", campaign_id: null, utm_source: "instagram", utm_medium: null, utm_campaign: "summer",
      clicks: 0, deferred_resolves: 0, attributed_orders: 0, attributed_gross_revenue_minor: 0, attributed_refunds_minor: 0, attributed_net_revenue_minor: 0, other_currency_orders: 0, conversion_rate: null,
    });
    assert.equal(full.totals.unverified_orders, 0);
    assert.ok(!/9001|9002|v_loop|loop\.b@/.test(JSON.stringify(full)), "no order id, visitor or email in the report");
    const euro = await report("days=30&currency=EUR");
    assert.deepEqual([row(euro, "spring-qr").attributed_orders, row(euro, "spring-qr").attributed_gross_revenue_minor, row(euro, "spring-qr").other_currency_orders], [1, 3100, 2]);

    // The shopper of the first order withdraws consent after it: the order leaves the report at once, though its fact is still stored.
    clock = at("12:05");
    const withdrawal = await t.call("POST", "/v1/track", { key: w.writeKey, body: { event_id: "evt_loop_withdraw_1", event_name: "consent_updated", occurred_at: "2026-12-06T12:05:00Z", identity: { instance_id: "v_loop_a" }, consent: { scope: "denied" } } });
    assert.equal(withdrawal.status, 202, withdrawal.text);
    const afterWithdrawal = row(await report(), "spring-qr");
    assert.deepEqual([afterWithdrawal.attributed_orders, afterWithdrawal.attributed_gross_revenue_minor, afterWithdrawal.attributed_refunds_minor, afterWithdrawal.attributed_net_revenue_minor], [1, 6000, 0, 6000]);
    const stored = await t.db.execute<{ visitor_id: string | null; touches: unknown; click_ids: unknown }>(sql`SELECT visitor_id, touches, click_ids FROM order_attribution WHERE workspace_id = ${w.workspaceId}::uuid AND order_id = '9001'`);
    assert.deepEqual(stored.rows, [{ visitor_id: null, touches: null, click_ids: null }], "the withdrawal emptied the fact, with no job in between");

    // An erasure of the second shopper hides the second order.
    await erasePerson(t.deps, w.workspaceId, { email: "loop.b@example.test" });
    const afterErasure = await report();
    assert.deepEqual([row(afterErasure, "spring-qr").attributed_orders, row(afterErasure, "spring-qr").attributed_net_revenue_minor, row(afterErasure, "spring-qr").clicks], [0, 0, 2]);
    assert.equal(afterErasure.totals.attributed_net_revenue_minor, 0);
  });

  it("a refund that arrives from the engine and from the shopify webhook source counts once", async () => {
    clock = at("12:10");
    const secret = "webhook-signing-secret-0123456789abcdef";
    const source = await t.call("POST", `/admin/v1/workspaces/${w.slug}/sources`, { admin: true, body: { kind: "shopify", name: "shop-webhooks", hmac_secret: secret, default_consent_scope: "analytics" } });
    assert.equal(source.status, 201, source.text);
    const send = async (path: string, topic: string, body: Record<string, unknown>, key: string) => {
      const raw = JSON.stringify(body);
      const r = await t.call("POST", path, { raw, headers: { "x-shopify-topic": topic, "x-shopify-shop-domain": `${w.slug}.example.com`, "x-shopify-hmac-sha256": signShopifyBody(raw, key), "x-shopify-webhook-id": `wh_${Math.random().toString(36).slice(2)}` } });
      assert.equal(r.status, 202, r.text);
      assert.equal(r.json.status, "accepted", r.text);
    };
    const before = (await report()).totals;
    const order = (id: string) => send("/v1/sources/engine", "orders/paid", {
      id, currency: "USD", totalMinor: "5000", processed_at: "2026-12-06T12:00:00Z",
      note_attributes: [{ name: "__archway_consent", value: "marketing" }, { name: "__archway_cid", value: "v_loop_f" }, { name: "__archway_touches", value: JSON.stringify({ v: 1, items: [{ ts: "2026-12-06T11:00:00Z", dir: 0, lp: "/", us: "qr", um: "print", uc: "spring_drop", ux: "spring-qr" }] }) }],
    }, w.engineSecret);
    await order("9101");
    const refund = { id: "re_9101", order_id: "9101", processed_at: "2026-12-06T12:05:00Z", transactions: [{ kind: "refund", status: "success", amount: "12.00", currency: "USD" }] };
    await send("/v1/sources/engine", "refunds/create", refund, w.engineSecret);
    await send(`/v1/sources/webhooks/shopify/${source.json.id}`, "refunds/create", refund, secret);
    const copies = await t.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM events WHERE workspace_id = ${w.workspaceId}::uuid AND event_name = 'refund' AND payload -> 'properties' ->> 'refund_id' = 're_9101'`);
    assert.equal(copies.rows[0]!.n, 2, "each source stored its own copy of the one refund");
    const after = (await report()).totals;
    assert.deepEqual(
      [after.attributed_orders - before.attributed_orders, after.attributed_gross_revenue_minor - before.attributed_gross_revenue_minor, after.attributed_refunds_minor - before.attributed_refunds_minor, after.attributed_net_revenue_minor - before.attributed_net_revenue_minor],
      [1, 5000, 1200, 3800],
    );

    // A server can send the same refund under the engine's event id and leave out its refund_id. The id is then read from the event id.
    const direct = await t.call("POST", "/v1/track", { key: w.writeKey, body: {
      event_id: "refund_9101_re_9101", event_name: "refund", source: "server", occurred_at: "2026-12-06T12:05:00Z", identity: { instance_id: "v_loop_f" }, consent: { scope: "marketing" },
      properties: { order_id: "9101", refund_minor: 1200, value_minor: 1200, currency: "USD" },
    } });
    assert.equal(direct.json.accepted, 1, direct.text);
    const trusted = await t.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM events WHERE workspace_id = ${w.workspaceId}::uuid AND event_id = 'refund_9101_re_9101' AND trust >= 2`);
    assert.equal(trusted.rows[0]!.n, 2);
    assert.equal((await report()).totals.attributed_refunds_minor, after.attributed_refunds_minor);

    // One source sends the running total of an order and the other the amount of each refund. Neither figure is lost: 500 + 300 is refunded.
    await order("9102");
    const hook = (id: string, amount: string) => send(`/v1/sources/webhooks/shopify/${source.json.id}`, "refunds/create",
      { id, order_id: "9102", processed_at: "2026-12-06T12:06:00Z", transactions: [{ kind: "refund", status: "success", amount, currency: "USD" }] }, secret);
    await send("/v1/sources/engine", "refunds/create", { order_id: "9102", refundId: "re_a", refundedMinor: "500", currency: "USD", processed_at: "2026-12-06T12:06:00Z" }, w.engineSecret);
    await hook("re_a", "5.00");
    await hook("re_b", "3.00");
    assert.equal((await report()).totals.attributed_refunds_minor - after.attributed_refunds_minor, 800);
  });

  it("the route validates its query and must be mounted before the links module's `/links/:id`", async () => {
    for (const q of ["days=0", "days=366", "days=abc", "currency=US", "currency=EURO"]) assert.equal((await get(`/workspaces/${w.slug}/links/attribution?${q}`)).status, 400, q);
    assert.equal((await get("/workspaces/nope/links/attribution")).status, 404);
    const late = new Hono();
    mountAdminLinkRoutes(late, t.deps, workspaceOf);
    mountLinkAttributionRoutes(late, t.deps, workspaceOf);
    assert.equal((await late.request(`/workspaces/${w.slug}/links/attribution`)).status, 404, "mounted after the links module, the route is shadowed");
  });
});
