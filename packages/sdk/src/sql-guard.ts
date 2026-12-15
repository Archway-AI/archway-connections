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
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
]);

const FORBIDDEN_FUNCTIONS = new Set([
  // PostgreSQL filesystem, network, config, dynamic-SQL, large-object, lock, and sleep functions
  "PG_READ_FILE",
  "PG_READ_BINARY_FILE",
  "PG_LS_DIR",
  "PG_LS_LOGDIR",
  "PG_LS_WALDIR",
  "PG_LS_TMPDIR",
  "PG_LS_ARCHIVE_STATUSDIR",
  "PG_STAT_FILE",
  "PG_RELOAD_CONF",
  "PG_ROTATE_LOGFILE",
  "SET_CONFIG",
  "QUERY_TO_XML",
  "QUERY_TO_XML_AND_XMLSCHEMA",
  "QUERY_TO_XMLSCHEMA",
  "TABLE_TO_XML",
  "TABLE_TO_XML_AND_XMLSCHEMA",
  "DATABASE_TO_XML",
  "SCHEMA_TO_XML",
  "LO_IMPORT",
  "LO_EXPORT",
  "LO_GET",
  "LO_PUT",
  "LO_FROM_BYTEA",
  "LO_UNLINK",
  "DBLINK",
  "DBLINK_EXEC",
  "DBLINK_CONNECT",
  "DBLINK_CONNECT_U",
  "DBLINK_SEND_QUERY",
  "DBLINK_OPEN",
  "DBLINK_GET_RESULT",
  "PG_SLEEP",
  "PG_SLEEP_FOR",
  "PG_SLEEP_UNTIL",
  "PG_TERMINATE_BACKEND",
  "PG_CANCEL_BACKEND",
  "PG_ADVISORY_LOCK",
  "PG_ADVISORY_LOCK_SHARED",
  "PG_ADVISORY_XACT_LOCK",
  "PG_ADVISORY_XACT_LOCK_SHARED",
  "PG_TRY_ADVISORY_LOCK",
  "PG_TRY_ADVISORY_XACT_LOCK",
  // ClickHouse external-source, filesystem, network, execution, and sleep table functions
  "URL",
  "URLCLUSTER",
  "REMOTE",
  "REMOTESECURE",
  "FILE",
  "FILECLUSTER",
  "S3",
  "S3CLUSTER",
  "GCS",
  "HDFS",
  "HDFSCLUSTER",
  "MYSQL",
  "POSTGRESQL",
  "JDBC",
  "ODBC",
  "MONGODB",
  "REDIS",
  "SQLITE",
  "EXECUTABLE",
  "EXECUTABLEPOOL",
  "ICEBERG",
  "ICEBERGS3",
  "DELTALAKE",
  "HUDI",
  "AZUREBLOBSTORAGE",
  "INPUT",
  "CLUSTERALLREPLICAS",
  "SLEEP",
  "SLEEPEACHROW",
  "ADDRESSSTOLINE",
  "DEMANGLE",
]);

