# Compliance certificates

Connections records each erasure as a receipt that holds hashes only (see `lifecycle.ts`). This feature turns those receipts into documents a regulator can check without trusting the database:

- **Erasure certificates.** One signed certificate per receipt. Each one links to the one before it, so the certificates of a workspace form a chain.
- **Downstream fan-out.** The erasure is sent on to Klaviyo, HubSpot and the other Archway wedges (Campaigns, Subscriptions, Reviews, Helpdesk), and each result is recorded.
- **Consent audit export.** A signed set of counts for a time window. It shows that consent was enforced and that erased people stayed erased.

None of these documents holds an email, phone number, name or user id. The tests check this on every stored row and every response.

Code: `packages/server/src/compliance/`. Migration: `packages/server/migrations/0025_compliance_certificates.sql`. Tests: `packages/server/test/compliance-certificates.test.ts`.

## Erasure certificate v1

```json
{
  "payload": {
    "schema": "archway.compliance.erasure-certificate.v1",
    "certificate_id": "…", "workspace_id": "…", "erasure_receipt_id": "…",
    "seq": 3, "prev_chain_hash": "<64 hex>", "issued_at": "2026-12-23T10:00:00.000Z",
    "subject_tombstone_hashes": ["<64 hex>", "…"],
    "tombstones_enforced": 3,
    "erasure": { "status": "completed", "reference_sha256": "<64 hex>|null", "requested_at": "…", "completed_at": "…",
                 "events_deleted": 4, "deliveries_cancelled": 1, "stopped_before_send": 1, "in_flight_cancelled": 0 },
    "targets": [{ "kind": "klaviyo", "ref": "klaviyo-main", "status": "completed", "http_status": 202, "idempotency_key": "<64 hex>" }]
  },
  "certificate_hash": "<sha256 of canonical JSON of payload>",
  "signature_hmac": "<HMAC-SHA256 of certificate_hash>"
}
```

- **Subject.** The subject appears only as `subject_tombstone_hashes`. These are the receipt's key hashes, `sha256("erasure:" + person key)`, the same values `erasureHashOf` writes to `privacy_erasure_tombstones`. `tombstones_enforced` counts how many of them hold a tombstone when the certificate is issued.
- **Reference.** The requester's free-text reference is kept only as `reference_sha256`. A ticket can be matched against it, but it cannot be read back.
- **Hash.** `certificate_hash` is SHA-256 over canonical JSON of the payload. Canonical JSON sorts keys at every depth and has no whitespace.
- **Chain.** `seq` counts up from 1. `prev_chain_hash` is the previous certificate's hash, and the first certificate links to `"0".repeat(64)`.
- **Signature.** The signing key comes from `CONNECTIONS_SECRET_KEY` via HKDF-SHA256, with the workspace id as the salt and `archway-compliance:archway.compliance.erasure-certificate.v1` as the info string. A certificate copied into another workspace therefore fails to verify. Verification also accepts keys listed in `previousSecretKeys`, so keys can be rotated.

### Verifying offline

```ts
import { verifyErasureCertificate, verifyCertificateChain } from "packages/server/src/compliance/erasure-certificate.ts";

verifyErasureCertificate(cert, { secretKey, expectedPrevHash });  // { valid: true } | { valid: false, reason }
verifyCertificateChain(certsInSeqOrder, { secretKey, previousSecretKeys });
```

A change to any field fails verification. That covers counts, timestamps, target statuses, hashes and links. Re-hashing a forged payload fails on the signature. Dropping or reordering a certificate fails on the link. Possible reasons: `malformed_certificate`, `unknown_schema`, `malformed_payload`, `certificate_hash_mismatch`, `prev_chain_hash_mismatch`, `signature_invalid`, `seq_gap`, `workspace_mismatch`. The stored-chain check adds `row_columns_disagree_with_certificate`.

### Storage

- **`compliance_erasure_certificates`.** One row per receipt (`UNIQUE (workspace_id, erasure_receipt_id)`), with `UNIQUE (workspace_id, seq)`. The row repeats `seq`, `prev_chain_hash`, `certificate_hash` and `signature_hmac` next to `certificate_json`. A trigger refuses every `UPDATE`. Deletes still work, so erasing a workspace removes its ledger. When the stored chain is verified, each row's columns must match its JSON, so an edit to either one alone is caught.
- **`compliance_erasure_fanout`.** One row per target, holding the kind (`klaviyo | hubspot | webhook | clickhouse | warehouse`), `target_ref`, status, HTTP status, idempotency key and a scrubbed one-line `error`. It never stores a response body.

### Issuing

The certificate id is derived from the workspace and receipt, so it is known before anything is sent. Issuing runs in this order:

1. If a certificate already exists for the receipt, it is returned and nothing is sent again.
2. Fan-out runs under the derived id.
3. The certificate is appended in one transaction with its fan-out rows. An advisory lock on the workspace's chain serializes concurrent issuers.

A crash between steps 2 and 3 leaves no row behind. The retry sends the same certificate id and idempotency keys, so downstream receivers can deduplicate.

A certificate records fan-out as it stood when it was issued. A target that failed stays failed in that certificate. Retrying a failed target is not part of v1.

## Downstream fan-out

The erasure's own sinks always become targets, using the status the receipt already holds: ClickHouse as `clickhouse`, any other sink as `warehouse`. The host adds vendor and wedge targets through `complianceFanout` on the deps passed to `mountComplianceRoutes`:

```ts
complianceFanout: {
  targets: (workspaceId) => [
    { kind: "klaviyo", ref: "klaviyo-main", credential_ref: "acme" },
    { kind: "hubspot", ref: "hubspot-main" },
    { kind: "cross_wedge_webhook", ref: "campaigns", wedge: "campaigns", url: "https://campaigns.example.com/erasure" },
  ],
  transport: { /* tests only: loopbackOrigin, endpoints, lookup */ },
}
```

