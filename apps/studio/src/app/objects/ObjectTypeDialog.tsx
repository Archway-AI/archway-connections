"use client";

import { useRef, useState } from "react";
import { Lock, TriangleAlert, X } from "lucide-react";
import { DialogFooter, Button, Checkbox, Input } from "@archwayai/ui/ui";
import {
  OBJECT_FIELD_NAME_RE,
  OBJECT_FIELD_TYPES,
  OBJECT_TYPE_SLUG_RE,
  type ObjectFieldSpec,
  type ObjectFieldType,
  type ObjectTypeRecord,
  type ObjectTypeUpsertBody,
} from "../../lib/cdp-types.ts";
import { cdpWrite, newIdempotencyKey, StudioWriteError } from "../../lib/cdp-write-client.ts";
import { ErrorAlert, Field, isPlainRecord, Modal, NativeSelect, useAction } from "../audiences/write-ui.tsx";

const FIELD_TYPE_LABELS: Readonly<Record<ObjectFieldType, string>> = {
  string: "Text",
  number: "Number",
  integer: "Whole number",
  boolean: "Yes or no",
  date: "Date",
  datetime: "Date and time",
};

interface FieldRow {
  readonly key: number;
  readonly name: string;
  readonly type: ObjectFieldType;
  readonly required: boolean;
}

function rowsFrom(type: ObjectTypeRecord | undefined): FieldRow[] {
  if (!type) return [{ key: 0, name: "", type: "string", required: false }];
  return Object.entries(type.fields).map(([name, spec], key) => ({
    key,
    name,
    type: spec.type,
    required: spec.required,
  }));
}

function changeLines(body: Readonly<Record<string, unknown>> | null): string[] {
  const raw = body?.["changes"];
  if (!Array.isArray(raw)) return [];
  return (raw as unknown[]).map((c) => {
    if (typeof c === "string") return c;
    if (isPlainRecord(c)) {
      const field = typeof c["field"] === "string" ? `${c["field"]}: ` : "";
      const msg =
        typeof c["message"] === "string"
          ? c["message"]
          : typeof c["change"] === "string"
            ? c["change"]
            : JSON.stringify(c);
      return `${field}${msg}`;
    }
    return String(c);
  });
}

