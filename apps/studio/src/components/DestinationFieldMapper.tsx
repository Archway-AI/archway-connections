"use client";

import { useMemo, useState } from "react";
import { ArrowRight, ChevronDown, ChevronRight, Plus, Save, Sparkles, Trash2 } from "lucide-react";
import {
  Badge,
  Button,
  Card,
  CardContent,
  CardDescription,
  CardHeader,
  CardTitle,
  Input,
  SelectField,
  Switch,
} from "@archwayai/ui/ui";
import { ErrorAlert, READ_ONLY_HINT, describeStudioError, type StudioErrorView } from "./AddDestinationModal.tsx";
import { useStudio } from "./StudioProvider.tsx";
import { formatTimestamp } from "../lib/format.ts";
import { sanitizeConfigRecord } from "../lib/studio-ui-helpers.ts";
import {
  SAMPLE_PREVIEW_EVENT,
  compileFieldMappingsToTransform,
  hydrateFieldMappingsFromConfig,
  previewFieldMappings,
  type CoerceTarget,
  type FieldMappingOpKind,
  type FieldMappingRow,
  type HashNormalizeMode,
  type SetValueType,
} from "../lib/transform-mapper.ts";
import type { DestinationRecord } from "../lib/types.ts";

const OP_OPTIONS: ReadonlyArray<{ readonly value: FieldMappingOpKind; readonly label: string }> = [
  { value: "copy", label: "Copy field" },
  { value: "rename", label: "Rename property" },
  { value: "set", label: "Set constant" },
  { value: "hash_sha256", label: "Hash SHA-256" },
  { value: "template", label: "Template string" },
  { value: "coerce", label: "Coerce type" },
  { value: "rename_event", label: "Rename event" },
  { value: "delete", label: "Delete property" },
];

const HASH_NORMALIZE_OPTIONS: ReadonlyArray<{ readonly value: HashNormalizeMode; readonly label: string }> = [
  { value: "trim_lower", label: "trim + lower" },
  { value: "digits", label: "digits only" },
  { value: "none", label: "raw bytes" },
];

const COERCE_OPTIONS: ReadonlyArray<{ readonly value: CoerceTarget; readonly label: string }> = [
  { value: "string", label: "string" },
  { value: "number", label: "number" },
  { value: "integer", label: "integer" },
  { value: "boolean", label: "boolean" },
  { value: "lowercase", label: "lowercase" },
  { value: "uppercase", label: "uppercase" },
  { value: "trim", label: "trim" },
];

const SET_TYPE_OPTIONS: ReadonlyArray<{ readonly value: SetValueType; readonly label: string }> = [
  { value: "string", label: "string" },
  { value: "number", label: "number" },
  { value: "boolean", label: "boolean" },
  { value: "null", label: "null" },
];

function createEmptyRow(index: number): FieldMappingRow {
  return {
    id: `fm_new_${Date.now()}_${index}`,
    op: "copy",
    source: "",
    target: "",
    valueType: "string",
    normalize: "trim_lower",
    coerceTo: "string",
    overwrite: true,
  };
}

const SUGGESTED_COMMERCE_ROWS: readonly FieldMappingRow[] = [
  {
    id: "fm_suggest_1",
    op: "copy",
    source: "properties.currency",
    target: "properties.currency_code",
  },
  {
    id: "fm_suggest_2",
    op: "coerce",
    source: "properties.currency_code",
    target: "properties.currency_code",
    coerceTo: "uppercase",
  },
  {
    id: "fm_suggest_3",
    op: "hash_sha256",
    source: "traits.email",
    target: "properties.email_sha256",
    normalize: "trim_lower",
  },
  {
    id: "fm_suggest_4",
    op: "set",
    source: "archway-connections",
    target: "properties.pipeline_source",
    valueType: "string",
    overwrite: true,
  },
];

function sourcePlaceholder(op: FieldMappingOpKind): string {
  if (op === "copy") return "properties.order_id or context.page_path";
  if (op === "rename") return "properties.old_field";
  if (op === "set") return 'Constant (e.g. "storefront", 100, true)';
  if (op === "hash_sha256") return "traits.email or traits.phone";
  if (op === "template") return "Order {{properties.order_id}} ({{properties.currency}})";
  return "";
}

