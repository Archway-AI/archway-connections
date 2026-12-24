import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeShadowParityReport, importElevarConfig, importRudderstackConfig, importSegmentPlan,
} from "../../sdk/src/migration/index.ts";
import { synthesizeCutoverPlan } from "../../sdk/src/migration/cutover-synthesis.ts";
import { diffDualRunEvents } from "../../sdk/src/migration/dual-run-diff.ts";
import {
  elevarContainer, rudderPlanYaml, rudderWorkspaceConfig, SECRETS, segmentCatalog, segmentTrackingPlan, WORKSPACE_ID,
} from "../../sdk/src/migration/fixtures.test.ts";
import { createMigrationTools } from "./migration-tools.ts";
import type { MigrationToolDeps } from "./migration-tools.ts";
import { isToolResultFailure } from "./tools.ts";
import type { ToolContext } from "./tools.ts";

const baseDeps: MigrationToolDeps = { importSegmentPlan, importRudderstackConfig, importElevarConfig, computeShadowParityReport };
const deps: MigrationToolDeps = { ...baseDeps, diffDualRunEvents, synthesizeCutoverPlan };
const ctx: ToolContext = { allowMutations: true, env: {}, now: () => new Date("2026-12-23T00:00:00Z") };
const tools = createMigrationTools(deps);

async function call(name: string, raw: unknown): Promise<Record<string, unknown>> {
  const tool = tools.get(name);
  assert.ok(tool, name);
  const parsed = tool.inputSchema.safeParse(raw);
  assert.equal(parsed.success, true, JSON.stringify(!parsed.success && parsed.error.issues));
  return (await tool.execute(parsed.data, ctx)) as Record<string, unknown>;
}

function assertNoSecrets(value: unknown): void {
  const text = JSON.stringify(value);
  for (const secret of SECRETS) assert.equal(text.includes(secret), false, `secret leaked: ${secret.slice(0, 6)}…`);
}

