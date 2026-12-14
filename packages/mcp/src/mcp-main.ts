#!/usr/bin/env node
import { buildContextFromEnv } from "./cli.ts";
import { ConnectionsMcpServer } from "./mcp-server.ts";

const ctx = buildContextFromEnv(process.env);
const server = new ConnectionsMcpServer({ ctx });
await server.serveStdio(process.stdin, process.stdout);
