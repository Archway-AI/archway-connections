# External warehouses

Connections supports read-only Reverse ETL from BigQuery, Snowflake and Databricks. With `CONNECTIONS_CDP_ENABLED=1`, the same connections can run an AudienceIR preview directly against warehouse views. Reverse ETL also runs with CDP disabled.

## Provision a connection

Create a warehouse principal with read access scoped to the required datasets or views and permission to run queries. Scope execution entitlements to the intended project or compute warehouse. Keep administrative privileges, external connections, and functions with side effects outside that principal's grants.

Use the server's `sealWarehouseConnection` function with the workspace UUID, driver name, reference, and credential configuration. Supply the same active `CONNECTIONS_SECRET_KEY` as the service. The encrypted envelope is bound to the workspace UUID, driver and reference. Previous service keys can unseal existing envelopes while credentials rotate.

Store the envelope in the configured CredentialSource as the `sealed_credentials` key for type `retl_<driver>`. For the default environment source, a connection reference of `warehouse_read` for BigQuery uses `CONNECTIONS_WS_<WORKSPACE_ID>_WAREHOUSE_READ_RETL_BIGQUERY_SEALED_CREDENTIALS`. Pick distinct references across workspaces and use their exact spelling when sealing and running.

For a local provisioning process in a Connections checkout, pass the provider configuration via protected input. Send the result directly to your secret store.

```ts
import { sealWarehouseConnection } from "@archwayai/connections-server";

const envelope = sealWarehouseConnection({
  workspaceId: "11111111-1111-4111-a111-111111111111",
  kind: "bigquery",
  ref: "warehouse_read",
  config: credentialConfig,
}, process.env.CONNECTIONS_SECRET_KEY!);
```

| Driver | Credential configuration fields | Query limits |
| --- | --- | --- |
| `bigquery` | `projectId`, `dataset`, `clientEmail`, `privateKey` (PEM). Optional `privateKeyId`, `location`, `maximumBytesBilled`, `timeoutMs`. | Standard SQL with a default 1 GiB billed per query, configurable up to 100 GiB. The OAuth exchange, query and all result pages share a deadline of at most 30 seconds. |
| `snowflake` | `account` as the account-specific URL stem, `database`, `schema`, `warehouse`, and `auth`. Set `auth` to `{ kind: "key_pair", user, privateKey, passphrase? }`, `{ kind: "oauth", token }`, or `{ kind: "programmatic_access_token", token }`. Optional `timeoutMs`. | The statement timeout and aggregate client deadline are bounded at 30 seconds. SQL API v2 receives a single statement. |
| `databricks` | `host` as the canonical HTTPS AWS, Azure or GCP workspace origin, `warehouseId`, `catalog`, `schema`, and `token` as a PAT or OAuth access token. Optional `timeoutMs` (6–30 seconds). | SQL statements use inline JSON results, a server row and byte cap, and cancellation at the warehouse wait deadline. The client deadline includes result chunks. |

BigQuery keeps both its row pagination and billed-byte caps. The drivers cap aggregate HTTP response data at 16 MiB and each run at 128 API responses. A failed, truncated, over-budget, or incomplete snapshot fails the run before Reverse ETL can infer removals. Continuation requests use provider-specific identifiers on the validated origin.

## Reverse ETL

Create a sync through `POST /admin/v1/workspaces/:ws/retl/syncs`. Set `driver` to `bigquery`, `snowflake`, or `databricks` and set `connection_ref` to the sealed reference. The sync also needs a single read-only `query_sql`, an opaque `primary_key_column`, and the usual consent and row mappings. Use column aliases to match the mapping, including quoted lowercase aliases for Snowflake. External queries use standard SQL literals with doubled single quotes. The external SQL guard refuses SQL comments, backslash escapes, mutations, stacked statements, and provider functions known to execute arbitrary or external SQL.

The default row limit is 10,000. The manual run endpoint accepts a limit up to 50,000. Exact decimal values and integers outside JavaScript's safe range are kept as strings. Project scalar values with explicit SQL casts whenever row mappings require a particular type. See [Destinations and Reverse ETL](destinations-and-retl.md).

## Mode 3 warehouse audience previews

Use `POST /admin/v1/workspaces/:ws/cdp/audiences/warehouse-preview` with `driver`, `connection_ref`, `ir`, and optionally `max_rows`. The path workspace selects the active Data Graph and supplies the workspace value in the query. The response is `{ "matched": 123 }`.

In the credential configuration's project/dataset, database/schema, or catalog/schema, expose views with the Data Graph model table names. Each view needs a textual `workspace_id` and the scalar columns used by the graph. The parent view needs an opaque textual `profile_id`. Use exact lowercase quoted graph identifiers when provisioning Snowflake views. A warehouse trait is a scalar column on the parent view. Event properties used in filters are scalar columns on the event view. Data Graph privacy rules require both `segmentation` and `warehouse_export` wherever an explicit field policy applies.

The compiler supports property and trait filters, Boolean groups, related-model quantifiers, and event quantifiers with time windows. It binds comparison values and workspace scope as native parameters. Audience membership references, local consent clauses and completed event sequences are refused in warehouse mode. The preview is a read of the external audience and reports the match count. It leaves cached membership and audience destination activation to the materializer.

Transport details: [BigQuery jobs.query](https://docs.cloud.google.com/bigquery/docs/reference/rest/v2/jobs/query), [Snowflake SQL API](https://docs.snowflake.com/en/developer-guide/sql-api/reference), [Databricks Statement Execution API](https://docs.databricks.com/api/statement-execution/v1/execute-statement).
