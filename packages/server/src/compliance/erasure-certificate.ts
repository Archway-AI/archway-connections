// Erasure certificates: one signed, hash-chained proof per erasure receipt, readable by a regulator and verifiable offline.
//
// A certificate names its subject only by tombstone hashes (`erasureHashOf` of each person key the erasure removed), never by an
// email, phone, name or user id. Its hash is SHA-256 over canonical JSON of the payload, and each payload carries the hash of the
// workspace's previous certificate, so changing, removing or reordering any certificate breaks every later link. The hash is signed
// with HMAC-SHA256 under a key derived (HKDF) from CONNECTIONS_SECRET_KEY and bound to the workspace.
import { createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Db } from "../db/client.ts";
import { withWorkspaceScope } from "../db/client.ts";
import type { Deps } from "../deps.ts";
import { nowOf } from "../deps.ts";
import { key32 } from "../secrets.ts";
import { idempotencyKeyOf, makeScrubber } from "./vendor-erasure.ts";
import type { FanoutOutcome, FanoutRequest, FanoutStatus, FanoutTargetKind } from "./vendor-erasure.ts";

export const CERTIFICATE_SCHEMA = "archway.compliance.erasure-certificate.v1";
export const GENESIS_HASH = "0".repeat(64);

export type CertificateTarget = { kind: FanoutTargetKind; ref: string; status: FanoutStatus; http_status: number | null; idempotency_key: string };

export type ErasureCertificatePayload = {
  schema: typeof CERTIFICATE_SCHEMA;
  certificate_id: string;
  workspace_id: string;
  erasure_receipt_id: string;
  seq: number;
  prev_chain_hash: string;
  issued_at: string;
  subject_tombstone_hashes: string[];
  /** How many of the subject's hashes hold a resurrection-blocking tombstone when the certificate is issued. */
  tombstones_enforced: number;
  erasure: {
    status: "completed" | "partial";
    /** SHA-256 of the requester's free-text reference, so a ticket can be matched without being disclosed. */
    reference_sha256: string | null;
    requested_at: string;
    completed_at: string | null;
    events_deleted: number;
    deliveries_cancelled: number;
    stopped_before_send: number;
    in_flight_cancelled: number;
  };
  targets: CertificateTarget[];
};

export type ComplianceErasureCertificate = { payload: ErasureCertificatePayload; certificate_hash: string; signature_hmac: string };

export type VerifyResult = { valid: true } | { valid: false; reason: string };
export type SigningKeys = { secretKey: string; previousSecretKeys?: readonly string[] };

/** JSON with object keys sorted at every depth and no whitespace: the same value always gives the same bytes. */
export function canonicalJson(value: unknown): string {
  if (value === undefined || typeof value === "function" || typeof value === "symbol" || typeof value === "bigint") throw new TypeError("value has no canonical JSON form");
  if (typeof value === "number" && !Number.isFinite(value)) throw new TypeError("non-finite number has no canonical JSON form");
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
}

export const sha256Hex = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");

/** A signing key per workspace and purpose, so a certificate moved to another workspace or reused as another document fails to verify. */
function derivedKey(secretKey: string, workspaceId: string, purpose: string): Buffer {
  return Buffer.from(hkdfSync("sha256", key32(secretKey), Buffer.from(workspaceId.toLowerCase(), "utf8"), Buffer.from(`archway-compliance:${purpose}`, "utf8"), 32));
}

export const signHash = (secretKey: string, workspaceId: string, purpose: string, hash: string): string =>
  createHmac("sha256", derivedKey(secretKey, workspaceId, purpose)).update(hash, "utf8").digest("hex");

/** Accepts a signature made under the current key or any retired key still in rotation. */
export function signatureValid(keys: SigningKeys, workspaceId: string, purpose: string, hash: string, signature: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(signature)) return false;
  const given = Buffer.from(signature, "hex");
  return [keys.secretKey, ...(keys.previousSecretKeys ?? [])].some((k) => timingSafeEqual(Buffer.from(signHash(k, workspaceId, purpose, hash), "hex"), given));
}

