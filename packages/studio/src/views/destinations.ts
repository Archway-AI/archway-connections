// View 2: destination health cards, money preview and revision-fenced apply, dry-run test send, replay, reconciliation.

import type { Destination, MoneyDestination, MoneyMapping, MoneyResult, PurchaseMoney, RefundMoney, Source } from "../api-client.ts";
import { StudioApiError } from "../api-client.ts";
import { badge, button, confirmDialog, el, empty, field, input, json, kv, metrics, replace, select, table, when } from "../dom.ts";
import { healthCard, matchCoverage, reconcile, replayRange } from "../model/operations.ts";
import type { ViewContext } from "./context.ts";
import { section } from "./context.ts";

const PURCHASE: readonly (readonly [PurchaseMoney, string])[] = [["legacy", "Legacy default"], ["revenue", "Revenue (after discounts, before shipping and tax)"], ["order_total", "Order total (with shipping and tax)"]];
const REFUND: readonly (readonly [RefundMoney, string])[] = [["legacy", "Legacy default"], ["refund", "Individual refund amount"]];

export function destinationsView(ctx: ViewContext): HTMLElement {
  const cards = el("div", { class: "grid" }, el("p", { class: "muted" }, "Loading destinations…"));
  const reconBox = el("div", { class: "stack" }, el("p", { class: "muted" }, "Loading…"));
  const moneyBox = el("div", { class: "stack" });
  const panel = el("div", { class: "stack" }, empty("Choose a destination action: money, test send or replay."));
  let sources: readonly Source[] = [];
  let money: readonly MoneyDestination[] = [];

  const load = async () => {
    try {
      const [dests, src, m] = await Promise.all([ctx.api.listDestinations(), ctx.api.listSources(), ctx.api.listMoneyDestinations()]);
      sources = src;
      money = m.destinations;
      replace(cards, dests.length ? dests.map(card) : empty("No destinations in this workspace."));
      renderMoneyPicker();
    } catch (err) {
      replace(cards);
      ctx.fail(err, "load destinations");
    }
    try {
      const r = reconcile(await ctx.api.analyticsOverview({ days: 7 }));
      replace(reconBox,
        metrics([["Delivered", r.delivered], ["Failed", r.failed], ["Blocked by consent", r.blockedConsent], ["Pending", r.pending], ["Delivery rate", r.deliveryRate], ["Marketing consent", r.marketingConsentShare]]),
        el("p", { class: "muted" }, "Last 7 days. Blocked by consent is a correct outcome and does not count as a failure."),
        r.attention.length ? table(["Needs attention", "Why"], r.attention.map((a) => ({ cells: [a.destination, a.reason] }))) : el("p", { class: "status ok" }, "Every destination is within its delivery target."));
    } catch (err) {
      replace(reconBox);
      ctx.fail(err, "load the reconciliation summary");
    }
  };

  const card = (d: Destination): HTMLElement => {
    const body = el("div", { class: "stack" }, el("p", { class: "muted" }, "Loading health…"));
    void ctx.api.destinationHealth(d.id, 24).then((h) => {
      const c = healthCard(h);
      const coverage = matchCoverage(h).slice(0, 6);
      replace(body,
        el("div", { class: "row" },
          badge(c.state.replace("_", " "), c.tone === "neutral" ? "neutral" : c.tone),
          c.circuitOpen ? badge("circuit open", "danger") : badge("circuit closed", "ok"),
          d.test_mode ? badge("test mode", "accent") : null),
        metrics([["Delivered", c.delivered], ["Failed", c.failed], ["Blocked consent", c.blockedConsent], ["Dead letter", c.deadLetter], ["Queued", c.queued], ["Success", c.successRate]]),
        c.pausedReason ? el("p", { class: "status error" }, `Paused: ${c.pausedReason}`) : null,
        h.last_error ? el("p", { class: "status warn" }, `Last error ${when(h.last_error.at)}: ${h.last_error.outcome}${h.last_error.http_status ? ` HTTP ${h.last_error.http_status}` : ""}${h.last_error.message ? ` · ${h.last_error.message}` : ""}`) : null,
        coverage.length ? el("p", { class: "muted" }, "Match inputs: ", coverage.map((m) => badge(`${m.input} ${(m.share * 100).toFixed(0)}%`))) : null);
    }).catch((err) => {
      replace(body);
      ctx.fail(err, `load health for ${d.name}`);
    });
    return el("article", { class: "card stack" },
      el("div", { class: "row" }, el("h3", undefined, d.name), badge(d.type), d.enabled ? badge("enabled", "ok") : badge("disabled")),
      body,
      el("div", { class: "row" },
        button("Dry-run test send", () => testSendPanel(d), { class: "ghost" }),
        button("Replay…", () => replayPanel(d), { class: "ghost" }),
        money.some((m) => m.id === d.id) ? button("Money…", () => openMoney(d.id), { class: "ghost" }) : null));
  };

  // ---- Test send (always a dry run)
  const testSendPanel = (d: Destination) => {
    const needsSource = Array.isArray(d.event_filter.source_ids);
    let sourceId = "";
    const out = el("div", { class: "stack" });
    replace(panel,
      el("h3", undefined, `Dry-run test send · ${d.name}`),
      el("p", { class: "muted" }, "Sends a sample purchase through this destination in test mode. Nothing reaches the vendor as a live event."),
      needsSource ? field("Source", select<string>([["", "Choose a source"], ...sources.map((s) => [s.id, s.name] as const)], "", (v) => { sourceId = v; })) : null,
      button("Run dry run", async () => {
        if (needsSource && !sourceId) return ctx.status("This destination filters by source. Choose one first.", "warn");
        replace(out, el("p", { class: "muted" }, "Running…"));
        try {
          const r = await ctx.api.testSend(d.id, sourceId ? { source_id: sourceId } : {});
          replace(out,
            kv([["Decision", String(r.decision.kind ?? "—")], ["Test mode", String(r.test_mode ?? true)], ["Dry run", String(r.dry_run ?? false)], ["Vendor event", r.vendor_event ?? "—"]]),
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
    const now = new Date();
    const local = (t: Date) => new Date(t.getTime() - t.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
    const from = input({ type: "datetime-local", value: local(new Date(now.getTime() - 86_400_000)) });
    const to = input({ type: "datetime-local", value: local(now) });
    let mode: "failed" | "all" = "failed";
    const out = el("div", { class: "stack" });
    replace(panel,
      el("h3", undefined, `Replay · ${d.name}`),
      el("p", { class: "muted" }, "Requeues events from a time window for this destination. Consent, filters and handoffs still apply."),
      el("div", { class: "row" }, field("From", from), field("To", to),
        field("Mode", select<"failed" | "all">([["failed", "Failed deliveries only"], ["all", "All events (deliberate resend)"]], mode, (v) => { mode = v; }))),
      button("Review replay…", async () => {
        const range = replayRange(from.value, to.value, new Date());
        if (!range.ok) return ctx.status(range.message, "warn");
        const ok = await confirmDialog("Replay events?", [
          el("p", undefined, `${d.name} will receive events from ${when(range.from)} to ${when(range.to)} (${range.days} day${range.days === 1 ? "" : "s"}).`),
          mode === "all" ? el("p", { class: "status warn" }, "Mode “all” resends events the vendor may already have.") : null,
        ], "Replay", { tone: mode === "all" ? "danger" : "accent", ...(mode === "all" ? { typeToConfirm: d.name } : {}) });
        if (!ok) return;
        replace(out, el("p", { class: "muted" }, "Replaying…"));
        try {
          const r = await ctx.api.replayDestination(d.id, { from: range.from, to: range.to, mode });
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

  void load();
  return el("div", { class: "stack" },
    el("div", { class: "row" }, button("Refresh", () => void load(), { class: "ghost" })),
    cards,
    el("div", { class: "split" },
      section("Destination action", moneyBox, panel),
      section("Reconciliation and signal quality", reconBox)));
}
