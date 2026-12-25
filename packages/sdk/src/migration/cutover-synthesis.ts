// One-command cutover: turn a ready dual-run diff and the importer's cutover targets into an ordered plan, a
// fail-fast bash script and an instant rollback. Pure and deterministic. Fails closed: anything short of a
// verified ready diff yields a held bundle with no traffic-switching step and no script.
import { createHash } from "node:crypto";
import { z } from "zod";
import { canonicalJsonV1 } from "../config-v1.ts";
import type { AutoRollbackTrigger } from "./dual-run-diff.ts";
import { compareCodePoints, MIGRATION_ADAPTERS } from "./types.ts";
import type { ArchwayDestinationType, CutoverTarget } from "./types.ts";

const Hex64 = z.string().regex(/^[a-fA-F0-9]{64}$/).transform((s) => s.toLowerCase());
const Name = z.string().min(1).max(256);

export const CutoverTargetSchema = z.strictObject({
  incumbent_destination: Name,
  mode: z.enum(["segment_handoff", "direct_enable", "relay_only", "keep_incumbent"]),
  archway_destination: Name.nullable(),
  archway_type: z.enum(Object.keys(MIGRATION_ADAPTERS) as [ArchwayDestinationType, ...ArchwayDestinationType[]]).nullable(),
  relay_destination: Name.nullable(),
  segment_target: Name.nullable(),
}).superRefine((t, ctx) => {
  const need = t.mode === "segment_handoff" ? (["archway_destination", "relay_destination", "segment_target"] as const)
    : t.mode === "direct_enable" ? (["archway_destination"] as const) : [];
  for (const key of need) if (t[key] === null) ctx.addIssue({ code: "custom", path: [key], message: `${t.mode} needs ${key}` });
});

const AutoRollbackTriggerSchema = z.strictObject({
  metric: z.enum(["delivery_error_rate_ppm", "revenue_drift_ppm", "missing_event_ppm", "consent_gate_violations"]),
  comparator: z.literal("gt"),
  threshold: z.number().int().min(0),
  observed: z.number().min(0),
  unit: z.enum(["ppm", "count"]),
});

/** The fields of a `DualRunParityDiff` the synthesizer reads. Other fields pass through so the digest can be re-checked. */
export const DualRunDiffEnvelopeSchema = z.looseObject({
  diff_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  verdict: z.enum(["ready_for_cutover", "review_required", "blocked"]),
  incumbent: z.enum(["segment", "rudderstack", "elevar"]).nullable().optional(),
  blockers: z.array(z.looseObject({ code: z.string().min(1) })),
  reviews: z.array(z.looseObject({ code: z.string().min(1) })),
  consent_divergence: z.looseObject({ violations: z.number().int().min(0) }),
  auto_rollback_triggers: z.array(AutoRollbackTriggerSchema).min(1),
});

export const CutoverSynthesisInputSchema = z.strictObject({
  incumbent: z.enum(["segment", "rudderstack", "elevar"]),
  workspace_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/, "Invalid workspace ID"),
  /** `content_sha256` of the reviewed config. The script refuses to switch unless the workspace serves exactly it. */
  config_sha256: Hex64,
  dual_run_diff: DualRunDiffEnvelopeSchema,
  cutover_targets: z.array(CutoverTargetSchema).max(500),
  /** Share of switchable targets moved in the canary wave, rounded up to at least one. */
  canary_pct: z.number().int().min(1).max(100).default(10),
  soak_minutes: z.number().int().min(5).max(1_440).default(60),
  /** Minimum settled deliveries required on each canary/verified destination after soak before proceeding (fail-closed). */
  min_canary_deliveries: z.number().int().min(1).max(1_000_000).default(1),
  /** Largest share of queued deliveries, queued / (settled + queued), a destination may show after soak. Above it the script fails closed and rolls back. */
  max_queued_ratio: z.number().min(0).max(1).default(0.5),
  /** A human confirmed every env var in the importer's required_secrets checklist is provisioned on the server. */
  secrets_env_confirmed: z.boolean().default(false),
});

