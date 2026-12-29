"use client";
import { useDialogFocus } from "./useDialogFocus.ts";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import Link from "next/link";
import { KeyRound, Search } from "lucide-react";
import {
  Badge,
  Button,
  Checkbox,
  RadioGroup,
  Disclosure,
  Dialog,
  DialogContent,
  DialogFooter,
  FilterChips,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  Label,
  SelectField,
  Switch,
} from "@archwayai/ui/ui";
import { ProviderMark } from "./ProviderMark.tsx";
import { useStudio } from "./StudioProvider.tsx";
import { sanitizeConfigRecord } from "../lib/studio-ui-helpers.ts";
import { eventLabel, humanizeSourceName } from "../lib/format.ts";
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
  ingest_in_progress: "Events are being ingested right now. Try again in a moment.",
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
    const detail = friendly && (typeof err.payload?.["detail"] === "string" || typeof err.payload?.["message"] === "string")
      ? err.message : null;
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
      className="min-w-0 rounded-ds-sm border border-ds-line px-3 py-2 text-sm [&>p:first-child]:before:content-['⚠_']"
    >
      <p className="font-medium">{error.message}</p>
      {error.code !== "error" && <details><summary>For developers</summary><code>{error.code}</code></details>}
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
  for (const [key, value] of Object.entries(sanitizeConfigRecord(preserved, MANAGED_CONFIG_KEYS))) {
    if (!rendered.has(key)) {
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
):
  | { readonly ok: true; readonly config: Record<string, unknown> }
  | { readonly ok: false; readonly message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text.trim() || "{}");
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "Invalid JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, message: "Config must be a JSON object." };
  }
  const config = sanitizeConfigRecord(parsed as Record<string, unknown>, MANAGED_CONFIG_KEYS);
  return { ok: true, config };
}

const UNSET = "__unset__";