describe("createMigrationTools", () => {
  it("exposes four read-only offline tools, plus the two dual-run tools when their deps are present", () => {
    const base = [
      "connections_import_elevar_config",
      "connections_import_rudderstack_config",
      "connections_import_segment_plan",
      "connections_shadow_parity_report",
    ];
    assert.deepEqual([...createMigrationTools(baseDeps).keys()].sort(), base);
    assert.deepEqual([...createMigrationTools({ ...baseDeps, diffDualRunEvents }).keys()].sort(), [...base, "connections_dual_run_parity_diff"].sort());
    assert.deepEqual([...tools.keys()].sort(), [...base, "connections_dual_run_parity_diff", "connections_synthesize_cutover"].sort());
    for (const tool of tools.values()) {
      assert.deepEqual(tool.annotations, { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
    }
  });

  it("imports each incumbent into a config apply proposal without leaking secrets", async () => {
    const cases: [string, Record<string, unknown>][] = [
      ["connections_import_segment_plan", { tracking_plan: segmentTrackingPlan, catalog: segmentCatalog, workspace_id: WORKSPACE_ID }],
      ["connections_import_rudderstack_config", { workspace_config: rudderWorkspaceConfig, specs: [rudderPlanYaml], workspace_id: WORKSPACE_ID }],
      ["connections_import_elevar_config", { container: elevarContainer, workspace_id: WORKSPACE_ID }],
    ];
    for (const [name, input] of cases) {
      const res = await call(name, input);
      assert.equal(res.status, "proposal_ready", name);
      assert.equal(isToolResultFailure(res), false, name);
      const card = res.decision_card as { action: string; workspace: string; payload: Record<string, unknown>; how_to_approve: string };
      assert.equal(card.action, "config_apply");
      assert.equal(card.workspace, WORKSPACE_ID);
      assert.equal(card.payload.content_sha256, res.content_sha256);
      assert.ok((card.payload.required_env_vars as string[]).every((v) => v.startsWith(`CONNECTIONS_WS_${WORKSPACE_ID.replaceAll("-", "_").toUpperCase()}_`)));
      assert.match(card.how_to_approve, /connections_config_diff/);
      assertNoSecrets(res);
    }
  });

  it("returns invalid for a bad export and for a config whose digest does not match", async () => {
    const bad = await call("connections_import_elevar_config", { container: { destinations: [{ name: "x" }] } });
    assert.equal(bad.status, "invalid");
    assert.equal(isToolResultFailure(bad), true);

    const good = importElevarConfig({ container: elevarContainer });
    assert.ok(good.ok);
    const tampered = createMigrationTools({ ...deps, importElevarConfig: () => ({ ...good, content_sha256: "0".repeat(64) }) });
    const res = await tampered.get("connections_import_elevar_config")!.execute({ container: elevarContainer }, ctx) as Record<string, unknown>;
    assert.equal(res.status, "invalid");
    assert.deepEqual((res.issues as { code: string }[]).map((i) => i.code), ["content_sha256_mismatch"]);
  });

  it("proposes cutover Decision Cards only when parity is ready", async () => {
    const imported = await call("connections_import_segment_plan", { catalog: segmentCatalog });
    const sample = {
      events: [
        { event_id: "evt_aaaa0001", event_name: "Order Completed", order_id: "o1", currency: "USD", revenue_minor: 2500, identifiers: { email: "a@example.com" } },
        { event_id: "evt_aaaa0002", event_name: "Product Viewed" },
      ],
    };
    const archway = {
      events: [
        { event_id: "evt_aaaa0001", event_name: "purchase_observed", order_id: "o1", currency: "USD", revenue_minor: 2500, identifiers: { email: "a@example.com" }, delivery_status: "delivered" },
        { event_id: "evt_aaaa0002", event_name: "product_view", delivery_status: "delivered" },
      ],
    };
    const ready = await call("connections_shadow_parity_report", {
      incumbent: "segment", incumbent_sample: sample, archway_sample: archway, cutover_targets: imported.cutover_targets,
    });
    assert.equal(ready.status, "cutover_ready");
    const cards = ready.decision_cards as { action: string; risk: string; payload: Record<string, unknown> }[];
    assert.deepEqual([...new Set(cards.map((c) => c.action))], ["switch_handoff"]);
    assert.ok(cards.every((c) => c.risk === "high" && c.payload.report_sha256 === (ready.report as { report_sha256: string }).report_sha256));
    assert.ok(cards.some((c) => String(c.payload.api).endsWith("/segment-handoff")));
    assert.equal(JSON.stringify(ready).includes("a@example.com"), false);

    const held = await call("connections_shadow_parity_report", {
      incumbent: "segment", incumbent_sample: sample, archway_sample: { events: archway.events.slice(1) }, cutover_targets: imported.cutover_targets,
    });
    assert.equal(held.status, "cutover_held");
    assert.deepEqual(held.decision_cards, []);
    assert.equal((held.report as { verdict: string }).verdict, "blocked");
  });

  it("rejects malformed tool input at the schema", () => {
    const parity = tools.get("connections_shadow_parity_report")!;
    assert.equal(parity.inputSchema.safeParse({ incumbent: "mparticle", incumbent_sample: {}, archway_sample: {} }).success, false);
    assert.equal(parity.inputSchema.safeParse({ incumbent: "segment", incumbent_sample: {}, archway_sample: {}, cutover_targets: [{ mode: "yolo" }] }).success, false);
    assert.equal(tools.get("connections_import_segment_plan")!.inputSchema.safeParse({ workspace_id: "../etc" }).success, false);
  });
});

describe("dual-run migration tools", () => {
  const EMAIL = "shopper.one+vip@gmail.com";
  const PHONE = "+14155550123";
  const GCLID = "Cj0KCQiA-mcp-gclid";
  const ORDER = "ORD-MCP-7781";
  const HASH = "ab".repeat(32);
  function streams(drop = false) {
    const inc: Record<string, unknown>[] = [];
    for (let i = 0; i < 10; i++) {
      inc.push({ event_id: `pv-${i}`, event_name: "Product Viewed", received_at: "2026-12-01T00:00:00Z", properties: { sku: `S${i}` } });
      inc.push({
        event_id: `buy-${i}`, event_name: "purchase", source: "server", order_id: `${ORDER}-${i}`, currency: "USD", revenue_minor: 2_500,
        identifiers: { email: EMAIL, phone: PHONE, email_sha256: HASH, click_ids: { gclid: GCLID } }, received_at: "2026-12-01T00:00:00Z",
      });
    }
    const arch = inc.map((e) => ({ ...e, event_name: e.event_name === "Product Viewed" ? "product_view" : e.event_name, delivery_status: "delivered" }));
    return { incumbent_stream: { events: inc }, archway_stream: drop ? arch.filter((e) => e.event_name !== "purchase") : arch };
  }
  const assertNoPii = (value: unknown) => {
    const text = JSON.stringify(value);
    for (const raw of [EMAIL, PHONE, GCLID, ORDER, HASH]) assert.equal(text.includes(raw), false, `leaked ${raw.slice(0, 6)}…`);
  };
  const imported = () => call("connections_import_segment_plan", { catalog: segmentCatalog });

  it("diffs live streams into a verdict without raw identifiers", async () => {
    const ready = await call("connections_dual_run_parity_diff", { incumbent: "segment", ...streams() });
    assert.equal(ready.status, "ready_for_cutover");
    const diff = ready.diff as { readiness_score_0_100: number; summary: { joined_by_event_id: number }; incumbent: string };
    assert.deepEqual([diff.readiness_score_0_100, diff.summary.joined_by_event_id, diff.incumbent], [100, 20, "segment"]);
    assertNoPii(ready);

    const blocked = await call("connections_dual_run_parity_diff", { incumbent: "segment", ...streams(true), thresholds: { maxSampleDiffs: 3 } });
    assert.equal(blocked.status, "blocked");
    const blockedDiff = blocked.diff as { blockers: { code: string }[]; sample_diffs: unknown[] };
    assert.ok(blockedDiff.blockers.some((b) => b.code === "missing_event_type"));
    assert.ok(blockedDiff.sample_diffs.length <= 3);
    assertNoPii(blocked);
  });

  it("synthesizes a ready cutover with Decision Cards for each switching step", async () => {
    const { diff } = await call("connections_dual_run_parity_diff", { incumbent: "segment", ...streams() });
    const { cutover_targets } = await imported();
    const res = await call("connections_synthesize_cutover", {
      incumbent: "segment", workspace_id: WORKSPACE_ID, config_sha256: "d".repeat(64), dual_run_diff: diff, cutover_targets, secrets_env_confirmed: true,
    });
    assert.equal(res.status, "cutover_ready");
    const bundle = res.bundle as { bundle_sha256: string; one_command_script: string; phases: { phase: string; steps: { action: string; decision_card: boolean }[] }[] };
    const switching = bundle.phases.flatMap((p) => p.steps).filter((s) => s.decision_card);
    const cards = res.decision_cards as { action: string; risk: string; workspace: string; payload: Record<string, unknown>; how_to_approve: string }[];
    assert.ok(switching.length > 0);
    assert.equal(cards.length, switching.length);
    assert.ok(cards.every((c) => c.risk === "high" && c.workspace === WORKSPACE_ID && c.payload.bundle_sha256 === bundle.bundle_sha256));
    assert.ok(cards.every((c) => c.action === "switch_handoff" || c.action === "enable_direct"));
    assert.match(cards[0]!.how_to_approve, /one_command_script/);
    assert.match(bundle.one_command_script, /set -euo pipefail/);
    assertNoPii(res);
    assertNoSecrets(res);
  });

  it("holds without Decision Cards or a script when parity is not ready or the diff was edited", async () => {
    const { cutover_targets } = await imported();
    const base = { incumbent: "segment", workspace_id: WORKSPACE_ID, config_sha256: "d".repeat(64), cutover_targets, secrets_env_confirmed: true };
    const { diff: blockedDiff } = await call("connections_dual_run_parity_diff", { incumbent: "segment", ...streams(true) });
    const held = await call("connections_synthesize_cutover", { ...base, dual_run_diff: blockedDiff });
    assert.equal(held.status, "cutover_held");
    assert.deepEqual(held.decision_cards, []);
    const bundle = held.bundle as { status: string; one_command_script: unknown; held_by: string[] };
    assert.deepEqual([bundle.status, bundle.one_command_script], ["held", null]);
    assert.ok(bundle.held_by.includes("parity_verdict_ready"));
    assertNoPii(held);

    const forged = await call("connections_synthesize_cutover", { ...base, dual_run_diff: { ...(blockedDiff as object), verdict: "ready_for_cutover", blockers: [], reviews: [] } });
    assert.equal(forged.status, "cutover_held");
    assert.deepEqual((forged.bundle as { held_by: string[] }).held_by, ["parity_digest_intact", "parity_verdict_ready"]);

    const garbage = await call("connections_synthesize_cutover", { ...base, dual_run_diff: { verdict: "ready_for_cutover" } });
    assert.equal(garbage.status, "invalid");
    assert.equal(isToolResultFailure(garbage), true);
    assert.ok((garbage.issues as { path: string }[]).some((i) => i.path.startsWith("dual_run_diff")));
  });

  it("rejects unknown keys and malformed input at the schema", () => {
    const diffTool = tools.get("connections_dual_run_parity_diff")!;
    const cutoverTool = tools.get("connections_synthesize_cutover")!;
    const ok = { incumbent: "segment", incumbent_stream: [], archway_stream: [] };
    assert.equal(diffTool.inputSchema.safeParse(ok).success, true);
    assert.equal(diffTool.inputSchema.safeParse({ ...ok, extra: 1 }).success, false);
    assert.equal(diffTool.inputSchema.safeParse({ ...ok, thresholds: { maxSampleDiffs: 500 } }).success, false);
    assert.equal(diffTool.inputSchema.safeParse({ ...ok, thresholds: { maxErrors: 1 } }).success, false);
    assert.equal(diffTool.inputSchema.safeParse({ ...ok, incumbent: "mparticle" }).success, false);
    const cut = { incumbent: "segment", workspace_id: WORKSPACE_ID, config_sha256: "d".repeat(64), dual_run_diff: {}, cutover_targets: [] };
    assert.equal(cutoverTool.inputSchema.safeParse(cut).success, true);
    assert.equal(cutoverTool.inputSchema.safeParse({ ...cut, admin_key: "x" }).success, false);
    assert.equal(cutoverTool.inputSchema.safeParse({ ...cut, workspace_id: undefined }).success, false);
    assert.equal(cutoverTool.inputSchema.safeParse({ ...cut, config_sha256: "nope" }).success, false);
    assert.equal(cutoverTool.inputSchema.safeParse({ ...cut, canary_pct: 0 }).success, false);
    assert.equal(cutoverTool.inputSchema.safeParse({ ...cut, soak_minutes: 4 }).success, false);
    assert.equal(cutoverTool.inputSchema.safeParse({ ...cut, cutover_targets: [{ mode: "yolo" }] }).success, false);
  });
});
