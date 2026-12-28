"use client";
import { useDialogFocus } from "./useDialogFocus.ts";

import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import Link from "next/link";
import { Check, ChevronDown, Contact, Copy, DollarSign, Grid2X2, Link2, Mail, MessageSquare, RefreshCw, Search, TriangleAlert, type LucideIcon } from "lucide-react";
import {
  Disclosure,
  DialogFooter,
  FilterChips,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  SelectField,
} from "@archwayai/ui/ui";
import { useStudio } from "./StudioProvider.tsx";
import { ProviderMark } from "./ProviderMark.tsx";
import { humanizeSourceKind } from "../lib/format.ts";
import type {
  CreateSourcePayload,
  CreateSourceResponse,
  SourceConnectorSpecSummary,
  SourceConnectorsResponse,
} from "../lib/types.ts";

/* ── Source kind registry shared by the wizard and the source workspace ── */

/**
 * How a source authenticates ingest. Mirrors the server's create/rotate rules:
 * `write_key` kinds get a generated key, `engine` may supply or auto-generate an HMAC secret,
 * `signing_secret` kinds must supply one, and `system` sources cannot be created or rotated here.
 */
export type SourceCredentialMode = "write_key" | "engine" | "signing_secret" | "system";

export type SourceCategory = "core" | "connector" | "webhook";

export const WEBHOOK_SOURCE_KINDS = [
  "shopify",
  "stripe",
  "zendesk",
  "gorgias",
  "appsflyer",
  "adjust",
  "branch",
  "airbridge",
] as const;

export const CONNECTOR_SOURCE_KINDS = [
  "connector_stripe",
  "connector_hubspot",
  "connector_recharge",
  "connector_klaviyo",
  "connector_attentive",
  "connector_gorgias",
] as const;

export const MIN_SIGNING_SECRET_LENGTH = 16;
export const MAX_RATE_LIMIT_PER_MINUTE = 100_000;
const DEFAULT_RATE_LIMIT_PER_MINUTE = 6000;

export function parseRate(value: string) {
  return /^(?:[0-9]+|[0-9]{1,3}(?:,[0-9]{3})+)$/.test(value) ? Number(value.replaceAll(",", "")) : NaN;
}

export function isSystemSource(source: { readonly kind: string; readonly name: string }): boolean {
  return (
    source.kind === "reverse_etl" ||
    source.kind === "canonical_import" ||
    source.name.startsWith("__archway_")
  );
}

export function connectorProviderOf(kind: string): string | null {
  return kind.startsWith("connector_") ? kind.slice("connector_".length) : null;
}

export function SourceRateInput({ id, value, disabled, onChange }: {
  readonly id: string;
  readonly value: string;
  readonly disabled?: boolean;
  readonly onChange: (value: string) => void;
}) {
  return (
    <Input id={id} className="aui-num" inputMode="numeric" value={value} disabled={disabled}
      onChange={(event) => onChange(event.target.value)}
      onBlur={() => {
        const rate = parseRate(value);
        if (Number.isSafeInteger(rate)) onChange(rate.toLocaleString("en-US"));
      }} />
  );
}

export function sourceCredentialMode(source: {
  readonly kind: string;
  readonly name: string;
}): SourceCredentialMode {
  if (isSystemSource(source)) return "system";
  if (source.kind === "http" || source.kind === "pixel") return "write_key";
  if (source.kind === "engine") return "engine";
  if (connectorProviderOf(source.kind) || (WEBHOOK_SOURCE_KINDS as readonly string[]).includes(source.kind)) {
    return "signing_secret";
  }
  return "system";
}

export interface IngestInstructions {
  readonly endpoint: string;
  readonly snippet: string;
  readonly note: string;
}

const API_BASE = "$CONNECTIONS_API_URL";

