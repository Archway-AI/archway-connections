// Offline migration tools: import a Segment, RudderStack or Elevar export and compare shadow traffic.
// Every tool is read-only. Changes they lead to come back as Decision Card proposals for a human to approve.
import { validateConnectionsConfigV1 } from "@archwayai/connections-sdk";
import { z } from "zod";
import { buildDecisionCard } from "./decision.ts";
import type { DecisionCard } from "./decision.ts";
import type { ToolAnnotations, ToolDefinition } from "./tools.ts";

type Incumbent = "segment" | "rudderstack" | "elevar";

/** What the tools read from an importer result. The SDK's `MigrationImportResult` satisfies it. */
export type MigrationImportOutcome =
  | {
    readonly ok: true;
    readonly incumbent: Incumbent;
    readonly config: unknown;
    readonly content_sha256: string;
    readonly revision: string;
    readonly required_secrets: readonly { readonly env_var: string }[];
    readonly gaps: readonly unknown[];
    readonly cutover_targets: readonly unknown[];
  }
  | { readonly ok: false; readonly incumbent: Incumbent; readonly issues: readonly unknown[] };

type CutoverStepView = {
  readonly order: number;
  readonly action: string;
  readonly decision_card: boolean;
  readonly api?: string;
  readonly mcp_tool?: string;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly detail: string;
};

/** What the tools read from a parity report. The SDK's `ShadowParityReport` satisfies it. */
export type ParityReportOutcome = {
  readonly verdict: "ready_for_cutover" | "review_required" | "blocked";
  readonly report_sha256: string;
  readonly blockers: readonly unknown[];
  readonly reviews: readonly unknown[];
  readonly cutover_plan: {
    readonly status: "ready" | "held";
    readonly held_by: readonly string[];
    readonly targets: readonly {
      readonly incumbent_destination: string;
      readonly archway_destination: string | null;
      readonly mode: string;
      readonly steps: readonly CutoverStepView[];
    }[];
  };
};

/** What the tools read from a dual-run diff. The SDK's `DualRunParityDiff` satisfies it. */
export type DualRunDiffOutcome = {
  readonly verdict: "ready_for_cutover" | "review_required" | "blocked";
  readonly diff_sha256: string;
  readonly readiness_score_0_100: number;
  readonly blockers: readonly unknown[];
  readonly reviews: readonly unknown[];
  readonly auto_rollback_triggers: readonly unknown[];
};

/** What the tools read from a cutover bundle. The SDK's `CutoverSynthesisBundle` satisfies it. */
export type CutoverBundleOutcome = {
  readonly status: "ready" | "held";
  readonly bundle_sha256: string;
  readonly held_by: readonly string[];
  readonly phases: readonly { readonly phase: string; readonly steps: readonly (CutoverStepView & { readonly cli_command?: string })[] }[];
  readonly one_command_script: string | null;
};

/** The SDK migration functions, injected so this package does not depend on an unexported SDK path. */
export type MigrationToolDeps = {
  importSegmentPlan(input: { tracking_plan?: unknown; catalog?: unknown; region?: "us" | "eu"; workspace_id?: string }): MigrationImportOutcome;
  importRudderstackConfig(input: { workspace_config?: unknown; specs?: readonly unknown[]; workspace_id?: string }): MigrationImportOutcome;
  importElevarConfig(input: { container?: unknown; workspace_id?: string }): MigrationImportOutcome;
  computeShadowParityReport(
    incumbentSample: unknown,
    archwaySample: unknown,
    options?: { incumbent?: Incumbent; targets?: readonly z.output<typeof CutoverTargetInput>[] },
  ): ParityReportOutcome;
  /** Optional until Studio wires it. Registers `connections_dual_run_parity_diff`. */
  diffDualRunEvents?(incumbentStream: unknown, archwayStream: unknown, options?: { incumbent?: Incumbent } & z.output<typeof DualRunThresholds>): DualRunDiffOutcome;
  /** Optional until Studio wires it. Registers `connections_synthesize_cutover`. Throws on input its schema rejects. */
  synthesizeCutoverPlan?(input: z.output<typeof CutoverInput>): CutoverBundleOutcome;
};

const READ_LOCAL: ToolAnnotations = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };

const WorkspaceId = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, "Invalid workspace ID")
  .describe("Workspace UUID or slug. Makes the required env var names exact.");
const ExportObject = z.record(z.string(), z.unknown());
const ExportText = z.string().min(1).max(2_000_000);

