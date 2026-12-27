// Zero-extra-dependency agent pack initializer, permissions auditor, and checksum-pinned verifier for Archway Connections.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import {
  canonicalizeConnectionsConfigV1,
  CONNECTIONS_CONFIG_V1_SCHEMA_ID,
  CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
  CONNECTIONS_MCP_CONFIG_TOOLS,
  ConnectionsConfigOverlayError,
  containsUriCredential,
  diffConnectionsConfigV1,
  mergeConnectionsConfigOverlay,
  scanRawSecretsInText,
  validateConnectionsConfigV1,
} from "@archwayai/connections-sdk";
import type { ConnectionsConfigValidationIssue } from "@archwayai/connections-sdk";

export const CONNECTIONS_AGENT_PACK_SCHEMA_ID = "archway.agent_pack.v1" as const;
export const CONNECTIONS_PERMISSIONS_SCHEMA_ID = "archway.permissions.v1" as const;
export const CONNECTIONS_MCP_CLIENT_SCHEMA_ID = "archway.mcp_client.v1" as const;
export const CONNECTIONS_PACK_EVALS_SCHEMA_ID = "archway.pack_evals.v1" as const;

export const DEFAULT_AGENT_PACK_PACKAGE = "@archwayai/connections-mcp" as const;
export const DEFAULT_AGENT_PACK_VERSION = "0.2.0" as const;

export const KNOWN_CONNECTIONS_MCP_TOOLS: ReadonlySet<string> = new Set([
  ...CONNECTIONS_MCP_CONFIG_TOOLS.map((t) => t.name),
  "connections_describe_fields",
  "connections_money",
  "connections_evaluate_filter",
  "connections_validate_retl_sql",
  "connections_verify_webhook",
  "connections_list_catalog",
  "connections_list_workspaces",
  "connections_list_sources",
  "connections_list_destinations",
  "connections_destination_health",
  "connections_analytics_overview",
  "connections_inspect_events",
  "connections_inspect_log",
  "connections_test_send",
  "connections_resolve_dynamic_field",
  "connections_list_retl_syncs",
  "connections_list_retl_drafts",
  "connections_get_retl_draft",
  "connections_get_retl_draft_query",
  "connections_export_retl_draft",
  "connections_preview_retl_promotion",
  "connections_list_retl_runs",
  "connections_get_retl_trigger",
  "connections_review_retl_deletion",
  "connections_get_retl_run",
  "connections_explain_retl_sync",
  "connections_preview_retl_sync",
  "connections_update_destination_money",
  "connections_update_destination_filter",
  "connections_create_retl_sync",
  "connections_run_retl_sync",
  "connections_trigger_retl_sync",
  "connections_delete_retl_sync",
  "connections_cancel_retl_run",
  "connections_propose_retl_draft",
  "connections_propose_retl_mapping",
  "connections_propose_retl_query",
  "connections_submit_retl_promotion",
  "connections_approve_retl_draft",
  "connections_reject_retl_draft",
  "connections_withdraw_retl_draft",
  "connections_replay_destination",
  "cdp_list_profiles",
  "cdp_get_profile",
  "cdp_klaviyo_subscriptions",
  "cdp_list_lists",
  "cdp_get_list",
  "cdp_list_members",
  "cdp_resolve_list",
  "cdp_resolve_audiences",
  "cdp_test_klaviyo_subscription",
  "cdp_create_list",
  "cdp_update_list",
  "cdp_delete_list",
  "cdp_add_list_members",
  "cdp_remove_list_members",
  "cdp_list_audiences",
  "cdp_explain_audience",
  "cdp_compile_audience",
  "cdp_list_journeys",
  "cdp_list_journey_runs",
  "cdp_simulate_journey",
  "connections_get_tracking_plan",
  "connections_list_contract_violations",
  "cdp_get_data_graph",
  "cdp_get_idr_policy",
  "cdp_list_idr_conflicts",
  "cdp_list_accounts",
  "cdp_get_account",
  "connections_put_tracking_plan",
  "cdp_put_data_graph",
  "cdp_put_idr_policy",
  "cdp_split_profile",
  "cdp_list_traits",
  "cdp_list_audience_syncs",
  "cdp_klaviyo_membership",
  "cdp_list_cohort_outbox",
  "cdp_upsert_trait",
  "cdp_delete_trait",
  "cdp_compute_traits",
  "cdp_compute_scores",
  "cdp_create_audience_sync",
  "cdp_patch_audience_sync",
  "cdp_delete_audience_sync",
  "cdp_run_audience_sync",
  "cdp_create_audience",
  "cdp_create_journey",
  "cdp_set_journey_node_status",
  "cdp_materialize",
  "cdp_export_list",
  "cdp_import_list",
  "cdp_export_segment",
  "cdp_import_segment",
  "cdp_export_journey",
  "cdp_import_journey",
  "connections_validate_config",
  "connections_export_config",
  "connections_diff_config",
  "connections_apply_config",
  "connections_import_segment_plan",
  "connections_import_rudderstack_config",
  "connections_import_elevar_config",
  "connections_shadow_parity_report",
  "connections_dual_run_parity_diff",
  "connections_synthesize_cutover",
  "connections_reconciliation_report",
  "connections_google_ads_diagnostics",
  "connections_links_attribution_report",
  "connections_creator_credit_report",
  "connections_dry_run_transform",
  "cdp_journey_lift",
  "cdp_evaluate_predictive_triggers",
  "cdp_preview_warehouse_materialize",
  "cdp_profile_decision",
  "connections_list_erasure_certificates",
  "connections_get_erasure_certificate",
  "connections_verify_erasure_chain",
  "connections_export_consent_audit",
  "connections_issue_erasure_certificate",
  "connections_retry_erasure_fanout",
  "connections_governance_attention",
  "connections_governance_propose",
  "connections_plan_in_warehouse_retl",
  "connections_preview_retl_object_actions",
  "connections_list_growth_packs",
  "connections_preview_growth_pack",
]);

export const MUTATING_CONNECTIONS_MCP_TOOLS: ReadonlySet<string> = new Set([
  "connections_config_apply",
  "connections_apply_config",
  "connections_update_destination_money",
  "connections_update_destination_filter",
  "connections_create_retl_sync",
  "connections_run_retl_sync",
  "connections_trigger_retl_sync",
  "connections_delete_retl_sync",
  "connections_cancel_retl_run",
  "connections_propose_retl_draft",
  "connections_propose_retl_mapping",
  "connections_propose_retl_query",
  "connections_submit_retl_promotion",
  "connections_approve_retl_draft",
  "connections_reject_retl_draft",
  "connections_withdraw_retl_draft",
  "connections_replay_destination",
  "connections_put_tracking_plan",
  "cdp_test_klaviyo_subscription",
  "cdp_create_list",
  "cdp_update_list",
  "cdp_delete_list",
  "cdp_add_list_members",
  "cdp_remove_list_members",
  "cdp_put_data_graph",
  "cdp_put_idr_policy",
  "cdp_split_profile",
  "cdp_upsert_trait",
  "cdp_delete_trait",
  "cdp_compute_traits",
  "cdp_compute_scores",
  "cdp_create_audience_sync",
  "cdp_patch_audience_sync",
  "cdp_delete_audience_sync",
  "cdp_run_audience_sync",
  "cdp_create_audience",
  "cdp_create_journey",
  "cdp_set_journey_node_status",
  "cdp_materialize",
  "cdp_import_list",
  "cdp_import_segment",
  "cdp_import_journey",
  "connections_issue_erasure_certificate",
  "connections_retry_erasure_fanout",
]);

