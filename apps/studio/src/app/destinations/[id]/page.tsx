"use client";

import { Suspense, useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { ArrowRight, ChevronRight, Eye, Plus, RefreshCw, RotateCcw, Save, ShieldAlert, Trash2 } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  EmptyState,
  Input,
  KpiCard,
  Label,
  SelectField,
  Switch,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from "@archwayai/ui/ui";
import {
  ConfigFieldsEditor,
  ErrorAlert,
  GeneralFields,
  READ_ONLY_HINT,
  ReadOnlyHint,
  SourceScopePicker,
  TEXTAREA_CLASS,
  buildConfigFromDraft,
  consentOverrideOf,
  describeStudioError,
  draftFromConfig,
  parseConfigFields,
  parseRawConfig,
  sourceIdsOf,
  sourceScopeOf,
  validateGeneral,
  type ConfigDraft,
  type GeneralDraft,
  type GeneralPayload,
  type SourceScope,
  type StudioErrorView,
} from "../../../components/AddDestinationModal.tsx";
import { DestinationEventTester } from "../../../components/DestinationEventTester.tsx";
import { DestinationFieldMapper } from "../../../components/DestinationFieldMapper.tsx";
import { DestinationReplayDrawer } from "../../../components/DestinationReplayDrawer.tsx";
import { MiniSparkline, SparklineChart, type SparklinePoint } from "../../../components/SparklineChart.tsx";
import { ConsentPill, StatusPill } from "../../../components/StatusPill.tsx";
import { useStudio } from "../../../components/StudioProvider.tsx";
import {
  DEFAULT_VISUAL_TRIGGER_ROWS,
  buildAstFromTriggerRows,
  computeDeliveryFunnel,
  hydrateVisualTriggerFromAst,
  type VisualTriggerRow,
} from "../../../lib/studio-ui-helpers.ts";
import {
  formatCount,
  formatRate,
  formatRelativeTime,
  formatTimestamp,
  humanizeDestinationType,
  humanizeSourceName,
} from "../../../lib/format.ts";
import type {
  DeliveryLogEntry,
  DeliveryLogResponse,
  DestinationCatalogItem,
  DestinationCatalogResponse,
  DestinationHealthResponse,
  DestinationRecord,
  EventFilterConfig,
  MoneyDestinationItem,
  MoneyDestinationsResponse,
  MoneyMapping,
  MoneyPreviewApplyPayload,
  MoneyPreviewApplyResponse,
  SourceRecord,
  StudioDeliveryItem,
  UpdateDestinationPayload,
} from "../../../lib/types.ts";

/* ── Tabs ── */

const TABS = [
  { id: "delivery", label: "Delivery Overview" },
  { id: "mappings", label: "Mappings & Filters" },
  { id: "tester", label: "Event Tester" },
  { id: "settings", label: "Settings" },
] as const;

type TabId = (typeof TABS)[number]["id"];

function parseTab(value: string | null): TabId {
  return TABS.find((t) => t.id === value)?.id ?? "delivery";
}

/* ── Small shared pieces ── */

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

/** Mirrors the server's `stricter()`: the override can tighten the catalog category, never loosen it. */
function effectiveConsent(catalog: string, override: string | null): string {
  if (catalog === "marketing" || override === "marketing") return "marketing";
  return override === "analytics" || catalog === "analytics" ? "analytics" : catalog;
}

function withoutMoney(config: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const { money: _money, ...rest } = config;
  return rest;
}

function SaveRow({
  canWrite,
  saving,
  label,
  onSave,
  notice,
}: {
  readonly canWrite: boolean;
  readonly saving: boolean;
  readonly label: string;
  readonly onSave: () => void;
  readonly notice: string | null;
}) {
  return (
    <div className="flex flex-wrap items-center justify-end gap-3 border-t border-ds-line pt-4">
      {notice ? (
        <p role="status" className="text-xs text-ds-muted">
          {notice}
        </p>
      ) : null}
      {!canWrite ? <span className="text-xs text-ds-muted">{READ_ONLY_HINT}</span> : null}
      <Button
        type="button"
        size="sm"
        className="gap-1.5"
        disabled={!canWrite || saving}
        title={!canWrite ? READ_ONLY_HINT : undefined}
        onClick={onSave}
      >
        <Save className="size-3.5" aria-hidden="true" />
        {saving ? "Saving…" : label}
      </Button>
    </div>
  );
}

/** One PATCH helper so every save shares error handling and the read-only gate. */
function usePatchDestination(
  destination: DestinationRecord,
  onSaved: (next: DestinationRecord) => void,
  initialNotice: string | null = null,
) {
  const { mutateJson } = useStudio();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<StudioErrorView | null>(null);
  const [notice, setNotice] = useState<string | null>(initialNotice);
  const patch = useCallback(
    async (body: UpdateDestinationPayload) => {
      if (Object.keys(body).length === 0) {
        setError(null);
        setNotice("No changes to save.");
        return;
      }
      setSaving(true);
      setError(null);
      setNotice(null);
      try {
        const next = await mutateJson<DestinationRecord>(
          `/api/studio/destinations/${encodeURIComponent(destination.id)}`,
          {
            method: "PATCH",
            body: { ...body, expected_updated_at: destination.updated_at },
          },
        );
        setNotice(`Saved ${formatTimestamp(next.updated_at)}.`);
        onSaved(next);
      } catch (err) {
        setError(describeStudioError(err, "Failed to save the destination."));
      } finally {
        setSaving(false);
      }
    },
    [destination.id, destination.updated_at, mutateJson, onSaved],
  );
  return { patch, saving, error, setError, notice };
}

/* ── Settings tab ── */

function generalDraftOf(d: DestinationRecord): GeneralDraft {
  return {
    name: d.name,
    enabled: d.enabled,
    testMode: d.test_mode,
    credentialRef: d.credential_ref ?? "",
    consent: consentOverrideOf(d.consent_category),
    retryHours: String(d.retry_window_hours),
  };
}

/**
 * Only changed fields go out. Sending `credential_ref` clears the reauth flag on the server,
 * so an unrelated save must not resend it.
 */
function generalChanges(p: GeneralPayload, d: DestinationRecord): UpdateDestinationPayload {
  return {
    ...(p.name !== d.name ? { name: p.name } : {}),
    ...(p.enabled !== d.enabled ? { enabled: p.enabled } : {}),
    ...(p.test_mode !== d.test_mode ? { test_mode: p.test_mode } : {}),
    ...(p.credential_ref !== d.credential_ref ? { credential_ref: p.credential_ref } : {}),
    ...(p.consent_category !== d.consent_category ? { consent_category: p.consent_category } : {}),
    ...(p.retry_window_hours !== d.retry_window_hours
      ? { retry_window_hours: p.retry_window_hours }
      : {}),
  };
}

function GeneralCard({
  destination,
  catalogItem,
  canWrite,
  onSaved,
  initialNotice,
}: {
  readonly destination: DestinationRecord;
  readonly catalogItem: DestinationCatalogItem | null;
  readonly canWrite: boolean;
  readonly onSaved: (next: DestinationRecord) => void;
  readonly initialNotice: string | null;
}) {
  const [draft, setDraft] = useState(() => generalDraftOf(destination));
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const { patch, saving, error, notice } = usePatchDestination(destination, onSaved, initialNotice);

  const save = () => {
    const checked = validateGeneral(draft);
    setErrors(checked.ok ? {} : checked.errors);
    if (checked.ok) void patch(generalChanges(checked.payload, destination));
  };

  return (
    <Card className="min-w-0">
      <CardHeader>
        <CardTitle>General &amp; safety</CardTitle>
        <CardDescription>Name, delivery switches, credentials, consent, and retries.</CardDescription>
      </CardHeader>
      <CardContent className="min-w-0 space-y-4">
        <GeneralFields
          draft={draft}
          errors={errors}
          disabled={!canWrite || saving}
          credentialKeys={catalogItem?.credential_keys ?? []}
          catalogCategory={catalogItem?.category ?? null}
          onChange={setDraft}
        />
        <ErrorAlert error={error} />
        <SaveRow canWrite={canWrite} saving={saving} label="Save general settings" onSave={save} notice={notice} />
      </CardContent>
    </Card>
  );
}

function ConfigCard({
  destination,
  catalogItem,
  canWrite,
  onSaved,
  initialNotice,
}: {
  readonly destination: DestinationRecord;
  readonly catalogItem: DestinationCatalogItem | null;
  readonly canWrite: boolean;
  readonly onSaved: (next: DestinationRecord) => void;
  readonly initialNotice: string | null;
}) {
  const fields = useMemo(
    () => parseConfigFields(catalogItem?.config_schema ?? {}),
    [catalogItem],
  );
  const current = useMemo(() => withoutMoney(destination.config), [destination.config]);
  const [draft, setDraft] = useState<ConfigDraft>(() => draftFromConfig(fields, current, false));
  const [fieldErrors, setFieldErrors] = useState<Readonly<Record<string, string>>>({});
  const [rawMode, setRawMode] = useState(fields.length === 0);
  const [rawText, setRawText] = useState(() => JSON.stringify(current, null, 2));
  const [rawError, setRawError] = useState<string | null>(null);
  const { patch, saving, error, notice } = usePatchDestination(destination, onSaved, initialNotice);

  const rendered = new Set(fields.map((f) => f.key));
  const preservedKeys = Object.keys(current).filter((k) => !rendered.has(k));

  const toggleRaw = (next: boolean) => {
    if (next) {
      const built = buildConfigFromDraft(fields, draft, current);
      setRawText(JSON.stringify(built.ok ? built.config : current, null, 2));
      setRawError(null);
    } else {
      const parsed = parseRawConfig(rawText);
      if (!parsed.ok) {
        setRawError(parsed.message);
        return;
      }
      setDraft(draftFromConfig(fields, parsed.config, false));
    }
    setRawMode(next);
  };

  const save = () => {
    let config: Record<string, unknown> | null = null;
    if (rawMode) {
      const parsed = parseRawConfig(rawText);
      setRawError(parsed.ok ? null : parsed.message);
      if (parsed.ok) config = parsed.config;
    } else {
      const built = buildConfigFromDraft(fields, draft, current);
      setFieldErrors(built.ok ? {} : built.errors);
      if (built.ok) config = built.config;
    }
    if (!config) return;
    // `money` never goes out here. The server keeps the live mapping when the key is absent.
    void patch(stableStringify(config) === stableStringify(current) ? {} : { config });
  };

  return (
    <Card className="min-w-0">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <CardTitle>Destination config</CardTitle>
          <CardDescription>
            Typed from the catalog schema. Money mapping has its own preview and apply flow below.
          </CardDescription>
        </div>
        <label className="flex items-center gap-2 text-xs text-ds-muted">
          <Switch
            checked={rawMode}
            disabled={saving}
            onCheckedChange={toggleRaw}
            aria-label="Edit raw config JSON"
          />
          Edit raw config JSON
        </label>
      </CardHeader>
      <CardContent className="min-w-0 space-y-4">
        {rawMode ? (
          <div className="min-w-0 space-y-1.5">
            <textarea
              rows={14}
              spellCheck={false}
              value={rawText}
              disabled={!canWrite || saving}
              aria-label="Raw config JSON"
              onChange={(e) => {
                setRawText(e.target.value);
                const parsed = parseRawConfig(e.target.value);
                setRawError(parsed.ok ? null : parsed.message);
              }}
              className={TEXTAREA_CLASS}
            />
            {rawError ? <p className="text-[0.6875rem] text-ds-danger">{rawError}</p> : null}
          </div>
        ) : (
          <>
            <ConfigFieldsEditor
              fields={fields}
              draft={draft}
              errors={fieldErrors}
              disabled={!canWrite || saving}
              onChange={(key, value) => setDraft((d) => ({ ...d, [key]: value }))}
            />
            {preservedKeys.length > 0 ? (
              <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[0.6875rem] text-ds-muted">
                Kept as-is:
                {preservedKeys.map((key) => (
                  <Badge key={key} className="aui-mono">
                    {key}
                  </Badge>
                ))}
              </div>
            ) : null}
          </>
        )}
        <ErrorAlert error={error} />
        <SaveRow canWrite={canWrite} saving={saving} label="Save config" onSave={save} notice={notice} />
      </CardContent>
    </Card>
  );
}

const PURCHASE_MONEY_OPTIONS = [
  { value: "legacy", label: "legacy · original event value" },
  { value: "revenue", label: "revenue · merchandise after discounts" },
  { value: "order_total", label: "order_total · incl. tax and shipping" },
] as const;

const REFUND_MONEY_OPTIONS = [
  { value: "legacy", label: "legacy · original event value" },
  { value: "refund", label: "refund · individual refund amount" },
] as const;

function moneyOptions(
  base: readonly { readonly value: string; readonly label: string }[],
  current: string,
) {
  return base.some((o) => o.value === current) ? base : [...base, { value: current, label: current }];
}

type MoneyState =
  | { readonly phase: "idle" }
  | { readonly phase: "previewing" }
  | { readonly phase: "previewed"; readonly preview: MoneyPreviewApplyResponse }
  | { readonly phase: "applying"; readonly preview: MoneyPreviewApplyResponse }
  | { readonly phase: "applied"; readonly result: MoneyPreviewApplyResponse };

function MoneyCard({
  destination,
  moneyItem,
  canWrite,
  onApplied,
}: {
  readonly destination: DestinationRecord;
  readonly moneyItem: MoneyDestinationItem;
  readonly canWrite: boolean;
  readonly onApplied: () => void;
}) {
  const { mutateJson } = useStudio();
  const [draft, setDraft] = useState<MoneyMapping>(moneyItem.money);
  const [state, setState] = useState<MoneyState>({ phase: "idle" });
  const [error, setError] = useState<StudioErrorView | null>(null);

  const path = `/api/studio/destinations/${encodeURIComponent(destination.id)}/money`;
  const changed =
    draft.purchase !== moneyItem.money.purchase || draft.refund !== moneyItem.money.refund;

  const edit = (next: MoneyMapping) => {
    setDraft(next);
    setState({ phase: "idle" });
    setError(null);
  };

  const preview = async () => {
    setState({ phase: "previewing" });
    setError(null);
    try {
      const body: MoneyPreviewApplyPayload = { money: draft };
      const result = await mutateJson<MoneyPreviewApplyResponse>(path, { method: "POST", body });
      setState({ phase: "previewed", preview: result });
    } catch (err) {
      setState({ phase: "idle" });
      setError(describeStudioError(err, "Preview failed."));
    }
  };

  const apply = async () => {
    if (state.phase !== "previewed") return;
    const previewed = state.preview;
    setState({ phase: "applying", preview: previewed });
    setError(null);
    try {
      const body: MoneyPreviewApplyPayload = { money: previewed.after, revision: previewed.revision };
      const result = await mutateJson<MoneyPreviewApplyResponse>(path, { method: "POST", body });
      setState({ phase: "applied", result });
      onApplied();
    } catch (err) {
      setState({ phase: "previewed", preview: previewed });
      setError(describeStudioError(err, "Apply failed."));
    }
  };

  const shown = state.phase === "previewed" || state.phase === "applying" ? state.preview : null;
  const canApply =
    canWrite && state.phase === "previewed" && state.preview.unsettled === 0;

  return (
    <Card className="min-w-0">
      <CardHeader>
        <CardTitle>Purchase &amp; refund money mapping</CardTitle>
        <CardDescription>
          Which amount this destination reports for purchases and refunds. Changes need a preview
          of their impact before they apply.
        </CardDescription>
      </CardHeader>
      <CardContent className="min-w-0 space-y-4">
        <div className="grid min-w-0 gap-3 sm:grid-cols-2">
          <div className="min-w-0 space-y-1.5">
            <Label htmlFor="money-purchase">Purchase amount</Label>
            <SelectField
              id="money-purchase"
              aria-label="Purchase amount"
              disabled={!canWrite || state.phase === "applying"}
              value={draft.purchase}
              onValueChange={(purchase) => edit({ ...draft, purchase })}
              options={moneyOptions(PURCHASE_MONEY_OPTIONS, draft.purchase)}
            />
            <p className="text-[0.6875rem] text-ds-muted">
              Current: <span className="aui-mono">{moneyItem.money.purchase}</span>
            </p>
          </div>
          <div className="min-w-0 space-y-1.5">
            <Label htmlFor="money-refund">Refund amount</Label>
            <SelectField
              id="money-refund"
              aria-label="Refund amount"
              disabled={!canWrite || state.phase === "applying"}
              value={draft.refund}
              onValueChange={(refund) => edit({ ...draft, refund })}
              options={moneyOptions(REFUND_MONEY_OPTIONS, draft.refund)}
            />
            <p className="text-[0.6875rem] text-ds-muted">
              Current: <span className="aui-mono">{moneyItem.money.refund}</span>
            </p>
          </div>
        </div>

        {shown ? (
          <div className="min-w-0 space-y-3 rounded-ds-sm border border-ds-line bg-ds-subtle p-3">
            <p className="text-xs font-semibold text-ds-foreground">
              Impact on the last <span className="aui-num">100</span> money events
            </p>
            <dl className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {(
                [
                  ["examined", "Examined"],
                  ["changed", "Changed"],
                  ["missing", "Missing amount"],
                  ["unchanged", "Unchanged"],
                ] as const
              ).map(([key, label]) => (
                <div key={key}>
                  <dt className="text-[0.6875rem] text-ds-muted">{label}</dt>
                  <dd className="aui-num text-base font-semibold text-ds-foreground">
                    {formatCount(shown.sample[key])}
                  </dd>
                </div>
              ))}
            </dl>
            {shown.unsettled > 0 ? (
              <p className="rounded-ds-sm border border-ds-warning/40 bg-ds-warning-soft px-2.5 py-2 text-xs text-ds-warning">
                <span className="aui-num">{formatCount(shown.unsettled)}</span> deliveries are still
                pending. Apply is blocked until the queue settles. Preview again afterwards.
              </p>
            ) : null}
            <p className="min-w-0 break-all text-[0.6875rem] text-ds-muted">
              Revision <span className="aui-mono text-ds-foreground">{shown.revision}</span>
            </p>
          </div>
        ) : null}

        {state.phase === "applied" ? (
          <p role="status" className="rounded-ds-sm border border-ds-success/40 bg-ds-success-soft px-3 py-2 text-xs text-ds-success">
            Applied. Purchases use <span className="aui-mono">{state.result.after.purchase}</span> and
            refunds use <span className="aui-mono">{state.result.after.refund}</span>.
          </p>
        ) : null}

        <ErrorAlert error={error} />

        <div className="flex flex-wrap items-center justify-end gap-2 border-t border-ds-line pt-4">
          {!canWrite ? <span className="text-xs text-ds-muted">{READ_ONLY_HINT}</span> : null}
          <Button
            type="button"
            size="sm"
            variant="secondary"
            className="gap-1.5"
            disabled={!canWrite || !changed || state.phase === "previewing" || state.phase === "applying"}
            title={!canWrite ? READ_ONLY_HINT : !changed ? "Pick a different mapping first" : undefined}
            onClick={() => void preview()}
          >
            <Eye className="size-3.5" aria-hidden="true" />
            {state.phase === "previewing" ? "Previewing…" : "1. Preview impact"}
          </Button>
          <Button
            type="button"
            size="sm"
            className="gap-1.5"
            disabled={!canApply}
            title={!canWrite ? READ_ONLY_HINT : undefined}
            onClick={() => void apply()}
          >
            <Save className="size-3.5" aria-hidden="true" />
            {state.phase === "applying" ? "Applying…" : "2. Apply money mapping"}
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

/* ── Mappings & Filters tab ── */

interface FilterModel {
  readonly sourceIds: readonly string[] | null;
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  readonly when: unknown;
}

const stringList = (value: unknown): readonly string[] =>
  Array.isArray(value) ? value.map(String) : [];

function filterModelOf(eventFilter: Readonly<Record<string, unknown>>): FilterModel {
  return {
    sourceIds: sourceIdsOf(sourceScopeOf(eventFilter)),
    include: stringList(eventFilter["include"]),
    exclude: stringList(eventFilter["exclude"]),
    when: eventFilter["when"],
  };
}

/**
 * A PATCH replaces every filter predicate, and the server rejects keys it manages itself
 * (`handoff`, `segment_since`). Always send the four editable keys, built from one model.
 */
function filterPayloadOf(model: FilterModel): EventFilterConfig {
  return {
    source_ids: model.sourceIds,
    ...(model.include.length > 0 ? { include: model.include } : {}),
    ...(model.exclude.length > 0 ? { exclude: model.exclude } : {}),
    ...(model.when !== undefined ? { when: model.when } : {}),
  };
}

function parseNameList(text: string): readonly string[] {
  return [...new Set(text.split(/[\n,]/).map((s) => s.trim()).filter(Boolean))];
}

type WhenParse = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly message: string };

/** Empty clears the filter. A leading `{` is a JSON AST. Anything else is the filter DSL. */
function parseWhen(text: string): WhenParse {
  const trimmed = text.trim();
  if (!trimmed) return { ok: true, value: undefined };
  if (!trimmed.startsWith("{")) return { ok: true, value: trimmed };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch (err) {
    return { ok: false, message: err instanceof Error ? err.message : "Invalid JSON" };
  }
}

function whenText(when: unknown): string {
  if (when === undefined || when === null) return "";
  return typeof when === "string" ? when : JSON.stringify(when, null, 2);
}

function NameChips({ names, tone }: { readonly names: readonly string[]; readonly tone: "ok" | "err" }) {
  if (names.length === 0) return <p className="text-[0.6875rem] text-ds-muted">None</p>;
  return (
    <div className="flex min-w-0 flex-wrap gap-1">
      {names.map((name) => (
        <Badge key={name} tone={tone} className="aui-mono">
          {name}
        </Badge>
      ))}
    </div>
  );
}

function SourcesCard({
  destination,
  sources,
  canWrite,
  onSaved,
  initialNotice,
}: {
  readonly destination: DestinationRecord;
  readonly sources: readonly SourceRecord[];
  readonly canWrite: boolean;
  readonly onSaved: (next: DestinationRecord) => void;
  readonly initialNotice: string | null;
}) {
  const [scope, setScope] = useState<SourceScope>(() => sourceScopeOf(destination.event_filter));
  const { patch, saving, error, setError, notice } = usePatchDestination(destination, onSaved, initialNotice);

  const save = () => {
    const sourceIds = sourceIdsOf(scope);
    if (sourceIds !== null && sourceIds.length === 0) {
      setError({ code: "invalid", message: "Select at least one source.", issues: [] });
      return;
    }
    const current = filterModelOf(destination.event_filter);
    const unchanged = stableStringify(current.sourceIds ? [...current.sourceIds].sort() : null) ===
      stableStringify(sourceIds ? [...sourceIds].sort() : null);
    void patch(unchanged ? {} : { event_filter: filterPayloadOf({ ...current, sourceIds }) });
  };

  return (
    <Card className="min-w-0">
      <CardHeader>
        <CardTitle>Connected sources</CardTitle>
        <CardDescription>Which workspace sources may route events here.</CardDescription>
      </CardHeader>
      <CardContent className="min-w-0 space-y-4">
        <SourceScopePicker
          sources={sources}
          scope={scope}
          disabled={!canWrite || saving}
          onChange={setScope}
        />
        <ErrorAlert error={error} />
        <SaveRow canWrite={canWrite} saving={saving} label="Save sources" onSave={save} notice={notice} />
      </CardContent>
    </Card>
  );
}

function RoutingCard({
  destination,
  canWrite,
  onSaved,
  initialNotice,
}: {
  readonly destination: DestinationRecord;
  readonly canWrite: boolean;
  readonly onSaved: (next: DestinationRecord) => void;
  readonly initialNotice: string | null;
}) {
  const initial = useMemo(() => filterModelOf(destination.event_filter), [destination.event_filter]);
  const hydrated = useMemo(() => hydrateVisualTriggerFromAst(initial.when), [initial.when]);
  const [includeText, setIncludeText] = useState(() => initial.include.join("\n"));
  const [excludeText, setExcludeText] = useState(() => initial.exclude.join("\n"));
  const [whenInput, setWhenInput] = useState(() => whenText(initial.when));
  const [combinator, setCombinator] = useState<"and" | "or">(() =>
    hydrated.kind === "hydrated" ? hydrated.combinator : "and",
  );
  const [triggerRows, setTriggerRows] = useState<readonly VisualTriggerRow[]>(() =>
    hydrated.kind === "hydrated" ? hydrated.rows : DEFAULT_VISUAL_TRIGGER_ROWS,
  );
  const { patch, saving, error, notice } = usePatchDestination(destination, onSaved, initialNotice);

  const include = parseNameList(includeText);
  const exclude = parseNameList(excludeText);
  const when = parseWhen(whenInput);

  const updateRow = (id: string, next: Partial<VisualTriggerRow>) => {
    setTriggerRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...next } : r)));
  };

  const applyVisualTrigger = () => {
    const ast = buildAstFromTriggerRows(combinator, triggerRows);
    if (ast) {
      setWhenInput(JSON.stringify(ast, null, 2));
    }
  };

  const save = () => {
    if (!when.ok) return;
    const next: FilterModel = { ...initial, include, exclude, when: when.value };
    const unchanged = stableStringify(filterPayloadOf(next)) === stableStringify(filterPayloadOf(initial));
    void patch(unchanged ? {} : { event_filter: filterPayloadOf(next) });
  };

  return (
    <Card className="min-w-0">
      <CardHeader>
        <CardTitle>Event trigger &amp; routing filters</CardTitle>
        <CardDescription>
          Define visual trigger conditions or name allow/deny lists controlling which events route to this destination.
        </CardDescription>
      </CardHeader>
      <CardContent className="min-w-0 space-y-5">
        {/* Segment-style Visual Event Trigger Builder compiling straight to Connections FilterNode AST */}
        <div className="space-y-3 rounded-ds-sm border border-ds-line bg-ds-subtle/60 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2 text-xs">
              <span className="font-medium text-ds-foreground">Match when</span>
              <SelectField
                aria-label="Condition combinator"
                value={combinator}
                disabled={!canWrite || saving}
                onValueChange={(v) => setCombinator(v as "and" | "or")}
                options={[
                  { value: "and", label: "all" },
                  { value: "or", label: "any" },
                ]}
                className="w-20"
              />
              <span className="text-ds-muted">of the following conditions are true:</span>
            </div>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={!canWrite || saving}
              onClick={applyVisualTrigger}
            >
              Generate filter AST
            </Button>
          </div>
          {hydrated.kind === "complex" ? (
            <p className="text-[0.6875rem] text-ds-warning">{hydrated.reason}</p>
          ) : null}

          <div className="space-y-2">
            {triggerRows.map((row) => (
              <div key={row.id} className="flex min-w-0 flex-wrap items-center gap-2">
                <SelectField
                  aria-label="Field type"
                  value={row.fieldType}
                  disabled={!canWrite || saving}
                  onValueChange={(v) => updateRow(row.id, { fieldType: v as VisualTriggerRow["fieldType"] })}
                  options={[
                    { value: "event_name", label: "Event Name" },
                    { value: "property", label: "Property" },
                    { value: "trait", label: "Trait" },
                    { value: "consent_scope", label: "Consent" },
                  ]}
                  className="w-36"
                />
                {row.fieldType === "property" || row.fieldType === "trait" ? (
                  <Input
                    value={row.fieldKey}
                    disabled={!canWrite || saving}
                    onChange={(e) => updateRow(row.id, { fieldKey: e.target.value })}
                    placeholder="field_name"
                    aria-label="Property or trait key"
                    className="aui-mono w-28"
                  />
                ) : null}
                <SelectField
                  aria-label="Operator"
                  value={row.op}
                  disabled={!canWrite || saving}
                  onValueChange={(v) => updateRow(row.id, { op: v as VisualTriggerRow["op"] })}
                  options={[
                    { value: "eq", label: "is" },
                    { value: "neq", label: "is not" },
                    { value: "exists", label: "exists" },
                    { value: "not_exists", label: "does not exist" },
                    { value: "contains", label: "contains" },
                    { value: "gte", label: ">=" },
                    { value: "lte", label: "<=" },
                  ]}
                  className="w-32"
                />
                {row.op !== "exists" && row.op !== "not_exists" ? (
                  <Input
                    value={row.value}
                    disabled={!canWrite || saving}
                    onChange={(e) => updateRow(row.id, { value: e.target.value })}
                    placeholder="value"
                    aria-label="Condition value"
                    className="min-w-[9.5rem] flex-1"
                  />
                ) : null}
                <Button
                  type="button"
                  size="sm"
                  variant="ghost"
                  disabled={!canWrite || saving || triggerRows.length <= 1}
                  aria-label="Remove condition"
                  onClick={() => setTriggerRows((prev) => prev.filter((r) => r.id !== row.id))}
                >
                  <Trash2 className="size-3.5 text-ds-muted" aria-hidden="true" />
                </Button>
              </div>
            ))}
          </div>

          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={!canWrite || saving || triggerRows.length >= 8}
            onClick={() =>
              setTriggerRows((prev) => [
                ...prev,
                {
                  id: `r_${Date.now()}_${prev.length}`,
                  fieldType: "property",
                  fieldKey: "",
                  op: "eq",
                  value: "",
                },
              ])
            }
            className="gap-1.5 text-ds-accent"
          >
            <Plus className="size-3.5" aria-hidden="true" />
            <span>Add Condition</span>
          </Button>
        </div>

        <div className="grid min-w-0 gap-4 sm:grid-cols-2">
          <div className="min-w-0 space-y-1.5">
            <Label htmlFor="filter-include">Include event names</Label>
            <textarea
              id="filter-include"
              rows={4}
              spellCheck={false}
              value={includeText}
              disabled={!canWrite || saving}
              placeholder="purchase, product_added"
              onChange={(e) => setIncludeText(e.target.value)}
              className={TEXTAREA_CLASS}
            />
            <NameChips names={include} tone="ok" />
            <p className="text-[0.6875rem] text-ds-muted">Empty means every event name.</p>
          </div>
          <div className="min-w-0 space-y-1.5">
            <Label htmlFor="filter-exclude">Exclude event names</Label>
            <textarea
              id="filter-exclude"
              rows={4}
              spellCheck={false}
              value={excludeText}
              disabled={!canWrite || saving}
              placeholder="page_view"
              onChange={(e) => setExcludeText(e.target.value)}
              className={TEXTAREA_CLASS}
            />
            <NameChips names={exclude} tone="err" />
          </div>
        </div>
        <div className="min-w-0 space-y-1.5">
          <Label htmlFor="filter-when">When (filter expression or JSON AST)</Label>
          <textarea
            id="filter-when"
            rows={5}
            spellCheck={false}
            value={whenInput}
            disabled={!canWrite || saving}
            placeholder={'properties.value_minor >= 1000 && consent.scope == "marketing"'}
            onChange={(e) => setWhenInput(e.target.value)}
            className={TEXTAREA_CLASS}
          />
          {when.ok ? (
            <p className="text-[0.6875rem] text-ds-muted">
              A filter expression, or a JSON filter AST generated above. The server validates it on save.
            </p>
          ) : (
            <p className="text-[0.6875rem] text-ds-danger">{when.message}</p>
          )}
        </div>
        <ErrorAlert error={error} />
        <SaveRow canWrite={canWrite} saving={saving} label="Save filters" onSave={save} notice={notice} />
      </CardContent>
    </Card>
  );
}