export function ObjectTypeDialog({
  existing,
  takenSlugs,
  locked,
  workspaceId,
  onClose,
  onSaved,
}: {
  readonly existing?: ObjectTypeRecord | undefined;
  /** Slugs already in use. The server upserts on slug, so create mode refuses them. */
  readonly takenSlugs: readonly string[];
  readonly locked: boolean;
  readonly workspaceId: string | null;
  readonly onClose: () => void;
  readonly onSaved: (slug: string) => void;
}) {
  const edit = existing !== undefined;
  const action = useAction();
  const nextKey = useRef(100);
  const [slug, setSlug] = useState(existing?.slug ?? "");
  const [name, setName] = useState(existing?.name ?? "");
  const [editingFields, setEditingFields] = useState<ReadonlySet<number>>(new Set());
  const [rows, setRows] = useState<FieldRow[]>(() => rowsFrom(existing));
  const [errors, setErrors] = useState<readonly string[]>([]);
  const [changes, setChanges] = useState<readonly string[]>([]);

  const patchRow = (key: number, patch: Partial<Omit<FieldRow, "key">>) =>
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, ...patch } : r)));

  const submit = async () => {
    const problems: string[] = [];
    if (!OBJECT_TYPE_SLUG_RE.test(slug)) {
      problems.push("Slug starts with a lowercase letter and uses lowercase letters, digits and underscores (up to 63 characters).");
    }
    if (!edit && takenSlugs.includes(slug)) {
      problems.push(`A type with slug "${slug}" already exists. Saving would replace its name and fields. Edit that type instead.`);
    }
    if (name.trim().length < 1) problems.push("Name is required.");
    const FORBIDDEN_FIELD_NAMES = new Set(["__proto__", "constructor", "prototype"]);
    const fields = Object.create(null) as Record<string, ObjectFieldSpec>;
    for (const row of rows) {
      if (!OBJECT_FIELD_NAME_RE.test(row.name) || FORBIDDEN_FIELD_NAMES.has(row.name)) {
        problems.push(`Field name "${row.name}" must be a valid lower_snake_case identifier and not a reserved name.`);
        continue;
      }
      if (Object.hasOwn(fields, row.name)) {
        problems.push(`Field name "${row.name}" appears more than once.`);
        continue;
      }
      Object.defineProperty(fields, row.name, { value: { type: row.type, required: row.required }, enumerable: true, configurable: true, writable: true });
    }
    if (rows.length === 0) problems.push("Add at least one field.");
    setErrors(problems);
    setChanges([]);
    if (problems.length > 0) return;

    const body: ObjectTypeUpsertBody = { slug, name: name.trim(), fields };
    const key = newIdempotencyKey("object-type");
    const ok = await action.run(async () => {
      try {
        await cdpWrite("/api/studio/objects", { method: "POST", workspaceId, json: body, idempotencyKey: key });
        return true;
      } catch (err) {
        if (err instanceof StudioWriteError && err.status === 409 && err.code === "fields_incompatible") {
          setChanges(changeLines(err.body));
        }
        throw err;
      }
    });
    if (ok) onSaved(slug);
  };

  return (
    <Modal
      width="max-w-[560px]"
      open
      onClose={onClose}
      title={edit ? "Edit record type" : "New record type"}
      description={edit ? "The saved short name is fixed." : "A record type describes your own records, such as bookings or repairs."}
    >
      <form
        className={edit ? "space-y-4" : "space-y-2.5"}
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className={edit ? "grid gap-3" : "grid gap-3 sm:grid-cols-2"}>
          <Field label="Name" htmlFor="object-name">
            <Input id="object-name" value={name} maxLength={128} onChange={(e) => setName(e.target.value)} />
          </Field>
          {edit ? (
            <div className="flex items-center justify-between gap-2 text-sm">
              <span className="pl-4 text-[13px] text-ds-muted">Short name</span><span className="break-all">{slug}</span>
            </div>
          ) : <Field label="Short name" htmlFor="object-slug" hint="Cannot change later">
            <Input
              id="object-slug"
              value={slug}
              maxLength={63}
              onChange={(e) => setSlug(e.target.value)}
            />
          </Field>}
        </div>

        <fieldset className="min-w-0 space-y-2.5">
          <legend className="sr-only">Fields</legend>
          <div className={edit ? "rounded-ds-md border border-ds-line px-3 py-2" : "space-y-2.5"}>
          {edit && <div className="grid grid-cols-[minmax(0,1.4fr)_1fr_4rem_5rem] sm:grid-cols-[1.5fr_1fr_1fr_8rem] gap-2 pb-2 text-xs text-ds-dim">
            <span>Field</span><span>Type</span><span>Required</span><span className="invisible">Edit</span>
          </div>}
          {rows.map((row, index) => edit && row.key < Object.keys(existing.fields).length && !editingFields.has(row.key) ? (
            <div key={row.key} className="grid grid-cols-[minmax(0,1.4fr)_1fr_4rem_5rem] sm:grid-cols-[1.5fr_1fr_1fr_8rem] items-center gap-2 border-t border-ds-line py-2 text-sm">
              <span className="break-words first-letter:uppercase">{row.name.replaceAll("_", " ")}</span>
              <span>{FIELD_TYPE_LABELS[row.type]}</span>
              <span>{row.required ? "Yes" : "No"}</span>
              <div className="flex flex-wrap justify-end gap-1">
                <Button size="sm" variant="ghost" type="button" className="px-1! text-ds-foreground!" aria-label={`Edit ${row.name}`}
                  onClick={() => setEditingFields(new Set([...editingFields, row.key]))}>Edit</Button>
                <Button size="sm" variant="ghost" type="button" className="px-1!" disabled={locked} aria-label={`Remove field ${index + 1}`}
                  onClick={() => setRows(prev => prev.filter(r => r.key !== row.key))}>{locked && <Lock className="size-3 shrink-0" aria-hidden="true" />}Remove</Button>
              </div>
            </div>
          ) : (
            <div key={row.key} className="grid grid-cols-[minmax(0,1fr)_auto] items-center gap-2 sm:grid-cols-[minmax(0,1fr)_8.125rem_auto_auto]">
              <Input
                aria-label={`Field ${index + 1} name`}
                value={row.name}
                placeholder="Field name"
                maxLength={63}
                onChange={(e) => patchRow(row.key, { name: e.target.value })}
              />
              <NativeSelect
                aria-label={`Field ${index + 1} type`}
                value={row.type}
                onChange={(e) => {
                  const next = OBJECT_FIELD_TYPES.find((t) => t === e.target.value);
                  if (next) patchRow(row.key, { type: next });
                }}
              >
                {OBJECT_FIELD_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {FIELD_TYPE_LABELS[t]}
                  </option>
                ))}
              </NativeSelect>
              <div className="flex items-center gap-1.5">
                <Checkbox
                  id={`field-required-${row.key}`}
                  checked={row.required}
                  onCheckedChange={(v) => patchRow(row.key, { required: v === true })}
                />
                <label htmlFor={`field-required-${row.key}`} className="text-[13px] text-ds-muted">
                  Required
                </label>
              </div>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="justify-self-end sm:px-0"
                disabled={locked && edit && row.key < Object.keys(existing.fields).length}
                aria-label={`Remove field ${index + 1}`}
                onClick={() => setRows((prev) => prev.filter((r) => r.key !== row.key))}
              >
                <X className="size-3.5" aria-hidden="true" />
              </Button>
            </div>
          ))}
          </div>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            className="gap-1"
            onClick={() => {
              nextKey.current += 1;
              const key = nextKey.current;
              setRows((prev) => [...prev, { key, name: "", type: "string", required: false }]);
            }}
          >
            <span>Add field</span>
          </Button>
        </fieldset>

        {locked ? (
          <p role="note" className="flex items-center gap-2 rounded-ds-md border border-ds-line bg-ds-subtle px-4 py-3 text-sm font-medium">
            <TriangleAlert aria-hidden="true" className="size-4 shrink-0 text-ds-warning" /> Existing records limit field changes.
          </p>
        ) : null}
        {errors.length > 0 ? (
          <ul role="alert" className="list-disc space-y-0.5 pl-5 text-xs text-ds-danger">
            {errors.map((e) => (
              <li key={e}>{e}</li>
            ))}
          </ul>
        ) : null}
        {changes.length > 0 ? (
          <div role="alert" className="space-y-1 rounded-ds-sm border border-ds-danger/40 bg-ds-danger-soft px-3 py-2 text-xs text-ds-danger">
            <p>
              The schema is locked because this type already has records. These changes would break them:
            </p>
            <ul className="list-disc pl-5">
              {changes.map((c) => (
                <li key={c}>{c}</li>
              ))}
            </ul>
          </div>
        ) : null}
        <ErrorAlert code={action.code} message={changes.length > 0 ? null : action.error} />

        <DialogFooter>
          <Button type="button" variant="secondary" size="sm" onClick={onClose} disabled={action.pending}>
            {edit ? "Discard" : "Cancel"}
          </Button>
          <Button type="submit" variant="primary" size="sm" disabled={action.pending}>
            {action.pending ? "Saving…" : edit ? "Save" : "Create record type"}
          </Button>
        </DialogFooter>
      </form>
    </Modal>
  );
}