Credentials come from `deps.credentials` (`type` is `klaviyo`, `hubspot` or `webhook`, and `ref` is the target's `credential_ref`). Klaviyo needs `private_api_key`, HubSpot needs `access_token`, and webhooks need `signing_secret`. Targets, URLs and the transport come from the host only. A request body cannot name a URL: the body schema is strict.

| Target | Request | Needs |
| --- | --- | --- |
| `klaviyo` | `POST https://a.klaviyo.com/api/data-privacy-deletion-jobs`, `revision: 2026-10-15`, `Authorization: Klaviyo-API-Key <key>`. One job for the email and one for an E.164 phone number (one that starts with `+`). | email or E.164 phone; otherwise `skipped` |
| `hubspot` | `POST https://api.hubapi.com/crm/v3/objects/contacts/gdpr-delete`, `Authorization: Bearer <token>`, body `{ "objectId": <email>, "idProperty": "email" }`. | email; otherwise `skipped` |
| `cross_wedge_webhook` | Signed `POST` of `{ schema: "archway.erasure.fanout.v1", workspace_id, certificate_id, subject_tombstone_hashes, occurred_at }` with `X-Archway-Signature: t=<unix>,v1=<hmac>` and `Idempotency-Key`. | nothing beyond the hashes |

Every request goes through the same guard:

- **HTTPS only.** The URL must not carry credentials.
- **Public addresses only.** The host is resolved with `resolvePublicDns`, and every address it returns must be public. The socket is then pinned to those addresses with `createPinnedFetch`, so DNS cannot be rebound between the check and the connection.
- **No redirects.** A 3xx response is recorded as `redirect_refused` and is not followed.
- **No response bodies.** The response body is discarded unread.

A test can reach a mock server only through `transport.loopbackOrigin`. It must be `127.0.0.1` or `[::1]`, and it is a dependency argument, never a request field.

Every recorded reason passes through `makeScrubber()`, which removes the request's secrets and identifiers, then any email address, long digit run or bearer token, and cuts the result to 200 characters. Reasons look like `HTTP 503`, `ssrf_blocked_private_address`, `https_required`, `redirect_refused`, `missing_credentials` or `dns_lookup_failed`.

Vendors need the raw email or phone, and the certificate does not hold it. So fan-out to Klaviyo and HubSpot works only when the caller sends the subject with the request. The subject is held in memory for those requests. Its keys must all be among the receipt's hashes (`422 subject_mismatch` otherwise), so a certificate cannot be used to delete an unrelated person downstream.

## Consent audit export v1

`buildConsentAuditExport(deps, workspaceId, { from, to })` signs `{ payload, export_hash, signature_hmac }` the same way as a certificate (HKDF info `archway-compliance:archway.compliance.consent-audit.v1`). `verifyConsentAuditExport` checks it offline. The payload covers:

- `events`: events received in the window, by `consent_scope`.
- `blocked_consent_deliveries`: deliveries refused for consent, by destination id and type. Destination names are left out.
- `consent_withdrawals`: withdrawals effective in the window, by scope.
- `erasures`:
  - receipts by status.
  - tombstones recorded in the window, and in total.
  - `resurrected_events`: events received in the window, after a tombstone, that still carry a tombstoned person key. They are found by hashing `person_keys` in SQL the way `lifecycle.ts` does. `tombstones_enforced` is true only when this is zero.
  - certificates issued, and `chain_valid` with `chain_head_hash` from the stored-chain check.
- `data_graph_firewall`:
  - Every field of the workspace's Data Graph (or the default graph) counted by privacy level.
  - `guard_violations`: fields marked `sync_blocked`, `redacted` or `blocked` that `evaluateColumnAccess` / `evaluateTraitAccess` / `evaluateEventPropertyAccess` would still allow to an external sync.
  - `external_sync_forbidden_references`: fields that enabled `cdp_audience_syncs` reference (CRM `external_id_field`, `allow_email`, `allow_phone`) and the firewall forbids.
  - `invariant_holds`: true only when both counts are zero.
- `order_attribution`: attribution refusals recorded in the window, by kind and scope.

## Routes

These go on the admin app, behind its authentication and workspace guard. Wave 3B mounts them in `app.ts` with `mountComplianceRoutes(admin, deps, workspaceOf)`.

| Route | Does |
| --- | --- |
| `POST /workspaces/:ws/compliance/erasures/:receiptId/certificate` | Issues the certificate (`201`), or returns the existing one (`200`). The optional body is `{ "fanout": true, "subject": { "email", "phone", "user_id" } }`. Responds `404` for an unknown receipt, `409 fanout_not_configured`, `422 subject_mismatch`. |
| `GET /workspaces/:ws/compliance/certificates?limit=&before_seq=` | Lists certificates, newest first. |
| `GET /workspaces/:ws/compliance/certificates/:id` | Returns one certificate with its fan-out rows. |
| `POST /workspaces/:ws/compliance/certificates/verify-chain` | Verifies the stored chain. With `{ "certificates": [...] }`, it verifies a copy held elsewhere instead, which must belong to this workspace. |
| `GET /workspaces/:ws/compliance/consent-audit?days=30` | Returns the signed export for the last `days` (1–400). |

## Limits

- A certificate proves what Connections did and what each target answered. It does not prove that a vendor actually deleted the data: Klaviyo's job runs asynchronously, and a `2xx` only means it was accepted.
- A target that failed is not retried automatically. The certificate records the failure.
- Event and delivery counts cover only what retention still holds. Deliveries are pruned after `RETENTION_DELIVERIES_DAYS`.
