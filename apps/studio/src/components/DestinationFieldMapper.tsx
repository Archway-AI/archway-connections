"use client";

import { type ReactNode, useMemo, useRef, useState } from "react";
import { ChevronRight, Trash2 } from "lucide-react";
import {
  Button,
  Disclosure,
  Card,
  CardContent,
  Input,
  SelectField,
  Switch,
} from "@archwayai/ui/ui";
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

function savedRows(destination: DestinationRecord) {
  const mapping = hydrateFieldMappingsFromConfig(destination.config);
  return mapping.kind === "hydrated" ? mapping.rows : [];
}

export function useFieldMappings(destination: DestinationRecord) {
  const hydrated = useMemo(() => hydrateFieldMappingsFromConfig(destination.config), [destination.config]);
  const [rows, setRows] = useState<readonly FieldMappingRow[]>(() =>
    hydrated.kind === "hydrated" && hydrated.rows.length > 0 ? hydrated.rows : [],
  );
  const [rowErrors, setRowErrors] = useState<Readonly<Record<string, string>>>({});
  const compiledPreview = useMemo(
    () => compileFieldMappingsToTransform(rows, hydrated.kind === "hydrated" ? hydrated.name : undefined),
    [rows, hydrated],
  );

  function prepare() {
    if (!compiledPreview.ok) {
      setRowErrors(compiledPreview.errors);
      return null;
    }
    const config = sanitizeConfigRecord(destination.config);
    if (compiledPreview.transform) config["transform"] = compiledPreview.transform;
    else delete config["transform"];
    return config;
  }
  return {
    rows,
    setRows,
    rowErrors,
    setRowErrors,
    hydrated,
    compiledPreview,
    prepare,
    dirty: JSON.stringify(rows) !== JSON.stringify(savedRows(destination)),
    accept: (saved: DestinationRecord) => {
      setRows(savedRows(saved));
      setRowErrors({});
    },
  };
}

function fieldName(path: string) {
  const name = path.split(".").at(-1)?.replaceAll("_", " ") || "Choose a field";
  return name.charAt(0).toUpperCase() + name.slice(1);
}

