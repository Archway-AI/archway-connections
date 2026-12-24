// View 1: live event inspector (masked envelopes, per-destination outcomes), order trace (browser vs verified, refunds, consent),
// the Profile Decision API, and write-free source connector previews and replay plans.

import type { Destination, InspectedEvent, Json, JsonRecord, OrderTrace, Source, SourceConnectorSummary } from "../api-client.ts";
import { isCdpDisabled, StudioApiError } from "../api-client.ts";
import { badge, button, el, empty, field, input, json, kv, metrics, replace, select, table, when } from "../dom.ts";
import { DECISION_LOOKUPS, decisionRequest, formatDecisionSummary, STUDIO_CONNECTOR_SAMPLES } from "../model/experiments-and-caps.ts";
import type { DecisionLookup, DecisionSummary } from "../model/experiments-and-caps.ts";
import { deliveryTally, filterEvents, mergeEvents } from "../model/operations.ts";
import type { EventFilter } from "../model/operations.ts";
import { summarizeTrace } from "../model/order-trace.ts";
import type { TimelineEntry } from "../model/order-trace.ts";
import type { ViewContext } from "./context.ts";
import { cdpDisabledState, section } from "./context.ts";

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
      attributionBox),
    el("div", { class: "split" }, decisionSection(ctx), connectorSection(ctx)));
}

// ---- Profile Decision API

function decisionSection(ctx: ViewContext): HTMLElement {
  let lookup: DecisionLookup = "profile_id";
  const valueInput = input({ class: "mono", placeholder: "Identifier", autocomplete: "off", spellcheck: "false", "aria-label": "Identifier" });
  const bypass = el("input", { type: "checkbox" });
  const resultBox = el("div", { class: "stack" });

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

  return section("Profile Decision API",
    el("p", { class: "muted" }, "What server-side personalization sees for one person: audiences, holdout arms, consent, traits and scores. The identifier is cleared after each lookup."),
    el("div", { class: "row" },
      field("Look up by", select(DECISION_LOOKUPS, lookup, (v) => { lookup = v; })),
      field("Identifier", valueInput),
      el("label", { class: "row" }, bypass, "Bypass cache"),
      button("Decide", () => void run())),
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
  const payloadText = el("textarea", { class: "mono", spellcheck: "false", "aria-label": "Webhook payload JSON" });
  const topicInput = input({ class: "mono", placeholder: "Topic header, when the body has none", autocomplete: "off" });
  const checkpointText = el("textarea", { class: "mono", spellcheck: "false", "aria-label": "Replay checkpoint JSON" });
  const resultBox = el("div", { class: "stack" });

  const useSample = () => {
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
        el("div", { class: "row" }, badge(`writes ${String(r.writes ?? 0)}`, "ok"), mapped?.ok ? badge(`${mapped.events?.length ?? 0} event(s)`, "accent") : badge(`not mapped: ${mapped?.reason ?? "unknown"}`, "danger")),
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
    replace(resultBox, el("p", { class: "muted" }, "Planning…"));
    try {
      const r = await ctx.api.planSourceConnectorReplay(provider, {
        source_id: sourceId, deliveries: [{ payload: body, ...(topic() ? { topic: topic() } : {}) }], ...(checkpoint !== undefined ? { checkpoint } : {}),
      });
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
        el("div", { class: "row" }, button("Use this checkpoint", () => {
          checkpointText.value = JSON.stringify(r.checkpoint ?? null, null, 2);
          ctx.status("Checkpoint loaded. Plan the same payload again: it should emit nothing.", "ok");
        }, { class: "ghost" })));
    } catch (err) {
      replace(resultBox);
      ctx.fail(err, "plan this replay");
    }
  };

  void Promise.all([ctx.api.listSourceConnectors(), ctx.api.listSources()]).then(([{ connectors: list }, sources]) => {
    connectors = list;
    provider = list[0]?.provider ?? "";
    sourceId = sources[0]?.id ?? "";
    replace(pickerBox, list.length ? [
      field("Connector", select<string>(list.map((c) => [c.provider, c.label] as const), provider, (v) => { provider = v; useSample(); renderEvents(); })),
      field("Source", select<string>([["", "Choose a source"], ...sources.map((s) => [s.id, `${s.name} (${s.kind})`] as const)], sourceId, (v) => { sourceId = v; })),
    ] : empty("This server ships no declarative connectors."));
    useSample();
    renderEvents();
  }).catch((err) => {
    if (err instanceof StudioApiError && err.code === "not_found") return replace(pickerBox, empty("This server does not serve declarative source connectors."));
    replace(pickerBox);
    ctx.fail(err, "load source connectors");
  });

  return section("Source connectors (preview & replay)",
    el("p", { class: "muted" }, "Paste a sample webhook body to see the canonical events it maps to, or plan a cursor replay. Both are read-only: nothing is ingested."),
    pickerBox,
    eventsBox,
    field("Payload", payloadText),
    field("Topic", topicInput),
    field("Checkpoint (optional)", checkpointText, "Paste a checkpoint from an earlier plan to see what it suppresses."),
    el("div", { class: "row" }, button("Preview mapping", () => void preview()), button("Dry-run replay plan", () => void plan(), { class: "ghost" }), button("Reset sample", useSample, { class: "ghost" })),
    resultBox);
}
