#!/usr/bin/env node
/**
 * Zero-Postgres static PostgreSQL 18 schema, migration, SECURITY DEFINER, view, and privilege
 * manifest contract gate.
 *
 * Catches cross-file DB contract drift in ~50ms during `static` CI and local development before
 * running the multi-minute PostgreSQL 18 integration shards:
 *   1. Core migrations (`packages/server/migrations/*.sql`) match `meta/_journal.json` 1-to-1 with
 *      contiguous `idx`, strictly rising `when`, and zero duplicate 4-digit numeric prefixes.
 *   2. Pure optional-CDP migrations live under `packages/server/migrations/cdp/*.sql`, never
 *      collide with core `_journal.json`, and are all registered in `packages/server/src/db/client.ts`.
 *   3. Every `SECURITY DEFINER` function pins `SET search_path = pg_catalog, pg_temp` with
 *      `pg_temp` last (across final migration state, every migration from `0050` onward, every
 *      optional-CDP migration, and `packages/server/db/schema.sql`), revokes `PUBLIC` execute in
 *      the same migration, and stays 1-to-1 synchronized across `migrations/*.sql`,
 *      `packages/server/db/schema.sql`, `deploy/single-host/setup-app-role.sql`
 *      (`preauth_functions`), and `scripts/privilege-contract.mjs`.
 *   4. `admin_functions` in `setup-app-role.sql` stays 1-to-1 synchronized with `scripts/privilege-contract.mjs`.
 *   5. Every table in core and optional-CDP migration SQL files appears in `packages/server/db/schema.sql` with
 *      `COMMENT ON TABLE`, `ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`, and a canonical
 *      `archway_workspace_isolation` policy using `archway_workspace_id()` / `archway_is_system_scope()`.
 *   6. Every `CREATE VIEW` in `schema.sql` declares `security_invoker='true'` and is tracked in
 *      `scripts/privilege-contract.mjs`.
 *   7. Checked-in `packages/server/db/privileges-{core,cdp}.json` satisfy `assertPrivilegeContract()`
 *      against `packages/server/db/schema.sql`.
 *
 * Usage:
 *   node scripts/check-db-contracts.mjs [--root DIR]
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertPrivilegeContract,
  PRIVILEGE_ADMINISTRATORS,
  PRIVILEGE_DEFINERS,
  PRIVILEGE_VIEWS,
} from "./privilege-contract.mjs";

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const LEDGER_TABLES = new Set(["cdp_schema_migrations", "__drizzle_migrations"]);
const DEFINER_PG_TEMP_CUTOFF = 50;
const SCHEMA_IDENT_RE = /^[a-z_][a-z0-9_$]*$/;
const DOLLAR_TAG_RE = /^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/;

function parseCliArgs(argv) {
  let root = DEFAULT_ROOT;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--root") {
      const next = argv[i + 1];
      if (!next) throw new Error("--root requires a directory path");
      root = path.resolve(next);
      i += 1;
    } else if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/check-db-contracts.mjs [--root DIR]");
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }
  return { root };
}

function sortedDiff(expected, actual) {
  const missing = [...expected].filter((x) => !actual.has(x)).sort();
  const extra = [...actual].filter((x) => !expected.has(x)).sort();
  return { missing, extra };
}

function extractSqlStringArray(sqlText, varName) {
  const re = new RegExp(`${varName}\\s+text\\[\\]\\s*:=\\s*ARRAY\\[([\\s\\S]*?)\\];`, "m");
  const match = re.exec(sqlText);
  if (!match) return null;
  const items = [];
  for (const [, raw] of match[1].matchAll(/'([^']+)'/g)) {
    items.push(raw.trim());
  }
  return items;
}

function extractFnNameFromSignature(sig) {
  const cleaned = sig.replace(/^public\./, "").trim();
  const paren = cleaned.indexOf("(");
  return paren === -1 ? cleaned : cleaned.slice(0, paren).trim();
}

function splitDdlStatements(sqlText) {
  const statements = [];
  let buf = "";
  let i = 0;
  const len = sqlText.length;

  while (i < len) {
    const ch = sqlText[i];
    const next = i + 1 < len ? sqlText[i + 1] : "";

    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && sqlText[i] !== "\n") i += 1;
      buf += " ";
      continue;
    }

    if (ch === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < len && depth > 0) {
        if (sqlText[i] === "/" && sqlText[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (sqlText[i] === "*" && sqlText[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      buf += " ";
      continue;
    }

    if (ch === "$") {
      const m = DOLLAR_TAG_RE.exec(sqlText.slice(i));
      if (m) {
        const tag = m[0];
        const close = sqlText.indexOf(tag, i + tag.length);
        if (close !== -1) {
          buf += `${tag}${tag}`;
          i = close + tag.length;
          continue;
        }
      }
    }

    if (ch === "'" || ch === '"') {
      const quote = ch;
      buf += ch;
      i += 1;
      while (i < len) {
        const c = sqlText[i];
        buf += c;
        i += 1;
        if (c === quote) {
          if (sqlText[i] === quote) {
            buf += sqlText[i];
            i += 1;
          } else {
            break;
          }
        }
      }
      continue;
    }

    if (ch === ";") {
      const trimmed = buf.trim();
      if (trimmed.length > 0) statements.push(trimmed);
      buf = "";
      i += 1;
      continue;
    }

    buf += ch;
    i += 1;
  }

  const tail = buf.trim();
  if (tail.length > 0) statements.push(tail);
  return statements;
}

function parseSearchPathClause(text, startIdx) {
  const schemas = [];
  let i = startIdx;
  const len = text.length;
  const skipWs = () => {
    while (i < len && /\s/.test(text[i])) i += 1;
  };
  while (i < len) {
    skipWs();
    if (i >= len) break;
    const ch = text[i];
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i += 1;
      let val = "";
      while (i < len) {
        if (text[i] === quote) {
          if (text[i + 1] === quote) {
            val += quote;
            i += 2;
          } else {
            i += 1;
            break;
          }
        } else {
          val += text[i];
          i += 1;
        }
      }
      schemas.push(val.toLowerCase());
    } else {
      const identMatch = /^[A-Za-z_][A-Za-z0-9_$]*/.exec(text.slice(i));
      if (!identMatch) break;
      schemas.push(identMatch[0].toLowerCase());
      i += identMatch[0].length;
    }
    skipWs();
    if (text[i] === ",") {
      i += 1;
      continue;
    }
    break;
  }
  return schemas.length > 0 ? schemas : null;
}

