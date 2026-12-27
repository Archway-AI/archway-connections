// Zero-dependency CLI for Archway Connections (`archway-connections`), sharing the exact tool registry & safety gates as MCP.
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, createReadStream, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { parseArgs } from "node:util";
import { isConnectionsConfigV1, isLegacyConnectionsConfig } from "@archwayai/connections-sdk";
import { parseUniqueJson } from "@archwayai/connections-spec/unique-json";
import { AdminApiError, CDP_ASSET_KINDS, ConnectionsAdminClient } from "./admin-client.ts";
import { initConnectionsAgentPack } from "./agent-pack.ts";
import { ConnectionsMcpServer, MCP_SERVER_VERSION } from "./mcp-server.ts";
import { createCliTools, isToolResultFailure } from "./tools.ts";
import type { ToolContext } from "./tools.ts";

export type CliIo = {
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  env: Record<string, string | undefined>;
  fetch?: typeof fetch;
  now?: () => Date;
};

const HELP = `archway-connections v${MCP_SERVER_VERSION} — Agent-first CLI & MCP server for Archway Connections

Usage:
  archway-connections mcp                                         Start MCP JSON-RPC 2.0 stdio server
  archway-connections describe-fields [field] [--event-name X]    Look up event field paths, aliases and units offline
  archway-connections money --currency CODE (--minor N | --decimal D)   Convert minor units and decimal amounts offline
  archway-connections catalog                                     List destination adapter manifests & schemas
  archway-connections workspaces                                  List configured workspaces
  archway-connections sources <workspace>                         List sources in a workspace
  archway-connections destinations <workspace>                    List destinations in a workspace
  archway-connections destination-money <workspace> <destinationId> --purchase legacy|revenue|order_total --refund legacy|refund [--confirm --revision HEX]
  archway-connections health <workspace> <destinationId>          Inspect destination delivery health [--hours 24]
  archway-connections events <workspace>                          Inspect masked recent events [--limit 20] [--event-name X]
  archway-connections log <workspace>                             Inspect redacted delivery log [--destination-id ID] [--status X]
  archway-connections test-send <workspace> <destinationId>       Test send [--source-id UUID] [--event-json JSON]
  archway-connections filter test <expr>                          Offline post-consent filter test [--event-json JSON]
  archway-connections retl validate-sql <sql>                     Offline read-only SQL guard check
  archway-connections retl list <workspace>                       List Reverse ETL syncs
  archway-connections retl trigger-status <workspace> (--sync-id UUID | --sync-slug SLUG)
  archway-connections retl trigger <workspace> (--sync-id UUID | --sync-slug SLUG) --mode incremental|full_resync|reset_cdc --revision HEX --request-id UUID [--approval-digest HEX --confirm]
  archway-connections retl review-deletion <workspace> <syncId>   Inspect test sync blockers, counts and deletion revision
  archway-connections retl delete <workspace> <syncId>            --revision HEX [--approval-digest HEX --confirm]
  archway-connections retl history <workspace> <syncId>           List attempts [--limit N] [--cursor VALUE]
  archway-connections retl drafts <workspace> [syncId]            List drafts [--status pending|approved|rejected|withdrawn] [--updated-since ISO] [--limit N] [--cursor UUID]
  archway-connections retl draft <workspace> <syncId> <draftId>   Review the proposed change and both versions
  archway-connections retl draft-query <workspace> <syncId> <draftId>   Display the original and proposed SQL
  archway-connections retl export-draft <workspace> <syncId> <draftId>   Export a portable approved change
  archway-connections retl preview-promotion <workspace> <syncId> --promotion-json JSON [--column COLUMN]
  archway-connections retl submit-promotion <workspace> <syncId>  --promotion-json JSON [--column COLUMN] --preview-version HEX [--confirm]
  archway-connections retl propose <workspace> <syncId>           --schedule-minutes N|manual --revision HEX [--confirm]
  archway-connections retl propose-mapping <workspace> <syncId>   --field FIELD (--column COLUMN | --remove) --revision HEX [--confirm]
  archway-connections retl propose-query <workspace> <syncId>     --query-file PATH|- --revision HEX [--confirm]
  archway-connections retl approve|reject|withdraw <workspace> <syncId> <draftId> --draft-version HEX --resource-version HEX [--field FIELD (--column COLUMN | --remove) | --query-sha256 HEX] [--confirm]
  archway-connections retl status <workspace> <syncId> <runId>    Inspect one attempt. Only warehouse_stop=stopped confirms the query stopped
  archway-connections retl cancel <workspace> <syncId> <runId>    Propose cancelling a test read [--confirm]. Check retl status for the warehouse outcome
  archway-connections retl explain <workspace> <syncId>           Compare recorded sync totals without exposing source rows
  archway-connections retl preview <workspace> <syncId>           Dry-run Reverse ETL diff preview [--max-rows N]
  archway-connections retl run <workspace> <syncId>               Propose (or with --confirm + CONNECTIONS_MCP_ALLOW_MUTATIONS=1, run) sync
  archway-connections replay <workspace> <destinationId>          Propose/run replay --from ISO --to ISO [--mode failed|all] [--confirm]
  archway-connections verify-webhook                              Verify x-archway-signature --signature SIG --secret-env VAR --body RAW|--body-file PATH
  archway-connections tracking-plans <workspace>                  Read tracking plans
  archway-connections tracking-violations <workspace>             Read contract violations
  archway-connections tracking-plan-put <workspace> --plan-json JSON [--confirm]
  archway-connections cdp data-graph|idr-policy|idr-conflicts|accounts <workspace>
  archway-connections cdp account <workspace> <accountId>
  archway-connections cdp put-data-graph <workspace> --graph-json JSON [--confirm]
  archway-connections cdp put-idr-policy <workspace> --policy-json JSON [--confirm]
  archway-connections cdp split-profile <workspace> <profileId> --id-type TYPE --id-value VALUE --reason REASON [--confirm]
  archway-connections cdp klaviyo-membership <workspace> <sync-id>   Compare a Klaviyo list with an audience sync
  archway-connections cdp klaviyo-subscriptions <workspace> <profile-id>
  archway-connections cdp test-klaviyo-subscription <workspace> <profile-id> <email|sms> <subscribe|unsubscribe> --revision HEX [--confirm --approval-digest HEX]
  archway-connections cdp profiles <workspace>                    List privacy-filtered CDP profiles [--search Q] [--audience-id ID] [--limit N]
  archway-connections cdp profile <workspace> <profileId>         Inspect complete Profile 360 view
  archway-connections cdp audiences <workspace>                   List saved CDP audiences
  archway-connections cdp lists <workspace>                      List static CDP lists
  archway-connections cdp list|list-members|resolve-list <workspace> <listId>
  archway-connections cdp create-list <workspace> --name NAME [--description TEXT]
  archway-connections cdp update-list <workspace> <listId> [--name NAME] [--description TEXT | --clear-description]
  archway-connections cdp delete-list <workspace> <listId>
  archway-connections cdp add-list-members|remove-list-members <workspace> <listId> --profile-ids IDS | --profile-ids-file PATH
  archway-connections cdp resolve-audiences <workspace> [--include-list-ids IDS] [--exclude-list-ids IDS] [--include-audience-ids IDS] [--exclude-audience-ids IDS]
  archway-connections cdp export-list|export-segment|export-journey <workspace> <id> [--out PATH]
  archway-connections cdp import-list|import-segment|import-journey <workspace> --asset-json JSON|--asset-file PATH [--dry-run]
  Member and resolution reads accept --context USE (default internal_personalization).
  IDS are comma-separated UUIDs. A profile ID file contains a JSON array of UUIDs.
  List edits and imports require --confirm and --approval-digest HEX to execute.
  archway-connections cdp explain <workspace> <audId> <profileId> Explain per-clause audience qualification
  archway-connections cdp journeys <workspace>                    List CDP journeys & per-node statuses
  archway-connections cdp journey-runs <workspace> <journeyId>    List journey execution runs [--status X] [--limit N]
  archway-connections cdp node-status <ws> <journeyId> <nodeId>   Propose/set node mode --status draft|manual|live|disabled [--confirm]
  archway-connections cdp materialize <workspace>                 Propose/run SQL traits & audience refresh [--emit-cohort-events] [--confirm]
  archway-connections config schema                               Print Draft 2020-12 JSON Schema for archway.connections.config.v1
  archway-connections config export <workspace> [--out PATH] [--legacy]
  archway-connections config validate (--config-json JSON|--config-file PATH) [--overlay PATH] [--workspace WS]
  archway-connections config diff <workspace> (--config-json JSON|--config-file PATH) [--overlay PATH] [--prune]
  archway-connections config drift <workspace> (--config-json JSON|--config-file PATH) [--overlay PATH] [--prune]
  archway-connections config apply <workspace> (--config-json JSON|--config-file PATH) [--overlay PATH] [--dry-run] [--confirm --plan-hash HASH] [--expected-revision REV] [--idempotency-key KEY] [--prune [--authorize-destructive]]
  To review deletions, add --prune --authorize-destructive. Inspect the proposed deletions.
  Repeat with --plan-hash HASH --expected-revision REV --approval-digest HEX --confirm after approval.
  archway-connections permissions audit <dir>                     Audit agent-pack permissions.json & mcp.json
  archway-connections pack verify <dir>                           Verify agent-pack checksums, symlinks, config, skills, and evals
  archway-connections init <dir> [--brand NAME] [--force]         Scaffold a checksum-pinned Connections agent pack

Global flags:
  --url <url>             Connections server base URL (default: env CONNECTIONS_URL)
  --admin-key-env <var>   Env var holding Admin API key (default: CONNECTIONS_ADMIN_KEY)
  --json                  Emit JSON output (default)
  --pretty                Pretty-print JSON output
  --compact               Emit compact single-line JSON output
  --approval-digest <hex> Digest from the reviewed write proposal
  --plan-hash <hash>      Reviewed sha256 plan_hash for config apply
  --expected-revision <r> Optimistic concurrency sha256 revision (If-Match)
  --idempotency-key <key> Client-supplied Idempotency-Key for config apply
  --confirm               Confirm an approval-gated write (also requires CONNECTIONS_MCP_ALLOW_MUTATIONS=1)
  -h, --help              Show this help
  -v, --version           Print version
`;