export type PackIssue = {
  readonly code: string;
  readonly path: string;
  readonly message: string;
};

export type PermissionsAuditResult = {
  readonly ok: boolean;
  readonly issues: readonly PackIssue[];
};

export type PackVerifyResult = {
  readonly ok: boolean;
  readonly dir: string;
  readonly file_count: number;
  readonly evals_passed: number;
  readonly issues: readonly PackIssue[];
  readonly warnings: readonly ConnectionsConfigValidationIssue[];
};

export type InitPackResult = {
  readonly ok: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly dir: string;
  readonly files: readonly string[];
};

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function sha256Buffer(buf: Buffer | string): string {
  return createHash("sha256").update(buf).digest("hex");
}

function slugifyBrand(brand: string): string {
  const slug = brand
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return slug || "northwind-goods";
}

function slugToUnderscore(slug: string): string {
  return slug.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "") || "northwind";
}

type EntryKind = "missing" | "symlink" | "dir" | "file" | "unsupported";

function inspectPath(target: string): EntryKind {
  try {
    const st = lstatSync(target);
    if (st.isSymbolicLink()) return "symlink";
    if (st.isDirectory()) return "dir";
    if (st.isFile()) return "file";
    return "unsupported";
  } catch {
    return "missing";
  }
}

function collectRelativeEntries(rootDir: string): { files: string[]; symlinks: string[]; unsupported: string[] } {
  const files: string[] = [];
  const symlinks: string[] = [];
  const unsupported: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      const stat = lstatSync(full);
      const rel = relative(rootDir, full).split(sep).join("/");
      if (stat.isSymbolicLink()) {
        symlinks.push(rel);
      } else if (stat.isDirectory()) {
        walk(full);
      } else if (stat.isFile()) {
        files.push(rel);
      } else {
        unsupported.push(rel);
      }
    }
  };
  walk(rootDir);
  files.sort();
  symlinks.sort();
  unsupported.sort();
  return { files, symlinks, unsupported };
}

const ENV_PLACEHOLDER_RE = /^\$\{[A-Z][A-Z0-9_]*\}$/;
const AUTH_HEADER_PLACEHOLDER_RE = /^(?:Bearer\s+)?\$\{[A-Z][A-Z0-9_]*\}$/i;
const MCP_SENSITIVE_KEY_RE =
  /^(?:connections_admin_key|authorization|proxy-authorization|cookie|set-cookie|x-api-key|api_key|api-key|token|secret|password|credentials)$/i;
const MCP_SENSITIVE_SUFFIX_RE =
  /(?:^|[_-])(?:key|secret|token|password|passwd|auth|credential|credentials|cookie)$/i;

function isSensitiveMcpKey(key: string): boolean {
  if (key === "CONNECTIONS_MCP_ALLOW_MUTATIONS") return false;
  return MCP_SENSITIVE_KEY_RE.test(key) || MCP_SENSITIVE_SUFFIX_RE.test(key);
}

function scanValueStringsForSecrets(value: unknown, basePath: string, issues: PackIssue[]): void {
  const visit = (node: unknown, path: string): void => {
    if (typeof node === "string") {
      const rule = scanRawSecretsInText(node);
      if (rule) {
        issues.push({
          code: "RAW_SECRET_FORBIDDEN",
          path,
          message: `Raw secret material (${rule}) found at ${path}`,
        });
      } else if (containsUriCredential(node)) {
        issues.push({
          code: "RAW_SECRET_FORBIDDEN",
          path,
          message: `Credential-bearing URI found at ${path}`,
        });
      }
      return;
    }
    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) visit(node[i], `${path}[${i}]`);
      return;
    }
    if (isPlainObject(node)) {
      for (const key of Object.keys(node).sort()) {
        visit(node[key], path ? `${path}.${key}` : key);
      }
    }
  };
  visit(value, basePath);
}

/**
 * Audits an agent pack directory's `permissions.json` and `mcp.json`:
 * - Rejects symlinked or non-regular pack root, `permissions.json`, or `mcp.json` before reading
 * - `default_policy` must be `"deny"`
 * - `allow` must be non-empty, contain only known Connections MCP tool names, and zero `*` wildcards
 * - `approval_gates.connections_config_apply` must enforce `require_confirm`, `require_plan_hash`, and `require_human_approval_on_high_risk`
 * - Any mutating tool listed in `allow` must have an explicit approval gate in `approval_gates`
 * - `mcp.json` must define valid `mcpServers` with HTTPS-only credential-free URLs, `CONNECTIONS_MCP_ALLOW_MUTATIONS` not enabled, and `${ENV_VAR}` placeholders for secret env/header keys
 */