export function ConfigFieldsEditor({
  fields,
  draft,
  errors,
  disabled,
  onChange,
  columns = 2,
}: {
  readonly fields: readonly ConfigField[];
  readonly draft: ConfigDraft;
  readonly errors: Readonly<Record<string, string>>;
  readonly disabled: boolean;
  readonly onChange: (key: string, value: string | boolean) => void;
  readonly columns?: 2 | 3;
}) {
  if (fields.length === 0) {
    return (
      <p className="text-xs text-ds-muted">
        This destination has no typed config fields. Use the raw config JSON editor.
      </p>
    );
  }
  return (
    <div className={`grid min-w-0 gap-3 ${columns === 3 ? "sm:grid-cols-3" : "sm:grid-cols-2"}`}>
      {fields.map((field) => {
        const id = `config-${field.key}`;
        const value = draft[field.key];
        const error = errors[field.key];
        const wide = field.kind === "json" || field.key === "pixelCode" || (columns !== 3 && field.key === "defaultCountry");
        const label = field.key === "adAccountId" ? "Ad account ID" :
          eventLabel(field.key.replace(/([a-z])([A-Z])/g, "$1 $2")).replace(/ .+/g, rest => rest.toLowerCase().replace(/\bid\b/g, "ID"));
        return (
          <div key={field.key} className={`min-w-0 space-y-1.5 ${wide ? "sm:col-span-2" : ""}`}>
            <div className="flex flex-wrap items-center gap-1.5">
              <Label htmlFor={id}>
                {label}
              </Label>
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
                aria-label={label}
                aria-invalid={Boolean(error)}
                aria-required={field.required}
                disabled={disabled}
                value={typeof value === "string" && value ? value : UNSET}
                onValueChange={(next) => onChange(field.key, next === UNSET ? "" : next)}
                options={[
                  {
                    value: UNSET,
                    label:
                      field.defaultValue !== undefined
                        ? `Default (${eventLabel(String(field.defaultValue))})`
                        : "Not set",
                  },
                  ...field.options.map((option) => ({ value: option, label: option === "web" ? "Website" : eventLabel(option) })),
                ]}
              />
            ) : field.kind === "json" ? (
              <textarea
                id={id}
                rows={4}
                aria-invalid={Boolean(error)}
                aria-required={field.required}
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
                aria-invalid={Boolean(error)}
                aria-required={field.required}
                inputMode={field.kind === "number" ? "numeric" : undefined}
                disabled={disabled}
                value={typeof value === "string" ? value : ""}
                placeholder={field.defaultValue !== undefined ? String(field.defaultValue) : field.key === "testEventCode" ? "Optional" : undefined}
                onChange={(e) => onChange(field.key, e.target.value)}
                className={`aria-invalid:border-ds-danger ${field.kind === "number" ? "aui-num" : ""}`}
              />
            )}
            {error ? (
              <p className="text-[13px] text-ds-danger">{error}</p>
            ) : field.required || field.description ? (
              <p className="text-[13px] text-ds-dim">{field.required && "Required. "}{field.key === "adAccountId" ? "1 to 20 digits." : field.description}</p>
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
  { value: "marketing", label: "Marketing" },
  { value: "analytics", label: "Analytics" },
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
      <span className="flex items-center gap-1 text-[13px] text-ds-muted">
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
  provider,
  draft,
  errors,
  disabled,
  catalogCategory,
  config,
  sourceScope,
  onChange,
}: {
  readonly draft: GeneralDraft;
  readonly errors: Readonly<Record<string, string>>;
  readonly disabled: boolean;
  readonly provider: string;
  readonly catalogCategory: string | null;
  readonly config: ReactNode;
  readonly sourceScope: ReactNode;
  readonly onChange: (next: GeneralDraft) => void;
}) {
  const set = <K extends keyof GeneralDraft>(key: K, value: GeneralDraft[K]) =>
    onChange({ ...draft, [key]: value });
  return (
    <div className="grid min-w-0 gap-3 sm:grid-cols-2">
      <div className="min-w-0 space-y-1.5">
        <Label htmlFor="dest-name">Name</Label>
        <Input
          id="dest-name"
          value={draft.name}
          disabled={disabled}
          maxLength={128}
          onChange={(e) => set("name", e.target.value)}
        />
        <FieldError message={errors["name"]} />
        <p className="text-[13px] text-ds-dim">Up to 128 characters</p>
      </div>
      <div className="min-w-0 space-y-1.5">
        <Label htmlFor="dest-credential-ref">Connected account</Label>
        <Input
          id="dest-credential-ref"
          value={draft.credentialRef}
          disabled={disabled}
          onChange={(e) => set("credentialRef", e.target.value)}
        />
        <FieldError message={errors["credentialRef"]} />
        {provider === "Pinterest" && <p className="text-[13px] text-ds-dim">Requires a Pinterest access token.</p>}
      </div>
      <div className="min-w-0 sm:col-span-2">{config}</div>
      <div className="min-w-0 space-y-1.5">
        <Label htmlFor="dest-consent">Consent it needs</Label>
        <SelectField
          id="dest-consent"
          aria-label="Consent it needs"
          disabled={disabled}
          value={draft.consent}
          onValueChange={(next) => set("consent", consentOverrideOf(next))}
          options={CONSENT_OVERRIDE_OPTIONS.map((o) =>
            o.value === "default" && catalogCategory
              ? { value: o.value, label: eventLabel(catalogCategory) }
              : o,
          )}
        />
        <p className="text-[13px] text-ds-muted">
          The stricter of the catalog category and the override applies.
        </p>
      </div>
      <div className="min-w-0 space-y-1.5">
        <Label htmlFor="dest-retry">Keep trying for (hours)</Label>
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
        <p className="text-[13px] text-ds-dim">1 to 336 hours</p>
      </div>
      <div className="grid min-w-0 gap-3 sm:col-span-2">
        {sourceScope}
        <div className="flex items-start gap-2">
          <Checkbox id="dest-enabled" checked={draft.enabled} disabled={disabled} onCheckedChange={(value) => set("enabled", value === true)} />
          <div><Label className="text-sm font-normal" htmlFor="dest-enabled">Enabled</Label><p className="text-[13px] text-ds-muted">Starts off</p></div>
        </div>
        <div className="flex items-start gap-2">
          <Checkbox id="dest-test-mode" checked={draft.testMode} disabled={disabled} onCheckedChange={(value) => set("testMode", value === true)} />
          <div><Label className="text-sm font-normal" htmlFor="dest-test-mode">Test mode</Label><p className="text-[13px] text-ds-muted">{provider} may still receive test events.</p></div>
        </div>
      </div>
    </div>
  );
}

/* ── Source scope picker (create wizard and Mappings tab) ── */

export type SourceScope =
  { readonly mode: "all" } | { readonly mode: "selected"; readonly ids: ReadonlySet<string> };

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
  compact = false,
  sources,
  scope,
  disabled,
  onChange,
}: {
  readonly sources: readonly SourceRecord[];
  readonly compact?: boolean;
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
      <RadioGroup
        name="source-scope"
        legend={<span className="sr-only">Send events from</span>}
        disabled={disabled}
        value={scope.mode}
        options={[
          { value: "all", label: "All sources" },
          { value: "selected", label: "Only these sources", disabled: !sources.length },
        ]}
        onValueChange={(mode) =>
          onChange(mode === "all" ? { mode: "all" } : { mode: "selected", ids: selectedIds })
        }
      />
      {scope.mode === "selected" ? (
        sources.length === 0 ? (
          <p className="text-xs text-ds-muted">This store has no sources yet.</p>
        ) : (
          <>
            <ul className={compact ? "grid min-w-0 gap-2 pl-6 pt-2" : "grid min-w-0 gap-1.5 sm:grid-cols-2"}>
              {sources.map((source) => {
                const id = `source-scope-${source.id}`;
                return (
                  <li
                    key={source.id}
                    className={`flex min-w-0 items-center gap-2 ${compact ? "" : "rounded-ds-sm border border-ds-line bg-ds-card px-2.5 py-2"}`}
                  >
                    <Checkbox
                      id={id}
                      checked={selectedIds.has(source.id)}
                      disabled={disabled}
                      onCheckedChange={(checked) => toggle(source.id, checked === true)}
                    />
                    <Label htmlFor={id} className="min-w-0 flex-1 cursor-pointer">
                      <span className={compact ? "block truncate text-sm font-normal" : "block truncate text-xs"}>
                        {humanizeSourceName(source.name, source.kind)}
                      </span>
                    </Label>
                    {source.disabled ? <Badge>Disabled</Badge> : null}
                  </li>
                );
              })}
            </ul>
            {!compact && <Disclosure summary="For developers">
              {sources.map((source) => (
                <p key={source.id} className="break-all">
                  {source.name} · {source.id}
                </p>
              ))}
            </Disclosure>}
            {selectedIds.size === 0 ? (
              <p className="text-[0.6875rem] text-ds-danger">Select at least one source.</p>
            ) : (
              <p className={compact ? "sr-only" : "aui-num text-[13px] text-ds-muted"}>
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
  { id: "marketing", label: "Ads" },
  { id: "analytics", label: "Analytics" },
  { id: "service", label: "Customer tools" },
  { id: "system", label: "Your systems" },
] as const;

type CategoryFilter = (typeof CATEGORY_FILTERS)[number]["id"];

const CATALOG_NAMES: Readonly<Record<string, readonly [string, string]>> = {
  meta: ["Meta", "Conversions API"],
  google_ads: ["Google Ads", "Conversions"],
  tiktok: ["TikTok", "Events API"],
  pinterest_ads: ["Pinterest", "Conversions API"],
  snapchat_ads: ["Snapchat", "Conversions API"],
  ga4: ["Google Analytics 4", "Web and server"],
  klaviyo: ["Klaviyo", "Profiles and events"],
  hubspot: ["HubSpot", "Contacts"],
  webhook: ["Webhook", "Signed, to your system"],
};

function catalogName(item: DestinationCatalogItem): string {
  return CATALOG_NAMES[item.type]?.[0] ?? item.label;
}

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

export function AddDestinationModal({
  open,
  onOpenChange,
  onCreated,
}: {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly onCreated: (destination: DestinationRecord) => void;
}) {
  const focus = useDialogFocus();
  const { fetchJson, mutateJson, canWrite } = useStudio();
  const [catalog, setCatalog] = useState<readonly DestinationCatalogItem[] | null>(null);
  const [sources, setSources] = useState<readonly SourceRecord[]>([]);
  const [loadError, setLoadError] = useState<StudioErrorView | null>(null);
  const [step, setStep] = useState<WizardStep>({ kind: "catalog" });
  const [selectedType, setSelectedType] = useState<string | null>(null);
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
      setCatalog([...(catalogData.destinations ?? [])].sort((a, b) => a.label.localeCompare(b.label)));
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
      setSelectedType(null);
      setSubmitError(null);
    }
  }, [open]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const priority = Object.keys(CATALOG_NAMES);
    const rank = (item: DestinationCatalogItem) => priority.includes(item.type) ? priority.indexOf(item.type) : priority.length;
    return (catalog ?? []).filter((item) => {
      const kind = item.type === "webhook" || item.type.endsWith("_sink") ? "system" :
        ["klaviyo", "hubspot", "slack", "braze", "customer_io"].includes(item.type) ? "service" : item.category;
      return (category === "all" || kind === category) &&
        (!q || catalogName(item).toLowerCase().includes(q) || item.label.toLowerCase().includes(q) || item.type.toLowerCase().includes(q));
    }).sort((a, b) => rank(a) - rank(b));
  }, [catalog, query, category]);
  const selected = visible.find((item) => item.type === selectedType) ?? (selectedType === null ? visible[0] : undefined);
  const showMore = category === "all" && !query.trim() && visible.some((item) => Object.hasOwn(CATALOG_NAMES, item.type)) &&
    visible.some((item) => !Object.hasOwn(CATALOG_NAMES, item.type));
  const mainItems = showMore ? visible.filter((item) => Object.hasOwn(CATALOG_NAMES, item.type)) : visible;
  const catalogCards = (items: readonly DestinationCatalogItem[]) => (
    <ul className="grid min-w-0 gap-2.5 sm:grid-cols-3">
      {items.map((item) => (
        <li key={item.type} className="min-w-0">
          <button type="button" aria-pressed={selected?.type === item.type}
            onClick={() => setSelectedType(item.type)}
            className="flex h-full w-full min-w-0 flex-col gap-1 rounded-ds-sm border border-ds-line bg-ds-card p-3 text-left transition-colors hover:border-ds-accent aria-pressed:border-ds-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ds-foreground"
          >
            <span className="flex w-full min-w-0 items-center gap-1.5">
              <ProviderMark kind={item.type} compact />
              <span className={`truncate text-sm text-ds-foreground ${["meta", "google_ads", "tiktok"].includes(item.type) ? "font-semibold" : "font-medium"}`} title={catalogName(item)}>{catalogName(item)}</span>
            </span>
            {CATALOG_NAMES[item.type]?.[1] && <span className="text-[13px] text-ds-muted">{CATALOG_NAMES[item.type]?.[1]}</span>}
          </button>
        </li>
      ))}
    </ul>
  );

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
      <DialogContent
        {...focus}
        className={step.kind === "created" ? "max-w-[560px]" : `flex max-h-[94dvh] flex-col gap-2 overflow-hidden ${step.kind === "catalog" ? "max-w-[640px]" : "max-w-[560px]"}`}
      >
        <DialogHeader>
          <DialogTitle>
            {step.kind === "catalog"
              ? "Add destination"
              : step.kind === "configure"
                ? `Add ${catalogName(step.item)}`
                : `${step.destination.name} is ready`}
          </DialogTitle>
          <DialogDescription>
            {step.kind === "catalog"
              ? "Step 1 of 2. Choose where events go."
              : step.kind === "configure"
                ? "Send a test event before you turn on live sending."
                : `It is ${step.destination.enabled ? "on" : "off"} and test mode is ${step.destination.test_mode ? "on" : "off"}.`}
          </DialogDescription>
        </DialogHeader>

        <div className={step.kind === "created" ? "contents" : "-mx-1 min-h-0 min-w-0 overflow-y-auto p-1"}>
          {step.kind === "catalog" ? (
            <div className="min-w-0 space-y-2.5">
              <ErrorAlert error={loadError} />
              <div className="grid min-w-0 gap-2">
                <div className="relative min-w-0">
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
                <FilterChips
                  label="Category"
                  value={category}
                  onValueChange={setCategory}
                  options={CATEGORY_FILTERS.map(({ id, label }) => ({ value: id, label }))}
                />
              </div>
              {catalog === null && !loadError ? (
                <p className="text-xs text-ds-muted">Loading catalog…</p>
              ) : visible.length === 0 ? (
                <p className="rounded-ds-sm border border-ds-line bg-ds-subtle p-4 text-center text-xs text-ds-muted">
                  No catalog destinations match this search.
                </p>
              ) : (
                <>
                  {catalogCards(mainItems)}
                  {showMore && <Disclosure summary="More destinations" className="[&_summary]:font-medium!">{catalogCards(visible.filter((item) => !Object.hasOwn(CATALOG_NAMES, item.type)))}</Disclosure>}
                </>
              )}
            </div>
          ) : step.kind === "configure" && general ? (
            <div className="min-w-0 space-y-2">
              {!canWrite ? <ReadOnlyHint /> : null}
              {step.item.type === "google_ads" && <p className="text-sm text-ds-muted">Use Google Ads only with a project that already has ClickConversion API access.</p>}
              <GeneralFields
                provider={catalogName(step.item)}
                draft={general}
                errors={generalErrors}
                disabled={!canWrite || submitting}
                catalogCategory={step.item.category}
                onChange={setGeneral}
                config={!rawMode && <ConfigFieldsEditor
                  fields={step.item.type === "pinterest_ads" ? fields.filter((field) => field.key !== "eventMap") : fields}
                  columns={step.item.type === "pinterest_ads" ? 3 : 2}
                  draft={configDraft}
                  errors={configErrors}
                  disabled={!canWrite || submitting}
                  onChange={(key, value) => setConfigDraft((draft) => ({ ...draft, [key]: value }))}
                />}
                sourceScope={<div className="grid gap-2">
                  <h3 className="text-[13px] font-medium">Gets data from</h3>
                  <SourceScopePicker
                    compact
                    sources={sources}
                    scope={scope}
                    disabled={!canWrite || submitting}
                    onChange={setScope}
                  />
                </div>}
              />
              <Disclosure summary="For developers">
                {step.item.credential_keys.length > 0 && <>
                  <p>Required credential keys</p>
                  <CredentialKeyChips keys={step.item.credential_keys} />
                </>}
                {scope.mode === "selected" && sources.map((source) => (
                  <p key={source.id} className="break-all">{source.name} · {source.id}</p>
                ))}
                <label className="flex items-center gap-2 text-xs text-ds-muted">
                  <Switch checked={rawMode} disabled={submitting} onCheckedChange={toggleRaw} aria-label="Edit raw config JSON" />
                  Edit raw config JSON
                </label>
                {rawMode ? <textarea
                  rows={8}
                  spellCheck={false}
                  value={rawText}
                  disabled={!canWrite || submitting}
                  onChange={(event) => {
                    setRawText(event.target.value);
                    const parsed = parseRawConfig(event.target.value);
                    setRawError(parsed.ok ? null : parsed.message);
                  }}
                  aria-label="Raw config JSON"
                  className={TEXTAREA_CLASS}
                /> : step.item.type === "pinterest_ads" && <ConfigFieldsEditor
                  fields={fields.filter((field) => field.key === "eventMap")}
                  draft={configDraft}
                  errors={configErrors}
                  disabled={!canWrite || submitting}
                  onChange={(key, value) => setConfigDraft((draft) => ({ ...draft, [key]: value }))}
                />}
              </Disclosure>
              {rawError && <p role="alert" className="text-sm text-ds-danger">{rawError}</p>}
              {!rawMode && configErrors["eventMap"] && step.item.type === "pinterest_ads" &&
                <p role="alert" className="text-sm text-ds-danger">Event map. {configErrors["eventMap"]}</p>}

              <ErrorAlert error={submitError} />
            </div>
          ) : null}
        </div>
        {step.kind === "catalog" ? (
          <DialogFooter>
            <Button variant="secondary" size="sm" onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button variant="primary" size="sm" disabled={!selected || !canWrite} onClick={() => selected && choose(selected)}>Next</Button>
          </DialogFooter>
        ) : step.kind === "configure" && general ? (
          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              className="gap-1.5"
              disabled={submitting}
              onClick={() => setStep({ kind: "catalog" })}
            >
              Back
            </Button>
            <Button
              type="button"
              variant="primary"
              size="sm"
              disabled={!canWrite || submitting}
              title={!canWrite ? READ_ONLY_HINT : undefined}
              onClick={() => void submit()}
            >
              {submitting ? "Creating…" : "Create destination"}
            </Button>
          </DialogFooter>
        ) : step.kind === "created" ? (
          <DialogFooter>
            <Button type="button" variant="secondary" size="sm" onClick={() => onOpenChange(false)}>
              Close
            </Button>
            <Link href={`/destinations/${step.destination.id}`} className={LINK_BUTTON.secondary}>Open destination</Link>
            <Link href={`/destinations/${step.destination.id}?tab=tester`} className={LINK_BUTTON.primary}>Send a test event</Link>
          </DialogFooter>
        ) : null}
      </DialogContent>
    </Dialog>
  );
}
