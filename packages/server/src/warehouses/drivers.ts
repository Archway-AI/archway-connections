import { createHash, createPublicKey } from "node:crypto";
import type { KeyObject } from "node:crypto";
import {
  AudienceCompileError, compileWarehouseAudience, EXTERNAL_WAREHOUSE_CAPABILITIES,
} from "@archwayai/connections-cdp";
import type {
  AudienceIR, CompileAudienceOptions, ExternalWarehouseKind, SchemaGraph, WarehouseBinding, WarehouseDriver, WarehouseParameter, WarehouseQuery,
} from "@archwayai/connections-cdp";
import type { z } from "zod";
import {
  appendRows, incomplete, invalidConfig, loadRsaKey, loopbackOrigin, malformed,
  MAX_WAREHOUSE_BYTES, MAX_WAREHOUSE_RESPONSES, prepareQuery, resultColumns, rowLimit,
  signJwt, vendorArray, vendorCount, vendorHandle, vendorObject, WarehouseRequest, WarehouseSafeError,
} from "./common.ts";
import type { WarehouseDriverRuntime, WarehouseRow } from "./common.ts";
import { warehouseConfigs } from "./config.ts";

type QueryOptions = { maxRows: number };

abstract class ExternalWarehouseDriver implements WarehouseDriver {
  abstract readonly kind: ExternalWarehouseKind;
  readonly capabilities = EXTERNAL_WAREHOUSE_CAPABILITIES;
  protected readonly runtime: WarehouseDriverRuntime;
  readonly #binding: WarehouseBinding;

  constructor(runtime: WarehouseDriverRuntime, binding: WarehouseBinding) {
    loopbackOrigin(runtime);
    this.runtime = { ...runtime };
    this.#binding = binding;
  }

  compileAudience(ir: AudienceIR, graph: SchemaGraph, options: CompileAudienceOptions = {}) {
    if (options.excludeAudienceIds?.length || options.holdout || options.audienceMemberships || options.reconcileConsentWithdrawals) {
      throw new AudienceCompileError("Local audience membership, holdout and withdrawal options are not supported in warehouse mode.");
    }
    return compileWarehouseAudience(this.kind, ir, graph, this.#binding, options);
  }

  abstract query(query: WarehouseQuery, options: QueryOptions): Promise<WarehouseRow[]>;
}

export type BigQueryWarehouseConfig = z.input<typeof warehouseConfigs.bigquery>;
export type SnowflakeWarehouseConfig = z.input<typeof warehouseConfigs.snowflake>;
export type DatabricksWarehouseConfig = z.input<typeof warehouseConfigs.databricks>;

const GOOGLE_TOKEN = "https://oauth2.googleapis.com";
const BIGQUERY_API = "https://bigquery.googleapis.com";
const BIGQUERY_BINDING = { string: "STRING", integer: "INT64", number: "FLOAT64", boolean: "BOOL" } as const;

export class BigQueryWarehouseDriver extends ExternalWarehouseDriver {
  readonly kind = "bigquery";
  readonly #config: z.output<typeof warehouseConfigs.bigquery>;
  readonly #key: KeyObject;

  constructor(config: BigQueryWarehouseConfig, runtime: WarehouseDriverRuntime = {}) {
    const parsed = warehouseConfigs.bigquery.safeParse(config);
    if (!parsed.success) throw invalidConfig("bigquery");
    super(runtime, { namespace: [parsed.data.projectId, parsed.data.dataset] });
    this.#key = loadRsaKey(parsed.data.privateKey, this.kind);
    this.#config = parsed.data;
  }

  async query(query: WarehouseQuery, { maxRows }: QueryOptions): Promise<WarehouseRow[]> {
    const { boundedSql, parameters } = prepareQuery(query, maxRows);
    const { clientEmail, projectId, dataset, privateKeyId, maximumBytesBilled, timeoutMs, location } = this.#config;
    const request = new WarehouseRequest(this.kind, this.runtime, timeoutMs);
    const issueTime = Math.floor((this.runtime.now?.() ?? new Date()).getTime() / 1000);
    const assertion = signJwt(this.#key, {
      iss: clientEmail, scope: "https://www.googleapis.com/auth/bigquery", aud: `${GOOGLE_TOKEN}/token`,
      iat: issueTime, exp: issueTime + 300,
    }, privateKeyId);
    const { body: auth } = await request.json(GOOGLE_TOKEN, "/token", {
      form: new URLSearchParams({ grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion }),
    });
    const token = auth.access_token;
    if (typeof token !== "string") throw malformed();
    const path = `/bigquery/v2/projects/${projectId}/queries`;
    const maxResults = Math.min(maxRows + 1, 1000);
    const queryParameters = parameters.map(({ name, type, value }) => ({
      name, parameterType: { type: BIGQUERY_BINDING[type] }, parameterValue: { value: String(value) },
    }));
    const response = await request.json(BIGQUERY_API, path, { token, json: {
      query: boundedSql, useLegacySql: false, defaultDataset: { projectId, datasetId: dataset },
      timeoutMs, jobTimeoutMs: String(timeoutMs), maximumBytesBilled: String(maximumBytesBilled), maxResults,
      ...(location ? { location } : {}),
      ...(queryParameters.length ? { parameterMode: "NAMED", queryParameters } : {}),
    } });