/** Endpoint and copy-ready snippet for a source. Credentials stay as shell variables so they never land in history. */
export function buildIngestInstructions(kind: string, sourceId: string): IngestInstructions | null {
  if (kind === "http" || kind === "pixel") {
    const endpoint = `${API_BASE}/v1/track`;
    return {
      endpoint,
      snippet: [
        `curl -X POST "${endpoint}" \\`,
        `  -H "Content-Type: application/json" \\`,
        `  -H "X-Write-Key: $ARCHWAY_WRITE_KEY" \\`,
        `  -d '{"event_id":"evt_0001","event_name":"page_view","occurred_at":"2026-01-01T00:00:00Z","identity":{"instance_id":"cid_1"}}'`,
      ].join("\n"),
      note: "Send events with the write key in the X-Write-Key header. Bearer and Basic auth also work.",
    };
  }
  if (kind === "engine") {
    const endpoint = `${API_BASE}/v1/sources/engine`;
    return {
      endpoint,
      snippet: [
        `POST ${endpoint}`,
        "X-Shopify-Shop-Domain: <shop>.myshopify.com",
        "X-Shopify-Topic: orders/paid",
        "X-Shopify-Hmac-Sha256: <base64 HMAC-SHA256 of the raw body>",
      ].join("\n"),
      note: "Point the commerce engine outbox here and sign each body with the engine HMAC secret.",
    };
  }
  const provider = connectorProviderOf(kind);
  if (provider) {
    const endpoint = `${API_BASE}/v1/sources/connectors/${provider}/${sourceId}/webhook`;
    return {
      endpoint,
      snippet: endpoint,
      note: `Register this URL as the ${humanizeSourceKind(kind).replace("Connector · ", "")} webhook and use the same signing secret there.`,
    };
  }
  if ((WEBHOOK_SOURCE_KINDS as readonly string[]).includes(kind)) {
    const endpoint = `${API_BASE}/v1/sources/webhooks/${kind}/${sourceId}`;
    return {
      endpoint,
      snippet: endpoint,
      note: "Register this URL with the provider and use the same signing secret there.",
    };
  }
  return null;
}

/* ── Copy button ── */

export function CopyButton({
  value,
  label = "Copy",
  className,
}: {
  readonly value: string;
  readonly label?: string | undefined;
  readonly className?: string | undefined;
}) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") return;
    const timer = window.setTimeout(() => setState("idle"), 2000);
    return () => window.clearTimeout(timer);
  }, [state]);
  return (
    <Button
      type="button"
      variant="secondary"
      size="sm"
      className={`shrink-0 gap-1.5 ${className ?? ""}`}
      onClick={() => {
        if (!navigator.clipboard) return setState("failed");
        void navigator.clipboard
          .writeText(value)
          .then(() => setState("copied"))
          .catch(() => setState("failed"));
      }}
    >
      {state === "copied" ? (
        <Check className="size-3.5 text-ds-success" aria-hidden="true" />
      ) : label === "Copy" && (
        <Copy className="size-3.5" aria-hidden="true" />
      )}
      <span>{state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : label}</span>
    </Button>
  );
}

/** One-time secret display with copy and a warning that it will not be shown again. */
export function OneTimeSecret({ label, value, snippet, onCopyFailure }: {
  readonly label: string;
  readonly value: string;
  readonly snippet?: string | undefined;
  readonly onCopyFailure?: (failed: boolean) => void;
}) {
  const id = useId();
  const input = useRef<HTMLInputElement>(null);
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(value);
      setState("copied");
      onCopyFailure?.(false);
    } catch {
      setState("failed");
      onCopyFailure?.(true);
      input.current?.focus();
      input.current?.select();
    }
  };
  return (
    <div className="grid min-w-0 justify-items-start gap-2 text-sm">
      <Label htmlFor={id}>{label}</Label>
      <Input id={id} ref={input} value={value} readOnly aria-describedby={id + "-help"} />
      <p id={id + "-help"} className={!onCopyFailure || (snippet && state !== "failed") ? "text-[13px] text-ds-dim" : "sr-only"}>
        {!onCopyFailure && "Copy the key now. It is shown only once. "}You can select the key and copy it by hand.
      </p>
      <div className={state === "failed" || !snippet ? "grid w-full gap-2" : "flex flex-wrap items-center gap-2"}>
        <Button type="button" variant="secondary" size="sm" onClick={() => void copy()}>Copy key</Button>
        {snippet && state !== "failed" && <CopyButton value={snippet} label="Copy install code" />}
      </div>
      {state === "copied" && <p role="status">Key copied.</p>}
      {state === "failed" && (
        <p role="alert" className="flex w-full items-center gap-2 rounded-ds-sm border border-ds-line bg-ds-subtle px-4 py-3 font-medium">
          <TriangleAlert className="size-4 text-ds-warning" aria-hidden="true" />
          Copy failed. Select the key to copy it.
        </p>
      )}
    </div>
  );
}

