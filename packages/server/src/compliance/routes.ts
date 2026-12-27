// Admin routes for erasure certificates and the consent audit export. Mounted on the admin app (app.ts) behind its auth and workspace guard.
import { personKeysOf } from "@archwayai/connections-spec";
import type { Hono } from "hono";
import { z } from "zod";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { erasureHashOf } from "../lifecycle.ts";
import { buildConsentAuditExport } from "./consent-audit.ts";
import { getCertificate, issueErasureCertificate, listCertificates, retryCertificateFanout, verifyCertificateChain, verifyStoredChain } from "./erasure-certificate.ts";
import type { FanoutRow } from "./erasure-certificate.ts";
import { propagateVendorErasure } from "./vendor-erasure.ts";
import type { ComplianceFanoutConfig } from "./vendor-erasure.ts";

/** The host's dependencies plus the downstream targets of fan-out. Targets and transport come from the host, never from a request. */
export type ComplianceDeps = Deps & { complianceFanout?: ComplianceFanoutConfig };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const issueBody = z.strictObject({
  fanout: z.boolean().optional(),
  subject: z.strictObject({
    email: z.string().min(3).max(320).optional(),
    phone: z.string().min(7).max(40).optional(),
    user_id: z.string().min(1).max(128).optional(),
  }).optional(),
});

const verifyBody = z.strictObject({ certificates: z.array(z.unknown()).max(10_000).optional() });

