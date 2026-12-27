// Spec-compliant, zero-external-dependency Model Context Protocol (MCP) JSON-RPC 2.0 stdio server.
// Implements initialize, notifications/initialized, ping, tools/list, tools/call, resources/list, and resources/read.
import type { Readable, Writable } from "node:stream";
import eventJsonSchema from "@archwayai/connections-spec/schema.json" with { type: "json" };
import { CONNECTIONS_CONFIG_V1_SCHEMA_ID, getConnectionsConfigJsonSchema, makeScrubber } from "@archwayai/connections-sdk";
import { z } from "zod";
import { createConnectionsTools, isToolResultFailure } from "./tools.ts";
import type { ToolContext, ToolDefinition } from "./tools.ts";

export const MCP_SERVER_NAME = "@archwayai/connections-mcp";
export const MCP_SERVER_VERSION = "0.2.0";
const SUPPORTED_PROTOCOL_VERSIONS = ["2025-03-26", "2024-11-05"] as const;
const MAX_LINE_BYTES = 1024 * 1024;

type JsonRpcId = string | number | null;
type JsonRpcRequest = {
  jsonrpc: string;
  id?: JsonRpcId;
  method: string;
  params?: Record<string, unknown>;
};

export type McpServerOptions = {
  ctx: ToolContext;
  tools?: Map<string, ToolDefinition<unknown>>;
  serverName?: string;
  serverVersion?: string;
};

export class ConnectionsMcpServer {
  private readonly ctx: ToolContext;
  private readonly tools: Map<string, ToolDefinition<unknown>>;
  private readonly reviewSyncId: string | undefined;
  private readonly serverName: string;
  private readonly serverVersion: string;

  constructor(opts: McpServerOptions) {
    this.reviewSyncId = opts.ctx.env.CONNECTIONS_MCP_REVIEW_SYNC_ID;
    if (this.reviewSyncId !== undefined) {
      if (!z.uuid().safeParse(this.reviewSyncId).success) {
        throw new Error("CONNECTIONS_MCP_REVIEW_SYNC_ID must be a sync UUID");
      }
      if (opts.tools) throw new Error("Sync review requires the built-in diagnosis tool");
      this.ctx = { ...opts.ctx, allowMutations: false };
      const name = "connections_explain_retl_sync";
      this.tools = new Map([[name, createConnectionsTools().get(name)!]]);
    } else {
      this.ctx = opts.ctx;
      this.tools = opts.tools ?? createConnectionsTools();
    }
    this.serverName = opts.serverName ?? MCP_SERVER_NAME;
    this.serverVersion = opts.serverVersion ?? MCP_SERVER_VERSION;
  }

  /** Handles one parsed JSON-RPC 2.0 message and returns the response object, or `null` for notifications. */
  async handleMessage(raw: unknown): Promise<Record<string, unknown> | null> {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid Request" } };
    }
    const msg = raw as JsonRpcRequest;
    const hasId = Object.hasOwn(msg, "id") && msg.id !== undefined;
    const validId = !hasId || msg.id === null || typeof msg.id === "string" || typeof msg.id === "number";
    const id: JsonRpcId = hasId && validId ? msg.id! : null;