function ActionsCard({ item }: { readonly item: DestinationCatalogItem }) {
  return (
    <Card className="min-w-0 overflow-hidden">
      <CardHeader>
        <CardTitle>Supported actions</CardTitle>
        <CardDescription>
          Actions this destination type can perform, and the default trigger for each.
        </CardDescription>
      </CardHeader>
      <CardContent className="p-0">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[40rem] text-left text-xs">
            <thead>
              <tr className="border-y border-ds-line bg-ds-subtle/50 text-ds-muted">
                <th className="py-2.5 pl-5 pr-3 font-medium">Action</th>
                <th className="py-2.5 pr-3 font-medium">Default trigger</th>
                <th className="py-2.5 pr-3 font-medium">Category</th>
                <th className="py-2.5 pr-5 font-medium">Dynamic fields</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-ds-line-soft">
              {item.actions.map((action) => (
                <tr key={action.key}>
                  <td className="py-3 pl-5 pr-3 align-top">
                    <div className="font-medium text-ds-foreground">{action.name}</div>
                    <div className="text-[0.6875rem] text-ds-muted">{action.description}</div>
                  </td>
                  <td className="aui-mono py-3 pr-3 align-top text-ds-foreground">
                    {action.default_trigger ?? "-"}
                  </td>
                  <td className="py-3 pr-3 align-top text-ds-muted">{action.category ?? "-"}</td>
                  <td className="py-3 pr-5 align-top">
                    {action.dynamic_fields.length === 0 ? (
                      <span className="text-ds-dim">-</span>
                    ) : (
                      <div className="flex flex-wrap gap-1">
                        {action.dynamic_fields.map((field) => (
                          <Badge key={field} className="aui-mono">
                            {field}
                          </Badge>
                        ))}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </CardContent>
    </Card>
  );
}

/* ── Event Delivery tab ── */

const QUEUE_FILTERS = [
  { id: "failed", label: "Failed / DLQ" },
  { id: "pending", label: "Pending" },
] as const;

type QueueFilter = (typeof QUEUE_FILTERS)[number]["id"];

/** KpiCard renders its own `-` and screen-reader text for a null value. */
const kpi = (text: string): string | null => (text === "-" ? null : text);

function DeliveryTab({
  destination,
  canWrite,
}: {
  readonly destination: DestinationRecord;
  readonly canWrite: boolean;
}) {
  const { fetchJson } = useStudio();
  const [health, setHealth] = useState<DestinationHealthResponse | null>(null);
  const [healthError, setHealthError] = useState<StudioErrorView | null>(null);
  const [queueFilter, setQueueFilter] = useState<QueueFilter>("failed");
  const [queue, setQueue] = useState<readonly StudioDeliveryItem[] | null>(null);
  const [queueError, setQueueError] = useState<StudioErrorView | null>(null);
  const [log, setLog] = useState<readonly DeliveryLogEntry[] | null>(null);
  const [logError, setLogError] = useState<StudioErrorView | null>(null);
  const [replayOpen, setReplayOpen] = useState(false);

  const id = encodeURIComponent(destination.id);

  const loadHealth = useCallback(async () => {
    setHealthError(null);
    try {
      setHealth(await fetchJson<DestinationHealthResponse>(`/api/studio/destinations/${id}/health?hours=24`));
    } catch (err) {
      setHealth(null);
      setHealthError(describeStudioError(err, "Failed to load destination health."));
    }
  }, [fetchJson, id]);

  const loadQueue = useCallback(async () => {
    setQueueError(null);
    try {
      const data = await fetchJson<{ readonly deliveries?: readonly StudioDeliveryItem[] }>(
        `/api/studio/deliveries?destination_id=${id}&status=${queueFilter}&limit=50`,
      );
      setQueue(data.deliveries ?? []);
    } catch (err) {
      setQueueError(describeStudioError(err, "Failed to load the delivery queue."));
    }
  }, [fetchJson, id, queueFilter]);

  const loadLog = useCallback(async () => {
    setLogError(null);
    try {
      const data = await fetchJson<DeliveryLogResponse>(`/api/studio/log?destination_id=${id}&limit=50`);
      setLog(data.entries ?? []);
    } catch (err) {
      setLogError(describeStudioError(err, "Failed to load the delivery log."));
    }
  }, [fetchJson, id]);

  const refresh = useCallback(() => {
    void loadHealth();
    void loadQueue();
    void loadLog();
  }, [loadHealth, loadQueue, loadLog]);

  useEffect(() => {
    void loadHealth();
    void loadLog();
  }, [loadHealth, loadLog]);

  useEffect(() => {
    void loadQueue();
  }, [loadQueue]);

  const counts = health?.counts ?? {};
  const count = (key: string) => counts[key] ?? 0;
  const funnel = health ? computeDeliveryFunnel(health) : null;
  const presentInputs = health ? Object.entries(health.match_inputs.present).sort(([, a], [, b]) => b - a) : [];
  const hourly24h = health?.hourly_24h ?? null;
  const deliverySparklinePoints: readonly SparklinePoint[] | null = useMemo(
    () =>
      hourly24h
        ? hourly24h.map((bucket) => ({
            label: bucket.hour,
            value: bucket.delivered,
            secondaryValue: bucket.failed,
          }))
        : null,
    [hourly24h],
  );

  return (
    <div className="min-w-0 space-y-5">
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <p className="text-xs text-ds-muted">Delivery health for the last 24 hours.</p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" size="sm" variant="secondary" className="gap-1.5" onClick={refresh}>
            <RefreshCw className="size-3.5" aria-hidden="true" />
            Refresh
          </Button>
          <Button
            type="button"
            size="sm"
            className="gap-1.5"
            disabled={!canWrite}
            title={!canWrite ? READ_ONLY_HINT : undefined}
            onClick={() => setReplayOpen(true)}
          >
            <RotateCcw className="size-3.5" aria-hidden="true" />
            Replay deliveries
          </Button>
        </div>
      </div>

      <ErrorAlert error={healthError} />

      {/* Segment-style Delivery Overview Funnel Strip */}
      <section aria-label="Delivery funnel" className="grid min-w-0 items-stretch gap-2.5 md:grid-cols-[1fr_auto_1fr_auto_1fr_auto_1fr]">
        <div className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card p-3.5">
          <div className="text-[0.6875rem] font-medium text-ds-muted">Received / Eligible (24h)</div>
          <div className="aui-num mt-1 text-xl font-semibold text-ds-foreground">
            {funnel ? formatCount(funnel.totalEligible) : "-"}
          </div>
          <div className="aui-num mt-0.5 text-[0.6875rem] text-ds-muted">
            {funnel ? `${formatCount(funnel.skipped)} skipped` : "-"}
          </div>
        </div>

        <div className="hidden items-center justify-center text-ds-dim md:flex" aria-hidden="true">
          <ArrowRight className="size-4" />
        </div>

        <div className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card p-3.5">
          <div className="text-[0.6875rem] font-medium text-ds-muted">Filtered / Consent blocked</div>
          <div className="aui-num mt-1 text-xl font-semibold text-ds-foreground">
            {funnel ? formatCount(funnel.filtered) : "-"}
          </div>
          <div className="aui-num mt-0.5 text-[0.6875rem] text-ds-muted">
            {funnel ? `${formatCount(funnel.blockedConsent)} consent-blocked${funnel.dryRun ? ` · ${formatCount(funnel.dryRun)} dry run` : ""}` : "-"}
          </div>
        </div>

        <div className="hidden items-center justify-center text-ds-dim md:flex" aria-hidden="true">
          <ArrowRight className="size-4" />
        </div>

        <div className="min-w-0 rounded-ds-md border border-ds-line bg-ds-card p-3.5">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="text-[0.6875rem] font-medium text-ds-muted">Pending / Failed</div>
              <div className="aui-num mt-1 text-xl font-semibold text-ds-foreground">
                {funnel ? formatCount(funnel.pendingOrFailed) : "-"}
              </div>
            </div>
            {hourly24h ? (
              <MiniSparkline
                values={hourly24h.map((b) => b.failed)}
                tone={funnel && funnel.failed > 0 ? "danger" : "muted"}
                label="24-hour failed deliveries"
                className="mt-1 h-5 w-16"
              />
            ) : null}
          </div>
          <div className="aui-num mt-0.5 text-[0.6875rem] text-ds-muted">
            {funnel
              ? `${formatCount(funnel.queued)} queued · ${formatCount(funnel.failed)} failed${funnel.maybeDelivered > 0 ? ` · ${formatCount(funnel.maybeDelivered)} uncertain` : ""}`
              : "-"}
          </div>
        </div>

        <div className="hidden items-center justify-center text-ds-dim md:flex" aria-hidden="true">
          <ArrowRight className="size-4" />
        </div>

        <div className="min-w-0 rounded-ds-md border border-ds-accent bg-ds-card p-3.5">
          <div className="flex items-start justify-between gap-2">
            <div>
              <div className="text-[0.6875rem] font-medium text-ds-accent">Accepted deliveries</div>
              <div className="aui-num mt-1 text-xl font-semibold text-ds-foreground">
                {funnel ? formatCount(funnel.delivered) : "-"}
              </div>
            </div>
            {hourly24h ? (
              <MiniSparkline
                values={hourly24h.map((b) => b.delivered)}
                tone="accent"
                label="24-hour accepted deliveries"
                className="mt-1 h-5 w-16"
              />
            ) : null}
          </div>
          <div className="aui-num mt-0.5 text-[0.6875rem] text-ds-muted">
            {health ? `${formatRate(health.success_rate)} success rate` : "-"}
          </div>
        </div>
      </section>

      {deliverySparklinePoints ? (
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>Accepted deliveries (24h)</CardTitle>
            <CardDescription>
              Hourly delivery and failure throughput to {destination.name}.
            </CardDescription>
          </CardHeader>
          <CardContent>
            <SparklineChart
              data={deliverySparklinePoints}
              primaryLabel="Accepted"
              secondaryLabel="Failed"
              emptyText="No hourly delivery attempts recorded in the last 24 hours."
            />
          </CardContent>
        </Card>
      ) : null}

      <div className="grid min-w-0 grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
        <KpiCard className="min-w-0" label="Success rate" value={health ? kpi(formatRate(health.success_rate)) : null} />
        <KpiCard className="min-w-0" label="Accepted (24h)" value={health ? formatCount(count("delivered")) : null} />
        <KpiCard
          className="min-w-0"
          label="Failed (24h)"
          value={health ? formatCount(count("dead") + count("dropped")) : null}
        />
        <KpiCard
          className="min-w-0"
          label="Queue depth"
          value={health ? formatCount(health.queue.pending + health.queue.in_flight) : null}
        />
        <KpiCard
          className="min-w-0"
          label="Consent blocked"
          value={health ? formatCount(count("blocked_consent")) : null}
        />
      </div>

      <div className="grid min-w-0 gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>Match-input coverage</CardTitle>
            <CardDescription>
              Share of sendable deliveries that carried each identifier.
            </CardDescription>
          </CardHeader>
          <CardContent className="min-w-0 space-y-2.5">
            {!health ? (
              <p className="text-xs text-ds-muted">-</p>
            ) : presentInputs.length === 0 ? (
              <p className="text-xs text-ds-muted">No match inputs observed in the last 24 hours.</p>
            ) : (
              <>
                <p className="aui-num text-[0.6875rem] text-ds-muted">
                  Base: {formatCount(health.match_inputs.events)} events
                </p>
                {presentInputs.map(([key, n]) => {
                  const denom = health.match_inputs.events;
                  const pct = denom > 0 ? n / denom : null;
                  return (
                    <div key={key} className="min-w-0 space-y-1">
                      <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="aui-mono text-ds-foreground">{key}</span>
                        <span className="aui-num text-ds-muted">
                          {formatCount(n)} ({formatRate(pct)})
                        </span>
                      </div>
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-ds-subtle">
                        <div
                          className="h-full rounded-full bg-ds-accent"
                          style={{ width: `${pct !== null ? Math.max(3, Math.round(pct * 100)) : 0}%` }}
                        />
                      </div>
                    </div>
                  );
                })}
              </>
            )}
          </CardContent>
        </Card>

        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>Last error</CardTitle>
            <CardDescription>The most recent retry, drop, dead letter, or reauth.</CardDescription>
          </CardHeader>
          <CardContent className="min-w-0 space-y-3 text-xs">
            {!health ? (
              <p className="text-ds-muted">-</p>
            ) : health.last_error ? (
              <div className="rounded-ds-sm border border-ds-danger/30 bg-ds-danger-soft p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 font-medium text-ds-danger">
                  <span className="flex items-center gap-1.5">
                    <ShieldAlert className="size-3.5" aria-hidden="true" />
                    {health.last_error.outcome}
                  </span>
                  {health.last_error.http_status ? (
                    <span className="aui-num">HTTP {health.last_error.http_status}</span>
                  ) : null}
                </div>
                <p className="mt-1 break-words text-ds-foreground">
                  {health.last_error.message ?? "Delivery error recorded"}
                </p>
                <p className="aui-num mt-1 text-[0.6875rem] text-ds-muted">
                  {formatTimestamp(health.last_error.at)}
                </p>
              </div>
            ) : (
              <p className="text-ds-muted">No delivery errors recorded.</p>
            )}
            <p className="text-ds-muted">
              Last success:{" "}
              <span className="aui-num text-ds-foreground">
                {health ? formatRelativeTime(health.last_success_at) : "-"}
              </span>
            </p>
          </CardContent>
        </Card>
      </div>

      <Card className="min-w-0 overflow-hidden">
        <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <CardTitle>Delivery queue</CardTitle>
            <CardDescription>Deliveries for this destination that need attention.</CardDescription>
          </div>
          <div className="flex flex-wrap gap-1.5" role="group" aria-label="Queue status">
            {QUEUE_FILTERS.map((option) => (
              <Button
                key={option.id}
                type="button"
                size="sm"
                variant={queueFilter === option.id ? "ink" : "secondary"}
                aria-pressed={queueFilter === option.id}
                onClick={() => setQueueFilter(option.id)}
              >
                {option.label}
              </Button>
            ))}
          </div>
        </CardHeader>
        <CardContent className="space-y-3 p-0">
          <div className="px-5">
            <ErrorAlert error={queueError} />
          </div>
          {queue === null ? (
            <p className="px-5 pb-5 text-xs text-ds-muted">Loading deliveries…</p>
          ) : queue.length === 0 ? (
            <p className="px-5 pb-5 text-xs text-ds-muted">Queue is clear for this status.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[40rem] text-left text-xs">
                <thead>
                  <tr className="border-y border-ds-line bg-ds-subtle/50 text-ds-muted">
                    <th className="py-2.5 pl-5 pr-3 font-medium">Event</th>
                    <th className="py-2.5 pr-3 font-medium">Status</th>
                    <th className="py-2.5 pr-3 text-right font-medium">Attempts</th>
                    <th className="py-2.5 pr-3 font-medium">Error</th>
                    <th className="py-2.5 pr-5 text-right font-medium">Updated</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ds-line-soft">
                  {queue.map((item) => (
                    <tr key={item.id}>
                      <td className="py-2.5 pl-5 pr-3">
                        <div className="font-medium text-ds-foreground">{item.event_name ?? "-"}</div>
                        <Link
                          href={`/destinations/${destination.id}?tab=tester&event=${encodeURIComponent(item.event_id)}`}
                          className="aui-mono text-[0.6875rem] text-ds-muted hover:text-ds-accent hover:underline"
                        >
                          {item.event_id}
                        </Link>
                      </td>
                      <td className="py-2.5 pr-3">
                        <StatusPill status={item.status} />
                      </td>
                      <td className="aui-num py-2.5 pr-3 text-right text-ds-foreground">
                        {formatCount(item.attempts)}
                      </td>
                      <td className="max-w-xs py-2.5 pr-3">
                        {item.last_error_class ? (
                          <span className="aui-mono mr-1.5 text-[0.6875rem] text-ds-danger">
                            [{item.last_error_class}]
                          </span>
                        ) : null}
                        <span className="break-words text-ds-muted">{item.last_error ?? "-"}</span>
                      </td>
                      <td className="aui-num py-2.5 pr-5 text-right text-ds-muted">
                        {formatRelativeTime(item.updated_at)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <Card className="min-w-0 overflow-hidden">
        <CardHeader>
          <CardTitle>Recent delivery log</CardTitle>
          <CardDescription>The last 50 outbound attempts for this destination.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 p-0">
          <div className="px-5">
            <ErrorAlert error={logError} />
          </div>
          {log === null ? (
            <p className="px-5 pb-5 text-xs text-ds-muted">Loading delivery log…</p>
          ) : log.length === 0 ? (
            <p className="px-5 pb-5 text-xs text-ds-muted">No delivery attempts logged yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[40rem] text-left text-xs">
                <thead>
                  <tr className="border-y border-ds-line bg-ds-subtle/50 text-ds-muted">
                    <th className="py-2.5 pl-5 pr-3 font-medium">Event ID</th>
                    <th className="py-2.5 pr-3 font-medium">Outcome</th>
                    <th className="py-2.5 pr-3 text-right font-medium">HTTP</th>
                    <th className="py-2.5 pr-3 text-right font-medium">Duration</th>
                    <th className="py-2.5 pr-3 font-medium">Error</th>
                    <th className="py-2.5 pr-5 text-right font-medium">Time</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-ds-line-soft">
                  {log.map((entry) => {
                    const httpStatus = entry.response_status ?? entry.responseStatus ?? null;
                    const duration = entry.duration_ms ?? entry.durationMs ?? null;
                    return (
                      <tr key={entry.id}>
                        <td className="aui-mono py-2.5 pl-5 pr-3 text-ds-foreground">
                          {entry.event_id ?? entry.eventId ?? "-"}
                        </td>
                        <td className="py-2.5 pr-3">
                          <StatusPill status={entry.outcome} />
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">
                          {httpStatus ?? "-"}
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">
                          {duration !== null ? `${formatCount(duration)} ms` : "-"}
                        </td>
                        <td className="max-w-xs break-words py-2.5 pr-3 text-ds-muted">
                          {entry.error ?? "-"}
                        </td>
                        <td className="aui-num py-2.5 pr-5 text-right text-ds-muted">
                          {formatTimestamp(entry.created_at ?? entry.createdAt ?? null)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>

      <DestinationReplayDrawer
        destination={destination}
        open={replayOpen}
        onOpenChange={setReplayOpen}
        onReplayed={refresh}
      />
    </div>
  );
}

/* ── Page ── */

type LoadState =
  | { readonly kind: "loading" }
  | { readonly kind: "missing" }
  | { readonly kind: "error"; readonly error: StudioErrorView }
  | { readonly kind: "ready"; readonly destination: DestinationRecord };

function DestinationWorkspace() {
  const { id } = useParams<{ id: string }>();
  const router = useRouter();
  const searchParams = useSearchParams();
  const tab = parseTab(searchParams.get("tab"));
  const initialEventId = searchParams.get("event");
  const { overview, fetchJson, canWrite, refreshOverview } = useStudio();

  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [catalog, setCatalog] = useState<readonly DestinationCatalogItem[] | null>(null);
  const [sources, setSources] = useState<readonly SourceRecord[]>([]);
  const [moneyItem, setMoneyItem] = useState<MoneyDestinationItem | null>(null);
  const [savedNotice, setSavedNotice] = useState<{
    readonly card: "general" | "config" | "sources" | "routing" | "field_mapper";
    readonly text: string;
  } | null>(null);

  const loadMoney = useCallback(async () => {
    try {
      const data = await fetchJson<MoneyDestinationsResponse>("/api/studio/destination-money");
      setMoneyItem(data.destinations?.find((d) => d.id === id) ?? null);
    } catch {
      // The money card only shows for destinations the endpoint lists. A failure hides it.
      setMoneyItem(null);
    }
  }, [fetchJson, id]);

  const loadDestination = useCallback(async () => {
    try {
      const list = await fetchJson<readonly DestinationRecord[]>("/api/studio/destinations");
      const found = (Array.isArray(list) ? list : []).find((d) => d.id === id);
      setState(found ? { kind: "ready", destination: found } : { kind: "missing" });
    } catch (err) {
      setState({ kind: "error", error: describeStudioError(err, "Failed to load the destination.") });
    }
  }, [fetchJson, id]);

  useEffect(() => {
    void loadDestination();
    void loadMoney();
  }, [loadDestination, loadMoney]);

  useEffect(() => {
    void fetchJson<DestinationCatalogResponse>("/api/studio/catalog")
      .then((data) => setCatalog(data.destinations ?? []))
      // Without the catalog the config falls back to the raw JSON editor.
      .catch(() => setCatalog([]));
    void fetchJson<readonly SourceRecord[]>("/api/studio/sources")
      .then((data) => setSources(Array.isArray(data) ? data : []))
      .catch(() => setSources([]));
  }, [fetchJson]);

  const destinationType = state.kind === "ready" ? state.destination.type : null;
  const catalogItem = useMemo(
    () => catalog?.find((d) => d.type === destinationType) ?? null,
    [catalog, destinationType],
  );

  const onSavedCard = useCallback(
    (card: "general" | "config" | "sources" | "routing" | "field_mapper") => (next: DestinationRecord) => {
      setSavedNotice({ card, text: `Saved ${formatTimestamp(next.updated_at)}.` });
      setState({ kind: "ready", destination: next });
      void loadMoney();
      void refreshOverview();
    },
    [loadMoney, refreshOverview],
  );

  const onMoneyApplied = useCallback(() => {
    void loadDestination();
    void loadMoney();
  }, [loadDestination, loadMoney]);

  const setTab = (next: string) => {
    const params = new URLSearchParams(searchParams.toString());
    params.set("tab", parseTab(next));
    if (next !== "tester") params.delete("event");
    router.replace(`/destinations/${encodeURIComponent(id)}?${params.toString()}`, { scroll: false });
  };

  if (state.kind === "loading") {
    return (
      <div className="h-64 rounded-ds-md border border-ds-line bg-ds-card p-6 text-xs text-ds-muted">
        Loading destination…
      </div>
    );
  }
  if (state.kind === "missing" || state.kind === "error") {
    return (
      <div className="min-w-0 space-y-4">
        {state.kind === "error" ? <ErrorAlert error={state.error} /> : null}
        <EmptyState
          title={state.kind === "missing" ? "Destination not found" : "Destination unavailable"}
          description="It may have been removed, or it belongs to another workspace."
          primaryLabel="Back to destinations"
          primaryHref="/destinations"
        />
      </div>
    );
  }

  const destination = state.destination;
  const summary = overview?.destinations_summary.find((d) => d.id === destination.id) ?? null;
  const breaker = summary?.breaker_state ?? null;
  const sourceNameMap = new Map(sources.map((s) => [s.id, humanizeSourceName(s.name, s.kind)] as const));
  const rawSourceIds = destination.event_filter["source_ids"];
  const receivingFromLabel =
    Array.isArray(rawSourceIds) && rawSourceIds.length > 0
      ? rawSourceIds
          .slice(0, 2)
          .map((sid) => sourceNameMap.get(String(sid)) ?? String(sid).slice(0, 8))
          .join(", ") + (rawSourceIds.length > 2 ? ` +${rawSourceIds.length - 2}` : "")
      : "all workspace sources";
  // Remount the settings forms after each save so their drafts start from the saved record.
  const formKey = destination.updated_at;

  return (
    <div className="flex min-w-0 flex-col gap-5">
      <div className="min-w-0 space-y-2">
        <nav aria-label="Breadcrumb" className="flex min-w-0 flex-wrap items-center gap-1 text-xs text-ds-muted">
          <Link href="/destinations" className="hover:text-ds-foreground hover:underline">
            Destinations
          </Link>
          <ChevronRight className="size-3 shrink-0" aria-hidden="true" />
          <span className="text-ds-muted">{catalogItem?.label ?? humanizeDestinationType(destination.type)}</span>
          <ChevronRight className="size-3 shrink-0" aria-hidden="true" />
          <span className="truncate font-medium text-ds-foreground">{destination.name}</span>
        </nav>
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
          <div className="min-w-0">
            <h1 className="truncate text-xl font-semibold text-ds-foreground">{destination.name}</h1>
            <p className="text-xs text-ds-muted">
              receiving from <span className="font-medium text-ds-foreground">{receivingFromLabel}</span> ·{" "}
              <span className="aui-mono">{destination.id}</span>
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <StatusPill
              status={destination.enabled ? "active" : "disabled"}
              label={destination.enabled ? "Enabled" : "Disabled"}
            />
            {destination.test_mode ? <Badge tone="warn">Test mode</Badge> : null}
            {destination.paused_reason ? <StatusPill status="paused" label="Paused" /> : null}
            {destination.needs_reauth ? <StatusPill status="reauth" label="Needs reauth" /> : null}
            {breaker && breaker !== "closed" ? (
              <StatusPill status={breaker} label={`Breaker ${breaker.replaceAll("_", " ")}`} />
            ) : null}
            {catalogItem ? (
              <ConsentPill scope={effectiveConsent(catalogItem.category, destination.consent_category)} />
            ) : null}
          </div>
        </div>
        {destination.paused_reason ? (
          <p className="rounded-ds-sm border border-ds-warning/40 bg-ds-warning-soft px-3 py-2 text-xs text-ds-warning">
            Paused: {destination.paused_reason}
          </p>
        ) : null}
        {!canWrite ? <ReadOnlyHint /> : null}
      </div>

      <Tabs value={tab} onValueChange={setTab} className="flex min-w-0 flex-col gap-5">
        <div className="min-w-0 overflow-x-auto">
          <TabsList>
            {TABS.map((t) => (
              <TabsTrigger key={t.id} value={t.id}>
                {t.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </div>

        <TabsContent value="settings" className="m-0 max-w-6xl min-w-0 space-y-5">
          <div className="grid min-w-0 gap-5 xl:grid-cols-2">
            <GeneralCard
              key={`general-${formKey}`}
              destination={destination}
              catalogItem={catalogItem}
              canWrite={canWrite}
              onSaved={onSavedCard("general")}
              initialNotice={savedNotice?.card === "general" ? savedNotice.text : null}
            />
            <ConfigCard
              key={`config-${formKey}-${catalogItem ? "typed" : "raw"}`}
              destination={destination}
              catalogItem={catalogItem}
              canWrite={canWrite}
              onSaved={onSavedCard("config")}
              initialNotice={savedNotice?.card === "config" ? savedNotice.text : null}
            />
          </div>
          {moneyItem ? (
            <MoneyCard
              destination={destination}
              moneyItem={moneyItem}
              canWrite={canWrite}
              onApplied={onMoneyApplied}
            />
          ) : null}
        </TabsContent>

        <TabsContent value="mappings" className="m-0 min-w-0 space-y-5">
          <div className="grid min-w-0 gap-5 xl:grid-cols-2">
            <SourcesCard
              key={`sources-${formKey}`}
              destination={destination}
              sources={sources}
              canWrite={canWrite}
              onSaved={onSavedCard("sources")}
              initialNotice={savedNotice?.card === "sources" ? savedNotice.text : null}
            />
            <RoutingCard
              key={`routing-${formKey}`}
              destination={destination}
              canWrite={canWrite}
              onSaved={onSavedCard("routing")}
              initialNotice={savedNotice?.card === "routing" ? savedNotice.text : null}
            />
          </div>
          <DestinationFieldMapper
            key={`field-mapper-${formKey}`}
            destination={destination}
            canWrite={canWrite}
            onSaved={onSavedCard("field_mapper")}
            initialNotice={savedNotice?.card === "field_mapper" ? savedNotice.text : null}
          />
          {catalogItem && catalogItem.actions.length > 0 ? <ActionsCard item={catalogItem} /> : null}
        </TabsContent>

        <TabsContent value="tester" className="m-0 min-w-0">
          <DestinationEventTester
            destination={destination}
            sources={sources}
            canWrite={canWrite}
            initialEventId={initialEventId}
          />
        </TabsContent>

        <TabsContent value="delivery" className="m-0 min-w-0">
          <DeliveryTab destination={destination} canWrite={canWrite} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

export default function DestinationWorkspacePage() {
  return (
    <Suspense
      fallback={
        <div className="h-64 rounded-ds-md border border-ds-line bg-ds-card p-6 text-xs text-ds-muted">
          Loading destination…
        </div>
      }
    >
      <DestinationWorkspace />
    </Suspense>
  );
}
