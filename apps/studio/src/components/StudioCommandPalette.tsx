"use client";

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import {
  Activity,
  ArrowRight,
  Compass,
  Receipt,
  Search,
  Users,
  X,
} from "lucide-react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@archwayai/ui/ui";

interface PaletteItem {
  readonly id: string;
  readonly group: "actions" | "pages";
  readonly title: string;
  readonly subtitle: string;
  readonly href: string;
  readonly icon: "page" | "trace" | "profile" | "event";
  readonly keywords?: readonly string[] | undefined;
}

const STUDIO_PAGES: readonly PaletteItem[] = [
  {
    id: "page-overview",
    group: "pages",
    title: "Overview",
    subtitle: "Pipeline health, 14-day event volume, and active sources",
    href: "/",
    icon: "page",
    keywords: ["home", "dashboard", "kpi", "pipeline"],
  },
  {
    id: "page-sources",
    group: "pages",
    title: "Sources",
    subtitle: "Shopify Engine, Web Pixel, HTTP API, webhooks, and rate limits",
    href: "/sources",
    icon: "page",
    keywords: ["ingest", "write key", "pixel", "engine", "webhook"],
  },
  {
    id: "page-debugger",
    group: "pages",
    title: "Live Event Debugger",
    subtitle: "Inspect live masked payloads, deliveries, and Order Trace",
    href: "/debugger",
    icon: "page",
    keywords: ["events", "stream", "json", "payload", "order trace", "inspect"],
  },
  {
    id: "page-destinations",
    group: "pages",
    title: "Destinations",
    subtitle: "Connected destinations, 24h match-input health, DLQ, and delivery log",
    href: "/destinations",
    icon: "page",
    keywords: ["dlq", "queue", "meta", "ga4", "google ads", "klaviyo", "log", "breaker"],
  },
  {
    id: "page-migration",
    group: "pages",
    title: "Website migration",
    subtitle: "Review Segment mappings and test the switch to Klaviyo",
    href: "/migration",
    icon: "page",
    keywords: ["segment", "website", "pixel", "klaviyo", "rollback"],
  },
  {
    id: "page-profiles",
    group: "pages",
    title: "Profiles & Identity",
    subtitle: "Profile 360, identity graph, consent matrix, and IDR policy",
    href: "/profiles",
    icon: "page",
    keywords: ["cdp", "customer", "email", "identity", "idr", "conflicts", "merge"],
  },
  {
    id: "page-schemas",
    group: "pages",
    title: "Schemas & Governance",
    subtitle: "Tracking plans, contract violations, engine rejections, and erasures",
    href: "/schemas",
    icon: "page",
    keywords: ["tracking plan", "violations", "privacy", "erasure", "gdpr", "rejections"],
  },
  {
    id: "page-audiences",
    group: "pages",
    title: "Audiences & Journeys",
    subtitle: "Saved audiences, static lists, journeys, and cohort sync outbox",
    href: "/audiences",
    icon: "page",
    keywords: ["segments", "lists", "journeys", "cohort", "outbox"],
  },
  {
    id: "page-objects",
    group: "pages",
    title: "Custom objects",
    subtitle: "Object types, typed schemas, and linked records",
    href: "/objects",
    icon: "page",
    keywords: ["custom objects", "schema", "records", "types"],
  },
  {
    id: "page-suppressions",
    group: "pages",
    title: "Suppressions",
    subtitle: "Suppressed contacts, bulk suppress, unsuppress, and export",
    href: "/suppressions",
    icon: "page",
    keywords: ["suppression", "unsubscribe", "dnc", "do not contact", "opt out"],
  },
  {
    id: "page-metrics",
    group: "pages",
    title: "Metrics",
    subtitle: "Event volume per name and segments built from events",
    href: "/metrics",
    icon: "page",
    keywords: ["metrics", "events", "volume", "segment"],
  },
  {
    id: "page-syncs",
    group: "pages",
    title: "Warehouse syncs",
    subtitle: "Preview warehouse changes, test Klaviyo profile syncs and inspect order attribution",
    href: "/syncs",
    icon: "page",
    keywords: ["retl", "bigquery", "snowflake", "databricks", "attribution", "sql"],
  },
  {
    id: "page-settings",
    group: "pages",
    title: "Settings",
    subtitle: "Workspace metadata, shadow dry-run fence, data graph, and OIDC session",
    href: "/settings",
    icon: "page",
    keywords: ["workspace", "shadow", "oidc", "session", "data graph"],
  },
];