export function auditConnectionsPermissions(
  packDir: string,
  options: { readonly knownTools?: ReadonlySet<string> } = {},
): PermissionsAuditResult {
  const issues: PackIssue[] = [];
  const knownTools = options.knownTools ?? KNOWN_CONNECTIONS_MCP_TOOLS;

  const rootKind = inspectPath(packDir);
  if (rootKind === "symlink") {
    return {
      ok: false,
      issues: [{ code: "SYMLINK_FORBIDDEN", path: ".", message: "Agent pack root directory cannot be a symlink" }],
    };
  }
  if (rootKind === "missing") {
    return {
      ok: false,
      issues: [{ code: "PACK_NOT_FOUND", path: ".", message: `Agent pack directory not found: ${packDir}` }],
    };
  }
  if (rootKind !== "dir") {
    return {
      ok: false,
      issues: [{ code: "NOT_A_DIRECTORY", path: ".", message: "Agent pack path is not a directory" }],
    };
  }

  const permsPath = join(packDir, "permissions.json");
  const mcpPath = join(packDir, "mcp.json");

  const permsKind = inspectPath(permsPath);
  if (permsKind === "missing") {
    issues.push({ code: "MISSING_PERMISSIONS_FILE", path: "permissions.json", message: "permissions.json is required" });
  } else if (permsKind === "symlink") {
    issues.push({ code: "SYMLINK_FORBIDDEN", path: "permissions.json", message: "permissions.json cannot be a symlink" });
  } else if (permsKind !== "file") {
    issues.push({ code: "UNSUPPORTED_FILE_TYPE", path: "permissions.json", message: "permissions.json must be a regular file" });
  } else {
    try {
      const rawText = readFileSync(permsPath, "utf8");
      const rawSecret = scanRawSecretsInText(rawText);
      if (rawSecret) {
        issues.push({
          code: "RAW_SECRET_FORBIDDEN",
          path: "permissions.json",
          message: `Raw secret material (${rawSecret}) found in permissions.json`,
        });
      }
      const parsed = JSON.parse(rawText) as unknown;
      if (!isPlainObject(parsed)) {
        issues.push({ code: "INVALID_PERMISSIONS_FILE", path: "permissions.json", message: "permissions.json must be a JSON object" });
      } else {
        if (parsed.schema !== CONNECTIONS_PERMISSIONS_SCHEMA_ID) {
          issues.push({
            code: "INVALID_PERMISSIONS_SCHEMA",
            path: "permissions.json",
            message: `permissions.json schema must be "${CONNECTIONS_PERMISSIONS_SCHEMA_ID}"`,
          });
        }
        if (parsed.default_policy !== "deny") {
          issues.push({
            code: "DEFAULT_POLICY_NOT_DENY",
            path: "permissions.json",
            message: 'permissions.json default_policy must be "deny"',
          });
        }
        const gates = isPlainObject(parsed.approval_gates) ? parsed.approval_gates : null;
        if (!Array.isArray(parsed.allow) || parsed.allow.length === 0) {
          issues.push({
            code: "INVALID_ALLOWLIST",
            path: "permissions.json",
            message: "permissions.json allow must be a non-empty array of tool names",
          });
        } else {
          for (const entry of parsed.allow) {
            if (typeof entry !== "string" || entry.includes("*")) {
              issues.push({
                code: "WILDCARD_PERMISSION_FORBIDDEN",
                path: "permissions.json",
                message: `Wildcard or non-string tool permission "${String(entry)}" is forbidden`,
              });
            } else if (!knownTools.has(entry)) {
              issues.push({
                code: "UNKNOWN_TOOL_PERMISSION",
                path: "permissions.json",
                message: `Unknown tool "${entry}" in permissions.json allowlist`,
              });
            } else if (MUTATING_CONNECTIONS_MCP_TOOLS.has(entry)) {
              const gate = gates && isPlainObject(gates[entry]) ? gates[entry] : null;
              const digestOrPlanOk =
                entry === "connections_config_apply"
                  ? gate?.require_plan_hash === true
                  : entry === "connections_apply_config"
                    ? gate?.require_plan_hash === true || gate?.require_approval_digest === true
                    : true;
              if (
                !gate ||
                gate.require_confirm !== true ||
                gate.require_human_approval_on_high_risk !== true ||
                !digestOrPlanOk
              ) {
                issues.push({
                  code: "MISSING_MUTATION_APPROVAL_GATE",
                  path: `permissions.json:approval_gates.${entry}`,
                  message: `Mutating tool "${entry}" in allow requires an explicit approval_gates.${entry} entry enforcing confirmation and human approval`,
                });
              }
            }
          }
        }
        const applyGate = gates && isPlainObject(gates.connections_config_apply) ? gates.connections_config_apply : null;
        if (
          !applyGate ||
          applyGate.require_confirm !== true ||
          applyGate.require_plan_hash !== true ||
          applyGate.require_human_approval_on_high_risk !== true
        ) {
          issues.push({
            code: "MISSING_APPLY_APPROVAL_GATE",
            path: "permissions.json",
            message:
              "permissions.json approval_gates.connections_config_apply must set require_confirm, require_plan_hash, and require_human_approval_on_high_risk to true",
          });
        }
      }
    } catch {
      issues.push({ code: "INVALID_JSON", path: "permissions.json", message: "permissions.json is not valid JSON" });
    }
  }

  const mcpKind = inspectPath(mcpPath);
  if (mcpKind === "missing") {
    issues.push({ code: "MISSING_MCP_FILE", path: "mcp.json", message: "mcp.json is required" });
  } else if (mcpKind === "symlink") {
    issues.push({ code: "SYMLINK_FORBIDDEN", path: "mcp.json", message: "mcp.json cannot be a symlink" });
  } else if (mcpKind !== "file") {
    issues.push({ code: "UNSUPPORTED_FILE_TYPE", path: "mcp.json", message: "mcp.json must be a regular file" });
  } else {
    try {
      const rawText = readFileSync(mcpPath, "utf8");
      const rawSecret = scanRawSecretsInText(rawText);
      if (rawSecret) {
        issues.push({
          code: "RAW_SECRET_FORBIDDEN",
          path: "mcp.json",
          message: `Raw secret material (${rawSecret}) found in mcp.json`,
        });
      }
      const parsed = JSON.parse(rawText) as unknown;
      if (!isPlainObject(parsed) || !isPlainObject(parsed.mcpServers)) {
        issues.push({ code: "INVALID_MCP_FILE", path: "mcp.json", message: "mcp.json must define an mcpServers object" });
      } else {
        if (parsed.schema !== CONNECTIONS_MCP_CLIENT_SCHEMA_ID) {
          issues.push({
            code: "INVALID_MCP_SCHEMA",
            path: "mcp.json",
            message: `mcp.json schema must be "${CONNECTIONS_MCP_CLIENT_SCHEMA_ID}"`,
          });
        }
        const entries = Object.entries(parsed.mcpServers);
        if (entries.length === 0) {
          issues.push({ code: "EMPTY_MCP_SERVERS", path: "mcp.json", message: "mcp.json mcpServers must not be empty" });
        }
        scanValueStringsForSecrets(parsed, "mcp.json", issues);
        const visitMcpObject = (node: unknown, path: string): void => {
          if (Array.isArray(node)) {
            for (let i = 0; i < node.length; i++) visitMcpObject(node[i], `${path}[${i}]`);
            return;
          }
          if (!isPlainObject(node)) return;
          for (const [k, v] of Object.entries(node)) {
            const childPath = `${path}.${k}`;
            if (k === "CONNECTIONS_MCP_ALLOW_MUTATIONS") {
              const normalized = typeof v === "string" ? v.trim().toLowerCase() : v;
              if (normalized === "1" || normalized === 1 || normalized === true || normalized === "true") {
                issues.push({
                  code: "UNSAFE_MCP_MUTATIONS_ENABLED",
                  path: childPath,
                  message: "mcp.json must not enable CONNECTIONS_MCP_ALLOW_MUTATIONS by default",
                });
              }
              continue;
            }
            if (isSensitiveMcpKey(k)) {
              const isAuth = /^(?:proxy-)?authorization$/i.test(k);
              const pattern = isAuth ? AUTH_HEADER_PLACEHOLDER_RE : ENV_PLACEHOLDER_RE;
              if (typeof v !== "string" || !pattern.test(v.trim())) {
                issues.push({
                  code: "RAW_SECRET_FORBIDDEN",
                  path: childPath,
                  message: `Sensitive field "${k}" in mcp.json must use a \${ENV_VAR} placeholder`,
                });
              }
              continue;
            }
            visitMcpObject(v, childPath);
          }
        };
        for (const [name, server] of entries) {
          if (!isPlainObject(server)) {
            issues.push({ code: "INVALID_MCP_SERVER", path: `mcp.json:${name}`, message: "MCP server entry must be an object" });
            continue;
          }
          if (typeof server.url === "string") {
            if (!server.url.startsWith("https://")) {
              issues.push({
                code: "INSECURE_MCP_URL",
                path: `mcp.json:${name}.url`,
                message: "Remote MCP server URLs must use https://",
              });
            }
          }
          visitMcpObject(server, `mcp.json:${name}`);
        }
      }
    } catch {
      issues.push({ code: "INVALID_JSON", path: "mcp.json", message: "mcp.json is not valid JSON" });
    }
  }

  return { ok: issues.length === 0, issues };
}