export type CutoverSynthesisInput = z.input<typeof CutoverSynthesisInputSchema>;

export type PreflightCheckId =
  | "parity_digest_intact" | "parity_verdict_ready" | "zero_consent_blockers" | "secrets_env_confirmed" | "cutover_targets_present" | "config_digest_match";

export type PreflightCheck = {
  readonly id: PreflightCheckId;
  /** `at_run`: the script checks it against the live workspace before switching anything. */
  readonly status: "pass" | "fail" | "at_run";
  readonly detail: string;
};

export type CutoverPhaseName = "preflight" | "canary" | "handoff" | "verify" | "retire_incumbent";

export type CutoverSynthesisAction =
  | "verify_parity_digest" | "verify_config_digest" | "check_destination_health" | "preview_handoff" | "switch_handoff"
  | "enable_direct" | "soak" | "verify" | "keep_relay" | "keep_incumbent" | "disable_incumbent" | "rollback_handoff" | "disable_direct";

export type CutoverSynthesisStep = {
  readonly order: number;
  readonly action: CutoverSynthesisAction;
  readonly decision_card: boolean;
  readonly api?: string;
  readonly mcp_tool?: string;
  readonly body?: Readonly<Record<string, unknown>>;
  readonly cli_command?: string;
  readonly detail: string;
};

export type CutoverPhase = { readonly phase: CutoverPhaseName; readonly steps: readonly CutoverSynthesisStep[] };

export type CutoverSynthesisBundle = {
  /** SHA-256 of the canonical bundle body, script included. A Decision Card approves exactly this bundle. */
  readonly bundle_sha256: string;
  readonly status: "ready" | "held";
  readonly held_by: readonly string[];
  readonly incumbent: "segment" | "rudderstack" | "elevar";
  readonly workspace_id: string;
  readonly config_sha256: string;
  readonly dual_run_diff_sha256: string;
  readonly canary_pct: number;
  readonly soak_minutes: number;
  readonly preflight_checks: readonly PreflightCheck[];
  readonly phases: readonly CutoverPhase[];
  /** Bash that runs the whole cutover. `null` unless `status` is "ready". Reads the key from `$ARCHWAY_ADMIN_KEY`. */
  readonly one_command_script: string | null;
  readonly rollback_plan: { readonly steps: readonly CutoverSynthesisStep[]; readonly auto_rollback_triggers: readonly AutoRollbackTrigger[] };
};

const PHASES: readonly CutoverPhaseName[] = ["preflight", "canary", "handoff", "verify", "retire_incumbent"];
const ADMIN = "/admin/v1/workspaces/{workspace}";
const CLI = "archway-connections --admin-key-env ARCHWAY_ADMIN_KEY";

const sha256 = (value: string): string => createHash("sha256").update(value, "utf8").digest("hex");
/** Single-quotes a value for bash. */
const shq = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;
const idOf = (name: string): string => `{id of "${name}"}`;

type Switchable = CutoverTarget & { readonly mode: "segment_handoff" | "direct_enable"; readonly archway_destination: string };

function isSwitchable(t: CutoverTarget): t is Switchable {
  return (t.mode === "segment_handoff" || t.mode === "direct_enable") && t.archway_destination !== null;
}

type StepDraft = Omit<CutoverSynthesisStep, "order">;

function handoffBody(t: Switchable, to: "direct" | "segment"): Record<string, unknown> {
  return { direct_id: idOf(t.archway_destination), target: t.segment_target, to };
}

const handoffApi = (t: Switchable) => `POST ${ADMIN}/destinations/${idOf(t.relay_destination ?? "")}/segment-handoff`;

type PostSwitchCheck = { readonly minDeliveries: number; readonly maxQueuedRatio: number; readonly switchedAt: "canary" | "handoff" };