function ItemIcon({ icon }: { readonly icon: PaletteItem["icon"] }) {
  switch (icon) {
    case "trace":
      return <Receipt className="size-3.5 shrink-0 text-ds-accent" aria-hidden="true" />;
    case "profile":
      return <Users className="size-3.5 shrink-0 text-ds-accent" aria-hidden="true" />;
    case "event":
      return <Activity className="size-3.5 shrink-0 text-ds-accent" aria-hidden="true" />;
    default:
      return <Compass className="size-3.5 shrink-0 text-ds-muted" aria-hidden="true" />;
  }
}

export function StudioCommandPalette({
  open,
  onOpenChange,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
}) {
  const router = useRouter();
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setActiveIndex(0);
    const frame = window.requestAnimationFrame(() => inputRef.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, [open]);

  const items: readonly PaletteItem[] = useMemo(() => {
    const trimmed = query.trim();
    const needle = trimmed.toLowerCase();
    const out: PaletteItem[] = [];

    if (trimmed.length > 0) {
      out.push({
        id: "action-order-trace",
        group: "actions",
        title: `Trace order "${trimmed}"`,
        subtitle: "Open Order Trace in Debugger to inspect purchase, refunds, and deliveries",
        href: `/debugger?tab=trace&order=${encodeURIComponent(trimmed)}`,
        icon: "trace",
      });
      out.push({
        id: "action-profile-search",
        group: "actions",
        title: `Search profiles for "${trimmed}"`,
        subtitle: "Lookup by email, customer ID, external ID, profile UUID, or name",
        href: `/profiles?search=${encodeURIComponent(trimmed)}`,
        icon: "profile",
      });
      if (/^[a-z0-9._-]+$/i.test(trimmed)) {
        out.push({
          id: "action-event-filter",
          group: "actions",
          title: `Filter Debugger by event "${trimmed}"`,
          subtitle: "Inspect matching live events and masked payloads",
          href: `/debugger?event=${encodeURIComponent(trimmed)}`,
          icon: "event",
        });
      }
    }

    const matchingPages = trimmed
      ? STUDIO_PAGES.filter((p) =>
          [p.title, p.subtitle, ...(p.keywords ?? [])].join(" ").toLowerCase().includes(needle),
        )
      : STUDIO_PAGES;

    return [...out, ...matchingPages];
  }, [query]);

  useEffect(() => {
    setActiveIndex((prev) => (items.length === 0 ? 0 : prev >= items.length ? 0 : prev));
  }, [items.length]);

  const close = () => {
    onOpenChange(false);
    setQuery("");
  };

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (items.length > 0) setActiveIndex((prev) => (prev + 1) % items.length);
      return;
    }
    if (event.key === "ArrowUp") {
      event.preventDefault();
      if (items.length > 0) setActiveIndex((prev) => (prev - 1 + items.length) % items.length);
      return;
    }
    if (event.key === "Enter") {
      const selected = items[activeIndex];
      if (selected) {
        event.preventDefault();
        close();
        router.push(selected.href);
      }
    }
  };

  const actionItems = items.filter((i) => i.group === "actions");
  const pageItems = items.filter((i) => i.group === "pages");
  let runningIdx = 0;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        onOpenChange(next);
        if (!next) setQuery("");
      }}
    >
      <DialogContent className="w-[calc(100vw-1.5rem)] max-w-xl gap-0 overflow-hidden p-0">
        <DialogHeader className="sr-only">
          <DialogTitle>Connections Quick Jump & Lookup</DialogTitle>
          <DialogDescription>
            Jump to Connections Studio pages, trace an order ID, or search customer profiles.
          </DialogDescription>
        </DialogHeader>

        <div className="flex items-center gap-2.5 border-b border-ds-line bg-ds-card px-4 py-3">
          <Search className="size-4 shrink-0 text-ds-muted" aria-hidden="true" />
          <input
            ref={inputRef}
            type="text"
            role="combobox"
            aria-expanded="true"
            aria-controls="studio-cmd-results"
            aria-label="Jump to a page, trace an order ID, or search profiles"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={handleKeyDown}
            placeholder="Jump to page, paste an order ID, or search a profile…"
            className="min-w-0 flex-1 bg-transparent text-sm text-ds-foreground placeholder:text-ds-dim focus:outline-none"
          />
          {query ? (
            <button
              type="button"
              aria-label="Clear query"
              onClick={() => {
                setQuery("");
                setActiveIndex(0);
                inputRef.current?.focus();
              }}
              className="inline-flex size-6 items-center justify-center rounded-ds-sm text-ds-muted hover:bg-ds-subtle hover:text-ds-foreground"
            >
              <X className="size-3.5" aria-hidden="true" />
            </button>
          ) : null}
        </div>

        <div
          id="studio-cmd-results"
          role="listbox"
          aria-label="Command palette results"
          className="max-h-[min(26rem,60vh)] overflow-y-auto bg-ds-card p-2"
        >
          {actionItems.length > 0 ? (
            <div className="mb-2">
              <div className="px-2.5 py-1 text-[0.6875rem] font-semibold tracking-wide text-ds-muted uppercase">
                Quick Lookup
              </div>
              <div className="flex flex-col gap-0.5">
                {actionItems.map((item) => {
                  const idx = runningIdx++;
                  const active = idx === activeIndex;
                  return (
                    <Link
                      key={item.id}
                      href={item.href}
                      role="option"
                      aria-selected={active}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={close}
                      className={`flex items-center justify-between gap-3 rounded-ds-sm px-2.5 py-2 text-left transition-colors ${
                        active ? "bg-ds-accent-soft" : "hover:bg-ds-subtle"
                      }`}
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        <ItemIcon icon={item.icon} />
                        <div className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-xs font-medium text-ds-foreground">
                            {item.title}
                          </span>
                          <span className="truncate text-[0.75rem] text-ds-muted">
                            {item.subtitle}
                          </span>
                        </div>
                      </div>
                      <ArrowRight
                        className={`size-3.5 shrink-0 ${active ? "text-ds-accent" : "text-ds-dim"}`}
                        aria-hidden="true"
                      />
                    </Link>
                  );
                })}
              </div>
            </div>
          ) : null}

          {pageItems.length > 0 ? (
            <div>
              <div className="px-2.5 py-1 text-[0.6875rem] font-semibold tracking-wide text-ds-muted uppercase">
                Pages
              </div>
              <div className="flex flex-col gap-0.5">
                {pageItems.map((item) => {
                  const idx = runningIdx++;
                  const active = idx === activeIndex;
                  return (
                    <Link
                      key={item.id}
                      href={item.href}
                      role="option"
                      aria-selected={active}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={close}
                      className={`flex items-center justify-between gap-3 rounded-ds-sm px-2.5 py-2 text-left transition-colors ${
                        active ? "bg-ds-accent-soft" : "hover:bg-ds-subtle"
                      }`}
                    >
                      <div className="flex min-w-0 flex-1 items-center gap-2.5">
                        <ItemIcon icon={item.icon} />
                        <div className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate text-xs font-medium text-ds-foreground">
                            {item.title}
                          </span>
                          <span className="truncate text-[0.75rem] text-ds-muted">
                            {item.subtitle}
                          </span>
                        </div>
                      </div>
                      <ArrowRight
                        className={`size-3.5 shrink-0 ${active ? "text-ds-accent" : "text-ds-dim"}`}
                        aria-hidden="true"
                      />
                    </Link>
                  );
                })}
              </div>
            </div>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ds-line bg-ds-subtle px-4 py-2 text-[0.6875rem] text-ds-muted">
          <div className="flex items-center gap-3">
            <span>
              <kbd className="rounded border border-ds-line bg-ds-card px-1 py-0.5 text-[0.625rem]">
                ↑↓
              </kbd>{" "}
              Navigate
            </span>
            <span>
              <kbd className="rounded border border-ds-line bg-ds-card px-1 py-0.5 text-[0.625rem]">
                ↵
              </kbd>{" "}
              Open
            </span>
            <span>
              <kbd className="rounded border border-ds-line bg-ds-card px-1 py-0.5 text-[0.625rem]">
                Esc
              </kbd>{" "}
              Close
            </span>
          </div>
          <span>Connections Studio</span>
        </div>
      </DialogContent>
    </Dialog>
  );
}