/** An absent body is an empty object; a body that is not JSON is refused. */
async function jsonBody(raw: Request): Promise<unknown> {
  const text = await raw.text();
  if (text.trim() === "") return {};
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

const fanoutView = (rows: FanoutRow[]) => rows.map((r) => ({
  target_kind: r.target_kind, target_ref: r.target_ref, status: r.status, http_status: r.http_status, error: r.error,
  idempotency_key: r.idempotency_key, updated_at: new Date(r.updated_at).toISOString(),
}));

export function mountComplianceRoutes(admin: Hono, deps: ComplianceDeps, workspaceOf: (ref: string) => Promise<{ id: string } | undefined>): void {
  admin.post("/workspaces/:ws/compliance/erasures/:receiptId/certificate", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const receiptId = c.req.param("receiptId");
    if (!w || !UUID_RE.test(receiptId)) return c.json({ error: "not_found" }, 404);
    const b = issueBody.safeParse(await jsonBody(c.req.raw));
    if (!b.success) return c.json({ error: "invalid_body", issues: b.error.issues.map((i) => ({ path: i.path, code: i.code })) }, 400);
    const { fanout, subject } = b.data;
    const fanoutConfig = deps.complianceFanout;
    if (fanout && !fanoutConfig) return c.json({ error: "fanout_not_configured" }, 409);
    const keys = subject ? personKeysOf(subject) : [];
    if (subject && keys.length === 0) return c.json({ error: "invalid_body", detail: "subject did not yield any valid identifier" }, 400);
    const result = await issueErasureCertificate(deps, w.id, receiptId.toLowerCase(), {
      ...(subject ? { subjectHashes: keys.map(erasureHashOf) } : {}),
      ...(fanout && fanoutConfig ? {
        fanout: async (request) => propagateVendorErasure(deps.credentials, await fanoutConfig.targets(w.id), { ...request, ...(subject ? { subject } : {}) }, fanoutConfig.transport),
      } : {}),
    });
    if (result.kind === "not_found") return c.json({ error: "not_found" }, 404);
    if (result.kind === "subject_mismatch") return c.json({ error: "subject_mismatch", detail: "the subject is not the one this erasure removed" }, 422);
    return c.json({ created: result.created, certificate: result.certificate, fanout: fanoutView(result.fanout) }, result.created ? 201 : 200);
  });

  admin.get("/workspaces/:ws/compliance/certificates", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const q = z.object({ limit: z.coerce.number().int().min(1).max(500).optional(), before_seq: z.coerce.number().int().min(1).optional() }).safeParse(c.req.query());
    if (!q.success) return c.json({ error: "invalid_query" }, 400);
    return c.json({ certificates: await listCertificates(deps, w.id, { limit: q.data.limit, beforeSeq: q.data.before_seq }) });
  });

  admin.post("/workspaces/:ws/compliance/certificates/verify-chain", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const b = verifyBody.safeParse(await jsonBody(c.req.raw));
    if (!b.success) return c.json({ error: "invalid_body" }, 400);
    const supplied = b.data.certificates;
    if (supplied) {
      // A copy held outside (by a regulator, say) must belong to this workspace as well as verify.
      const report = verifyCertificateChain(supplied, { secretKey: deps.secretKey, previousSecretKeys: deps.previousSecretKeys });
      const foreign = supplied.some((x) => (x as { payload?: { workspace_id?: unknown } } | null)?.payload?.workspace_id !== w.id.toLowerCase());
      return c.json({ source: "supplied", ...(report.chain_valid && foreign ? { ...report, chain_valid: false, failure: { index: 0, seq: null, reason: "workspace_mismatch" } } : report) });
    }
    return c.json({ source: "stored", ...await verifyStoredChain(deps, w.id) });
  });

  admin.get("/workspaces/:ws/compliance/certificates/:id", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const id = c.req.param("id");
    if (!w || !UUID_RE.test(id)) return c.json({ error: "not_found" }, 404);
    const found = await getCertificate(deps, w.id, id.toLowerCase());
    return found ? c.json({ certificate: found.certificate, fanout: fanoutView(found.fanout) }) : c.json({ error: "not_found" }, 404);
  });

  admin.post("/workspaces/:ws/compliance/certificates/:id/fanout/retry", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    const id = c.req.param("id");
    if (!w || !UUID_RE.test(id)) return c.json({ error: "not_found" }, 404);
    const b = issueBody.safeParse(await jsonBody(c.req.raw));
    if (!b.success) return c.json({ error: "invalid_body", issues: b.error.issues.map((i) => ({ path: i.path, code: i.code })) }, 400);
    const fanoutConfig = deps.complianceFanout;
    if (!fanoutConfig) return c.json({ error: "fanout_not_configured" }, 409);
    const { subject } = b.data;
    const keys = subject ? personKeysOf(subject) : [];
    if (subject && keys.length === 0) return c.json({ error: "invalid_body", detail: "subject did not yield any valid identifier" }, 400);
    const allTargets = await fanoutConfig.targets(w.id);
    const result = await retryCertificateFanout(deps, w.id, id.toLowerCase(), {
      ...(subject ? { subjectHashes: keys.map(erasureHashOf), hasSubject: true } : {}),
      targets: allTargets.map((t) => ({ kind: t.kind === "cross_wedge_webhook" ? "webhook" : t.kind, ref: t.ref })),
      fanout: async (request, settledKeys) => {
        const pendingTargets = allTargets.filter((t) => {
          const kind = t.kind === "cross_wedge_webhook" ? "webhook" : t.kind;
          return !settledKeys.has(`${kind}:${t.ref}`);
        });
        if (pendingTargets.length === 0) return [];
        return propagateVendorErasure(deps.credentials, pendingTargets, { ...request, ...(subject ? { subject } : {}) }, fanoutConfig.transport);
      },
    });
    if (result.kind === "not_found") return c.json({ error: "not_found" }, 404);
    if (result.kind === "subject_mismatch") return c.json({ error: "subject_mismatch", detail: "the subject is not the one this erasure removed" }, 422);
    return c.json({ retried_count: result.retried_count, certificate: result.certificate, fanout: fanoutView(result.fanout) });
  });

  admin.get("/workspaces/:ws/compliance/consent-audit", async (c) => {
    const w = await workspaceOf(c.req.param("ws"));
    if (!w) return c.json({ error: "not_found" }, 404);
    const q = z.object({ days: z.coerce.number().int().min(1).max(400).default(30) }).safeParse(c.req.query());
    if (!q.success) return c.json({ error: "invalid_query", detail: "days must be an integer between 1 and 400" }, 400);
    const to = nowOf(deps);
    c.header("cache-control", "no-store");
    return c.json(await buildConsentAuditExport(deps, w.id, { from: new Date(to.getTime() - q.data.days * 86_400_000), to }));
  });
}
