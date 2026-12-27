import { OptionalProfileColumns, type RetlSyncRow } from "./runner.ts";

// A matching snapshot cannot prove that future withdrawals will still reach the
// model. Only accept a projection edit whose source, row set and protected column
// bindings we can compare directly. The driver's read-only SQL rules still apply.
const identifier = /^[A-Za-z_][A-Za-z_0-9]{0,62}$/;
type Binding = { source: string; transform?: string };

function projection(sql: string, key: string) {
  if (/[^\t\r\n -~]/.test(sql)) return null;
  const text = sql.trim().replace(/;$/, "").trim().replace(/[ \t\r\n]+/g, " ");
  const select = /^select (.+?) (from .+)$/i.exec(text);
  if (!select) return null;
  const fields = new Map<string, Binding>();
  for (const item of select[1]!.split(",")) {
    const plain = /^(\w+)(?: as (\w+))?$/i.exec(item.trim());
    const fn = /^(upper|lower|trim) ?\( ?(\w+) ?\) as (\w+)$/i.exec(item.trim());
    const input = plain?.[1] ?? fn?.[2];
    const name = plain?.[2] ?? fn?.[3] ?? input;
    if (!input || !name || !identifier.test(input) || !identifier.test(name)) return null;
    if (/^(?:null|true|false|user|current_\w+|session_user|localtime|localtimestamp)$/i.test(input)) return null;
    const output = name.toLowerCase();
    if (fields.has(output)) return null;
    fields.set(output, { source: input.toLowerCase(), transform: fn?.[1]?.toLowerCase() });
  }
  const tail = select[2]!;
  const table = /^from ([\w.]+)(?: where (\w+) in ?\(([^()]+)\))?(?: order by (\w+)(?: (?:asc|desc))?)?$/i.exec(tail);
  if (!table) return null;
  const parts = table[1]!.split(".");
  if (parts.length > 3 || !parts.every(part => identifier.test(part))) return null;
  const sourceKey = fields.get(key)?.source;
  if (!sourceKey) return null;
  if (table[2]) {
    if (table[2].toLowerCase() !== sourceKey) return null;
    if (!table[3]!.split(",").every(id => /^(?:[0-9]+|'[A-Za-z0-9_.-]+')$/.test(id.trim()))) return null;
  }
  if (table[4] && table[4].toLowerCase() !== key) return null;
  return { fields, tail };
}

export function preservesModelInputs(sync: RetlSyncRow, sql: string): boolean {
  const mapping = sync.columnMapping;
  const key = sync.primaryKeyColumn.toLowerCase();
  const before = projection(sync.querySql, key);
  const after = projection(sql, key);
  if (!before || !after || before.tail !== after.tail || before.fields.size !== after.fields.size) return false;

  const fixed = new Set([key, mapping.user_id ?? key, mapping.email!, mapping.consent_scope!].map(s => s.toLowerCase()));
  const reserved = new Set(fixed);
  for (const field of fixed) {
    const original = before.fields.get(field);
    const proposed = after.fields.get(field);
    if (!original || !proposed || original.transform || proposed.transform || original.source !== proposed.source) return false;
    reserved.add(original.source);
  }
  const editable = new Set(Object.values(mapping.traits ?? {}).map(name => name.toLowerCase()));
  for (const field of OptionalProfileColumns.keyof().options) {
    const name = mapping[field];
    if (name) editable.add(name.toLowerCase());
  }
  for (const [field, original] of before.fields) {
    const proposed = after.fields.get(field);
    if (!proposed) return false;
    if (editable.has(field)) {
      if (reserved.has(original.source) || reserved.has(proposed.source)) return false;
    } else if (original.source !== proposed.source || original.transform !== proposed.transform) return false;
  }
  return true;
}
