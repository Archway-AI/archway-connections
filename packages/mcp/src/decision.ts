// Human-in-the-Loop Decision Card proposal envelope & two-key mutation safety gate.
// Aligned with @archwayai/ui DecisionCard semantics so agent proposals render directly in Base Layer, Slack, Hermes, or CLI.
import { randomUUID } from "node:crypto";

export type DecisionRisk = "low" | "medium" | "high";

export type DecisionCard<P = Record<string, unknown>> = {
  id: string;
  category: "connections";
  action: string;
  title: string;
  summary: string;
  risk: DecisionRisk;
  workspace: string;
  impact: Record<string, unknown>;
  preview?: Record<string, unknown>;
  payload: P;
  how_to_approve: string;
};

export type DecisionProposalResult<P = Record<string, unknown>> =
  | { status: "proposal_required"; decision_card: DecisionCard<P> }
  | { status: "mutations_disabled"; message: string; decision_card: DecisionCard<P> };

export function buildDecisionCard<P extends Record<string, unknown>>(input: Omit<DecisionCard<P>, "id" | "category" | "how_to_approve">): DecisionCard<P> {
  return {
    id: `dec_${randomUUID().slice(0, 12)}`,
    category: "connections",
    ...input,
    how_to_approve:
      "Review the decision_card summary, impact, and preview. Re-invoke with confirm=true (and CONNECTIONS_MCP_ALLOW_MUTATIONS=1 enabled in the MCP server/CLI environment) to execute.",
  };
}

/**
 * Enforces the two-key mutation gate:
 *   1. `confirm !== true` -> returns a structured Decision Card proposal (zero side effects).
 *   2. `confirm === true` without `allowMutations` -> refuses cleanly with `mutations_disabled` + the Decision Card.
 *   3. Only when BOTH `confirm === true` AND `allowMutations === true` does it return `null` (cleared to execute).
 */
export function gateMutation<P extends Record<string, unknown>>(
  confirm: boolean | undefined,
  allowMutations: boolean,
  card: DecisionCard<P>,
): DecisionProposalResult<P> | null {
  if (confirm !== true) {
    return { status: "proposal_required", decision_card: card };
  }
  if (!allowMutations) {
    return {
      status: "mutations_disabled",
      message: "Live mutations are disabled. Set CONNECTIONS_MCP_ALLOW_MUTATIONS=1 after human approval to execute this Decision Card.",
      decision_card: card,
    };
  }
  return null;
}
