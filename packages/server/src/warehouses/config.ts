import { z } from "zod";

const identifier = z.string().regex(/^[A-Za-z_][A-Za-z_0-9]{0,62}$/);
const token = z.string().regex(/^[\x21-\x7e]{1,16384}$/);
const key = z.string().min(1).max(16384);
const timeoutMs = z.number().int().min(1).max(30_000).default(30_000);

const bigQueryConfig = z.strictObject({
  projectId: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
  dataset: identifier,
  clientEmail: z.string().regex(/^[a-zA-Z0-9_.+-]{1,128}@[a-zA-Z0-9.-]{1,128}$/),
  privateKey: key,
  privateKeyId: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/).optional(),
  location: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/).optional(),
  maximumBytesBilled: z.number().int().min(1).max(100 * 1024 ** 3).default(1024 ** 3),
  timeoutMs,
});

const snowflakeConfig = z.strictObject({
  // Account URL stem only. The provider hostname and TLS origin are constructed by the driver.
  account: z.string().max(128).regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,40}[a-z0-9])?){0,2}$/)
    .refine((account) => !/(?:^|\.)snowflakecomputing(?:\.|$)/.test(account)),
  database: identifier,
  schema: identifier,
  warehouse: identifier,
  auth: z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("key_pair"), user: identifier, privateKey: key, passphrase: key.optional() }),
    z.strictObject({ kind: z.literal("oauth"), token }),
    z.strictObject({ kind: z.literal("programmatic_access_token"), token }),
  ]),
  timeoutMs: z.number().int().min(1000).max(30_000).default(30_000),
});

// Canonical regional workspace forms. No ports, paths, arbitrary subdomains or userinfo.
const databricksWorkspace = /^https:\/\/(?:dbc-[0-9a-f]{6,12}-[0-9a-f]{4}\.cloud\.databricks\.com|adb-[0-9]{1,20}\.[0-9]{1,3}\.azuredatabricks\.net|[0-9]{1,20}\.[0-9]{1,3}\.gcp\.databricks\.com)\/?$/;

const databricksConfig = z.strictObject({
  host: z.string().regex(databricksWorkspace),
  warehouseId: z.string().regex(/^[0-9a-f]{16}$/i),
  catalog: identifier,
  schema: identifier,
  token,
  timeoutMs: z.number().int().min(6000).max(30_000).default(30_000),
});

export const warehouseConfigs = { bigquery: bigQueryConfig, snowflake: snowflakeConfig, databricks: databricksConfig };
