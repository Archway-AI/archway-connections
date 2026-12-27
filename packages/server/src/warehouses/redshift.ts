import { createHash, createHmac } from "node:crypto";
import { setTimeout as pause } from "node:timers/promises";
import { compileWarehouseAudience, EXTERNAL_WAREHOUSE_CAPABILITIES } from "@archwayai/connections-cdp";
import type { SchemaGraph, WarehouseAudienceOptions, WarehouseBinding, WarehouseParameter, WarehouseQuery } from "@archwayai/connections-cdp";
import { z } from "zod";
import { seal } from "../secrets.ts";
import {
  appendRows, loopbackOrigin, malformed, MAX_WAREHOUSE_BYTES, MAX_WAREHOUSE_RESPONSES, MAX_WAREHOUSE_ROWS, prepareQuery,
  resultColumns, rowLimit, vendorArray, vendorCount, vendorHandle, vendorObject, WarehouseSafeError,
} from "./common.ts";
import type { VendorObject, WarehouseDriverRuntime, WarehouseRow } from "./common.ts";
import type { ExternalWarehouseRuntime } from "./drivers.ts";
import { managed } from "./in-warehouse-diff.ts";
import type { InWarehouseExecutor, ManagedSql } from "./in-warehouse-diff.ts";

const identifier = z.string().regex(/^[A-Za-z_][A-Za-z_0-9]{0,62}$/);

export const redshiftConfigSchema = z.strictObject({
  // The Data API origin is built from this alone, so no request or connection can steer the host.
  region: z.string().regex(/^[a-z]{2}-[a-z]+-\d$/),
  clusterIdentifier: z.string().regex(/^[a-z](?:[a-z0-9]|-(?!-)){0,61}[a-z0-9]$/).optional(),
  dbUser: identifier.optional(),
  workgroupName: z.string().regex(/^[a-z0-9](?:[a-z0-9-]{1,62})$/).optional(),
  database: identifier,
  schema: identifier,
  accessKeyId: z.string().regex(/^[A-Z0-9]{16,128}$/),
  secretAccessKey: z.string().regex(/^[A-Za-z0-9/+=]{40}$/),
  sessionToken: z.string().regex(/^[A-Za-z0-9/+=]{16,4096}$/).optional(),
  timeoutMs: z.number().int().min(1000).max(30_000).default(30_000),
}).superRefine((config, ctx) => {
  const cluster = config.clusterIdentifier !== undefined;
  const serverless = config.workgroupName !== undefined;
  if (cluster === serverless) ctx.addIssue({ code: "custom", message: "use either clusterIdentifier with dbUser or workgroupName" });
  if (cluster !== (config.dbUser !== undefined)) ctx.addIssue({ code: "custom", message: "dbUser goes with clusterIdentifier" });
});

export type RedshiftWarehouseConfig = z.input<typeof redshiftConfigSchema>;
type Config = z.output<typeof redshiftConfigSchema>;

const sha256 = (data: string) => createHash("sha256").update(data, "utf8").digest("hex");
const hmac = (key: Buffer | string, data: string) => createHmac("sha256", key).update(data, "utf8").digest();

export type AwsSigningInput = {
  readonly method: string;
  readonly host: string;
  readonly path: string;
  /** Already canonical: sorted, URI-encoded `k=v` pairs joined by `&`. */
  readonly query?: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
  readonly region: string;
  readonly service: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly now: Date;
};

/** AWS Signature Version 4. Returns the headers to send, `authorization` included. */
export function signAwsRequest(input: AwsSigningInput): Record<string, string> {
  const amzDate = input.now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}/, "");
  const day = amzDate.slice(0, 8);
  const headers: Record<string, string> = { host: input.host, "x-amz-date": amzDate };
  for (const [name, value] of Object.entries(input.headers)) headers[name.toLowerCase()] = value;
  if (input.sessionToken !== undefined) headers["x-amz-security-token"] = input.sessionToken;
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((name) => `${name}:${headers[name]!.trim().replace(/\s+/g, " ")}\n`).join("");
  const signedHeaders = names.join(";");
  const path = input.path.split("/").map((segment) => encodeURIComponent(segment)).join("/");
  const canonical = [input.method, path, input.query ?? "", canonicalHeaders, signedHeaders, sha256(input.body)].join("\n");
  const scope = `${day}/${input.region}/${input.service}/aws4_request`;
  const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n");
  const key = hmac(hmac(hmac(hmac(`AWS4${input.secretAccessKey}`, day), input.region), input.service), "aws4_request");
  const signature = createHmac("sha256", key).update(toSign, "utf8").digest("hex");
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${input.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return headers;
}

