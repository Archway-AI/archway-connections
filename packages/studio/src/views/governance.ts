// View 3: tracking plan editor with enforcement, redacted violations, consent audit (blocked and withdrawn), erasure ledger.

import type { DeliveryLogEntry, EnforcementMode, PlanStatus, TrackingPlan, TrackingViolation } from "../api-client.ts";
import { badge, button, confirmDialog, el, empty, field, input, metrics, replace, select, table, tableLoading, when } from "../dom.ts";
import { checkPlanText, PLAN_STATUSES, STARTER_PLAN } from "../model/tracking-plan.ts";
import { brokenRuleLabel, eventLabel, ruleOutcomeLabel } from "../model/operator-labels.ts";
import type { ViewContext } from "./context.ts";
import { section } from "./context.ts";

const ENFORCEMENT_HELP: Readonly<Record<EnforcementMode, string>> = {
  observe: "Record violations, deliver the event anyway.",
  quarantine: "Record violations and hold the event back from destinations.",
  drop: "Record violations and discard the event.",
};

export function governanceView(ctx: ViewContext): HTMLElement {
  // ---- Tracking plan editor
  const planColumns = ["Rule set", "Status", "When an event breaks a rule", "Events", "Version", "Updated", ""];
  const plansBox = el("div", { class: "inventory-frame" }, tableLoading(planColumns));
  let activePlan: TrackingPlan | undefined;
  let planRead = false;
  let saving = false;
  const issuesBox = el("div", { class: "stack" });
  const nameInput = input({ value: STARTER_PLAN.name, autocomplete: "off" }, () => check());
  let mode: EnforcementMode = STARTER_PLAN.enforcement_mode;
  let status: PlanStatus = STARTER_PLAN.status;
  const rulesText = el("textarea", { class: "mono", spellcheck: "false", "aria-label": "Rules JSON" });
  rulesText.value = JSON.stringify(STARTER_PLAN.rules, null, 2);
  rulesText.addEventListener("input", () => check());
  const modeHelp = el("p", { class: "muted" }, ENFORCEMENT_HELP[mode]);
  const modeSelect = select<EnforcementMode>([["observe", "Keep it and note it"],
    ["quarantine", "Hold it for review"], ["drop", "Drop it"]], mode, (v) => { mode = v; replace(modeHelp, ENFORCEMENT_HELP[v]); check(); });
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
      activePlan = plans.find((plan) => plan.status === "active");
      planRead = true;
      replace(nav.children[1]!, "Rule sets ", el("span", {class:"muted"}, plans.length));
      replace(plansBox, plans.length ? table(planColumns, plans.map((plan) => ({
        cells: [
          el("span", { class: "table-name", title: plan.name, tabindex: "0" }, plan.name),
          badge(plan.status === "active" ? "On" : plan.status === "draft" ? "Draft" : "Off", plan.status === "active" ? "ok" : "neutral"),
          ENFORCEMENT_HELP[plan.enforcement_mode],
          plan.rules.events && typeof plan.rules.events === "object" && !Array.isArray(plan.rules.events)
            ? Object.keys(plan.rules.events).length : "—", plan.version, when(plan.updated_at),
          button("Edit", () => { loadPlan(plan); editor.hidden = false; nameInput.focus(); }, { class: "ghost" }),
        ],
      }))) : empty("No rule sets yet."));
    } catch (err) {
      replace(plansBox, el("div", { class: "inventory-footer" },
        el("p", { role: "alert" }, "Could not load rule sets."), button("Try again", () => void loadPlans(), { class: "ghost" })));
      ctx.fail(err, "load rule sets");
    }
  };
  const save = async () => {
    if (saving) return;
    const result = check();
    if (!result.ok) return ctx.status("Fix the rule set before saving.", "warn");
    const plan = result.plan;
    if (plan.status === "active" && !planRead) return ctx.status("Reload the rule sets before activating one.", "warn");
    saving = true;
    saveButton.disabled = true;
    try {
      if (plan.status === "active") {
        const replaces = activePlan && activePlan.name !== plan.name
          ? ` This replaces the active ${activePlan.name} rules.` : "";
        editor.hidden = true;
        const ok = await confirmDialog(`Activate ${plan.name}?`, el("p", { class: "muted" }, (plan.enforcement_mode === "quarantine" ? "Events that fail its rules will be held." : ENFORCEMENT_HELP[plan.enforcement_mode]) + replaces),
          "Activate rule set", { tone: plan.enforcement_mode === "drop" ? "danger" : "accent" });
        if (!ok) { editor.hidden = false; return; }
      }
      const saved = await ctx.api.putTrackingPlan(plan);
      ctx.status(`Saved “${saved.name}”, version ${saved.version}.`, "ok");
      editor.hidden = true;
      await loadPlans();
    } catch (err) {
      editor.hidden = false;
      ctx.fail(err, "save the rule set");
    } finally {
      saving = false;
      saveButton.disabled = false;
    }
  };

  // ---- Violations
  const violationColumns = ["Event", "What was wrong", "Field", "What happened", "When", ""];
  const violationDetails = el("div");
  const consentDetails = el("div");
  const violationsBox = el("div", { class: "stack rule-misses" }, tableLoading(violationColumns));
  let shownCount = 6;
  let violations: readonly TrackingViolation[] = [];
  let ruleFilter = "";
  const renderViolations = () => {
    const shown = violations.filter((v) => !ruleFilter || v.rule_code === ruleFilter);
    const codes = [...new Set(violations.map((v) => v.rule_code))].sort();
    replace(violationsBox,
      codes.length > 1 ? el("div", { class: "row inventory-actions" }, field("Rule", select<string>([["", "Every rule"], ...codes.map((code) => [code, brokenRuleLabel(code)] as const)], ruleFilter,
        (value) => { ruleFilter = value; shownCount = 6; renderViolations(); }))) : null,
      el("div", { class: "inventory-frame" },
        shown.length ? table(violationColumns, shown.slice(0, shownCount).map((row) => ({
          cells: [eventLabel(row.event_name), brokenRuleLabel(row.rule_code),
            row.sample_path ? el("code", undefined, row.sample_path.replace(/^properties\./, "")) : "—",
            badge(ruleOutcomeLabel(row.action_taken), row.action_taken === "drop" || row.action_taken === "block" ? "danger" : "warn"),
            violationTime(row.occurred_at), button("Open event", () => ctx.openEvent(row.event_id), { class: "ghost text-action" })],
        }))) : empty("No rule misses recorded."),
        shown.length ? el("div", { class: "inventory-footer" },
          el("span", { class: "muted" }, `${Math.min(shownCount, shown.length)} of ${shown.length}`),
          shownCount < shown.length ? button("Show more", () => { shownCount += 6; renderViolations(); }, { class: "ghost" }) : null) : null));
    replace(violationDetails, shown.length ? el("div", undefined,
        el("p", { class: "muted" }, "Violations name the rule and path. Property values are never stored."),
        table(["Event ID", "Rule code", "Path"], shown.slice(0, shownCount).map((row) => ({
          cells: [row.event_id, row.rule_code, row.sample_path ?? "—"],
        })))) : null);
  };
  const loadViolations = async () => {
    try {
      violations = (await ctx.api.trackingViolations(100)).violations;
      replace(nav.children[2]!, "Did not match ", el("span", {class:"muted"}, violations.length));
      renderViolations();
    } catch (err) {
      replace(violationsBox, el("p", { role: "alert" }, "Could not load rule misses."),
        button("Try again", () => void loadViolations(), { class: "ghost" }));
      ctx.fail(err, "load rule misses");
    }
  };

  // ---- Consent audit
  const consentBox = el("div", { class: "inventory-frame consent-history" }, tableLoading(["Change", "When"]));
  let consentRows: DeliveryLogEntry[] = [];
  let nextBefore: number | null = null;
  let withdrawalsOnly = false;
  const renderConsent = () => {
    const shown = consentRows.filter((r) => !withdrawalsOnly || (r.error ?? "").startsWith("consent withdrawn"));
    replace(consentDetails, table(["Event ID", "Destination ID", "Reason"], shown.map((row) => ({ cells: [row.eventId, row.destinationId, row.error ?? "—"] }))));
    replace(consentBox,
      el("div", { class: "row inventory-footer" }, el("h3", undefined, "Consent history"), field("Show", select<"all" | "withdrawn">([["all", "Every consent block"], ["withdrawn", "Withdrawals only"]], withdrawalsOnly ? "withdrawn" : "all", (v) => { withdrawalsOnly = v === "withdrawn"; renderConsent(); }))),
      shown.length ? table(["Change", "When"], shown.map((r) => ({
        cells: [(r.error ?? "").startsWith("consent withdrawn") ? "Consent withdrawn" : "Blocked by consent", when(r.createdAt)],
      }))) : empty(withdrawalsOnly ? "No withdrawals in the loaded entries." : "No deliveries blocked by consent."),
      el("p", { class:"muted" }, "Recent consent changes"),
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
  const ledgerHeadings = ["Request", "Events deleted", "Sends stopped", "Asked", "Status"];
  const ledgerBox = el("div", { class: "inventory-frame" }, tableLoading(ledgerHeadings));
  const receipt = el("div", { class: "stack" });
  let erasing = false;
  const optional = { autocomplete: "off", placeholder: "Optional" };
  const subject = {
    email: input({ type: "email", autocomplete: "off" }),
    phone: input({ ...optional, type: "tel" }),
    user_id: input(optional), instance_id: input(optional), reference: input(optional),
  };
  const loadLedger = async () => {
    try {
      const rows = await ctx.api.listErasures();
      replace(nav.children[4]!, "Deletion requests ", el("span", {class:"muted"}, rows.length));
      replace(ledgerBox, rows.length ? table(ledgerHeadings, rows.map((row) => ({
        cells: [row.reference ?? el("details", undefined, el("summary", undefined, "For developers"), row.id),
          row.events_deleted, row.deliveries_cancelled, when(row.requested_at),
          badge(row.status === "completed" ? "Done" : "Partly done", row.status === "completed" ? "ok" : "warn")],
      }))) : empty("No deletion requests."));
    } catch (err) {
      ctx.fail(err, "load erasures");
    }
  };
  const erase = async () => {
    if (erasing) return;
    erasing = true;
    const formError = el("p", { role: "alert", class: "status error" });
    try {
      const ok = await confirmDialog("Erase this person?",
        el("div", { class: "stack" },
          el("p", undefined, "This permanently deletes matching events, cancels pending deliveries and records the deletion."),
          field("Email", subject.email), field("Phone", subject.phone), field("User ID", subject.user_id),
          field("Instance ID", subject.instance_id), field("Reference", subject.reference), formError),
        "Erase", { tone: "danger", typeToConfirm: "ERASE", validate: () => {
          if ([subject.email, subject.phone, subject.user_id, subject.instance_id].some((node) => node.value.trim())) return true;
          replace(formError, "Enter an email, phone, user ID or instance ID.");
          subject.email.focus();
          return false;
        } });
      if (!ok) return;
      const body = Object.fromEntries(Object.entries(subject).flatMap(([key, node]) =>
        node.value.trim() ? [[key, node.value.trim()]] : []));
      const result = await ctx.api.requestErasure(body);
      const figures: [string, string | number][] = [
        ["Events deleted", typeof result["events_deleted"] === "number" ? result["events_deleted"] : "—"],
        ["Deliveries cancelled", typeof result["deliveries_cancelled"] === "number" ? result["deliveries_cancelled"] : "—"],
      ];
      replace(receipt, metrics(figures));
      for (const node of Object.values(subject)) node.value = "";
      ctx.status("Deletion recorded.", "ok");
      await loadLedger();
    } catch (err) {
      ctx.fail(err, "request deletion");
    } finally {
      erasing = false;
    }
  };

  const saveButton = button("Save rule set", () => void save(), { class: "primary" });
  const editor = section("Edit rule set",
    el("div", { class: "row" }, field("Name", nameInput), field("Status", statusSelect), field("When an event breaks a rule", modeSelect)),
    modeHelp,
    el("details", undefined, el("summary", undefined, "For developers"), field("Rules JSON", rulesText)),
    issuesBox, el("div", { class: "row" }, button("Cancel", () => { editor.hidden = true; }, { class: "ghost" }), saveButton));
  editor.hidden = true;
  const rules = el("div", { class: "stack" },
    el("div", { class: "row inventory-actions" },
      button("New rule set", () => {
        loadPlan({ ...STARTER_PLAN, id: "", version: 1, created_at: "", updated_at: "" });
        editor.hidden = false;
        nameInput.focus();
      }, { class: "ghost" })),
    plansBox, editor);
  const missed = el("div", { class: "stack" }, violationsBox, consentBox, el("details", undefined, el("summary", undefined, "For developers"), violationDetails, consentDetails));
  const deletions = el("div", { class: "stack" },
    el("div", { class: "row inventory-actions" }, button("Request erasure", () => void erase(), { class: "ghost" })),
    ledgerBox, receipt);
  const eventColumns = ["Event", "Last seen", ""];
  const rejectionColumns = ["Order", "Why", "When", ""];
  const events = el("div", { class: "inventory-frame" }, tableLoading(eventColumns));
  const rejected = el("div", { class: "inventory-frame" }, tableLoading(rejectionColumns));
  const loadEvents = async () => {
    try {
      const rows = await ctx.api.listEvents({ limit: 100 });
      replace(nav.children[0]!, "Events ", el("span", {class:"muted"}, rows.length));
      replace(events, rows.length ? table(eventColumns, rows.map(row => ({
        cells: [eventLabel(row.event_name), when(row.received_at),
          button("Open event", () => ctx.openEvent(row.event_id), { class: "ghost text-action" })],
      }))) : empty("No recent events."), el("p", { class: "muted" }, "Up to 100 recent events."));
    } catch (err) {
      ctx.fail(err, "load events");
      replace(events, el("p", { role: "alert" }, "Could not load events."),
        button("Try again", () => void loadEvents(), { class: "ghost" }));
    }
  };
  const loadRejected = async () => {
    try {
      const rows = await ctx.api.engineRejections({ limit: 100 });
      replace(nav.children[3]!, "Rejected ", el("span", {class:"muted"}, rows.length));
      replace(rejected, rows.length ? table(rejectionColumns, rows.map(row => ({
        cells: [row.order_id ?? "—", row.error, when(row.created_at),
          el("details", undefined, el("summary", undefined, "For developers"), row.code)],
      }))) : empty("No recent rejections."), el("p", { class: "muted" }, "Up to 100 recent rejections."));
    } catch (err) {
      ctx.fail(err, "load rejections");
      replace(rejected, el("p", { role: "alert" }, "Could not load rejections."),
        button("Try again", () => void loadRejected(), { class: "ghost" }));
    }
  };
  const views = [["Events", events], ["Rule sets", rules], ["Did not match", missed],
    ["Rejected", rejected], ["Deletion requests", deletions]] as const;
  const nav = el("nav", { class: "tabs", "aria-label": "Event rules", role: "tablist" });
  function choose(panel: HTMLElement) {
    views.forEach(([, item], index) => {
      item.hidden = item !== panel;
      nav.children[index]?.setAttribute("aria-selected", String(item === panel));
    });
  }
  for (const [index, [label, panel]] of views.entries()) {
    const panelId = `rule-panel-${index}`;
    panel.setAttribute("id", panelId);
    panel.setAttribute("role", "tabpanel");
    panel.setAttribute("aria-labelledby", `rule-tab-${index}`);
    nav.append(button(label, () => choose(panel), { id: `rule-tab-${index}`, role: "tab", "aria-controls": panelId }));
  }
  choose(rules);
  check();
  void loadPlans();
  void loadEvents();
  void loadRejected();
  void loadViolations();
  void loadConsent();
  void loadLedger();
  return el("div", { class: "stack" }, el("h2", undefined, "Event rules"), nav, events, rules, missed, rejected, deletions);
}

function violationTime(value: string): string {
  const minutes = Math.round((Date.now() - Date.parse(value)) / 60000);
  if (minutes < 0 || !Number.isFinite(minutes) || minutes >= 1440) return when(value);
  if (!minutes) return "just now";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  return `${hours} hour${hours === 1 ? "" : "s"} ago`;
}
