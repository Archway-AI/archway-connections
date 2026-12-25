"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { ArrowLeft, ArrowRight, Check, KeyRound, Plus, Search } from "lucide-react";
import {
  Badge,
  Button,
  Checkbox,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  SelectField,
  Switch,
} from "@archwayai/ui/ui";
import { ConsentPill } from "./StatusPill.tsx";
import { useStudio } from "./StudioProvider.tsx";
import { humanizeSourceName } from "../lib/format.ts";
import { StudioApiError } from "../lib/studio-client.ts";
import type {
  CreateDestinationPayload,
  DestinationCatalogItem,
  DestinationCatalogResponse,
  DestinationRecord,
  SourceRecord,
} from "../lib/types.ts";

/* ── Shared building blocks (also used by the destination workspace page) ── */

export const READ_ONLY_HINT = "Read-only console role";

const LINK_BUTTON_BASE =
  "inline-flex h-[1.9375rem] items-center justify-center gap-1.5 whitespace-nowrap rounded-ds-sm border px-3 text-[0.8125rem] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ds-foreground";

/** `next/link` styled like `Button size="sm"`. */
export const LINK_BUTTON = {
  primary: `${LINK_BUTTON_BASE} border-transparent bg-ds-accent text-ds-on-brand hover:opacity-95`,
  secondary: `${LINK_BUTTON_BASE} border-ds-line-strong bg-ds-card text-ds-foreground hover:bg-ds-hover`,
} as const;

export const TEXTAREA_CLASS =
  "aui-mono w-full rounded-ds-sm border border-ds-line bg-ds-card px-3 py-2 text-xs text-ds-foreground placeholder:text-ds-dim focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ds-foreground disabled:opacity-50";

const ERROR_COPY: Readonly<Record<string, string>> = {
  invalid_body: "The request was rejected. Check the highlighted fields.",
  "invalid config": "The destination config is invalid.",
  invalid_source_ids: "One or more selected sources do not belong to this workspace.",
  source_id_required: "This destination is restricted to specific sources. Pick a source first.",
  money_preview_required: "Money mapping changes need the two-step preview and apply flow.",
  unsupported_money_destination: "This destination does not support money mapping.",
  unsettled_deliveries: "Deliveries are still pending for this destination. Wait for them to settle.",
  stale_preview: "The preview is out of date. Run the preview again.",
  ingest_in_progress: "Events are being ingested right now. Retry in a moment.",
  conflict: "A destination with this name already exists.",
  forbidden: "Your console role cannot make this change.",
};

export interface StudioErrorView {
  readonly code: string;
  readonly message: string;
  readonly issues: readonly string[];
}

function formatIssue(issue: unknown): string {
  if (typeof issue === "string") return issue;
  if (!issue || typeof issue !== "object") return String(issue);
  const record = issue as { readonly path?: unknown; readonly message?: unknown };
  const path = Array.isArray(record.path)
    ? record.path.map(String).join(".")
    : typeof record.path === "string"
      ? record.path
      : "";
  const message = typeof record.message === "string" ? record.message : JSON.stringify(issue);
  return path ? `${path}: ${message}` : message;
}

/** Turns any thrown value from fetchJson/mutateJson into copy an operator can act on. */
export function describeStudioError(err: unknown, fallback: string): StudioErrorView {
  if (err instanceof StudioApiError) {
    const friendly = ERROR_COPY[err.code];
    const message = friendly ?? (err.message && err.message !== err.code ? err.message : fallback);
    const detail = err.message && err.message !== err.code && friendly ? err.message : null;
    return {
      code: err.code,
      message: detail ? `${message} (${detail})` : message,
      issues: (err.issues ?? []).map(formatIssue),
    };
  }
  return { code: "error", message: err instanceof Error ? err.message : fallback, issues: [] };
}

