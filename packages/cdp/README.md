# @archwayai/connections-cdp

Composable CDP Core, `WarehouseDriver` (Postgres 18 default + optional ClickHouse native acceleration), canonical `AudienceIR` (`audience-ir/1`), 5-level Privacy Firewall & 10-hop Lineage, Profiles/IDR/Endpoints/Consent, Unified `JourneyEngine` (with 30-day virtual-clock simulator), and Signed-Token In-App Eligibility & Persistent Bell Inbox for [Archway Connections](https://github.com/Archway-AI/archway-connections).

## Highlights

- **Postgres-18-first + Optional ClickHouse (`WarehouseDriver`):** Compiles the exact same `AudienceIR` into parameterized Postgres 18 SQL (`tier: "postgres_bounded"`) or ClickHouse-native SQL (`tier: "clickhouse_native"` using `windowFunnel()` and `SHA256()`), with Priority List exclusion, deterministic salted holdouts, and rename-safe event alias expansion.
- **5-Level Privacy Firewall & 10-Hop Lineage:** Enforces `approved | redacted | sync_only | sync_blocked | blocked` across analytics, internal personalization, and external ad/rETL syncs.
- **Unified `JourneyEngine`:** 11 tile types, immutable `journey_versions` + mutable `journey_node_status` (`draft | live | manual | disabled`), continuous Exit Rules invoking `ChannelActionPort.retract()`, 30-day virtual-clock Dry-Run Simulator, and Postgres 18 `SKIP LOCKED` runner.
- **Signed-Token In-App & Bell Inbox:** Constant-time HMAC-SHA256 customer tokens (`401`/`403`/`404` fail-closed), anonymous + known triggered modal eligibility, and Knock-style persistent feed with exclusive delivery state + mutually inclusive engagement timestamps.

## License

Apache-2.0. See [LICENSE](./LICENSE) and [NOTICE](./NOTICE).