type Call = { signal: AbortSignal; bytes: number; requests: number };
type Session = { id?: string };

/** Fields of the Data API's tagged union; anything else (blobs, arrays) is refused. */
function fieldValue(raw: unknown): unknown {
  const field = vendorObject(raw);
  if (field.isNull === true) return null;
  for (const key of ["stringValue", "longValue", "doubleValue", "booleanValue"] as const) {
    if (Object.hasOwn(field, key)) return field[key];
  }
  throw malformed();
}

export class RedshiftWarehouseDriver {
  readonly kind = "redshift";
  readonly capabilities = EXTERNAL_WAREHOUSE_CAPABILITIES;
  readonly binding: WarehouseBinding;
  readonly #config: Config;
  readonly #runtime: WarehouseDriverRuntime;
  readonly #host: string;

  constructor(config: RedshiftWarehouseConfig, runtime: ExternalWarehouseRuntime = {}) {
    const parsed = redshiftConfigSchema.safeParse(config);
    if (!parsed.success) throw new WarehouseSafeError("invalid redshift warehouse configuration");
    loopbackOrigin(runtime);
    this.#config = parsed.data;
    this.#runtime = { ...runtime };
    this.#host = `redshift-data.${parsed.data.region}.amazonaws.com`;
    this.binding = { ...runtime.tables, namespace: [parsed.data.database, parsed.data.schema] };
  }

  /** Holdouts, exclusions and consent compile natively; exclusions and consent need `runtime.tables`. */
  compileAudience(ir: unknown, graph: SchemaGraph, options: WarehouseAudienceOptions = {}) {
    return compileWarehouseAudience("redshift", ir, graph, this.binding, options);
  }

  /** Read-only: the shared guard refuses mutations, multiple statements, comments and forbidden functions before any request. */
  async query(query: WarehouseQuery, { maxRows }: { maxRows: number }): Promise<WarehouseRow[]> {
    const { boundedSql, parameters } = prepareQuery(query, maxRows);
    return this.#statement(boundedSql, parameters, maxRows, undefined);
  }

  /**
   * Runs planner-built statements (the `archway_*` state tables) in one Data API session, so BEGIN and COMMIT span calls.
   * Only `ManagedSql` reaches this path; user SQL goes through `query`.
   */
  executor(): InWarehouseExecutor {
    const session: Session = {};
    const run = (sql: ManagedSql, parameters: readonly WarehouseParameter[] = [], maxRows = MAX_WAREHOUSE_ROWS) =>
      this.#statement(sql, parameters, maxRows, session);
    return {
      dialect: "redshift",
      async run(sql, parameters) { await run(sql, parameters); },
      rows: run,
      async atomic(work, { rollback }) {
        await run(managed("BEGIN"));
        try {
          const result = await work();
          await run(managed(rollback ? "ROLLBACK" : "COMMIT"));
          return result;
        } catch (error) {
          await run(managed("ROLLBACK")).catch(() => {});
          throw error;
        }
      },
    };
  }

