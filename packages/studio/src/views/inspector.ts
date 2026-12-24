// View 1: live event inspector (masked envelopes, per-destination outcomes) and order trace (browser vs verified, refunds, consent).

import type { Destination, InspectedEvent, OrderTrace, Source } from "../api-client.ts";
import { badge, button, el, empty, field, input, json, kv, metrics, replace, select, table, when } from "../dom.ts";
import { deliveryTally, filterEvents, mergeEvents } from "../model/operations.ts";
import type { EventFilter } from "../model/operations.ts";
import { summarizeTrace } from "../model/order-trace.ts";
import type { TimelineEntry } from "../model/order-trace.ts";
import type { ViewContext } from "./context.ts";
import { section } from "./context.ts";

export const POLL_MS = 5_000;

/**
 * Where live events come from. Today the server offers polling only. A push transport (EventSource) can implement this
 * once the server issues a short-lived stream ticket: EventSource cannot send an Authorization header, and the Studio
 * never puts a credential in a URL.
 */
export interface EventFeed { start(onEvents: (events: readonly InspectedEvent[]) => void, onError: (err: unknown) => void): () => void }

export function pollingFeed(load: () => Promise<readonly InspectedEvent[]>, intervalMs = POLL_MS): EventFeed {
  return {
    start(onEvents, onError) {
      let stopped = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const tick = async () => {
        try {
          const events = await load();
          if (!stopped) onEvents(events);
        } catch (err) {
          if (!stopped) onError(err);
          return;
        }
        if (!stopped) timer = setTimeout(tick, intervalMs);
      };
      void tick();
      return () => {
        stopped = true;
        clearTimeout(timer);
      };
    },
  };
}

const consentTone = (scope: string) => (scope === "marketing" ? "ok" : scope === "analytics" ? "accent" : scope === "denied" ? "danger" : "warn");
const statusTone = (status: string) => (status === "delivered" ? "ok" : status === "blocked_consent" || status === "skipped" ? "warn" : status === "dead" || status === "dropped" ? "danger" : "neutral");