const HEX64 = /^[0-9a-f]{64}$/;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * Verifies one certificate with nothing but the key: the schema, the hash of the payload, the link to `expectedPrevHash` when given,
 * and the signature. Changing any field of the payload changes its hash, so a changed count, time, target status or link fails.
 */
export function verifyErasureCertificate(cert: unknown, opts: SigningKeys & { expectedPrevHash?: string }): VerifyResult {
  if (!isRecord(cert) || !isRecord(cert.payload)) return { valid: false, reason: "malformed_certificate" };
  const { payload, certificate_hash: hash, signature_hmac: signature } = cert;
  if (payload.schema !== CERTIFICATE_SCHEMA) return { valid: false, reason: "unknown_schema" };
  if (typeof hash !== "string" || !HEX64.test(hash) || typeof signature !== "string") return { valid: false, reason: "malformed_certificate" };
  if (typeof payload.workspace_id !== "string" || typeof payload.prev_chain_hash !== "string" || !HEX64.test(payload.prev_chain_hash)) {
    return { valid: false, reason: "malformed_payload" };
  }
  let computed: string;
  try {
    computed = sha256Hex(canonicalJson(payload));
  } catch {
    return { valid: false, reason: "malformed_payload" };
  }
  if (computed !== hash) return { valid: false, reason: "certificate_hash_mismatch" };
  if (opts.expectedPrevHash !== undefined && payload.prev_chain_hash !== opts.expectedPrevHash) return { valid: false, reason: "prev_chain_hash_mismatch" };
  if (!signatureValid(opts, payload.workspace_id, CERTIFICATE_SCHEMA, hash, signature)) return { valid: false, reason: "signature_invalid" };
  return { valid: true };
}

export type ChainReport = {
  chain_valid: boolean;
  certificates_checked: number;
  head_hash: string;
  failure?: { index: number; seq: number | null; reason: string };
};

/** Verifies a whole chain in order: each certificate valid, `seq` counting up from 1, each linked to the one before and the first to genesis. */
export function verifyCertificateChain(certs: readonly unknown[], keys: SigningKeys): ChainReport {
  let prev = GENESIS_HASH;
  for (let i = 0; i < certs.length; i++) {
    const cert = certs[i];
    const seq = isRecord(cert) && isRecord(cert.payload) && typeof cert.payload.seq === "number" ? cert.payload.seq : null;
    const fail = (reason: string): ChainReport => ({ chain_valid: false, certificates_checked: i, head_hash: prev, failure: { index: i, seq, reason } });
    const one = verifyErasureCertificate(cert, { ...keys, expectedPrevHash: prev });
    if (!one.valid) return fail(one.reason);
    if (seq !== i + 1) return fail("seq_gap");
    if (i > 0 && (cert as ComplianceErasureCertificate).payload.workspace_id !== (certs[0] as ComplianceErasureCertificate).payload.workspace_id) return fail("workspace_mismatch");
    prev = (cert as ComplianceErasureCertificate).certificate_hash;
  }
  return { chain_valid: true, certificates_checked: certs.length, head_hash: prev };
}

