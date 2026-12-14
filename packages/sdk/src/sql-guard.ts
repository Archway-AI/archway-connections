// Read-only SQL guard for Reverse ETL queries (defense-in-depth alongside Postgres `BEGIN TRANSACTION READ ONLY` and ClickHouse `readonly=1`).
// Shared by @archwayai/connections-server (execution) and @archwayai/connections-mcp (offline agent/CLI validation).
export const MAX_RETL_SQL_LENGTH = 16_384;

const FORBIDDEN_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "DROP",
  "ALTER",
  "TRUNCATE",
  "CREATE",
  "GRANT",
  "REVOKE",
  "COPY",
  "CALL",
  "DO",
  "EXECUTE",
  "PREPARE",
  "DEALLOCATE",
  "SET",
  "RESET",
  "VACUUM",
  "ANALYZE",
  "CLUSTER",
  "LOCK",
  "LISTEN",
  "NOTIFY",
  "LOAD",
  "SECURITY",
  "INTO",
]);

const FORBIDDEN_FUNCTIONS = new Set([
  "PG_READ_FILE",
  "PG_READ_BINARY_FILE",
  "PG_LS_DIR",
  "PG_STAT_FILE",
  "LO_IMPORT",
  "LO_EXPORT",
  "DBLINK",
  "DBLINK_EXEC",
  "PG_SLEEP",
  "PG_TERMINATE_BACKEND",
  "PG_CANCEL_BACKEND",
]);

/**
 * Strips SQL comments and replaces single-quoted string literals with empty quotes so keyword/semicolon checks
 * never miss injected statements and never false-positive on harmless string values.
 * Rejects dollar-quoting (`$$` / `$tag$`) and unterminated quotes/comments.
 */
function stripCommentsAndLiterals(raw: string): { ok: true; skeleton: string; semiPositions: number[]; lastCodeIdx: number } | { ok: false; error: string } {
  let out = "";
  const semiPositions: number[] = [];
  let lastCodeIdx = -1;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i]!;
    const next = raw[i + 1];

    // Whitespace (does not advance lastCodeIdx)
    if (/\s/.test(ch)) {
      out += ch;
      i++;
      continue;
    }
    // Line comment
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i++;
      out += " ";
      continue;
    }
    // Block comment
    if (ch === "/" && next === "*") {
      const end = raw.indexOf("*/", i + 2);
      if (end < 0) return { ok: false, error: "unterminated SQL block comment" };
      i = end + 2;
      out += " ";
      continue;
    }
    // Single-quoted string literal (handles '' escapes and rejects backslash-escaped quotes outside standard conforming strings)
    if (ch === "'") {
      i++;
      while (i < raw.length) {
        if (raw[i] === "\\" && i + 1 < raw.length) {
          i += 2;
          continue;
        }
        if (raw[i] === "'") {
          if (raw[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      if (raw[i - 1] !== "'") return { ok: false, error: "unterminated SQL string literal" };
      lastCodeIdx = i - 1;
      out += "''";
      continue;
    }
    // Double-quoted identifier
    if (ch === '"') {
      let ident = '"';
      i++;
      while (i < raw.length) {
        if (raw[i] === '"') {
          if (raw[i + 1] === '"') {
            ident += '""';
            i += 2;
            continue;
          }
          ident += '"';
          i++;
          break;
        }
        ident += raw[i]!;
        i++;
      }
      if (!ident.endsWith('"') || ident.length < 2) return { ok: false, error: "unterminated SQL identifier" };
      lastCodeIdx = i - 1;
      out += ident;
      continue;
    }
    // Dollar-quoting (`$$` or `$tag$`) is rejected outright so statements cannot hide inside Postgres dollar strings.
    if (ch === "$") {
      const rest = raw.slice(i);
      if (/^\$[A-Za-z_0-9]*\$/.test(rest)) return { ok: false, error: "dollar-quoted SQL strings are not permitted" };
    }

    if (ch === ";") semiPositions.push(i);
    lastCodeIdx = i;
    out += ch;
    i++;
  }
  return { ok: true, skeleton: out, semiPositions, lastCodeIdx };
}

/** Validates a Reverse ETL SQL query and returns the cleaned single SELECT/WITH query (trailing semicolon stripped). */
export function validateReadOnlySql(raw: string): { ok: true; sql: string } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "query_sql must not be empty" };
  if (trimmed.length > MAX_RETL_SQL_LENGTH) return { ok: false, error: `query_sql exceeds ${MAX_RETL_SQL_LENGTH} characters` };

  const stripped = stripCommentsAndLiterals(trimmed);
  if (!stripped.ok) return stripped;

  if (stripped.semiPositions.length > 1) return { ok: false, error: "multiple SQL statements are not permitted" };
  if (stripped.semiPositions.length === 1 && stripped.semiPositions[0] !== stripped.lastCodeIdx) {
    return { ok: false, error: "multiple SQL statements are not permitted" };
  }

  const skeleton = stripped.skeleton.trim().replace(/;\s*$/, "").trim();
  if (!skeleton) return { ok: false, error: "query_sql contains no SQL statement" };
  if (skeleton.includes(";")) return { ok: false, error: "multiple SQL statements are not permitted" };

  const firstWord = /^[A-Za-z_]+/.exec(skeleton)?.[0]?.toUpperCase();
  if (firstWord !== "SELECT" && firstWord !== "WITH") {
    return { ok: false, error: "query_sql must be a read-only SELECT or WITH query" };
  }

  // Block forbidden functions even when double-quoted (e.g. SELECT "pg_read_file"('/etc/passwd') or pg_catalog."pg_sleep"(10)),
  // while still allowing harmless quoted column identifiers like SELECT "update" FROM t.
  for (const match of skeleton.matchAll(/"((?:[^"]|"")*)"\s*\(/g)) {
    const fnName = match[1]!.replace(/""/g, '"').toUpperCase();
    if (FORBIDDEN_FUNCTIONS.has(fnName)) return { ok: false, error: `forbidden SQL function: ${fnName}` };
  }

  // Strip double-quoted identifiers when checking keywords so column names like "update" or "set" don't false-positive,
  // while checking all unquoted identifiers and function calls strictly.
  const unquoted = skeleton.replace(/"(?:[^"]|"")*"/g, " ");
  for (const match of unquoted.matchAll(/\b([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    const word = match[1]!.toUpperCase();
    if (FORBIDDEN_KEYWORDS.has(word)) return { ok: false, error: `forbidden SQL keyword: ${word}` };
    if (FORBIDDEN_FUNCTIONS.has(word)) return { ok: false, error: `forbidden SQL function: ${word}` };
  }

  // Strip the single trailing statement terminator even when followed by SQL comments (e.g. `SELECT 1; -- note`).
  const semiIdx = stripped.semiPositions[0];
  const cleaned = semiIdx !== undefined ? `${trimmed.slice(0, semiIdx)} ${trimmed.slice(semiIdx + 1)}`.trim() : trimmed;
  return { ok: true, sql: cleaned };
}