export function buildContextFromEnv(env: Record<string, string | undefined>, overrides: { url?: string; adminKeyEnv?: string; fetch?: typeof fetch; now?: () => Date } = {}): ToolContext {
  const baseUrl = overrides.url ?? env.CONNECTIONS_URL;
  const adminKeyVar = overrides.adminKeyEnv ?? "CONNECTIONS_ADMIN_KEY";
  const adminKey = env[adminKeyVar];
  const client =
    baseUrl && adminKey
      ? new ConnectionsAdminClient({ baseUrl, adminKey, fetch: overrides.fetch })
      : undefined;
  return {
    client,
    allowMutations: env.CONNECTIONS_MCP_ALLOW_MUTATIONS === "1",
    env,
    now: overrides.now ?? (() => new Date()),
  };
}

function writeExport(path: string, document: unknown) {
  const temporary = join(dirname(path), `.connections-${randomUUID()}.tmp`);
  const fd = openSync(temporary, "wx", 0o600);
  try {
    try {
      writeFileSync(fd, `${JSON.stringify(document, null, 2)}\n`);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function writeInvocationLog(
  io: CliIo,
  opts: {
    readonly command: string;
    readonly exitCode: number;
    readonly durationMs: number;
    readonly mutated: boolean;
    readonly dryRun: boolean;
  },
): void {
  const logPath = io.env.ARCHWAY_CLI_LOG_PATH?.trim();
  if (!logPath) return;
  const record = {
    invocation_id: randomUUID(),
    tool_call_id: io.env.AGENT_TOOL_CALL_ID?.trim() || null,
    command: opts.command,
    exit_code: opts.exitCode,
    duration_ms: opts.durationMs,
    mutated: opts.mutated,
    timestamp: (io.now ? io.now() : new Date()).toISOString(),
  };
  const line = `${JSON.stringify(record)}\n`;
  if (opts.dryRun) {
    io.stderr.write(line);
    return;
  }
  try {
    mkdirSync(dirname(logPath), { recursive: true });
    appendFileSync(logPath, line, { encoding: "utf8", mode: 0o600 });
  } catch {
    // Best-effort local invocation log; never fail a completed CLI command.
  }
}

async function readModelSql(file: string, stdin: Readable) {
  // Bound the stream before trimming and enforcing the 16,384 character limit.
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let sql = "";
  for await (const chunk of file === "-" ? stdin : createReadStream(file)) {
    sql += decoder.decode(chunk, { stream: true });
    if (sql.length > 65_536) throw new Error("SQL input too large");
  }
  return sql + decoder.decode();
}

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  const startedAt = performance.now();
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      tokens: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
        json: { type: "boolean", default: false },
        pretty: { type: "boolean", default: false },
        compact: { type: "boolean", default: false },
        confirm: { type: "boolean", default: false },
        "approval-digest": { type: "string" },
        "plan-hash": { type: "string" },
        "expected-revision": { type: "string" },
        "idempotency-key": { type: "string" },
        overlay: { type: "string" },
        prune: { type: "boolean", default: false },
        "authorize-destructive": { type: "boolean", default: false },
        legacy: { type: "boolean", default: false },
        workspace: { type: "string" },
        brand: { type: "string" },
        force: { type: "boolean", default: false },
        purchase: { type: "string" },
        refund: { type: "string" },
        revision: { type: "string" },
        "sync-id": { type: "string" },
        "sync-slug": { type: "string" },
        "request-id": { type: "string" },
        "schedule-minutes": { type: "string" },
        "promotion-json": { type: "string" },
        "preview-version": { type: "string" },
        field: { type: "string" },
        column: { type: "string" },
        remove: { type: "boolean" },
        "draft-version": { type: "string" },
        "query-file": { type: "string" },
        "query-sha256": { type: "string" },
        "resource-version": { type: "string" },
        "updated-since": { type: "string" },
        url: { type: "string" },
        "admin-key-env": { type: "string" },
        hours: { type: "string" },
        "plan-json": { type: "string" },
        "graph-json": { type: "string" },
        "policy-json": { type: "string" },
        "id-type": { type: "string" },
        "id-value": { type: "string" },
        reason: { type: "string" },
        limit: { type: "string" },
        cursor: { type: "string" },
        "event-name": { type: "string" },
        currency: { type: "string" },
        minor: { type: "string" },
        decimal: { type: "string" },
        "destination-id": { type: "string" },
        "source-id": { type: "string" },
        status: { type: "string" },
        "event-json": { type: "string" },
        "max-rows": { type: "string" },
        from: { type: "string" },
        to: { type: "string" },
        mode: { type: "string" },
        signature: { type: "string" },
        secret: { type: "string" },
        "secret-env": { type: "string" },
        body: { type: "string" },
        "body-file": { type: "string" },
        search: { type: "string" },
        "audience-id": { type: "string" },
        offset: { type: "string" },
        "emit-cohort-events": { type: "boolean", default: false },
        name: { type: "string" },
        description: { type: "string" },
        "clear-description": { type: "boolean" },
        "profile-ids": { type: "string" },
        "profile-ids-file": { type: "string" },
        context: { type: "string" },
        "include-list-ids": { type: "string" },
        "exclude-list-ids": { type: "string" },
        "include-audience-ids": { type: "string" },
        "exclude-audience-ids": { type: "string" },
        "asset-file": { type: "string" },
        "asset-json": { type: "string" },
        "config-json": { type: "string" },
        "config-file": { type: "string" },
        out: { type: "string" },
        "dry-run": { type: "boolean", default: false },
      },
    });
  } catch (e) {
    const envelope = { error: { code: "INVALID_ARGUMENTS", message: (e as Error).message } };
    io.stderr.write(`${JSON.stringify(envelope)}\n`);
    return argv[0] === "config" && argv[1] === "drift" ? 1 : 2;
  }

  const { values, positionals } = parsed;
  const indent = values.compact ? 0 : values.pretty ? 2 : 0;
  if (values.version) {
    if (values.json) {
      io.stdout.write(`${JSON.stringify({ version: MCP_SERVER_VERSION, schema_version: "1" }, null, indent)}\n`);
    } else {
      io.stdout.write(`${MCP_SERVER_VERSION}\n`);
    }
    return 0;
  }
  if (values.help || positionals.length === 0) {
    io.stdout.write(HELP);
    return 0;
  }

  const mappingFlags = values.field !== undefined || values.column !== undefined || values.remove;
  const draftDecision = positionals[0] === "retl" && ["approve", "reject", "withdraw"].includes(positionals[1] ?? "");
  const proposingMapping = positionals[0] === "retl" && positionals[1] === "propose-mapping";
  const proposingQuery = positionals[0] === "retl" && positionals[1] === "propose-query";
  const readingQuery = positionals[0] === "retl" && positionals[1] === "draft-query";
  const promotionCommand = positionals[0] === "retl" && ["export-draft", "preview-promotion", "submit-promotion"].includes(positionals[1] ?? "");
  if (promotionCommand || values["promotion-json"] !== undefined || values["preview-version"] !== undefined) {
    const allowed = new Set(["json", "compact", "pretty", "url", "admin-key-env", "dry-run"]);
    const exporting = positionals[1] === "export-draft";
    if (!exporting) allowed.add("promotion-json").add("column");
    if (positionals[1] === "submit-promotion") allowed.add("preview-version").add("confirm");
    const flags = parsed.tokens.filter(t => t.kind === "option").map(t => t.name);
    if (!promotionCommand || positionals.length !== (exporting ? 5 : 4) || flags.some(key => !allowed.delete(key))) {
      io.stderr.write(JSON.stringify({ error: {
        code: "INVALID_ARGUMENTS",
        message: "For retl export-draft, preview-promotion or submit-promotion use each supported option once.",
      } }) + "\n");
      return 2;
    }
  } else if (proposingQuery || readingQuery || values["query-file"] !== undefined) {
    const allowed = new Set(["json", "compact", "pretty", "url", "admin-key-env", "dry-run"]);
    if (proposingQuery) allowed.add("revision").add("query-file").add("confirm");
    const flags = parsed.tokens.filter(t => t.kind === "option").map(t => t.name);
    if ((!proposingQuery && !readingQuery) || positionals.length !== (readingQuery ? 5 : 4) ||
        (proposingQuery && (!values["query-file"] || !values.revision)) || flags.some(key => !allowed.delete(key))) {
      io.stderr.write(JSON.stringify({ error: {
        code: "INVALID_ARGUMENTS",
        message: "Use each supported option once. For propose-query supply --revision and --query-file PATH or --query-file - for stdin.",
      } }) + "\n");
      return 2;
    }
  } else if (mappingFlags || draftDecision || proposingMapping || values["query-sha256"] !== undefined) {
    const allowed = new Set(["json", "compact", "pretty", "url", "admin-key-env", "dry-run", "confirm", "field", "column", "remove"]);
    if (proposingMapping) allowed.add("revision");
    else allowed.add("draft-version").add("resource-version");
    if (draftDecision && !mappingFlags) allowed.add("query-sha256");
    const flags = parsed.tokens.filter(t => t.kind === "option").map(t => t.name);
    const invalidMapping = (proposingMapping || mappingFlags) && (!values.field || Boolean(values.remove) === (values.column !== undefined));
    if ((!proposingMapping && !draftDecision) || invalidMapping || flags.some(key => !allowed.delete(key))) {
      io.stderr.write(JSON.stringify({ error: {
        code: "INVALID_ARGUMENTS",
        message: "Use each supported option once. Supply --field with --column or --remove for mappings. Use --query-sha256 alone for SQL decisions.",
      } }) + "\n");
      return 2;
    }
  }
  if (values["authorize-destructive"]) {
    const allowed = new Set([
      "json", "compact", "pretty", "url", "admin-key-env", "config-file", "config-json", "overlay", "prune",
      "authorize-destructive", "dry-run", "confirm", "plan-hash", "expected-revision", "approval-digest", "idempotency-key",
    ]);
    const flags = parsed.tokens.filter(t => t.kind === "option").map(t => t.name);
    const positionalFile = values["config-file"] === undefined && values["config-json"] === undefined;
    if (positionals[0] !== "config" || positionals[1] !== "apply" || !values.prune ||
        positionals.length !== (positionalFile ? 4 : 3) || flags.some(key => !allowed.delete(key))) {
      io.stderr.write(JSON.stringify({ error: {
        code: "INVALID_ARGUMENTS",
        message: "Use --authorize-destructive only with config apply <workspace> --prune and each option once.",
      } }) + "\n");
      return 2;
    }
  }

  const ctx = buildContextFromEnv(io.env, {
    url: values.url,
    adminKeyEnv: values["admin-key-env"],
    fetch: io.fetch,
    now: io.now,
  });

  const cmd = positionals[0]!;
  if (cmd === "mcp") {
    const server = new ConnectionsMcpServer({ ctx });
    await server.serveStdio(io.stdin, io.stdout);
    return 0;
  }

  const commandPath =
    positionals.length >= 2 && ["config", "permissions", "pack", "retl", "cdp", "filter"].includes(cmd)
      ? `${cmd}.${positionals[1]}`
      : cmd;
  let mutated = false;
  let effectiveDryRun =
    values["dry-run"] === true ||
    (cmd === "config" && positionals[1] === "apply" && !values.confirm);

  const tools = createCliTools();
  const emit = (data: unknown) => {
    io.stdout.write(`${JSON.stringify(data, null, indent)}\n`);
  };
  const emitError = (code: string, message: string, extra?: Record<string, unknown>) => {
    io.stderr.write(`${JSON.stringify({ error: { code, message, ...extra } }, null, indent)}\n`);
  };
  const invoke = async (
    toolName: string,
    rawArgs: unknown,
    output?: "config" | "asset",
  ): Promise<number> => {
    const tool = tools.get(toolName);
    if (!tool) {
      emitError("UNKNOWN_TOOL", `unknown tool: ${toolName}`);
      return 2;
    }
    const check = tool.inputSchema.safeParse(rawArgs);
    if (!check.success) {
      emitError(
        "INVALID_ARGUMENTS",
        `invalid arguments: ${check.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`,
      );
      return 2;
    }
    const res = await tool.execute(check.data, ctx);
    const failed = isToolResultFailure(res);
    if (!tool.annotations.readOnlyHint && !effectiveDryRun) {
      const rec = res && typeof res === "object" ? (res as Record<string, unknown>) : null;
      if (toolName === "connections_config_apply" && rec?.applied === true) {
        mutated = rec.idempotent_replay !== true;
      } else if (!failed && (rec?.status === "executed" || rec?.applied === true ||
          (toolName === "cdp_test_klaviyo_subscription" && rec?.result) ||
          (toolName === "connections_trigger_retl_sync" && rec?.accepted === true))) {
        mutated = true;
      }
    }
    if (output && values.out && !failed && res && typeof res === "object" && output in res) {
      const document = output === "config" && "config" in res ? res.config : res;
      writeExport(values.out, document);
    }
    emit(res);
    return failed ? 1 : 0;
  };

  const parseJsonArg = (flag: string, raw: string | undefined): Record<string, unknown> | undefined => {
    if (!raw) return undefined;
    try {
      const v = flag === "--promotion-json" ? parseUniqueJson(raw) : JSON.parse(raw);
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${flag} must be a JSON object`);
      return v as Record<string, unknown>;
    } catch (e) {
      const expected = flag === "--promotion-json" ? "a JSON object with unique property names" : "a JSON object";
      throw new Error(`invalid ${flag}: expected ${expected}`, { cause: e });
    }
  };

  const readDocument = (kind: "config" | "asset", positionalPath?: string) => {
    const file = values[`${kind}-file`] ?? (values[`${kind}-json`] === undefined ? positionalPath : undefined);
    const json = values[`${kind}-json`];
    if (values[`${kind}-file`] !== undefined && json !== undefined) {
      throw new Error(`Pass either --${kind}-file or --${kind}-json, not both`);
    }
    if (file === undefined) return parseJsonArg(`--${kind}-json`, json);
    const raw = readFileSync(file, "utf8");
    if (!raw.trim()) throw new Error(`invalid --${kind}-file: file is empty`);
    return parseJsonArg(`--${kind}-file`, raw);
  };

  const readOverlay = (): Record<string, unknown> | undefined => {
    if (!values.overlay) return undefined;
    const raw = readFileSync(values.overlay, "utf8");
    if (!raw.trim()) throw new Error("invalid --overlay: file is empty");
    return parseJsonArg("--overlay", raw);
  };

  const numArg = (raw: string | undefined): number | undefined => (raw !== undefined ? Number(raw) : undefined);

  let exitCode = 1;
  try {
    exitCode = await (async (): Promise<number> => {
      switch (cmd) {
      case "tracking-plans": return await invoke("connections_get_tracking_plan", { workspace: positionals[1] });
      case "tracking-violations": return await invoke("connections_list_contract_violations", { workspace: positionals[1] });
      case "tracking-plan-put": return await invoke("connections_put_tracking_plan", { ...parseJsonArg("--plan-json", values["plan-json"]), workspace: positionals[1], confirm: values.confirm, approval_digest: values["approval-digest"] });
      case "describe-fields":
        return await invoke("connections_describe_fields", { field: positionals[1], event_name: values["event-name"] });
      case "money":
        return await invoke("connections_money", {
          currency: values.currency,
          minor: values.minor !== undefined && /^\d+$/.test(values.minor) ? Number(values.minor) : values.minor,
          decimal: values.decimal,
        });
      case "catalog":
        return await invoke("connections_list_catalog", {});
      case "workspaces":
        return await invoke("connections_list_workspaces", {});
      case "sources":
        return await invoke("connections_list_sources", { workspace: positionals[1] });
      case "destinations":
        return await invoke("connections_list_destinations", { workspace: positionals[1] });
      case "destination-money":
        return await invoke("connections_update_destination_money", {
          workspace: positionals[1],
          destination_id: positionals[2],
          money: { purchase: values.purchase, refund: values.refund },
          revision: values.revision,
          confirm: values.confirm,
        });
      case "health":
        return await invoke("connections_destination_health", {
          workspace: positionals[1],
          destination_id: positionals[2],
          hours: numArg(values.hours),
        });
      case "events":
        return await invoke("connections_inspect_events", {
          workspace: positionals[1],
          destination_id: values["destination-id"],
          event_name: values["event-name"],
          limit: numArg(values.limit),
        });
      case "log":
        return await invoke("connections_inspect_log", {
          workspace: positionals[1],
          destination_id: values["destination-id"],
          status: values.status,
          limit: numArg(values.limit),
        });
      case "test-send":
        return await invoke("connections_test_send", {
          workspace: positionals[1],
          destination_id: positionals[2],
          source_id: values["source-id"],
          event: parseJsonArg("--event-json", values["event-json"]),
        });
      case "filter": {
        if (positionals[1] !== "test" || !positionals[2]) {
          io.stderr.write("Usage: archway-connections filter test <expr> [--event-json JSON]\n");
          return 2;
        }
        const sample = parseJsonArg("--event-json", values["event-json"]) ?? {
          event_name: "purchase",
          consent: { scope: "marketing" },
          properties: { order_id: "ord_sample", currency: "USD", value_minor: 10_000 },
        };
        return await invoke("connections_evaluate_filter", { filter: positionals[2], event: sample });
      }
      case "retl": {
        const sub = positionals[1];
        if (sub === "validate-sql") return await invoke("connections_validate_retl_sql", { query_sql: positionals[2] });
        if (sub === "list") return await invoke("connections_list_retl_syncs", { workspace: positionals[2] });
        if (sub === "trigger-status" || sub === "trigger" || sub === "review-deletion" || sub === "delete") {
          const trigger = sub === "trigger-status" || sub === "trigger";
          const allowed = new Set(["json", "pretty", "compact", "url", "admin-key-env", "dry-run"]);
          if (trigger) allowed.add("sync-id").add("sync-slug");
          if (sub === "trigger") allowed.add("request-id").add("mode");
          if (sub === "trigger" || sub === "delete") allowed.add("revision").add("confirm").add("approval-digest");
          const flags = parsed.tokens.filter(t => t.kind === "option").map(t => t.name);
          if (positionals.length !== (trigger ? 3 : 4) || flags.some(key => !allowed.delete(key))) {
            emitError("USAGE_ERROR", "Specify one workspace and sync selector. Use each supported option once.");
            return 2;
          }
          const approval = { revision: values.revision, confirm: values.confirm && !effectiveDryRun, approval_digest: values["approval-digest"] };
          if (!trigger) {
            const target = { workspace: positionals[2], sync_id: positionals[3] };
            if (sub === "review-deletion") return await invoke("connections_review_retl_deletion", target);
            return await invoke("connections_delete_retl_sync", { ...target, ...approval });
          }
          const selector = { workspace: positionals[2], sync_id: values["sync-id"], sync_slug: values["sync-slug"] };
          if (sub === "trigger-status") return await invoke("connections_get_retl_trigger", selector);
          return await invoke("connections_trigger_retl_sync", {
            ...selector, ...approval, request_id: values["request-id"], mode: values.mode,
          });
        }
        if (promotionCommand) {
          const target = { workspace: positionals[2], sync_id: positionals[3] };
          if (sub === "export-draft") return await invoke("connections_export_retl_draft", { ...target, draft_id: positionals[4] });
          const request = {
            ...target, promotion: parseJsonArg("--promotion-json", values["promotion-json"]), column: values.column,
          };
          if (sub === "preview-promotion") return await invoke("connections_preview_retl_promotion", request);
          return await invoke("connections_submit_retl_promotion", {
            ...request, preview_version: values["preview-version"], confirm: values.confirm && !effectiveDryRun,
          });
        }
        if (sub === "drafts") {
          if (positionals.length !== 3 && positionals.length !== 4) {
            emitError("USAGE_ERROR", "Usage: archway-connections retl drafts <workspace> [syncId]");
            return 2;
          }
          return await invoke("connections_list_retl_drafts", {
            workspace: positionals[2], sync_id: positionals[3], status: values.status,
            updated_since: values["updated-since"], limit: numArg(values.limit), cursor: values.cursor,
          });
        }
        if (sub === "propose") {
          const minutes = values["schedule-minutes"];
          if (positionals.length !== 4 || !minutes || (minutes !== "manual" && !/^[0-9]+$/.test(minutes))) {
            emitError("USAGE_ERROR", "Usage: archway-connections retl propose <workspace> <syncId> --schedule-minutes N|manual --revision HEX");
            return 2;
          }
          return await invoke("connections_propose_retl_draft", {
            workspace: positionals[2], sync_id: positionals[3], schedule_minutes: minutes === "manual" ? null : Number(minutes),
            revision: values.revision, confirm: values.confirm && !effectiveDryRun,
          });
        }
        if (proposingQuery) {
          let query_sql: string;
          try {
            query_sql = await readModelSql(values["query-file"]!, io.stdin);
          } catch {
            emitError("INVALID_ARGUMENTS", "Could not read model SQL. Supply a UTF-8 query of up to 16,384 characters.");
            return 2;
          }
          return await invoke("connections_propose_retl_query", {
            workspace: positionals[2], sync_id: positionals[3], revision: values.revision, query_sql,
            confirm: values.confirm && !effectiveDryRun,
          });
        }
        const mapping = { field: values.field, column: values.remove ? null : values.column };
        if (sub === "propose-mapping") {
          if (positionals.length !== 4) {
            emitError("USAGE_ERROR", "Usage: archway-connections retl propose-mapping <workspace> <syncId> --field FIELD (--column COLUMN | --remove) --revision HEX");
            return 2;
          }
          return await invoke("connections_propose_retl_mapping", {
            workspace: positionals[2], sync_id: positionals[3], ...mapping,
            revision: values.revision, confirm: values.confirm && !effectiveDryRun,
          });
        }
        if (sub === "draft" || readingQuery || draftDecision) {
          if (positionals.length !== 5) {
            emitError("USAGE_ERROR", `Usage: archway-connections retl ${sub} <workspace> <syncId> <draftId>`);
            return 2;
          }
          const target = { workspace: positionals[2], sync_id: positionals[3], draft_id: positionals[4] };
          if (sub === "draft") return await invoke("connections_get_retl_draft", target);
          if (readingQuery) return await invoke("connections_get_retl_draft_query", target);
          return await invoke(`connections_${sub}_retl_draft`, {
            ...target, draft_version: values["draft-version"], resource_version: values["resource-version"],
            ...(mappingFlags && { mapping_change: mapping }),
            ...(values["query-sha256"] !== undefined && { query_sha256: values["query-sha256"] }),
            confirm: values.confirm && !effectiveDryRun,
          });
        }
        if (sub === "history") {
          return await invoke("connections_list_retl_runs", {
            workspace: positionals[2], sync_id: positionals[3], limit: numArg(values.limit), cursor: values.cursor,
          });
        }
        if (sub === "status" || sub === "cancel") {
          if (positionals.length !== 5) {
            emitError("USAGE_ERROR", `Usage: archway-connections retl ${sub} <workspace> <syncId> <runId>`);
            return 2;
          }
          const target = { workspace: positionals[2], sync_id: positionals[3], run_id: positionals[4] };
          if (sub === "status") return await invoke("connections_get_retl_run", target);
          return await invoke("connections_cancel_retl_run", { ...target, confirm: values.confirm && !effectiveDryRun });
        }
        if (sub === "explain") return await invoke("connections_explain_retl_sync", { workspace: positionals[2], sync_id: positionals[3] });
        if (sub === "preview") {
          return await invoke("connections_preview_retl_sync", {
            workspace: positionals[2],
            sync_id: positionals[3],
            max_rows: numArg(values["max-rows"]),
          });
        }
        if (sub === "run") {
          return await invoke("connections_run_retl_sync", {
            workspace: positionals[2],
            sync_id: positionals[3],
            max_rows: numArg(values["max-rows"]),
            confirm: values.confirm,
          });
        }
        io.stderr.write("Usage: archway-connections retl <validate-sql|list|trigger-status|trigger|review-deletion|delete|drafts|draft|draft-query|propose|propose-mapping|propose-query|approve|reject|withdraw|history|status|cancel|explain|preview|run> ...\n");
        return 2;
      }
      case "replay":
        return await invoke("connections_replay_destination", {
          workspace: positionals[1],
          destination_id: positionals[2],
          from: values.from,
          to: values.to,
          mode: values.mode,
          confirm: values.confirm,
        });
      case "verify-webhook": {
        const rawBody = values["body-file"] ? readFileSync(values["body-file"], "utf8") : values.body;
        return await invoke("connections_verify_webhook", {
          raw_body: rawBody,
          signature: values.signature,
          secret_env: values["secret-env"],
          secret: values.secret,
        });
      }
      case "cdp": {
        const sub = positionals[1];
        if (sub === "data-graph") return await invoke("cdp_get_data_graph", { workspace: positionals[2] });
        if (sub === "idr-policy") return await invoke("cdp_get_idr_policy", { workspace: positionals[2] });
        if (sub === "idr-conflicts") return await invoke("cdp_list_idr_conflicts", { workspace: positionals[2] });
        if (sub === "accounts") return await invoke("cdp_list_accounts", { workspace: positionals[2] });
        if (sub === "account") return await invoke("cdp_get_account", { workspace: positionals[2], account_id: positionals[3] });
        if (sub === "put-data-graph") return await invoke("cdp_put_data_graph", { workspace: positionals[2], graph: parseJsonArg("--graph-json", values["graph-json"]), confirm: values.confirm, approval_digest: values["approval-digest"] });
        if (sub === "put-idr-policy") return await invoke("cdp_put_idr_policy", { workspace: positionals[2], policy: parseJsonArg("--policy-json", values["policy-json"]), confirm: values.confirm, approval_digest: values["approval-digest"] });
        if (sub === "split-profile") return await invoke("cdp_split_profile", { workspace: positionals[2], profile_id: positionals[3], id_type: values["id-type"], id_value_norm: values["id-value"], reason: values.reason, confirm: values.confirm, approval_digest: values["approval-digest"] });
        if (sub === "klaviyo-membership") {
          if (values["dry-run"]) {
            emitError("USAGE_ERROR", "A comparison reads the configured Klaviyo list. No dry run is available.");
            return 2;
          }
          const allowed = new Set(["json", "pretty", "compact", "url", "admin-key-env"]);
          const flags = parsed.tokens.filter(t => t.kind === "option").map(t => t.name);
          if (positionals.length !== 4 || flags.some(key => !allowed.delete(key))) {
            emitError("USAGE_ERROR", "Specify one workspace and audience sync UUID. Use each supported option once.");
            return 2;
          }
          return await invoke("cdp_klaviyo_membership", { workspace: positionals[2], sync_id: positionals[3] });
        }
        if (sub === "klaviyo-subscriptions" || sub === "test-klaviyo-subscription") {
          const target = { workspace: positionals[2], profile_id: positionals[3] };
          if (sub === "klaviyo-subscriptions") return await invoke("cdp_klaviyo_subscriptions", target);
          return await invoke("cdp_test_klaviyo_subscription", {
            ...target, channel: positionals[4], action: positionals[5], revision: values.revision,
            confirm: values.confirm && !effectiveDryRun, approval_digest: values["approval-digest"],
          });
        }
        if (sub === "profiles") {
          return await invoke("cdp_list_profiles", {
            workspace: positionals[2],
            search: values.search,
            audience_id: values["audience-id"],
            limit: numArg(values.limit),
            offset: numArg(values.offset),
          });
        }
        if (sub === "profile") {
          return await invoke("cdp_get_profile", { workspace: positionals[2], profile_id: positionals[3] });
        }
        const workspace = positionals[2];
        const list_id = positionals[3];
        const approval = { confirm: values.confirm, approval_digest: values["approval-digest"] };
        const ids = (raw?: string) => raw?.split(",").map(id => id.trim());
        if (sub === "lists") return await invoke("cdp_list_lists", { workspace });
        if (sub === "list") return await invoke("cdp_get_list", { workspace, list_id });
        if (sub === "list-members") return await invoke("cdp_list_members", { workspace, list_id, context: values.context });
        if (sub === "resolve-list") return await invoke("cdp_resolve_list", { workspace, list_id, context: values.context });
        if (sub === "resolve-audiences") {
          return await invoke("cdp_resolve_audiences", {
            workspace,
            context: values.context,
            include_list_ids: ids(values["include-list-ids"]),
            exclude_list_ids: ids(values["exclude-list-ids"]),
            include_audience_ids: ids(values["include-audience-ids"]),
            exclude_audience_ids: ids(values["exclude-audience-ids"]),
          });
        }
        for (const kind of CDP_ASSET_KINDS) {
          if (sub === `export-${kind}`) {
            return await invoke(`cdp_export_${kind}`, { workspace, [`${kind}_id`]: positionals[3] }, "asset");
          }
          if (sub === `import-${kind}`) {
            const document = readDocument("asset");
            const wrapped = document && Object.hasOwn(document, "asset");
            if (wrapped && (!Object.hasOwn(document, "digest") || Object.keys(document).length !== 2)) {
              throw new Error("Expected an asset or an exported asset and digest");
            }
            return await invoke(`cdp_import_${kind}`, {
              workspace,
              asset: wrapped ? document.asset : document,
              digest: wrapped ? document.digest : undefined,
              dry_run: values["dry-run"],
              ...approval,
            });
          }
        }
        const writeList = (tool: string, payload: object) => {
          if (values["dry-run"]) throw new Error("Omit --confirm to preview list changes");
          return invoke(tool, { workspace, ...payload, ...approval });
        };
        if (sub === "create-list" || sub === "update-list") {
          const create = sub === "create-list";
          if (values["clear-description"] && (create || values.description !== undefined)) {
            throw new Error("Use --clear-description only when updating a list without --description");
          }
          return await writeList(create ? "cdp_create_list" : "cdp_update_list", {
            ...(create ? {} : { list_id }),
            name: values.name, description: values["clear-description"] ? null : values.description,
          });
        }
        if (sub === "delete-list") return await writeList("cdp_delete_list", { list_id });
        if (sub === "add-list-members" || sub === "remove-list-members") {
          const file = values["profile-ids-file"];
          if (file !== undefined && values["profile-ids"] !== undefined) throw new Error("Choose one profile ID input");
          let profile_ids: unknown = ids(values["profile-ids"]);
          if (file !== undefined) {
            try {
              profile_ids = JSON.parse(readFileSync(file, "utf8"));
            } catch {
              throw new Error("Expected a JSON array of profile IDs in --profile-ids-file");
            }
          }
          return await writeList(sub === "add-list-members" ? "cdp_add_list_members" : "cdp_remove_list_members",
            { list_id, profile_ids });
        }
        if (sub === "audiences") {
          return await invoke("cdp_list_audiences", { workspace: positionals[2] });
        }
        if (sub === "explain") {
          return await invoke("cdp_explain_audience", {
            workspace: positionals[2],
            audience_id: positionals[3],
            profile_id: positionals[4],
          });
        }
        if (sub === "journeys") {
          return await invoke("cdp_list_journeys", { workspace: positionals[2] });
        }
        if (sub === "journey-runs") {
          return await invoke("cdp_list_journey_runs", {
            workspace: positionals[2],
            journey_id: positionals[3],
            status: values.status,
            limit: numArg(values.limit),
          });
        }
        if (sub === "node-status") {
          return await invoke("cdp_set_journey_node_status", {
            workspace: positionals[2],
            journey_id: positionals[3],
            node_id: positionals[4],
            status: values.status,
            confirm: values.confirm,
          });
        }
        if (sub === "materialize") {
          return await invoke("cdp_materialize", {
            workspace: positionals[2],
            emit_cohort_events: values["emit-cohort-events"],
            confirm: values.confirm,
          });
        }
        io.stderr.write("Unknown CDP command. See archway-connections --help.\n");
        return 2;
      }
      case "config": {
        const sub = positionals[1];
        if (sub === "schema") {
          return await invoke("connections_config_schema", {});
        }
        if (sub === "export") {
          const toolName = values.legacy ? "connections_export_config" : "connections_config_export";
          return await invoke(toolName, { workspace: positionals[2] }, "config");
        }
        if (sub === "validate") {
          const doc = readDocument("config", positionals[2]);
          const overlay = readOverlay();
          if (doc && isLegacyConnectionsConfig(doc) && !overlay && !values.workspace) {
            return await invoke("connections_validate_config", { config: doc });
          }
          return await invoke("connections_config_validate", {
            config: doc,
            ...(overlay ? { overlay } : {}),
            ...(values.workspace ? { workspace: values.workspace } : {}),
          });
        }
        if (sub === "diff") {
          const doc = readDocument("config", positionals[3]);
          const overlay = readOverlay();
          if (doc && isLegacyConnectionsConfig(doc) && !overlay && !values.prune) {
            return await invoke("connections_diff_config", { workspace: positionals[2], config: doc });
          }
          return await invoke("connections_config_diff", {
            workspace: positionals[2],
            config: doc,
            ...(overlay ? { overlay } : {}),
            prune: values.prune,
          });
        }
        if (sub === "drift") {
          const doc = readDocument("config", positionals[3]);
          const overlay = readOverlay();
          const tool = tools.get("connections_config_diff")!;
          const check = tool.inputSchema.safeParse({
            workspace: positionals[2],
            config: doc,
            ...(overlay ? { overlay } : {}),
            prune: values.prune,
          });
          if (!check.success) {
            emitError(
              "INVALID_ARGUMENTS",
              `invalid arguments: ${check.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}`,
            );
            return 1;
          }
          const plan = (await tool.execute(check.data, ctx)) as Record<string, unknown>;
          emit(plan);
          if (isToolResultFailure(plan)) return 1;
          return plan.has_changes === true ? 2 : 0;
        }
        if (sub === "apply") {
          const doc = readDocument("config", positionals[3]);
          const overlay = readOverlay();
          if (values["authorize-destructive"] && (!isConnectionsConfigV1(doc) || isLegacyConnectionsConfig(doc))) {
            emitError("INVALID_ARGUMENTS", "Destructive authorization requires an archway.connections.config.v1 document.");
            return 2;
          }
          const hasV1Flags = Boolean(
            overlay ||
              values.prune ||
              values["plan-hash"] ||
              values["expected-revision"] ||
              values["idempotency-key"],
          );
          if (doc && isLegacyConnectionsConfig(doc) && !hasV1Flags) {
            return await invoke("connections_apply_config", {
              workspace: positionals[2],
              config: doc,
              dry_run: values["dry-run"],
              confirm: values.confirm,
              approval_digest: values["approval-digest"],
            });
          }
          const dryRun = values["dry-run"] ? true : !values.confirm;
          effectiveDryRun = dryRun;
          return await invoke("connections_config_apply", {
            workspace: positionals[2],
            config: doc,
            ...(overlay ? { overlay } : {}),
            dry_run: dryRun,
            prune: values.prune,
            authorize_destructive: values["authorize-destructive"],
            approval_digest: values["approval-digest"],
            confirm: values.confirm && !values["dry-run"],
            ...(values["plan-hash"] ? { plan_hash: values["plan-hash"] } : {}),
            ...(values["expected-revision"] ? { expected_revision: values["expected-revision"] } : {}),
            ...(values["idempotency-key"] ? { idempotency_key: values["idempotency-key"] } : {}),
          });
        }
        emitError("USAGE_ERROR", "Usage: archway-connections config <schema|export|validate|diff|drift|apply> ...");
        return 2;
      }
      case "permissions": {
        if (positionals[1] === "audit" && positionals[2]) {
          return await invoke("connections_permissions_audit", { dir: positionals[2] });
        }
        emitError("USAGE_ERROR", "Usage: archway-connections permissions audit <dir>");
        return 2;
      }
      case "pack": {
        if (positionals[1] === "verify" && positionals[2]) {
          return await invoke("connections_pack_verify", { dir: positionals[2] });
        }
        emitError("USAGE_ERROR", "Usage: archway-connections pack verify <dir>");
        return 2;
      }
      case "init": {
        const targetDir = positionals[1];
        if (!targetDir) {
          emitError("USAGE_ERROR", "Usage: archway-connections init <dir> [--brand NAME] [--force]");
          return 2;
        }
        const res = initConnectionsAgentPack(targetDir, {
          brand: values.brand,
          force: values.force,
          packageVersion: MCP_SERVER_VERSION,
        });
        emit(res);
        if (res.ok) mutated = true;
        return res.ok ? 0 : 1;
      }
      default:
        emitError("UNKNOWN_COMMAND", `unknown command: ${cmd}. Run 'archway-connections --help' for usage.`);
        return 2;
      }
    })();
  } catch (e) {
    if (e instanceof AdminApiError) {
      const bodyObj = e.body && typeof e.body === "object" ? (e.body as Record<string, unknown>) : null;
      const nestedErr = bodyObj?.error && typeof bodyObj.error === "object" ? (bodyObj.error as Record<string, unknown>) : null;
      const code =
        typeof nestedErr?.code === "string"
          ? nestedErr.code
          : typeof bodyObj?.code === "string"
            ? bodyObj.code
            : `HTTP_${e.status}`;
      emitError(code, e.message, {
        status: e.status,
        ...(e.body !== undefined ? { details: e.body } : {}),
      });
    } else {
      emitError("CLI_ERROR", e instanceof Error ? e.message : String(e));
    }
    exitCode = 1;
  } finally {
    writeInvocationLog(io, {
      command: commandPath,
      exitCode,
      durationMs: Math.max(0, Math.round(performance.now() - startedAt)),
      mutated,
      dryRun: effectiveDryRun,
    });
  }
  return exitCode;
}