    let result = response.body;
    const jobReference = result.jobReference;
    const follow = async (pageToken?: string) => {
      const reference = vendorObject(jobReference);
      if (reference.projectId !== projectId) throw malformed();
      const id = vendorHandle(reference.jobId);
      const region = reference.location ?? location;
      if (region !== undefined && (typeof region !== "string" || !/^[a-zA-Z0-9-]{1,64}$/.test(region))) throw malformed();
      const params = new URLSearchParams({ timeoutMs: String(timeoutMs), maxResults: String(maxResults) });
      if (region !== undefined) params.set("location", region);
      if (pageToken !== undefined) params.set("pageToken", pageToken);
      return (await request.json(BIGQUERY_API, `${path}/${id}?${params}`, { token })).body;
    };
    const assertStatus = () => {
      if (result.errors !== undefined && vendorArray(result.errors).length > 0) {
        throw new WarehouseSafeError("bigquery warehouse query failed", "upstream");
      }
      if (typeof result.jobComplete !== "boolean") throw malformed();
    };
    assertStatus();
    while (result.jobComplete === false) {
      await request.pause();
      result = await follow();
      assertStatus();
    }

    const total = vendorCount(result.totalRows);
    if (total > maxRows) throw rowLimit();
    const columns = resultColumns(vendorObject(result.schema).fields);
    const rows: WarehouseRow[] = [];
    const seen = new Set<string>();
    for (;;) {
      appendRows(rows, result.rows ?? [], columns, maxRows, (row) =>
        vendorArray(vendorObject(row).f).map((cell) => vendorObject(cell).v));
      const next = result.pageToken;
      if (next === undefined || next === "") break;
      if (typeof next !== "string" || next.length > 4096 || seen.has(next)) throw incomplete();
      seen.add(next);
      result = await follow(next);
      assertStatus();
      if (result.jobComplete !== true) throw incomplete();
    }
    if (rows.length !== total) throw incomplete();
    return rows;
  }
}

const SNOWFLAKE_BINDING = { string: "TEXT", integer: "FIXED", number: "REAL", boolean: "BOOLEAN" } as const;

export class SnowflakeWarehouseDriver extends ExternalWarehouseDriver {
  readonly kind = "snowflake";
  readonly #config: z.output<typeof warehouseConfigs.snowflake>;
  readonly #key?: KeyObject;

  constructor(config: SnowflakeWarehouseConfig, runtime: WarehouseDriverRuntime = {}) {
    const parsed = warehouseConfigs.snowflake.safeParse(config);
    if (!parsed.success) throw invalidConfig("snowflake");
    const { database, schema, auth } = parsed.data;
    super(runtime, { namespace: [database, schema] });
    this.#config = parsed.data;
    if (auth.kind === "key_pair") this.#key = loadRsaKey(auth.privateKey, this.kind, auth.passphrase);
  }

  #authorization() {
    const { account, auth } = this.#config;
    if (auth.kind === "oauth" || auth.kind === "programmatic_access_token") {
      return { token: auth.token, tokenType: auth.kind.toUpperCase() };
    }
    const key = this.#key!;
    const fingerprint = createHash("sha256").update(createPublicKey(key).export({ type: "spki", format: "der" })).digest("base64");
    const subject = `${account.split(".")[0]}.${auth.user}`.toUpperCase();
    const issued = Math.floor((this.runtime.now?.() ?? new Date()).getTime() / 1000);
    return {
      token: signJwt(key, { iss: `${subject}.SHA256:${fingerprint}`, sub: subject, iat: issued, exp: issued + 300 }),
      tokenType: "KEYPAIR_JWT",
    };
  }

  async query(query: WarehouseQuery, { maxRows }: QueryOptions): Promise<WarehouseRow[]> {
    const { boundedSql, parameters } = prepareQuery(query, maxRows);
    const { account, database, schema, warehouse, timeoutMs } = this.#config;
    const request = new WarehouseRequest(this.kind, this.runtime, timeoutMs);
    const origin = `https://${account}.snowflakecomputing.com`;
    const path = "/api/v2/statements";
    const auth = this.#authorization();
    const bindings = Object.fromEntries(parameters.map(({ type, value }, index) =>
      [String(index + 1), { type: SNOWFLAKE_BINDING[type], value: String(value) }]));
    let result = await request.json(origin, path, { ...auth, json: {
      statement: boundedSql, database, schema, warehouse, timeout: Math.floor(timeoutMs / 1000),
      parameters: { MULTI_STATEMENT_COUNT: "1" }, ...(parameters.length ? { bindings } : {}),
    } });
    let handle: string | undefined;
    while (result.status === 202) {
      handle ??= vendorHandle(result.body.statementHandle);
      await request.pause();
      result = await request.json(origin, `${path}/${handle}`, auth);
    }

    const meta = vendorObject(result.body.resultSetMetaData);
    const total = vendorCount(meta.numRows);
    if (total > maxRows) throw rowLimit();
    const columns = resultColumns(meta.rowType);
    const partitions = vendorArray(meta.partitionInfo);
    if (partitions.length > MAX_WAREHOUSE_RESPONSES) throw incomplete();
    const rows: WarehouseRow[] = [];
    for (let partition = 0; partition < Math.max(1, partitions.length); partition++) {
      const data = partition === 0 ? result.body : (await request.json(
        origin, `${path}/${handle ??= vendorHandle(result.body.statementHandle)}?partition=${partition}`, auth,
      )).body;
      const before = rows.length;
      const cells = data.data ?? (total === 0 ? [] : undefined);
      appendRows(rows, cells, columns, maxRows);
      if (partitions[partition] && rows.length - before !== vendorCount(vendorObject(partitions[partition]).rowCount)) throw incomplete();
    }
    if (rows.length !== total) throw incomplete();
    return rows;
  }
}

