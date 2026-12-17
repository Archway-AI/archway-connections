// Zero-dependency CLI for Archway Connections (`archway-connections`), sharing the exact tool registry & safety gates as MCP.
import { randomUUID } from "node:crypto";
import { closeSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { parseArgs } from "node:util";
import { AdminApiError, CDP_ASSET_KINDS, ConnectionsAdminClient } from "./admin-client.ts";
import { ConnectionsMcpServer, MCP_SERVER_VERSION } from "./mcp-server.ts";
import { createConnectionsTools, isToolResultFailure } from "./tools.ts";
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
  archway-connections config validate --config-json JSON|--config-file PATH
  archway-connections config export <workspace> [--out PATH]
  archway-connections config diff <workspace> --config-json JSON|--config-file PATH
  archway-connections config apply <workspace> --config-json JSON|--config-file PATH [--dry-run] [--confirm --approval-digest HEX]

Global flags:
  --url <url>             Connections server base URL (default: env CONNECTIONS_URL)
  --admin-key-env <var>   Env var holding Admin API key (default: CONNECTIONS_ADMIN_KEY)
  --pretty                Pretty-print JSON output
  --approval-digest <hex> Digest from the reviewed composable write proposal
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

export async function runCli(argv: string[], io: CliIo): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      strict: true,
      options: {
        help: { type: "boolean", short: "h", default: false },
        version: { type: "boolean", short: "v", default: false },
        pretty: { type: "boolean", default: false },
        confirm: { type: "boolean", default: false },
        "approval-digest": { type: "string" },
        purchase: { type: "string" },
        refund: { type: "string" },
        revision: { type: "string" },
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
    io.stderr.write(`${(e as Error).message}\n`);
    return 2;
  }

  const { values, positionals } = parsed;
  if (values.version) {
    io.stdout.write(`${MCP_SERVER_VERSION}\n`);
    return 0;
  }
  if (values.help || positionals.length === 0) {
    io.stdout.write(HELP);
    return 0;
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

  const tools = createConnectionsTools();
  const emit = (data: unknown) => {
    io.stdout.write(`${JSON.stringify(data, null, values.pretty ? 2 : 0)}\n`);
  };
  const invoke = async (toolName: string, rawArgs: unknown, output?: "config" | "asset"): Promise<number> => {
    const tool = tools.get(toolName);
    if (!tool) {
      io.stderr.write(`unknown tool: ${toolName}\n`);
      return 2;
    }
    const check = tool.inputSchema.safeParse(rawArgs);
    if (!check.success) {
      io.stderr.write(`invalid arguments: ${check.error.issues.map((i) => `${i.path.join(".") || "input"}: ${i.message}`).join("; ")}\n`);
      return 2;
    }
    const res = await tool.execute(check.data, ctx);
    const failed = isToolResultFailure(res);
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
      const v = JSON.parse(raw);
      if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${flag} must be a JSON object`);
      return v as Record<string, unknown>;
    } catch (e) {
      throw new Error(`invalid ${flag}: expected a JSON object`, { cause: e });
    }
  };

  const readDocument = (kind: "config" | "asset") => {
    const file = values[`${kind}-file`];
    const json = values[`${kind}-json`];
    if (file !== undefined && json !== undefined) throw new Error(`Pass either --${kind}-file or --${kind}-json, not both`);
    if (file === undefined) return parseJsonArg(`--${kind}-json`, json);
    const raw = readFileSync(file, "utf8");
    if (!raw.trim()) throw new Error(`invalid --${kind}-file: file is empty`);
    return parseJsonArg(`--${kind}-file`, raw);
  };

  const numArg = (raw: string | undefined): number | undefined => (raw !== undefined ? Number(raw) : undefined);

  try {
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
        io.stderr.write("Usage: archway-connections retl <validate-sql|list|preview|run> ...\n");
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
        if (sub === "validate") {
          return await invoke("connections_validate_config", { config: readDocument("config") });
        }
        if (sub === "export") {
          return await invoke("connections_export_config", { workspace: positionals[2] }, "config");
        }
        if (sub === "diff") {
          return await invoke("connections_diff_config", {
            workspace: positionals[2],
            config: readDocument("config"),
          });
        }
        if (sub === "apply") {
          return await invoke("connections_apply_config", {
            workspace: positionals[2],
            config: readDocument("config"),
            dry_run: values["dry-run"],
            confirm: values.confirm,
            approval_digest: values["approval-digest"],
          });
        }
        io.stderr.write("Usage: archway-connections config <validate|export|diff|apply> ...\n");
        return 2;
      }
      default:
        io.stderr.write(`unknown command: ${cmd}\nRun 'archway-connections --help' for usage.\n`);
        return 2;
    }
  } catch (e) {
    if (e instanceof AdminApiError && e.body !== undefined) {
      io.stderr.write(`${e.message}\n${JSON.stringify(e.body, null, values.pretty ? 2 : 0)}\n`);
    } else {
      io.stderr.write(`${(e as Error).message}\n`);
    }
    return 1;
  }
}
