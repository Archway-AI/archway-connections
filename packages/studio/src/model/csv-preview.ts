// A local preview of a profile import CSV before upload: header plan, row count, first rows, and problems the server would refuse.
// Header rules mirror planImportHeader in packages/server/src/cdp/csv-io.ts. The server stays the authority; this only saves a round trip.

export const MAX_IMPORT_ROWS = 10_000;
export const MAX_IMPORT_BYTES = 8 * 1024 * 1024;
const MAX_TRAIT_COLUMNS = 100;
const TRAIT_KEY = /^[A-Za-z_][A-Za-z0-9_ .:-]{0,63}$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const IDENTIFIERS = new Set(["email", "phone", "external_id", "customer_id"]);
const CONSENT = new Set(["email_consent", "sms_consent"]);

export type CsvColumnRole = "identifier" | "consent" | "trait";

export interface CsvPreview {
  /** Set when the server would refuse the whole file. */
  readonly fatal: string | null;
  readonly columns: readonly { readonly name: string; readonly role: CsvColumnRole }[];
  readonly rowCount: number;
  readonly sample: readonly (readonly string[])[];
  /** Data rows (1-based, as the server numbers them) whose width differs from the header. */
  readonly widthMismatches: readonly number[];
  readonly bytes: number;
}

/** RFC 4180 records: quoted fields, doubled quotes, CRLF or LF. Returns null on an unterminated quote. */
export function parseCsvRecords(text: string): string[][] | null {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  let justClosedQuote = false;
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i += 1;
        } else {
          quoted = false;
          justClosedQuote = true;
        }
      } else cell += ch;
      continue;
    }
    if (justClosedQuote) {
      if (ch === ",") {
        row.push(cell);
        cell = "";
        justClosedQuote = false;
        continue;
      }
      if (ch === "\n" || ch === "\r") {
        if (ch === "\r" && text[i + 1] === "\n") i += 1;
        row.push(cell);
        rows.push(row);
        row = [];
        cell = "";
        justClosedQuote = false;
        continue;
      }
      return null;
    }
    if (ch === '"' && cell === "") quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i += 1;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (quoted) return null;
  if (cell !== "" || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => !(r.length === 1 && r[0] === ""));
}

function planHeader(header: readonly string[]): { readonly columns: CsvPreview["columns"]; readonly fatal: string | null } {
  const columns: { name: string; role: CsvColumnRole }[] = [];
  const seen = new Set<string>();
  let identifiers = 0;
  let traits = 0;
  for (const [index, raw] of header.entries()) {
    const name = raw.trim();
    const lower = name.toLowerCase();
    if (!name) return { columns, fatal: `Header column ${index + 1} is empty.` };
    if (seen.has(lower)) return { columns, fatal: `Header column "${name.slice(0, 64)}" appears more than once.` };
    seen.add(lower);
    if (IDENTIFIERS.has(lower)) {
      identifiers += 1;
      columns.push({ name, role: "identifier" });
    } else if (CONSENT.has(lower)) columns.push({ name, role: "consent" });
    else {
      if (!TRAIT_KEY.test(name) || FORBIDDEN_KEYS.has(name)) return { columns, fatal: `Header column ${index + 1} is not a valid trait name.` };
      traits += 1;
      columns.push({ name, role: "trait" });
    }
  }
  if (identifiers === 0) return { columns, fatal: "The header needs at least one of email, phone, external_id or customer_id." };
  if (traits > MAX_TRAIT_COLUMNS) return { columns, fatal: `The header has more than ${MAX_TRAIT_COLUMNS} trait columns.` };
  return { columns, fatal: null };
}

export function previewProfileCsv(text: string, sampleRows = 10): CsvPreview {
  const bytes = new TextEncoder().encode(text).byteLength;
  const base = { columns: [], rowCount: 0, sample: [], widthMismatches: [], bytes };
  if (bytes > MAX_IMPORT_BYTES) return { ...base, fatal: "The file is larger than 8 MiB." };
  const records = parseCsvRecords(text);
  if (!records) return { ...base, fatal: "A quoted field is never closed." };
  const [header, ...rows] = records;
  if (!header) return { ...base, fatal: "The file is empty." };
  const plan = planHeader(header);
  const widthMismatches: number[] = [];
  rows.forEach((r, i) => {
    if (r.length !== header.length && widthMismatches.length < 50) widthMismatches.push(i + 1);
  });
  const fatal = plan.fatal ?? (rows.length === 0 ? "The file has a header but no rows." : rows.length > MAX_IMPORT_ROWS ? `The file has more than ${MAX_IMPORT_ROWS} rows.` : null);
  return { fatal, columns: plan.columns, rowCount: rows.length, sample: rows.slice(0, sampleRows), widthMismatches, bytes };
}
