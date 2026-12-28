import { toMajor } from "@archwayai/connections-spec";
// View 1: live event inspector (masked envelopes, per-destination outcomes), order trace (browser vs verified, refunds, consent),
// the Profile Decision API, and write-free source connector previews and replay plans.

import type { Destination, InspectedEvent, Json, JsonRecord, OrderTrace, Source, SourceConnectorSummary } from "../api-client.ts";
import { isCdpDisabled, StudioApiError } from "../api-client.ts";
import { badge, providerLabel, button, el, empty, field, input, json, kv, metrics, replace, select, table, tableLoading, when } from "../dom.ts";
import { DECISION_LOOKUPS, decisionRequest, formatDecisionSummary, STUDIO_CONNECTOR_SAMPLES } from "../model/experiments-and-caps.ts";
import type { DecisionLookup, DecisionSummary } from "../model/experiments-and-caps.ts";
import { filterEvents, mergeEvents } from "../model/operations.ts";
import type { EventFilter } from "../model/operations.ts";
import { eventLabel } from "../model/operator-labels.ts";
import { summarizeTrace } from "../model/order-trace.ts";
import type { TimelineEntry } from "../model/order-trace.ts";
import type { ViewContext } from "./context.ts";
import { cdpDisabledState, errorText, section } from "./context.ts";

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

const statusTone = (status: string) => (status === "delivered" ? "ok" : status === "blocked_consent" || status === "skipped" ? "warn" : status === "dead" || status === "dropped" ? "danger" : "neutral");