function targetPlaceholder(op: FieldMappingOpKind): string {
  if (op === "rename_event") return "checkout_completed";
  return "properties.destination_field";
}

export function DestinationFieldMapper({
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
  const { mutateJson } = useStudio();
  const hydrated = useMemo(
    () => hydrateFieldMappingsFromConfig(destination.config),
    [destination.config],
  );
  const [rows, setRows] = useState<readonly FieldMappingRow[]>(() =>
    hydrated.kind === "hydrated" && hydrated.rows.length > 0 ? hydrated.rows : [],
  );
  const [showPreview, setShowPreview] = useState(true);
  const [showJson, setShowJson] = useState(false);
  const [rowErrors, setRowErrors] = useState<Readonly<Record<string, string>>>({});
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<StudioErrorView | null>(null);
  const [notice, setNotice] = useState<string | null>(initialNotice);

  const compiledPreview = useMemo(
    () => compileFieldMappingsToTransform(rows, hydrated.kind === "hydrated" ? hydrated.name : undefined),
    [rows, hydrated],
  );

  const previews = useMemo(
    () => (showPreview ? previewFieldMappings(rows, SAMPLE_PREVIEW_EVENT) : {}),
    [rows, showPreview],
  );

  const updateRow = (id: string, patch: Partial<FieldMappingRow>) => {
    setRows((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));
    setRowErrors(({ [id]: _removed, ...rest }) => rest);
  };

  const addRow = () => {
    setRows((prev) => [...prev, createEmptyRow(prev.length)]);
  };

  const suggestDefaults = () => {
    setRows(SUGGESTED_COMMERCE_ROWS.map((r, i) => ({ ...r, id: `fm_s_${Date.now()}_${i}` })));
    setRowErrors({});
    setError(null);
  };

  const save = async () => {
    const compiled = compileFieldMappingsToTransform(
      rows,
      hydrated.kind === "hydrated" ? hydrated.name : undefined,
    );
    if (!compiled.ok) {
      setRowErrors(compiled.errors);
      setError({
        code: "invalid_transform",
        message: compiled.errors["_form"] ?? "Fix the highlighted field mapping rows before saving.",
        issues: [],
      });
      return;
    }

    setSaving(true);
    setError(null);
    setNotice(null);
    setRowErrors({});

    try {
      // Always strip `money` and prototype-polluting keys while preserving all other destination config keys.
      const baseConfig = sanitizeConfigRecord(destination.config);
      if (compiled.transform) {
        baseConfig["transform"] = compiled.transform;
      } else {
        delete baseConfig["transform"];
      }

      const next = await mutateJson<DestinationRecord>(
        `/api/studio/destinations/${encodeURIComponent(destination.id)}`,
        {
          method: "PATCH",
          body: { config: baseConfig, expected_updated_at: destination.updated_at },
        },
      );
      setNotice(`Saved ${formatTimestamp(next.updated_at)}.`);
      onSaved(next);
    } catch (err) {
      setError(describeStudioError(err, "Failed to save field mappings."));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card className="min-w-0">
      <CardHeader className="flex flex-row flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <CardTitle>Field mappings</CardTitle>
            <Badge tone="neutral" className="aui-mono">
              archway.transform/1
            </Badge>
          </div>
          <CardDescription>
            Map, rename, template, coerce, or SHA-256 hash source fields before delivery to{" "}
            {destination.name}. Runs after consent gating in both live delivery and Event Tester.
          </CardDescription>
        </div>

        {hydrated.kind !== "complex" ? (
          <div className="flex flex-wrap items-center gap-3">
            <label className="flex cursor-pointer items-center gap-2 text-xs text-ds-muted">
              <Switch
                checked={showPreview}
                onCheckedChange={setShowPreview}
                aria-label="Show preview values"
              />
              <span>Show preview values</span>
            </label>
            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={!canWrite || saving}
              onClick={suggestDefaults}
              className="gap-1.5"
            >
              <Sparkles className="size-3.5" aria-hidden="true" />
              <span>Suggest mappings</span>
            </Button>
          </div>
        ) : null}
      </CardHeader>

      <CardContent className="min-w-0 space-y-4">
        {hydrated.kind === "complex" ? (
          <div className="space-y-2 rounded-ds-sm border border-ds-warning/40 bg-ds-warning-soft p-3.5 text-xs">
            <div className="flex flex-wrap items-center gap-2 font-medium text-ds-warning">
              <span>Advanced transform preserved ({hydrated.opCount} operations)</span>
            </div>
            <p className="text-ds-foreground">{hydrated.reason}</p>
          </div>
        ) : (
          <>
            {rows.length === 0 ? (
              <div className="rounded-ds-sm border border-dashed border-ds-line bg-ds-subtle/50 px-4 py-6 text-center text-xs text-ds-muted">
                No field mappings configured yet. Events pass straight to the adapter using its
                default schema, or add mapping rows below to reshape properties before delivery.
              </div>
            ) : (
              <div className="space-y-2.5">
                <div className="hidden grid-cols-[10rem_minmax(0,1fr)_auto_minmax(0,1fr)_auto] items-center gap-2 px-1 text-[0.6875rem] font-medium uppercase tracking-wide text-ds-muted lg:grid">
                  <span>Operation</span>
                  <span>Source value / path</span>
                  <span aria-hidden="true" />
                  <span>Destination field</span>
                  <span aria-hidden="true" />
                </div>

                {rows.map((row) => {
                  const needsSource =
                    row.op === "copy" ||
                    row.op === "rename" ||
                    row.op === "set" ||
                    row.op === "hash_sha256" ||
                    row.op === "template";
                  const rowErr = rowErrors[row.id];
                  const previewVal = previews[row.id];

                  return (
                    <div
                      key={row.id}
                      className={`space-y-2 rounded-ds-sm border p-3 ${
                        rowErr ? "border-ds-danger/60 bg-ds-danger-soft/30" : "border-ds-line bg-ds-subtle/40"
                      }`}
                    >
                      <div className="grid min-w-0 items-center gap-2 lg:grid-cols-[10rem_minmax(0,1fr)_auto_minmax(0,1fr)_auto]">
                        <SelectField
                          aria-label="Transform operation"
                          value={row.op}
                          disabled={!canWrite || saving}
                          onValueChange={(nextOp) =>
                            updateRow(row.id, { op: nextOp as FieldMappingOpKind })
                          }
                          options={OP_OPTIONS}
                        />

                        {needsSource ? (
                          <div className="flex min-w-0 items-center gap-2">
                            {row.op === "set" ? (
                              <SelectField
                                aria-label="Constant value type"
                                value={row.valueType ?? "string"}
                                disabled={!canWrite || saving}
                                onValueChange={(v) =>
                                  updateRow(row.id, {
                                    valueType: v as SetValueType,
                                    ...(v === "null" ? { source: "null" } : {}),
                                  })
                                }
                                options={SET_TYPE_OPTIONS}
                                className="w-24 shrink-0"
                              />
                            ) : null}
                            <Input
                              value={row.valueType === "null" && row.op === "set" ? "null" : row.source}
                              disabled={!canWrite || saving || (row.op === "set" && row.valueType === "null")}
                              onChange={(e) => updateRow(row.id, { source: e.target.value })}
                              placeholder={sourcePlaceholder(row.op)}
                              aria-label="Source path or constant"
                              className="aui-mono min-w-0 flex-1 text-xs"
                            />
                          </div>
                        ) : row.op === "coerce" ? (
                          <SelectField
                            aria-label="Coerce target type"
                            value={row.coerceTo ?? "string"}
                            disabled={!canWrite || saving}
                            onValueChange={(v) =>
                              updateRow(row.id, { coerceTo: v as CoerceTarget })
                            }
                            options={COERCE_OPTIONS}
                          />
                        ) : row.op === "rename_event" ? (
                          <div className="aui-mono rounded-ds-sm border border-ds-line bg-ds-card px-2.5 py-2 text-xs text-ds-muted">
                            event_name
                          </div>
                        ) : (
                          <div className="rounded-ds-sm border border-ds-line bg-ds-card px-2.5 py-2 text-xs text-ds-muted">
                            Remove property from payload
                          </div>
                        )}

                        <div
                          className="hidden justify-center text-ds-dim lg:flex"
                          aria-hidden="true"
                        >
                          <ArrowRight className="size-3.5" />
                        </div>

                        <div className="flex min-w-0 items-center gap-2">
                          <Input
                            value={row.target}
                            disabled={!canWrite || saving}
                            onChange={(e) => updateRow(row.id, { target: e.target.value })}
                            placeholder={targetPlaceholder(row.op)}
                            aria-label="Destination target field"
                            className="aui-mono min-w-0 flex-1 text-xs"
                          />
                          {row.op === "hash_sha256" ? (
                            <SelectField
                              aria-label="Hash normalization"
                              value={row.normalize ?? "trim_lower"}
                              disabled={!canWrite || saving}
                              onValueChange={(v) =>
                                updateRow(row.id, { normalize: v as HashNormalizeMode })
                              }
                              options={HASH_NORMALIZE_OPTIONS}
                              className="w-32 shrink-0"
                            />
                          ) : null}
                        </div>

                        <Button
                          type="button"
                          size="sm"
                          variant="ghost"
                          disabled={!canWrite || saving}
                          aria-label="Remove mapping row"
                          onClick={() => setRows((prev) => prev.filter((r) => r.id !== row.id))}
                        >
                          <Trash2 className="size-3.5 text-ds-muted" aria-hidden="true" />
                        </Button>
                      </div>

                      {showPreview && previewVal ? (
                        <div className="flex min-w-0 flex-wrap items-center gap-2 text-[0.6875rem] text-ds-muted">
                          <span>Sample output:</span>
                          <code className="aui-mono max-w-full truncate rounded bg-ds-card px-1.5 py-0.5 text-ds-foreground">
                            {row.target.trim() || "target"} = {previewVal}
                          </code>
                        </div>
                      ) : null}

                      {rowErr ? (
                        <p className="text-[0.6875rem] text-ds-danger">{rowErr}</p>
                      ) : null}
                    </div>
                  );
                })}
              </div>
            )}

            <div className="flex flex-wrap items-center justify-between gap-2">
              <Button
                type="button"
                size="sm"
                variant="ghost"
                disabled={!canWrite || saving || rows.length >= 64}
                onClick={addRow}
                className="gap-1.5 text-ds-accent"
              >
                <Plus className="size-3.5" aria-hidden="true" />
                <span>Add Mapping Field</span>
              </Button>

              <button
                type="button"
                aria-expanded={showJson}
                onClick={() => setShowJson((v) => !v)}
                className="inline-flex cursor-pointer items-center gap-1 text-xs text-ds-muted hover:text-ds-foreground"
              >
                {showJson ? (
                  <ChevronDown className="size-3.5" aria-hidden="true" />
                ) : (
                  <ChevronRight className="size-3.5" aria-hidden="true" />
                )}
                <span>Compiled archway.transform/1 JSON</span>
              </button>
            </div>

            {showJson ? (
              <pre className="aui-mono max-h-60 overflow-auto rounded-ds-sm border border-ds-line bg-ds-subtle p-3 text-[0.6875rem] leading-relaxed text-ds-foreground">
                {compiledPreview.ok && compiledPreview.transform
                  ? JSON.stringify(compiledPreview.transform, null, 2)
                  : compiledPreview.ok
                    ? "// No active field mappings (config.transform omitted)"
                    : "// Fix validation errors above to preview compiled spec"}
              </pre>
            ) : null}

            <ErrorAlert error={error} />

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
                onClick={() => void save()}
              >
                <Save className="size-3.5" aria-hidden="true" />
                {saving ? "Saving…" : "Save field mappings"}
              </Button>
            </div>
          </>
        )}
      </CardContent>
    </Card>
  );
}
