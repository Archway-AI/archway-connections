// View 2: destination health table, money preview and revision-fenced apply, dry-run test send, replay, reconciliation.

import type { DestinationHealth, Destination, MoneyDestination, MoneyMapping, MoneyResult, PurchaseMoney, RefundMoney, Source } from "../api-client.ts";
import { eventLabel } from "../model/operator-labels.ts";
import { StudioApiError } from "../api-client.ts";
import { svg, badge, providerLabel, button, confirmDialog, el, empty, field, input, json, kv, metrics, replace, select, table, tableLoading, when } from "../dom.ts";
import { healthCard, matchCoverage, reconcile, replayRange } from "../model/operations.ts";
import { section } from "./context.ts";
import type { ViewContext } from "./context.ts";

const PURCHASE: readonly (readonly [PurchaseMoney, string])[] = [["legacy", "Legacy default"], ["revenue", "Revenue (after discounts, before shipping and tax)"], ["order_total", "Order total (with shipping and tax)"]];
const REFUND: readonly (readonly [RefundMoney, string])[] = [["legacy", "Legacy default"], ["refund", "Individual refund amount"]];

async function loadDeliverySummary(ctx: ViewContext, attention: HTMLElement, reconBox: HTMLElement) {
  try {
    const overview = await ctx.api.analyticsOverview({ days: 7 });
    if (ctx.hosted && !overview.destinations.length && !overview.consent.length) {
      replace(reconBox, empty("No delivery or consent data for the last 7 days."));
      return;
    }
    const r = reconcile(overview);
    replace(reconBox,
      metrics([["Accepted", r.delivered], ["Failed", r.failed], ["Blocked by consent", r.blockedConsent], ["Pending", r.pending], ["Delivery rate", r.deliveryRate], ["Marketing consent", r.marketingConsentShare]]),
      el("p", { class: "muted" }, "Last 7 days. Blocked by consent is a correct outcome and does not count as a failure."),
      r.attention.length ? null : el("p", { class: "status ok" }, "Every destination is within its delivery target."));
    replace(attention, r.attention.length ? table(["Needs attention, last 7 days", "Why"],
      r.attention.map((a) => ({ cells: [a.destination, a.reason] }))) : null);
  } catch (err) {
    replace(attention, el("p", { role: "alert" }, "Could not check delivery targets. Refresh to try again."));
    replace(reconBox);
    ctx.fail(err, "load the reconciliation summary");
  }
}

