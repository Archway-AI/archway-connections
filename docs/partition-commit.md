# Recover one warehouse partition

`openPartitionCatalog` loads the existing [object storage sink](warehouse-sinks.md) gzip NDJSON files into a local SQLite database. Give it an authenticated workspace, a trusted sink configuration and a database connection owned by the loader. It does no network I/O. The host authenticates each upload, enforces the object size limit before buffering, and reads the original bytes from the configured bucket. Treat the database and its backups as private warehouse data.

```ts
import { DatabaseSync } from "node:sqlite";
import { objectStorageSinkConfig, openPartitionCatalog } from "@archwayai/connections-destinations";

const db = new DatabaseSync("./warehouse.db");
const config = objectStorageSinkConfig.parse({ provider: "s3", region: "us-east-1", bucket: "catalog-proof" });
const catalog = openPartitionCatalog(db, workspaceId, config);

// On a data upload, stage the compressed bytes with their decoded object key.
const manifestKey = catalog.stage(dataKey, gzipBytes);
// On receipt of the matching manifest, commit the entire batch.
const inserted = catalog.commit(manifestKey, manifestText);
const visible = db.prepare("SELECT payload FROM warehouse_events WHERE scope=?").all(catalog.scope);
db.close();
```

Only `warehouse_events` is a committed read surface. Its payload is the JSON warehouse row. A scope binds the workspace, bucket, provider, prefix and account or custom endpoint. Bind the returned scope to every read. Use an isolated database per trust boundary and keep direct SQL access restricted to the host. The catalog owns its transactions. Use a dedicated connection, run the synchronous loader off the request path and retry a busy database.

## Failure and recovery

- A data upload can contain up to 1,000 rows in one UTC hour, with a 64 MiB limit on compressed and expanded bytes. Staging checks the warehouse schema, insert identities, order, consent and partition. It derives the expected manifest from the supplied bytes and trusted location. The loader only accepts the exact v1 manifest text the adapter emits, including its data checksum. It never follows a location from the upload.
- After restart, `catalog.pending()` lists the first 100 uncommitted objects with their data and manifest keys. Call `pending(lastManifestKey, pageSize)` for the next page. Page size is bounded to 1 through 1,000. Start at the beginning on each recovery sweep. Fetch each missing manifest or resend only its batch. A newer upload for the same key replaces the staged bytes, so a superseded manifest must be fetched again.
- A transaction publishes all rows and the receipt together. Repeating a commit returns zero. A split retry is deduplicated by warehouse insert ID even if the receive time changed. A changed payload for an existing insert ID fails the whole commit. Preserve the original column and JSON order on retries. The loader keeps the first committed receive time.
- For an authorized erasure, call `catalog.erase(insertIds)` with 1 to 1,000 exact warehouse insert IDs in that scope. It removes committed and staged payloads in one transaction, including any overlapping batches. A durable marker also blocks future inserts under each ID. The returned count covers only previously committed rows. Retain markers when migrating the database. Resolve all relevant insert IDs and shared identities upstream.

The catalog covers logical erasure in this database. Source object versions, backup copies, SQLite free pages and external table snapshots have separate retention requirements. The service's object-storage erasure status remains pending until those external steps are complete. Parquet, Iceberg and Delta use different commit protocols.

## Repeat the local drill

```sh
node scripts/partition-commit-proof.mjs
node --test packages/destinations/src/warehouse-sinks/partition-catalog.test.ts
```

The drill sends the adapter's signed PUT requests to a loopback receiver through its injected fetch function. The receiver checks the content digest and writes the real catalog to a temporary file. It exits before the second manifest commits. A new process sees the two pending rows, recovers that hour and repeats the commit. An independent read-only connection verifies four distinct events, then two survivors after erasure, restart and changed retries. The fixture uses synthetic credentials. It does not certify cloud authentication or a hosted storage service.