function isJsonRecord(value: Json | undefined): value is JsonRecord {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

export function inspectorView(ctx: ViewContext): HTMLElement {
  let events: InspectedEvent[] = [];
  let selectedId: number | null = null;
  let live = true;
  let stop: (() => void) | null = null;
  const filter: { -readonly [K in keyof EventFilter]: EventFilter[K] } = { name: "", sourceId: "", consentScope: "" };
  let sources: readonly Source[] = [];
  let destinations = new Map<string, Destination>();

  const streamColumns = ["Event", "About", "Time", "Result"];
  const streamBox = el("div", { class: "inventory-frame" }, tableLoading(streamColumns));
  const streamWarning = el("div", { class: "status warn row", role: "status", hidden: true });
  let initialRead = true;
  let lastReadAt: string | null = null;
  let readFailed = false;
  let outcome: "all" | "failed" | "consent" = "all";
  let search = "";
  let exactName = "";
  let eventType = "";
  const detailBox = el("div", { class: "stack activity-detail" }, empty("Select an event to inspect its envelope and deliveries."));
  const sourceBox = el("span");
  const titleSource = el("span");
  const liveBadge = el("span");
  const traceBox = el("div", { class: "stack" });
  const attributionBox = el("div", { class: "stack" });

  const destName = (id: string) => destinations.get(id)?.name ?? "Unknown destination";
  const sourceName = (id: string) => sources.find((s) => s.id === id)?.name ?? "Unknown source";
  const resultLabel = (status: string): string => {
    if (status === "delivered") return "Accepted";
    if (status === "blocked_consent") return "No consent";
    if (status === "maybe_delivered") return "Unconfirmed";
    if (status === "dead" || status === "failed" || status === "dropped") return "Failed";
    return eventLabel(status);
  };
  const props = (event: InspectedEvent): JsonRecord => {
    const properties = event.payload["properties"];
    return isJsonRecord(properties) ? properties : {};
  };
  const orderOf = (event: InspectedEvent): string | null => {
    const order = props(event)["order_id"];
    return typeof order === "number" || (typeof order === "string" && order.trim()) ? String(order) : null;
  };

  const renderStream = () => {
    const needle = search.trim().toLowerCase();
    const matching = filterEvents(events, filter).filter((event) => {
      if (exactName && ![event.event_name.toLowerCase(), eventLabel(event.event_name).toLowerCase()].includes(exactName)) return false;
      if (eventType && event.payload["type"] !== eventType) return false;
      return !needle || eventLabel(event.event_name).toLowerCase().includes(needle) || orderOf(event)?.toLowerCase().includes(needle);
    });
    const shown = matching.filter((event) => outcome === "all" || event.deliveries.some((delivery) =>
      outcome === "failed" ? resultLabel(delivery.status) === "Failed" : delivery.status === "blocked_consent"));
    drawOutcomes(matching);
    replace(liveBadge, live ? badge("Live", "ok") : badge(readFailed ? "Updates stopped" : "Paused"));
    streamWarning.hidden = !readFailed && live;
    replace(streamWarning,
      el("span", undefined, readFailed ? "Live events stopped updating." :
        lastReadAt ? `Paused. Last updated ${when(lastReadAt)}` : "Paused"),
      readFailed ? button("Refresh", () => { live = true; startFeed(); }, { class: "ghost" }) : null);
    replace(streamBox, initialRead ? tableLoading(streamColumns) :
      shown.length === 0 ? empty(events.length ? "No events match these filters." : "No events yet.") : table(
        streamColumns,
        shown.map((event) => {
          const order = orderOf(event);
          const title = props(event)["title"];
          const status = event.deliveries.find(d => resultLabel(d.status) === "Failed")?.status ??
            event.deliveries.find(d => d.status !== "delivered")?.status ?? event.deliveries[0]?.status;
          return {
            selected: event.id === selectedId,
            onSelect: () => {
              selectedId = event.id;
              renderStream();
              void renderDetail(event);
            },
            cells: [
              el("strong", undefined, eventLabel(event.event_name)),
              order ? `Order ${order}` : typeof title === "string" ? title : sourceName(event.source_id),
              when(event.received_at),
              status === "delivered" ? "Accepted" : status ? badge(resultLabel(status), statusTone(status)) : "No destinations",
            ],
          };
        }),
      ));
  };

  const renderDetail = async (event: InspectedEvent) => {
    const order = orderOf(event);
    const fields = props(event);
    const currency = fields["currency"];
    const amount = fields["order_total_minor"] ?? fields["total_cents"] ?? fields["value_minor"];
    let total = "—";
    if (typeof currency === "string" && /^[A-Z]{3}$/i.test(currency) && typeof amount === "number" && Number.isFinite(amount)) {
      total = new Intl.NumberFormat("en-US", { style: "currency", currency }).format(toMajor(amount, currency));
    }
    const traits = event.payload["traits"];
    const email = isJsonRecord(traits) ? traits["email"] : null;
    const logBox = el("div", { class: "stack" }, tableLoading(["When", "Destination", "Outcome", "Error"], 2));
    const copyError = el("p", { role: "alert", class: "status error" });
    replace(detailBox,
      el("div", { class: "row" }, el("h3", undefined, eventLabel(event.event_name)),
        button("×", () => { selectedId = null; detailBox.hidden = true; renderStream(); }, { class: "ghost inventory-actions text-action", "aria-label": "Close" })),
      el("p", { class: "muted" }, order ? `Order ${order}, ${when(event.received_at)}` : when(event.received_at)),
      kv([["Customer", typeof email === "string" ? email : "—"], ["Total", total], ["Came from", sourceName(event.source_id)],
        ["Consent", eventLabel(event.consent_scope)]]),
      el("h3", undefined, "Where it went"),
      event.deliveries.length ? el("div", { class: "inventory-frame" }, event.deliveries.map(delivery => {
        const destination = destinations.get(delivery.destination_id);
        return el("div", { class: "inventory-footer" },
          providerLabel(destination?.type ?? "", destName(delivery.destination_id)),
          el("div", undefined, badge(resultLabel(delivery.status), statusTone(delivery.status)),
            destination?.needs_reauth ? el("p", undefined, badge("Signed out", "danger")) : null,
            delivery.last_error ? el("p", undefined, delivery.last_error) : null));
      })) : empty("No destinations received this event."),
      el("details", undefined, el("summary", undefined, "For developers"),
        kv([["Event ID", event.event_id], ["Occurred", when(event.occurred_at)], ["Received", when(event.received_at)]]),
        el("p", { class: "muted" }, "The server masks personal fields. Click identifiers show only whether they were present."),
        json(event.payload)),
      logBox,
      el("div", { class: "row activity-footer" },
        order ? button("Follow order", () => { orderInput.value = order; chooseTrace(true); void runTrace(); }, { class: "primary" }) : null,
        button("Copy event", () => {
          void Promise.resolve().then(() => navigator.clipboard.writeText(JSON.stringify(event.payload, null, 2)))
            .then(() => ctx.status("Event copied.", "ok"), () => replace(copyError, "Could not copy. Select the event under For developers."));
        }, { class: "ghost" })),
      copyError);
    detailBox.hidden = false;
    try {
      const log = await ctx.api.deliveryLog({ event_id: event.event_id, limit: 50 });
      if (selectedId !== event.id) return;
      replace(logBox, el("details", undefined, el("summary", undefined, "Delivery attempts"),
        log.entries.length ? table(["When", "Destination", "Attempt", "Outcome", "HTTP", "Error"], log.entries.map((entry) => ({
          cells: [when(entry.createdAt), destName(entry.destinationId), entry.attempt,
            badge(resultLabel(entry.outcome), statusTone(entry.outcome)), entry.responseStatus ?? "—", entry.error ?? "—"],
        }))) : empty("No delivery attempts logged.")));
    } catch (err) {
      if (selectedId !== event.id) return;
      replace(logBox, el("p", { role: "alert" }, "Could not load delivery attempts."),
        button("Try again", () => void renderDetail(event), { class: "ghost" }));
      ctx.fail(err, "load the delivery log");
    }
  };

  const feed = pollingFeed(() => ctx.api.listEvents({ limit: 100, ...(filter.sourceId ? { source_id: filter.sourceId } : {}) }));
  const startFeed = () => {
    stop?.();
    stop = live ? feed.start((page) => {
      events = mergeEvents(events, page);
      lastReadAt = new Date().toISOString();
      readFailed = false;
      if (initialRead && ctx.eventId) {
        const requested = events.find((event) => event.event_id === ctx.eventId);
        if (requested) {
          selectedId = requested.id;
          void renderDetail(requested);
        } else {
          detailBox.hidden = false;
          replace(detailBox, el("p", { role: "status" }, "This event is outside the loaded sample."),
            el("details", undefined, el("summary", undefined, "For developers"), ctx.eventId),
            button("Close", () => { detailBox.hidden = true; }, { class: "ghost" }));
        }
      }
      initialRead = false;
      if (selectedId !== null && !events.some((event) => event.id === selectedId)) {
        replace(detailBox, el("p", { role: "status", class: "status warn" }, "This event is outside the loaded sample."),
          button("Close", () => { selectedId = null; detailBox.hidden = true; renderStream(); }, { class: "ghost" }),
          button("Follow order", () => {}, { disabled: true, class: "ghost" }),
          button("Send test event", () => {}, { disabled: true, class: "ghost" }));
      }
      renderStream();
    }, (err) => {
      live = false;
      initialRead = false;
      readFailed = true;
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
    const options = [["", "All sources"] as const, ...s.map(x => [x.id, x.name] as const)];
    const choose = (value: string) => {
      filter.sourceId = value;
      headerSelect.value = filterSelect.value = value;
      if (live) startFeed();
      else renderStream();
    };
    const headerSelect = select<string>(options, "", choose);
    const filterSelect = select<string>(options, "", choose);
    headerSelect.setAttribute("aria-label", "Activity source");
    replace(titleSource, headerSelect);
    replace(sourceBox, field("Source", filterSelect));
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
      e.deliveries.length ? el("div", { class: "row" }, e.deliveries.map((d) => badge(`${d.destination_name}: ${resultLabel(d.status)}${d.last_error ? ` (${d.last_error})` : ""}`, statusTone(d.status)))) : null);
    replace(traceBox,
      el("div", { class: "row" }, verdictBadge, s.pairedShop ? badge("paired shop", "accent") : badge("unpaired shop")),
      metrics([["Accepted", s.deliveredCount], ["Held browser", s.heldBrowserDeliveries], ["Blocked by consent", s.blockedConsentCount], ["Refunds", s.refundTotal ?? "none"]]),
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

  const tracePanel = section("Order trace",
    el("p", { class: "muted" }, "Compare site events with the verified server order, refunds and delivery."),
    el("div", { class: "row" }, field("Order", orderInput), button("Follow order", () => void runTrace())),
    traceBox,
    button("Recent attributed orders", () => void loadAttribution(), { class: "ghost" }),
    attributionBox);
  const filterPopover = el("details", { class: "inventory-filter" }, el("summary", undefined, "Filter"),
    el("form", { class: "card stack", "aria-label": "Filter activity", on: { submit: (event: Event) => event.preventDefault() } },
      el("h3", undefined, "Filter activity"), sourceBox,
      field("Exact event name", input({ placeholder: "Enter an event name" }, (value) => {
        exactName = value.trim().toLowerCase();
        renderStream();
      })),
      field("Event type", select<string>([["", "All types"], ["track", "Track"], ["page", "Page"], ["identify", "Identify"],
        ["screen", "Screen"], ["group", "Group"]], "", (value) => {
        eventType = value;
        renderStream();
      })),
      button("Clear filters", () => {
        filter.sourceId = filter.consentScope = exactName = eventType = "";
        consentSelect.value = "";
        const source = titleSource.querySelector("select");
        if (source) source.value = "";
        filterPopover.querySelectorAll("select, input").forEach((node) => {
          if (node instanceof HTMLSelectElement || node instanceof HTMLInputElement) node.value = "";
        });
        if (live) startFeed();
        else renderStream();
      }, { class: "ghost" })));
  const pause = button("Pause", () => {
    live = !live;
    replace(pause, live ? "Pause" : "Resume");
    startFeed();
  }, { class: "ghost" });
  const outcomes = el("div", { class: "inventory-chips", role: "group", "aria-label": "Delivery result" });
  function drawOutcomes(rows: readonly InspectedEvent[] = []) {
    replace(outcomes, ([["all", "All"], ["failed", "Failed"], ["consent", "No consent"]] as const).map(([key, label]) =>
      button(key === "all" || !lastReadAt ? label : label + " " + rows.filter((event) => event.deliveries.some((delivery) =>
        key === "failed" ? resultLabel(delivery.status) === "Failed" : delivery.status === "blocked_consent")).length,
      () => { outcome = key; renderStream(); }, { "aria-pressed": String(key === outcome) })));
  }
  drawOutcomes();

  const developerStatus = el("div", { class: "status", role: "status" });
  const toolsContext: ViewContext = {
    ...ctx,
    status: (message, tone) => { replace(developerStatus, message); developerStatus.className = `status ${tone ?? "info"}`; },
    fail: (error, doing) => { replace(developerStatus, errorText(error, doing)); developerStatus.className = "status error"; ctx.fail(error, doing); },
  };
  const developerDialog = el("dialog", { class: "activity-tools", "aria-label": "For developers" },
    el("h2", undefined, "For developers"), el("p", { class: "muted" }, "Activity tools"), developerStatus,
    el("div", { class: "split" }, connectorSection(toolsContext), decisionSection(toolsContext)),
    el("div", { class: "row tools-footer" }, button("Close", () => developerDialog.close(), { class: "ghost" })));
  ctx.onDispose(() => { if (developerDialog.open) developerDialog.close(); });

  const controls = el("div", { class: "row inventory-actions" },
    liveBadge, el("details", { class: "inventory-filter" }, el("summary", undefined, "More"),
      el("div", { class: "card stack activity-menu" }, field("Consent", consentSelect), button("For developers", () => developerDialog.showModal(), { class: "ghost" }))), pause);
  const stream = el("div", { class: "stack activity-stream" },
    el("div", { class: "activity-split" },
      el("section", { class: "stack" },
        el("div", { class: "row" }, outcomes,
          el("div", { class: "inventory-search" },
            input({ type: "search", placeholder: "Order number or event", "aria-label": "Search events" }, (value) => {
              search = value;
              renderStream();
            }), filterPopover)),
        streamWarning, streamBox),
      detailBox));
  detailBox.hidden = true;
  detailBox.className = "stack activity-detail";
  const liveTab = button("Live", () => chooseTrace(false), { role: "tab", "aria-selected": "true" });
  const traceTab = button("Follow an order", () => chooseTrace(true), { role: "tab", "aria-selected": "false" });
  function chooseTrace(show: boolean) {
    controls.hidden = show;
    stream.hidden = show;
    tracePanel.hidden = !show;
    liveTab.setAttribute("aria-selected", String(!show));
    traceTab.setAttribute("aria-selected", String(show));
  }
  chooseTrace(false);
  startFeed();
  return el("div", { class: "stack activity-view" },
    el("div", { class: "row" }, el("h2", undefined, "Activity"), titleSource, controls),
    el("nav", { class: "tabs", role: "tablist", "aria-label": "Activity views" }, liveTab, traceTab),
    stream, tracePanel, developerDialog);

}

// ---- Profile Decision API

function decisionSection(ctx: ViewContext): HTMLElement {
  let lookup: DecisionLookup = "user_id";
  const valueInput = input({ placeholder: "Customer number", autocomplete: "off", spellcheck: "false", "aria-label": "Identifier" });
  const bypass = el("input", { type: "checkbox" });
  const resultBox = el("div", { class: "stack" }, kv([["Result", "No decision returned"]]));

  const render = (s: DecisionSummary) => replace(resultBox,
    el("div", { class: "row" }, badge(s.status, s.statusTone), badge(`cache ${s.cache}`, s.cacheTone), el("span", { class: "muted" }, s.statusText)),
    kv([["Profile", s.profileId ? el("span", { class: "mono" }, s.profileId) : "—"], ["Matched by", s.matchedBy ?? "—"], ["As of", when(s.asOf)]]),
    s.status === "resolved" || s.status === "suppressed" ? [
      el("h3", undefined, `Audiences (${s.audienceCount})`),
      s.audiences.length ? el("div", { class: "row" }, s.audiences.map((a) => badge(a.name, "accent"))) : empty("In no audience."),
      el("h3", undefined, "Holdouts"),
      s.holdouts.length ? table(["Journey", "Split node", "Arm", "Assigned"], s.holdouts.map((h) => ({
        cells: [el("span", { class: "mono" }, h.journey_id), el("span", { class: "mono" }, h.split_node_id), badge(h.label, h.is_holdout ? "warn" : "ok"), when(h.assigned_at)],
      }))) : empty("In no holdout."),
      el("h3", undefined, "Consent"),
      s.consent.length ? el("div", { class: "row" }, s.consent.map((c) => badge(`${c.channel}: ${c.status}`, c.tone))) : empty("No consent recorded."),
      el("h3", undefined, "Traits"),
      el("p", { class: "muted" }, "The server drops raw email, phone and IP traits before answering."),
      json(s.traits),
      el("h3", undefined, "Scores"),
      json(s.scores),
    ] : null);

  const run = async () => {
    const req = decisionRequest(lookup, valueInput.value, { bypassCache: bypass.checked });
    // The identifier is read once and cleared, like the admin key. It is never kept in storage or the URL.
    valueInput.value = "";
    if (!req.ok) return ctx.status(req.message, "warn");
    replace(resultBox, el("p", { class: "muted" }, "Deciding…"));
    try {
      render(formatDecisionSummary(await ctx.api.decideProfile(req.input)));
    } catch (err) {
      replace(resultBox, isCdpDisabled(err) ? cdpDisabledState() : null);
      if (!isCdpDisabled(err)) ctx.fail(err, "decide for this profile");
    }
  };
  valueInput.addEventListener("keydown", (ev) => {
    if ((ev as KeyboardEvent).key === "Enter") void run();
  });

  const lookupName = (key: DecisionLookup) => key === "user_id" ? "Customer number" : key === "profile_id" ? "Profile ID" : eventLabel(key);
  const identifier = field(lookupName(lookup), valueInput);
  return section("Profile decision",
    field("Look up by", select<DecisionLookup>(DECISION_LOOKUPS.map(key => [key, lookupName(key)] as const), lookup, v => {
      lookup = v;
      valueInput.value = "";
      valueInput.placeholder = lookupName(v);
      replace(identifier, lookupName(v), valueInput);
    })),
    identifier,
    button("Check profile", () => void run()),
    el("label", { class: "row" }, bypass, "Use the latest data"),
    resultBox);
}

// ---- Source connectors: write-free preview and dry-run cursor replay

const SAMPLE_PAYLOADS = STUDIO_CONNECTOR_SAMPLES;

function connectorSection(ctx: ViewContext): HTMLElement {
  let connectors: readonly SourceConnectorSummary[] = [];
  let provider = "";
  let sourceId = "";
  const pickerBox = el("div", { class: "row" }, el("p", { class: "muted" }, "Loading connectors…"));
  const eventsBox = el("div", { class: "stack" });
  const payloadText = el("textarea", { spellcheck: "false", "aria-label": "Webhook payload JSON" });
  const topicInput = input({ placeholder: "Topic header, when the body has none", autocomplete: "off" });
  const checkpointText = input({ placeholder: "Paste a checkpoint", spellcheck: "false", "aria-label": "Replay checkpoint JSON" });
  const resultBox = el("div", { class: "stack" });

  let nextCheckpoint = "";
  const useCheckpoint = button("Use this checkpoint", () => {
    checkpointText.value = nextCheckpoint;
    ctx.status("Checkpoint loaded. Plan the same payload again: it should emit nothing.", "ok");
  }, { class: "ghost", disabled: true });
  let revision = 0;
  const invalidate = () => {
    revision++;
    replace(resultBox);
    nextCheckpoint = "";
    useCheckpoint.disabled = true;
  };
  for (const control of [payloadText, topicInput, checkpointText]) control.addEventListener("input", invalidate);
  const useSample = () => {
    invalidate();
    const sample = SAMPLE_PAYLOADS[provider];
    payloadText.value = JSON.stringify(sample?.payload ?? {}, null, 2);
    topicInput.value = sample?.topic ?? "";
    checkpointText.value = "";
    replace(resultBox);
  };
  const renderEvents = () => {
    const spec = connectors.find((c) => c.provider === provider);
    replace(eventsBox, spec ? [
      el("p", { class: "muted" }, `Signed with ${spec.signature.scheme} in ${spec.signature.headers.join(", ")}, ${spec.signature.toleranceSec}s tolerance.${spec.topicHeader ? ` Topic header: ${spec.topicHeader}.` : ""}`),
      table(["Topic", "Event", "Type", "What it means"], spec.events.map((e) => ({ cells: [el("span", { class: "mono" }, e.topic), el("span", { class: "mono" }, e.eventName), e.type, e.description] }))),
    ] : null);
  };
  const payload = (): Json | undefined => {
    try {
      return JSON.parse(payloadText.value) as Json;
    } catch {
      ctx.status("The payload must be valid JSON.", "warn");
      return undefined;
    }
  };
  const topic = () => topicInput.value.trim() || undefined;

  const preview = async () => {
    const body = payload();
    if (body === undefined || !provider) return;
    replace(resultBox, el("p", { class: "muted" }, "Mapping…"));
    try {
      const r = await ctx.api.previewSourceConnector(provider, { payload: body, ...(topic() ? { topic: topic() } : {}) });
      const mapped = r.mapped as { ok: boolean; reason?: string; events?: readonly JsonRecord[]; ignored?: readonly JsonRecord[] } | undefined;
      replace(resultBox,
        el("div", { class: "row" }, badge(`writes ${String(r.writes ?? "Not known")}`, "ok"), mapped?.ok ? badge(`${mapped.events?.length ?? 0} event(s)`, "accent") : badge(`not mapped: ${mapped?.reason ?? "unknown"}`, "danger")),
        mapped?.ok && mapped.events?.length ? table(["Event", "Type", "Occurred", "Trait keys", "Issues"], mapped.events.map((e) => ({
          cells: [el("span", { class: "mono" }, String(e.event_name)), String(e.type), when(typeof e.occurred_at === "string" ? e.occurred_at : null),
            Array.isArray(e.trait_keys) && e.trait_keys.length ? e.trait_keys.join(", ") : "—",
            Array.isArray(e.canonical_issues) && e.canonical_issues.length ? badge(e.canonical_issues.map(String).join("; "), "warn") : badge("canonical", "ok")],
        }))) : null,
        mapped?.ignored?.length ? [el("h3", undefined, "Ignored"), json(mapped.ignored)] : null,
        el("p", { class: "muted" }, "Raw names, emails and phones stay out of the preview: it lists trait keys only."),
        json(r));
    } catch (err) {
      replace(resultBox);
      ctx.fail(err, "preview this connector");
    }
  };

  const plan = async () => {
    const body = payload();
    if (body === undefined || !provider) return;
    if (!sourceId) return ctx.status("Choose the source the replay is for.", "warn");
    let checkpoint: Json | undefined;
    if (checkpointText.value.trim()) {
      try {
        checkpoint = JSON.parse(checkpointText.value) as Json;
      } catch {
        return ctx.status("The checkpoint must be valid JSON, or empty to start from the beginning.", "warn");
      }
    }
    invalidate();
    const request = revision;
    replace(resultBox, el("p", { class: "muted" }, "Planning…"));
    try {
      const r = await ctx.api.planSourceConnectorReplay(provider, {
        source_id: sourceId, deliveries: [{ payload: body, ...(topic() ? { topic: topic() } : {}) }], ...(checkpoint !== undefined ? { checkpoint } : {}),
      });
      if (request !== revision) return;
      nextCheckpoint = r.checkpoint == null ? "" : JSON.stringify(r.checkpoint);
      useCheckpoint.disabled = !nextCheckpoint;
      const p = (r.plan ?? {}) as { emit?: readonly JsonRecord[]; suppressed?: readonly JsonRecord[]; deferred?: number; unmapped?: readonly JsonRecord[] };
      replace(resultBox,
        el("div", { class: "row" }, badge(`mode ${String(r.mode)}`, "ok"), badge("nothing ingested", "ok")),
        metrics([["Would emit", p.emit?.length ?? 0], ["Suppressed", p.suppressed?.length ?? 0], ["Deferred", p.deferred ?? 0], ["Unmapped", p.unmapped?.length ?? 0]]),
        p.emit?.length ? table(["Event", "Position", "Idempotency key"], p.emit.map((e) => ({
          cells: [el("span", { class: "mono" }, String(e.event_name)), when((e.position as JsonRecord | undefined)?.timestamp as string | undefined), el("span", { class: "mono" }, String(e.idempotency_key).slice(0, 16) + "…")],
        }))) : null,
        p.suppressed?.length ? [el("h3", undefined, "Suppressed"), table(["Reason", "Idempotency key"], p.suppressed.map((s) => ({ cells: [badge(String(s.reason), "warn"), el("span", { class: "mono" }, s.idempotency_key ? String(s.idempotency_key).slice(0, 16) + "…" : "—")] })))] : null,
        p.unmapped?.length ? [el("h3", undefined, "Unmapped"), json(p.unmapped)] : null,
        kv([["Next checkpoint digest", el("span", { class: "mono" }, String(r.checkpoint_digest ?? "—"))]]),
        );
    } catch (err) {
      if (request !== revision) return;
      replace(resultBox);
      ctx.fail(err, "plan this replay");
    }
  };

  void Promise.all([ctx.api.listSourceConnectors(), ctx.api.listSources()]).then(([{ connectors: list }, sources]) => {
    connectors = list;
    provider = list[0]?.provider ?? "";
    sourceId = "";
    replace(pickerBox, list.length ? [
      field("Connector", select<string>(list.map((c) => [c.provider, c.label] as const), provider, (v) => { provider = v; useSample(); renderEvents(); })),
      field("Source", select<string>([["", "Choose a source"], ...sources.map((s) => [s.id, `${s.name} (${s.kind})`] as const)], sourceId, (v) => { sourceId = v; checkpointText.value = ""; invalidate(); })),
    ] : empty("This server ships no declarative connectors."));
    useSample();
    renderEvents();
  }).catch((err) => {
    if (err instanceof StudioApiError && err.code === "not_found") return replace(pickerBox, empty("This server does not serve declarative source connectors."));
    replace(pickerBox);
    ctx.fail(err, "load source connectors");
  });

  return section("Source connectors",
    pickerBox,
    field("Topic", topicInput),
    field("Event data", payloadText),
    el("div", { class: "row" }, button("Preview mapping", () => void preview(), { class: "ghost" }), button("Reset sample", useSample, { class: "ghost" })),
    field("Checkpoint", checkpointText),
    el("div", { class: "row" }, button("Plan replay", () => void plan(), { class: "ghost" }), useCheckpoint),
    el("details", undefined, el("summary", undefined, "Connector events"), eventsBox),
    resultBox);
}