/** A post-switch check counts only deliveries created since that wave's switch, through `?since=`. */
function healthStep(name: string, workspace: string, healthHours: number, post?: PostSwitchCheck): StepDraft {
  const window = post ? `since the ${post.switchedAt} switch (within ${healthHours}h)` : `over ${healthHours}h`;
  const postClause = post
    ? ` with at least ${post.minDeliveries} settled delivery(ies) and a queued share of at most ${post.maxQueuedRatio} (fails closed on null success_rate or retries-only)`
    : "";
  return {
    action: "check_destination_health", decision_card: false,
    api: `GET ${ADMIN}/destinations/${idOf(name)}/health?hours=${healthHours}${post ? `&since={${post.switchedAt} switch time}` : ""}`,
    cli_command: `${CLI} health ${shq(workspace)} ${shq(idOf(name))} --hours ${healthHours}`,
    detail: `"${name}" must not need reauth or be paused, and its error rate ${window} must stay at or below the delivery_error_rate_ppm trigger${postClause}.`,
  };
}

function switchSteps(t: Switchable): StepDraft[] {
  if (t.mode === "segment_handoff") {
    return [
      { action: "preview_handoff", decision_card: false, api: handoffApi(t), body: handoffBody(t, "direct"), detail: `Read-only preview of "${t.segment_target}" on relay "${t.relay_destination}". Returns the revision to apply.` },
      { action: "switch_handoff", decision_card: true, api: handoffApi(t), body: { ...handoffBody(t, "direct"), revision: "{revision from the preview}" }, detail: `Move "${t.segment_target}" from relay "${t.relay_destination}" to "${t.archway_destination}" in one transaction. Unsettled deliveries or a stale revision return HTTP 409.` },
    ];
  }
  return [{ action: "enable_direct", decision_card: true, api: `PATCH ${ADMIN}/destinations/${idOf(t.archway_destination)}`, body: { enabled: true, test_mode: false }, detail: `Enable "${t.archway_destination}" live in place of "${t.incumbent_destination}".` }];
}

function rollbackSteps(t: Switchable, incumbent: string): StepDraft[] {
  if (t.mode === "segment_handoff") {
    return [{ action: "rollback_handoff", decision_card: true, api: handoffApi(t), body: { ...handoffBody(t, "segment"), revision: "{revision from a rollback preview}", allow_unsettled_rollback: true }, detail: `Preview, then apply, the handoff of "${t.segment_target}" back to relay "${t.relay_destination}". Drops unsent pending direct deliveries as handoff_rollback; any maybe_delivered rows stay until settled via POST ${ADMIN}/destinations/${idOf(t.archway_destination)}/settle-ambiguous.` }];
  }
  return [{ action: "disable_direct", decision_card: true, api: `PATCH ${ADMIN}/destinations/${idOf(t.archway_destination)}`, body: { enabled: false }, detail: `Disable "${t.archway_destination}" and turn "${t.incumbent_destination}" back on in ${incumbent}.` }];
}

function retireDetail(t: Switchable, incumbent: string): string {
  return t.mode === "segment_handoff"
    ? `Remove "${t.incumbent_destination}" from ${incumbent} once the soak window is clean; the relay no longer forwards it.`
    : `Turn off "${t.incumbent_destination}" in ${incumbent} so each event is sent once.`;
}

const JS_READ = `let s="";process.stdin.on("data",(d)=>{s+=d}).on("end",()=>{`;