/**
 * Strips SQL comments and replaces standard single-quoted string literals with empty quotes so keyword/semicolon checks
 * stay synchronized with PostgreSQL (`standard_conforming_strings = on`, nested block comments) and ClickHouse (backtick identifiers).
 * Rejects dollar-quoting (`$$`/`$tag$`), PostgreSQL escape/Unicode literals (`E'...'`, `U&'...'`, `U&"..."`), and unterminated quotes/comments.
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
    // Line comment (`--`)
    if (ch === "-" && next === "-") {
      i += 2;
      while (i < raw.length && raw[i] !== "\n") i++;
      out += " ";
      continue;
    }
    // Reject ClickHouse-specific line comment forms (`//`, `#!`, `# ` / `#\t` / `#\r` / `#\n` / trailing `#`)
    // so PostgreSQL and ClickHouse lexers can never disagree on comment boundaries (while keeping Postgres `#>` / `#>>`).
    if (ch === "/" && next === "/") {
      return { ok: false, error: "C-style line comments (//) are not permitted; use -- instead" };
    }
    if (ch === "#" && (next === undefined || next === "!" || /\s/.test(next))) {
      return { ok: false, error: "hash line comments (#) are not permitted; use -- instead" };
    }
    // Block comment: reject nested `/*` outright so PostgreSQL (which nests) and ClickHouse (which does not)
    // can never disagree on where a block comment terminates.
    if (ch === "/" && next === "*") {
      i += 2;
      let closed = false;
      while (i < raw.length) {
        if (raw[i] === "/" && raw[i + 1] === "*") {
          return { ok: false, error: "nested SQL block comments are not permitted" };
        }
        if (raw[i] === "*" && raw[i + 1] === "/") {
          i += 2;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return { ok: false, error: "unterminated SQL block comment" };
      out += " ";
      continue;
    }
    // Reject stray closing block comment delimiter
    if (ch === "*" && next === "/") {
      return { ok: false, error: "unexpected SQL block comment terminator" };
    }
    // Reject PostgreSQL escape strings (`E'...'`) and Unicode-escaped strings/identifiers (`U&'...'`, `U&"..."`)
    // that desynchronize lexical scanning from server-side parsing.
    const prev = i > 0 ? raw[i - 1]! : "";
    const atWordBoundary = !/[A-Za-z0-9_$]/.test(prev);
    if (atWordBoundary && (ch === "E" || ch === "e") && next === "'") {
      return { ok: false, error: "PostgreSQL escape string literals (E'...') are not permitted" };
    }
    if (atWordBoundary && (ch === "U" || ch === "u") && next === "&" && (raw[i + 2] === "'" || raw[i + 2] === '"')) {
      return { ok: false, error: "Unicode-escaped SQL literals/identifiers (U&...) are not permitted" };
    }
    // Single-quoted string literal: allow SQL-standard `''` escaping and reject `\'` so PostgreSQL
    // (`standard_conforming_strings = on`) and ClickHouse (backslash escapes) can never disagree on string termination.
    if (ch === "'") {
      i++;
      let closed = false;
      while (i < raw.length) {
        if (raw[i] === "\\" && raw[i + 1] === "'") {
          return { ok: false, error: "backslash-escaped quotes in SQL string literals are not permitted; use '' instead" };
        }
        if (raw[i] === "'") {
          if (raw[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return { ok: false, error: "unterminated SQL string literal" };
      lastCodeIdx = i - 1;
      out += "''";
      continue;
    }
    // Double-quoted identifier: reject `\"` so ClickHouse (which honors backslash escapes inside `"..."`)
    // and PostgreSQL (which only uses `""`) can never disagree on identifier termination.
    if (ch === '"') {
      let ident = '"';
      i++;
      let closed = false;
      while (i < raw.length) {
        if (raw[i] === "\\" && raw[i + 1] === '"') {
          return { ok: false, error: 'backslash-escaped quotes in SQL identifiers are not permitted; use "" instead' };
        }
        if (raw[i] === '"') {
          if (raw[i + 1] === '"') {
            ident += '""';
            i += 2;
            continue;
          }
          ident += '"';
          i++;
          closed = true;
          break;
        }
        ident += raw[i]!;
        i++;
      }
      if (!closed || ident.length < 2) return { ok: false, error: "unterminated SQL identifier" };
      lastCodeIdx = i - 1;
      out += ident;
      continue;
    }
    // Backtick-quoted identifier (ClickHouse): reject `` \` `` to prevent lexer-differential breakouts.
    if (ch === "`") {
      let ident = "`";
      i++;
      let closed = false;
      while (i < raw.length) {
        if (raw[i] === "\\" && raw[i + 1] === "`") {
          return { ok: false, error: "backslash-escaped backticks in SQL identifiers are not permitted; use `` instead" };
        }
        if (raw[i] === "`") {
          if (raw[i + 1] === "`") {
            ident += "``";
            i += 2;
            continue;
          }
          ident += "`";
          i++;
          closed = true;
          break;
        }
        ident += raw[i]!;
        i++;
      }
      if (!closed || ident.length < 2) return { ok: false, error: "unterminated SQL identifier" };
      lastCodeIdx = i - 1;
      out += ident;
      continue;
    }
    // Dollar-quoting (`$$` or `$tag$` including PostgreSQL non-ASCII UTF-8 tag bytes 0x80..0xFF) is rejected outright
    // so statements or forbidden functions cannot hide inside Postgres dollar strings.
    if (ch === "$") {
      const rest = raw.slice(i);
      if (/^\$(?:[A-Za-z_0-9]|[^\x00-\x7F])*\$/.test(rest)) { // eslint-disable-line no-control-regex
        return { ok: false, error: "dollar-quoted SQL strings are not permitted" };
      }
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

  // Block forbidden functions even when double-quoted (Postgres) or backtick-quoted (ClickHouse),
  // while still allowing harmless quoted column identifiers like SELECT "update" FROM t.
  for (const match of skeleton.matchAll(/"((?:[^"]|"")*)"\s*\(/g)) {
    const fnName = match[1]!.replace(/""/g, '"').toUpperCase();
    if (FORBIDDEN_FUNCTIONS.has(fnName)) return { ok: false, error: `forbidden SQL function: ${fnName}` };
  }
  for (const match of skeleton.matchAll(/`((?:[^`]|``)*)`\s*\(/g)) {
    const fnName = match[1]!.replace(/``/g, "`").toUpperCase();
    if (FORBIDDEN_FUNCTIONS.has(fnName)) return { ok: false, error: `forbidden SQL function: ${fnName}` };
  }

  // Strip quoted identifiers when checking keywords so column names like "update" or `set` don't false-positive,
  // while checking all unquoted identifiers and function calls strictly.
  const unquoted = skeleton.replace(/"(?:[^"]|"")*"/g, " ").replace(/`(?:[^`]|``)*`/g, " ");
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

/** External warehouse API dialects share a stricter policy for syntax with divergent lexer rules. */
export function validateExternalWarehouseSql(
  raw: string, validate: typeof validateReadOnlySql = validateReadOnlySql,
): ReturnType<typeof validateReadOnlySql> {
  const unsafe = /[\\\r#]|\x60{2}|'{3}|"{3}|--|\/\*|\bSYSTEM\$|\b(?:EXTERNAL_QUERY|READ_FILES|AI_QUERY|TO_QUERY)\b/i;
  if (raw.includes("\0") || unsafe.test(raw)) {
    return { ok: false, error: "unsupported SQL syntax; use scalar parameters and a single SELECT" };
  }
  const checked = validate(raw);
  return checked.ok ? checked : { ok: false, error: "only a single read-only SELECT is permitted" };
}