/* ── Catalog ── */

interface CatalogEntry {
  readonly kind: string;
  readonly label: string;
  readonly category: SourceCategory;
  readonly description: string;
  readonly signatureScheme: string | null;
  readonly eventCount: number | null;
}

const featured: Readonly<Record<string, { description: string; icon?: LucideIcon }>> = {
  engine: { description: "Orders, checked as they arrive" },
  pixel: { description: "What visitors do in the browser", icon: Grid2X2 },
  http: { description: "Events you send with a key", icon: Link2 },
  connector_stripe: { description: "Payments", icon: DollarSign },
  connector_hubspot: { description: "Contacts and deals", icon: Contact },
  connector_recharge: { description: "Subscriptions", icon: RefreshCw },
  connector_klaviyo: { description: "Email activity", icon: Mail },
  connector_gorgias: { description: "Support tickets", icon: MessageSquare },
  zendesk: { description: "Support tickets", icon: MessageSquare },
};

const CORE_ENTRIES: readonly CatalogEntry[] = [
  {
    kind: "engine",
    label: "Shopify store",
    category: "core",
    description: "Verified commerce webhooks from the commerce engine outbox, signed with HMAC.",
    signatureScheme: "HMAC-SHA256",
    eventCount: null,
  },
  {
    kind: "pixel",
    label: "Website",
    category: "core",
    description: "Browser storefront events from the web pixel, authenticated with a write key.",
    signatureScheme: null,
    eventCount: null,
  },
  {
    kind: "http",
    label: "Your server",
    category: "core",
    description: "Server-side track, identify, and batch calls authenticated with a write key.",
    signatureScheme: null,
    eventCount: null,
  },
];

const WEBHOOK_ENTRIES: readonly CatalogEntry[] = WEBHOOK_SOURCE_KINDS.map((kind) => ({
  kind,
  label: humanizeSourceKind(kind).replace("Webhook · ", "") + " webhook",
  category: "webhook",
  description: "Connect a signed source.",
  signatureScheme: "Provider signature",
  eventCount: null,
}));

function connectorEntries(specs: readonly SourceConnectorSpecSummary[] | null): readonly CatalogEntry[] {
  const byKind = new Map((specs ?? []).map((spec) => [`connector_${spec.provider}`, spec] as const));
  const kinds = [
    ...CONNECTOR_SOURCE_KINDS,
    ...[...byKind.keys()].filter((k) => !(CONNECTOR_SOURCE_KINDS as readonly string[]).includes(k)),
  ];
  return kinds.map((kind) => {
    const spec = byKind.get(kind);
    return {
      kind,
      label: spec?.label ?? humanizeSourceKind(kind).replace("Connector · ", ""),
      category: "connector",
      description: spec
        ? `Declarative connector v${spec.version}. Verifies ${spec.signature.headers.join(", ") || "signed"} headers.`
        : "Declarative connector. Spec details unavailable.",
      signatureScheme: spec?.signature.scheme ?? null,
      eventCount: spec ? spec.events.length : null,
    };
  });
}

const CATEGORY_TABS: ReadonlyArray<{ readonly value: "all" | SourceCategory; readonly label: string }> = [
  { value: "all", label: "All" },
  { value: "core", label: "Your store and site" },
  { value: "connector", label: "Apps" },
  { value: "webhook", label: "Webhooks" },
];

const ENVIRONMENT_OPTIONS = [
  { value: "production", label: "Production" },
  { value: "preview", label: "Preview" },
  { value: "test", label: "Test" },
] as const;

const CONSENT_OPTIONS = [
  { value: "unknown", label: "Unknown" },
  { value: "marketing", label: "Marketing" },
  { value: "analytics", label: "Analytics" },
  { value: "denied", label: "Refused" },
] as const;

export type SourceEnvironment = (typeof ENVIRONMENT_OPTIONS)[number]["value"];
export type SourceConsentScope = (typeof CONSENT_OPTIONS)[number]["value"];
export const SOURCE_ENVIRONMENT_OPTIONS = ENVIRONMENT_OPTIONS;
export const SOURCE_CONSENT_OPTIONS = CONSENT_OPTIONS;

/* ── Wizard ── */

