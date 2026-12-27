// View 3: tracking plan editor with enforcement, redacted violations, consent audit (blocked and withdrawn), erasure ledger.

import type { DeliveryLogEntry, EnforcementMode, ErasureSubject, PlanStatus, TrackingPlan, TrackingViolation } from "../api-client.ts";
import { badge, button, confirmDialog, el, empty, field, input, replace, select, table, when } from "../dom.ts";
import { checkPlanText, ENFORCEMENT_MODES, PLAN_STATUSES, STARTER_PLAN } from "../model/tracking-plan.ts";
import type { ViewContext } from "./context.ts";
import { section } from "./context.ts";

const ENFORCEMENT_HELP: Readonly<Record<EnforcementMode, string>> = {
  observe: "Record violations, deliver the event anyway.",
  quarantine: "Record violations and hold the event back from destinations.",
  drop: "Record violations and discard the event.",
};

export function governanceView(ctx: ViewContext): HTMLElement {
  // ---- Tracking plan editor
  const plansBox = el("div", { class: "stack" });
  const issuesBox = el("div", { class: "stack" });
  const nameInput = input({ value: STARTER_PLAN.name, autocomplete: "off" }, () => check());
  let mode: EnforcementMode = STARTER_PLAN.enforcement_mode;
  let status: PlanStatus = STARTER_PLAN.status;
  const rulesText = el("textarea", { class: "mono", spellcheck: "false", "aria-label": "Rules JSON" });
  rulesText.value = JSON.stringify(STARTER_PLAN.rules, null, 2);
  rulesText.addEventListener("input", () => check());
  const modeHelp = el("p", { class: "muted" }, ENFORCEMENT_HELP[mode]);
  const modeSelect = select(ENFORCEMENT_MODES, mode, (v) => { mode = v; replace(modeHelp, ENFORCEMENT_HELP[v]); check(); });
  const statusSelect = select(PLAN_STATUSES, status, (v) => { status = v; check(); });

  const compose = () => {
    let rules: unknown;
    try {
      rules = JSON.parse(rulesText.value);
    } catch {
      return null;
    }
    return { name: nameInput.value.trim(), status, enforcement_mode: mode, rules };
  };
  const check = () => {
    const doc = compose();
    const result = doc ? checkPlanText(JSON.stringify(doc)) : checkPlanText(rulesText.value);
    replace(issuesBox, result.ok ? el("p", { class: "status ok" }, "The plan is valid.") : el("ul", { class: "status error" }, result.issues.map((i) => el("li", undefined, el("span", { class: "mono" }, i.path || "plan"), ` ${i.message}`))));
    return result;
  };
  const loadPlan = (p: TrackingPlan) => {
    nameInput.value = p.name;
    mode = p.enforcement_mode;
    status = p.status;
    modeSelect.value = mode;
    statusSelect.value = status;
    replace(modeHelp, ENFORCEMENT_HELP[mode]);
    rulesText.value = JSON.stringify(p.rules, null, 2);
    check();
  };
  const loadPlans = async () => {
    try {
      const { tracking_plans: plans } = await ctx.api.listTrackingPlans();
      replace(plansBox, plans.length ? table(["Plan", "Status", "Enforcement", "Version", "Updated"], plans.map((p) => ({
        onSelect: () => loadPlan(p),
        cells: [p.name, badge(p.status, p.status === "active" ? "ok" : "neutral"), badge(p.enforcement_mode, p.enforcement_mode === "observe" ? "accent" : "warn"), p.version, when(p.updated_at)],
      }))) : empty("No tracking plans yet. Edit the starter plan and save it."));
      const active = plans.find((p) => p.status === "active");
      if (active) loadPlan(active);
    } catch (err) {
      ctx.fail(err, "load tracking plans");
    }
  };
  const save = async () => {
    const result = check();
    if (!result.ok) return ctx.status("Fix the plan problems before saving.", "warn");
    const plan = result.plan;
    if (plan.status === "active" && plan.enforcement_mode !== "observe") {
      const ok = await confirmDialog(`Activate with ${plan.enforcement_mode}?`, el("p", undefined, `Events that break “${plan.name}” will be ${plan.enforcement_mode === "drop" ? "discarded" : "held back from every destination"}. Activating this plan disables any other active plan.`), "Activate", { tone: "danger" });
      if (!ok) return;
    }
    try {
      const saved = await ctx.api.putTrackingPlan(plan);
      ctx.status(`Saved “${saved.name}”, version ${saved.version}.`, "ok");
      await loadPlans();
    } catch (err) {
      ctx.fail(err, "save the tracking plan");
    }
  };

  // ---- Violations
  const violationsBox = el("div", { class: "stack" });
  let violations: readonly TrackingViolation[] = [];
  let ruleFilter = "";
  const renderViolations = () => {
    const shown = violations.filter((v) => !ruleFilter || v.rule_code === ruleFilter);
    const codes = [...new Set(violations.map((v) => v.rule_code))].sort();
    replace(violationsBox,
      field("Rule", select<string>([["", "Every rule"], ...codes.map((c) => [c, c] as const)], ruleFilter, (v) => { ruleFilter = v; renderViolations(); })),
      shown.length ? table(["When", "Event", "Rule", "Action", "Path", "Event id"], shown.map((v) => ({
        cells: [when(v.occurred_at), el("span", { class: "mono" }, v.event_name), v.rule_code, badge(v.action_taken, v.action_taken === "observed" ? "accent" : "warn"), el("span", { class: "mono" }, v.sample_path ?? "—"), el("span", { class: "mono" }, v.event_id)],
      }))) : empty("No contract violations recorded."),
      el("p", { class: "muted" }, "Violations name the rule and path only. Property values are never stored."));
  };
  const loadViolations = async () => {
    try {
      violations = (await ctx.api.trackingViolations(100)).violations;
      renderViolations();
    } catch (err) {
      ctx.fail(err, "load violations");
    }
  };

  // ---- Consent audit
  const consentBox = el("div", { class: "stack" });
  let consentRows: DeliveryLogEntry[] = [];
  let nextBefore: number | null = null;
  let withdrawalsOnly = false;
  const renderConsent = () => {
    const shown = consentRows.filter((r) => !withdrawalsOnly || (r.error ?? "").startsWith("consent withdrawn"));
    replace(consentBox,
      field("Show", select<"all" | "withdrawn">([["all", "Every consent block"], ["withdrawn", "Withdrawals only"]], withdrawalsOnly ? "withdrawn" : "all", (v) => { withdrawalsOnly = v === "withdrawn"; renderConsent(); })),
      shown.length ? table(["When", "Event id", "Destination", "Reason"], shown.map((r) => ({
        cells: [when(r.createdAt), el("span", { class: "mono" }, r.eventId), el("span", { class: "mono" }, r.destinationId), r.error ?? "blocked_consent"],
      }))) : empty(withdrawalsOnly ? "No withdrawals in the loaded entries." : "No deliveries blocked by consent."),
      nextBefore ? button("Load older", () => void loadConsent(true), { class: "ghost" }) : null);
  };
  const loadConsent = async (older = false) => {
    try {
      const page = await ctx.api.deliveryLog({ status: "blocked_consent", limit: 100, ...(older && nextBefore ? { before_id: nextBefore } : {}) });
      consentRows = older ? [...consentRows, ...page.entries] : [...page.entries];
      nextBefore = page.next_before_id;
      renderConsent();
    } catch (err) {
      ctx.fail(err, "load the consent audit");
    }
  };

  // ---- Erasures
  const ledgerBox = el("div", { class: "stack" });
  const subject = { email: input({ type: "email", autocomplete: "off" }), phone: input({ type: "tel", autocomplete: "off" }), user_id: input({ autocomplete: "off" }), instance_id: input({ autocomplete: "off" }), reference: input({ autocomplete: "off", placeholder: "Ticket or request id" }) };
  const loadLedger = async () => {
    try {
      const rows = await ctx.api.listErasures();
      replace(ledgerBox, rows.length ? table(["Requested", "Reference", "Status", "Events deleted", "Deliveries cancelled", "Stopped before send", "Completed"], rows.map((r) => ({
        cells: [when(r.requested_at), r.reference ?? "—", badge(r.status, r.status === "completed" ? "ok" : "warn"), r.events_deleted, r.deliveries_cancelled, r.stopped_before_send, when(r.completed_at)],
      }))) : empty("No erasure requests."));
    } catch (err) {
      ctx.fail(err, "load erasures");
    }
  };
  const erase = async () => {
    const body: { -readonly [K in keyof ErasureSubject]: string } = {};
    for (const [key, node] of Object.entries(subject)) if (node.value.trim()) body[key as keyof ErasureSubject] = node.value.trim();
    if (!body.email && !body.phone && !body.user_id && !body.instance_id) return ctx.status("Give at least one of email, phone, user id or instance id.", "warn");
    const ok = await confirmDialog("Erase this person?", el("p", undefined, "Deletes their events, cancels pending deliveries and records a tombstone. This cannot be undone."), "Erase", { tone: "danger", typeToConfirm: "ERASE" });
    if (!ok) return;
    try {
      await ctx.api.requestErasure(body);
      for (const node of Object.values(subject)) node.value = "";
      ctx.status("Erasure recorded.", "ok");
      await loadLedger();
    } catch (err) {
      ctx.fail(err, "request the erasure");
    }
  };

  check();
  void loadPlans();
  void loadViolations();
  void loadConsent();
  void loadLedger();
  return el("div", { class: "stack" },
    el("div", { class: "split" },
      section("Tracking plan",
        el("div", { class: "row" }, field("Name", nameInput), field("Status", statusSelect), field("Enforcement", modeSelect)),
        modeHelp,
        field("Rules", rulesText),
        issuesBox,
        el("div", { class: "row" }, button("Save plan", () => void save()))),
      section("Plans", plansBox)),
    section("Contract violations", violationsBox),
    section("Consent audit", el("p", { class: "muted" }, "Deliveries the router stopped because the person's consent did not cover the destination, including withdrawals after the event."), consentBox),
    section("Erasure requests",
      el("div", { class: "row" }, field("Email", subject.email), field("Phone", subject.phone), field("User id", subject.user_id), field("Instance id", subject.instance_id), field("Reference", subject.reference)),
      el("div", { class: "row" }, button("Request erasure…", () => void erase(), { class: "danger" })),
      ledgerBox));
}