const CutoverTargetInput = z.strictObject({
  incumbent_destination: z.string().min(1).max(256),
  mode: z.enum(["segment_handoff", "direct_enable", "relay_only", "keep_incumbent"]),
  archway_destination: z.string().min(1).max(256).nullable(),
  archway_type: z.string().min(1).max(64).nullable(),
  relay_destination: z.string().min(1).max(256).nullable(),
  segment_target: z.string().min(1).max(256).nullable(),
});

const SegmentInput = z.strictObject({
  tracking_plan: ExportObject.optional().describe("Segment Public API tracking plan with rules"),
  catalog: ExportObject.optional().describe("Segment Public API { sources, destinations } export"),
  region: z.enum(["us", "eu"]).optional().describe("Region of the dedicated Segment relay source"),
  workspace_id: WorkspaceId.optional(),
});

const RudderstackInput = z.strictObject({
  workspace_config: z.union([ExportText, ExportObject]).optional().describe("RudderStack workspace config as JSON text or an object"),
  specs: z.array(z.union([ExportText, ExportObject])).max(200).optional().describe("rudder-cli events, properties and tp specs as YAML/JSON text or objects"),
  workspace_id: WorkspaceId.optional(),
});

const ElevarInput = z.strictObject({
  container: ExportObject.describe("Elevar server-side container export"),
  workspace_id: WorkspaceId.optional(),
});

const ParityInput = z.strictObject({
  incumbent: z.enum(["segment", "rudderstack", "elevar"]),
  incumbent_sample: ExportObject.describe("{ events: [...] } the incumbent delivered"),
  archway_sample: ExportObject.describe("{ events: [...] } Archway produced for the same traffic in shadow mode"),
  cutover_targets: z.array(CutoverTargetInput).max(500).optional().describe("cutover_targets from the matching import tool"),
  workspace_id: WorkspaceId.optional(),
});

const Ppm = z.number().int().min(0).max(1_000_000);
const DualRunThresholds = z.strictObject({
  maxCountDriftPpm: Ppm.optional(),
  maxRevenueDriftPpm: Ppm.optional(),
  maxMissingRatePpm: Ppm.optional(),
  maxLatencySkewMs: z.number().int().min(0).max(86_400_000).optional(),
  maxPropertyDriftRatePpm: Ppm.optional(),
  maxSampleDiffs: z.number().int().min(0).max(100).optional(),
});
const DualRunStream = z.union([z.array(ExportObject).max(100_000), z.strictObject({ events: z.array(ExportObject).max(100_000) })]);

const DualRunInput = z.strictObject({
  incumbent: z.enum(["segment", "rudderstack", "elevar"]),
  incumbent_stream: DualRunStream.describe("Events the incumbent delivered during the dual run: [...] or { events: [...] }"),
  archway_stream: DualRunStream.describe("Events Archway produced for the same traffic, with delivery_status"),
  thresholds: DualRunThresholds.optional().describe("Overrides for the ppm, latency and sample limits"),
});

const CutoverInput = z.strictObject({
  incumbent: z.enum(["segment", "rudderstack", "elevar"]),
  workspace_id: WorkspaceId,
  config_sha256: z.string().regex(/^[a-fA-F0-9]{64}$/).describe("content_sha256 of the reviewed config"),
  dual_run_diff: ExportObject.describe("The diff connections_dual_run_parity_diff returned, unmodified"),
  cutover_targets: z.array(CutoverTargetInput).max(500).describe("cutover_targets from the matching import tool"),
  canary_pct: z.number().int().min(1).max(100).optional().describe("Share of switchable targets in the canary wave (default 10)"),
  soak_minutes: z.number().int().min(5).max(1_440).optional().describe("Soak after the canary and after the handoff (default 60)"),
  min_canary_deliveries: z.number().int().min(1).max(1_000_000).optional().describe("Minimum settled deliveries required after soak before proceeding (default 1)"),
  secrets_env_confirmed: z.boolean().optional().describe("A human confirmed every required_secrets env var is provisioned"),
});

/** Paths and codes of a schema error. Values are never echoed. */
function schemaIssues(err: unknown): { path: string; code: string }[] | null {
  if (!err || typeof err !== "object" || !Array.isArray((err as { issues?: unknown }).issues)) return null;
  return ((err as { issues: { path?: readonly PropertyKey[]; code?: string }[] }).issues).map((i) => ({
    path: (i.path ?? []).map(String).join("."), code: i.code ?? "invalid",
  }));
}

const APPLY_HOW_TO =
  "Provision every env var in payload.required_env_vars. Run connections_config_diff with this config, review the plan, then run connections_config_apply with confirm=true, plan_hash and expected_revision after a human approves. Every destination starts disabled and in test mode.";
