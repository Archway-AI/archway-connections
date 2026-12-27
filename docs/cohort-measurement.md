# Reconcile two list activations and compare match rates

A saved audience can drive separate activations. Give each sync its own name, credentials, list ID and approved identifier column. A member of two accounts may have different profile IDs in each. Never reuse an ID solely because the list names match.

The Klaviyo adapter [adds profile relationships](https://developers.klaviyo.com/en/reference/add_profiles_to_list) and [removes profile relationships](https://developers.klaviyo.com/en/reference/remove_profiles_from_list). To withdraw a specific account binding, clear that account's identifier on the local profile. The next materialization compares the sealed member snapshot with the remaining identifiers. Run the affected sync to deliver its removal. This keeps the other binding and the subscription ledger intact. Use the consent and suppression controls separately for a real withdrawal.

## Measurement contract

The server function `readCohortMatchReport` in `packages/server/src/cdp/cohort-sync.ts` is a host integration point. The host must authenticate the operator, verify the provider account, authorize the region and build the following inputs from trusted sources.

- Maintain a registry of approved readers, one per workspace, audience, sync, account, provider, region and revision. Bind each reader to the authenticated account behind that sync. Update this registry when credentials or grants change. A sync ID by itself cannot verify account ownership.
- Supply one immutable assignment snapshot for the cutoff. Each subject has a treatment or holdout arm, the effective consent block at that time and a separate suppression flag. Include the controls even though they never joined the activation list.
- Each reader receives only the cutoff. It returns its target, the same cutoff and one outcome per assignment. Each outcome includes a local subject ID, an exposure flag and an explicit match value of `matched`, `unmatched` or `unobservable`. The provider cannot set an arm, suppression or consent. Missing, conflicting or duplicate results invalidate the report.

The server checks the reader registry, saved sync and current profile scope before provider access and after reading the snapshot. The SDK rejects ineligible exposures and reports separate treatment and holdout rates over observed, eligible outcomes. The result carries aggregate counts without individual IDs. It never grants activation permission. The observed difference alone does not establish causal lift.

## Local rehearsal

Point `TEST_DATABASE_ADMIN_URL` at an isolated, passwordless PostgreSQL 18 test cluster on 127.0.0.1. Run from the repository root with Node 24 or 26.

```sh
node --test --test-concurrency=1 packages/server/test/cohort-measurement.test.ts scripts/cohort-proof.mjs
```

The drill uses synthetic identifiers in two test-only graph fields. The loopback receiver separates two credential scopes with the same list ID. It commits an add before returning 503 and checks the retry's body and idempotency key. Independent GET requests verify both profile sets and list memberships before and after an account-specific removal.

A synthetic measurement panel already knows the control subjects. Their IDs never appear in a list write. The panel simulates exposure only for matched recipients of the treatment. Its fixture endpoints are local. No live Klaviyo lookup, account discovery, provider match rate, third-party consent grant or regional authorization was verified. The retry exercise establishes local request stability and receiver deduplication. Confirm live provider behavior separately.
