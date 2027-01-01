"use client";

import { LoadingList } from "../../../components/LoadingList.tsx";
import { DraftGuard, type DraftRef } from "../../../components/DraftGuard.tsx";
import {
  type FormEvent,
  type ReactNode,
  createContext,
  useContext,
  Suspense,
  useRef,
  useCallback,
  useEffect,
  useMemo,
  useState,
} from "react";
import { PageActions } from "@archwayai/ui/frame";
import Link from "next/link";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { AlertTriangle, ChevronLeft, LockKeyhole, Search, ShieldAlert } from "lucide-react";
import {
  Textarea,
  type UnsavedChangesHandle,
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Checkbox,
  EmptyState,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
  Input,
  FilterChips,
  MetricStrip,
  Facts,
  Disclosure,
  DataTable,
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
  CONSENT_OVERRIDE_OPTIONS,
  READ_ONLY_HINT,
  ReadOnlyHint,
  SourceScopePicker,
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
import { DestinationFieldMapper, useFieldMappings } from "../../../components/DestinationFieldMapper.tsx";
import { DestinationReplayDrawer } from "../../../components/DestinationReplayDrawer.tsx";
import { SparklineChart, type SparklinePoint } from "../../../components/SparklineChart.tsx";
import { ConsentPill, StatusPill } from "../../../components/StatusPill.tsx";
import { useStudio } from "../../../components/StudioProvider.tsx";
import { currentLog, readDeliveryLog, type DeliveryLog } from "../../../lib/delivery-log.ts";
import { currentQueue, queueLimitNotice, queueRows, type QueueSelection } from "../../../lib/delivery-queue.ts";
import {
  buildAstFromTriggerRows,
  computeDeliveryFunnel,
  hydrateVisualTriggerFromAst,
  type VisualTriggerRow,
} from "../../../lib/studio-ui-helpers.ts";
import {
  eventLabel,
  formatCount,
  formatElapsed,
  formatRate,
  formatRelativeTime,
  formatTimestamp,
  humanizeSourceName,
  humanizeConsentScope,
} from "../../../lib/format.ts";
import type {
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
  { id: "delivery", label: "Delivery" },
  { id: "mappings", label: "Fields and filters" },
  { id: "tester", label: "Test" },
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

function usePatchDestination(
  destination: DestinationRecord,
  onSaved: (next: DestinationRecord) => void,
  initialNotice: string | null = null,
) {
  const { mutateJson } = useStudio();
  const pending = useRef(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<StudioErrorView | null>(null);
  const [notice, setNotice] = useState<string | null>(initialNotice);
  const patch = useCallback(
    async (body: UpdateDestinationPayload) => {
      if (pending.current) return;
      if (Object.keys(body).length === 0) {
        setError(null);
        setNotice("No changes to save.");
        return;
      }
      pending.current = true;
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
        pending.current = false;
        setSaving(false);
      }
    },
    [destination.id, destination.updated_at, mutateJson, onSaved],
  );
  return { patch, saving, error, notice };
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
    ...(p.credential_ref !== (d.credential_ref ?? null) ? { credential_ref: p.credential_ref } : {}),
    ...(p.consent_category !== (d.consent_category ?? null) ? { consent_category: p.consent_category } : {}),
    ...(p.retry_window_hours !== d.retry_window_hours ? { retry_window_hours: p.retry_window_hours } : {}),
  };
}

// The independently saved settings share one navigation prompt.
const SettingsChanges = createContext<(section: string, dirty: boolean) => void>(() => {});
function useSettingsChanges(section: string, dirty: boolean) {
  const report = useContext(SettingsChanges);
  useEffect(() => {
    report(section, dirty);
    return () => report(section, false);
  }, [report, section, dirty]);
}

function SettingRow({ label, htmlFor, description, children }: {
  readonly label: string;
  readonly htmlFor?: string;
  readonly description?: string;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-wrap items-center justify-between gap-3 px-4 py-3.5">
      <div className="min-w-0 flex-1 basis-36">
        {htmlFor ? <Label className="text-sm font-medium" htmlFor={htmlFor}>{label}</Label> : <p className="text-sm font-medium">{label}</p>}
        {description && <p className="text-[13px] text-ds-muted">{description}</p>}
      </div>
      {children}
    </div>
  );
}

function DestinationSettings({ destination, catalogItem, sources, moneyItem, canWrite, onSaved, onMoneyApplied, initialNotice }: {
  readonly destination: DestinationRecord;
  readonly catalogItem: DestinationCatalogItem | null;
  readonly sources: readonly SourceRecord[];
  readonly moneyItem: MoneyDestinationItem | "unsupported" | "unavailable" | null;
  readonly canWrite: boolean;
  readonly onSaved: (next: DestinationRecord) => void;
  readonly onMoneyApplied: () => void;
  readonly initialNotice: string | null;
}) {
  const [general, setGeneral] = useState(() => generalDraftOf(destination));
  const [scope, setScope] = useState(() => sourceScopeOf(destination.event_filter));
  const [errors, setErrors] = useState<Readonly<Record<string, string>>>({});
  const [sourceError, setSourceError] = useState(false);
  const fields = useMemo(() => parseConfigFields(catalogItem?.config_schema ?? {}), [catalogItem]);
  const current = useMemo(() => withoutMoney(destination.config), [destination.config]);
  const [config, setConfig] = useState<ConfigDraft>(() => draftFromConfig(fields, current, false));
  const [fieldErrors, setFieldErrors] = useState<Readonly<Record<string, string>>>({});
  const [discardConfig, setDiscardConfig] = useState(false);
  const [editingConfig, setEditingConfig] = useState(false);
  const [rawMode, setRawMode] = useState(fields.length === 0);
  const [rawText, setRawText] = useState(() => JSON.stringify(current, null, 2));
  const [rawError, setRawError] = useState<string | null>(null);
  const developers = useRef<HTMLDetailsElement>(null);
  const readyCatalog = useRef(catalogItem);
  useEffect(() => {
    if (readyCatalog.current || !catalogItem) return;
    readyCatalog.current = catalogItem;
    if (rawText !== JSON.stringify(current, null, 2)) return;
    setConfig(draftFromConfig(fields, current, false));
    setRawMode(fields.length === 0);
  }, [catalogItem, current, fields, rawText]);
  const { patch, saving, error, notice } = usePatchDestination(destination, (next) => {
    if (editingConfig) setEditingConfig(false);
    else {
      setGeneral(generalDraftOf(next));
      setScope(sourceScopeOf(next.event_filter));
    }
    const nextConfig = withoutMoney(next.config);
    setConfig(draftFromConfig(fields, nextConfig, false));
    setRawText(JSON.stringify(nextConfig, null, 2));
    onSaved(next);
  }, initialNotice);
  const disabled = !canWrite || saving;
  const previousFilter = filterModelOf(destination.event_filter);
  const sourceIds = sourceIdsOf(scope);
  const scopeChanged = stableStringify(sourceIds?.toSorted() ?? null) !==
    stableStringify(previousFilter.sourceIds?.toSorted() ?? null);
  const rawBase = parseRawConfig(rawText);
  const preserved = rawBase.ok ? rawBase.config : current;
  const configChanged = rawMode ? rawText !== JSON.stringify(current, null, 2) :
    stableStringify(preserved) !== stableStringify(current) || stableStringify(config) !== stableStringify(draftFromConfig(fields, current, false));
  useSettingsChanges("settings", scopeChanged || configChanged ||
    stableStringify(general) !== stableStringify(generalDraftOf(destination)));

  function toggleSource(sourceId: string, included: boolean) {
    const selected = new Set(sourceIds ?? sources.map((source) => source.id));
    if (included) selected.add(sourceId);
    else selected.delete(sourceId);
    setScope({ mode: "selected", ids: selected });
    setSourceError(false);
  }

  function toggleRaw(next: boolean) {
    if (next) {
      const built = buildConfigFromDraft(fields, config, preserved);
      setFieldErrors(built.ok ? {} : built.errors);
      if (!built.ok) return;
      setRawText(JSON.stringify(built.config, null, 2));
    } else {
      const parsed = parseRawConfig(rawText);
      setRawError(parsed.ok ? null : parsed.message);
      if (!parsed.ok) return;
      setConfig(draftFromConfig(fields, parsed.config, false));
    }
    setRawMode(next);
  }

  function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    const checked = validateGeneral(general);
    setErrors(checked.ok ? {} : checked.errors);
    const noSources = sourceIds?.length === 0;
    setSourceError(noSources);
    if (!checked.ok || noSources) {
      if (!checked.ok && developers.current) developers.current.open = true;
      return;
    }
    void patch({
      ...generalChanges(checked.payload, destination),
      ...(scopeChanged ? { event_filter: filterPayloadOf({ ...previousFilter, sourceIds }) } : {}),
    });
  }

  function renderConfigFields(json: boolean) {
    const visible = fields.filter(field => (field.kind === "json") === json);
    if (!visible.length) return null;
    return <ConfigFieldsEditor fields={visible} draft={config} errors={fieldErrors} disabled={disabled}
      onChange={(key, value) => {
        setConfig(previous => ({ ...previous, [key]: value }));
        setFieldErrors({});
      }} />;
  }

  function saveConfig() {
    if (disabled) return;
    const built = rawMode ? parseRawConfig(rawText) : buildConfigFromDraft(fields, config, preserved);
    if (!built.ok) {
      if ("message" in built) setRawError(built.message);
      else setFieldErrors(built.errors);
      return;
    }
    if (destination.type === "tiktok" && !/^[A-Za-z0-9_-]{4,64}$/.test(String(built.config["pixelCode"] ?? ""))) {
      const message = "Use 4 to 64 letters, digits, underscores or hyphens.";
      if (rawMode) setRawError(message);
      else setFieldErrors({ pixelCode: message });
      return;
    }
    if (stableStringify(built.config) === stableStringify(current)) cancelConfig(true);
    else void patch({ config: built.config });
  }

  function cancelConfig(force = false) {
    if (saving) return;
    if (!force && configChanged) {
      setDiscardConfig(true);
      return;
    }
    setDiscardConfig(false);
    setConfig(draftFromConfig(fields, current, false));
    setRawText(JSON.stringify(current, null, 2));
    setRawMode(fields.length === 0);
    setRawError(null);
    setFieldErrors({});
    setEditingConfig(false);
  }

  return (
    <>
      <PageActions title={destination.name} back={{ label: "Destinations", href: "/destinations" }}>
        <Button type="submit" form="destination-settings" variant="primary" size="sm" disabled={disabled}>
          {saving ? "Saving…" : "Save"}
        </Button>
      </PageActions>
      {notice && <p role="status" className="text-sm text-ds-muted">{notice}</p>}
      <ErrorAlert error={error} />
      {(Object.values(errors).length > 0 || (!editingConfig && (Object.values(fieldErrors).length > 0 || rawError))) &&
        <p role="alert" className="text-sm text-ds-danger">
          {Object.values(errors).join(" ")} {Object.values(fieldErrors).join(" ")} {rawError}
        </p>}
      <form id="destination-settings" className="grid min-w-0 items-start gap-5 lg:grid-cols-[2fr_1fr]" onSubmit={save}>
        <div className="divide-y divide-ds-line rounded-ds-md border border-ds-line bg-ds-card">
          <SettingRow label="Send live events" htmlFor="settings-enabled" description="Turn off to stop routing events here.">
            <Switch id="settings-enabled" checked={general.enabled} disabled={disabled}
              onCheckedChange={(enabled) => setGeneral({ ...general, enabled })} />
          </SettingRow>
          <SettingRow label="Test mode" htmlFor="settings-test" description={`${destination.name} may still receive test events.`}>
            <Switch id="settings-test" checked={general.testMode} disabled={disabled}
              onCheckedChange={(testMode) => setGeneral({ ...general, testMode })} />
          </SettingRow>
          <SettingRow label="Connected account" description={destination.credential_ref ? "Account configured" : "No account configured"}>
            <Button type="button" variant="secondary" size="sm" disabled={disabled} onClick={() => {
              if (developers.current) {
                developers.current.open = true;
                developers.current.querySelector<HTMLInputElement>("#settings-credential")?.focus();
              }
            }}>Change</Button>
          </SettingRow>
          <SettingRow label="Consent it needs" htmlFor="settings-consent" description="The stricter of this and the usual rule applies.">
            <SelectField id="settings-consent" className="w-auto max-w-full" triggerClassName="text-[13px] font-medium" value={general.consent} disabled={disabled}
              onValueChange={(value) => setGeneral({ ...general, consent: consentOverrideOf(value) })}
              options={CONSENT_OVERRIDE_OPTIONS.map((option) => option.value === "default" ? { ...option, label: "Usual rule" } : option)} />
          </SettingRow>
          <SettingRow label="Keep trying for" htmlFor="settings-retry" description="1 to 336 hours. Then the event is marked failed.">
            <div className="relative w-[120px]">
              <Input id="settings-retry" className="w-full pr-14" type="number" min={1} max={336}
                value={general.retryHours} disabled={disabled}
                onChange={(event) => setGeneral({ ...general, retryHours: event.target.value })} />
              <span className="pointer-events-none absolute inset-y-0 right-3 flex items-center text-sm text-ds-muted">hours</span>
            </div>
          </SettingRow>
        </div>
        <div className="grid min-w-0 gap-5">
          <Card>
            <CardHeader><CardTitle>Gets data from</CardTitle></CardHeader>
            <CardContent className="grid gap-2">
              {scope.mode === "all" && <p className="text-sm text-ds-muted">All sources, including new ones.</p>}
              {!sources.length && <p className="text-sm text-ds-muted">No source names are available.</p>}
              {sources.map((source) => (
                <label key={source.id} className="flex min-w-0 items-center gap-2 text-sm">
                  <Checkbox checked={scope.mode === "all" || scope.ids.has(source.id)} disabled={disabled}
                    onCheckedChange={(value) => toggleSource(source.id, value === true)} />
                  <span className="min-w-0 break-words">
                    {humanizeSourceName(source.name, source.kind)}
                  </span>
                </label>
              ))}
              {scope.mode === "selected" && <button type="button"
                className="justify-self-start text-[13px] font-medium text-ds-muted hover:underline disabled:opacity-50" disabled={disabled}
                onClick={() => { setScope({ mode: "all" }); setSourceError(false); }}>Use all sources</button>}
              {sourceError && <p role="alert" className="text-sm text-ds-danger">Select at least one source or choose all sources.</p>}
            </CardContent>
          </Card>
          {moneyItem === "unsupported" ? <OriginalAmounts name={destination.name} /> : moneyItem === "unavailable" ? (
            <p role="alert">Could not load purchase amounts. Refresh to try again.</p>
          ) : moneyItem && <MoneyCard destination={destination} moneyItem={moneyItem} canWrite={canWrite && !saving} onApplied={onMoneyApplied} />}
          <Disclosure ref={developers} summary="For developers" openOnError>
            <div className="grid gap-3">
              <Button type="button" variant="secondary" size="sm" disabled={disabled} onClick={() => setEditingConfig(true)}>Edit config</Button>
              <p className="break-all text-xs text-ds-muted">Destination ID {destination.id}</p>
              <Label htmlFor="settings-name">Destination name</Label>
              <Input id="settings-name" value={general.name} maxLength={128} disabled={disabled}
                onChange={(event) => setGeneral({ ...general, name: event.target.value })} />
              <Label htmlFor="settings-credential">Credential reference</Label>
              <Input id="settings-credential" value={general.credentialRef} disabled={disabled}
                onChange={(event) => setGeneral({ ...general, credentialRef: event.target.value })} />
              {catalogItem?.credential_keys.length ? <p className="break-all text-xs text-ds-muted">
                Required credential fields {catalogItem.credential_keys.join(", ")}
              </p> : null}
            </div>
          </Disclosure>
        </div>
      </form>
      <Dialog open={editingConfig} onOpenChange={(open) => { if (!open) cancelConfig(); }}>
        <DialogContent className="max-w-[640px]">
          <DialogHeader>
            <DialogTitle>Configure {destination.name}</DialogTitle>
            <DialogDescription>Check the settings before saving.</DialogDescription>
          </DialogHeader>
          {!rawMode && renderConfigFields(false)}
          <Disclosure summary="For developers" openOnError open={rawMode || fields.some(field => field.kind === "json" && !!fieldErrors[field.key]) || undefined}>
            {!rawMode && renderConfigFields(true)}
            {fields.length > 0 && <label className="flex items-center gap-2 text-sm">
              <Switch checked={rawMode} disabled={disabled} onCheckedChange={toggleRaw} />
              Edit raw config JSON
            </label>}
            {rawMode && <Textarea rows={8} spellCheck={false} value={rawText} disabled={disabled}
              aria-label="Raw config JSON" aria-invalid={!!rawError} onChange={(event) => {
                setRawText(event.target.value);
                const parsed = parseRawConfig(event.target.value);
                setRawError(parsed.ok ? null : parsed.message);
              }} />}
            {rawError && <p role="alert" className="text-sm text-ds-danger">{rawError}</p>}
          </Disclosure>
          <ErrorAlert error={error} />
          <DialogFooter>
            <Button variant="secondary" disabled={saving} onClick={() => cancelConfig()}>Cancel</Button>
            <Button variant="primary" disabled={disabled || !configChanged} onClick={saveConfig}>{saving ? "Saving…" : "Save"}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <Dialog open={discardConfig} onOpenChange={setDiscardConfig}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Discard configuration changes?</DialogTitle>
            <DialogDescription>Your changes to this configuration have not been saved.</DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="secondary" onClick={() => setDiscardConfig(false)}>Stay</Button>
            <Button variant="danger" onClick={() => cancelConfig(true)}>Discard</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}

const PURCHASE_MONEY_OPTIONS = [
  { value: "legacy", label: "Original event value" },
  { value: "revenue", label: "Goods after discounts" },
  { value: "order_total", label: "Order total, including tax and shipping" },
] as const;

const REFUND_MONEY_OPTIONS = [
  { value: "legacy", label: "Original event value" },
  { value: "refund", label: "Each refund" },
] as const;

function moneyOptions(base: readonly { readonly value: string; readonly label: string }[], current: string) {
  return base.some((o) => o.value === current) ? base : [...base, { value: current, label: current }];
}

type MoneyState =
  | { readonly phase: "idle" }
  | { readonly phase: "previewing" }
  | { readonly phase: "expired"; readonly preview: MoneyPreviewApplyResponse }
  | { readonly phase: "previewed"; readonly preview: MoneyPreviewApplyResponse }
  | { readonly phase: "applying"; readonly preview: MoneyPreviewApplyResponse }
  | { readonly phase: "applied"; readonly result: MoneyPreviewApplyResponse };

function OriginalAmounts({ name }: { readonly name: string }) {
  const params = useSearchParams();
  const [open, setOpen] = useState(params.get("amounts") === "review");
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild><Button type="button" variant="secondary">Review amounts</Button></DialogTrigger>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Purchase amount</DialogTitle>
          <DialogDescription>{name} uses the order’s original amount.</DialogDescription>
        </DialogHeader>
        <p className="rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm"><AlertTriangle aria-hidden className="mr-2 inline-block size-4 align-text-bottom text-ds-warning" /> Separate purchase and refund amounts are unavailable.</p>
        <DialogFooter><Link href="/destinations" className="rounded-ds-sm border border-ds-line bg-ds-card px-3 py-1.5 text-[13px] font-medium">Back to Destinations</Link></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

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
  const params = useSearchParams();
  const [open, setOpen] = useState(params.get("amounts") === "review");
  const pending = useRef(false);
  const [state, setState] = useState<MoneyState>({ phase: "idle" });
  const [error, setError] = useState<StudioErrorView | null>(null);

  const path = `/api/studio/destinations/${encodeURIComponent(destination.id)}/money`;
  const changed = draft.purchase !== moneyItem.money.purchase || draft.refund !== moneyItem.money.refund;

  useSettingsChanges("money", changed);
  const edit = (next: MoneyMapping) => {
    setDraft(next);
    setState({ phase: "idle" });
    setError(null);
  };

  function toggleReview(next: boolean) {
    if (pending.current) return;
    setOpen(next);
    if (!next) edit(moneyItem.money);
  }

  const preview = async () => {
    if (!canWrite || !changed || pending.current) return;
    pending.current = true;
    setState({ phase: "previewing" });
    setError(null);
    try {
      const body: MoneyPreviewApplyPayload = { money: draft };
      const result = await mutateJson<MoneyPreviewApplyResponse>(path, { method: "POST", body });
      if (result.destination_id !== destination.id) throw new Error("The preview is for a different destination.");
      setState({ phase: "previewed", preview: result });
    } catch (err) {
      setState({ phase: "idle" });
      setError(describeStudioError(err, "Preview failed."));
    } finally {
      pending.current = false;
    }
  };

  const apply = async () => {
    if (!canWrite || state.phase !== "previewed" || state.preview.unsettled !== 0 || pending.current) return;
    pending.current = true;
    const previewed = state.preview;
    setState({ phase: "applying", preview: previewed });
    setError(null);
    try {
      const body: MoneyPreviewApplyPayload = { money: previewed.after, revision: previewed.revision };
      const result = await mutateJson<MoneyPreviewApplyResponse>(path, { method: "POST", body });
      if (!result.applied || result.destination_id !== destination.id) {
        throw new Error("Connections could not confirm the change. Refresh before you try again.");
      }
      setState({ phase: "applied", result });
      onApplied();
    } catch (err) {
      setState({ phase: "expired", preview: previewed });
      const failure = describeStudioError(err, "Apply failed.");
      setError({
        ...failure,
        message: failure.code === "stale_preview" ? "The preview expired. Preview the impact again." :
          failure.code === "unsettled_deliveries" || failure.code === "ingest_in_progress"
            ? "Wait for the delivery queue to settle, then preview the impact again."
            : failure.message,
      });
    } finally {
      pending.current = false;
    }
  };

  const shown = state.phase === "previewed" || state.phase === "applying" || state.phase === "expired" ? state.preview : state.phase === "applied" ? state.result : null;
  const canApply = canWrite && state.phase === "previewed" && state.preview.unsettled === 0;

  const working = state.phase === "previewing" || state.phase === "applying";
  return (
    <Dialog open={open} onOpenChange={toggleReview}>
      <Card>
        <CardHeader><CardTitle>Purchase amount</CardTitle></CardHeader>
        <CardContent>
          <DialogTrigger asChild>
            <Button variant="secondary" size="sm" className="w-full">Review amounts</Button>
          </DialogTrigger>
        </CardContent>
      </Card>
      <DialogContent className="max-w-[35rem]">
        <DialogHeader>
          <DialogTitle>Change the purchase amount</DialogTitle>
          <DialogDescription>Check the preview before applying. The change applies to future deliveries.</DialogDescription>
        </DialogHeader>
        <div className="grid min-w-0 gap-4">
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            <div className="grid gap-1.5">
              <Label htmlFor="money-purchase">Purchase amount</Label>
              <SelectField id="money-purchase" value={draft.purchase} disabled={!canWrite || working}
                onValueChange={(purchase) => edit({ ...draft, purchase })}
                options={moneyOptions(PURCHASE_MONEY_OPTIONS, draft.purchase)} />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="money-refund">Refund amount</Label>
              <SelectField id="money-refund" value={draft.refund} disabled={!canWrite || working}
                onValueChange={(refund) => edit({ ...draft, refund })}
                options={moneyOptions(REFUND_MONEY_OPTIONS, draft.refund)} />
            </div>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <p className="text-[13px] text-ds-muted">Sample of up to 100 recent money events</p>
            <Button variant="secondary" size="sm" disabled={!canWrite || !changed || working}
              onClick={() => void preview()}>{state.phase === "previewing" ? "Previewing…" : "Preview impact"}</Button>
          </div>
          {shown && shown.unsettled === 0 && (
            <>
              <div className="overflow-hidden rounded-ds-md border border-ds-line">
                <table aria-label="Amount changes" className="w-full table-fixed text-right text-sm [&_tr]:border-b [&_tr]:border-ds-line [&_td]:p-3 [&_th]:p-3 [&_th]:font-normal">
                  <thead className="text-xs text-ds-dim"><tr><th className="text-left">Sample event</th><th>Before</th><th>After</th></tr></thead>
                  <tbody>{(["purchase", "refund"] as const).map((kind) => {
                    const options = kind === "purchase" ? PURCHASE_MONEY_OPTIONS : REFUND_MONEY_OPTIONS;
                    const label = (value: string) => options.find((option) => option.value === value)?.label ?? value;
                    return <tr key={kind}><th className="text-left">{eventLabel(kind)}</th>
                      <td>{label(shown.before[kind])}</td><td>{label(shown.after[kind])}</td></tr>;
                  })}</tbody>
                </table>
                <p className="px-3 py-2 text-[13px] text-ds-muted">{formatCount(shown.sample.examined)} examined · {formatCount(shown.sample.changed)} changed · {formatCount(shown.sample.unchanged)} unchanged · {formatCount(shown.sample.missing)} missing amount</p>
              </div>
            </>
          )}
          {shown && shown.unsettled > 0 && <p role="alert" className="rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm">
            <AlertTriangle aria-hidden className="mr-2 inline-block size-4 align-text-bottom text-ds-warning" /> {formatCount(shown.unsettled)} deliveries are still waiting. Preview again when the queue settles.
          </p>}
          {state.phase === "applied" && <p role="status"><Badge tone="ok">Purchase amount settings saved</Badge></p>}
          {error?.code === "stale_preview" ? <p role="alert" className="rounded-ds-md border border-ds-line bg-ds-subtle p-3 text-sm"><AlertTriangle aria-hidden className="mr-2 inline-block size-4 align-text-bottom text-ds-warning" /> The preview expired. Preview again before applying.</p> : <ErrorAlert error={error} />}
        </div>
        <DialogFooter>
          <Button variant="secondary" size="sm" disabled={working} onClick={() => toggleReview(false)}>
            {state.phase === "applied" ? "Done" : "Cancel"}
          </Button>
          {state.phase !== "applied" && <Button variant="primary" size="sm" disabled={!canApply} onClick={() => void apply()}>
            {state.phase === "applying" ? "Applying…" : "Apply change"}
          </Button>}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ── Fields and filters tab ── */

interface FilterModel {
  readonly sourceIds: readonly string[] | null;
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  readonly when: unknown;
}

const stringList = (value: unknown): readonly string[] => (Array.isArray(value) ? value.map(String) : []);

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
  return [
    ...new Set(
      text
        .split(/[\n,]/)
        .map((s) => s.trim())
        .filter(Boolean),
    ),
  ];
}

type WhenParse =
  { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly message: string };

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

function conditionPreset(row: VisualTriggerRow) {
  if (row.fieldType === "consent_scope" && row.op === "eq" && row.value === "marketing") return "marketing";
  if (row.fieldType === "property" && row.fieldKey === "order_total_minor" && row.op === "gt") return "total";
  return null;
}

function MappingEditor({
  destination,
  setBaseline,
  saved,
  sources,
  canWrite,
  onSaved,
  guard,
  developerDetails,
  actionNames,
  testDetails,
  onTest,
  onRefresh,
  reset,
}: {
  saved: boolean;
  setBaseline: (record: DestinationRecord) => void;
  destination: DestinationRecord;
  sources: readonly SourceRecord[];
  canWrite: boolean;
  onSaved: (next: DestinationRecord) => void;
  guard: DraftRef;
  developerDetails: ReactNode;
  actionNames: readonly string[];
  testDetails: (node: HTMLDivElement | null) => void;
  onTest: () => void;
  onRefresh: () => void;
  reset: () => void;
}) {
  const fields = useFieldMappings(destination);
  const { mutateJson } = useStudio();
  const [scope, setScope] = useState<SourceScope>(() => sourceScopeOf(destination.event_filter));
  const [error, setError] = useState<StudioErrorView | null>(null);
  const [saving, setSaving] = useState(false);
  const initial = useMemo(() => filterModelOf(destination.event_filter), [destination.event_filter]);
  const hydrated = useMemo(() => hydrateVisualTriggerFromAst(initial.when), [initial.when]);
  const [includeText, setIncludeText] = useState(() => initial.include.join(", "));
  const [excludeText, setExcludeText] = useState(() => initial.exclude.join(", "));
  const [whenInput, setWhenInput] = useState(() => whenText(initial.when));
  const [combinator, setCombinator] = useState<"and" | "or">(() =>
    hydrated.kind === "hydrated" ? hydrated.combinator : "and",
  );
  const [triggerRows, setTriggerRows] = useState<readonly VisualTriggerRow[]>(() =>
    hydrated.kind === "hydrated" ? hydrated.rows : [],
  );
  const sourceIds = sourceIdsOf(scope);
  const transform = fields.hydrated.kind === "complex" ? destination.config["transform"]
    : fields.compiledPreview.ok ? fields.compiledPreview.transform : null;
  const operations = transform && typeof transform === "object" && "ops" in transform ? transform.ops : transform;
  const scopeChanged = stableStringify(sourceIds) !== stableStringify(initial.sourceIds);
  const eventMatch = /^event\s*==\s*"([a-zA-Z0-9_.-]+)"$/.exec(whenInput.trim())?.[1];
  const rawChanged = whenInput !== whenText(initial.when);
  const visualChanged =
    stableStringify(triggerRows) !== stableStringify(hydrated.kind === "hydrated" ? hydrated.rows : []) ||
    combinator !== (hydrated.kind === "hydrated" ? hydrated.combinator : "and");
  const invalidNumber = (row: VisualTriggerRow) => (row.op === "gt" || row.op === "gte" || row.op === "lte") &&
    (!row.value.trim() || !Number.isFinite(Number(row.value)));
  const conditions = useRef<HTMLDivElement>(null);
  const sourcePicker = useRef<HTMLDetailsElement>(null);
  const invalidRow = visualChanged && triggerRows.some((row) => !buildAstFromTriggerRows(combinator, [row]));
  const include = parseNameList(includeText);
  const exclude = parseNameList(excludeText);
  const when = parseWhen(
    visualChanged ? whenText(buildAstFromTriggerRows(combinator, triggerRows)) : whenInput,
  );
  const filterChanged =
    rawChanged ||
    visualChanged ||
    includeText !== initial.include.join(", ") ||
    excludeText !== initial.exclude.join(", ");
  const dirty = fields.dirty || scopeChanged || filterChanged;
  const invalid =
    sourceIds?.length === 0
      ? "Select at least one source."
      : invalidRow
        ? triggerRows.some(row => conditionPreset(row) === "total" && invalidNumber(row)) ? "The order total must be a number." : triggerRows.some(invalidNumber) ? "Enter a number for the highlighted condition." : "Complete or remove each condition."
        : !when.ok
          ? when.message
          : null;
  const updateRow = (id: string, next: Partial<VisualTriggerRow>) => {
    setTriggerRows((prev) => prev.map((r) => (r.id === id ? { ...r, ...next } : r)));
  };

  async function save() {
    if (!canWrite || saving) return;
    if (invalid || !when.ok) {
      if (sourceIds?.length === 0 && sourcePicker.current) {
        sourcePicker.current.open = true;
        sourcePicker.current.querySelector<HTMLElement>('[role="checkbox"], input[type="checkbox"]')?.focus();
        return;
      }
      const control = conditions.current?.querySelector<HTMLElement>('input[aria-invalid="true"], textarea[aria-invalid="true"]');
      if (control) {
        const fold = control.closest("details");
        if (fold) fold.open = true;
        control.focus();
      }
      else conditions.current?.querySelector<HTMLElement>('[role="alert"]')?.focus();
      return;
    }
    const config = fields.dirty ? fields.prepare() : undefined;
    if (config === null) {
      setError({ code: "invalid_transform", message: "Fields: fix the highlighted mappings.", issues: [] });
      return;
    }
    setSaving(true);
    setError(null);
    let current = destination;
    let part = "";
    // Each PATCH replaces a complete section. Chain the returned version and
    // rebase filters on the saved source scope, even after a partial retry.
    async function patch(label: string, body: UpdateDestinationPayload) {
      part = label;
      current = await mutateJson<DestinationRecord>(
        `/api/studio/destinations/${encodeURIComponent(destination.id)}`,
        {
          method: "PATCH",
          body: { ...body, expected_updated_at: current.updated_at },
        },
      );
    }
    try {
      if (config) {
        await patch("Fields", { config });
      }
      if (scopeChanged)
        await patch("Connected sources", {
          event_filter: filterPayloadOf({ ...filterModelOf(current.event_filter), sourceIds }),
        });
      if (filterChanged)
        await patch("Filters", {
          event_filter: filterPayloadOf({
            ...filterModelOf(current.event_filter),
            include,
            exclude,
            when: when.value,
          }),
        });
      onSaved(current);
      reset();
    } catch (err) {
      if (current !== destination) {
        setBaseline(current);
        fields.accept(current);
      }
      const failure = describeStudioError(err, "Could not save changes.");
      const message = failure.code === "conflict" ? "Refresh before saving these edits."
        : part === "Connected sources" && current !== destination ? "Fields saved. Source and filter edits are still open."
        : `${part}: ${failure.message}`;
      setError({ ...failure, message, issues: message.startsWith("Fields saved.") ? [failure.message, ...failure.issues] : failure.issues });
    } finally {
      setSaving(false);
    }
  }
  return (
    <>
      <DraftGuard dirty={dirty} guard={guard} discard={reset} />
      <PageActions title={destination.name} back={{ label: "Destinations", href: "/destinations" }}>
        <Button variant="secondary" disabled={saving} onClick={onTest}>
          Send a test
        </Button>
        {dirty && (
          <Button variant="secondary" disabled={saving} onClick={reset}>
            Discard
          </Button>
        )}
        {canWrite && (
          <Button variant="primary" disabled={!dirty || saving} onClick={() => void save()}>
            {saving ? "Saving…" : "Save"}
          </Button>
        )}
      </PageActions>
      <DestinationFieldMapper fields={fields} canWrite={canWrite} saving={saving}
        sourceLabel={sourceIds === null ? "All sources" : sourceIds.map(id => sources.find(s => s.id === id)?.name ?? id).join(", ") || "None"}
        summary={<>
          {transform ? <>
            <p className="text-[13px] text-ds-muted">{fields.dirty ? "Preview of the edited mapping." : "The existing advanced mapping stays in place."}</p>
            <pre className="aui-mono overflow-x-auto rounded-ds-sm bg-ds-subtle p-3 text-xs">{JSON.stringify(operations)}</pre>
          </> : null}
            <div className="min-w-0 space-y-1.5">
              <Label htmlFor="filter-when">Filter expression</Label>
              <Textarea
                aria-invalid={!when.ok}
                id="filter-when"
                rows={1}
                spellCheck={false}
                value={visualChanged && when.ok ? whenText(when.value) : whenInput}
                disabled={!canWrite || saving || visualChanged}
                placeholder={'properties.value_minor >= 1000 && consent.scope == "marketing"'}
                onChange={(e) => setWhenInput(e.target.value)}
                className="min-h-9! resize-none"
              />
              {!when.ok && <p className="text-xs text-ds-danger">{when.message}</p>}
            </div>
          {actionNames.length > 0 && <p className="text-ds-muted">Available {actionNames.length === 1 ? "action" : "actions"}: {actionNames.join(", ")}</p>}
        </>}
        conditions={details =>
      <Card className="min-w-0">
        <CardContent ref={conditions} className="grid min-w-0 gap-4">
          <div className="grid grid-cols-[auto_1fr] items-baseline gap-2">
            <h3 className="text-sm font-semibold">Only send when</h3>
            <Disclosure className="min-w-0 [&_summary]:justify-end [&_summary]:font-medium!" ref={sourcePicker} openOnError summary={scope.mode === "all" ? "Connected sources · All sources" : "Connected sources · " + scope.ids.size + " selected"}>
          <SourceScopePicker compact
            sources={sources}
            scope={scope}
            disabled={!canWrite || saving}
            onChange={setScope}
          />
            </Disclosure>
          </div>
          {rawChanged || hydrated.kind === "complex" ? (
            <div className="grid grid-cols-2 gap-2 text-sm">
              <span className="text-[13px] font-medium">Field</span><span className="text-[13px] font-medium">Is</span>
              <span className="rounded-ds-sm border border-ds-line px-3 py-2">{eventMatch ? "Event name" : "Custom filter"}</span>
              <span className="break-words rounded-ds-sm border border-ds-line px-3 py-2">{eventMatch ? eventLabel(eventMatch) : whenInput.trim() ? "Defined under For developers" : "No filter"}</span>
            </div>
          ) : (
            <div className="space-y-3">
              {combinator === "or" && <p className="text-sm">Match any condition.</p>}
              <div className="space-y-2">
                {triggerRows.map((row) => {
                  const preset = conditionPreset(row);
                  const remove = () => setTriggerRows(prev => prev.filter(item => item.id !== row.id));
                  return <div key={row.id} className="grid min-w-0 grid-cols-2 items-start gap-2 text-sm">
                    <span className="text-[13px] font-medium">Field</span><span className="text-[13px] font-medium">Is</span>
                    <SelectField aria-label="Field type" value={preset ?? row.fieldType} disabled={!canWrite || saving}
                      onValueChange={value => {
                        if (value === "remove") return remove();
                        if (value === "marketing") return updateRow(row.id, { fieldType: "consent_scope", fieldKey: "", op: "eq", value: "marketing" });
                        if (value === "total") return updateRow(row.id, { fieldType: "property", fieldKey: "order_total_minor", op: "gt", value: "0" });
                        updateRow(row.id, { fieldType: value as VisualTriggerRow["fieldType"], fieldKey: "", op: "eq", value: "" });
                      }}
                      options={[
                        { value: "marketing", label: "Marketing consent" },
                        { value: "total", label: "Order total" },
                        { value: "event_name", label: "Event name" },
                        { value: "property", label: "Property" },
                        { value: "trait", label: "Trait" },
                        { value: "consent_scope", label: "Consent" },
                        { value: "remove", label: "Remove condition" },
                      ]} />
                    {preset === "marketing" ? <SelectField aria-label="Marketing consent is" value="given" disabled={!canWrite || saving}
                      onValueChange={value => { if (value === "custom") updateRow(row.id, { value: "" }); }}
                      options={[{ value: "given", label: "Given" }, { value: "custom", label: "Other scope…" }]} />
                    : preset === "total" ? row.value === "0" ? (
                      <SelectField aria-label="Order total is" disabled={!canWrite || saving} value="positive"
                        options={[{ value: "positive", label: "More than 0" }, { value: "custom", label: "More than…" }]}
                        onValueChange={value => updateRow(row.id, { value: value === "positive" ? "0" : "" })} />
                    ) : (
                      <label className="flex min-w-0 items-center gap-1 rounded-ds-sm border border-ds-line px-2 focus-within:ring-1 has-[[aria-invalid=true]]:border-ds-danger">
                        <span className="shrink-0">More than</span>
                        <Input aria-label="Order total threshold" placeholder="In minor units" title="In minor units" value={row.value}
                          className="min-w-0 border-0! px-0! shadow-none! focus-visible:ring-0!"
                          disabled={!canWrite || saving} aria-invalid={invalidNumber(row)} onChange={e => updateRow(row.id, { value: e.target.value })} />
                      </label>
                    ) : <div className="flex min-w-0 flex-wrap items-center gap-2">
                    {row.fieldType === "property" || row.fieldType === "trait" ? (
                      <Input
                        value={row.fieldKey}
                        disabled={!canWrite || saving}
                        onChange={(e) => updateRow(row.id, { fieldKey: e.target.value })}
                        placeholder="field_name"
                        aria-label="Property or trait key"
                        className="min-w-0 flex-1"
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
                        { value: "gt", label: "More than" },
                        { value: "gte", label: "At least" },
                        { value: "lte", label: "At most" },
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
                        aria-invalid={invalidNumber(row)}
                        className="min-w-[9.5rem] flex-1"
                      />
                    ) : null}
                    </div>}
                  </div>;
                })}
              </div>

              <Button
                type="button"
                size="sm"
                variant="secondary"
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
                <span>Add condition</span>
              </Button>
            </div>
          )}
          <div className="grid min-w-0 gap-4 sm:grid-cols-2">
            <div className="min-w-0 space-y-1.5">
              <Label htmlFor="filter-include">Include events</Label>
              <Input id="filter-include"
                spellCheck={false}
                value={includeText}
                disabled={!canWrite || saving}
                placeholder="All events"
                onChange={(e) => setIncludeText(e.target.value)}
              />
            </div>
            <div className="min-w-0 space-y-1.5">
              <Label htmlFor="filter-exclude">Exclude events</Label>
              <Input id="filter-exclude"
                spellCheck={false}
                value={excludeText}
                disabled={!canWrite || saving}
                placeholder="None"
                onChange={(e) => setExcludeText(e.target.value)}
              />
            </div>
          </div>

          {details}
          {(error || invalid) && <div tabIndex={-1} role="alert" className="flex items-center gap-2 rounded-ds-md border border-ds-line bg-ds-subtle px-3 py-2 text-sm">
            <AlertTriangle aria-hidden className="size-4 shrink-0 text-ds-danger" />
            <div className="flex-1"><span className="font-medium">{invalid ?? error?.message}</span>
              {error?.issues.map((issue, index) => <p key={index}>{issue}</p>)}
            </div>
            {invalid ? <Button variant="secondary" size="sm" disabled={!canWrite || saving} onClick={() => void save()}>Save</Button> :
              error?.code === "conflict" ? <Button variant="secondary" size="sm" disabled={saving} onClick={onRefresh}>Refresh</Button> :
              <Button variant="secondary" size="sm" disabled={saving || !canWrite} onClick={() => void save()}>Try again</Button>}
          </div>}
          {saved && !dirty && <p role="status"><Badge tone="ok">Settings saved</Badge></p>}
        </CardContent>
      </Card>
      }>
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 text-xs">
                  <span className="font-medium text-ds-foreground">Match when</span>
                  <SelectField
                    aria-label="Condition combinator"
                    value={combinator}
                    disabled={!canWrite || saving || rawChanged || hydrated.kind === "complex"}
                    onValueChange={(v) => setCombinator(v as "and" | "or")}
                    options={[
                      { value: "and", label: "all" },
                      { value: "or", label: "any" },
                    ]}
                    className="w-20"
                  />
                  <span className="text-ds-muted">conditions match</span>
                </div>
              </div>
        {developerDetails}
        {sources.map(source => <p key={source.id} className="break-all">{source.name} · {source.id}</p>)}
        <p className="text-xs text-ds-muted">The filter accepts an expression or JSON. The server validates it on save.</p>
        {transform ? <pre className="aui-mono max-h-60 overflow-auto">{JSON.stringify(transform, null, 2)}</pre> : null}
        <div ref={testDetails} data-mapping-feedback={!!(error || invalid || saved) || undefined} />
      </DestinationFieldMapper>
    </>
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
        <div className="overflow-x-auto">
          <table className="w-full min-w-[40rem] text-left text-sm">
            <thead>
              <tr className="border-b border-ds-line text-xs text-ds-dim">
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
                    <div className="text-ds-foreground">{action.name}</div>
                    <div className="text-[13px] text-ds-muted">{action.description}</div>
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
                          <span key={field}>{field}</span>
                        ))}
                      </div>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
    </Card>
  );
}