const CUTOVER_HOW_TO =
  "A human approves each card in order. Run its api call or mcp_tool with the exact body after the previous step verified. This tool never changes anything.";
const SYNTHESIS_HOW_TO =
  "A human approves every card for this bundle_sha256, then either runs each step in order or runs one_command_script with ARCHWAY_ADMIN_KEY and CONNECTIONS_URL exported. The script stops on the first failure and rolls back. This tool never changes anything.";

/** Re-validates an injected importer's config across the package boundary and attaches the apply proposal. */
function importResponse(result: MigrationImportOutcome, workspace: string | undefined) {
  if (!result.ok) return { ok: false as const, status: "invalid", incumbent: result.incumbent, issues: result.issues };
  const check = validateConnectionsConfigV1(result.config);
  if (!check.valid || check.content_sha256 !== result.content_sha256) {
    return {
      ok: false as const, status: "invalid", incumbent: result.incumbent,
      issues: check.valid ? [{ path: "content_sha256", code: "content_sha256_mismatch", message: "Generated config digest does not match its canonical form." }] : check.issues,
    };
  }
  const card: DecisionCard = buildDecisionCard({
    action: "config_apply",
    title: `Apply the ${result.incumbent} migration config`,
    summary: `Create the imported sources, tracking plan and ${result.cutover_targets.length} destination mapping(s) disabled and in test mode.`,
    risk: "medium",
    workspace: workspace ?? "{workspace}",
    impact: { gaps: result.gaps.length, required_secrets: result.required_secrets.length },
    payload: {
      incumbent: result.incumbent,
      content_sha256: result.content_sha256,
      revision: result.revision,
      required_env_vars: result.required_secrets.map((s) => s.env_var),
    },
  });
  card.how_to_approve = APPLY_HOW_TO;
  return { status: "proposal_ready", ...result, decision_card: card };
}

/**
 * Creates the four offline migration tools. Wave 3B registers them next to `createConnectionsTools()` with the
 * SDK functions as `deps`: `importSegmentPlan`, `importRudderstackConfig`, `importElevarConfig` and
 * `computeShadowParityReport` from `@archwayai/connections-sdk`. `diffDualRunEvents` and `synthesizeCutoverPlan`
 * add the two dual-run tools when present.
 */