export function DestinationFieldMapper({
  children,
  conditions,
  sourceLabel,
  summary,
  fields,
  canWrite,
  saving,
}: {
  children: ReactNode;
  conditions: (details: ReactNode) => ReactNode;
  sourceLabel: string;
  summary: ReactNode;
  fields: ReturnType<typeof useFieldMappings>;
  canWrite: boolean;
  saving: boolean;
}) {
  const { rows, setRows, rowErrors, setRowErrors, hydrated } = fields;
  const [showPreview, setShowPreview] = useState(true);
  const advanced = useRef<HTMLDetailsElement>(null);
  const previews = useMemo(
    () => (showPreview ? previewFieldMappings(rows, SAMPLE_PREVIEW_EVENT) : {}),
    [rows, showPreview],
  );

  const updateRow = (id: string, patch: Partial<FieldMappingRow>) => {
    setRows((prev) => prev.map((row) => (row.id === id ? { ...row, ...patch } : row)));
    setRowErrors(({ [id]: _removed, ...rest }) => rest);
  };

  const addRow = () => {
    if (advanced.current) advanced.current.open = true;
    setRows((prev) => [...prev, createEmptyRow(prev.length)]);
  };

  const suggestDefaults = () => {
    setRows(SUGGESTED_COMMERCE_ROWS.map((r, i) => ({ ...r, id: `fm_s_${Date.now()}_${i}` })));
    setRowErrors({});
  };

  return (
    <>
    <Card className="min-w-0">
      <CardContent className="min-w-0 space-y-4">
        <div className="mb-0 flex flex-wrap items-center justify-between gap-2">
          <h3 className="text-sm font-semibold">Fields</h3>
          <span className="text-xs text-ds-muted">Sample from order {String((SAMPLE_PREVIEW_EVENT["properties"] as Record<string, unknown>)["order_id"])}</span>
        </div>
        {hydrated.kind === "complex" ? (
          <div className="space-y-2 rounded-ds-sm border border-ds-warning/40 bg-ds-warning-soft p-3.5 text-xs">
            <div className="flex flex-wrap items-center gap-2 font-medium text-ds-warning">
              <span>Advanced transform preserved ({hydrated.opCount} operations)</span>
            </div>
            <p className="text-ds-foreground">{hydrated.reason}</p>
          </div>
        ) : (
          <>
            <div className="divide-y divide-ds-line border-t border-ds-line text-sm">
              {rows.map((row) => (
                <div key={row.id} className="grid min-w-0 grid-cols-[1fr_auto_1fr_minmax(0,0.8fr)] items-center gap-3 py-2 break-words">
                  <span>{row.op === "set" ? "Fixed value" : row.op === "template" ? "Template" : fieldName(row.source || row.target)}</span>
                  <ChevronRight aria-hidden="true" className="size-4 text-ds-muted" />
                  <span>{row.target.split(".").at(-1) || "Choose a field"}</span>
                  {showPreview && previews[row.id] && <span className="text-right text-[13px] text-ds-muted">{row.op === "set" ? "Set" : previews[row.id]}</span>}
                  {rowErrors[row.id] && <p role="alert" className="col-span-full text-ds-danger">{rowErrors[row.id]}</p>}
                </div>
              ))}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={!canWrite || saving || rows.length >= 64}
                onClick={addRow}
                className="gap-1.5 text-ds-accent"
              >
                <span>Add field</span>
              </Button>

            <Button
              type="button"
              size="sm"
              variant="secondary"
              disabled={!canWrite || saving}
              onClick={suggestDefaults}
              className="gap-1.5"
            >
              <span>Suggest fields</span>
            </Button>
            </div>
          </>
        )}
        <p className="text-[13px] text-ds-muted">Selected source: {sourceLabel}</p>
      </CardContent>
    </Card>
    {conditions(
      <Disclosure ref={advanced} summary="For developers" openOnError>
        <div className="grid min-w-0 gap-3 text-sm">
          {summary}
          {hydrated.kind !== "complex" && <>
            <label className="flex cursor-pointer items-center gap-2 text-xs text-ds-muted">
              <Switch
                checked={showPreview}
                onCheckedChange={setShowPreview}
                aria-label="Show preview values"
              />
              <span>Show preview values</span>
            </label>

            {rows.length === 0 ? (
              <div className="rounded-ds-sm border border-dashed border-ds-line bg-ds-subtle/50 px-4 py-6 text-center text-xs text-ds-muted">
                No field mappings configured yet. Events pass straight to the adapter using its default
                schema, or add mapping rows below to reshape properties before delivery.
              </div>
            ) : (
              <div className="space-y-2.5">
                <div className="hidden grid-cols-[10rem_minmax(0,1fr)_auto_minmax(0,1fr)_auto] items-center gap-2 px-1 text-[0.6875rem] font-medium tracking-wide text-ds-muted lg:grid">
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
                      role="group"
                      aria-label="Field mapping"
                      aria-invalid={!!rowErr}
                      className={`space-y-2 rounded-ds-sm border p-3 ${
                        rowErr ? "border-ds-danger/60 bg-ds-danger-soft/30" : "border-ds-line bg-ds-subtle/40"
                      }`}
                    >
                      <div className="grid min-w-0 items-center gap-2 lg:grid-cols-[10rem_minmax(0,1fr)_auto_minmax(0,1fr)_auto]">
                        <SelectField
                          aria-label="Transform operation"
                          value={row.op}
                          disabled={!canWrite || saving}
                          onValueChange={(nextOp) => updateRow(row.id, { op: nextOp as FieldMappingOpKind })}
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
                            onValueChange={(v) => updateRow(row.id, { coerceTo: v as CoerceTarget })}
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

                        <div className="hidden justify-center text-ds-dim lg:flex" aria-hidden="true">
                          <ChevronRight className="size-3.5" />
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
                              onValueChange={(v) => updateRow(row.id, { normalize: v as HashNormalizeMode })}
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

                      {rowErr ? <p className="text-[0.6875rem] text-ds-danger">{rowErr}</p> : null}
                    </div>
                  );
                })}
              </div>
            )}

          </>}
          {children}
        </div>
      </Disclosure>
    )}
    </>
  );
}
