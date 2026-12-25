"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";
import Link from "next/link";
import { AlertTriangle, ArrowLeft, Check, Copy, Search } from "lucide-react";
import {
  Badge,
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

export function sourceCredentialMode(source: { readonly kind: string; readonly name: string }): SourceCredentialMode {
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
      note: "Point a commerce engine webhook subscription here and sign each body with the engine HMAC secret.",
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
        void navigator.clipboard
          .writeText(value)
          .then(() => setState("copied"))
          .catch(() => setState("failed"));
      }}
    >
      {state === "copied" ? (
        <Check className="size-3.5 text-ds-success" aria-hidden="true" />
      ) : (
        <Copy className="size-3.5" aria-hidden="true" />
      )}
      <span>{state === "copied" ? "Copied" : state === "failed" ? "Copy failed" : label}</span>
    </Button>
  );
}

/** One-time secret display with copy and a warning that it will not be shown again. */
export function OneTimeSecret({ label, value }: { readonly label: string; readonly value: string }) {
  return (
    <div className="space-y-2 rounded-ds-sm border border-ds-warning/50 bg-ds-subtle p-3">
      <div className="flex items-start gap-2 text-xs text-ds-warning">
        <AlertTriangle className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
        <span>Copy this {label.toLowerCase()} now. It will not be shown again.</span>
      </div>
      <div className="flex min-w-0 items-center gap-2">
        <code className="aui-mono min-w-0 flex-1 break-all rounded-ds-sm border border-ds-line bg-ds-card px-2.5 py-1.5 text-[0.75rem] text-ds-foreground">
          {value}
        </code>
        <CopyButton value={value} />
      </div>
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

const CORE_ENTRIES: readonly CatalogEntry[] = [
  {
    kind: "http",
    label: "HTTP API",
    category: "core",
    description: "Server-side track, identify, and batch calls authenticated with a write key.",
    signatureScheme: null,
    eventCount: null,
  },
  {
    kind: "pixel",
    label: "Web Pixel",
    category: "core",
    description: "Browser storefront events from the web pixel, authenticated with a write key.",
    signatureScheme: null,
    eventCount: null,
  },
  {
    kind: "engine",
    label: "Shopify Engine",
    category: "core",
    description: "Verified commerce webhooks from the commerce engine, signed with HMAC.",
    signatureScheme: "HMAC-SHA256",
    eventCount: null,
  },
];

const WEBHOOK_ENTRIES: readonly CatalogEntry[] = WEBHOOK_SOURCE_KINDS.map((kind) => ({
  kind,
  label: humanizeSourceKind(kind).replace("Webhook · ", ""),
  category: "webhook",
  description: "Legacy signed provider webhook mapped into canonical events.",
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
  { value: "core", label: "Core SDKs" },
  { value: "connector", label: "Declarative Connectors" },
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
  { value: "denied", label: "Denied" },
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
  rateLimit: String(DEFAULT_RATE_LIMIT_PER_MINUTE),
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
  const { fetchJson, mutateJson, canWrite, refreshOverview } = useStudio();
  const [state, setState] = useState<WizardState>({ step: "pick" });
  const [connectors, setConnectors] = useState<readonly SourceConnectorSpecSummary[] | null>(null);
  const [connectorsError, setConnectorsError] = useState<string | null>(null);
  const [category, setCategory] = useState<"all" | SourceCategory>("all");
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
    setQuery("");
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

  const visible = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return catalog.filter((entry) => {
      if (category !== "all" && entry.category !== category) return false;
      if (!needle) return true;
      return `${entry.label} ${entry.kind} ${entry.description}`.toLowerCase().includes(needle);
    });
  }, [catalog, category, query]);

  const pick = (entry: CatalogEntry) => {
    setForm({ ...EMPTY_FORM, name: entry.label });
    setSubmitError(null);
    setState({ step: "configure", entry });
  };

  const configureEntry = state.step === "configure" ? state.entry : null;
  const mode = configureEntry ? sourceCredentialMode({ kind: configureEntry.kind, name: "" }) : null;

  const validation = useMemo(() => {
    if (!configureEntry) return null;
    const name = form.name.trim();
    if (!name) return "Enter a source name.";
    const rate = Number(form.rateLimit);
    if (!Number.isInteger(rate) || rate < 1 || rate > MAX_RATE_LIMIT_PER_MINUTE) {
      return `Rate limit must be a whole number from 1 to ${MAX_RATE_LIMIT_PER_MINUTE.toLocaleString("en-US")}.`;
    }
    const secret = form.secret.trim();
    if (mode === "signing_secret" && secret.length < MIN_SIGNING_SECRET_LENGTH) {
      return `Signing secret must be at least ${MIN_SIGNING_SECRET_LENGTH} characters.`;
    }
    if (mode === "engine" && secret.length > 0 && secret.length < MIN_SIGNING_SECRET_LENGTH) {
      return `HMAC secret must be at least ${MIN_SIGNING_SECRET_LENGTH} characters, or leave it blank to generate one.`;
    }
    return null;
  }, [configureEntry, form, mode]);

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
      rate_limit_per_minute: Number(form.rateLimit),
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
      <DialogContent className="max-h-[90vh] w-[calc(100vw-2rem)] max-w-2xl overflow-y-auto">
        {state.step === "pick" ? (
          <>
            <DialogHeader>
              <DialogTitle>Add source</DialogTitle>
              <DialogDescription>
                Choose how events reach Connections. You configure the source in the next step.
              </DialogDescription>
            </DialogHeader>
            <div className="flex min-w-0 flex-col gap-3">
              <div className="flex min-w-0 flex-wrap gap-1.5" role="tablist" aria-label="Source category">
                {CATEGORY_TABS.map((tab) => (
                  <button
                    key={tab.value}
                    type="button"
                    role="tab"
                    aria-selected={category === tab.value}
                    onClick={() => setCategory(tab.value)}
                    className={`rounded-ds-sm border px-2.5 py-1 text-xs font-medium ${
                      category === tab.value
                        ? "border-ds-accent bg-ds-accent-soft text-ds-accent"
                        : "border-ds-line text-ds-muted hover:text-ds-foreground"
                    }`}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>
              <div className="relative min-w-0">
                <Search
                  className="pointer-events-none absolute top-1/2 left-3 size-3.5 -translate-y-1/2 text-ds-muted"
                  aria-hidden="true"
                />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Search sources…"
                  aria-label="Search source catalog"
                  className="pl-8"
                />
              </div>
              {connectorsError ? (
                <p className="text-[0.6875rem] text-ds-warning">
                  Connector specs unavailable: {connectorsError}
                </p>
              ) : null}
              {visible.length === 0 ? (
                <p className="py-6 text-center text-xs text-ds-muted">No sources match your search.</p>
              ) : (
                <ul className="grid min-w-0 gap-2 sm:grid-cols-2">
                  {visible.map((entry) => (
                    <li key={entry.kind} className="min-w-0">
                      <button
                        type="button"
                        onClick={() => pick(entry)}
                        className="flex h-full w-full min-w-0 flex-col gap-1.5 rounded-ds-md border border-ds-line bg-ds-card p-3 text-left hover:border-ds-accent"
                      >
                        <span className="flex min-w-0 items-center justify-between gap-2">
                          <span className="truncate text-xs font-semibold text-ds-foreground">
                            {entry.label}
                          </span>
                          <Badge tone={entry.category === "core" ? "accent" : "neutral"}>
                            {entry.category === "core"
                              ? "Core"
                              : entry.category === "connector"
                                ? "Connector"
                                : "Webhook"}
                          </Badge>
                        </span>
                        <span className="text-[0.6875rem] leading-relaxed text-ds-muted">
                          {entry.description}
                        </span>
                        <span className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 text-[0.6875rem] text-ds-muted">
                          <span className="aui-mono truncate">{entry.kind}</span>
                          {entry.signatureScheme ? (
                            <span className="aui-mono truncate">{entry.signatureScheme}</span>
                          ) : null}
                          {entry.eventCount !== null ? (
                            <span>
                              <span className="aui-num">{entry.eventCount}</span> mapped events
                            </span>
                          ) : null}
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </>
        ) : null}

        {state.step === "configure" ? (
          <form onSubmit={(e) => void submit(e)} className="flex min-w-0 flex-col gap-4">
            <DialogHeader>
              <DialogTitle>Configure {state.entry.label}</DialogTitle>
              <DialogDescription>
                <span className="aui-mono">{state.entry.kind}</span>
                {state.entry.signatureScheme ? (
                  <>
                    {" · "}
                    <span className="aui-mono">{state.entry.signatureScheme}</span>
                  </>
                ) : null}
              </DialogDescription>
            </DialogHeader>
            <div className="grid min-w-0 gap-3 sm:grid-cols-2">
              <div className="flex min-w-0 flex-col gap-1.5 sm:col-span-2">
                <Label htmlFor="add-source-name">Source name</Label>
                <Input
                  id="add-source-name"
                  value={form.name}
                  onChange={(e) => setForm({ ...form, name: e.target.value })}
                  required
                  autoFocus
                />
              </div>
              <div className="flex min-w-0 flex-col gap-1.5">
                <Label htmlFor="add-source-env">Environment</Label>
                <SelectField
                  id="add-source-env"
                  aria-label="Environment"
                  value={form.environment}
                  onValueChange={(v) => setForm({ ...form, environment: v as SourceEnvironment })}
                  options={ENVIRONMENT_OPTIONS}
                />
              </div>
              <div className="flex min-w-0 flex-col gap-1.5">
                <Label htmlFor="add-source-consent">Default consent scope</Label>
                <SelectField
                  id="add-source-consent"
                  aria-label="Default consent scope"
                  value={form.consent}
                  onValueChange={(v) => setForm({ ...form, consent: v as SourceConsentScope })}
                  options={CONSENT_OPTIONS}
                />
              </div>
              <div className="flex min-w-0 flex-col gap-1.5">
                <Label htmlFor="add-source-rate">Rate limit per minute</Label>
                <Input
                  id="add-source-rate"
                  className="aui-num"
                  type="number"
                  inputMode="numeric"
                  min={1}
                  max={MAX_RATE_LIMIT_PER_MINUTE}
                  step={1}
                  value={form.rateLimit}
                  onChange={(e) => setForm({ ...form, rateLimit: e.target.value })}
                />
              </div>
              {mode === "signing_secret" || mode === "engine" ? (
                <div className="flex min-w-0 flex-col gap-1.5 sm:col-span-2">
                  <Label htmlFor="add-source-secret">
                    {mode === "engine" ? "HMAC secret (optional)" : "Signing secret"}
                  </Label>
                  <Input
                    id="add-source-secret"
                    type="password"
                    autoComplete="off"
                    className="aui-mono"
                    value={form.secret}
                    onChange={(e) => setForm({ ...form, secret: e.target.value })}
                    required={mode === "signing_secret"}
                    minLength={mode === "signing_secret" ? MIN_SIGNING_SECRET_LENGTH : undefined}
                    maxLength={4096}
                  />
                  <p className="text-[0.6875rem] text-ds-muted">
                    {mode === "engine"
                      ? "Leave blank to generate a secret. You see a generated secret once."
                      : `Paste the provider's signing secret. At least ${MIN_SIGNING_SECRET_LENGTH} characters.`}
                  </p>
                </div>
              ) : (
                <p className="text-[0.6875rem] text-ds-muted sm:col-span-2">
                  A write key is generated when you create this source. You see it once.
                </p>
              )}
            </div>
            {validation && form.name.trim() ? (
              <p className="text-xs text-ds-muted">{validation}</p>
            ) : null}
            {submitError ? (
              <div
                role="alert"
                className="rounded-ds-sm border border-ds-danger/40 bg-ds-danger-soft px-3 py-2 text-xs text-ds-danger"
              >
                {submitError}
              </div>
            ) : null}
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="gap-1.5"
                onClick={() => setState({ step: "pick" })}
              >
                <ArrowLeft className="size-3.5" aria-hidden="true" />
                <span>Back</span>
              </Button>
              <div className="flex items-center gap-2">
                {!canWrite ? <span className="text-xs text-ds-muted">Read-only console role</span> : null}
                <Button type="submit" size="sm" disabled={submitting || Boolean(validation) || !canWrite}>
                  {submitting ? "Creating…" : "Create source"}
                </Button>
              </div>
            </div>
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
  return (
    <div className="flex min-w-0 flex-col gap-4">
      <DialogHeader>
        <DialogTitle>Source created</DialogTitle>
        <DialogDescription>
          {created.name} · {entry.label}
        </DialogDescription>
      </DialogHeader>
      <div className="flex min-w-0 flex-col gap-1.5">
        <span className="text-[0.6875rem] font-medium text-ds-muted">Source ID</span>
        <div className="flex min-w-0 items-center gap-2">
          <code className="aui-mono min-w-0 flex-1 break-all rounded-ds-sm border border-ds-line bg-ds-subtle px-2.5 py-1.5 text-[0.75rem] text-ds-foreground">
            {created.id}
          </code>
          <CopyButton value={created.id} />
        </div>
      </div>
      {created.write_key ? <OneTimeSecret label="Write key" value={created.write_key} /> : null}
      {created.hmac_secret ? <OneTimeSecret label="HMAC secret" value={created.hmac_secret} /> : null}
      {!created.write_key && !created.hmac_secret ? (
        <p className="text-xs text-ds-muted">
          The signing secret you entered is stored sealed. Connections never shows it again.
        </p>
      ) : null}
      {instructions ? (
        <div className="flex min-w-0 flex-col gap-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[0.6875rem] font-medium text-ds-muted">Send events</span>
            <CopyButton value={instructions.snippet} label="Copy snippet" />
          </div>
          <pre className="aui-mono overflow-x-auto rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-[0.75rem] leading-relaxed text-ds-foreground">
            {instructions.snippet}
          </pre>
          <p className="text-[0.6875rem] text-ds-muted">{instructions.note}</p>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Link
          href={`/sources/${encodeURIComponent(created.id)}`}
          onClick={onDone}
          className="inline-flex h-8 items-center rounded-ds-sm border border-ds-line px-3 text-xs font-medium text-ds-foreground hover:border-ds-accent hover:text-ds-accent"
        >
          Open source workspace
        </Link>
        <Button type="button" size="sm" onClick={onDone}>
          Done
        </Button>
      </div>
    </div>
  );
}