export function createMigrationTools(deps: MigrationToolDeps): Map<string, ToolDefinition<unknown>> {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const list: ToolDefinition<any>[] = [
    {
      name: "connections_import_segment_plan",
      description:
        "Offline. Convert a Segment Tracking Plan and source/destination catalog export into a validated archway.connections.config.v1 with $secretRef placeholders, a required_secrets env checklist, destination money rules, a gap report with Segment relay recommendations, and cutover_targets. Secrets in the export are dropped. Returns a Decision Card proposal for config apply.",
      inputSchema: SegmentInput,
      annotations: READ_LOCAL,
      async execute(input: z.infer<typeof SegmentInput>) {
        return importResponse(deps.importSegmentPlan(input), input.workspace_id);
      },
    },
    {
      name: "connections_import_rudderstack_config",
      description:
        "Offline. Convert a RudderStack workspace config and rudder-cli YAML or JSON specs into a validated archway.connections.config.v1 with $secretRef placeholders, a required_secrets env checklist, and a transformation migration checklist. Transformation code and secrets are never echoed. Returns a Decision Card proposal for config apply.",
      inputSchema: RudderstackInput,
      annotations: READ_LOCAL,
      async execute(input: z.infer<typeof RudderstackInput>) {
        return importResponse(deps.importRudderstackConfig(input), input.workspace_id);
      },
    },
    {
      name: "connections_import_elevar_config",
      description:
        "Offline. Convert an Elevar Shopify server-side container into a validated archway.connections.config.v1 for a paired shop (browser pixel trust=1, Shopify engine trust=2) with Meta, GA4, Google Ads and Klaviyo money rules and a gap report for TikTok and other vendors. Secrets are dropped. Returns a Decision Card proposal for config apply.",
      inputSchema: ElevarInput,
      annotations: READ_LOCAL,
      async execute(input: z.infer<typeof ElevarInput>) {
        return importResponse(deps.importElevarConfig(input), input.workspace_id);
      },
    },
    {
      name: "connections_shadow_parity_report",
      description:
        "Offline. Compare an incumbent delivery sample with Archway's shadow sample: event counts, name normalization, revenue and refund minor-unit deltas (0.1% limit), identifier hash parity and consent-gate deltas. Returns ready_for_cutover, review_required or blocked with explicit blockers, a cutover_plan, and Decision Card proposals for each cutover step only when ready. Output holds no raw identifiers or hashes.",
      inputSchema: ParityInput,
      annotations: READ_LOCAL,
      async execute(input: z.infer<typeof ParityInput>) {
        const report = deps.computeShadowParityReport(input.incumbent_sample, input.archway_sample, {
          incumbent: input.incumbent, ...(input.cutover_targets ? { targets: input.cutover_targets } : {}),
        });
        if (report.verdict !== "ready_for_cutover") {
          return { status: "cutover_held", report, decision_cards: [] };
        }
        const decision_cards = report.cutover_plan.targets.flatMap((target) =>
          target.steps.filter((step) => step.decision_card && step.action !== "rollback").map((step) => {
            const card = buildDecisionCard({
              action: step.action,
              title: `${step.action === "switch_handoff" ? "Switch" : "Enable"} "${target.incumbent_destination}" on Archway`,
              summary: step.detail,
              risk: "high",
              workspace: input.workspace_id ?? "{workspace}",
              impact: { incumbent: input.incumbent, incumbent_destination: target.incumbent_destination, archway_destination: target.archway_destination, mode: target.mode },
              preview: { verdict: report.verdict, report_sha256: report.report_sha256 },
              payload: {
                report_sha256: report.report_sha256,
                step: step.order,
                ...(step.api ? { api: step.api } : {}),
                ...(step.mcp_tool ? { mcp_tool: step.mcp_tool } : {}),
                body: step.body ?? {},
              },
            });
            card.how_to_approve = CUTOVER_HOW_TO;
            return card;
          }));
        return { status: "cutover_ready", report, decision_cards };
      },
    },
  ];
  const { diffDualRunEvents, synthesizeCutoverPlan } = deps;
  if (diffDualRunEvents) {
    list.push({
      name: "connections_dual_run_parity_diff",
      description:
        "Offline. Join live incumbent and Archway event streams by event_id, then by order ID for purchases and refunds, and diff them event by event: counts, revenue/tax/shipping/refund minor-unit drift, identifier hash parity, consent divergence, property key drift and received_at latency skew. Returns ready_for_cutover, review_required or blocked with a 0-100 readiness score, blockers, and auto_rollback_triggers for connections_synthesize_cutover. Output holds no raw identifiers, hashes, order IDs or property values.",
      inputSchema: DualRunInput,
      annotations: READ_LOCAL,
      async execute(input: z.infer<typeof DualRunInput>) {
        const diff = diffDualRunEvents(input.incumbent_stream, input.archway_stream, { incumbent: input.incumbent, ...input.thresholds });
        return { status: diff.verdict, diff };
      },
    });
  }
  if (synthesizeCutoverPlan) {
    list.push({
      name: "connections_synthesize_cutover",
      description:
        "Offline. Turn an unmodified connections_dual_run_parity_diff result and import cutover_targets into one cutover bundle: preflight checks, canary, handoff, verify and retire_incumbent phases, a fail-fast bash script that reads $ARCHWAY_ADMIN_KEY, and a rollback plan with auto_rollback_triggers. Fails closed: unless the diff is intact and ready_for_cutover, has no consent violation, secrets_env_confirmed is true and a target can switch, it returns held with no switching step, no script and no Decision Cards.",
      inputSchema: CutoverInput,
      annotations: READ_LOCAL,
      async execute(input: z.infer<typeof CutoverInput>) {
        let bundle: CutoverBundleOutcome;
        try {
          bundle = synthesizeCutoverPlan(input);
        } catch (err) {
          const issues = schemaIssues(err);
          if (!issues) throw err;
          return { ok: false as const, status: "invalid", issues };
        }
        if (bundle.status !== "ready") return { status: "cutover_held", bundle, decision_cards: [] };
        const decision_cards = bundle.phases.flatMap(({ phase, steps }) => steps.filter((step) => step.decision_card).map((step) => {
          const card = buildDecisionCard({
            action: step.action,
            title: `${phase === "canary" ? "Canary" : "Hand off"}: ${step.action === "switch_handoff" ? "switch" : "enable"} an Archway destination`,
            summary: step.detail,
            risk: "high",
            workspace: input.workspace_id,
            impact: { incumbent: input.incumbent, phase },
            preview: { bundle_sha256: bundle.bundle_sha256 },
            payload: { bundle_sha256: bundle.bundle_sha256, step: step.order, ...(step.api ? { api: step.api } : {}), body: step.body ?? {} },
          });
          card.how_to_approve = SYNTHESIS_HOW_TO;
          return card;
        }));
        return { status: "cutover_ready", bundle, decision_cards };
      },
    });
  }
  return new Map(list.map((tool) => [tool.name, tool as ToolDefinition<unknown>]));
}
