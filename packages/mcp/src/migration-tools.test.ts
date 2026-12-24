import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeShadowParityReport, importElevarConfig, importRudderstackConfig, importSegmentPlan,
} from "../../sdk/src/migration/index.ts";
import {
  elevarContainer, rudderPlanYaml, rudderWorkspaceConfig, SECRETS, segmentCatalog, segmentTrackingPlan, WORKSPACE_ID,
} from "../../sdk/src/migration/fixtures.test.ts";
import { createMigrationTools } from "./migration-tools.ts";
import type { MigrationToolDeps } from "./migration-tools.ts";
import { isToolResultFailure } from "./tools.ts";
import type { ToolContext } from "./tools.ts";

const deps: MigrationToolDeps = { importSegmentPlan, importRudderstackConfig, importElevarConfig, computeShadowParityReport };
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
  it("exposes four read-only offline tools", () => {
    assert.deepEqual([...tools.keys()].sort(), [
      "connections_import_elevar_config",
      "connections_import_rudderstack_config",
      "connections_import_segment_plan",
      "connections_shadow_parity_report",
    ]);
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
