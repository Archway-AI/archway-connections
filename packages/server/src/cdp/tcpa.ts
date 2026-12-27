// Proof of consent for marketing text messages (TCPA). The admin API stores it on the ledger row as `evidence.tcpa`.
import { z } from "zod";

const WEB_METHODS = new Set(["web_form", "popup", "checkout"]);
const FORM_METHODS = new Set(["web_form", "popup"]);

/**
 * The typed proof for an SMS marketing opt-in. The minimum on every row is how the person opted in, which sender they
 * agreed to hear from, and a hash of the disclosure text they saw. A web opt-in also needs the IP address and user
 * agent, and a form or popup its form id. A keyword opt-in needs the keyword. An import records that the proof lives
 * with the system that collected it.
 */
export const TcpaEvidenceSchema = z.object({
  opt_in_method: z.enum(["web_form", "popup", "checkout", "keyword", "import"]),
  sender_id: z.string().trim().min(1).max(64),
  disclosure_copy_hash: z.string().regex(/^[0-9a-f]{64}$/, "a lowercase hex SHA-256 of the disclosure text"),
  ip: z.union([z.ipv4(), z.ipv6()]).optional(),
  user_agent: z.string().trim().min(1).max(512).optional(),
  form_id: z.string().trim().min(1).max(128).optional(),
  keyword: z.string().trim().min(1).max(32).optional(),
  doi_sent_at: z.iso.datetime({ offset: true }).optional(),
  doi_confirmed_at: z.iso.datetime({ offset: true }).optional(),
}).superRefine((evidence, ctx) => {
  const require = (field: keyof typeof evidence, reason: string) => {
    if (evidence[field] === undefined) ctx.addIssue({ code: "custom", path: [field], message: `required for ${reason}` });
  };
  if (WEB_METHODS.has(evidence.opt_in_method)) {
    require("ip", "a web opt-in");
    require("user_agent", "a web opt-in");
  }
  if (FORM_METHODS.has(evidence.opt_in_method)) require("form_id", "a form or popup opt-in");
  if (evidence.opt_in_method === "keyword") require("keyword", "a keyword opt-in");
  if (evidence.doi_confirmed_at !== undefined) require("doi_sent_at", "a confirmed double opt-in");
});
export type TcpaEvidence = z.infer<typeof TcpaEvidenceSchema>;

type ConsentRow = { channel: string; purpose: string; status: string; tcpa_evidence?: TcpaEvidence | undefined };

/** Adds an issue when an SMS marketing row that grants or starts a grant lacks its proof. */
export function requireTcpaEvidence(row: ConsentRow, ctx: z.RefinementCtx): void {
  if (row.channel !== "sms" || row.purpose !== "marketing") return;
  if (row.status !== "subscribed" && row.status !== "pending_double_opt_in") return;
  if (!row.tcpa_evidence) {
    ctx.addIssue({ code: "custom", path: ["tcpa_evidence"], message: "required for SMS marketing consent" });
  } else if (row.status === "pending_double_opt_in" && !row.tcpa_evidence.doi_sent_at) {
    ctx.addIssue({ code: "custom", path: ["tcpa_evidence", "doi_sent_at"], message: "required for a pending double opt-in" });
  }
}