  async #statement(sql: string, parameters: readonly WarehouseParameter[], maxRows: number, session: Session | undefined): Promise<WarehouseRow[]> {
    const call: Call = { signal: AbortSignal.timeout(this.#config.timeoutMs), bytes: MAX_WAREHOUSE_BYTES, requests: MAX_WAREHOUSE_RESPONSES };
    const { clusterIdentifier, dbUser, workgroupName, database } = this.#config;
    const target = session?.id
      ? { SessionId: session.id }
      : {
          Database: database,
          ...(clusterIdentifier ? { ClusterIdentifier: clusterIdentifier, DbUser: dbUser } : { WorkgroupName: workgroupName }),
          ...(session ? { SessionKeepAliveSeconds: 300 } : {}),
        };
    const boundParameters = parameters.map(({ name, value }) => {
      const text = String(value);
      if (text.length === 0) throw new WarehouseSafeError(`redshift parameter ${name} must be non-empty`);
      return { name, value: text };
    });
    const started = await this.#call(call, "ExecuteStatement", {
      Sql: sql, ...target,
      ...(boundParameters.length ? { Parameters: boundParameters } : {}),
    });
    const id = vendorHandle(started.Id);
    if (session && !session.id) session.id = vendorHandle(started.SessionId);
    let status = await this.#call(call, "DescribeStatement", { Id: id });
    while (status.Status !== "FINISHED") {
      if (status.Status === "FAILED" || status.Status === "ABORTED") {
        throw new WarehouseSafeError(`redshift warehouse statement ${status.Status === "FAILED" ? "failed" : "was aborted"}`, "upstream");
      }
      if (!["SUBMITTED", "PICKED", "STARTED"].includes(String(status.Status))) throw malformed();
      try {
        await pause(100, undefined, { signal: call.signal });
      } catch {
        throw new WarehouseSafeError("redshift warehouse query timed out", "upstream");
      }
      status = await this.#call(call, "DescribeStatement", { Id: id });
    }
    if (status.HasResultSet !== true) return [];
    const rows: WarehouseRow[] = [];
    const seen = new Set<string>();
    let next: string | undefined;
    let columns: ReturnType<typeof resultColumns> | undefined;
    do {
      const page = await this.#call(call, "GetStatementResult", { Id: id, ...(next ? { NextToken: next } : {}) });
      columns ??= resultColumns(page.ColumnMetadata, "typeName");
      if (vendorCount(page.TotalNumRows) > maxRows) throw rowLimit();
      appendRows(rows, page.Records ?? [], columns, maxRows, (record) => vendorArray(record).map(fieldValue));
      next = page.NextToken === undefined || page.NextToken === null || page.NextToken === "" ? undefined : String(page.NextToken);
      if (next !== undefined && (next.length > 4096 || seen.has(next))) throw malformed();
      if (next) seen.add(next);
    } while (next);
    return rows;
  }

  async #call(call: Call, action: "ExecuteStatement" | "DescribeStatement" | "GetStatementResult", payload: object): Promise<VendorObject> {
    if (--call.requests < 0) throw new WarehouseSafeError("warehouse response exceeded the request limit", "limit");
    const body = JSON.stringify(payload);
    const { region, accessKeyId, secretAccessKey, sessionToken } = this.#config;
    const headers = signAwsRequest({
      method: "POST", host: this.#host, path: "/", body, region, service: "redshift-data", accessKeyId, secretAccessKey, sessionToken,
      headers: { "content-type": "application/x-amz-json-1.1", "x-amz-target": `RedshiftData.${action}` },
      now: this.#runtime.now?.() ?? new Date(),
    });
    // fetch owns the Host header; the signature covers the regional host above.
    delete headers.host;
    const origin = loopbackOrigin(this.#runtime) ?? `https://${this.#host}`;
    try {
      const response = await (this.#runtime.fetch ?? fetch)(`${origin}/`, {
        method: "POST", headers, body, redirect: "manual", credentials: "omit", signal: call.signal,
      });
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw new WarehouseSafeError(`redshift warehouse request failed (HTTP ${response.status})`, "upstream");
      }
      if (!response.body) throw malformed();
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        call.bytes -= value.byteLength;
        if (call.bytes < 0) {
          void reader.cancel().catch(() => {});
          throw new WarehouseSafeError("warehouse response exceeded the byte limit", "limit");
        }
        chunks.push(value);
      }
      return vendorObject(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    } catch (error) {
      if (error instanceof WarehouseSafeError) throw error;
      if (call.signal.aborted) throw new WarehouseSafeError("redshift warehouse query timed out", "upstream");
      throw new WarehouseSafeError("redshift warehouse request failed", "upstream");
    }
  }
}

/** Same envelope as the other warehouses (`retl_redshift/sealed_credentials`), bound to workspace, kind and ref. */
export function redshiftConnectionAad(workspaceId: string, ref: string): string {
  return JSON.stringify(["warehouse-connection", workspaceId.toLowerCase(), "redshift", ref]);
}

export function sealRedshiftConnection(input: { workspaceId: string; ref: string; config: unknown }, secretKey: string): string {
  if (!z.uuid().safeParse(input.workspaceId).success || !/^[A-Za-z0-9_-]{1,128}$/.test(input.ref)) {
    throw new WarehouseSafeError("invalid warehouse connection identity");
  }
  new RedshiftWarehouseDriver(input.config as RedshiftWarehouseConfig);
  return seal(JSON.stringify(input.config), secretKey, { aad: redshiftConnectionAad(input.workspaceId, input.ref) });
}
