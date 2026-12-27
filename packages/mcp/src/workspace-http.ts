import { z } from "zod";
import { ConnectionsMcpServer, MCP_SERVER_NAME, MCP_SERVER_VERSION } from "./mcp-server.ts";
import type { ToolDefinition } from "./tools.ts";

/** The host binds each read to the current request's authorized workspace. */
export interface WorkspaceMcpReads {
  findSyncs(limit: number, cursor?: string): Promise<unknown>;
  listRuns(syncId: string, limit: number, cursor?: string): Promise<unknown>;
  getRun(syncId: string, runId: string): Promise<unknown>;
  explain(syncId: string): Promise<unknown>;
}

const versions = ["2025-11-25", "2025-06-18", "2025-03-26"];
const maxRequestBytes = 64 * 1024;
const maxResponseBytes = 256 * 1024;
const page = z.strictObject({ limit: z.int().min(1).max(25).optional(), cursor: z.uuid().optional() });
const syncRef = z.strictObject({ sync_id: z.uuid() });

function readTool<T>(name: string, description: string, inputSchema: z.ZodType<T>, read: (input: T) => Promise<unknown>): ToolDefinition<T> {
  return {
    name, description, inputSchema,
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    async execute(input) {
      return await read(input) ?? { error: "unavailable" };
    },
  };
}

function workspaceTools(reads: WorkspaceMcpReads) {
  const tools: ToolDefinition<unknown>[] = [
    readTool("connections_find_retl_syncs", "Find sync IDs and status in this workspace. Use next_cursor for the next page.", page,
      ({ limit = 10, cursor }) => reads.findSyncs(limit, cursor)),
    readTool("connections_list_retl_runs", "List attempts newest first. Pass next_cursor as cursor for older attempts.",
      page.extend(syncRef.shape), ({ sync_id, limit = 10, cursor }) => reads.listRuns(sync_id, limit, cursor)),
    readTool("connections_get_retl_run", "Read one attempt. Only warehouse_stop=stopped confirms the warehouse stopped the query.",
      syncRef.extend({ run_id: z.uuid() }), ({ sync_id, run_id }) => reads.getRun(sync_id, run_id)),
    readTool("connections_explain_retl_sync", "Compare recorded attempts, row changes and consent holds. Event acceptance does not prove delivery.",
      syncRef, ({ sync_id }) => reads.explain(sync_id)),
  ];
  return new Map(tools.map(tool => [tool.name, tool]));
}

const envelope = z.strictObject({
  jsonrpc: z.literal("2.0"),
  id: z.union([z.string().max(256), z.int()]).optional(),
  method: z.string().min(1),
  params: z.record(z.string(), z.unknown()).optional(),
});
const callParams = z.strictObject({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).optional(),
  _meta: z.record(z.string(), z.unknown()).optional(),
});

function acceptsBoth(header: string) {
  const types = new Set<string>();
  for (const part of header.toLowerCase().split(",")) {
    const [media, ...params] = part.split(";").map(value => value.trim());
    const weight = params.find(value => value.startsWith("q="));
    if (media && (!weight || Number(weight.slice(2)) > 0)) types.add(media);
  }
  return types.has("application/json") && types.has("text/event-stream");
}

/** Stateless server-to-server Streamable HTTP. Caller authentication belongs to the owning admin route. */
export async function handleWorkspaceMcp(request: Request, reads: WorkspaceMcpReads): Promise<Response> {
  const headers = { "cache-control": "no-store", "content-type": "application/json" };
  const empty = (status: number) => new Response(null, { status, headers });
  if (request.headers.has("origin")) return empty(403);
  if (request.method !== "POST") return new Response(null, { status: 405, headers: { ...headers, allow: "POST" } });
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") return empty(415);
  if (!acceptsBoth(request.headers.get("accept") ?? "")) return empty(406);
  const version = request.headers.get("mcp-protocol-version");
  if (version !== null && !versions.includes(version)) return empty(400);

  if (!request.body) return empty(400);
  let raw: unknown;
  try {
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "";
    let bytes = 0;
    for await (const chunk of request.body) {
      bytes += chunk.byteLength;
      if (bytes > maxRequestBytes) return empty(413);
      text += decoder.decode(chunk, { stream: true });
    }
    raw = JSON.parse(text + decoder.decode());
  } catch {
    return empty(400);
  }
  const parsed = envelope.safeParse(raw);
  if (!parsed.success) return empty(400);
  const { id, method, params } = parsed.data;
  if (id === undefined) return empty(202);

  const error = (code: number, message: string) => Response.json({ jsonrpc: "2.0", id, error: { code, message } }, { headers });
  if (method === "initialize") {
    const requested = params?.protocolVersion;
    return Response.json({
      jsonrpc: "2.0", id, result: {
        protocolVersion: typeof requested === "string" && versions.includes(requested) ? requested : versions[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION },
      },
    }, { headers });
  }
  if (!["ping", "tools/list", "tools/call"].includes(method)) return error(-32601, "Method not found");
  if (method === "tools/call" && !callParams.safeParse(params).success) return error(-32602, "Invalid arguments");
  const server = new ConnectionsMcpServer({
    ctx: { allowMutations: false, env: {}, now: () => new Date() },
    tools: workspaceTools(reads),
  });
  const reply = await server.handleMessage(parsed.data);
  if (!reply || reply.error) return error(-32602, "Unknown tool or invalid arguments");
  // Exceptions and validation details may contain upstream data or caller-supplied keys.
  if (reply.result && typeof reply.result === "object" && "isError" in reply.result && reply.result.isError) {
    return Response.json({
      jsonrpc: "2.0", id, result: { isError: true, content: [{ type: "text", text: "Check the arguments and availability of this record." }] },
    }, { headers });
  }
  const body = JSON.stringify(reply);
  if (Buffer.byteLength(body) > maxResponseBytes) return error(-32603, "Result too large. Request a smaller page.");
  return new Response(body, { headers });
}
