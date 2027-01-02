#!/usr/bin/env node
import { buildContextFromEnv } from "./cli.ts";
import { ConnectionsMcpServer, MCP_SERVER_NAME, MCP_SERVER_VERSION } from "./mcp-server.ts";

const HELP = `${MCP_SERVER_NAME} v${MCP_SERVER_VERSION} - Model Context Protocol (MCP) JSON-RPC 2.0 stdio server for Archway Connections

Usage:
  npx -y @archwayai/connections-mcp       Start the stdio MCP server (newline-delimited JSON-RPC 2.0)
  connections-mcp                         Start the stdio MCP server
  archway-connections-mcp                 Alias for connections-mcp
  archway-connections --help              Run the companion CLI (offline tools, dry-run inspection, Decision Cards)

Options:
  -h, --help                              Show this help
  -v, --version                           Print version

Environment:
  CONNECTIONS_URL                         Admin API base URL (optional for offline tools)
  CONNECTIONS_ADMIN_KEY                   Admin API bearer token (optional for offline tools)
  CONNECTIONS_MCP_ALLOW_MUTATIONS=1       Allow confirmation-gated write tools when confirm: true is passed
`;

const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  process.stdout.write(HELP);
} else if (args.includes("--version") || args.includes("-v")) {
  process.stdout.write(`${MCP_SERVER_VERSION}\n`);
} else {
  const ctx = buildContextFromEnv(process.env);
  const server = new ConnectionsMcpServer({ ctx });
  await server.serveStdio(process.stdin, process.stdout);
}