/** One id per receipt, known before the certificate is stored, so a fan-out retried after a crash sends the same id and idempotency keys. */
export function certificateIdOf(workspaceId: string, receiptId: string): string {
  const h = sha256Hex(`archway.compliance.certificate:${workspaceId.toLowerCase()}:${receiptId.toLowerCase()}`);
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

type ReceiptRow = {
  id: string; reference: string | null; key_hashes: string[]; status: "completed" | "partial";
  events_deleted: number; deliveries_cancelled: number; stopped_before_send: number; in_flight_cancelled: number;
  sinks: Record<string, { ok: boolean; error?: string }>; requested_at: Date | string; completed_at: Date | string | null;
};

export type CertificateRow = {
  id: string; workspace_id: string; erasure_receipt_id: string; seq: number | string; prev_chain_hash: string;
  certificate_hash: string; signature_hmac: string; certificate_json: ComplianceErasureCertificate; created_at: Date | string;
};

export type FanoutRow = { target_kind: FanoutTargetKind; target_ref: string; status: FanoutStatus; http_status: number | null; error: string | null; idempotency_key: string; updated_at: Date | string };

const iso = (d: Date | string): string => new Date(d).toISOString();

/** The erasure's own sinks (ClickHouse, warehouses) are targets too: the receipt already says whether each one deleted. */
function sinkOutcomes(certificateId: string, sinks: ReceiptRow["sinks"]): FanoutOutcome[] {
  const scrub = makeScrubber([]);
  return Object.entries(sinks).map(([name, s]) => {
    const kind: FanoutTargetKind = /clickhouse/i.test(name) ? "clickhouse" : "warehouse";
    const ref = name.slice(0, 200);
    return { kind, ref, status: s.ok ? "completed" : "failed", httpStatus: null, error: s.ok ? null : scrub(s.error ?? "sink_failed"), idempotencyKey: idempotencyKeyOf(certificateId, kind, ref) };
  });
}

function inWorkspaceScope<T>(deps: Deps, workspaceId: string, fn: (txDeps: Deps) => Promise<T>): Promise<T> {
  return withWorkspaceScope(deps.db, workspaceId, (tx) => fn({ ...deps, db: tx as unknown as Db }));
}

async function certificateOfReceipt(deps: Deps, workspaceId: string, receiptId: string): Promise<CertificateRow | undefined> {
  const { rows } = await deps.db.execute<CertificateRow>(sql`SELECT * FROM compliance_erasure_certificates
    WHERE workspace_id = ${workspaceId}::uuid AND erasure_receipt_id = ${receiptId}::uuid`);
  return rows[0];
}

async function fanoutOfTx(deps: Deps, workspaceId: string, certificateId: string): Promise<FanoutRow[]> {
  const { rows } = await deps.db.execute<FanoutRow>(sql`SELECT target_kind, target_ref, status, http_status, error, idempotency_key, updated_at
    FROM compliance_erasure_fanout WHERE workspace_id = ${workspaceId}::uuid AND certificate_id = ${certificateId}::uuid
    ORDER BY target_kind, target_ref`);
  return rows;
}

export async function fanoutOf(deps: Deps, workspaceId: string, certificateId: string): Promise<FanoutRow[]> {
  return inWorkspaceScope(deps, workspaceId, (tx) => fanoutOfTx(tx, workspaceId, certificateId));
}

export type IssueResult =
  | { kind: "not_found" }
  | { kind: "subject_mismatch" }
  | { kind: "issued"; created: boolean; certificate: ComplianceErasureCertificate; fanout: FanoutRow[] };

export type IssueOptions = {
  /** Tombstone hashes of a subject given for vendor fan-out. Each must be one the receipt erased. */
  subjectHashes?: readonly string[];
  /** Runs before the certificate is stored, outside any transaction, so its outcomes are part of what the certificate signs. */
  fanout?: (request: Omit<FanoutRequest, "subject">) => Promise<FanoutOutcome[]>;
};

const localIssueLocks = new Map<string, Promise<void>>();
const poolLockSemaphores = new WeakMap<object, { active: number; waiters: (() => void)[] }>();

async function withLocalMutex<T>(lockKey: string, fn: () => Promise<T>): Promise<T> {
  const prev = localIssueLocks.get(lockKey) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((r) => { release = r; });
  const tail = prev.then(() => current);
  localIssueLocks.set(lockKey, tail);
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (localIssueLocks.get(lockKey) === tail) localIssueLocks.delete(lockKey);
  }
}

async function withPoolLockSlot<T>(pool: object, maxSlots: number, fn: () => Promise<T>): Promise<T> {
  let sem = poolLockSemaphores.get(pool);
  if (!sem) {
    sem = { active: 0, waiters: [] };
    poolLockSemaphores.set(pool, sem);
  }
  while (sem.active >= maxSlots) {
    await new Promise<void>((r) => sem!.waiters.push(r));
  }
  sem.active++;
  try {
    return await fn();
  } finally {
    sem.active--;
    sem.waiters.shift()?.();
  }
}