    if (msg.jsonrpc !== "2.0" || typeof msg.method !== "string" || !validId) {
      return { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } };
    }

    // Valid JSON-RPC 2.0 notifications (no `id`) must never receive a response per spec.
    if (!hasId) return null;

    const ok = (result: unknown) => ({ jsonrpc: "2.0", id, result });
    const err = (code: number, message: string, data?: unknown) => ({
      jsonrpc: "2.0",
      id,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    });

    if (msg.params !== undefined && (!msg.params || typeof msg.params !== "object" || Array.isArray(msg.params))) {
      return err(-32602, "Invalid params: expected object");
    }
    const params = msg.params ?? {};

    switch (msg.method) {
      case "initialize": {
        const requested = typeof params.protocolVersion === "string" ? params.protocolVersion : undefined;
        const protocolVersion =
          requested && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
            ? requested
            : SUPPORTED_PROTOCOL_VERSIONS[0];
        return ok({
          protocolVersion,
          capabilities: {
            tools: { listChanged: false },
            resources: { subscribe: false, listChanged: false },
          },
          serverInfo: { name: this.serverName, version: this.serverVersion },
        });
      }

      case "ping":
        return ok({});

      case "tools/list": {
        const tools = [...this.tools.values()].map((t) => ({
          name: t.name,
          description: t.description,
          inputSchema: z.toJSONSchema(t.inputSchema, { unrepresentable: "any" }),
          annotations: t.annotations,
        }));
        return ok({ tools });
      }

      case "tools/call": {
        const name = typeof params.name === "string" ? params.name : "";
        const tool = this.tools.get(name);
        if (!tool) return err(-32602, `Unknown tool: ${name}`);
        if (this.reviewSyncId && !z.object({ sync_id: z.literal(this.reviewSyncId) }).safeParse(params.arguments).success) {
          return err(-32602, "This session is limited to the configured sync");
        }
        const parsedArgs = tool.inputSchema.safeParse(params.arguments ?? {});
        if (!parsedArgs.success) {
          const issues = parsedArgs.error.issues.map((i) => `${i.path.join(".") || "arguments"}: ${i.message}`);
          return ok({
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: "invalid_arguments", issues }, null, 2) }],
          });
        }
        try {
          const data = await tool.execute(parsedArgs.data, this.ctx);
          return ok({
            ...(isToolResultFailure(data) ? { isError: true } : {}),
            content: [{ type: "text", text: JSON.stringify(data, null, 2) }],
            structuredContent: data && typeof data === "object" && !Array.isArray(data) ? data : { result: data },
          });
        } catch (e) {
          const scrubEnv = makeScrubber(
            Object.entries(this.ctx.env)
              .filter(([k, v]) => typeof v === "string" && v.length >= 4 && /secret|key|token|pass|auth|url/i.test(k))
              .map(([, v]) => v),
          );
          const message = scrubEnv(e instanceof Error ? e.message : "tool execution failed").slice(0, 300);
          return ok({
            isError: true,
            content: [{ type: "text", text: JSON.stringify({ error: message }, null, 2) }],
          });
        }
      }

      case "resources/list":
        if (this.reviewSyncId) return ok({ resources: [] });
        return ok({
          resources: [
            {
              uri: "archway://connections/spec/event-schema",
              name: "ArchwayEvent JSON Schema",
              description: `Canonical event JSON Schema (${eventJsonSchema.properties.protocol_version.const}). Use connections_describe_fields to look up aliases, units and privacy.`,
              mimeType: "application/json",
            },
            {
              uri: "archway://connections/config/schema",
              name: "Archway Connections Config v1 JSON Schema",
              description: `Draft 2020-12 JSON Schema for ${CONNECTIONS_CONFIG_V1_SCHEMA_ID} declarative tenant configuration.`,
              mimeType: "application/json",
            },
            {
              uri: "archway://connections/catalog",
              name: "Destination Adapter Catalog",
              description: "Live machine-readable destination manifests, action schemas, and dynamic fields from the configured Connections server.",
              mimeType: "application/json",
            },
          ],
        });

      case "resources/read": {
        if (this.reviewSyncId) return err(-32602, "Resources are unavailable during sync review");
        const uri = typeof params.uri === "string" ? params.uri : "";
        if (uri === "archway://connections/spec/event-schema") {
          return ok({
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(eventJsonSchema, null, 2) }],
          });
        }
        if (uri === "archway://connections/config/schema") {
          return ok({
            contents: [{ uri, mimeType: "application/json", text: JSON.stringify(getConnectionsConfigJsonSchema(), null, 2) }],
          });
        }
        if (uri === "archway://connections/catalog") {
          if (!this.ctx.client) return err(-32603, "Live Connections Admin API not configured (set CONNECTIONS_URL and CONNECTIONS_ADMIN_KEY)");
          try {
            const catalog = await this.ctx.client.getCatalog();
            return ok({
              contents: [{ uri, mimeType: "application/json", text: JSON.stringify(catalog, null, 2) }],
            });
          } catch (e) {
            return err(-32603, e instanceof Error ? e.message : "failed to read catalog");
          }
        }
        return err(-32602, `Unknown resource URI: ${uri}`);
      }

      default:
        return err(-32601, `Method not found: ${msg.method}`);
    }
  }

  /** Attaches newline-delimited JSON-RPC 2.0 framing to `input`/`output` streams and resolves cleanly on EOF. */
  serveStdio(input: Readable, output: Writable): Promise<void> {
    return new Promise<void>((resolve) => {
      let buffer = "";
      let chain = Promise.resolve();

      const writeLine = (obj: Record<string, unknown>) => {
        output.write(`${JSON.stringify(obj)}\n`);
      };

      const processLine = async (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          writeLine({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
          return;
        }
        const reply = await this.handleMessage(parsed);
        if (reply) writeLine(reply);
      };

      let oversized = false;
      input.setEncoding("utf8");
      input.on("data", (chunk: string) => {
        if (oversized) {
          const nl = chunk.indexOf("\n");
          if (nl < 0) return;
          oversized = false;
          buffer = chunk.slice(nl + 1);
        } else {
          buffer += chunk;
        }

        for (;;) {
          const nl = buffer.indexOf("\n");
          if (nl < 0) {
            if (Buffer.byteLength(buffer, "utf8") > MAX_LINE_BYTES) {
              oversized = true;
              buffer = "";
              chain = chain.then(() => {
                writeLine({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Message exceeds 1 MiB limit" } });
              });
            }
            break;
          }
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          if (Buffer.byteLength(line, "utf8") > MAX_LINE_BYTES) {
            chain = chain.then(() => {
              writeLine({ jsonrpc: "2.0", id: null, error: { code: -32600, message: "Message exceeds 1 MiB limit" } });
            });
            continue;
          }
          chain = chain.then(() => processLine(line));
        }
      });

      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        const tail = buffer;
        buffer = "";
        chain = chain
          .then(() => (!oversized && tail.trim() ? processLine(tail) : undefined))
          .finally(() => resolve());
      };

      input.on("end", finish);
      input.on("close", finish);
    });
  }
}