function buildScript(
  input: { workspace_id: string; config_sha256: string; incumbent: string; soak_minutes: number; canary_pct: number; min_canary_deliveries: number; max_queued_ratio: number; dual_run_diff_sha256: string },
  canary: readonly Switchable[],
  rest: readonly Switchable[],
  errorLimitPpm: number,
  healthHours: number,
): string {
  const all = [...canary, ...rest];
  const lines: string[] = [
    "#!/usr/bin/env bash",
    `# Archway cutover from ${input.incumbent}. Generated by synthesizeCutoverPlan; review the bundle before running.`,
    `# Dual-run diff ${input.dual_run_diff_sha256}. Config ${input.config_sha256}.`,
    `# Canary: ${canary.length} of ${all.length} target(s) (${input.canary_pct}%), then a ${input.soak_minutes} minute soak (health window ${healthHours}h from each switch, min ${input.min_canary_deliveries} settled delivery(ies), max queued ratio ${input.max_queued_ratio}). Needs bash 3.2+, curl and node.`,
    "# Any failure, Ctrl-C or unhealthy check after the first switch rolls back every switched target.",
    "set -euo pipefail",
    `: "\${ARCHWAY_ADMIN_KEY:?export ARCHWAY_ADMIN_KEY (Admin API key) first}"`,
    `: "\${CONNECTIONS_URL:?export CONNECTIONS_URL (Connections server base URL) first}"`,
    `WS=${shq(input.workspace_id)}`,
    `BASE="\${CONNECTIONS_URL%/}/admin/v1/workspaces/\${WS}"`,
    `CONFIG_SHA256=${shq(input.config_sha256)}`,
    `ERROR_RATE_LIMIT_PPM=${errorLimitPpm}`,
    `HEALTH_HOURS=${healthHours}`,
    `MIN_CANARY_DELIVERIES=${input.min_canary_deliveries}`,
    `MAX_QUEUED_RATIO=${input.max_queued_ratio}`,
    `SOAK_SECONDS=${input.soak_minutes * 60}`,
    "",
    "# The key goes to curl on a file descriptor, never on the command line.",
    "api() { # METHOD PATH [JSON_BODY]",
    `  if [ $# -ge 3 ]; then`,
    `    curl -fsS -X "$1" -H @<(printf 'authorization: Bearer %s\\n' "$ARCHWAY_ADMIN_KEY") -H 'content-type: application/json' --data-binary "$3" "\${BASE}$2"`,
    "  else",
    `    curl -fsS -X "$1" -H @<(printf 'authorization: Bearer %s\\n' "$ARCHWAY_ADMIN_KEY") -H 'content-type: application/json' "\${BASE}$2"`,
    "  fi",
    "}",
    "config_digest() {",
    `  curl -fsS -o /dev/null -D - -H @<(printf 'authorization: Bearer %s\\n' "$ARCHWAY_ADMIN_KEY") "\${BASE}/config/export" | tr -d '\\r' | awk 'tolower($1)=="x-archway-config-sha256:" {print $2}'`,
    "}",
    "jget() { # FIELD: print one top-level field of the JSON on stdin",
    `  node -e '${JS_READ}const v=JSON.parse(s)[process.argv[1]];if(v===undefined||v===null)process.exit(3);process.stdout.write(String(v))})' "$1"`,
    "}",
    "obj() { # KEY=VALUE...: print a JSON object of strings",
    `  node -e 'const o={};for(const a of process.argv.slice(1)){const i=a.indexOf("=");o[a.slice(0,i)]=a.slice(i+1)}process.stdout.write(JSON.stringify(o))' "$@"`,
    "}",
    "dest_id() { # NAME",
    `  api GET /destinations | node -e '${JS_READ}const m=JSON.parse(s).filter((d)=>d.name===process.argv[1]);if(m.length!==1){console.error("expected one destination named "+JSON.stringify(process.argv[1]));process.exit(3)}process.stdout.write(m[0].id)})' "$1"`,
    "}",
    "now_iso() {",
    `  node -e 'process.stdout.write(new Date().toISOString())'`,
    "}",
    "health_ok() { # DESTINATION_ID [MIN_SETTLED_DELIVERIES] [SINCE_ISO]",
    `  local min_settled="\${2:-0}" query="hours=\${HEALTH_HOURS}"`,
    `  if [ -n "\${3:-}" ]; then query="\${query}&since=$(node -e 'process.stdout.write(encodeURIComponent(process.argv[1]))' "$3")"; fi`,
    `  api GET "/destinations/$1/health?\${query}" | node -e '${JS_READ}const h=JSON.parse(s);const maxPpm=Number(process.argv[1]);const minSettled=Number(process.argv[2]);const maxQueuedRatio=Number(process.argv[3]);if(h.needs_reauth||h.paused){console.error("destination unhealthy: needs_reauth or paused");process.exit(4)}const c=h.counts||{};const delivered=Number(c.delivered||0);const failed=Number(c.dead||0)+Number(c.dropped||0);const queued=Number((h.queue&&h.queue.pending)||c.pending||0)+Number((h.queue&&h.queue.in_flight)||c.in_flight||0);const settled=delivered+failed;if(minSettled>0){if(h.success_rate===null||h.success_rate===undefined){console.error("destination unhealthy: no settled deliveries after soak (queued="+queued+")");process.exit(4)}if(h.counts&&settled<minSettled){console.error("destination unhealthy: settled deliveries "+settled+" < "+minSettled+" (queued="+queued+")");process.exit(4)}if(h.counts&&delivered===0&&queued>0){console.error("destination unhealthy: all "+queued+" deliveries still queued/retrying");process.exit(4)}if(settled+queued>0&&queued/(settled+queued)>maxQueuedRatio){console.error("destination unhealthy: queued ratio "+(queued/(settled+queued)).toFixed(4)+" > max_queued_ratio "+maxQueuedRatio+" (queued="+queued+", settled="+settled+")");process.exit(4)}}if(h.success_rate!==null&&h.success_rate!==undefined){const ppm=Math.round((1-h.success_rate)*1e6);if(ppm>maxPpm){console.error("destination unhealthy: error rate "+ppm+" ppm");process.exit(4)}}})' "$ERROR_RATE_LIMIT_PPM" "$min_settled" "$MAX_QUEUED_RATIO"`,
    "}",
    "handoff() { # RELAY_ID DIRECT_ID TARGET TO [ALLOW_UNSETTLED_ROLLBACK]",
    "  local rev applied allow=\"${5:-false}\"",
    `  rev=$(api POST "/destinations/$1/segment-handoff" "$(node -e 'const [d,t,to,a]=process.argv.slice(1);const b={direct_id:d,target:t,to};if(to==="segment"&&a==="true")b.allow_unsettled_rollback=true;process.stdout.write(JSON.stringify(b))' "$2" "$3" "$4" "$allow")" | jget revision)`,
    `  applied=$(api POST "/destinations/$1/segment-handoff" "$(node -e 'const [d,t,to,r,a]=process.argv.slice(1);const b={direct_id:d,target:t,to,revision:r};if(to==="segment"&&a==="true")b.allow_unsettled_rollback=true;process.stdout.write(JSON.stringify(b))' "$2" "$3" "$4" "$rev" "$allow")" | jget applied)`,
    `  [ "$applied" = true ]`,
    "}",
    "",
    "SWITCHED=()",
    "# An EXIT trap, unlike ERR, is not inherited by $(...) subshells, so the rollback runs once.",
    "on_exit() {",
    "  local status=$?",
    `  if [ "$status" -ne 0 ] && [ "\${#SWITCHED[@]}" -gt 0 ]; then`,
    "    set +e",
    `    echo "rolling back \${#SWITCHED[@]} target(s)" >&2`,
    `    for ((i=\${#SWITCHED[@]}-1; i>=0; i--)); do "\${SWITCHED[i]}" || echo "\${SWITCHED[i]} failed; finish that rollback by hand" >&2; done`,
    "  fi",
    `  exit "$status"`,
    "}",
  ];
  all.forEach((t, i) => {
    const n = i + 1;
    if (t.mode === "segment_handoff") {
      const target = shq(t.segment_target ?? "");
      lines.push(
        `switch_${n}() { SWITCHED+=(rollback_${n}); handoff "$RELAY_${n}" "$DIRECT_${n}" ${target} direct; }`,
        `rollback_${n}() { handoff "$RELAY_${n}" "$DIRECT_${n}" ${target} segment true; }`,
      );
    } else {
      lines.push(
        `switch_${n}() { SWITCHED+=(rollback_${n}); api PATCH "/destinations/$DIRECT_${n}" '{"enabled":true,"test_mode":false}' >/dev/null; }`,
        `rollback_${n}() { api PATCH "/destinations/$DIRECT_${n}" '{"enabled":false}' >/dev/null; echo ${shq(`turn "${t.incumbent_destination}" back on in ${input.incumbent}`)} >&2; }`,
      );
    }
  });
  const say = (text: string) => `echo ${shq(text)} >&2`;
  const healthPreflight = (targets: readonly Switchable[]) => targets.map((t) => `health_ok "$DIRECT_${all.indexOf(t) + 1}" 0`);
  // Each target's post-soak window starts at its own wave's switch, so deliveries from before the switch never count.
  const switchedAt = (t: Switchable) => (canary.includes(t) ? "$CANARY_SWITCHED_AT" : "$HANDOFF_SWITCHED_AT");
  const healthPostSoak = (targets: readonly Switchable[]) =>
    targets.map((t) => `health_ok "$DIRECT_${all.indexOf(t) + 1}" "$MIN_CANARY_DELIVERIES" "${switchedAt(t)}"`);
  lines.push(
    "trap on_exit EXIT",
    "trap 'exit 130' INT TERM",
    "",
    say("preflight: workspace config digest"),
    `[ "$(config_digest)" = "$CONFIG_SHA256" ] || { echo "the workspace config digest does not match the reviewed config" >&2; exit 1; }`,
    ...all.flatMap((t, i) => [
      ...(t.mode === "segment_handoff" ? [`RELAY_${i + 1}=$(dest_id ${shq(t.relay_destination ?? "")})`] : []),
      `DIRECT_${i + 1}=$(dest_id ${shq(t.archway_destination)})`,
    ]),
    ...healthPreflight(all),
    say(`canary: ${canary.length} of ${all.length} target(s)`),
    "CANARY_SWITCHED_AT=$(now_iso)",
    ...canary.map((t) => `switch_${all.indexOf(t) + 1}`),
    say(`soak: ${input.soak_minutes} minutes`),
    `sleep "$SOAK_SECONDS"`,
    ...healthPostSoak(canary),
    say("handoff"),
    "HANDOFF_SWITCHED_AT=$(now_iso)",
    ...rest.map((t) => `switch_${all.indexOf(t) + 1}`),
    say(`verify: ${input.soak_minutes} minutes`),
    `sleep "$SOAK_SECONDS"`,
    ...healthPostSoak(all),
    say(`cutover complete. Re-run connections_dual_run_parity_diff on post-cutover traffic, then retire ${input.incumbent} by hand:`),
    ...all.map((t) => say(`  - ${retireDetail(t, input.incumbent)}`)),
  );
  return `${lines.join("\n")}\n`;
}

