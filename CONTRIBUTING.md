# Contributing to archway-connections

Thank you for contributing to `@archwayai/connections-spec`, `@archwayai/connections-sdk`, `@archwayai/connections-destinations`, and the Archway Connections server.

## Requirements

Use this setup for a source checkout and the standalone demos. Individual SDKs declare their own runtime requirements.

- Node.js 24.11 or later in the 24.x series, or Node.js 26
- pnpm 11 (the workspace pins 11.6.0)
- PostgreSQL 18 with ICU for the demos and full server integration suite (`TEST_DATABASE_ADMIN_URL` defaults to `postgresql://postgres:dev@127.0.0.1:54418/postgres` for the suite)
- Optional: ClickHouse via `docker compose up -d --wait clickhouse` for live ClickHouse integration tests (skipped cleanly when unreachable)

To run a single audience review with synthetic data, see [the standalone demo](README.md#try-a-change-that-should-be-rejected). It creates its own PostgreSQL 18 cluster. For the full suite, point `TEST_DATABASE_ADMIN_URL` at an isolated test server. The persistent Docker quickstart uses the same default port with a different role. Keep its data separate from tests that create and remove databases.

## Local Workflow

```bash
pnpm install --frozen-lockfile
pnpm test:unit   # spec, sdk, and destination adapter contract fixtures (no database required)
pnpm check       # typecheck, lint, build, full test suite (needs Postgres 18), and tarball pack:check
```

## Licensing & Engineering Invariants

All contributions are licensed under the [Apache License 2.0](./LICENSE). Runtime dependencies must remain Apache-2.0 compatible.

1. **Consent-first:** Never weaken `applyConsentGate`, per-destination category checks, or retroactive consent withdrawal.
2. **No secrets or raw PII in logs:** Credentials must be resolved via `CredentialSource` per batch and scrubbed from all HTTP records and errors.
3. **Documented vendor fixtures:** Every destination adapter fixture in `packages/destinations/fixtures/` must cite the vendor documentation URL and retrieval date in `sources` and run deterministically against recorded responses with zero live network calls.
4. **Public package hygiene:** `pnpm pack:check` must pass so every published tarball ships built ESM + `.d.ts` files, `LICENSE`, `NOTICE`, `README.md`, and zero `workspace:` specifiers or internal references.
