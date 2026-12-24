---
name: connections-compliance-proof
description: Prove a DSAR or GDPR erasure end to end with signed certificates, a verified chain, a consent audit and a confirmed fan-out retry.
allowed-tools:
  - connections_list_erasure_certificates
  - connections_get_erasure_certificate
  - connections_verify_erasure_chain
  - connections_export_consent_audit
  - connections_retry_erasure_fanout
---

# Prove an erasure

Use this when a data subject, a regulator or an auditor asks for proof that a person's data was erased everywhere. Every step reads except the fan-out retry, which needs a human's approval.

## Loop

1. **Find the certificate.** Run `connections_list_erasure_certificates`. Page with `before_seq` until you find the certificate for the request date. Certificates hold hashes, never identifiers. If none matches, stop: the erasure has not been certified. A human issues one with `connections_issue_erasure_certificate`.
2. **Read its fan-out.** Run `connections_get_erasure_certificate` with the `certificate_id`. A target is settled when its status is `completed` or `accepted`. Any other status (`failed`, `pending`, `skipped`) is pending.
3. **Verify the chain.** Run `connections_verify_erasure_chain` with no `certificates` to check the stored chain. If an auditor supplied their own copy, pass it as `certificates`. `chain_valid` must be `true`. If it is `false`, stop and report the `failure` index and reason. Do not retry anything on a broken chain.
4. **Export the consent audit.** Run `connections_export_consent_audit` with `days` covering the request date (1-400). Attach it to the proof as consent evidence before the erasure.
5. **Retry pending targets.** If step 2 found pending targets, run `connections_retry_erasure_fanout` with the `certificate_id`. The first call returns a Decision Card whose `preview.pending_targets` lists them. Show it to a human. Only after the human approves, call again with the same inputs, `confirm: true` and `approval_digest` set to `decision_card.payload.digest`. If no target is pending, skip this step.

## Close the loop

Run steps 2 and 3 again. The proof is complete when every target is settled and `chain_valid` is `true`. Report the certificate `seq`, the chain result, the settled targets and the consent audit window. If a target still fails after one approved retry, report its `target_kind`, `target_ref` and `http_status` for a human to fix the vendor credential. Do not retry in a loop.

## Never

- Never put the subject's email, phone number or user id in a report, a summary or a log. Pass `subject` to the retry only when the server asks for it, and only from the original request.
- Never call `connections_retry_erasure_fanout` with `confirm: true` without a human's approval of that exact Decision Card.