/**
 * Builds the cutover bundle for one workspace. Throws on input that fails `CutoverSynthesisInputSchema`.
 * Returns `status: "held"` with no switching steps, no rollback steps and no script unless the dual-run diff is
 * intact and ready, has no consent violation, the secrets checklist is confirmed and at least one target can switch.
 */
export function synthesizeCutoverPlan(raw: CutoverSynthesisInput): CutoverSynthesisBundle {
  const input = CutoverSynthesisInputSchema.parse(raw);
  const diff = input.dual_run_diff;
  const { diff_sha256: claimed, ...diffBody } = diff;
  const intact = sha256(canonicalJsonV1(diffBody)) === claimed;
  const consentBlockers = diff.blockers.filter((b) => b.code.startsWith("consent")).length;
  const targets = [...input.cutover_targets].sort((a, b) => compareCodePoints(a.incumbent_destination, b.incumbent_destination));
  const switchable = targets.filter(isSwitchable);
  const seenSwitchableDest = new Set<string>();
  const duplicateSwitchableDests = new Set<string>();
  for (const t of switchable) {
    if (seenSwitchableDest.has(t.archway_destination)) duplicateSwitchableDests.add(t.archway_destination);
    else seenSwitchableDest.add(t.archway_destination);
  }
  const triggersClean = diff.auto_rollback_triggers.every((t) => t.observed <= t.threshold);
  const incumbentMatches = diff.incumbent === undefined || diff.incumbent === null || diff.incumbent === input.incumbent;
  const findingsClear = diff.blockers.length === 0 && diff.reviews.length === 0;
  const parityReady = diff.verdict === "ready_for_cutover" && findingsClear && triggersClean && incumbentMatches;
  const parityProblems: string[] = [];
  if (diff.verdict !== "ready_for_cutover") parityProblems.push(`Dual-run verdict is ${diff.verdict}.`);
  if (!findingsClear) parityProblems.push(`${diff.blockers.length} blocker(s) and ${diff.reviews.length} review(s) remain.`);
  if (!triggersClean) parityProblems.push("One or more auto_rollback_triggers exceed their threshold.");
  if (!incumbentMatches) parityProblems.push(`Dual-run diff incumbent "${diff.incumbent}" does not match cutover incumbent "${input.incumbent}".`);

  const preflight_checks: PreflightCheck[] = [
    { id: "parity_digest_intact", status: intact ? "pass" : "fail", detail: intact ? "diff_sha256 matches the canonical diff body." : "diff_sha256 does not match the diff body. Re-run connections_dual_run_parity_diff." },
    { id: "parity_verdict_ready", status: parityReady ? "pass" : "fail", detail: parityReady ? `Dual-run verdict is ${diff.verdict}.` : parityProblems.join(" ") },
    { id: "zero_consent_blockers", status: diff.consent_divergence.violations === 0 && consentBlockers === 0 ? "pass" : "fail", detail: `${diff.consent_divergence.violations} consent-gate violation(s), ${consentBlockers} consent blocker(s).` },
    { id: "secrets_env_confirmed", status: input.secrets_env_confirmed ? "pass" : "fail", detail: input.secrets_env_confirmed ? "A human confirmed the required_secrets env checklist." : "Confirm every required_secrets env var is provisioned on the server, then set secrets_env_confirmed." },
    {
      id: "cutover_targets_present",
      status: switchable.length > 0 && duplicateSwitchableDests.size === 0 ? "pass" : "fail",
      detail: duplicateSwitchableDests.size > 0
        ? `Duplicate switchable archway_destination target(s): ${[...duplicateSwitchableDests].sort(compareCodePoints).join(", ")}.`
        : `${switchable.length} of ${targets.length} target(s) can switch to Archway.`,
    },
    { id: "config_digest_match", status: "at_run", detail: `The script stops unless GET config/export returns x-archway-config-sha256 ${input.config_sha256}.` },
  ];
  const failed = preflight_checks.filter((c) => c.status === "fail").map((c) => c.id);
  const ready = failed.length === 0;
  const held_by = ready ? [] : [...failed, ...[...new Set([...diff.blockers, ...diff.reviews].map((f) => `parity:${f.code}`))].sort(compareCodePoints)];

  const canarySize = Math.max(1, Math.ceil((switchable.length * input.canary_pct) / 100));
  const canary = ready ? switchable.slice(0, canarySize) : [];
  const rest = ready ? switchable.slice(canarySize) : [];
  const switched = [...canary, ...rest];
  const triggers = diff.auto_rollback_triggers;
  const healthHours = Math.min(24, Math.max(1, Math.ceil(input.soak_minutes / 60)));
  const soakStep = (what: string): StepDraft => ({
    action: "soak", decision_card: false, body: { soak_minutes: input.soak_minutes, auto_rollback_triggers: triggers.map((t) => t.metric) },
    detail: `Wait ${input.soak_minutes} minutes, then check ${what}. Any auto_rollback_triggers value above its threshold runs the rollback plan.`,
  });

  const drafts: Record<CutoverPhaseName, StepDraft[]> = {
    preflight: [
      { action: "verify_parity_digest", decision_card: false, mcp_tool: "connections_dual_run_parity_diff", detail: `Dual-run diff ${diff.diff_sha256} is ${intact ? "intact" : "not intact"} and ${diff.verdict}.` },
      { action: "verify_config_digest", decision_card: false, api: `GET ${ADMIN}/config/export`, cli_command: `${CLI} config export ${shq(input.workspace_id)}`, detail: `The x-archway-config-sha256 response header must equal ${input.config_sha256}.` },
      ...switchable.map((t) => healthStep(t.archway_destination, input.workspace_id, healthHours)),
    ],
    canary: ready ? [...canary.flatMap(switchSteps), soakStep("the canary destinations' health")] : [],
    handoff: ready ? [
      ...rest.flatMap(switchSteps),
      ...targets.filter((t) => !isSwitchable(t)).map((t): StepDraft => t.mode === "relay_only"
        ? { action: "keep_relay", decision_card: false, detail: `Keep "${t.segment_target}" on relay "${t.relay_destination}" until a direct adapter exists.` }
        : { action: "keep_incumbent", decision_card: false, detail: `Leave "${t.incumbent_destination}" running in ${input.incumbent}. Archway cannot carry it yet.` }),
    ] : [],
    verify: ready ? [
      soakStep("every switched destination's health"),
      ...switched.map((t) => ({
        ...healthStep(t.archway_destination, input.workspace_id, healthHours, {
          minDeliveries: input.min_canary_deliveries, maxQueuedRatio: input.max_queued_ratio, switchedAt: canary.includes(t) ? "canary" : "handoff",
        }),
        action: "verify" as const,
      })),
      { action: "verify", decision_card: false, mcp_tool: "connections_dual_run_parity_diff", detail: "Diff post-cutover traffic against the incumbent's last export; every auto_rollback_triggers value must stay at or below its threshold." },
    ] : [],
    retire_incumbent: ready ? switched.map((t) => ({ action: "disable_incumbent", decision_card: false, detail: retireDetail(t, input.incumbent) })) : [],
  };
  let order = 0;
  const number = (s: StepDraft): CutoverSynthesisStep => ({ order: ++order, ...s });
  const phases: CutoverPhase[] = PHASES.map((phase) => ({ phase, steps: drafts[phase].map(number) }));
  const rollbackDrafts = [...switched].reverse().flatMap((t) => rollbackSteps(t, input.incumbent));
  order = 0;

  const body: Omit<CutoverSynthesisBundle, "bundle_sha256"> = {
    status: ready ? "ready" : "held",
    held_by,
    incumbent: input.incumbent,
    workspace_id: input.workspace_id,
    config_sha256: input.config_sha256,
    dual_run_diff_sha256: diff.diff_sha256,
    canary_pct: input.canary_pct,
    soak_minutes: input.soak_minutes,
    preflight_checks,
    phases,
    one_command_script: ready
      ? buildScript({ ...input, dual_run_diff_sha256: diff.diff_sha256 }, canary, rest, triggers.find((t) => t.metric === "delivery_error_rate_ppm")?.threshold ?? 0, healthHours)
      : null,
    rollback_plan: { steps: rollbackDrafts.map(number), auto_rollback_triggers: triggers },
  };
  return { ...body, bundle_sha256: sha256(canonicalJsonV1(body)) };
}