function extractLastSearchPath(headerSql) {
  let latest = null;
  const re = /\b(?:SET\s+search_path\s*(?:=|TO\b)|SET\s+search_path\s+FROM\s+CURRENT\b|RESET\s+search_path\b)/gi;
  for (const match of headerSql.matchAll(re)) {
    if (/^(?:RESET\b|SET\s+search_path\s+FROM\b)/i.test(match[0])) {
      latest = null;
    } else {
      latest = parseSearchPathClause(headerSql, match.index + match[0].length);
    }
  }
  return latest;
}

function hasPinnedPgCatalog(schemas) {
  return (
    Array.isArray(schemas) &&
    schemas.length >= 1 &&
    schemas.every((s) => SCHEMA_IDENT_RE.test(s)) &&
    schemas[0] === "pg_catalog" &&
    !schemas.includes("public")
  );
}

function hasPgTempLast(schemas) {
  return (
    hasPinnedPgCatalog(schemas) &&
    schemas.length >= 2 &&
    schemas[schemas.length - 1] === "pg_temp" &&
    schemas.indexOf("pg_temp") === schemas.length - 1
  );
}

function extractFunctionOpsFromSql(sqlText) {
  const ops = [];
  for (const rawStmt of splitDdlStatements(sqlText)) {
    const stmt = rawStmt.replace(/\bAS\s+'(?:''|[^'])*'/gi, "AS ''");
    const createMatch =
      /^CREATE(?:\s+OR\s+REPLACE)?\s+FUNCTION\s+(?:(?:"?([a-zA-Z_][a-zA-Z0-9_]*)"?)\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s*\(/i.exec(
        stmt,
      );
    if (createMatch) {
      ops.push({
        kind: "create",
        name: createMatch[2],
        isDefiner: /\bSECURITY\s+DEFINER\b/i.test(stmt),
        searchPath: extractLastSearchPath(stmt),
      });
      continue;
    }
    const alterMatch =
      /^ALTER\s+FUNCTION\s+(?:(?:"?([a-zA-Z_][a-zA-Z0-9_]*)"?)\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s*\(/i.exec(
        stmt,
      );
    if (alterMatch) {
      const touchesSearchPath = /\b(?:SET|RESET)\s+search_path\b/i.test(stmt);
      const setsDefiner = /\bSECURITY\s+DEFINER\b/i.test(stmt);
      const setsInvoker = /\bSECURITY\s+INVOKER\b/i.test(stmt);
      if (touchesSearchPath || setsDefiner || setsInvoker) {
        ops.push({
          kind: "alter",
          name: alterMatch[2],
          touchesSearchPath,
          searchPath: touchesSearchPath ? extractLastSearchPath(stmt) : undefined,
          setsDefiner,
          setsInvoker,
        });
      }
    }
  }
  return ops;
}

function extractSecurityDefinersFromSql(sqlText) {
  return extractFunctionOpsFromSql(sqlText)
    .filter((op) => op.kind === "create" && op.isDefiner)
    .map((op) => ({ name: op.name, searchPath: op.searchPath }));
}

function hasPublicRevoke(sqlText, fnName) {
  const re = new RegExp(
    `REVOKE\\s+ALL\\s+ON\\s+FUNCTION\\s+(?:public\\.)?${fnName}\\s*\\([^)]*\\)\\s+FROM\\s+PUBLIC\\b`,
    "i",
  );
  return re.test(sqlText);
}

function extractPrivilegeListsFromContractFile(contractText) {
  const extractConstArray = (constName) => {
    const re = new RegExp(`(?:export\\s+)?const\\s+${constName}\\s*=\\s*\\[([\\s\\S]*?)\\];`, "m");
    const m = re.exec(contractText);
    if (!m) return null;
    return [...m[1].matchAll(/['"]([a-zA-Z0-9_]+)['"]/g)].map((x) => x[1]);
  };
  const extractViewKeys = (constName) => {
    const re = new RegExp(`(?:export\\s+)?const\\s+${constName}\\s*=\\s*\\{([\\s\\S]*?)\\};`, "m");
    const m = re.exec(contractText);
    if (!m) return null;
    return [...m[1].matchAll(/['"]([a-zA-Z0-9_]+\.[a-zA-Z0-9_]+)['"]\s*:/g)].map((x) => x[1]);
  };
  const definers = extractConstArray("PRIVILEGE_DEFINERS") ?? extractConstArray("definers");
  const administrators = extractConstArray("PRIVILEGE_ADMINISTRATORS") ?? extractConstArray("administrators");
  const views = extractViewKeys("PRIVILEGE_VIEWS") ?? extractViewKeys("views");
  return { definers, administrators, views };
}

export function checkDbContracts(root = DEFAULT_ROOT) {
  const errors = [];
  const migrationsDir = path.join(root, "packages", "server", "migrations");
  const cdpDir = path.join(migrationsDir, "cdp");
  const journalPath = path.join(migrationsDir, "meta", "_journal.json");
  const schemaPath = path.join(root, "packages", "server", "db", "schema.sql");
  const setupSqlPath = path.join(root, "deploy", "single-host", "setup-app-role.sql");
  const clientTsPath = path.join(root, "packages", "server", "src", "db", "client.ts");
  const privCorePath = path.join(root, "packages", "server", "db", "privileges-core.json");
  const privCdpPath = path.join(root, "packages", "server", "db", "privileges-cdp.json");
  const contractPath = path.join(root, "scripts", "privilege-contract.mjs");

  // 1. Core migrations <-> meta/_journal.json 1-to-1 + strict prefix/order checks.
  const coreFiles = existsSync(migrationsDir)
    ? readdirSync(migrationsDir).filter((f) => f.endsWith(".sql")).sort()
    : [];
  if (!existsSync(journalPath)) {
    errors.push("Missing packages/server/migrations/meta/_journal.json.");
  } else {
    const journal = JSON.parse(readFileSync(journalPath, "utf8"));
    const entries = Array.isArray(journal.entries) ? journal.entries : [];
    const journalFiles = entries.map((e) => `${e.tag}.sql`).sort();

    const coreSet = new Set(coreFiles);
    const journalSet = new Set(journalFiles);
    const { missing: missingSql, extra: unjournaledSql } = sortedDiff(journalSet, coreSet);
    if (missingSql.length > 0) {
      errors.push(
        `packages/server/migrations/meta/_journal.json references missing SQL file(s): ${missingSql.join(", ")}`,
      );
    }
    if (unjournaledSql.length > 0) {
      errors.push(
        `Unregistered core migration SQL file(s) not in packages/server/migrations/meta/_journal.json: ${unjournaledSql.join(", ")} (move pure-CDP migrations to packages/server/migrations/cdp/ or register in _journal.json).`,
      );
    }

    const seenCorePrefixes = new Map();
    for (const file of coreFiles) {
      const m = /^(\d{4})_.+\.sql$/.exec(file);
      if (!m) {
        errors.push(`Core migration filename must match NNNN_<name>.sql: packages/server/migrations/${file}`);
        continue;
      }
      const prefix = m[1];
      if (seenCorePrefixes.has(prefix)) {
        errors.push(
          `Duplicate 4-digit core migration prefix ${prefix}: ${seenCorePrefixes.get(prefix)} and ${file} (move pure-CDP migrations into packages/server/migrations/cdp/).`,
        );
      } else {
        seenCorePrefixes.set(prefix, file);
      }
    }

    for (let i = 0; i < entries.length; i += 1) {
      const entry = entries[i];
      if (entry.idx !== i) {
        errors.push(
          `packages/server/migrations/meta/_journal.json entry "${entry.tag}" has non-contiguous idx ${entry.idx} (expected ${i}).`,
        );
      }
      if (i > 0 && !(entry.when > entries[i - 1].when)) {
        errors.push(
          `packages/server/migrations/meta/_journal.json timestamp for "${entry.tag}" (${entry.when}) must be strictly greater than "${entries[i - 1].tag}" (${entries[i - 1].when}).`,
        );
      }
    }

    // 2. Pure optional-CDP migrations under migrations/cdp/ + registration in client.ts.
    if (!existsSync(cdpDir)) {
      errors.push(
        "Missing packages/server/migrations/cdp/ directory (pure optional-CDP migrations must live under migrations/cdp/ rather than colliding with core migrations).",
      );
    } else {
      const cdpFiles = readdirSync(cdpDir).filter((f) => f.endsWith(".sql")).sort();
      const seenCdpPrefixes = new Map();
      const clientTs = existsSync(clientTsPath) ? readFileSync(clientTsPath, "utf8") : "";
      for (const file of cdpFiles) {
        const m = /^(\d{4})_.+\.sql$/.exec(file);
        if (!m) {
          errors.push(`CDP migration filename must match NNNN_<name>.sql: packages/server/migrations/cdp/${file}`);
          continue;
        }
        const prefix = m[1];
        if (seenCdpPrefixes.has(prefix)) {
          errors.push(
            `Duplicate 4-digit CDP migration prefix ${prefix}: ${seenCdpPrefixes.get(prefix)} and ${file}`,
          );
        } else {
          seenCdpPrefixes.set(prefix, file);
        }
        if (journalSet.has(file)) {
          errors.push(`Pure-CDP migration ${file} must not appear in core meta/_journal.json.`);
        }
        if (clientTs && !clientTs.includes(`cdp/${file}`)) {
          errors.push(
            `Optional CDP migration packages/server/migrations/cdp/${file} is not registered in packages/server/src/db/client.ts (runCdpMigrations).`,
          );
        }
      }
    }
  }

  // 3. Scan all migration SQL files in order for SECURITY DEFINER invariants and declared tables.
  const migrationDefiners = new Set();
  const functionSearchPaths = new Map();
  const effectiveDefinerSearchPath = new Map();
  const migrationTables = new Set();
  const allMigrationFiles = [
    ...coreFiles.map((f) => ({
      rel: path.join("packages/server/migrations", f),
      full: path.join(migrationsDir, f),
      isCdp: false,
      prefixNum: Number(/^(\d{4})_/.exec(f)?.[1] ?? 0),
    })),
    ...(existsSync(cdpDir)
      ? readdirSync(cdpDir)
          .filter((f) => f.endsWith(".sql"))
          .sort()
          .map((f) => ({
            rel: path.join("packages/server/migrations/cdp", f),
            full: path.join(cdpDir, f),
            isCdp: true,
            prefixNum: Number(/^(\d{4})_/.exec(f)?.[1] ?? 0),
          }))
      : []),
  ];

  for (const { rel, full, isCdp, prefixNum } of allMigrationFiles) {
    const sqlText = readFileSync(full, "utf8");
    const requirePgTempHere = isCdp || prefixNum >= DEFINER_PG_TEMP_CUTOFF;
    for (const op of extractFunctionOpsFromSql(sqlText)) {
      if (op.kind === "create") {
        functionSearchPaths.set(op.name, op.searchPath);
        if (!op.isDefiner) continue;
        migrationDefiners.add(op.name);
        effectiveDefinerSearchPath.set(op.name, { searchPath: op.searchPath, rel });
        const ok = requirePgTempHere ? hasPgTempLast(op.searchPath) : hasPinnedPgCatalog(op.searchPath);
        if (!ok) {
          errors.push(
            `SECURITY DEFINER function public.${op.name} in ${rel} must pin \`SET search_path = pg_catalog, pg_temp\` with \`pg_temp\` last.`,
          );
        }
        if (!hasPublicRevoke(sqlText, op.name)) {
          errors.push(
            `SECURITY DEFINER function public.${op.name} in ${rel} must be paired with \`REVOKE ALL ON FUNCTION public.${op.name}(...) FROM PUBLIC;\` in the same migration.`,
          );
        }
      } else if (op.kind === "alter") {
        if (op.touchesSearchPath) {
          functionSearchPaths.set(op.name, op.searchPath);
        }
        if (op.setsDefiner) {
          migrationDefiners.add(op.name);
          const sp = op.touchesSearchPath ? op.searchPath : functionSearchPaths.get(op.name) ?? null;
          effectiveDefinerSearchPath.set(op.name, { searchPath: sp, rel });
          if (requirePgTempHere && !hasPgTempLast(sp)) {
            errors.push(
              `ALTER FUNCTION for SECURITY DEFINER public.${op.name} in ${rel} must pin \`SET search_path = pg_catalog, pg_temp\` with \`pg_temp\` last.`,
            );
          }
          if (!hasPublicRevoke(sqlText, op.name)) {
            errors.push(
              `SECURITY DEFINER function public.${op.name} in ${rel} must be paired with \`REVOKE ALL ON FUNCTION public.${op.name}(...) FROM PUBLIC;\` in the same migration.`,
            );
          }
        } else if (op.touchesSearchPath && migrationDefiners.has(op.name)) {
          effectiveDefinerSearchPath.set(op.name, { searchPath: op.searchPath, rel });
          if (requirePgTempHere && !hasPgTempLast(op.searchPath)) {
            errors.push(
              `ALTER FUNCTION for SECURITY DEFINER public.${op.name} in ${rel} must pin \`SET search_path = pg_catalog, pg_temp\` with \`pg_temp\` last.`,
            );
          }
        }
      }
    }
    const stripped = sqlText
      .replace(/--[^\n]*/g, "")
      .replace(/\/\*[\s\S]*?\*\//g, "");
    for (const m of stripped.matchAll(
      /\bCREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?\s+(?:(?:"?([a-zA-Z_][a-zA-Z0-9_]*)"?)\.)?"?([a-zA-Z_][a-zA-Z0-9_]*)"?\s*\(/gi,
    )) {
      const schemaName = (m[1] ?? "public").toLowerCase();
      const tableName = m[2].toLowerCase();
      if (schemaName === "public" && !LEDGER_TABLES.has(tableName)) {
        migrationTables.add(tableName);
      }
    }
  }

  for (const [name, state] of [...effectiveDefinerSearchPath.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    if (!hasPgTempLast(state.searchPath)) {
      errors.push(
        `SECURITY DEFINER function public.${name} (last configured in ${state.rel}) must end \`search_path\` with \`pg_temp\` (\`SET search_path = pg_catalog, pg_temp\`).`,
      );
    }
  }

  // 4. Validate packages/server/db/schema.sql (tables, comments, FORCE RLS, canonical policies, views, definers).
  if (!existsSync(schemaPath)) {
    errors.push("Missing packages/server/db/schema.sql (run `pnpm db:schema:dump` to generate the PG18 schema snapshot).");
  } else {
    const schemaSql = readFileSync(schemaPath, "utf8").replace(/\r\n/g, "\n");
    const schemaTables = new Set(
      [...schemaSql.matchAll(/^CREATE TABLE public\.(\w+) \(/gm)].map((m) => m[1]),
    );
    const missingFromSchema = [...migrationTables].filter((t) => !schemaTables.has(t)).sort();
    if (missingFromSchema.length > 0) {
      errors.push(
        `Tables created in migrations are missing from packages/server/db/schema.sql (${missingFromSchema.join(", ")}); run \`pnpm db:schema:dump\`.`,
      );
    }

    const commentedTables = new Map();
    for (const m of schemaSql.matchAll(/^COMMENT ON TABLE public\.(\w+) IS '((?:''|[^'])*)';$/gm)) {
      commentedTables.set(m[1], m[2]);
    }
    const enabledRls = new Set(
      [...schemaSql.matchAll(/^ALTER TABLE (?:ONLY )?public\.(\w+) ENABLE ROW LEVEL SECURITY;$/gm)].map((m) => m[1]),
    );
    const forcedRls = new Set(
      [...schemaSql.matchAll(/^ALTER TABLE (?:ONLY )?public\.(\w+) FORCE ROW LEVEL SECURITY;$/gm)].map((m) => m[1]),
    );
    const policies = new Map();
    for (const m of schemaSql.matchAll(
      /^CREATE POLICY archway_workspace_isolation ON public\.(\w+) USING \(([\s\S]*?)\);$/gm,
    )) {
      policies.set(m[1], m[2]);
    }

    for (const table of [...schemaTables].sort()) {
      const comment = commentedTables.get(table);
      if (!comment || comment.trim().length < 10) {
        errors.push(
          `Table public.${table} in packages/server/db/schema.sql is missing a COMMENT ON TABLE description (add it to a migration / archway_apply_table_comments() and run \`pnpm db:schema:dump\`).`,
        );
      }
      if (LEDGER_TABLES.has(table)) continue;
      if (!enabledRls.has(table) || !forcedRls.has(table)) {
        errors.push(
          `Table public.${table} in packages/server/db/schema.sql must have both ENABLE ROW LEVEL SECURITY and FORCE ROW LEVEL SECURITY.`,
        );
      }
      const polExpr = policies.get(table);
      if (!polExpr) {
        errors.push(
          `Table public.${table} in packages/server/db/schema.sql is missing canonical policy \`archway_workspace_isolation\`.`,
        );
      } else if (
        polExpr.includes("current_setting(") ||
        !polExpr.includes("archway_workspace_id()") ||
        !polExpr.includes("archway_is_system_scope()")
      ) {
        errors.push(
          `Policy archway_workspace_isolation on public.${table} in packages/server/db/schema.sql must use canonical helpers (archway_workspace_id() and archway_is_system_scope()), not raw current_setting().`,
        );
      }
    }

    // Verify SECURITY DEFINER functions in schema.sql pin search_path with pg_temp last and match migrations.
    const schemaDefiners = new Set();
    for (const fn of extractSecurityDefinersFromSql(schemaSql)) {
      schemaDefiners.add(fn.name);
      if (!hasPgTempLast(fn.searchPath)) {
        errors.push(
          `SECURITY DEFINER function public.${fn.name} in packages/server/db/schema.sql must pin \`SET search_path TO 'pg_catalog', 'pg_temp'\` with \`pg_temp\` last.`,
        );
      }
    }
    const definerDiff = sortedDiff(migrationDefiners, schemaDefiners);
    if (definerDiff.missing.length > 0 || definerDiff.extra.length > 0) {
      errors.push(
        `SECURITY DEFINER functions in packages/server/db/schema.sql drifted from migrations (missing: [${definerDiff.missing.join(", ")}], extra: [${definerDiff.extra.join(", ")}]); run \`pnpm db:schema:dump\`.`,
      );
    }

    // Verify every CREATE VIEW in schema.sql has security_invoker='true' and is tracked in privilege-contract.mjs.
    const schemaViews = new Set();
    for (const m of schemaSql.matchAll(
      /^CREATE VIEW ([a-zA-Z_][a-zA-Z0-9_]*\.[a-zA-Z_][a-zA-Z0-9_]*)([^\n]*?)\bAS\b/gm,
    )) {
      const viewName = m[1];
      const viewOpts = m[2];
      schemaViews.add(viewName);
      if (!/WITH\s*\([^)]*security_invoker\s*=\s*'?true'?/i.test(viewOpts)) {
        errors.push(
          `View ${viewName} in packages/server/db/schema.sql must set \`security_invoker = true\` so RLS always evaluates as the calling runtime role.`,
        );
      }
    }

    // 5. Cross-check setup-app-role.sql <-> privilege-contract.mjs <-> schema.sql.
    let contractDefiners = new Set(PRIVILEGE_DEFINERS);
    let contractAdmins = new Set(PRIVILEGE_ADMINISTRATORS);
    let contractViews = new Set(Object.keys(PRIVILEGE_VIEWS));
    if (root !== DEFAULT_ROOT) {
      if (!existsSync(contractPath)) {
        errors.push("Missing scripts/privilege-contract.mjs.");
      } else {
        const parsed = extractPrivilegeListsFromContractFile(readFileSync(contractPath, "utf8"));
        if (!parsed.definers || !parsed.administrators || !parsed.views) {
          errors.push("Could not parse definers/administrators/views lists in scripts/privilege-contract.mjs.");
        } else {
          contractDefiners = new Set(parsed.definers);
          contractAdmins = new Set(parsed.administrators);
          contractViews = new Set(parsed.views);
        }
      }
    }

    const viewDiff = sortedDiff(schemaViews, contractViews);
    if (viewDiff.missing.length > 0 || viewDiff.extra.length > 0) {
      errors.push(
        `Views in packages/server/db/schema.sql drifted from scripts/privilege-contract.mjs (missing: [${viewDiff.missing.join(", ")}], extra: [${viewDiff.extra.join(", ")}]).`,
      );
    }

    const contractDefinerDiff = sortedDiff(schemaDefiners, contractDefiners);
    if (contractDefinerDiff.missing.length > 0 || contractDefinerDiff.extra.length > 0) {
      errors.push(
        `SECURITY DEFINER functions in packages/server/db/schema.sql drifted from scripts/privilege-contract.mjs (missing: [${contractDefinerDiff.missing.join(", ")}], extra: [${contractDefinerDiff.extra.join(", ")}]).`,
      );
    }

    if (!existsSync(setupSqlPath)) {
      errors.push("Missing deploy/single-host/setup-app-role.sql.");
    } else {
      const setupSql = readFileSync(setupSqlPath, "utf8");
      const preauthList = extractSqlStringArray(setupSql, "preauth_functions");
      const adminList = extractSqlStringArray(setupSql, "admin_functions");
      if (!preauthList) {
        errors.push(
          "deploy/single-host/setup-app-role.sql must declare `preauth_functions text[]` listing every SECURITY DEFINER pre-auth lookup function.",
        );
      } else {
        const setupDefiners = new Set(preauthList.map(extractFnNameFromSignature));
        const setupDefDiff = sortedDiff(schemaDefiners, setupDefiners);
        if (setupDefDiff.missing.length > 0 || setupDefDiff.extra.length > 0) {
          errors.push(
            `deploy/single-host/setup-app-role.sql preauth_functions drifted from SECURITY DEFINER functions in schema.sql (missing: [${setupDefDiff.missing.join(", ")}], extra: [${setupDefDiff.extra.join(", ")}]).`,
          );
        }
      }
      if (!adminList) {
        errors.push(
          "deploy/single-host/setup-app-role.sql must declare `admin_functions text[]` revoking RLS/comment admin helpers from runtime/worker roles.",
        );
      } else {
        const setupAdmins = new Set(adminList.map(extractFnNameFromSignature));
        const setupAdminDiff = sortedDiff(contractAdmins, setupAdmins);
        if (setupAdminDiff.missing.length > 0 || setupAdminDiff.extra.length > 0) {
          errors.push(
            `deploy/single-host/setup-app-role.sql admin_functions drifted from scripts/privilege-contract.mjs (missing: [${setupAdminDiff.missing.join(", ")}], extra: [${setupAdminDiff.extra.join(", ")}]).`,
          );
        }
      }
      if (!/REVOKE\s+TEMP\s+ON\s+DATABASE\b[\s\S]*FROM\s+PUBLIC\b/i.test(setupSql)) {
        errors.push("deploy/single-host/setup-app-role.sql must revoke TEMP on the database from PUBLIC.");
      }
    }

    // 6. Validate checked-in privilege manifests against schema.sql statically (zero Postgres required).
    for (const [profile, manifestPath] of [
      ["core", privCorePath],
      ["cdp", privCdpPath],
    ]) {
      if (!existsSync(manifestPath)) {
        errors.push(
          `Missing packages/server/db/privileges-${profile}.json (run \`PRIVILEGE_DISPOSABLE=1 pnpm db:privileges:write\` on PostgreSQL 18).`,
        );
      } else if (errors.length === 0) {
        try {
          const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
          assertPrivilegeContract(manifest, profile, false, schemaSql);
        } catch (err) {
          errors.push(
            `packages/server/db/privileges-${profile}.json drifted from packages/server/db/schema.sql (${err instanceof Error ? err.message : String(err)}); regenerate with \`PRIVILEGE_DISPOSABLE=1 pnpm db:privileges:write\`.`,
          );
        }
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { root } = parseCliArgs(process.argv.slice(2));
  const result = checkDbContracts(root);
  if (!result.ok) {
    console.error("Static DB contract check FAILED:");
    for (const err of result.errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log(
    "Static DB contract OK: migrations, _journal.json, SECURITY DEFINER grants, views, schema.sql, setup-app-role.sql, and privilege manifests are synchronized.",
  );
}
