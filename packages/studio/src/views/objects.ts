// Custom objects: typed record schemas (subscriptions, loyalty cards, ...), a record browser and record upserts.

import type { JsonRecord, ObjectFieldDef, ObjectFieldType, ObjectRecord, ObjectRecordInput, ObjectType } from "../api-client.ts";
import { isCdpDisabled, OBJECT_FIELD_TYPES, StudioApiError } from "../api-client.ts";
import { actionButton, badge, button, el, empty, field, input, json, metrics, replace, select, table, tableLoading, when } from "../dom.ts";
import { OBJECT_TYPE_SLUG } from "../model/audience-builder.ts";
import { eventLabel } from "../model/operator-labels.ts";
import type { ViewContext } from "./context.ts";
import { cdpDisabledState, section } from "./context.ts";

const FIELD_NAME = /^[a-z_][a-z0-9_]*$/;
const PAGE = 25;
const MAX_BATCH = 500;

interface FieldDraft { name: string; type: ObjectFieldType; required: boolean }

function parseJson(text: string): { readonly ok: true; readonly value: unknown } | { readonly ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

const isRecord = (value: unknown): value is JsonRecord => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function objectsView(ctx: ViewContext): HTMLElement {
  const typeColumns = ["Record type", "Fields", "Schema", "Updated", ""];
  const root = el("div", { class: "stack" }, tableLoading(typeColumns));
  const typesBox = el("div", { class: "stack" });
  const formBox = el("div", { class: "stack" });
  const recordsBox = el("div", { class: "stack" });
  let types: readonly ObjectType[] = [];
  const locked = new Map<string, boolean>();
  let selected: ObjectType | null = null;

  const loadTypes = async () => {
    try {
      types = (await ctx.api.listObjectTypes()).types;
    } catch (err) {
      if (isCdpDisabled(err)) return replace(root, cdpDisabledState());
      replace(root, el("p", { role: "alert" }, "Could not load record types."), button("Try again", loadTypes, { class: "ghost" }));
      return ctx.fail(err, "load custom objects");
    }
    const checks = await Promise.allSettled(types.map((t) => ctx.api.listObjectRecords(t.slug, { limit: 1 })));
    types.forEach((t, i) => {
      const check = checks[i];
      if (check?.status === "fulfilled") locked.set(t.slug, check.value.records.length > 0);
    });
    replace(root, section("Record types", typesBox, formBox), recordsBox);
    renderTypes();
    if (selected) {
      const current = types.find((t) => t.slug === selected?.slug) ?? null;
      selected = current;
    }
    renderRecords();
  };

  const renderTypes = () => replace(typesBox,
    el("div", { class: "row inventory-actions" }, button("New record type", () => openForm(), { class: "primary" })),
    types.length ? table(typeColumns, types.map((t) => ({
      selected: selected?.slug === t.slug,
      onSelect: () => {
        selected = t;
        renderTypes();
        renderRecords();
      },
      cells: [el("span", { class: "table-name", title: t.name, tabindex: 0 }, t.name), Object.keys(t.fields).length,
        locked.get(t.slug) ? badge("schema locked", "warn") : locked.has(t.slug) ? badge("empty", "neutral") : "—", when(t.updated_at),
        actionButton("Edit", () => openForm(t), `Edit ${t.name}`)],
    }))) : empty("No record types yet. Create one to store subscriptions, loyalty cards or other records a profile owns."));

  const openForm = (existing?: ObjectType) => {
    const draft = {
      slug: existing?.slug ?? "", name: existing?.name ?? "",
      fields: Object.entries(existing?.fields ?? {}).map(([name, f]): FieldDraft => ({ name, type: f.type, required: f.required })),
    };
    if (!existing && draft.fields.length === 0) draft.fields.push({ name: "", type: "string", required: false });
    const fieldsBox = el("div", { class: "stack" });
    const problemBox = el("div", { class: "stack" });
    const renderFields = () => replace(fieldsBox, draft.fields.map((f, i) => el("div", { class: "row" },
      field("Field name", input({ value: f.name, class: "mono", autocomplete: "off", spellcheck: "false" }, (v) => { f.name = v; })),
      field("Type", select<ObjectFieldType>(OBJECT_FIELD_TYPES, f.type, (v) => { f.type = v; })),
      field("Required", select<"yes" | "no">([["no", "Optional"], ["yes", "Required"]], f.required ? "yes" : "no", (v) => { f.required = v === "yes"; })),
      button("Remove field", () => { draft.fields.splice(i, 1); renderFields(); }, { class: "ghost" }))));
    renderFields();

    const submit = async () => {
      const problems: string[] = [];
      const slug = draft.slug.trim();
      const name = draft.name.trim();
      if (!OBJECT_TYPE_SLUG.test(slug)) problems.push("Slug is lower_snake_case, starts with a letter, at most 63 characters.");
      if (!existing && types.some((t) => t.slug === slug)) problems.push(`A type with slug ${slug} already exists. Saving would replace its name and fields. Edit that type instead.`);
      if (!name || name.length > 128) problems.push("Name is 1 to 128 characters.");
      const FORBIDDEN_FIELD_NAMES = new Set(["__proto__", "constructor", "prototype"]);
      const names = draft.fields.map((f) => f.name.trim());
      if (names.some((n) => !FIELD_NAME.test(n) || FORBIDDEN_FIELD_NAMES.has(n))) problems.push("Every field name must be a valid non-reserved lower_snake_case identifier.");
      if (new Set(names).size !== names.length) problems.push("Field names must be unique.");
      if (problems.length) return replace(problemBox, el("ul", { class: "status error", role: "alert" }, problems.map((p) => el("li", undefined, p))));
      replace(problemBox);
      const fields = Object.create(null) as Record<string, ObjectFieldDef>;
      draft.fields.forEach((f, i) => {
        Object.defineProperty(fields, names[i]!, { value: { type: f.type, required: f.required }, enumerable: true, configurable: true, writable: true });
      });
      try {
        const saved = await ctx.api.putObjectType({ slug, name, fields });
        ctx.status(`Saved ${saved.name}.`, "ok");
        replace(formBox);
        selected = saved;
        await loadTypes();
      } catch (err) {
        if (err instanceof StudioApiError && err.serverError === "fields_incompatible") {
          const changes = isRecord(err.body) ? err.body["changes"] : undefined;
          return replace(problemBox,
            el("p", { class: "status warn", role: "alert" }, "Schema locked: this type already has records, and these changes would break them. Add optional fields, or create a new type."),
            changes === undefined ? null : json(changes));
        }
        ctx.fail(err, "save the object type");
      }
    };

    replace(formBox, el("div", { class: "card soft stack" },
      el("h3", undefined, existing ? `Edit ${existing.name}` : "New object type"),
      existing && locked.get(existing.slug) ? el("p", { class: "status warn" }, "This type has records. The server refuses changes that would invalidate them.") : null,
      el("div", { class: "row" },
        field("Slug", input({ value: draft.slug, class: "mono", autocomplete: "off", spellcheck: "false", ...(existing ? { readonly: true } : {}) }, (v) => { draft.slug = v; }),
          existing ? "Fixed once created." : "Used in audience conditions."),
        field("Name", input({ value: draft.name, autocomplete: "off" }, (v) => { draft.name = v; }))),
      el("h3", undefined, "Fields"),
      fieldsBox,
      button("Add field", () => { draft.fields.push({ name: "", type: "string", required: false }); renderFields(); }, { class: "ghost" }),
      problemBox,
      el("div", { class: "row" }, button(existing ? "Save type" : "Create type", () => void submit()), button("Cancel", () => replace(formBox), { class: "ghost" }))));
  };

  // Records of the selected type: profile filter, cursor paging, upsert.
  let profileFilter = "";
  let cursors: (string | undefined)[] = [undefined];
  let nextCursor: string | null = null;
  let rows: readonly ObjectRecord[] = [];
  const profileInput = input({ class: "record-filter", placeholder: "Filter by profile ID", "aria-label": "Filter by profile ID", autocomplete: "off", spellcheck: "false" }, (v) => { profileFilter = v.trim(); });
  const pageBox = el("div", { class: "stack" });
  let recordRequest = 0;

  const loadRecords = async () => {
    const type = selected;
    if (!type) return;
    const request = ++recordRequest;
    const columns = ["Record", "Profile", ...Object.keys(type.fields).map(eventLabel), "Updated"];
    replace(pageBox, tableLoading(columns));
    try {
      const page = await ctx.api.listObjectRecords(type.slug, { limit: PAGE, ...(cursors.at(-1) ? { cursor: cursors.at(-1)! } : {}), ...(profileFilter ? { profile_id: profileFilter } : {}) });
      if (request !== recordRequest) return;
      rows = page.records;
      nextCursor = page.next_cursor;
      locked.set(type.slug, locked.get(type.slug) === true || page.records.length > 0);
      renderPage();
    } catch (err) {
      if (request !== recordRequest) return;
      replace(pageBox, el("p", { role: "alert" }, "Could not load the records."), button("Try again", loadRecords, { class: "ghost" }));
      ctx.fail(err, "load records");
    }
  };
  const renderPage = () => {
    if (!selected) return;
    const attributes = Object.keys(selected.fields);
    replace(pageBox,
      rows.length ? table(["Record", "Profile", ...attributes.map(eventLabel), "Updated"], rows.map((r) => ({
        cells: [r.record_id, r.profile_id ?? "—", ...attributes.map((key) => {
          const value = r.attributes[key];
          if (typeof value === "boolean") return value ? "Yes" : "No";
          if (typeof value === "number" || typeof value === "string") {
            return el("span", { class: "table-name", title: String(value), tabindex: 0 }, value);
          }
          return value == null ? "—" : "See details";
        }), when(r.updated_at)],
      }))) : empty("No records."),
      el("div", { class: "row dialog-actions" },
        button("Previous", () => { cursors.pop(); void loadRecords(); }, { class: "ghost", disabled: cursors.length <= 1 }),
        button("Next", () => { if (nextCursor) { cursors.push(nextCursor); void loadRecords(); } }, { class: "ghost", disabled: !nextCursor })),
      rows.length ? el("details", undefined, el("summary", undefined, "For developers"),
        rows.map((record) => el("details", undefined, el("summary", undefined, record.record_id), json(record.attributes)))) : null);
  };

  const renderRecords = () => {
    const type = selected;
    recordRequest++;
    if (typesBox.parentElement) typesBox.parentElement.hidden = !!type;
    if (!type) return replace(recordsBox);
    cursors = [undefined];
    nextCursor = null;
    rows = [];
    replace(recordsBox, el("section", { class: "stack" },
      el("div", { class: "record-heading" },
        button("Record types", () => {
          selected = null;
          typesBox.hidden = false;
          renderTypes();
          renderRecords();
        }, { class: "ghost" }), "/", el("h2", undefined, type.name),
        button("Add records", () => renderUpsert(type), { class: "ghost" })),
      el("div", { class: "row" }, profileInput,
        button("Apply", () => { cursors = [undefined]; void loadRecords(); }, { class: "ghost" }),
        button("Clear", () => { profileInput.value = ""; profileFilter = ""; cursors = [undefined]; void loadRecords(); }, { class: "ghost" })),
      pageBox));
    typesBox.hidden = true;
    void loadRecords();
  };

  const renderUpsert = (type: ObjectType) => {
    let mode: "single" | "batch" = "single";
    const recordId = input({ class: "mono", autocomplete: "off", spellcheck: "false" });
    const profileId = input({ class: "mono", autocomplete: "off", spellcheck: "false", placeholder: "optional" });
    const attributes = el("textarea", { class: "mono", spellcheck: "false", "aria-label": "Attributes JSON" });
    attributes.value = "{}";
    const batch = el("textarea", { class: "record-batch", spellcheck: "false", "aria-label": "Records", placeholder: '[{"record_id": "sub_1", "profile_id": "…", "attributes": {"plan": "pro"}}]' });
    const outcome = el("div", { class: "stack", role: "status" });
    const singleBox = el("div", { class: "stack" }, el("div", { class: "row" }, field("Record id", recordId), field("Profile id", profileId)), field("Attributes (JSON object)", attributes));
    const batchBox = el("div", { class: "stack" },
      el("details", { class: "record-details" }, el("summary", undefined, "For developers"),
        el("p", { class: "muted" }, "Use a JSON array with a record ID and attributes for each row.")),
      field("Records", batch),
      el("p", { class: "muted" }, "If a row cannot be saved, the result identifies that row."));
    batchBox.hidden = true;
    const bad = (message: string) => replace(outcome, el("p", { class: "status error", role: "alert" }, message));

    const submit = async () => {
      if (save.disabled) return;
      save.disabled = true;
      cancel.disabled = true;
      replace(outcome);
      try {
        let result;
        if (mode === "single") {
          const id = recordId.value.trim();
          if (!id) return bad("Enter a record id.");
          const attrs = parseJson(attributes.value);
          if (!attrs.ok || !isRecord(attrs.value)) return bad("Attributes must be a JSON object.");
          const profile = profileId.value.trim();
          result = await ctx.api.upsertObjectRecord(type.slug, { record_id: id, ...(profile ? { profile_id: profile } : {}), attributes: attrs.value });
        } else {
          const parsed = parseJson(batch.value);
          if (!parsed.ok || !Array.isArray(parsed.value) || parsed.value.length < 1 || parsed.value.length > MAX_BATCH) return bad(`Enter a JSON array of 1 to ${MAX_BATCH} records.`);
          const records: ObjectRecordInput[] = [];
          for (const item of parsed.value as unknown[]) {
            if (!isRecord(item) || typeof item["record_id"] !== "string" || !item["record_id"]) return bad("Every record needs a record_id.");
            const attrs = item["attributes"];
            if (attrs !== undefined && !isRecord(attrs)) return bad("attributes must be an object.");
            const profile = item["profile_id"];
            if (profile !== undefined && typeof profile !== "string") return bad("profile_id must be text.");
            records.push({ record_id: item["record_id"], ...(profile ? { profile_id: profile } : {}), ...(attrs ? { attributes: attrs } : {}) });
          }
          result = await ctx.api.upsertObjectRecords(type.slug, records);
        }
        replace(outcome, metrics([["Created", result.created], ["Updated", result.updated], ["Unchanged", result.unchanged]]));
        ctx.status("Records saved.", "ok");
        locked.set(type.slug, true);
        renderTypes();
        cursors = [undefined];
        await loadRecords();
      } catch (err) {
        if (err instanceof StudioApiError && err.serverError === "invalid_records" && isRecord(err.body) && Array.isArray(err.body["records"])) {
          const items = (err.body["records"] as unknown[]).map((r) => {
            if (!isRecord(r)) return "Invalid record";
            const idx = typeof r["index"] === "number" ? `Item ${r["index"] + 1}: ` : "";
            const recId = typeof r["record_id"] === "string" && r["record_id"] ? `${r["record_id"]} - ` : "";
            const issues = Array.isArray(r["issues"]) ? (r["issues"] as unknown[]).filter((x): x is string => typeof x === "string").join("; ") : "invalid";
            return `${idx}${recId}${issues}`;
          });
          return replace(outcome, el("ul", { class: "status error", role: "alert" }, items.map((line) => el("li", undefined, line))));
        }
        bad("Could not save records. Check the record list before retrying.");
        ctx.fail(err, "save records");
      } finally {
        save.disabled = false;
        cancel.disabled = false;
      }
    };
    const save = button("Save records", () => void submit(), { class: "primary" });
    const cancel = button("Cancel", () => dialog.close(), { class: "ghost" });
    const chooseMode = (value: typeof mode) => {
      mode = value;
      singleBox.hidden = value !== "single";
      batchBox.hidden = value !== "batch";
      singleMode.setAttribute("aria-pressed", String(value === "single"));
      batchMode.setAttribute("aria-pressed", String(value === "batch"));
    };
    const singleMode = button("One record", () => chooseMode("single"), { "aria-pressed": "true" });
    const batchMode = button("Up to 500 at once", () => chooseMode("batch"), { "aria-pressed": "false" });
    const dialog = el("dialog", { class: "editor-dialog confirm-dialog", "aria-labelledby": "record-editor-title" },
      el("h2", { id: "record-editor-title" }, "Add or change records"),
      el("p", { class: "muted" }, "Existing records with matching IDs may be overwritten."),
      el("div", { class: "inventory-chips", role: "group", "aria-label": "Number of records" }, singleMode, batchMode),
      singleBox, batchBox,
      outcome,
      el("div", { class: "row dialog-actions" }, cancel, save));
    dialog.addEventListener("cancel", (event) => { if (save.disabled) event.preventDefault(); });
    dialog.addEventListener("close", () => dialog.remove());
    root.append(dialog);
    dialog.showModal();
  };

  void loadTypes();
  return root;
}