/* ── Event Delivery tab ── */

const RECENT_DELIVERIES_LIMIT = 50;
const QUEUE_FILTERS = [
  { id: "all", label: "All" },
  { id: "failed", label: "Failed / DLQ" },
  { id: "pending", label: "Pending only" },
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
  const { fetchJson, activeWorkspaceId } = useStudio();
  const id = encodeURIComponent(destination.id);
  const [health, setHealth] = useState<DestinationHealthResponse | null>(null);
  const [healthError, setHealthError] = useState<StudioErrorView | null>(null);
  const [queueFilter, setQueueFilter] = useState<QueueFilter>("all");
  const [queueResult, setQueueResult] = useState<QueueSelection & {
    rows: readonly StudioDeliveryItem[];
    error?: StudioErrorView;
  } | null>(null);
  const current = currentQueue(queueResult, { workspaceId: activeWorkspaceId, destination: id, status: queueFilter });
  const queue = current?.rows ?? null;
  const queueError = current?.error;
  const queueRead = useRef(0);
  const limitNotice = queueLimitNotice(queue?.length ?? 0, RECENT_DELIVERIES_LIMIT);
  const logKey = JSON.stringify([activeWorkspaceId, id]);
  const logRead = useRef(0);
  const [logResult, setLogResult] = useState<DeliveryLog<StudioErrorView> | null>(null);
  const result = currentLog(logResult, logKey);
  const log = result?.entries ?? [];
  const logLoading = !result || result.loading;
  const logError = result?.error;
  const [replayOpen, setReplayOpen] = useState(false);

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
    const read = ++queueRead.current;
    const selection = { workspaceId: activeWorkspaceId, destination: id, status: queueFilter };
    setQueueResult(null);
    try {
      const data = await fetchJson<{ readonly deliveries?: readonly StudioDeliveryItem[] }>(
        `/api/studio/deliveries?destination_id=${id}&limit=${RECENT_DELIVERIES_LIMIT}${queueFilter === "all" ? "" : "&status=" + queueFilter}`,
      );
      if (read === queueRead.current) setQueueResult({ ...selection, rows: queueRows(data) });
    } catch (err) {
      if (read !== queueRead.current) return;
      const error = describeStudioError(err, "Failed to load the delivery queue.");
      setQueueResult({ ...selection, rows: [], error });
    }
  }, [fetchJson, id, queueFilter, activeWorkspaceId]);

  const loadLog = useCallback(() => readDeliveryLog<StudioErrorView>(
    logKey, logRead,
    () => fetchJson<DeliveryLogResponse>(`/api/studio/log?destination_id=${id}&limit=50`),
    setLogResult,
    err => describeStudioError(err, "Failed to load the delivery log."),
  ), [fetchJson, id, logKey]);

  const refresh = useCallback(() => {
    void loadHealth();
    void loadQueue();
    void loadLog();
  }, [loadHealth, loadQueue, loadLog]);

  useEffect(() => {
    void loadHealth();
    void loadLog();
    return () => { logRead.current++; };
  }, [loadHealth, loadLog]);

  useEffect(() => {
    void loadQueue();
    return () => { queueRead.current++; };
  }, [loadQueue]);

  const counts = health?.counts ?? {};
  const count = (key: string) => counts[key] ?? 0;
  const funnel = health ? computeDeliveryFunnel(health) : null;
  const presentInputs = health
    ? Object.entries(health.match_inputs.present).sort(([, a], [, b]) => b - a)
    : [];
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
      <PageActions title={destination.name} back={{ label: "Destinations", href: "/destinations" }}>
        <Button variant="secondary" size="sm" disabled={!canWrite}
          title={!canWrite ? READ_ONLY_HINT : undefined} onClick={() => setReplayOpen(true)}>
          Replay deliveries
        </Button>
      </PageActions>
      {healthError && <div className="flex flex-wrap items-center gap-2">
        <ErrorAlert error={healthError} />
        <Button size="sm" onClick={() => void loadHealth()}>Try again</Button>
      </div>}
      <MetricStrip label="Delivery, 24 h" items={[
        { label: "Accepted, 24 h", value: health ? formatCount(count("delivered")) : null },
        { label: "Failed, 24 h", value: health ? formatCount(count("dead") + count("dropped")) : null },
        {
          label: "Waiting, 24 h",
          value: health ? formatCount(health.queue.pending + health.queue.in_flight) : null,
          caption: "Pending or in progress, created in the last 24 hours.",
        },
        {
          label: "Acceptance rate, 24 h",
          value: health ? kpi(formatRate(health.success_rate)) : null,
          caption: health && (health.success_rate === null
            ? "No accepted or failed deliveries."
            : "Only accepted and failed deliveries count."),
        },
      ]} />
      {logError && <div className="flex flex-wrap items-center gap-2">
        <ErrorAlert error={logError} />
        <Button size="sm" onClick={() => void loadLog()}>Try again</Button>
      </div>}
      <Card id="recent-deliveries" tabIndex={-1} className="scroll-mt-24">
      <DataTable label="Recent deliveries" rows={queue ?? []} rowId={(row) => row.id}
        state={queueError ? "failed" : !queue ? "loading" : queue.length ? "ready" : "empty"}
        message={queueError?.message ?? "No deliveries for this selection."} onRetry={loadQueue}
        columns={[
          { id: "event", label: "Event", phone: "primary", cell: (row) => eventLabel(row.event_name ?? "Unknown event") },
          { id: "status", label: "Status", phone: "secondary", cell: (row) => (
            <StatusPill quiet status={row.status} label={["dead", "dropped", "failed"].includes(row.status) ? "Failed" :
              row.status === "blocked_consent" ? "No consent" : undefined} />
          ) },
          { id: "tries", label: "Tries", align: "right", cell: (row) => formatCount(row.attempts) },
          { id: "why", label: "Why", phone: "state", cell: (row) => row.last_error ?? "—" },
          { id: "updated", label: "Updated", phone: "value", align: "right", cell: (row) => formatTimestamp(row.updated_at) },
        ]}
      />
      {limitNotice && <p role="status" className="aui-table__footer">{limitNotice}</p>}
      </Card>
      {!!funnel?.dryRun && <p>{formatCount(funnel.dryRun)} dry run</p>}
      {health && (funnel?.maybeDelivered || count("blocked_consent") > 0 || count("skipped") > 0 || health.last_error) ? (
        <ul className="space-y-1 wrap-anywhere text-[13px] leading-[18px]">
          {funnel?.maybeDelivered ? <li>
            <span role="status">
              <AlertTriangle aria-hidden className="mr-2 inline-block size-4 align-text-bottom text-ds-warning" />
              Unconfirmed, may have been sent twice · {formatCount(funnel.maybeDelivered)}
            </span>
          </li> : null}
          {count("blocked_consent") > 0 && <li>No consent · {formatCount(count("blocked_consent"))}</li>}
          {count("skipped") > 0 && <li><span>Skipped</span> · {formatCount(count("skipped"))}</li>}
          {health.last_error && <li>
            <span role="alert">
              <AlertTriangle aria-hidden className="mr-2 inline-block size-4 align-text-bottom text-ds-warning" />
              {health.last_error.message ?? "Delivery error recorded"}
            </span>
          </li>}
        </ul>
      ) : null}

      <Disclosure summary="For developers">
      <div className="grid min-w-0 gap-5">
      <p className="break-all">Destination ID {destination.id}</p>
      {funnel && (
        <Disclosure summary="Delivery details">
          <Facts
            items={[
              { label: "Eligible", value: formatCount(funnel.totalEligible) },

              { label: "Filtered", value: formatCount(funnel.filtered) },
              { label: "Pending or failed", value: formatCount(funnel.pendingOrFailed) },
              { label: "Queued", value: formatCount(funnel.queued) },
              { label: "Failed", value: formatCount(funnel.failed) },
            ]}
          />
        </Disclosure>
      )}
      {deliverySparklinePoints ? (
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>Accepted deliveries (24h)</CardTitle>
            <CardDescription>Accepted and failed each hour.</CardDescription>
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

      <div className="grid min-w-0 gap-5 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]">
        <Card className="min-w-0">
          <CardHeader>
            <CardTitle>Match-input coverage</CardTitle>
            <CardDescription>Share of sendable deliveries that carried each identifier.</CardDescription>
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
              Last accepted:{" "}
              <span className="aui-num text-ds-foreground">
                {health ? formatRelativeTime(health.last_success_at) : "-"}
              </span>
            </p>
          </CardContent>
        </Card>
      </div>

      <Card className="min-w-0 overflow-hidden">
        <CardHeader className="flex-row flex-wrap items-center justify-between">
          <div className="min-w-0">
            <CardTitle>Delivery queue</CardTitle>
            <CardDescription>Waiting includes pending deliveries and those in progress.</CardDescription>
          </div>
          <FilterChips<QueueFilter>
            label="Queue status"
            value={queueFilter}
            onValueChange={setQueueFilter}
            options={QUEUE_FILTERS.map((o) => ({ label: o.label, value: o.id }))}
          />{" "}
        </CardHeader>

          {queueError ? (
            <div className="px-5 py-4 text-sm">
              {queueError.code !== "error" || queueError.issues.length > 0
                ? <ErrorAlert error={queueError} />
                : <p>Delivery queue unavailable.</p>}
              <a className="inline-flex min-h-11 items-center underline underline-offset-4" href="#recent-deliveries">
                Go to Recent deliveries to try again
              </a>
            </div>
          ) : queue === null ? (
            <p className="px-5 py-4 text-xs text-ds-muted">Loading deliveries…</p>
          ) : queue.length === 0 ? (
            <p className="px-5 py-4 text-xs text-ds-muted">No deliveries match this filter.</p>
          ) : (
            <div className="overflow-x-auto">
              {limitNotice && <p className="px-5 py-2 text-[13px] text-ds-muted">{limitNotice}</p>}
              <table className="w-full min-w-[40rem] text-left text-xs">
                <thead>
                  <tr className="border-b border-ds-line bg-ds-subtle/50 text-ds-muted">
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
                        <div className="font-medium text-ds-foreground">{eventLabel(item.event_name ?? "Unknown event")}</div>
                        <Link
                          href={`/destinations/${destination.id}?tab=tester&event=${encodeURIComponent(item.event_id)}`}
                          className="aui-mono text-[0.6875rem] text-ds-muted hover:text-ds-accent hover:underline"
                        >
                          Test event
                        </Link>
                        <Disclosure summary="For developers">{item.event_id}</Disclosure>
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
      </Card>

      <Card className="min-w-0 overflow-hidden">
        <CardHeader>
          <CardTitle>Recent delivery log</CardTitle>
          <CardDescription>The last 50 outbound attempts for this destination.</CardDescription>
        </CardHeader>
          {log.length > 0 && (logLoading || logError) && (
            <p role="status" className="px-5 text-sm text-ds-muted">
              {logLoading ? "Updating the delivery log." : "Could not update the delivery log."} Showing the last successful results.
            </p>
          )}
          {log.length === 0 && logError ? (
            <p className="px-5 py-4 text-sm text-ds-muted">Delivery log unavailable. Try again above Recent deliveries.</p>
          ) : log.length === 0 && logLoading ? (
            <p role="status" className="px-5 py-4 text-xs text-ds-muted">Loading delivery log…</p>
          ) : log.length === 0 ? (
            <p className="px-5 py-4 text-xs text-ds-muted">No delivery attempts logged yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full min-w-[40rem] text-left text-xs">
                <thead>
                  <tr className="border-b border-ds-line bg-ds-subtle/50 text-ds-muted">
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
                          <Disclosure summary="For developers">
                            {entry.event_id ?? entry.eventId ?? "-"}
                          </Disclosure>
                        </td>
                        <td className="py-2.5 pr-3">
                          <StatusPill status={entry.outcome} />
                        </td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">{httpStatus ?? "-"}</td>
                        <td className="aui-num py-2.5 pr-3 text-right text-ds-muted">
                          {formatElapsed(duration)}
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
      </Card>

      </div>
      </Disclosure>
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

function DestinationWorkspace({ id }: { readonly id: string }) {
  const router = useRouter();
  const searchParams = useSearchParams();
  const tab = parseTab(searchParams.get("tab"));
  const initialEventId = searchParams.get("event");
  const { overview, fetchJson, canWrite, refreshOverview } = useStudio();

  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [catalog, setCatalog] = useState<readonly DestinationCatalogItem[] | null>(null);
  const [sources, setSources] = useState<readonly SourceRecord[]>([]);
  const [moneyItem, setMoneyItem] = useState<MoneyDestinationItem | "unsupported" | "unavailable" | null>(null);
  const [savedNotice, setSavedNotice] = useState<{
    readonly card: "settings" | "field_mapper";
    readonly text: string;
  } | null>(null);

  const loadMoney = useCallback(async () => {
    try {
      const data = await fetchJson<MoneyDestinationsResponse>("/api/studio/destination-money");
      setMoneyItem(data.destinations.find((d) => d.id === id) ?? "unsupported");
    } catch {
      setMoneyItem("unavailable");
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
    (card: "settings" | "field_mapper") => (next: DestinationRecord) => {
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

  const guard = useRef<UnsavedChangesHandle>(null);
  const [generation, setGeneration] = useState(0);
  const [testDetails, setTestDetails] = useState<HTMLDivElement | null>(null);
  const [mappingTestOpen, setMappingTestOpen] = useState(false);
  const [drafts, setDrafts] = useState<ReadonlySet<string>>(() => new Set());
  const reportChange = useCallback((section: string, dirty: boolean) => {
    setDrafts((previous) => {
      if (previous.has(section) === dirty) return previous;
      const next = new Set(previous);
      if (dirty) next.add(section);
      else next.delete(section);
      return next;
    });
  }, []);
  const setTab = (next: string) => {
    const go = () => changeTab(next);
    if (guard.current) guard.current.requestLeave(go);
    else go();
  };
  const changeTab = (next: string) => {
    setMappingTestOpen(false);
    const params = new URLSearchParams(searchParams.toString());
    params.set("tab", parseTab(next));
    if (next !== "tester") params.delete("event");
    router.replace(`/destinations/${encodeURIComponent(id)}?${params.toString()}`, { scroll: false });
  };

  const knownName = overview?.destinations_summary.find((item) => item.id === id)?.name;
  if (state.kind === "loading") return <DestinationLoading name={knownName} tab={tab} />;
  if (state.kind === "missing" || state.kind === "error") {
    const retry = state.kind === "error" ? () => {
      setState({ kind: "loading" });
      void loadDestination();
    } : undefined;
    return (
      <div className="grid min-w-0 gap-5">
        <DestinationStateHeader name={knownName} tab={tab} onRetry={retry} />
        <EmptyState
          title={state.kind === "missing" ? "Destination not found" : "Could not load destination"}
          icon={state.kind === "error" ? <AlertTriangle /> : <Search />}
          description={state.kind === "missing" ? `${knownName ?? "This destination"} is unavailable in this workspace.` :
            `Try loading ${knownName ?? "this destination"} again.`}
        >
          {state.kind === "error" && (state.error.issues.length > 0 ||
            !["unavailable", "The request failed. Try again.", "Failed to load the destination."].includes(state.error.message)) &&
            <ErrorAlert error={state.error} />}
          <div className="flex flex-wrap items-center justify-center gap-4 pt-3">
            {retry && <Button variant="primary" size="sm" onClick={retry}>Try again</Button>}
            <Link className="inline-flex items-center gap-1 text-[13px] font-medium text-ds-muted hover:underline" href="/destinations"><ChevronLeft className="size-3.5" aria-hidden="true" />Back to Destinations</Link>
          </div>
        </EmptyState>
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
          .map((sid) => sourceNameMap.get(String(sid)) ?? "Unknown source")
          .join(", ") + (rawSourceIds.length > 2 ? ` +${rawSourceIds.length - 2}` : "")
      : "all sources";

  return (
    <div className="flex min-w-0 flex-col gap-5">
      {tab !== "mappings" && tab !== "settings" && tab !== "delivery" && (
        <PageActions title={destination.name} back={{ label: "Destinations", href: "/destinations" }}>
          {tab !== "tester" && (
            <Button variant="secondary" onClick={() => setTab("tester")}>
              Send a test
            </Button>
          )}
        </PageActions>
      )}
      {destination.paused_reason ? (
        <p className="rounded-ds-sm border border-ds-warning/40 bg-ds-warning-soft px-3 py-2 text-xs text-ds-warning">
          Paused: {destination.paused_reason}
        </p>
      ) : null}
      {!canWrite ? <ReadOnlyHint /> : null}
      <Tabs
        activationMode="manual"
        value={tab}
        onValueChange={setTab}
        className="flex min-w-0 flex-col gap-5"
      >
        <div className={`flex flex-wrap items-center gap-3 ${tab === "delivery" ? "md:gap-8" : "justify-between"}`}>
          <div className={tab === "tester" ? "min-w-0 w-full overflow-x-auto md:flex-1" : "min-w-0 overflow-x-auto"}>
            <TabsList variant="page">
              {TABS.map((t) => (
                <TabsTrigger key={t.id} value={t.id}>
                  {t.label}
                </TabsTrigger>
              ))}
            </TabsList>
          </div>

          <div className="flex flex-wrap items-center gap-2 text-sm">
            {(tab === "tester" || tab === "delivery" || tab === "settings") && <span className="text-[13px] leading-[18px] text-ds-muted">
              {receivingFromLabel === "all sources" ? "All sources" : receivingFromLabel}
              {destination.enabled && !destination.needs_reauth && !destination.paused_reason && " · On"}
              {catalogItem && ` · ${humanizeConsentScope(effectiveConsent(catalogItem.category, destination.consent_category))}`}
            </span>}
            {tab === "mappings" && <span>Gets data from {receivingFromLabel}</span>}
            <div className="flex flex-wrap items-center gap-1.5">
              {!destination.enabled && tab !== "settings" && <StatusPill
                status={destination.enabled ? "active" : "disabled"}
                label={destination.enabled ? "On" : "Off"}
              />}
              {destination.test_mode && tab !== "settings" ? <span>Test mode</span> : null}
              {destination.paused_reason ? <StatusPill status="paused" label="Paused" /> : null}
              {destination.needs_reauth ? <StatusPill quiet status="reauth" label="Sign-in needed" /> : null}
              {breaker && breaker !== "closed" ? (
                <StatusPill status={breaker} label={`Breaker ${breaker.replaceAll("_", " ")}`} />
              ) : null}
              {catalogItem && tab === "mappings" ? (
                <ConsentPill scope={effectiveConsent(catalogItem.category, destination.consent_category)} />
              ) : null}
            </div>
          </div>
        </div>
        <TabsContent value="settings" className="m-0 min-w-0 space-y-5">
          <DraftGuard guard={guard} dirty={drafts.size > 0} discard={() => setGeneration((n) => n + 1)} />
          <SettingsChanges.Provider value={reportChange} key={generation}>
            <DestinationSettings key={id}
              destination={destination} catalogItem={catalogItem} sources={sources} canWrite={canWrite}
              moneyItem={moneyItem} onSaved={onSavedCard("settings")} onMoneyApplied={onMoneyApplied}
              initialNotice={savedNotice?.card === "settings" ? savedNotice.text : null} />
          </SettingsChanges.Provider>
        </TabsContent>

        <TabsContent value="mappings" className="m-0 min-w-0 space-y-5">
          {" "}
          <MappingEditor saved={savedNotice?.card === "field_mapper"}
            setBaseline={(next) => {
              setSavedNotice(null);
              setState({ kind: "ready", destination: next });
              void refreshOverview();
            }}
            key={id + ":" + generation}
            destination={destination}
            sources={sources}
            guard={guard}
            canWrite={canWrite}
            onRefresh={() => {
              const refresh = () => { void loadDestination(); };
              if (guard.current) guard.current.requestLeave(refresh);
              else refresh();
            }}
            testDetails={setTestDetails}
            actionNames={catalogItem?.actions.map(action => action.description ? `${action.name}. ${action.description}` : action.name) ?? []}
            developerDetails={<>
        <p className="break-all">Destination ID {destination.id}</p>
        {Array.isArray(rawSourceIds) &&
          rawSourceIds
            .filter((sid) => !sourceNameMap.has(String(sid)))
            .map((sid) => <p key={String(sid)}>Source ID {String(sid)}</p>)}
              {catalogItem && catalogItem.actions.length > 0 && <ActionsCard item={catalogItem} />}
            </>}
            onTest={() => setMappingTestOpen(true)}
            reset={() => setGeneration((n) => n + 1)}
            onSaved={onSavedCard("field_mapper")}
          />
          {mappingTestOpen && <DestinationEventTester detailsTarget={testDetails} destination={destination} sources={sources} canWrite={canWrite} onClose={() => setMappingTestOpen(false)} />}

        </TabsContent>

        <TabsContent value="tester" className="m-0 min-w-0">
          <DestinationEventTester
            destination={destination}
            sources={sources}
            canWrite={canWrite}
            initialEventId={initialEventId}
            initialSourceId={searchParams.get("source")}
          />
        </TabsContent>

        <TabsContent value="delivery" className="m-0 min-w-0">
          <DeliveryTab destination={destination} canWrite={canWrite} />
        </TabsContent>
      </Tabs>
    </div>
  );
}

function DestinationStateHeader({ name, tab = "delivery", onRetry }: {
  readonly name?: string;
  readonly tab?: TabId;
  readonly onRetry?: () => void;
}) {
  return (
    <>
      <PageActions title={name ?? "Destination"} back={{ label: "Destinations", href: "/destinations" }}>
        <Button variant="secondary" size="sm" disabled={!onRetry} onClick={onRetry}>
          {!onRetry && <LockKeyhole className="size-3.5" aria-hidden="true" />}
          Refresh
        </Button>
      </PageActions>
      <Tabs value={tab}>
        <div className="min-w-0 overflow-x-auto">
          <TabsList variant="page">
            {TABS.map(({ id, label }) => <TabsTrigger key={id} value={id} disabled>{label}</TabsTrigger>)}
          </TabsList>
        </div>
      </Tabs>
    </>
  );
}

function DestinationLoading({ name, tab }: { readonly name?: string; readonly tab?: TabId }) {
  return (
    <div role="status" aria-label="Loading destination" className="grid min-w-0 gap-5">
      <DestinationStateHeader name={name} tab={tab} />
      <LoadingList label="Recent deliveries" rows={5} />
    </div>
  );
}

export default function DestinationWorkspacePage() {
  const { id } = useParams<{ id: string }>();
  return (
    <Suspense
      fallback={<DestinationLoading />}
    >
      <DestinationWorkspace key={id} id={id} />
    </Suspense>
  );
}