export function inspectorView(ctx: ViewContext): HTMLElement {
  let events: InspectedEvent[] = [];
  let selectedId: number | null = null;
  let live = true;
  let stop: (() => void) | null = null;
  const filter: { -readonly [K in keyof EventFilter]: EventFilter[K] } = { name: "", sourceId: "", consentScope: "" };
  let sources: readonly Source[] = [];
  let destinations = new Map<string, Destination>();

  const streamBox = el("div", { class: "stack" });
  const detailBox = el("div", { class: "stack" }, empty("Select an event to inspect its envelope and deliveries."));
  const sourceBox = el("span");
  const liveBadge = el("span");
  const traceBox = el("div", { class: "stack" });
  const attributionBox = el("div", { class: "stack" });

  const destName = (id: string) => destinations.get(id)?.name ?? id;
  const sourceName = (id: string) => sources.find((s) => s.id === id)?.name ?? id;

  const renderStream = () => {
    const shown = filterEvents(events, filter);
    replace(liveBadge, live ? badge("live · every 5s", "ok") : badge("paused"));
    replace(streamBox, shown.length === 0 ? empty(events.length ? "No events match these filters." : "No events yet. New events appear here as they arrive.") : table(
      ["Received", "Event", "Source", "Consent", "Deliveries"],
      shown.map((e) => ({
        selected: e.id === selectedId,
        onSelect: () => {
          selectedId = e.id;
          renderStream();
          void renderDetail(e);
        },
        cells: [
          when(e.received_at),
          el("span", { class: "mono" }, e.event_name),
          sourceName(e.source_id),
          badge(e.consent_scope, consentTone(e.consent_scope)),
          Object.entries(deliveryTally(e)).map(([status, n]) => badge(`${status} ${n}`, statusTone(status))),
        ],
      })),
    ));
  };

  const renderDetail = async (e: InspectedEvent) => {
    replace(detailBox,
      el("h3", undefined, e.event_name),
      kv([["Event id", el("span", { class: "mono" }, e.event_id)], ["Occurred", when(e.occurred_at)], ["Received", when(e.received_at)], ["Source", sourceName(e.source_id)], ["Consent", badge(e.consent_scope, consentTone(e.consent_scope))]]),
      el("h3", undefined, "Per-destination outcome"),
      e.deliveries.length ? table(["Destination", "Status", "Attempts", "Last error"], e.deliveries.map((d) => ({
        cells: [destName(d.destination_id), badge(d.status, statusTone(d.status)), d.attempts, d.last_error ?? "—"],
      }))) : empty("No destination took this event."),
      el("h3", undefined, "Redacted envelope"),
      el("p", { class: "muted" }, "The server masks email, phone, names, address, IP and device ids, and reduces click ids to “present”."),
      json(e.payload),
      el("h3", undefined, "Delivery attempts"),
      el("p", { class: "muted" }, "Loading the delivery log…"));
    try {
      const log = await ctx.api.deliveryLog({ event_id: e.event_id, limit: 50 });
      if (selectedId !== e.id) return;
      detailBox.lastChild?.remove();
      detailBox.appendChild(log.entries.length ? table(["When", "Destination", "Attempt", "Outcome", "HTTP", "Error"], log.entries.map((l) => ({
        cells: [when(l.createdAt), destName(l.destinationId), l.attempt, badge(l.outcome, statusTone(l.outcome)), l.responseStatus ?? "—", l.error ?? "—"],
      }))) : empty("No delivery attempts logged."));
    } catch (err) {
      ctx.fail(err, "load the delivery log");
    }
  };

  const feed = pollingFeed(() => ctx.api.listEvents({ limit: 100, ...(filter.sourceId ? { source_id: filter.sourceId } : {}) }));
  const startFeed = () => {
    stop?.();
    stop = live ? feed.start((page) => {
      events = mergeEvents(events, page);
      renderStream();
    }, (err) => {
      live = false;
      renderStream();
      ctx.fail(err, "refresh events");
    }) : null;
    renderStream();
  };
  ctx.onDispose(() => stop?.());

  const consentSelect = select<string>([["", "Any consent"], ["marketing", "marketing"], ["analytics", "analytics"], ["denied", "denied"], ["unknown", "unknown"]], "", (v) => {
    filter.consentScope = v;
    renderStream();
  });

  void Promise.all([ctx.api.listSources(), ctx.api.listDestinations()]).then(([s, d]) => {
    sources = s;
    destinations = new Map(d.map((x) => [x.id, x]));
    replace(sourceBox, field("Source", select<string>([["", "Any source"], ...s.map((x) => [x.id, `${x.name} (${x.kind})`] as const)], "", (v) => {
      filter.sourceId = v;
      events = [];
      startFeed();
    })));
    renderStream();
  }).catch((err) => ctx.fail(err, "load sources"));

  // ---- Order trace
  const renderTrace = (trace: OrderTrace) => {
    const s = summarizeTrace(trace);
    const verdictBadge = s.verdict === "verified" ? badge("verified server order (trust 2)", "ok")
      : s.verdict === "browser_only" ? badge("browser only (trust 1)", "warn")
      : s.verdict === "rejected" ? badge("rejected by engine", "danger") : badge("no events for this order");
    const entry = (e: TimelineEntry) => el("li", { class: e.lane },
      el("div", { class: "row" },
        el("strong", undefined, e.title),
        badge(e.trust === 2 ? "trust 2 · verified" : "trust 1 · browser", e.trust === 2 ? "ok" : "accent"),
        e.consent ? badge(`consent ${e.consentScope ?? ""}: ${e.consent}`, e.consent === "allowed" ? "ok" : e.consent === "blocked" ? "danger" : "warn") : null,
        e.amount ? el("span", { class: "mono" }, e.amount) : null),
      el("div", { class: "muted" }, when(e.at), e.eventId ? [" · ", el("span", { class: "mono" }, e.eventId)] : null),
      e.note ? el("div", undefined, e.note) : null,
      e.deliveries.length ? el("div", { class: "row" }, e.deliveries.map((d) => badge(`${d.destination_name}: ${d.status}${d.last_error ? ` (${d.last_error})` : ""}`, statusTone(d.status)))) : null);
    replace(traceBox,
      el("div", { class: "row" }, verdictBadge, s.pairedShop ? badge("paired shop", "accent") : badge("unpaired shop")),
      metrics([["Delivered", s.deliveredCount], ["Held browser", s.heldBrowserDeliveries], ["Blocked by consent", s.blockedConsentCount], ["Refunds", s.refundTotal ?? "none"]]),
      s.pairedShop ? el("p", { class: "muted" }, "For paired shops, browser purchases wait for the verified server order, which is the one destinations receive.") : null,
      s.days.length ? s.days.map((d) => [el("h3", undefined, d.day), el("ol", { class: "timeline" }, d.entries.map(entry))]) : empty("Nothing recorded for this order id."));
  };
  const orderInput = input({ class: "mono", placeholder: "Order id or number", autocomplete: "off", spellcheck: "false" });
  const runTrace = async () => {
    const id = orderInput.value.trim();
    if (!id) return;
    replace(traceBox, el("p", { class: "muted" }, "Tracing…"));
    try {
      renderTrace(await ctx.api.traceOrder(id));
    } catch (err) {
      replace(traceBox);
      ctx.fail(err, "trace this order");
    }
  };
  orderInput.addEventListener("keydown", (ev) => {
    if ((ev as KeyboardEvent).key === "Enter") void runTrace();
  });

  const loadAttribution = async () => {
    try {
      const page = await ctx.api.orderAttribution({ limit: 25 });
      replace(attributionBox, page.rows.length ? table(["Order", "Details"], page.rows.map((r) => {
        const order = typeof r.order_id === "string" ? r.order_id : "";
        return {
          onSelect: order ? () => {
            orderInput.value = order;
            void runTrace();
          } : undefined,
          cells: [el("span", { class: "mono" }, order || "—"), json(r)],
        };
      })) : empty("No attributed paid orders yet."));
    } catch (err) {
      ctx.fail(err, "load attributed orders");
    }
  };

  startFeed();
  return el("div", { class: "stack" },
    el("div", { class: "split" },
      section("Live events",
        el("div", { class: "row" },
          field("Event name", input({ placeholder: "purchase", autocomplete: "off" }, (v) => {
            filter.name = v;
            renderStream();
          })),
          sourceBox,
          field("Consent", consentSelect),
          button("Pause / resume", () => {
            live = !live;
            startFeed();
          }, { class: "ghost" }),
          liveBadge),
        streamBox),
      section("Event detail", detailBox)),
    section("Order trace",
      el("p", { class: "muted" }, "Shows browser observations (trust 1) next to the verified server order (trust 2), refunds, engine rejections and the consent verdict for each."),
      el("div", { class: "row" }, field("Order", orderInput), button("Trace order", () => void runTrace())),
      traceBox,
      el("div", { class: "row" }, button("Recent attributed orders", () => void loadAttribution(), { class: "ghost" })),
      attributionBox));
}
