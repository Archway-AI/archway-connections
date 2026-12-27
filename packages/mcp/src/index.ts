export { AdminApiError, ConnectionsAdminClient } from "./admin-client.ts";
export type { ConnectionsAdminClientOptions } from "./admin-client.ts";
export {
  auditConnectionsPermissions,
  CONNECTIONS_AGENT_PACK_SCHEMA_ID,
  CONNECTIONS_MCP_CLIENT_SCHEMA_ID,
  CONNECTIONS_PACK_EVALS_SCHEMA_ID,
  CONNECTIONS_PERMISSIONS_SCHEMA_ID,
  initConnectionsAgentPack,
  KNOWN_CONNECTIONS_MCP_TOOLS,
  MUTATING_CONNECTIONS_MCP_TOOLS,
  verifyConnectionsAgentPack,
} from "./agent-pack.ts";
export type { InitPackResult, PackIssue, PackVerifyResult, PermissionsAuditResult } from "./agent-pack.ts";
export { buildDecisionCard, gateMutation } from "./decision.ts";
export type { DecisionCard, DecisionProposalResult, DecisionRisk } from "./decision.ts";
export { createConnectionsTools, isToolResultFailure } from "./tools.ts";
export type { ToolAnnotations, ToolContext, ToolDefinition } from "./tools.ts";
export { createMigrationTools } from "./migration-tools.ts";
export type { MigrationImportOutcome, MigrationToolDeps, ParityReportOutcome } from "./migration-tools.ts";
export { createTenxTools, GOVERNED_ACTION_TYPES, GROWTH_PACK_NAMES } from "./tenx-tools.ts";
export type { ErasureSubject } from "./admin-client.ts";
export { ConnectionsMcpServer, MCP_SERVER_NAME, MCP_SERVER_VERSION } from "./mcp-server.ts";
export type { McpServerOptions } from "./mcp-server.ts";
export { handleWorkspaceMcp } from "./workspace-http.ts";
export type { WorkspaceMcpReads } from "./workspace-http.ts";
export { buildContextFromEnv, runCli } from "./cli.ts";
export type { CliIo } from "./cli.ts";