async function withSessionAdvisoryLock<T>(deps: Deps, lockKey: string, fn: () => Promise<T>): Promise<T> {
  return withLocalMutex(lockKey, async () => {
    const pgPool = deps.pool ?? (deps.db as unknown as {
      $client?: {
        options?: { max?: number };
        connect?: () => Promise<{ query: (text: string, params?: unknown[]) => Promise<unknown>; release: () => void }>;
      };
    }).$client;
    const poolMax = (pgPool as { options?: { max?: number } } | undefined)?.options?.max;
    // Never check out a dedicated lock connection on a single-connection pool (pool.max < 2), where inner queries would deadlock.
    if (!pgPool?.connect || (typeof poolMax === "number" && poolMax < 2)) return fn();
    // Bound concurrent session-lock clients to at most half the pool so distinct receipt issuances never starve query connections.
    const maxLockSlots = Math.max(1, Math.floor((typeof poolMax === "number" ? poolMax : 10) / 2));
    return withPoolLockSlot(pgPool, maxLockSlots, async () => {
      const client = await pgPool.connect!();
      try {
        await client.query("SELECT pg_advisory_lock(hashtextextended($1, 0))", [lockKey]);
        return await fn();
      } finally {
        await client.query("SELECT pg_advisory_unlock(hashtextextended($1, 0))", [lockKey]).catch(() => {});
        client.release();
      }
    });
  });
}

/**
 * Issues the certificate of one erasure receipt, or returns the one already issued (then nothing is sent again).
 * A per-receipt session advisory lock serializes overlapping issuance calls before downstream fan-out runs; the certificate is then
 * appended to the workspace chain under an advisory lock, in one transaction with its fan-out rows.
 */