function readerDestinations(ctx: ViewContext): HTMLElement {
  const content = el("div", { class: "stack" });
  const tabs = el("nav", { class: "tabs", role: "tablist", "aria-label": "Destination views" });
  const reason = ctx.hosted ? "Open Connections as a workspace owner or admin to make changes." : "A workspace owner or admin can make changes.";
  const locked = (label: string) => el("button", { type: "button", class: "ghost locked", disabled: true, "aria-describedby": "destination-access" }, label);
  let current = "All destinations";
  let generation = 0;
  const load = async () => {
    const request = ++generation;
    for (const tab of Array.from(tabs.children)) tab.setAttribute("aria-selected", String(tab.textContent === current));
    replace(content, tableLoading(["Destination", "Status"]));
    try {
      const destinations = await ctx.api.listDestinations();
      if (request !== generation) return;
      if (current === "Log") {
        const log = await ctx.api.deliveryLog({ limit: 100 });
        if (request !== generation) return;
        replace(content, log.entries.length ? table(["Destination", "Result", "Why", "When"], log.entries.map(entry => ({
          cells: [destinations.find(d => d.id === entry.destinationId)?.name ?? "—", entry.outcome === "delivered" ? "Accepted" : entry.outcome === "maybe_delivered" ? "Unconfirmed" : eventLabel(entry.outcome), entry.error ?? "—", when(entry.createdAt)],
        }))) : empty("No delivery attempts."));
        return;
      }
      const sources = await ctx.api.listSources();
      if (request !== generation) return;
      const frame = el("div", { class: "inventory-frame" });
      const attention = ctx.hosted ? el("div") : null;
      const summary = ctx.hosted ? el("div") : null;
      if (attention && summary && current === "All destinations") {
        void loadDeliverySummary(ctx, attention, summary);
      }
      const detail = el("div", { class: "stack" });
      const chips = el("div", { class: "inventory-chips" });
      let filter = current === "Queue" ? "Waiting to send" : "All";
      let query = "";
      let source = "";
      const rows = destinations.map(d => {
        const ids = d.event_filter.source_ids;
        const names = Array.isArray(ids) ? ids.map(id => sources.find(s => s.id === id)?.name) : null;
        const scope = !names ? "All sources" : !names.length ? "No sources" :
          names.some(Boolean) ? names.map(name => name ?? "—").join(", ") : "—";
        const result = { d, scope, response: undefined as DestinationHealth | undefined, health: undefined as ReturnType<typeof healthCard> | undefined, error: false };
        void ctx.api.destinationHealth(d.id, 24).then(h => {
          result.health = healthCard(h);
          result.response = h;
          render();
        }).catch(err => {
          result.error = true;
          render();
          ctx.fail(err, "load destination health");
        });
        return result;
      });
      const render = () => {
        if (generation !== request) return;
        const shown = rows.filter(({d, health, error}) =>
          (d.name + " " + d.type).toLowerCase().includes(query) &&
          (!source || !Array.isArray(d.event_filter.source_ids) || d.event_filter.source_ids.includes(source)) &&
          (filter === "All" || error || !health || (filter === "Sent" ? health.delivered : health.queued)));
        const waiting = rows.every(row => row.health)
          ? rows.reduce((sum, row) => sum + row.health!.queued, 0)
          : "—";
        for (const chip of chips.querySelectorAll("button")) {
          const label = chip.dataset.filter;
          chip.setAttribute("aria-pressed", String(label === filter));
          if (label === "All" || label === "Waiting to send") {
            replace(chip, label, el("span", { class: "muted" }, " " + (label === "All" ? rows.length : waiting)));
          }
        }
        replace(frame, shown.length ? table(["Destination", "Gets data from", "Success, 24 h", "Failed", "Waiting", "Status", ""],
          shown.map(({d, scope, response, health: h, error}) => ({
            cells: [providerLabel(d.type, d.name, true), scope, h?.successRate ?? "—", h?.failed ?? "—", h?.queued ?? "—",
              h ? [d.test_mode && h.state === "healthy" ? badge("Test mode") : badge({ healthy: "On", disabled: "Off", degraded: "Needs attention", paused: "Paused", needs_reauth: "Signed out", idle: "Idle" }[h.state], h.tone), h.pausedReason, h.circuitOpen ? badge("Delivery stopped", "danger") : null, h.state === "degraded" ? el("p", undefined, "Success " + h.successRate + " is below the 95% target.") : null] : error ? "Unavailable" : "Loading…",
              h && response ? button("Health", () => replace(detail, section(d.name,
                el("p", { class: "muted" }, "Delivery, last " + response.window_hours + " hours"),
                kv([["Test mode", d.test_mode ? "On" : "Off"], ["Accepted", h.delivered], ["Blocked by consent", h.blockedConsent], ["Failed for good", h.deadLetter], ["Waiting", h.queued],
                  ["Circuit", h.circuitOpen ? "Open" : "Closed"], ["Success", h.successRate]]),
                response.last_error ? el("p", { role: "alert" }, when(response.last_error.at), " ", response.last_error.outcome, " ", response.last_error.http_status, " ", response.last_error.message) : null,
                response.match_inputs.events ? matchCoverage(response).map(item => el("p", undefined, eventLabel(item.input), " ", (item.share * 100).toFixed(0), "%")) : null,
                button("Close", () => replace(detail), {class:"ghost"}))), {class:"ghost text-action"}) : error ? button("Try again", () => void load()) : null],
          }))) : empty("No destinations match."));
      };
      for (const label of ["All", "Waiting to send", "Sent"]) chips.appendChild(button(label, () => { filter = label; render(); }, { "data-filter": label }));
      replace(content, el("div", { class:"row" }, chips, el("div", {class:"inventory-search"},
        input({type:"search", placeholder:"Search destinations", "aria-label":"Search destinations"}, value => { query = value.trim().toLowerCase(); render(); }),
        el("details", {class:"inventory-filter"}, el("summary", undefined, "Filter"), el("form", {class:"card"}, field("Source",
          select<string>([["", "All sources"], ...sources.map(s => [s.id, s.name] as const)], "", value => { source = value; render(); })))))),
        frame, el("div", {class:"row"}, locked("Send test event"), locked("Replay deliveries"), locked("Review amounts")), detail, attention, summary);
      render();
    } catch (error) {
      if (generation !== request) return;
      replace(content, button("Try again", () => void load()));
      ctx.fail(error, "load destinations");
    }
  };
  for (const name of ["All destinations", "Queue", "Log"]) tabs.appendChild(button(name, () => { current = name; void load(); }, {role:"tab"}));
  void load();
  return el("div", { class: "reader-list stack" },
    el("div", { class:"row" }, el("h2", undefined, "Destinations"),
      el("details", {class:"inventory-filter inventory-actions"}, el("summary", undefined, "More"), el("div", {class:"card activity-menu"}, button("Refresh", () => void load(), {class:"ghost"}))), locked("Add destination")),
    el("p", {class:"read-notice", id:"destination-access"}, el("strong", undefined,
      svg("svg", { width: 16, height: 16, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", "stroke-width": 1.7, "aria-hidden": true },
        svg("path", { d: "M12 3L2 20h20z M12 9v5 M12 16v1" })), "Read only"), reason), tabs, content);
}

type ReplayMode = "failed" | "all";

function reviewReplay(name: string, start: string, end: string, initialMode: ReplayMode) {
  return new Promise<{ from: string; to: string; mode: ReplayMode } | null>(resolve => {
    const dialog = el("dialog", { class: "editor-dialog confirm-dialog replay-review", "aria-labelledby": "replay-heading" });
    const title = el("h2", { id: "replay-heading" });
    const duplicate = el("p", undefined, `${name} may count accepted events twice.`);
    const issue = el("p", { role: "alert", class: "status error" });
    const typed = input({ autocomplete: "off", spellcheck: "false" });
    const prompt = field("Type REPLAY ALL to confirm", typed);
    let mode = initialMode;
    const timeField = (label: string, value: string) => {
      const date = input({ type: "date", "aria-label": label + " date" });
      const time = input({ type: "text", "aria-label": label + " time", placeholder: "HH:mm", maxlength: 5 });
      const caption = el("span");
      const refresh = () => replace(caption, date.value
        ? new Date(date.value + "T12:00").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" })
        : "Choose date");
      const set = (local: string) => {
        date.value = local.slice(0, 10);
        time.value = local.slice(11, 16);
        refresh();
      };
      set(value);
      date.addEventListener("input", refresh);
      return { set, value: () => date.value + "T" + time.value,
        control: el("div", { class: "replay-time" }, el("label", undefined, label + " · ", caption, date), time) };
    };
    const from = timeField("From", start);
    const to = timeField("To", end);
    const read = () => {
      const valid = /T(?:[01]\d|2[0-3]):[0-5]\d$/;
      if (!valid.test(from.value()) || !valid.test(to.value())) return { ok: false, message: "Enter both times as HH:mm." } as const;
      return replayRange(from.value(), to.value(), new Date());
    };
    const submit = button("", () => {
      const range = read();
      if (!range.ok || (mode === "all" && typed.value !== "REPLAY ALL")) return;
      resolve({ from: range.from, to: range.to, mode });
      dialog.close();
    }, { class: "primary" });
    const refresh = () => {
      const range = read();
      const all = mode === "all";
      replace(issue, range.ok ? null : range.message);
      prompt.hidden = duplicate.hidden = !all;
      replace(title, all ? `Replay all events to ${name}?` : `Replay deliveries to ${name}`);
      replace(submit, all ? "Replay all events" : "Replay failed");
      submit.disabled = !range.ok || (all && typed.value !== "REPLAY ALL");
    };
    const choice = (value: ReplayMode, label: string) => el("label", undefined,
      input({ type: "radio", name: "review-mode", checked: mode === value, on: { change: () => {
        mode = value;
        typed.value = "";
        refresh();
      } } }), label);
    dialog.addEventListener("input", e => {
      if (e.target !== typed) typed.value = "";
      refresh();
    });
    dialog.addEventListener("close", () => { dialog.remove(); resolve(null); }, { once: true });
    dialog.append(title, el("div", { class: "stack" }, duplicate,
      el("p", undefined, "Connections checks routing, consent and filters again."),
      el("div", { class: "row" }, [1, 6, 24, 168].map(hours =>
        button(hours === 168 ? "7 days" : `${hours} h`, () => {
          const now = new Date();
          from.set(localTime(new Date(now.getTime() - hours * 3_600_000)));
          to.set(localTime(now));
          typed.value = "";
          refresh();
        }, { class: "ghost" }))),
      from.control, to.control, issue,
      el("p", undefined, `Time zone · ${Intl.DateTimeFormat().resolvedOptions().timeZone}`),
      el("fieldset", { class: "replay-modes" }, el("legend", undefined, "Replay mode"),
        choice("failed", "Failed only"), el("p", undefined, `Includes events that did not reach ${name}.`),
        choice("all", "All events"), el("p", undefined, `${name} may count accepted events twice.`)),
      prompt),
    el("div", { class: "row dialog-actions" }, button("Cancel", () => dialog.close(), { class: "ghost" }), submit));
    refresh();
    document.body.appendChild(dialog);
    dialog.showModal();
    if (mode === "all") typed.focus();
  });
}

function localTime(time: Date) {
  return new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export function destinationsView(ctx: ViewContext): HTMLElement {
  if (ctx.hosted || ctx.api.readOnly) return readerDestinations(ctx);
  const headings = ["Destination", "Gets data from", "Success, 24 h", "Failed, 24 h", "Status", ""];
  const inventory = el("div", { class: "inventory-frame" }, tableLoading(headings));
  const attention = el("div");
  const reconBox = el("div", { class: "stack" }, el("p", { class: "muted" }, "Loading…"));
  const actionBox = el("details", undefined, el("summary", undefined, "Destination action"));
  const moneyBox = el("div", { class: "stack" });
  const panel = el("div", { class: "stack" }, empty("Choose a destination action: money, test send or replay."));
  let sources: readonly Source[] = [];
  let money: readonly MoneyDestination[] = [];

  const load = async () => {
    try {
      const [dests, src, m] = await Promise.all([ctx.api.listDestinations(), ctx.api.listSources(), ctx.api.listMoneyDestinations()]);
      sources = src;
      money = m.destinations;
      replace(inventory, dests.length ? table(headings, dests.map(destinationRow)) : empty("No destinations in this workspace."));
      renderMoneyPicker();
    } catch (err) {
      replace(inventory, empty("Could not load destinations."));
      ctx.fail(err, "load destinations");
    }
    await loadDeliverySummary(ctx, attention, reconBox);
  };

  const destinationRow = (d: Destination) => {
    const success = el("span", undefined, "—");
    const failed = el("span", undefined, "—");
    const state = el("span", undefined, d.enabled ? "On" : "Off");
    const ids = d.event_filter?.source_ids;
    const scope = Array.isArray(ids)
      ? ids.map((id) => sources.find((source) => source.id === id)?.name ?? "Unknown source").join(", ") || "No sources"
      : "All sources";
    const body = el("div", { class: "stack" }, el("p", { class: "muted" }, "Loading health…"));
    void ctx.api.destinationHealth(d.id, 24).then((h) => {
      const c = healthCard(h);
      replace(success, c.successRate);
      replace(failed, c.failed);
      replace(state, badge({ healthy: "On", disabled: "Off", degraded: "Needs attention", paused: "Paused", needs_reauth: "Signed out", idle: "Idle" }[c.state], c.tone), c.state === "degraded" ? el("p", undefined, "Success " + c.successRate + " is below the 95% target.") : null, d.test_mode ? badge("Test mode") : null);
      const coverage = matchCoverage(h).slice(0, 6);
      replace(body,
        el("div", { class: "row" },
          badge(c.state.replace("_", " "), c.tone === "neutral" ? "neutral" : c.tone),
          c.circuitOpen ? badge("circuit open", "danger") : badge("circuit closed", "ok"),
          d.test_mode ? badge("test mode", "accent") : null),
        metrics([["Accepted", c.delivered], ["Failed", c.failed], ["Blocked consent", c.blockedConsent], ["Failed for good", c.deadLetter], ["Queued", c.queued], ["Success", c.successRate]]),
        c.pausedReason ? el("p", { class: "status error" }, `Paused: ${c.pausedReason}`) : null,
        h.last_error ? el("p", { class: "status warn" }, `Last error ${when(h.last_error.at)}: ${h.last_error.outcome}${h.last_error.http_status ? ` HTTP ${h.last_error.http_status}` : ""}${h.last_error.message ? ` · ${h.last_error.message}` : ""}`) : null,
        coverage.length ? el("p", { class: "muted" }, "Match inputs: ", coverage.map((m) => badge(`${m.input} ${(m.share * 100).toFixed(0)}%`))) : null);
    }).catch((err) => {
      replace(body, empty("Could not load health."));
      ctx.fail(err, `load health for ${d.name}`);
    });
    return {
      cells: [el("strong", undefined, d.name), scope, success, failed, state,
        el("div", { class: "row" },
          el("details", undefined, el("summary", undefined, "Health"), body),
          el("details", undefined, el("summary", undefined, "More"),
          button("Test event", () => { actionBox.open = true; testSendPanel(d); }, { class: "ghost" }),
          button("Replay deliveries", () => { actionBox.open = true; replayPanel(d); }, { class: "ghost" }),
          money.some((m) => m.id === d.id) ? button("Review amounts", () => { actionBox.open = true; openMoney(d.id); }, { class: "ghost" }) : null))],
    };
  };

  // ---- Test send (requests test mode)
  const testSendPanel = (d: Destination) => {
    const needsSource = Array.isArray(d.event_filter.source_ids);
    let sourceId = "";
    const out = el("div", { class: "stack" });
    replace(panel,
      el("h3", undefined, `Test event for ${d.name}`),
      el("p", { class: "muted" }, "Requests test mode with a sample purchase. The destination may still receive a test event."),
      needsSource ? field("Source", select<string>([["", "Choose a source"], ...sources.map((s) => [s.id, s.name] as const)], "", (v) => { sourceId = v; })) : null,
      button("Send test event", async () => {
        if (needsSource && !sourceId) return ctx.status("This destination filters by source. Choose one first.", "warn");
        replace(out, el("p", { class: "muted" }, "Running…"));
        try {
          const r = await ctx.api.testSend(d.id, sourceId ? { source_id: sourceId } : {});
          const simulated = r.dry_run === true && r.decision.kind === "pending" &&
            (r.outcomes ?? []).every((outcome) => outcome.ok !== false);
          replace(out,
            simulated ? el("p", { role: "status" }, "Simulated. No event was sent.") : null,
            kv([["Decision", String(r.decision.kind ?? "—")], ["Test mode", r.test_mode === undefined ? "Not known" : String(r.test_mode)], ["Vendor event", r.vendor_event ?? "—"]]),
            r.match_inputs?.length ? el("p", undefined, "Match inputs: ", r.match_inputs.map((m) => badge(m))) : null,
            json({ decision: r.decision, outcomes: r.outcomes ?? [], http: r.http ?? null }));
        } catch (err) {
          replace(out);
          ctx.fail(err, "run the test send");
        }
      }),
      out);
  };

  // ---- Replay
  const replayPanel = (d: Destination) => {
    const from = input({ type: "datetime-local", lang: "en-GB" });
    const to = input({ type: "datetime-local", lang: "en-GB" });
    const dates = el("div", { class: "replay-dates stack", hidden: true },
      el("div", { class: "row" }, field("From", from), field("To", to)),
      el("p", { class: "muted" }, `Time zone · ${Intl.DateTimeFormat().resolvedOptions().timeZone}`));
    const hoursByPreset = { hour: 1, six: 6, day: 24, week: 168 };
    const setRange = (hours: number) => {
      const now = new Date();
      from.value = localTime(new Date(now.getTime() - hours * 3_600_000));
      to.value = localTime(now);
    };
    setRange(24);
    const rangeMenu = select<keyof typeof hoursByPreset | "custom">(
      [["hour", "Last hour"], ["six", "Last 6 hours"], ["day", "Last 24 hours"], ["week", "Last 7 days"], ["custom", "Choose dates"]],
      "day",
      (value) => {
        dates.hidden = value !== "custom";
        if (value !== "custom") setRange(hoursByPreset[value]);
      },
    );
    let mode: "failed" | "all" = "failed";
    const modes = [["failed", "Failed only"], ["all", "All events"]] as const;
    const out = el("div", { class: "stack" });
    replace(panel,
      el("h3", undefined, `Replay · ${d.name}`),
      el("p", { class: "muted" }, "Requeues events from a time window for this destination. Consent, filters and handoffs still apply."),
      field("Time range", rangeMenu),
      dates,
      el("fieldset", { class: "replay-modes" }, el("legend", undefined, "Replay mode"), modes.map(([value, label]) =>
        el("label", undefined, input({
          type: "radio", name: "replay-mode", value, checked: value === mode,
          on: { change: () => { mode = value; } },
        }), label))),
      button("Review replay…", async () => {
        const range = replayRange(from.value, to.value, new Date());
        if (!range.ok) return ctx.status(range.message, "warn");
        const all = mode === "all";
        const confirmed = ctx.hosted
          ? await reviewReplay(d.name, from.value, to.value, mode)
          : await confirmDialog(`Replay ${all ? "all" : "failed"} events to ${d.name}?`, [
            all ? el("p", undefined, `${d.name} may count accepted events twice.`) : null,
            el("p", undefined, "Consent, filters and handoffs still apply."),
            kv([["From", when(range.from)], ["To", when(range.to)], ["Time zone", Intl.DateTimeFormat().resolvedOptions().timeZone || "Not known"], ["Mode", all ? "All events" : "Failed only"]]),
          ], "Replay deliveries", all ? { contextLabel: "Without Console", typeToConfirm: d.name, confirmPrompt: "Type the destination name" } : {})
            ? { from: range.from, to: range.to, mode } : null;
        if (!confirmed) return;
        replace(out, el("p", { class: "muted" }, "Replaying…"));
        try {
          const r = await ctx.api.replayDestination(d.id, confirmed);
          replace(out, metrics(Object.entries(r).map(([k, v]) => [k.replace(/_/g, " "), typeof v === "number" ? v : JSON.stringify(v)] as const)));
          ctx.status(`Replay finished for ${d.name}.`, "ok");
        } catch (err) {
          replace(out);
          ctx.fail(err, "replay");
        }
      }),
      out);
  };

  // ---- Money: preview, then apply with the preview's revision
  let moneyId = "";
  const renderMoneyPicker = () => {
    replace(moneyBox, money.length ? field("Destination", select<string>([["", "Choose a destination"], ...money.map((m) => [m.id, `${m.name} · ${m.type}`] as const)], moneyId, (v) => openMoney(v))) : empty("No destination in this workspace supports amount settings."));
  };
  const openMoney = (id: string) => {
    moneyId = id;
    renderMoneyPicker();
    const dest = money.find((m) => m.id === id);
    if (!dest) return replace(panel, empty("Choose a destination."));
    const choice: { purchase: PurchaseMoney; refund: RefundMoney } = { ...dest.money };
    let preview: MoneyResult | null = null;
    const out = el("div", { class: "stack" });
    const same = (a: MoneyMapping, b: MoneyMapping) => a.purchase === b.purchase && a.refund === b.refund;
    const invalidate = () => {
      preview = null;
      replace(out);
    };
    const label = (pairs: readonly (readonly [string, string])[], v: string) => pairs.find(([k]) => k === v)?.[1] ?? v;
    const showPreview = (r: MoneyResult) => {
      preview = r;
      const changed = !same(r.before, r.after);
      const blocked = r.unsettled > 0;
      replace(out,
        kv([["Purchases", `${label(PURCHASE, r.before.purchase)} → ${label(PURCHASE, r.after.purchase)}`], ["Refunds", `${label(REFUND, r.before.refund)} → ${label(REFUND, r.after.refund)}`]]),
        metrics([["Examined", r.sample.examined], ["Changed", r.sample.changed], ["Unchanged", r.sample.unchanged], ["Missing", r.sample.missing]]),
        el("p", { class: "muted" }, "Among the latest 100 purchases and refunds. Missing counts events the new setting would skip."),
        blocked ? el("p", { class: "status error" }, `${r.unsettled} unsettled deliveries block saving. Let them settle, then preview again.`)
          : !changed ? el("p", { class: "status ok" }, "These settings are already saved.")
          : button("Apply these amounts", async () => {
            if (!preview || !same(preview.after, choice)) return invalidate();
            const ok = await confirmDialog("Apply amount settings?", el("p", undefined, `${r.name} changes from the next event. Past events are not replayed.`), "Apply");
            if (!ok) return;
            try {
              const saved = await ctx.api.applyMoney(id, choice, preview.revision);
              if (!saved.applied || saved.destination_id !== id) {
                throw new Error("The server did not confirm the amount change.");
              }
              money = money.map((m) => (m.id === id ? { ...m, money: saved.after } : m));
              ctx.status(`Saved amount settings for ${saved.name}.`, "ok");
              invalidate();
            } catch (err) {
              invalidate();
              if (err instanceof StudioApiError && err.code === "conflict") {
                ctx.status(err.serverError === "unsettled_deliveries" ? "Deliveries are still settling. Preview again shortly." : "Something changed since the preview. Preview again before applying.", "warn");
              } else ctx.fail(err, "apply amount settings");
            }
          }));
    };
    replace(panel,
      el("h3", undefined, `Purchase and refund amounts · ${dest.name}`),
      field("Purchase amount", select<PurchaseMoney>(PURCHASE, choice.purchase, (v) => { choice.purchase = v; invalidate(); })),
      field("Refund amount", select<RefundMoney>(REFUND, choice.refund, (v) => { choice.refund = v; invalidate(); })),
      button("Preview impact", async () => {
        replace(out, el("p", { class: "muted" }, "Checking recent events…"));
        try {
          showPreview(await ctx.api.previewMoney(id, choice));
        } catch (err) {
          invalidate();
          ctx.fail(err, "preview amounts");
        }
      }),
      out);
  };

  actionBox.append(moneyBox, panel);
  void load();
  return el("div", { class: "stack" },
    el("div", { class: "row inventory-footer" }, el("h2", undefined, "Destinations"), button("Refresh", () => void load(), { class: "ghost" })),
    inventory, attention,
    el("div", { class: "split" },
      actionBox,
      el("details", undefined, el("summary", undefined, "More numbers"), reconBox)));
}