export function ErrorAlert({ error }: { readonly error: StudioErrorView | null }) {
  if (!error) return null;
  return (
    <div
      role="alert"
      className="min-w-0 rounded-ds-sm border border-ds-danger/40 bg-ds-danger-soft px-3.5 py-2.5 text-xs text-ds-danger"
    >
      <p className="font-medium">{error.message}</p>
      {error.issues.length > 0 ? (
        <ul className="mt-1.5 list-disc space-y-0.5 pl-4">
          {error.issues.map((issue) => (
            <li key={issue} className="aui-mono break-words text-[0.6875rem]">
              {issue}
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

export function ReadOnlyHint() {
  return <p className="text-xs text-ds-muted">{READ_ONLY_HINT}. Changes are disabled.</p>;
}

/* ── Config schema → typed form fields ── */

interface ConfigFieldBase {
  readonly key: string;
  readonly description: string | null;
  readonly required: boolean;
  readonly defaultValue: unknown;
}

export type ConfigField =
  | (ConfigFieldBase & { readonly kind: "string" })
  | (ConfigFieldBase & { readonly kind: "enum"; readonly options: readonly string[] })
  | (ConfigFieldBase & { readonly kind: "boolean" })
  | (ConfigFieldBase & { readonly kind: "number"; readonly integer: boolean })
  | (ConfigFieldBase & { readonly kind: "json"; readonly placeholder: "[]" | "{}" });

/**
 * Text for every field kind except booleans, which hold the switch state. `""` means unset for
 * every kind, so an untouched form rebuilds the stored config exactly.
 */
export type ConfigDraft = Readonly<Record<string, string | boolean>>;

/** `money` is never edited here: the server requires the two-step money preview for it. */
const MANAGED_CONFIG_KEYS = new Set(["money"]);
const FORBIDDEN_CONFIG_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function schemaType(prop: Readonly<Record<string, unknown>>): string | null {
  const t = prop["type"];
  if (typeof t === "string") return t;
  if (Array.isArray(t)) return (t.find((v) => v !== "null") as string | undefined) ?? null;
  return null;
}

export function parseConfigFields(schema: Readonly<Record<string, unknown>>): readonly ConfigField[] {
  const properties = schema["properties"];
  if (!properties || typeof properties !== "object") return [];
  const required = new Set(
    Array.isArray(schema["required"]) ? (schema["required"] as unknown[]).map(String) : [],
  );
  const fields: ConfigField[] = [];
  for (const [key, raw] of Object.entries(properties as Record<string, unknown>)) {
    if (MANAGED_CONFIG_KEYS.has(key) || !raw || typeof raw !== "object") continue;
    const prop = raw as Readonly<Record<string, unknown>>;
    const defaultValue = prop["default"];
    const base: ConfigFieldBase = {
      key,
      description: typeof prop["description"] === "string" ? prop["description"] : null,
      // JSON Schema output marks defaulted keys as required. The server fills those in.
      required: required.has(key) && defaultValue === undefined,
      defaultValue,
    };
    const enumValues = prop["enum"];
    const type = schemaType(prop);
    if (Array.isArray(enumValues) && enumValues.every((v) => typeof v === "string")) {
      fields.push({ ...base, kind: "enum", options: enumValues as string[] });
    } else if (type === "string") {
      fields.push({ ...base, kind: "string" });
    } else if (type === "boolean") {
      fields.push({ ...base, kind: "boolean" });
    } else if (type === "number" || type === "integer") {
      fields.push({ ...base, kind: "number", integer: type === "integer" });
    } else {
      fields.push({ ...base, kind: "json", placeholder: type === "array" ? "[]" : "{}" });
    }
  }
  return fields;
}

function draftValue(field: ConfigField, value: unknown): string | boolean {
  if (field.kind === "boolean") return typeof value === "boolean" ? value : "";
  if (value === undefined || value === null) return "";
  if (field.kind === "json") return JSON.stringify(value, null, 2);
  return String(value);
}

/** Existing values win; `withDefaults` pre-fills schema defaults for a brand-new destination. */
export function draftFromConfig(
  fields: readonly ConfigField[],
  config: Readonly<Record<string, unknown>>,
  withDefaults: boolean,
): ConfigDraft {
  const draft: Record<string, string | boolean> = {};
  for (const field of fields) {
    const value = Object.hasOwn(config, field.key)
      ? config[field.key]
      : withDefaults
        ? field.defaultValue
        : undefined;
    draft[field.key] = draftValue(field, value);
  }
  return draft;
}

export type ConfigBuildResult =
  | { readonly ok: true; readonly config: Record<string, unknown> }
  | { readonly ok: false; readonly errors: Readonly<Record<string, string>> };

/**
 * Builds the config to send. Keys the form does not render (for example `transform`) are kept from
 * `preserved`. Managed keys (`money`) are always dropped so a save can never touch them.
 */
export function buildConfigFromDraft(
  fields: readonly ConfigField[],
  draft: ConfigDraft,
  preserved: Readonly<Record<string, unknown>>,
): ConfigBuildResult {
  const rendered = new Set(fields.map((f) => f.key));
  const config: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(preserved)) {
    if (!rendered.has(key) && !MANAGED_CONFIG_KEYS.has(key) && !FORBIDDEN_CONFIG_KEYS.has(key)) {
      config[key] = value;
    }
  }
  const errors: Record<string, string> = {};
  for (const field of fields) {
    const raw = draft[field.key];
    if (typeof raw === "boolean") {
      config[field.key] = raw;
      continue;
    }
    const text = typeof raw === "string" ? raw.trim() : "";
    if (!text) {
      if (field.required) errors[field.key] = "Required";
      continue;
    }
    if (field.kind === "number") {
      const n = Number(text);
      if (!Number.isFinite(n)) errors[field.key] = "Enter a number";
      else if (field.integer && !Number.isInteger(n)) errors[field.key] = "Enter a whole number";
      else config[field.key] = n;
    } else if (field.kind === "json") {
      try {
        config[field.key] = JSON.parse(text);
      } catch {
        errors[field.key] = "Invalid JSON";
      }
    } else {
      config[field.key] = text;
    }
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, config };
}

/** Parses the raw JSON editor. Returns the object without managed keys, or an error message. */
export function parseRawConfig(
  text: string,
): { readonly ok: true; readonly config: Record<string, unknown> } | { readonly ok: false; readonly message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.trim() || "{}");
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "Invalid JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, message: "Config must be a JSON object." };
  }
  const config: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    if (!MANAGED_CONFIG_KEYS.has(key) && !FORBIDDEN_CONFIG_KEYS.has(key)) {
      config[key] = value;
    }
  }
  return { ok: true, config };
}

const UNSET = "__unset__";

export function ConfigFieldsEditor({
  fields,
  draft,
  errors,
  disabled,
  onChange,
}: {
  readonly fields: readonly ConfigField[];
  readonly draft: ConfigDraft;
  readonly errors: Readonly<Record<string, string>>;
  readonly disabled: boolean;
  readonly onChange: (key: string, value: string | boolean) => void;
}) {
  if (fields.length === 0) {
    return (
      <p className="text-xs text-ds-muted">
        This destination has no typed config fields. Use the raw config JSON editor.
      </p>
    );
  }
  return (
    <div className="grid min-w-0 gap-3 sm:grid-cols-2">
      {fields.map((field) => {
        const id = `config-${field.key}`;
        const value = draft[field.key];
        const error = errors[field.key];
        const wide = field.kind === "json";
        return (
          <div key={field.key} className={`min-w-0 space-y-1.5 ${wide ? "sm:col-span-2" : ""}`}>
            <div className="flex flex-wrap items-center gap-1.5">
              <Label htmlFor={id} className="aui-mono text-xs">
                {field.key}
              </Label>
              {field.required ? <Badge tone="warn">Required</Badge> : null}
              {field.kind === "json" ? <Badge>JSON</Badge> : null}
            </div>
            {field.kind === "boolean" ? (
              <Switch
                id={id}
                checked={value === true}
                disabled={disabled}
                onCheckedChange={(checked) => onChange(field.key, checked)}
              />
            ) : field.kind === "enum" ? (
              <SelectField
                id={id}
                aria-label={field.key}
                disabled={disabled}
                value={typeof value === "string" && value ? value : UNSET}
                onValueChange={(next) => onChange(field.key, next === UNSET ? "" : next)}
                options={[
                  {
                    value: UNSET,
                    label:
                      field.defaultValue !== undefined
                        ? `Default (${String(field.defaultValue)})`
                        : "Not set",
                  },
                  ...field.options.map((option) => ({ value: option, label: option })),
                ]}
              />
            ) : field.kind === "json" ? (
              <textarea
                id={id}
                rows={4}
                spellCheck={false}
                disabled={disabled}
                value={typeof value === "string" ? value : ""}
                placeholder={field.placeholder}
                onChange={(e) => onChange(field.key, e.target.value)}
                className={TEXTAREA_CLASS}
              />
            ) : (
              <Input
                id={id}
                type={field.kind === "number" ? "number" : "text"}
                inputMode={field.kind === "number" ? "numeric" : undefined}
                disabled={disabled}
                value={typeof value === "string" ? value : ""}
                placeholder={
                  field.defaultValue !== undefined ? String(field.defaultValue) : undefined
                }
                onChange={(e) => onChange(field.key, e.target.value)}
                className={field.kind === "number" ? "aui-num" : ""}
              />
            )}
            {error ? (
              <p className="text-[0.6875rem] text-ds-danger">{error}</p>
            ) : field.description ? (
              <p className="text-[0.6875rem] text-ds-muted">{field.description}</p>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

/* ── General & safety fields (create wizard and Settings tab) ── */

export type ConsentOverride = "default" | "marketing" | "analytics";

export const CONSENT_OVERRIDE_OPTIONS: readonly { value: ConsentOverride; label: string }[] = [
  { value: "default", label: "Default (catalog category)" },
  { value: "marketing", label: "marketing" },
  { value: "analytics", label: "analytics" },
];

export function consentOverrideOf(category: string | null): ConsentOverride {
  return category === "marketing" || category === "analytics" ? category : "default";
}

export interface GeneralDraft {
  readonly name: string;
  readonly enabled: boolean;
  readonly testMode: boolean;
  readonly credentialRef: string;
  readonly consent: ConsentOverride;
  readonly retryHours: string;
}

export interface GeneralPayload {
  readonly name: string;
  readonly enabled: boolean;
  readonly test_mode: boolean;
  readonly credential_ref: string | null;
  readonly consent_category: "marketing" | "analytics" | null;
  readonly retry_window_hours: number;
}

const CREDENTIAL_REF_RE = /^[A-Za-z0-9_-]{1,128}$/;

export function validateGeneral(
  draft: GeneralDraft,
):
  | { readonly ok: true; readonly payload: GeneralPayload }
  | { readonly ok: false; readonly errors: Readonly<Record<string, string>> } {
  const errors: Record<string, string> = {};
  const name = draft.name.trim();
  if (!name) errors["name"] = "Name is required";
  else if (name.length > 128) errors["name"] = "Use 128 characters or fewer";
  const credentialRef = draft.credentialRef.trim();
  if (credentialRef && !CREDENTIAL_REF_RE.test(credentialRef)) {
    errors["credentialRef"] = "Use only letters, digits, underscores, or hyphens (max 128)";
  }
  const retry = Number(draft.retryHours);
  if (!Number.isInteger(retry) || retry < 1 || retry > 336) {
    errors["retryHours"] = "Enter a whole number from 1 to 336";
  }
  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    payload: {
      name,
      enabled: draft.enabled,
      test_mode: draft.testMode,
      credential_ref: credentialRef || null,
      consent_category: draft.consent === "default" ? null : draft.consent,
      retry_window_hours: retry,
    },
  };
}

function FieldError({ message }: { readonly message: string | undefined }) {
  return message ? <p className="text-[0.6875rem] text-ds-danger">{message}</p> : null;
}

export function CredentialKeyChips({ keys }: { readonly keys: readonly string[] }) {
  if (keys.length === 0) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
      <span className="flex items-center gap-1 text-[0.6875rem] text-ds-muted">
        <KeyRound className="size-3" aria-hidden="true" />
        Keys required under this ref:
      </span>
      {keys.map((key) => (
        <Badge key={key} tone="neutral" className="aui-mono">
          {key}
        </Badge>
      ))}
    </div>
  );
}

export function GeneralFields({
  draft,
  errors,
  disabled,
  credentialKeys,
  catalogCategory,
  onChange,
}: {
  readonly draft: GeneralDraft;
  readonly errors: Readonly<Record<string, string>>;
  readonly disabled: boolean;
  readonly credentialKeys: readonly string[];
  readonly catalogCategory: string | null;
  readonly onChange: (next: GeneralDraft) => void;
}) {
  const set = <K extends keyof GeneralDraft>(key: K, value: GeneralDraft[K]) =>
    onChange({ ...draft, [key]: value });
  return (
    <div className="grid min-w-0 gap-4 sm:grid-cols-2">
      <div className="min-w-0 space-y-1.5 sm:col-span-2">
        <Label htmlFor="dest-name">Destination name</Label>
        <Input
          id="dest-name"
          value={draft.name}
          disabled={disabled}
          maxLength={128}
          onChange={(e) => set("name", e.target.value)}
        />
        <FieldError message={errors["name"]} />
      </div>
      <div className="flex min-w-0 items-start justify-between gap-3 rounded-ds-sm border border-ds-line bg-ds-subtle p-3">
        <div className="min-w-0">
          <Label htmlFor="dest-enabled">Enabled</Label>
          <p className="text-[0.6875rem] text-ds-muted">
            Route live events to this destination.
          </p>
        </div>
        <Switch
          id="dest-enabled"
          checked={draft.enabled}
          disabled={disabled}
          onCheckedChange={(checked) => set("enabled", checked)}
        />
      </div>
      <div className="flex min-w-0 items-start justify-between gap-3 rounded-ds-sm border border-ds-line bg-ds-subtle p-3">
        <div className="min-w-0">
          <Label htmlFor="dest-test-mode">Test mode</Label>
          <p className="text-[0.6875rem] text-ds-muted">
            Send with the vendor&apos;s test flag where supported.
          </p>
        </div>
        <Switch
          id="dest-test-mode"
          checked={draft.testMode}
          disabled={disabled}
          onCheckedChange={(checked) => set("testMode", checked)}
        />
      </div>
      <div className="min-w-0 space-y-1.5 sm:col-span-2">
        <Label htmlFor="dest-credential-ref">Credential ref</Label>
        <Input
          id="dest-credential-ref"
          value={draft.credentialRef}
          disabled={disabled}
          placeholder="e.g. meta_main"
          onChange={(e) => set("credentialRef", e.target.value)}
          className="aui-mono"
        />
        <FieldError message={errors["credentialRef"]} />
        <CredentialKeyChips keys={credentialKeys} />
      </div>
      <div className="min-w-0 space-y-1.5">
        <Label htmlFor="dest-consent">Consent category override</Label>
        <SelectField
          id="dest-consent"
          aria-label="Consent category override"
          disabled={disabled}
          value={draft.consent}
          onValueChange={(next) => set("consent", consentOverrideOf(next))}
          options={CONSENT_OVERRIDE_OPTIONS.map((o) =>
            o.value === "default" && catalogCategory
              ? { value: o.value, label: `Default (${catalogCategory})` }
              : o,
          )}
        />
        <p className="text-[0.6875rem] text-ds-muted">
          The stricter of the catalog category and the override applies.
        </p>
      </div>
      <div className="min-w-0 space-y-1.5">
        <Label htmlFor="dest-retry">Retry window (hours)</Label>
        <Input
          id="dest-retry"
          type="number"
          inputMode="numeric"
          min={1}
          max={336}
          disabled={disabled}
          value={draft.retryHours}
          onChange={(e) => set("retryHours", e.target.value)}
          className="aui-num"
        />
        <FieldError message={errors["retryHours"]} />
      </div>
    </div>
  );
}

/* ── Source scope picker (create wizard and Mappings tab) ── */

export type SourceScope =
  | { readonly mode: "all" }
  | { readonly mode: "selected"; readonly ids: ReadonlySet<string> };

export function sourceScopeOf(eventFilter: Readonly<Record<string, unknown>>): SourceScope {
  const ids = eventFilter["source_ids"];
  return Array.isArray(ids) && ids.length > 0
    ? { mode: "selected", ids: new Set(ids.map(String)) }
    : { mode: "all" };
}

/** `null` clears the restriction on PATCH. An empty selection is invalid. */
export function sourceIdsOf(scope: SourceScope): readonly string[] | null {
  return scope.mode === "all" ? null : [...scope.ids];
}

export function SourceScopePicker({
  sources,
  scope,
  disabled,
  onChange,
}: {
  readonly sources: readonly SourceRecord[];
  readonly scope: SourceScope;
  readonly disabled: boolean;
  readonly onChange: (next: SourceScope) => void;
}) {
  const selectedIds = scope.mode === "selected" ? scope.ids : new Set<string>();
  const toggle = (id: string, checked: boolean) => {
    const next = new Set(selectedIds);
    if (checked) next.add(id);
    else next.delete(id);
    onChange({ mode: "selected", ids: next });
  };
  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Source scope">
        <Button
          type="button"
          size="sm"
          role="radio"
          aria-checked={scope.mode === "all"}
          variant={scope.mode === "all" ? "ink" : "secondary"}
          disabled={disabled}
          onClick={() => onChange({ mode: "all" })}
        >
          All workspace sources
        </Button>
        <Button
          type="button"
          size="sm"
          role="radio"
          aria-checked={scope.mode === "selected"}
          variant={scope.mode === "selected" ? "ink" : "secondary"}
          disabled={disabled || sources.length === 0}
          onClick={() => onChange({ mode: "selected", ids: selectedIds })}
        >
          Selected sources only
        </Button>
      </div>
      {scope.mode === "selected" ? (
        sources.length === 0 ? (
          <p className="text-xs text-ds-muted">This workspace has no sources yet.</p>
        ) : (
          <>
            <ul className="grid min-w-0 gap-1.5 sm:grid-cols-2">
              {sources.map((source) => {
                const id = `source-scope-${source.id}`;
                return (
                  <li
                    key={source.id}
                    className="flex min-w-0 items-center gap-2 rounded-ds-sm border border-ds-line bg-ds-card px-2.5 py-2"
                  >
                    <Checkbox
                      id={id}
                      checked={selectedIds.has(source.id)}
                      disabled={disabled}
                      onCheckedChange={(checked) => toggle(source.id, checked === true)}
                    />
                    <Label htmlFor={id} className="min-w-0 flex-1 cursor-pointer">
                      <span className="block truncate text-xs">
                        {humanizeSourceName(source.name, source.kind)}
                      </span>
                      <span className="aui-mono block truncate text-[0.6875rem] font-normal text-ds-muted">
                        {source.id}
                      </span>
                    </Label>
                    {source.disabled ? <Badge>Disabled</Badge> : null}
                  </li>
                );
              })}
            </ul>
            {selectedIds.size === 0 ? (
              <p className="text-[0.6875rem] text-ds-danger">Select at least one source.</p>
            ) : (
              <p className="aui-num text-[0.6875rem] text-ds-muted">
                {selectedIds.size} of {sources.length} sources selected
              </p>
            )}
          </>
        )
      ) : null}
    </div>
  );
}

/* ── The catalog wizard ── */

const CATEGORY_FILTERS = [
  { id: "all", label: "All" },
  { id: "marketing", label: "Marketing" },
  { id: "analytics", label: "Analytics" },
  { id: "service", label: "Service" },
] as const;

type CategoryFilter = (typeof CATEGORY_FILTERS)[number]["id"];

type WizardStep =
  | { readonly kind: "catalog" }
  | { readonly kind: "configure"; readonly item: DestinationCatalogItem }
  | { readonly kind: "created"; readonly destination: DestinationRecord };

function initialGeneral(item: DestinationCatalogItem): GeneralDraft {
  return {
    name: item.label,
    enabled: false,
    testMode: true,
    credentialRef: "",
    consent: "default",
    retryHours: "24",
  };
}

function Section({
  title,
  description,
  aside,
  children,
}: {
  readonly title: string;
  readonly description?: string | undefined;
  readonly aside?: ReactNode;
  readonly children: ReactNode;
}) {
  return (
    <section className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-semibold text-ds-foreground">{title}</h3>
          {description ? <p className="text-xs text-ds-muted">{description}</p> : null}
        </div>
        {aside}
      </div>
      {children}
    </section>
  );
}

export function AddDestinationModal({
  open,
  onOpenChange,
  onCreated,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreated: (destination: DestinationRecord) => void;
}) {
  const { fetchJson, mutateJson, canWrite } = useStudio();
  const [catalog, setCatalog] = useState<readonly DestinationCatalogItem[] | null>(null);
  const [sources, setSources] = useState<readonly SourceRecord[]>([]);
  const [loadError, setLoadError] = useState<StudioErrorView | null>(null);
  const [step, setStep] = useState<WizardStep>({ kind: "catalog" });
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState<CategoryFilter>("all");

  const [general, setGeneral] = useState<GeneralDraft | null>(null);
  const [generalErrors, setGeneralErrors] = useState<Readonly<Record<string, string>>>({});
  const [configDraft, setConfigDraft] = useState<ConfigDraft>({});
  const [configErrors, setConfigErrors] = useState<Readonly<Record<string, string>>>({});
  const [rawMode, setRawMode] = useState(false);
  const [rawText, setRawText] = useState("{}");
  const [rawError, setRawError] = useState<string | null>(null);
  const [scope, setScope] = useState<SourceScope>({ mode: "all" });
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<StudioErrorView | null>(null);

  const load = useCallback(async () => {
    setLoadError(null);
    try {
      const [catalogData, sourceData] = await Promise.all([
        fetchJson<DestinationCatalogResponse>("/api/studio/catalog"),
        fetchJson<readonly SourceRecord[]>("/api/studio/sources"),
      ]);
      setCatalog(
        [...(catalogData.destinations ?? [])].sort((a, b) => a.label.localeCompare(b.label)),
      );
      setSources(Array.isArray(sourceData) ? sourceData : []);
    } catch (err) {
      setLoadError(describeStudioError(err, "Failed to load the destination catalog."));
    }
  }, [fetchJson]);

  useEffect(() => {
    if (open) void load();
  }, [open, load]);

  useEffect(() => {
    if (!open) {
      setStep({ kind: "catalog" });
      setSubmitError(null);
    }
  }, [open]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (catalog ?? []).filter(
      (item) =>
        (category === "all" || item.category === category) &&
        (!q || item.label.toLowerCase().includes(q) || item.type.toLowerCase().includes(q)),
    );
  }, [catalog, query, category]);

  const fields = useMemo(
    () => (step.kind === "configure" ? parseConfigFields(step.item.config_schema) : []),
    [step],
  );

  const choose = (item: DestinationCatalogItem) => {
    const itemFields = parseConfigFields(item.config_schema);
    setGeneral(initialGeneral(item));
    setGeneralErrors({});
    setConfigDraft(draftFromConfig(itemFields, {}, true));
    setConfigErrors({});
    setRawMode(itemFields.length === 0);
    setRawText("{}");
    setRawError(null);
    setScope({ mode: "all" });
    setSubmitError(null);
    setStep({ kind: "configure", item });
  };

  const toggleRaw = (next: boolean) => {
    if (next) {
      const built = buildConfigFromDraft(fields, configDraft, {});
      setRawText(JSON.stringify(built.ok ? built.config : {}, null, 2));
      setRawError(null);
    } else {
      const parsed = parseRawConfig(rawText);
      if (!parsed.ok) {
        setRawError(parsed.message);
        return;
      }
      setConfigDraft(draftFromConfig(fields, parsed.config, false));
    }
    setRawMode(next);
  };

  const submit = async () => {
    if (step.kind !== "configure" || !general) return;
    const g = validateGeneral(general);
    setGeneralErrors(g.ok ? {} : g.errors);
    let config: Record<string, unknown> | null = null;
    if (rawMode) {
      const parsed = parseRawConfig(rawText);
      setRawError(parsed.ok ? null : parsed.message);
      if (parsed.ok) config = parsed.config;
    } else {
      const built = buildConfigFromDraft(fields, configDraft, {});
      setConfigErrors(built.ok ? {} : built.errors);
      if (built.ok) config = built.config;
    }
    const sourceIds = sourceIdsOf(scope);
    if (!g.ok || !config || (sourceIds !== null && sourceIds.length === 0)) return;

    const payload: CreateDestinationPayload = {
      type: step.item.type,
      ...g.payload,
      config,
      ...(sourceIds ? { event_filter: { source_ids: sourceIds } } : {}),
    };
    setSubmitting(true);
    setSubmitError(null);
    try {
      const created = await mutateJson<DestinationRecord>("/api/studio/destinations", {
        method: "POST",
        body: payload,
      });
      setStep({ kind: "created", destination: created });
      onCreated(created);
    } catch (err) {
      setSubmitError(describeStudioError(err, "Failed to create the destination."));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[90vh] w-[calc(100vw-1.5rem)] max-w-3xl flex-col gap-4 overflow-hidden p-0">
        <DialogHeader className="border-b border-ds-line px-5 pb-4 pt-5 pr-12">
          <DialogTitle>
            {step.kind === "catalog"
              ? "Add destination"
              : step.kind === "configure"
                ? `Connect ${step.item.label}`
                : "Destination created"}
          </DialogTitle>
          <DialogDescription>
            {step.kind === "catalog"
              ? "Step 1 of 2. Pick a destination from the catalog."
              : step.kind === "configure"
                ? "Step 2 of 2. Configure and connect. New destinations start disabled so you can test first."
                : "Send a test event before you enable live delivery."}
          </DialogDescription>
        </DialogHeader>

        <div className="min-w-0 flex-1 overflow-y-auto px-5 pb-5">
          {step.kind === "catalog" ? (
            <div className="min-w-0 space-y-4">
              <ErrorAlert error={loadError} />
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <div className="relative min-w-[12rem] flex-1">
                  <Search
                    className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-ds-dim"
                    aria-hidden="true"
                  />
                  <Input
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                    placeholder="Search destinations"
                    aria-label="Search destination catalog"
                    className="pl-8"
                  />
                </div>
                <div className="flex flex-wrap gap-1.5" role="group" aria-label="Category">
                  {CATEGORY_FILTERS.map((option) => (
                    <Button
                      key={option.id}
                      type="button"
                      size="sm"
                      variant={category === option.id ? "ink" : "secondary"}
                      aria-pressed={category === option.id}
                      onClick={() => setCategory(option.id)}
                    >
                      {option.label}
                    </Button>
                  ))}
                </div>
              </div>
              {catalog === null && !loadError ? (
                <p className="text-xs text-ds-muted">Loading catalog…</p>
              ) : visible.length === 0 ? (
                <p className="rounded-ds-sm border border-ds-line bg-ds-subtle p-4 text-center text-xs text-ds-muted">
                  No catalog destinations match this search.
                </p>
              ) : (
                <ul className="grid min-w-0 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
                  {visible.map((item) => (
                    <li key={item.type} className="min-w-0">
                      <button
                        type="button"
                        onClick={() => choose(item)}
                        className="flex h-full w-full min-w-0 flex-col gap-2 rounded-ds-md border border-ds-line bg-ds-card p-3.5 text-left transition-colors hover:border-ds-accent hover:bg-ds-accent-soft focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ds-foreground"
                      >
                        <span className="text-sm font-medium text-ds-foreground">{item.label}</span>
                        <span className="aui-mono truncate text-[0.6875rem] text-ds-muted">
                          {item.type}
                        </span>
                        <span className="mt-auto flex flex-wrap gap-1">
                          <ConsentPill scope={item.category} />
                          {item.actions.length > 0 ? (
                            <Badge tone="accent">
                              <span className="aui-num">{item.actions.length}</span>&nbsp;
                              {item.actions.length === 1 ? "action" : "actions"}
                            </Badge>
                          ) : null}
                          <Badge>
                            <span className="aui-num">{item.credential_keys.length}</span>&nbsp;
                            {item.credential_keys.length === 1 ? "credential" : "credentials"}
                          </Badge>
                        </span>
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          ) : step.kind === "configure" && general ? (
            <div className="min-w-0 space-y-6">
              {!canWrite ? <ReadOnlyHint /> : null}
              <Section title="General & safety">
                <GeneralFields
                  draft={general}
                  errors={generalErrors}
                  disabled={!canWrite || submitting}
                  credentialKeys={step.item.credential_keys}
                  catalogCategory={step.item.category}
                  onChange={setGeneral}
                />
              </Section>

              <Section
                title="Destination config"
                description="Fields come from the catalog config schema. Money mapping is set later from the destination's Settings tab."
                aside={
                  <label className="flex items-center gap-2 text-xs text-ds-muted">
                    <Switch
                      checked={rawMode}
                      disabled={submitting}
                      onCheckedChange={toggleRaw}
                      aria-label="Edit raw config JSON"
                    />
                    Edit raw config JSON
                  </label>
                }
              >
                {rawMode ? (
                  <div className="space-y-1.5">
                    <textarea
                      rows={10}
                      spellCheck={false}
                      value={rawText}
                      disabled={!canWrite || submitting}
                      onChange={(e) => {
                        setRawText(e.target.value);
                        const parsed = parseRawConfig(e.target.value);
                        setRawError(parsed.ok ? null : parsed.message);
                      }}
                      aria-label="Raw config JSON"
                      className={TEXTAREA_CLASS}
                    />
                    {rawError ? (
                      <p className="text-[0.6875rem] text-ds-danger">{rawError}</p>
                    ) : (
                      <p className="text-[0.6875rem] text-ds-muted">
                        A <span className="aui-mono">money</span> key is ignored here.
                      </p>
                    )}
                  </div>
                ) : (
                  <ConfigFieldsEditor
                    fields={fields}
                    draft={configDraft}
                    errors={configErrors}
                    disabled={!canWrite || submitting}
                    onChange={(key, value) => setConfigDraft((d) => ({ ...d, [key]: value }))}
                  />
                )}
              </Section>

              <Section
                title="Sources"
                description="Choose which sources can send events to this destination."
              >
                <SourceScopePicker
                  sources={sources}
                  scope={scope}
                  disabled={!canWrite || submitting}
                  onChange={setScope}
                />
              </Section>

              <ErrorAlert error={submitError} />

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-ds-line pt-4">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="gap-1.5"
                  disabled={submitting}
                  onClick={() => setStep({ kind: "catalog" })}
                >
                  <ArrowLeft className="size-3.5" aria-hidden="true" />
                  Back to catalog
                </Button>
                <Button
                  type="button"
                  className="gap-1.5"
                  disabled={!canWrite || submitting}
                  title={!canWrite ? READ_ONLY_HINT : undefined}
                  onClick={() => void submit()}
                >
                  <Plus className="size-3.5" aria-hidden="true" />
                  {submitting ? "Creating…" : "Create destination"}
                </Button>
              </div>
            </div>
          ) : step.kind === "created" ? (
            <div className="min-w-0 space-y-4">
              <div className="flex items-start gap-3 rounded-ds-sm border border-ds-line bg-ds-accent-soft p-4">
                <Check className="mt-0.5 size-4 shrink-0 text-ds-success" aria-hidden="true" />
                <div className="min-w-0 space-y-1 text-xs">
                  <p className="font-medium text-ds-foreground">{step.destination.name} is connected.</p>
                  <p className="text-ds-muted">
                    It is {step.destination.enabled ? "enabled" : "disabled"}
                    {step.destination.test_mode ? " and in test mode" : ""}.
                  </p>
                  <p className="aui-mono break-all text-[0.6875rem] text-ds-muted">
                    {step.destination.id}
                  </p>
                </div>
              </div>
              <div className="flex flex-wrap justify-end gap-2">
                <Button type="button" variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
                  Close
                </Button>
                <Link
                  href={`/destinations/${step.destination.id}?tab=tester`}
                  className={LINK_BUTTON.secondary}
                >
                  Send a test event
                </Link>
                <Link href={`/destinations/${step.destination.id}`} className={LINK_BUTTON.primary}>
                  Open destination
                  <ArrowRight className="size-3.5" aria-hidden="true" />
                </Link>
              </div>
            </div>
          ) : null}
        </div>
      </DialogContent>
    </Dialog>
  );
}