type ParsedSkillFrontmatter = {
  readonly name: string | null;
  readonly description: string | null;
  readonly allowedTools: readonly string[] | null;
};

function parseSkillFrontmatter(markdown: string): ParsedSkillFrontmatter | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(markdown);
  if (!match) return null;
  const block = match[1]!;
  let name: string | null = null;
  let description: string | null = null;
  let allowedTools: string[] | null = null;
  let inAllowedTools = false;

  for (const rawLine of block.split(/\r?\n/)) {
    const line = rawLine.trimEnd();
    if (!line.trim()) continue;
    if (inAllowedTools) {
      const itemMatch = /^\s*-\s+(.+?)\s*$/.exec(line);
      if (itemMatch) {
        allowedTools!.push(itemMatch[1]!.replace(/^['"]|['"]$/g, ""));
        continue;
      }
      inAllowedTools = false;
    }
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv) continue;
    const key = kv[1]!;
    const val = kv[2]!.trim().replace(/^['"]|['"]$/g, "");
    if (key === "name") {
      name = val || null;
    } else if (key === "description") {
      description = val || null;
    } else if (key === "allowed-tools") {
      if (val.startsWith("[") && val.endsWith("]")) {
        allowedTools = val
          .slice(1, -1)
          .split(",")
          .map((s) => s.trim().replace(/^['"]|['"]$/g, ""))
          .filter(Boolean);
      } else if (!val) {
        allowedTools = [];
        inAllowedTools = true;
      } else {
        allowedTools = [val];
      }
    }
  }

  return { name, description, allowedTools };
}

function runPackEvals(
  rawText: string,
  baseConfig: Record<string, unknown> | null,
): { readonly issues: PackIssue[]; readonly passed: number } {
  const issues: PackIssue[] = [];
  let passed = 0;

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      issues: [{ code: "INVALID_JSON", path: "evals/config-pack-evals.json", message: "evals/config-pack-evals.json is not valid JSON" }],
      passed: 0,
    };
  }

  const rawSecret = scanRawSecretsInText(rawText);
  if (rawSecret) {
    issues.push({
      code: "RAW_SECRET_FORBIDDEN",
      path: "evals/config-pack-evals.json",
      message: `Raw secret material (${rawSecret}) found in evals/config-pack-evals.json`,
    });
  }

  if (!isPlainObject(parsed) || parsed.schema !== CONNECTIONS_PACK_EVALS_SCHEMA_ID || !Array.isArray(parsed.cases) || parsed.cases.length === 0) {
    issues.push({
      code: "INVALID_EVALS_FILE",
      path: "evals/config-pack-evals.json",
      message: `evals/config-pack-evals.json must declare schema "${CONNECTIONS_PACK_EVALS_SCHEMA_ID}" with a non-empty cases array`,
    });
    return { issues, passed: 0 };
  }

  for (let i = 0; i < parsed.cases.length; i++) {
    const c = parsed.cases[i];
    const casePath = `evals/config-pack-evals.json:cases[${i}]`;
    if (!isPlainObject(c) || typeof c.id !== "string" || typeof c.kind !== "string") {
      issues.push({ code: "INVALID_EVAL_CASE", path: casePath, message: "Eval case must define string id and kind" });
      continue;
    }

    if (c.kind === "negative") {
      if (typeof c.expected_code !== "string" || !("input" in c)) {
        issues.push({ code: "INVALID_EVAL_CASE", path: casePath, message: "Negative eval case requires expected_code and input" });
        continue;
      }
      const checked = validateConnectionsConfigV1(c.input);
      const expectedLower = c.expected_code.toLowerCase();
      const matched = !checked.valid && checked.issues.some((iss) => iss.code.toLowerCase() === expectedLower);
      if (!matched) {
        issues.push({
          code: "EVAL_CASE_FAILED",
          path: casePath,
          message: `Negative eval "${c.id}" did not fail with expected code "${c.expected_code}"`,
        });
      } else {
        passed += 1;
      }
      continue;
    }

    if (c.kind === "diff_risk") {
      if (typeof c.expected_risk !== "string" || !isPlainObject(c.before) || !isPlainObject(c.after)) {
        issues.push({
          code: "INVALID_EVAL_CASE",
          path: casePath,
          message: "diff_risk eval case requires expected_risk, before, and after config objects",
        });
        continue;
      }
      const beforeCheck = validateConnectionsConfigV1(c.before);
      const afterCheck = validateConnectionsConfigV1(c.after);
      if (!beforeCheck.valid || !beforeCheck.canonical || !afterCheck.valid || !afterCheck.canonical) {
        issues.push({
          code: "EVAL_CASE_FAILED",
          path: casePath,
          message: `diff_risk eval "${c.id}" contains invalid before/after config`,
        });
        continue;
      }
      const plan = diffConnectionsConfigV1(beforeCheck.canonical, afterCheck.canonical, { prune: c.prune === true });
      const reasonOk =
        typeof c.expected_reason_includes !== "string" ||
        plan.risk.reasons.some((r) => r.includes(c.expected_reason_includes as string));
      if (plan.risk.level !== c.expected_risk || !reasonOk) {
        issues.push({
          code: "EVAL_CASE_FAILED",
          path: casePath,
          message: `diff_risk eval "${c.id}" expected risk "${c.expected_risk}", got "${plan.risk.level}"`,
        });
      } else {
        passed += 1;
      }
      continue;
    }

    if (c.kind === "overlay_valid") {
      if (!baseConfig || !isPlainObject(c.overlay)) {
        issues.push({ code: "EVAL_CASE_FAILED", path: casePath, message: `overlay_valid eval "${c.id}" requires valid config.json and overlay object` });
        continue;
      }
      try {
        const merged = mergeConnectionsConfigOverlay(baseConfig, c.overlay);
        const checked = validateConnectionsConfigV1(merged);
        if (!checked.valid) {
          issues.push({ code: "EVAL_CASE_FAILED", path: casePath, message: `overlay_valid eval "${c.id}" failed validation` });
        } else {
          passed += 1;
        }
      } catch (err) {
        issues.push({
          code: "EVAL_CASE_FAILED",
          path: casePath,
          message: `overlay_valid eval "${c.id}" threw: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      continue;
    }

    issues.push({ code: "UNKNOWN_EVAL_KIND", path: casePath, message: `Unsupported eval kind "${c.kind}"` });
  }

  return { issues, passed };
}

/**
 * Verifies a self-contained Archway Connections agent pack:
 * - Zero symlinks (`lstatSync`) on root and all descendants
 * - Exact SHA-256 and byte-size match for every file in `archway.manifest.json` (missing, extra, or tampered files fail)
 * - Zero raw secrets across all pack files
 * - Valid `config.json` and every `overlays/<env>.json`
 * - `skills/<name>/SKILL.md` frontmatter `allowed-tools` strictly a subset of `permissions.json` `allow`
 * - Default-deny permissions audit (`auditConnectionsPermissions`)
 * - All eval cases in `evals/config-pack-evals.json` pass
 */
export function verifyConnectionsAgentPack(
  packDir: string,
  options: { readonly knownTools?: ReadonlySet<string> } = {},
): PackVerifyResult {
  const issues: PackIssue[] = [];
  const warnings: ConnectionsConfigValidationIssue[] = [];
  let evalsPassed = 0;

  try {
    const rootStat = lstatSync(packDir);
    if (rootStat.isSymbolicLink()) {
      return {
        ok: false,
        dir: packDir,
        file_count: 0,
        evals_passed: 0,
        issues: [{ code: "SYMLINK_FORBIDDEN", path: ".", message: "Agent pack root directory cannot be a symlink" }],
        warnings,
      };
    }
    if (!rootStat.isDirectory()) {
      return {
        ok: false,
        dir: packDir,
        file_count: 0,
        evals_passed: 0,
        issues: [{ code: "NOT_A_DIRECTORY", path: ".", message: "Agent pack path is not a directory" }],
        warnings,
      };
    }
  } catch {
    return {
      ok: false,
      dir: packDir,
      file_count: 0,
      evals_passed: 0,
      issues: [{ code: "PACK_NOT_FOUND", path: ".", message: `Agent pack directory not found: ${packDir}` }],
      warnings,
    };
  }

  const { files, symlinks, unsupported } = collectRelativeEntries(packDir);
  for (const sym of symlinks) {
    issues.push({
      code: "SYMLINK_FORBIDDEN",
      path: sym,
      message: "Symlinks are forbidden inside distributed agent packs",
    });
  }
  for (const entry of unsupported) {
    issues.push({
      code: "UNSUPPORTED_FILE_TYPE",
      path: entry,
      message: "Non-regular filesystem entries (FIFOs, sockets, device nodes) are forbidden inside distributed agent packs",
    });
  }
  if (symlinks.length > 0 || unsupported.length > 0) {
    return { ok: false, dir: packDir, file_count: files.length, evals_passed: 0, issues, warnings };
  }

  // 1. Verify archway.manifest.json checksums and byte sizes
  const manifestPath = join(packDir, "archway.manifest.json");
  if (!existsSync(manifestPath)) {
    issues.push({ code: "MISSING_MANIFEST", path: "archway.manifest.json", message: "archway.manifest.json is required" });
    return { ok: false, dir: packDir, file_count: files.length, evals_passed: 0, issues, warnings };
  }

  const manifestRaw = readFileSync(manifestPath, "utf8");
  const manifestSecretRule = scanRawSecretsInText(manifestRaw);
  if (manifestSecretRule) {
    issues.push({
      code: "RAW_SECRET_FORBIDDEN",
      path: "archway.manifest.json",
      message: `Raw secret material (${manifestSecretRule}) found in archway.manifest.json`,
    });
  }

  let manifest: unknown;
  try {
    manifest = JSON.parse(manifestRaw);
  } catch {
    issues.push({ code: "INVALID_MANIFEST_JSON", path: "archway.manifest.json", message: "archway.manifest.json is not valid JSON" });
    return { ok: false, dir: packDir, file_count: files.length, evals_passed: 0, issues, warnings };
  }

  if (!isPlainObject(manifest) || !isPlainObject(manifest.files)) {
    issues.push({
      code: "INVALID_MANIFEST_FILES",
      path: "archway.manifest.json",
      message: "archway.manifest.json files must be a plain object mapping relative paths to { sha256, bytes }",
    });
  } else {
    if (manifest.schema !== CONNECTIONS_AGENT_PACK_SCHEMA_ID) {
      issues.push({
        code: "INVALID_MANIFEST_SCHEMA",
        path: "archway.manifest.json",
        message: `archway.manifest.json schema must be "${CONNECTIONS_AGENT_PACK_SCHEMA_ID}"`,
      });
    }
    if (manifest.config_schema !== CONNECTIONS_CONFIG_V1_SCHEMA_ID) {
      issues.push({
        code: "INVALID_MANIFEST_CONFIG_SCHEMA",
        path: "archway.manifest.json",
        message: `archway.manifest.json config_schema must be "${CONNECTIONS_CONFIG_V1_SCHEMA_ID}"`,
      });
    }
    const listed = manifest.files as Record<string, unknown>;
    const actualNonManifest = new Set(files.filter((f) => f !== "archway.manifest.json"));
    for (const [rel, expected] of Object.entries(listed)) {
      if (rel.startsWith("/") || rel.includes("\\") || rel.split("/").includes("..")) {
        issues.push({ code: "INVALID_MANIFEST_PATH", path: rel, message: `Unsafe manifest relative path: ${rel}` });
        continue;
      }
      if (
        !isPlainObject(expected) ||
        typeof expected.sha256 !== "string" ||
        !/^sha256:[0-9a-f]{64}$/.test(expected.sha256) ||
        typeof expected.bytes !== "number" ||
        !Number.isInteger(expected.bytes) ||
        expected.bytes < 0
      ) {
        issues.push({
          code: "INVALID_MANIFEST_ENTRY",
          path: rel,
          message: `Manifest entry for ${rel} must be { sha256: "sha256:<64-hex>", bytes: <int> }`,
        });
        continue;
      }
      if (!actualNonManifest.has(rel)) {
        issues.push({ code: "MISSING_FILE", path: rel, message: `Manifest file missing on disk: ${rel}` });
        continue;
      }
      const buf = readFileSync(join(packDir, rel));
      if (buf.length !== expected.bytes) {
        issues.push({
          code: "BYTE_SIZE_MISMATCH",
          path: rel,
          message: `Byte size mismatch for ${rel}: expected ${expected.bytes}, got ${buf.length}`,
        });
      }
      const actualDigest = `sha256:${sha256Buffer(buf)}`;
      if (actualDigest !== expected.sha256) {
        issues.push({
          code: "CHECKSUM_MISMATCH",
          path: rel,
          message: `Checksum mismatch for ${rel}: expected ${expected.sha256}, got ${actualDigest}`,
        });
      }
    }
    for (const rel of actualNonManifest) {
      if (!Object.hasOwn(listed, rel)) {
        issues.push({
          code: "UNLISTED_FILE",
          path: rel,
          message: `File present on disk is missing from archway.manifest.json: ${rel}`,
        });
      }
    }
  }

  // 2. Secret scan every non-manifest file
  for (const rel of files) {
    if (rel === "archway.manifest.json" || rel === "evals/config-pack-evals.json") continue;
    const raw = readFileSync(join(packDir, rel), "utf8");
    const secretRule = scanRawSecretsInText(raw);
    if (secretRule) {
      issues.push({
        code: "RAW_SECRET_FORBIDDEN",
        path: rel,
        message: `Raw secret material (${secretRule}) found in ${rel}`,
      });
    } else if (containsUriCredential(raw)) {
      issues.push({
        code: "RAW_SECRET_FORBIDDEN",
        path: rel,
        message: `Credential-bearing URI found in ${rel}`,
      });
    }
  }

  // 3. Validate config.json and overlays/*.json
  let canonicalConfigObj: Record<string, unknown> | null = null;
  const configPath = join(packDir, "config.json");
  if (!existsSync(configPath)) {
    issues.push({ code: "MISSING_CONFIG", path: "config.json", message: "config.json is required" });
  } else {
    try {
      const cfg = JSON.parse(readFileSync(configPath, "utf8")) as unknown;
      const checked = validateConnectionsConfigV1(cfg);
      warnings.push(...checked.warnings);
      if (!checked.valid || !checked.canonical) {
        for (const issue of checked.issues) {
          issues.push({ code: issue.code, path: `config.json:${issue.path}`, message: issue.message });
        }
      } else {
        if (checked.adapted_from) {
          issues.push({
            code: "LEGACY_CONFIG_NOT_ALLOWED_IN_PACK",
            path: "config.json",
            message: `agent-pack config.json must use canonical "${CONNECTIONS_CONFIG_V1_SCHEMA_ID}" envelope`,
          });
        }
        if (checked.warnings.some((w) => w.code === "stale_content_hash")) {
          issues.push({
            code: "STALE_CONTENT_HASH",
            path: "config.json",
            message: "config.json content_sha256 does not match canonical digest",
          });
        }
        canonicalConfigObj = checked.canonical as unknown as Record<string, unknown>;
        for (const rel of files.filter((f) => f.startsWith("overlays/") && f.endsWith(".json"))) {
          try {
            const ov = JSON.parse(readFileSync(join(packDir, rel), "utf8")) as unknown;
            if (!isPlainObject(ov)) {
              issues.push({ code: "INVALID_OVERLAY", path: rel, message: "Overlay must be a JSON object" });
              continue;
            }
            const merged = mergeConnectionsConfigOverlay(checked.canonical, ov);
            const mergedCheck = validateConnectionsConfigV1(merged);
            warnings.push(...mergedCheck.warnings);
            if (!mergedCheck.valid) {
              for (const issue of mergedCheck.issues) {
                issues.push({ code: issue.code, path: `${rel}:${issue.path}`, message: issue.message });
              }
            }
          } catch (err) {
            if (err instanceof ConnectionsConfigOverlayError) {
              issues.push({ code: err.code, path: `${rel}:${err.path}`, message: err.message });
            } else {
              issues.push({ code: "INVALID_JSON", path: rel, message: `${rel} is not valid JSON` });
            }
          }
        }
      }
    } catch {
      issues.push({ code: "INVALID_JSON", path: "config.json", message: "config.json is not valid JSON" });
    }
  }

  // 4. Audit permissions.json and mcp.json
  const audit = auditConnectionsPermissions(packDir, options);
  issues.push(...audit.issues);

  let allowedToolsSet = new Set<string>();
  const permsPath = join(packDir, "permissions.json");
  if (existsSync(permsPath)) {
    try {
      const parsedPerms = JSON.parse(readFileSync(permsPath, "utf8")) as unknown;
      if (isPlainObject(parsedPerms) && Array.isArray(parsedPerms.allow)) {
        allowedToolsSet = new Set(parsedPerms.allow.filter((x): x is string => typeof x === "string"));
      }
    } catch {
      // Reported by auditConnectionsPermissions
    }
  }

  // 5. Verify skills/**/SKILL.md frontmatter allowed-tools is a subset of permissions.json allow
  const skillFiles = files.filter((f) => /^skills\/(?:.+\/)?SKILL\.md$/.test(f));
  if (skillFiles.length === 0) {
    issues.push({
      code: "MISSING_SKILL_FILE",
      path: "skills/",
      message: "At least one skills/<name>/SKILL.md file is required",
    });
  }
  for (const rel of skillFiles) {
    const md = readFileSync(join(packDir, rel), "utf8");
    const fm = parseSkillFrontmatter(md);
    if (!fm || !fm.name || !fm.description || !fm.allowedTools || fm.allowedTools.length === 0) {
      issues.push({
        code: "INVALID_SKILL_FRONTMATTER",
        path: rel,
        message: `${rel} must define YAML frontmatter with name, description, and non-empty allowed-tools`,
      });
      continue;
    }
    for (const toolName of fm.allowedTools) {
      if (toolName.includes("*")) {
        issues.push({
          code: "WILDCARD_PERMISSION_FORBIDDEN",
          path: rel,
          message: `Wildcard tool "${toolName}" is forbidden in ${rel}`,
        });
      } else if (!allowedToolsSet.has(toolName)) {
        issues.push({
          code: "SKILL_TOOL_NOT_ALLOWED",
          path: rel,
          message: `Tool "${toolName}" in ${rel} allowed-tools is not permitted by permissions.json allow`,
        });
      }
    }
  }

  // 6. Execute evals/config-pack-evals.json
  const evalsPath = join(packDir, "evals/config-pack-evals.json");
  if (!existsSync(evalsPath)) {
    issues.push({
      code: "MISSING_EVALS_FILE",
      path: "evals/config-pack-evals.json",
      message: "evals/config-pack-evals.json is required",
    });
  } else {
    const evalRes = runPackEvals(readFileSync(evalsPath, "utf8"), canonicalConfigObj);
    issues.push(...evalRes.issues);
    evalsPassed = evalRes.passed;
  }

  return {
    ok: issues.length === 0,
    dir: packDir,
    file_count: files.length,
    evals_passed: evalsPassed,
    issues,
    warnings,
  };
}

function buildStarterPackFiles(brand: string, packageVersion: string): Record<string, string> {
  const slug = slugifyBrand(brand);
  const envPrefix = slugToUnderscore(slug);
  const domain = `${slug}.example`;

  const config = canonicalizeConnectionsConfigV1({
    schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
    resources: {
      sources: [
        {
          kind: "http",
          name: "Storefront Web",
          defaultConsentScope: "unknown",
          environment: "production",
          rateLimitPerMinute: 1200,
          disabled: false,
        },
        {
          kind: "pixel",
          name: "Checkout Pixel",
          defaultConsentScope: "unknown",
          environment: "production",
          rateLimitPerMinute: 600,
          disabled: false,
        },
      ],
      destinations: [
        {
          type: "webhook",
          name: "Orders Webhook",
          enabled: false,
          config: { url: `https://hooks.${domain}/v1/events` },
          eventFilter: {
            sourceNames: ["Storefront Web"],
            include: ["purchase", "checkout_started"],
            when: 'event_name == "purchase" && properties.value_minor >= 1000',
          },
          consentCategory: "analytics",
          testMode: true,
          credentialRef: { $secretRef: `env:${envPrefix}_orders_wh` },
          retryWindowHours: 24,
          maxConcurrency: 4,
          requestsPerSecond: 20,
        },
      ],
      trackingPlans: [
        {
          name: "Core Commerce v1",
          status: "active",
          enforcementMode: "observe",
          rules: {
            allow_unlisted_events: true,
            events: {
              purchase: {
                strip_unknown_properties: false,
                properties: {
                  order_id: { type: "string", required: true },
                  currency: { type: "string", required: true },
                },
              },
            },
          },
        },
      ],
      retlSyncs: [
        {
          name: "VIP Profiles",
          enabled: false,
          driver: "postgres",
          connectionRef: { $secretRef: `env:${envPrefix}_warehouse_ro` },
          querySql: "SELECT user_id, email, ltv_tier FROM analytics.vip_customers",
          primaryKeyColumn: "user_id",
          eventName: "identify",
          eventType: "identify",
          syncMode: "diff",
          removedEventName: "vip_exited",
          columnMapping: {
            user_id: "user_id",
            email: "email",
            traits: { ltv_tier: "ltv_tier" },
          },
          defaultConsentScope: "unknown",
          scheduleMinutes: 60,
        },
      ],
      linkDomain: {
        customDomain: `go.${domain}`,
        brandName: brand,
        appleTeamId: null,
        appleBundleIds: [],
        appleAppClipIds: [],
        applePaths: ["/l/*", "/go/*"],
        iosAppStoreUrl: null,
        androidPackageName: null,
        androidSha256Fingerprints: [],
        defaultFallbackUrl: `https://${domain}`,
      },
    },
  });

  const stagingOverlay = {
    resources: {
      sources: [
        {
          name: "Storefront Web",
          environment: "preview",
          rateLimitPerMinute: 300,
        },
      ],
      destinations: [
        {
          name: "Orders Webhook",
          enabled: false,
          testMode: true,
          config: { url: `https://staging-hooks.${domain}/v1/events` },
          credentialRef: { $secretRef: `env:${envPrefix}_orders_wh_staging` },
        },
      ],
      linkDomain: {
        customDomain: `go.staging.${domain}`,
        defaultFallbackUrl: `https://staging.${domain}`,
      },
    },
  };

  const productionOverlay = {
    resources: {
      sources: [
        {
          name: "Storefront Web",
          environment: "production",
          rateLimitPerMinute: 1200,
        },
      ],
      destinations: [
        {
          name: "Orders Webhook",
          testMode: true,
          config: { url: `https://hooks.${domain}/v1/events` },
          credentialRef: { $secretRef: `env:${envPrefix}_orders_wh_prod` },
        },
      ],
      linkDomain: {
        customDomain: `go.${domain}`,
        defaultFallbackUrl: `https://${domain}`,
      },
    },
  };

  const mcpConfig = {
    schema: CONNECTIONS_MCP_CLIENT_SCHEMA_ID,
    mcpServers: {
      "archway-connections": {
        transport: "stdio",
        command: "npx",
        args: ["-y", DEFAULT_AGENT_PACK_PACKAGE, "mcp"],
        env: {
          CONNECTIONS_URL: "https://connections.example.com",
          CONNECTIONS_MCP_ALLOW_MUTATIONS: "0",
        },
      },
    },
  };

  const permissions = {
    schema: CONNECTIONS_PERMISSIONS_SCHEMA_ID,
    default_policy: "deny",
    allow: [
      "connections_config_schema",
      "connections_config_export",
      "connections_config_validate",
      "connections_config_diff",
      "connections_permissions_audit",
      "connections_pack_verify",
      "connections_describe_fields",
      "connections_evaluate_filter",
      "connections_validate_retl_sql",
    ],
    approval_gates: {
      connections_config_apply: {
        require_confirm: true,
        require_plan_hash: true,
        require_human_approval_on_high_risk: true,
      },
    },
    forbidden_patterns: ["*", "raw_secrets", "unverified_host_sync"],
  };

  const evals = {
    schema: CONNECTIONS_PACK_EVALS_SCHEMA_ID,
    cases: [
      {
        id: "reject-raw-secret-field-in-destination",
        kind: "negative",
        expected_code: "raw_secret_forbidden",
        input: {
          schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
          schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
          resources: {
            destinations: [
              {
                type: "webhook",
                name: "Bad Webhook",
                config: {
                  url: `https://hooks.${domain}/events`,
                  api_key: "placeholder-forbidden-raw-key",
                },
              },
            ],
          },
        },
      },
      {
        id: "reject-unknown-top-level-field",
        kind: "negative",
        expected_code: "unrecognized_keys",
        input: {
          schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
          schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
          unknownField: true,
          resources: {},
        },
      },
      {
        id: "flag-consent-weakening-high-risk",
        kind: "diff_risk",
        expected_risk: "high",
        expected_reason_includes: "defaultConsentScope",
        before: {
          schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
          schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
          resources: {
            sources: [{ kind: "http", name: "Storefront Web", defaultConsentScope: "unknown" }],
          },
        },
        after: {
          schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
          schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
          resources: {
            sources: [{ kind: "http", name: "Storefront Web", defaultConsentScope: "marketing" }],
          },
        },
      },
      {
        id: "flag-live-non-testmode-destination-high-risk",
        kind: "diff_risk",
        expected_risk: "high",
        expected_reason_includes: "live non-testMode",
        before: {
          schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
          schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
          resources: {
            destinations: [
              {
                type: "webhook",
                name: "Orders Webhook",
                enabled: false,
                testMode: true,
                config: { url: `https://hooks.${domain}/v1/events` },
                credentialRef: { $secretRef: `env:${envPrefix}_orders_wh` },
              },
            ],
          },
        },
        after: {
          schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
          schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
          resources: {
            destinations: [
              {
                type: "webhook",
                name: "Orders Webhook",
                enabled: true,
                testMode: false,
                config: { url: `https://hooks.${domain}/v1/events` },
                credentialRef: { $secretRef: `env:${envPrefix}_orders_wh` },
              },
            ],
          },
        },
      },
      {
        id: "flag-tracking-plan-drop-high-risk",
        kind: "diff_risk",
        expected_risk: "high",
        expected_reason_includes: 'enforcementMode "drop"',
        before: {
          schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
          schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
          resources: {
            trackingPlans: [
              {
                name: "Core Commerce v1",
                status: "active",
                enforcementMode: "observe",
                rules: { allow_unlisted_events: true, events: {} },
              },
            ],
          },
        },
        after: {
          schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
          schema_version: CONNECTIONS_CONFIG_V1_SCHEMA_VERSION,
          resources: {
            trackingPlans: [
              {
                name: "Core Commerce v1",
                status: "active",
                enforcementMode: "drop",
                rules: { allow_unlisted_events: true, events: {} },
              },
            ],
          },
        },
      },
      {
        id: "staging-overlay-validates",
        kind: "overlay_valid",
        overlay: stagingOverlay,
      },
    ],
  };

  const agentsMd = [
    `# ${brand} Connections Agent Pack`,
    "",
    "This directory versions declarative `@archwayai/connections` configuration (`archway.connections.config.v1`) alongside portable agent skills, tracking plan policy copy, MCP wiring, and mechanically enforced default-deny permissions.",
    "",
    "## Operating Rules",
    "",
    "- Treat `config.json` and `overlays/*.json` as the source of truth for sources, destinations, tracking plans, Reverse ETL syncs, link domains, and optional CDP settings.",
    '- Never embed raw API keys, write keys, webhook signing secrets, or tokens; use structured `{ "$secretRef": "env:..." }` or `{ "$secretRef": "custody:..." }` references.',
    "- Run `archway-connections config validate --config-file config.json --overlay overlays/staging.json` and `archway-connections pack verify .` before every pull request.",
    "- Always preview changes with `archway-connections config diff` or dry-run `config apply` before passing `--confirm --plan-hash`.",
    "- Treat consent weakening, enabling live non-testMode destinations, tracking-plan `drop` enforcement, custom domain changes, and `--prune` deletions as high-risk changes requiring explicit human approval.",
    "",
  ].join("\n");

  const skillMd = [
    "---",
    "name: connections-config-ops",
    "description: Validate, diff, check drift, and safely promote Archway Connections configuration as code.",
    "allowed-tools:",
    "  - connections_config_schema",
    "  - connections_config_export",
    "  - connections_config_validate",
    "  - connections_config_diff",
    "  - connections_permissions_audit",
    "  - connections_pack_verify",
    "---",
    "",
    "# Connections Config-as-Code Operations",
    "",
    `Use this workflow for ${brand} routing, tracking plan, Reverse ETL, link domain, and optional CDP configuration changes.`,
    "",
    "1. Run `connections_config_validate` on `config.json` with the target environment overlay (`overlays/staging.json` or `overlays/production.json`).",
    "2. Run `connections_config_diff` against the target workspace to inspect `plan_hash`, `current_revision`, and the `risk` assessment.",
    "3. Run `connections_pack_verify` to confirm manifest SHA-256 checksums, byte sizes, zero symlinks, zero raw secrets, and default-deny permissions.",
    "4. Obtain explicit human approval before invoking `connections_config_apply` with `dry_run: false`, `confirm: true`, `plan_hash`, `expected_revision`, and an `idempotency_key`.",
    "5. Re-run `connections_config_diff` (or `archway-connections config drift`) after apply to verify zero drift.",
    "",
  ].join("\n");

  const templateMd = [
    "---",
    "template: tracking-plan-policy",
    "owner: data-engineering",
    "enforcement_default: observe",
    "---",
    "",
    `# ${brand} Event Tracking Plan Policy`,
    "",
    "All commerce events entering Archway Connections must preserve stated visitor consent and canonical minor-unit money fields.",
    "",
    "## Promotion Checklist",
    "",
    "1. Start new tracking plan revisions in `observe` mode in staging.",
    "2. Review `connections_list_contract_violations` until violation rate reaches zero.",
    "3. Promote to `quarantine` or `drop` only after explicit engineering and marketing sign-off.",
    "4. Keep destinations in `testMode: true` until credentials are provisioned via `$secretRef` and test-send succeeds.",
    "",
  ].join("\n");

  const contentFiles: Record<string, string> = {
    "AGENTS.md": agentsMd,
    "config.json": `${JSON.stringify(config, null, 2)}\n`,
    "evals/config-pack-evals.json": `${JSON.stringify(evals, null, 2)}\n`,
    "mcp.json": `${JSON.stringify(mcpConfig, null, 2)}\n`,
    "overlays/production.json": `${JSON.stringify(productionOverlay, null, 2)}\n`,
    "overlays/staging.json": `${JSON.stringify(stagingOverlay, null, 2)}\n`,
    "permissions.json": `${JSON.stringify(permissions, null, 2)}\n`,
    "skills/connections-config-ops/SKILL.md": skillMd,
    "templates/tracking-plan-policy.md": templateMd,
  };

  const manifestFiles: Record<string, { sha256: string; bytes: number }> = {};
  for (const rel of Object.keys(contentFiles).sort()) {
    const buf = Buffer.from(contentFiles[rel]!, "utf8");
    manifestFiles[rel] = {
      sha256: `sha256:${sha256Buffer(buf)}`,
      bytes: buf.length,
    };
  }

  const manifest = {
    schema: CONNECTIONS_AGENT_PACK_SCHEMA_ID,
    package: DEFAULT_AGENT_PACK_PACKAGE,
    package_version: packageVersion,
    config_schema: CONNECTIONS_CONFIG_V1_SCHEMA_ID,
    files: manifestFiles,
  };

  return {
    ...contentFiles,
    "archway.manifest.json": `${JSON.stringify(manifest, null, 2)}\n`,
  };
}

export function initConnectionsAgentPack(
  targetDir: string,
  options: { readonly brand?: string; readonly force?: boolean; readonly packageVersion?: string } = {},
): InitPackResult {
  const brand = options.brand?.trim() || "Northwind Goods";
  const packageVersion = options.packageVersion ?? DEFAULT_AGENT_PACK_VERSION;
  const starter = buildStarterPackFiles(brand, packageVersion);
  const managedPaths = new Set(Object.keys(starter));

  if (existsSync(targetDir)) {
    const stat = lstatSync(targetDir);
    if (stat.isSymbolicLink()) {
      return {
        ok: false,
        code: "SYMLINK_FORBIDDEN",
        message: "Target directory cannot be a symlink",
        dir: targetDir,
        files: [],
      };
    }
    if (!stat.isDirectory()) {
      return {
        ok: false,
        code: "TARGET_NOT_DIRECTORY",
        message: "Target path exists and is not a directory",
        dir: targetDir,
        files: [],
      };
    }
    const existing = collectRelativeEntries(targetDir);
    if (existing.symlinks.length > 0) {
      return {
        ok: false,
        code: "SYMLINK_FORBIDDEN",
        message: `Target directory contains forbidden symlink(s): ${existing.symlinks.join(", ")}`,
        dir: targetDir,
        files: [],
      };
    }
    if (existing.files.length > 0 && !options.force) {
      return {
        ok: false,
        code: "TARGET_NOT_EMPTY",
        message: "Target directory is not empty; pass --force to overwrite managed pack files",
        dir: targetDir,
        files: [],
      };
    }
    const unmanaged = existing.files.filter((rel) => !managedPaths.has(rel));
    if (unmanaged.length > 0) {
      return {
        ok: false,
        code: "TARGET_CONTAINS_UNMANAGED_FILES",
        message: `Refusing to overwrite directory containing unmanaged file(s): ${unmanaged.join(", ")}`,
        dir: targetDir,
        files: [],
      };
    }
  } else {
    mkdirSync(targetDir, { recursive: true });
  }

  const written: string[] = [];
  for (const rel of Object.keys(starter).sort()) {
    const full = join(targetDir, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, starter[rel]!, "utf8");
    written.push(rel);
  }

  return { ok: true, dir: targetDir, files: written };
}