export async function issueErasureCertificate(deps: Deps, workspaceId: string, receiptId: string, opts: IssueOptions = {}): Promise<IssueResult> {
  return withSessionAdvisoryLock(deps, `compliance:issue:${workspaceId.toLowerCase()}:${receiptId.toLowerCase()}`, async () => {
    const precheck = await inWorkspaceScope(deps, workspaceId, async (tx) => {
      const existing = await certificateOfReceipt(tx, workspaceId, receiptId);
      if (existing) {
        return { kind: "issued" as const, created: false, certificate: existing.certificate_json, fanout: await fanoutOfTx(tx, workspaceId, existing.id) };
      }
      const { rows } = await tx.db.execute<ReceiptRow>(sql`SELECT id, reference, key_hashes, status, events_deleted, deliveries_cancelled, stopped_before_send,
          in_flight_cancelled, sinks, requested_at, completed_at
        FROM erasure_receipts WHERE workspace_id = ${workspaceId}::uuid AND id = ${receiptId}::uuid`);
      const receipt = rows[0];
      if (!receipt) return { kind: "not_found" as const };
      return { kind: "ready" as const, receipt };
    });
    if (precheck.kind !== "ready") return precheck;
    const { receipt } = precheck;
    const subjectHashes = [...new Set(receipt.key_hashes)].sort();
    if (opts.subjectHashes?.some((h) => !subjectHashes.includes(h))) return { kind: "subject_mismatch" };

    const certificateId = certificateIdOf(workspaceId, receipt.id);
    const occurredAt = iso(receipt.completed_at ?? receipt.requested_at);
    const vendorOutcomes = opts.fanout ? await opts.fanout({ workspaceId, certificateId, subjectTombstoneHashes: subjectHashes, occurredAt }) : [];
    const outcomes = [...sinkOutcomes(certificateId, receipt.sinks), ...vendorOutcomes]
      .sort((a, b) => a.kind.localeCompare(b.kind) || a.ref.localeCompare(b.ref));

    return inWorkspaceScope(deps, workspaceId, async (tx) => {
      await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`compliance:chain:${workspaceId.toLowerCase()}`}, 0))`);
      const raced = await certificateOfReceipt(tx, workspaceId, receiptId);
      if (raced) return { kind: "issued" as const, created: false, certificate: raced.certificate_json, fanout: await fanoutOfTx(tx, workspaceId, raced.id) };
      const head = (await tx.db.execute<{ seq: string; certificate_hash: string }>(sql`SELECT seq, certificate_hash FROM compliance_erasure_certificates
        WHERE workspace_id = ${workspaceId}::uuid ORDER BY seq DESC LIMIT 1`)).rows[0];
      const enforced = (await tx.db.execute<{ n: number }>(sql`SELECT count(*)::int AS n FROM privacy_erasure_tombstones
        WHERE workspace_id = ${workspaceId}::uuid AND person_key_hash = ANY(${sql.param(subjectHashes)}::text[])`)).rows[0]!.n;
      const payload: ErasureCertificatePayload = {
        schema: CERTIFICATE_SCHEMA,
        certificate_id: certificateId,
        workspace_id: workspaceId.toLowerCase(),
        erasure_receipt_id: receipt.id,
        seq: head ? Number(head.seq) + 1 : 1,
        prev_chain_hash: head?.certificate_hash ?? GENESIS_HASH,
        issued_at: nowOf(deps).toISOString(),
        subject_tombstone_hashes: subjectHashes,
        tombstones_enforced: enforced,
        erasure: {
          status: receipt.status,
          reference_sha256: receipt.reference === null ? null : sha256Hex(receipt.reference),
          requested_at: iso(receipt.requested_at),
          completed_at: receipt.completed_at === null ? null : iso(receipt.completed_at),
          events_deleted: receipt.events_deleted,
          deliveries_cancelled: receipt.deliveries_cancelled,
          stopped_before_send: receipt.stopped_before_send,
          in_flight_cancelled: receipt.in_flight_cancelled,
        },
        targets: outcomes.map((o) => ({ kind: o.kind, ref: o.ref, status: o.status, http_status: o.httpStatus, idempotency_key: o.idempotencyKey })),
      };
      const certificateHash = sha256Hex(canonicalJson(payload));
      const certificate: ComplianceErasureCertificate = {
        payload,
        certificate_hash: certificateHash,
        signature_hmac: signHash(deps.secretKey, payload.workspace_id, CERTIFICATE_SCHEMA, certificateHash),
      };
      await tx.db.execute(sql`INSERT INTO compliance_erasure_certificates
        (id, workspace_id, erasure_receipt_id, seq, prev_chain_hash, certificate_hash, signature_hmac, certificate_json, created_at)
        VALUES (${certificateId}::uuid, ${workspaceId}::uuid, ${receipt.id}::uuid, ${payload.seq}, ${payload.prev_chain_hash}, ${certificateHash},
          ${certificate.signature_hmac}, ${JSON.stringify(certificate)}::jsonb, ${payload.issued_at}::timestamptz)`);
      if (outcomes.length > 0) {
        const seenKeys = new Set<string>();
        for (const o of outcomes) {
          const key = `${o.kind}:${o.ref}`;
          if (seenKeys.has(key)) {
            throw new Error(`Duplicate erasure fan-out outcome for target ${key}`);
          }
          seenKeys.add(key);
        }
        const ordered = [...outcomes].sort((a, b) => a.kind.localeCompare(b.kind) || a.ref.localeCompare(b.ref));
        await tx.db.execute(sql`INSERT INTO compliance_erasure_fanout
          (certificate_id, workspace_id, target_kind, target_ref, status, idempotency_key, http_status, error, updated_at)
          SELECT ${certificateId}::uuid, ${workspaceId}::uuid, u.target_kind, u.target_ref, u.status, u.idempotency_key, u.http_status, u.error, ${payload.issued_at}::timestamptz
          FROM unnest(
            ${sql.param(ordered.map((o) => o.kind))}::text[],
            ${sql.param(ordered.map((o) => o.ref))}::text[],
            ${sql.param(ordered.map((o) => o.status))}::text[],
            ${sql.param(ordered.map((o) => o.idempotencyKey))}::text[],
            ${sql.param(ordered.map((o) => o.httpStatus))}::integer[],
            ${sql.param(ordered.map((o) => o.error))}::text[]
          ) AS u(target_kind, target_ref, status, idempotency_key, http_status, error)`);
      }
      return { kind: "issued" as const, created: true, certificate, fanout: await fanoutOfTx(tx, workspaceId, certificateId) };
    });
  });
}

export async function listCertificates(deps: Deps, workspaceId: string, o: { limit?: number; beforeSeq?: number } = {}) {
  const before = o.beforeSeq === undefined ? sql`` : sql` AND seq < ${o.beforeSeq}`;
  return inWorkspaceScope(deps, workspaceId, async (tx) => {
    const { rows } = await tx.db.execute<Pick<CertificateRow, "id" | "seq" | "erasure_receipt_id" | "certificate_hash" | "prev_chain_hash" | "created_at">>(sql`
      SELECT id, seq, erasure_receipt_id, certificate_hash, prev_chain_hash, created_at FROM compliance_erasure_certificates
      WHERE workspace_id = ${workspaceId}::uuid${before} ORDER BY seq DESC LIMIT ${Math.min(o.limit ?? 100, 500)}`);
    return rows.map((r) => ({ ...r, seq: Number(r.seq), created_at: iso(r.created_at) }));
  });
}

async function getCertificateTx(deps: Deps, workspaceId: string, id: string): Promise<{ certificate: ComplianceErasureCertificate; fanout: FanoutRow[] } | undefined> {
  const { rows } = await deps.db.execute<CertificateRow>(sql`SELECT * FROM compliance_erasure_certificates WHERE workspace_id = ${workspaceId}::uuid AND id = ${id}::uuid`);
  const row = rows[0];
  return row ? { certificate: row.certificate_json, fanout: await fanoutOfTx(deps, workspaceId, row.id) } : undefined;
}

export async function getCertificate(deps: Deps, workspaceId: string, id: string): Promise<{ certificate: ComplianceErasureCertificate; fanout: FanoutRow[] } | undefined> {
  return inWorkspaceScope(deps, workspaceId, (tx) => getCertificateTx(tx, workspaceId, id));
}

export type RetryFanoutResult =
  | { kind: "not_found" }
  | { kind: "subject_mismatch" }
  | { kind: "retried"; retried_count: number; certificate: ComplianceErasureCertificate; fanout: FanoutRow[] };

/**
 * Retries missing, failed, or pending downstream fan-out targets for an already-issued certificate without modifying the
 * immutable certificate row and without re-sending targets already accepted or completed.
 */
const FANOUT_PENDING_STALE_MS = 5 * 60_000;

export async function retryCertificateFanout(
  deps: Deps,
  workspaceId: string,
  certificateId: string,
  opts: {
    subjectHashes?: readonly string[];
    hasSubject?: boolean;
    targets?: readonly { kind: FanoutTargetKind; ref: string }[];
    fanout: (request: Omit<FanoutRequest, "subject">, settledTargetKeys: ReadonlySet<string>) => Promise<FanoutOutcome[]>;
  },
): Promise<RetryFanoutResult> {
  const VENDOR_KINDS = new Set<FanoutTargetKind>(["klaviyo", "hubspot", "webhook"]);
  const reclaimSkipped = Boolean(opts.hasSubject || (opts.subjectHashes && opts.subjectHashes.length > 0));
  const claimed = await inWorkspaceScope(deps, workspaceId, async (tx) => {
    await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`compliance:fanout-retry:${certificateId.toLowerCase()}`}, 0))`);
    const found = await getCertificateTx(tx, workspaceId, certificateId);
    if (!found) return { kind: "not_found" as const };
    const subjectHashes = found.certificate.payload.subject_tombstone_hashes;
    if (opts.subjectHashes?.some((h) => !subjectHashes.includes(h))) return { kind: "subject_mismatch" as const };
    const nowMs = nowOf(tx).getTime();
    const claimAt = new Date(nowMs).toISOString();
    const staleBefore = new Date(nowMs - FANOUT_PENDING_STALE_MS).toISOString();
    const existingByKey = new Map(found.fanout.map((r) => [`${r.target_kind}:${r.target_ref}`, r]));
    const skip = new Set<string>(
      found.fanout
        .filter((r) =>
          !VENDOR_KINDS.has(r.target_kind) ||
          r.status === "completed" ||
          r.status === "accepted" ||
          (r.status === "skipped" && !reclaimSkipped) ||
          (r.status === "pending" && nowMs - new Date(r.updated_at).getTime() < FANOUT_PENDING_STALE_MS),
        )
        .map((r) => `${r.target_kind}:${r.target_ref}`),
    );
    const certId = found.certificate.payload.certificate_id;
    const candidates: { kind: FanoutTargetKind; ref: string }[] = opts.targets
      ? opts.targets.filter((t) => VENDOR_KINDS.has(t.kind))
      : found.fanout.filter((r) => VENDOR_KINDS.has(r.target_kind)).map((r) => ({ kind: r.target_kind, ref: r.target_ref }));
    // Atomically insert new vendor targets as pending or claim failed/skipped(with subject)/stale-pending vendor targets inside the advisory lock.
    // Local sink rows (clickhouse, warehouse) are never mutated by vendor fan-out retries.
    const toInsertMap = new Map<string, { kind: FanoutTargetKind; ref: string }>();
    const toReclaimMap = new Map<string, { kind: FanoutTargetKind; ref: string }>();
    for (const t of candidates) {
      const key = `${t.kind}:${t.ref}`;
      if (skip.has(key)) continue;
      if (!existingByKey.has(key)) {
        if (!toInsertMap.has(key)) toInsertMap.set(key, t);
      } else if (!toReclaimMap.has(key)) {
        toReclaimMap.set(key, t);
      }
    }
    const toInsert = [...toInsertMap.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.ref.localeCompare(b.ref));
    if (toInsert.length > 0) {
      const ins = await tx.db.execute<{ target_kind: string; target_ref: string }>(sql`INSERT INTO compliance_erasure_fanout
        (certificate_id, workspace_id, target_kind, target_ref, status, idempotency_key, http_status, error, updated_at)
        SELECT ${certificateId}::uuid, ${workspaceId}::uuid, u.target_kind, u.target_ref, 'pending', u.idempotency_key, null, null, ${claimAt}::timestamptz
        FROM unnest(
          ${sql.param(toInsert.map((t) => t.kind))}::text[],
          ${sql.param(toInsert.map((t) => t.ref))}::text[],
          ${sql.param(toInsert.map((t) => idempotencyKeyOf(certId, t.kind, t.ref)))}::text[]
        ) AS u(target_kind, target_ref, idempotency_key)
        ON CONFLICT (certificate_id, target_kind, target_ref) DO NOTHING
        RETURNING target_kind, target_ref`);
      const insertedKeys = new Set(ins.rows.map((r) => `${r.target_kind}:${r.target_ref}`));
      for (const t of toInsert) {
        const key = `${t.kind}:${t.ref}`;
        if (!insertedKeys.has(key)) skip.add(key);
      }
    }
    const toReclaim = [...toReclaimMap.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.ref.localeCompare(b.ref));
    if (toReclaim.length > 0) {
      const reclaimable = reclaimSkipped
        ? sql`(f.status IN ('failed', 'skipped') OR (f.status = 'pending' AND f.updated_at < ${staleBefore}::timestamptz))`
        : sql`(f.status = 'failed' OR (f.status = 'pending' AND f.updated_at < ${staleBefore}::timestamptz))`;
      const upd = await tx.db.execute<{ target_kind: string; target_ref: string }>(sql`UPDATE compliance_erasure_fanout AS f
        SET status = 'pending', updated_at = ${claimAt}::timestamptz
        FROM unnest(
          ${sql.param(toReclaim.map((t) => t.kind))}::text[],
          ${sql.param(toReclaim.map((t) => t.ref))}::text[]
        ) AS u(target_kind, target_ref)
        WHERE f.workspace_id = ${workspaceId}::uuid
          AND f.certificate_id = ${certificateId}::uuid
          AND f.target_kind = u.target_kind
          AND f.target_ref = u.target_ref
          AND ${reclaimable}
        RETURNING f.target_kind, f.target_ref`);
      const reclaimedKeys = new Set(upd.rows.map((r) => `${r.target_kind}:${r.target_ref}`));
      for (const t of toReclaim) {
        const key = `${t.kind}:${t.ref}`;
        if (!reclaimedKeys.has(key)) skip.add(key);
      }
    }
    return { kind: "claimed" as const, found, subjectHashes, skip };
  });
  if (claimed.kind !== "claimed") return claimed;
  const { found, subjectHashes, skip } = claimed;
  const occurredAt = found.certificate.payload.erasure.completed_at ?? found.certificate.payload.erasure.requested_at;
  const outcomes = await opts.fanout(
    { workspaceId, certificateId: found.certificate.payload.certificate_id, subjectTombstoneHashes: subjectHashes, occurredAt },
    skip,
  );
  const updatedAt = nowOf(deps).toISOString();
  const activeOutcomes = outcomes.filter((o) => !skip.has(`${o.kind}:${o.ref}`));
  const fanout = await inWorkspaceScope(deps, workspaceId, async (tx) => {
    await tx.db.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`compliance:fanout-retry:${certificateId.toLowerCase()}`}, 0))`);
    if (activeOutcomes.length > 0) {
      // Preserve sequential SQL conflict semantics: once a target reaches a terminal state
      // ('completed' or 'accepted'), later duplicate outcomes for the same target must not overwrite it.
      const deduped = new Map<string, FanoutOutcome>();
      for (const o of activeOutcomes) {
        const key = `${o.kind}:${o.ref}`;
        const previous = deduped.get(key);
        if (previous && (previous.status === "completed" || previous.status === "accepted")) continue;
        deduped.set(key, o);
      }
      const ordered = [...deduped.values()].sort((a, b) => a.kind.localeCompare(b.kind) || a.ref.localeCompare(b.ref));
      await tx.db.execute(sql`INSERT INTO compliance_erasure_fanout
        (certificate_id, workspace_id, target_kind, target_ref, status, idempotency_key, http_status, error, updated_at)
        SELECT ${certificateId}::uuid, ${workspaceId}::uuid, u.target_kind, u.target_ref, u.status, u.idempotency_key, u.http_status, u.error, ${updatedAt}::timestamptz
        FROM unnest(
          ${sql.param(ordered.map((o) => o.kind))}::text[],
          ${sql.param(ordered.map((o) => o.ref))}::text[],
          ${sql.param(ordered.map((o) => o.status))}::text[],
          ${sql.param(ordered.map((o) => o.idempotencyKey))}::text[],
          ${sql.param(ordered.map((o) => o.httpStatus))}::integer[],
          ${sql.param(ordered.map((o) => o.error))}::text[]
        ) AS u(target_kind, target_ref, status, idempotency_key, http_status, error)
        ON CONFLICT (certificate_id, target_kind, target_ref) DO UPDATE
          SET status = EXCLUDED.status, http_status = EXCLUDED.http_status, error = EXCLUDED.error, updated_at = EXCLUDED.updated_at
          WHERE compliance_erasure_fanout.status NOT IN ('completed', 'accepted')`);
    }
    return fanoutOfTx(tx, workspaceId, certificateId);
  });
  return {
    kind: "retried",
    retried_count: activeOutcomes.length,
    certificate: found.certificate,
    fanout,
  };
}

/**
 * Verifies the stored chain of a workspace: the columns of each row must agree with the signed JSON it holds (so neither can be
 * edited alone), and the JSON must verify as a chain.
 */
export async function verifyStoredChainTx(deps: Deps, workspaceId: string): Promise<ChainReport> {
  const { rows } = await deps.db.execute<CertificateRow>(sql`SELECT * FROM compliance_erasure_certificates WHERE workspace_id = ${workspaceId}::uuid ORDER BY seq`);
  const keys = { secretKey: deps.secretKey, previousSecretKeys: deps.previousSecretKeys };
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i]!;
    const c = r.certificate_json;
    const agrees = isRecord(c) && isRecord(c.payload) && c.payload.certificate_id === r.id && c.payload.erasure_receipt_id === r.erasure_receipt_id
      && c.payload.workspace_id === workspaceId.toLowerCase() && c.payload.seq === Number(r.seq) && c.payload.prev_chain_hash === r.prev_chain_hash
      && c.certificate_hash === r.certificate_hash && c.signature_hmac === r.signature_hmac;
    if (!agrees) {
      const prior = verifyCertificateChain(rows.slice(0, i).map((x) => x.certificate_json), keys);
      return { chain_valid: false, certificates_checked: i, head_hash: prior.head_hash, failure: { index: i, seq: Number(r.seq), reason: "row_columns_disagree_with_certificate" } };
    }
  }
  return verifyCertificateChain(rows.map((r) => r.certificate_json), keys);
}

export async function verifyStoredChain(deps: Deps, workspaceId: string): Promise<ChainReport> {
  return inWorkspaceScope(deps, workspaceId, (tx) => verifyStoredChainTx(tx, workspaceId));
}