const DATABRICKS_BINDING = { string: "STRING", integer: "BIGINT", number: "DOUBLE", boolean: "BOOLEAN" } as const;

export class DatabricksWarehouseDriver extends ExternalWarehouseDriver {
  readonly kind = "databricks";
  readonly #config: z.output<typeof warehouseConfigs.databricks>;

  constructor(config: DatabricksWarehouseConfig, runtime: WarehouseDriverRuntime = {}) {
    const parsed = warehouseConfigs.databricks.safeParse(config);
    if (!parsed.success) throw invalidConfig("databricks");
    super(runtime, { namespace: [parsed.data.catalog, parsed.data.schema] });
    this.#config = parsed.data;
  }

  async query(query: WarehouseQuery, { maxRows }: QueryOptions): Promise<WarehouseRow[]> {
    const { sql, parameters } = prepareQuery(query, maxRows);
    const { host, warehouseId, catalog, schema, token, timeoutMs } = this.#config;
    const request = new WarehouseRequest(this.kind, this.runtime, timeoutMs);
    const origin = new URL(host).origin;
    const path = "/api/2.0/sql/statements";
    const bindings = parameters.map(({ name, type, value }: WarehouseParameter) => ({ name, type: DATABRICKS_BINDING[type], value: String(value) }));
    const { body } = await request.json(origin, path, { token, json: {
      statement: sql, warehouse_id: warehouseId, catalog, schema,
      wait_timeout: `${Math.max(5, Math.floor(timeoutMs / 1000) - 2)}s`, on_wait_timeout: "CANCEL",
      row_limit: maxRows + 1, byte_limit: MAX_WAREHOUSE_BYTES, disposition: "INLINE", format: "JSON_ARRAY",
      ...(parameters.length ? { parameters: bindings } : {}),
    } });
    const state = vendorObject(body.status).state;
    if (state === "CANCELED") throw new WarehouseSafeError("databricks warehouse query canceled", "upstream");
    if (state !== "SUCCEEDED") throw new WarehouseSafeError("databricks warehouse query did not succeed within its wait budget", "upstream");
    const manifest = vendorObject(body.manifest);
    if (manifest.truncated === true) throw new WarehouseSafeError("databricks warehouse response was truncated", "limit");
    const total = vendorCount(manifest.total_row_count);
    const chunks = vendorCount(manifest.total_chunk_count);
    if (total > maxRows) throw rowLimit();
    if (chunks > MAX_WAREHOUSE_RESPONSES) throw incomplete();
    const columns = resultColumns(vendorObject(manifest.schema).columns, "type_name");
    const rows: WarehouseRow[] = [];
    let result = vendorObject(body.result ?? (total === 0 ? {} : undefined));
    for (let index = 0; index < Math.max(1, chunks); index++) {
      if (result.chunk_index !== undefined && result.chunk_index !== index) throw incomplete();
      if (result.row_offset !== undefined && result.row_offset !== rows.length) throw incomplete();
      appendRows(rows, result.data_array ?? (total === 0 ? [] : undefined), columns, maxRows);
      if (index + 1 >= chunks) {
        if (result.next_chunk_index !== undefined && result.next_chunk_index !== null) throw incomplete();
        break;
      }
      if (result.next_chunk_index !== index + 1) throw incomplete();
      const id = vendorHandle(body.statement_id);
      result = (await request.json(origin, `${path}/${id}/result/chunks/${index + 1}`, { token })).body;
    }
    if (rows.length !== total) throw incomplete();
    return rows;
  }
}

export function warehouseDriver(kind: ExternalWarehouseKind, config: unknown, runtime: WarehouseDriverRuntime) {
  switch (kind) {
    case "bigquery": return new BigQueryWarehouseDriver(config as BigQueryWarehouseConfig, runtime);
    case "snowflake": return new SnowflakeWarehouseDriver(config as SnowflakeWarehouseConfig, runtime);
    case "databricks": return new DatabricksWarehouseDriver(config as DatabricksWarehouseConfig, runtime);
  }
}