type WizardState =
  | { readonly step: "pick" }
  | { readonly step: "configure"; readonly entry: CatalogEntry }
  | { readonly step: "receipt"; readonly entry: CatalogEntry; readonly created: CreateSourceResponse };

interface FormState {
  readonly name: string;
  readonly environment: SourceEnvironment;
  readonly consent: SourceConsentScope;
  readonly rateLimit: string;
  readonly secret: string;
}

const EMPTY_FORM: FormState = {
  name: "",
  environment: "production",
  consent: "unknown",
  rateLimit: DEFAULT_RATE_LIMIT_PER_MINUTE.toLocaleString("en-US"),
  secret: "",
};

function errorMessage(err: unknown, fallback: string): string {
  if (err instanceof Error && err.message) return err.message;
  return fallback;
}

export interface AddSourceModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  /** Called right after the server creates the source, so the parent can refresh its list. */
  readonly onCreated?: ((created: CreateSourceResponse) => void) | undefined;
}

export function AddSourceModal({ open, onOpenChange, onCreated }: AddSourceModalProps) {
  const focus = useDialogFocus();
  const { fetchJson, mutateJson, canWrite, refreshOverview } = useStudio();
  const [state, setState] = useState<WizardState>({ step: "pick" });
  const [connectors, setConnectors] = useState<readonly SourceConnectorSpecSummary[] | null>(null);
  const [connectorsError, setConnectorsError] = useState<string | null>(null);
  const [category, setCategory] = useState<"all" | SourceCategory>("all");
  const [expanded, setExpanded] = useState(false);
  const [choice, setChoice] = useState("");
  const [query, setQuery] = useState("");
  const [form, setForm] = useState<FormState>(EMPTY_FORM);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const controller = new AbortController();
    setConnectorsError(null);
    fetchJson<SourceConnectorsResponse>("/api/studio/connectors", controller.signal)
      .then((data) => setConnectors(Array.isArray(data?.connectors) ? data.connectors : []))
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setConnectorsError(errorMessage(err, "Could not load the connector catalog."));
      });
    return () => controller.abort();
  }, [open, fetchJson]);

  const reset = useCallback(() => {
    setState({ step: "pick" });
    setCategory("all");
    setExpanded(false);
    setQuery("");
    setChoice("");
    setForm(EMPTY_FORM);
    setSubmitError(null);
    setSubmitting(false);
  }, []);

  useEffect(() => {
    if (!open) reset();
  }, [open, reset]);

  const handleOpenChange = (next: boolean) => {
    if (!next) reset();
    onOpenChange(next);
  };

  const catalog = useMemo(
    () => [...CORE_ENTRIES, ...connectorEntries(connectors), ...WEBHOOK_ENTRIES],
    [connectors],
  );

  const featuredOnly = category === "all" && !query.trim() && !expanded;
  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return catalog.filter((entry) => {
      if (featuredOnly) return Boolean(featured[entry.kind]);
      if (category !== "all" && entry.category !== category) return false;
      if (!needle) return true;
      return `${entry.label} ${entry.kind} ${entry.description} ${featured[entry.kind]?.description ?? ""}`.toLowerCase().includes(needle);
    });
  }, [catalog, category, query, featuredOnly]);

  const selected = visible.find((entry) => entry.kind === choice) ?? visible[0];
  const pick = (entry: CatalogEntry) => {
    setForm({ ...EMPTY_FORM, name: entry.label });
    setSubmitError(null);
    setState({ step: "configure", entry });
  };

  const configureEntry = state.step === "configure" ? state.entry : null;
  const mode = configureEntry ? sourceCredentialMode({ kind: configureEntry.kind, name: "" }) : null;

  const rate = parseRate(form.rateLimit);
  const validRate = Number.isInteger(rate) && rate >= 1 && rate <= MAX_RATE_LIMIT_PER_MINUTE;
  const validation = useMemo(() => {
    if (!configureEntry) return null;
    const name = form.name.trim();
    if (!name) return "Enter a source name.";
    if (!validRate) {
      return `Rate limit must be a whole number from 1 to ${MAX_RATE_LIMIT_PER_MINUTE.toLocaleString("en-US")}.`;
    }
    const secret = form.secret.trim();
    if (mode === "signing_secret" && secret.length < MIN_SIGNING_SECRET_LENGTH) {
      return `The verification key must be at least ${MIN_SIGNING_SECRET_LENGTH} characters.`;
    }
    if (mode === "engine" && secret.length > 0 && secret.length < MIN_SIGNING_SECRET_LENGTH) {
      return `HMAC secret must be at least ${MIN_SIGNING_SECRET_LENGTH} characters, or leave it blank to generate one.`;
    }
    return null;
  }, [configureEntry, form, mode, validRate]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!configureEntry || validation || !canWrite) return;
    setSubmitting(true);
    setSubmitError(null);
    const secret = form.secret.trim();
    const payload: CreateSourcePayload = {
      kind: configureEntry.kind,
      name: form.name.trim(),
      environment: form.environment,
      default_consent_scope: form.consent,
      rate_limit_per_minute: parseRate(form.rateLimit),
      ...(mode !== "write_key" && secret ? { hmac_secret: secret } : {}),
    };
    try {
      const created = await mutateJson<CreateSourceResponse>("/api/studio/sources", {
        method: "POST",
        body: payload,
      });
      setForm(EMPTY_FORM);
      setState({ step: "receipt", entry: configureEntry, created });
      const { write_key: _wk, hmac_secret: _hs, ...publicCreated } = created;
      onCreated?.(publicCreated);
      void refreshOverview();
    } catch (err) {
      setSubmitError(errorMessage(err, "Could not create the source."));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent {...focus} className={`max-h-[90vh] gap-3 overflow-y-auto ${state.step === "pick" ? "max-w-[640px]" : mode === "signing_secret" ? "max-w-[580px]" : "max-w-[560px]"}`}>
        {state.step === "pick" ? (
          <>
            <DialogHeader>
              <DialogTitle>Add source</DialogTitle>
              <DialogDescription>Choose where events come from.</DialogDescription>
            </DialogHeader>
            <div className="flex min-w-0 flex-col gap-3">
              <div className="relative min-w-0">
                <Search
                  className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ds-muted"
                  aria-hidden="true"
                />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search sources"
                  aria-label="Search source catalog"
                  className="pl-8"
                />
              </div>
              <FilterChips
                label="Source category"
                value={category}
                onValueChange={setCategory}
                options={CATEGORY_TABS}
              />
              {connectorsError ? (
                <p className="text-[0.6875rem] text-ds-warning">
                  Connector specs unavailable: {connectorsError}
                </p>
              ) : null}
              {visible.length === 0 ? (
                <p className="py-6 text-center text-xs text-ds-muted">No sources match your search.</p>
              ) : (
                <ul className="grid max-h-[44vh] gap-2.5 overflow-auto sm:grid-cols-3">
                  {visible.map((entry) => {
                    const item = featured[entry.kind];
                    const Icon = item?.icon;
                    return (
                      <li key={entry.kind}>
                        <button
                          type="button"
                          aria-pressed={entry === selected}
                          className="h-full w-full cursor-pointer rounded-ds-md border border-ds-line p-3 text-left text-sm hover:bg-ds-hover aria-pressed:border-ds-foreground"
                          onClick={() => setChoice(entry.kind)}
                        >
                          <span className={`flex items-center gap-2 ${entry.kind === "engine" || entry.kind === "pixel" ? "font-semibold" : "font-medium"}`}>
                            {Icon ? <Icon aria-hidden="true" className="size-4" /> :
                              <span className="[&>svg]:size-4! [&>span]:size-4!"><ProviderMark kind={entry.kind} /></span>}
                            {featuredOnly && entry.kind === "zendesk" ? "Zendesk" : entry.label}
                          </span>
                          <span className="mt-1 block max-w-[17ch] text-[13px] text-ds-muted">
                            {item?.description ?? (entry.category === "webhook" ? "Signed webhook" :
                              entry.eventCount === null ? "App connector" : entry.eventCount + " mapped events")}
                          </span>
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
            <DialogFooter>
              {featuredOnly && visible.length < catalog.length && (
                <Button size="sm" variant="ghost" className="mr-auto" onClick={() => setExpanded(true)}>More sources<ChevronDown aria-hidden className="size-3" /></Button>
              )}
              <Button size="sm" variant="secondary" onClick={() => handleOpenChange(false)}>
                Cancel
              </Button>
              <Button size="sm" variant="primary" disabled={!selected} onClick={() => selected && pick(selected)}>
                Next
              </Button>
            </DialogFooter>
          </>
        ) : null}
        {state.step === "configure" ? (
          <form onSubmit={(e) => void submit(e)} className="grid min-w-0 gap-3">
            <DialogHeader className="mb-0">
              <DialogTitle>
                Add {state.entry.kind === "pixel" ? "your website" : state.entry.label}
              </DialogTitle>
              <DialogDescription>
                {mode === "write_key" ? "You get a key after you create it. It is shown once." : `Connect a signed source from ${form.name.trim() || state.entry.label}.`}
              </DialogDescription>
            </DialogHeader>
            <div className={`grid min-w-0 gap-3 ${mode === "write_key" ? "sm:grid-cols-2" : "sm:[&>*]:col-span-2"}`}>
              <div className="flex min-w-0 flex-col gap-1.5 sm:col-span-2">
                <Label htmlFor="add-source-name">Name</Label>
                <Input
                  id="add-source-name"
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  required
                  autoFocus
                />
              </div>
              {mode === "signing_secret" || mode === "engine" ? (
                <div className="flex min-w-0 flex-col gap-1.5 sm:col-span-2">
                  <Label htmlFor="add-source-secret">
                    {mode === "engine" ? "Verification key (optional)" : "Verification key"}
                  </Label>
                  <Input
                    id="add-source-secret"
                    aria-describedby="add-source-secret-hint"
                    placeholder={mode === "engine" ? "Leave blank to generate a key" : "Paste the key"}
                    type="password"
                    autoComplete="off"
                    className={form.secret ? "aui-mono" : undefined}
                    value={form.secret}
                    onChange={(e) => setForm({ ...form, secret: e.target.value })}
                    required={mode === "signing_secret"}
                    minLength={mode === "signing_secret" ? MIN_SIGNING_SECRET_LENGTH : undefined}
                    maxLength={4096}
                  />
                  <p id="add-source-secret-hint" className="text-[13px] text-ds-dim">
                    {mode === "engine"
                      ? "Leave blank to generate a secret. Copy a generated secret before closing."
                      : `At least ${MIN_SIGNING_SECRET_LENGTH} characters. It is shown only once.`}
                  </p>
                </div>
              ) : null}
              <div className="flex min-w-0 flex-col gap-1.5">
                <Label htmlFor="add-source-consent">Consent when an event says nothing</Label>
                <SelectField
                  id="add-source-consent"
                  aria-label="Default consent scope"
                  value={form.consent}
                  onValueChange={(v) => setForm({ ...form, consent: v as SourceConsentScope })}
                  options={CONSENT_OPTIONS}
                />
              </div>
              <div className="flex min-w-0 flex-col gap-1.5">
                <Label htmlFor="add-source-rate">Most requests a minute</Label>
                <SourceRateInput id="add-source-rate" value={form.rateLimit}
                  onChange={(rateLimit) => setForm({ ...form, rateLimit })} />
                <p className="text-[13px] text-ds-muted">
                  1 to 100,000. One batch counts as one request. Requests over this limit are refused.
                </p>
              </div>
            </div>
            <Disclosure openOnError summary="For developers" className={mode === "write_key" ? "" : "[&_summary]:text-sm! [&_summary]:font-medium! [&_summary]:text-ds-foreground!"}>
              <div className="mt-3 grid gap-1.5">
                <Label htmlFor="add-source-env">Environment</Label>
                <SelectField
                  id="add-source-env"
                  aria-label="Environment"
                  value={form.environment}
                  onValueChange={(v) => setForm({ ...form, environment: v as SourceEnvironment })}
                  options={ENVIRONMENT_OPTIONS}
                />
                {state.entry.signatureScheme && state.entry.signatureScheme !== "Provider signature" && (
                  <p className="text-[13px] text-ds-muted">{state.entry.signatureScheme}</p>
                )}
              </div>
            </Disclosure>
            {validation && form.name.trim() ? <p className="text-[13px] text-ds-muted">{validation}</p> : null}
            {submitError ? (
              <div
                role="alert"
                className="rounded-ds-sm border border-ds-danger/40 bg-ds-danger-soft px-3 py-2 text-xs text-ds-danger"
              >
                {submitError}
              </div>
            ) : null}
            <DialogFooter>
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => setState({ step: "pick" })}
              >
                <span>Back</span>
              </Button>
              <div className="flex items-center gap-2">
                {!canWrite ? <span className="text-xs text-ds-muted">Read-only console role</span> : null}
                <Button
                  variant="primary"
                  type="submit"
                  size="sm"
                  disabled={submitting || Boolean(validation) || !canWrite}
                >
                  {submitting ? "Creating…" : "Create source"}
                </Button>
              </div>
            </DialogFooter>
          </form>
        ) : null}

        {state.step === "receipt" ? (
          <CredentialReceipt
            entry={state.entry}
            created={state.created}
            onDone={() => handleOpenChange(false)}
          />
        ) : null}
      </DialogContent>
    </Dialog>
  );
}

function CredentialReceipt({
  entry,
  created,
  onDone,
}: {
  readonly entry: CatalogEntry;
  readonly created: CreateSourceResponse;
  readonly onDone: () => void;
}) {
  const instructions = buildIngestInstructions(created.kind, created.id);
  const [failed, setFailed] = useState(false);
  const websiteFailure = entry.kind === "pixel" && failed;
  return (
    <div className="min-w-0 space-y-2.5">
      {(websiteFailure || created.hmac_secret) && (
        <div className="-mx-(--aui-dialog-pad) -mt-(--aui-dialog-pad) mb-6 border-b border-ds-line bg-ds-subtle px-(--aui-dialog-pad) py-2.5 text-[13px] text-ds-muted">
          {websiteFailure ? "Copy failed" : "Generated key"}
        </div>
      )}
      <DialogHeader className="gap-2 pb-0">
        <DialogTitle>{websiteFailure ? "Copy the website key" : `${created.name} is ready`}</DialogTitle>
        <DialogDescription>
          {websiteFailure ? "It is shown only once." : created.write_key ? "Copy the key now. It is not shown again." :
            created.hmac_secret ? "Copy the key now. It is shown only once." : entry.label}
        </DialogDescription>
      </DialogHeader>
      {created.write_key && <OneTimeSecret label="Key" value={created.write_key} snippet={instructions?.snippet} onCopyFailure={setFailed} />}
      {created.hmac_secret && <OneTimeSecret label="Verification key" value={created.hmac_secret} onCopyFailure={setFailed} />}
      {!created.write_key && !created.hmac_secret ? (
        <p className="text-xs text-ds-muted">
          The signing secret you entered is stored sealed. Connections never shows it again.
        </p>
      ) : null}
      {instructions && !created.write_key && !created.hmac_secret && <div><CopyButton value={instructions.snippet} label="Copy install code" /></div>}
      <Disclosure summary={instructions && failed && !created.hmac_secret ? "Install code" : "For developers"}>
        <div className="flex min-w-0 flex-col gap-1.5">
          <span className="text-[0.6875rem] font-medium text-ds-muted">Source ID</span>
          <div className="flex min-w-0 items-center gap-2">
            <code className="aui-mono min-w-0 flex-1 break-all rounded-ds-sm border border-ds-line bg-ds-subtle px-2.5 py-1.5 text-[0.75rem] text-ds-foreground">
              {created.id}
            </code>
            <CopyButton value={created.id} />
          </div>
        </div>
        {instructions ? (
          <div className="flex min-w-0 flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[0.6875rem] font-medium text-ds-muted">Send events</span>
              {(failed || created.hmac_secret) && <CopyButton value={instructions.snippet} label="Copy install code" />}
            </div>
            <pre className="aui-mono overflow-x-auto rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-[0.75rem] leading-relaxed text-ds-foreground">
              {instructions.snippet}
            </pre>
            <p className="text-[0.6875rem] text-ds-muted">{instructions.note}</p>
          </div>
        ) : null}
      </Disclosure>
      <DialogFooter>
        <Button type="button" variant="secondary" size="sm" onClick={onDone}>
          Done
        </Button>
        <Link
          href={`/sources/${encodeURIComponent(created.id)}`}
          onClick={onDone}
          className="inline-flex h-8 items-center rounded-ds-sm bg-ds-foreground px-3 text-[13px] font-medium text-ds-ground"
        >
          Open source
        </Link>
      </DialogFooter>
    </div>
  );
}
