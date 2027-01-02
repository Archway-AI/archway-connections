export function requestFailure(code: string, detail?: string, status?: number): string {
  if (detail && detail !== code && !/^[a-z0-9_]+$/i.test(detail)) return detail;
  switch (code.toLowerCase()) {
    case "ambiguous_batch": return "More than one batch matches. Choose a single batch.";
    case "ambiguous_journey_version": return "More than one journey version matches. Choose a version.";
    case "ambiguous_sync_slug":
    case "invalid_sync_selector": return "Choose one sync by its ID.";
    case "config_review_incomplete": return "Review all configuration changes before applying them.";
    case "conflicting_event_id": return "This event ID is already in use for different data.";
    case "conflicting_holdout_share": return "The holdout shares disagree. Check the experiment settings.";
    case "decision_changed":
    case "draft_changed": return "The draft or decision changed. Review the latest version first.";
    case "deletion_conflict":
    case "review_sync_deletion": return "Review the current sync and its dependencies before deleting it.";
    case "draft_closed": return "This draft is closed. Check its final decision.";
    case "draft_decision_failed":
    case "draft_submit_failed": return "The draft change could not be confirmed. Check the current draft before continuing.";
    case "draft_detail_failed":
    case "draft_list_failed": return "The drafts could not be loaded.";
    case "draft_not_exportable":
    case "sync_export_failed":
    case "invalid_sync_export": return "This sync draft could not be exported. Check its status and permissions.";
    case "draft_query_failed":
    case "query_preview_failed": return "The query could not be checked. Review the query and warehouse connection.";
    case "erasure_sink_not_configured": return "Set up a destination for erasure requests first.";
    case "event_too_large": return "The event exceeds the size limit. Reduce the event data.";
    case "frequency_cap": return "The contact frequency limit has been reached.";
    case "incomplete_window": return "The reporting period is incomplete.";
    case "independent_review_required": return "A different reviewer must approve this change.";
    case "invalid_binding": return "Check the source and the version assigned to it.";
    case "invalid_change":
    case "invalid_draft":
    case "invalid_draft_query":
    case "invalid_query_draft": return "Check the proposed changes and query before submitting the draft.";
    case "invalid_draft_decision":
    case "unconfirmed_draft": return "Review the draft and confirm a valid decision.";
    case "invalid_draft_id":
    case "invalid_sync_or_draft_id": return "Choose an existing sync draft.";
    case "invalid_draft_page":
    case "invalid_page": return "This page is unavailable. Start from the first page.";
    case "invalid_experiment_cohort":
    case "invalid_forecast_cohort":
    case "invalid_score_evaluation": return "Check the selected group and evaluation settings.";
    case "invalid_mapping":
    case "mapping_preview_failed": return "Check the field mapping before continuing.";
    case "invalid_retirement_response":
    case "sync_retirement_failed": return "Retirement could not be confirmed. Check the sync status before continuing.";
    case "invalid_retl_dependency":
    case "retl_blocked": return "Check the warehouse sync and its dependencies.";
    case "invalid_sync_id":
    case "sync_changed_or_unavailable":
    case "retl_busy_or_changed": return "The sync is busy, unavailable or has changed. Check its current state.";
    case "invalid_sync_or_run_id": return "Choose an existing sync run.";
    case "invalid_sync_preview":
    case "sync_preview_failed": return "The sync preview is unavailable. Check the sync settings.";
    case "invalid_website_migration":
    case "website_route_conflict": return "Review the website migration and check for conflicting routes.";
    case "invalid_workspace": return "Select an available workspace.";
    case "membership_limit": return "List comparison is limited to 10,000 profiles or 100 pages.";
    case "membership_read_failed":
    case "membership_unavailable": return "The full membership list could not be read. Check the connection and list access.";
    case "operator_token_required": return "Sign in through Console with operator access.";
    case "pending_draft_exists": return "Review the pending draft before creating another one.";
    case "promotion_preview_changed":
    case "query_preview_changed": return "The preview changed. Review it again before continuing.";
    case "request_id_conflict": return "This request ID was used for a different change. Check the original request.";
    case "retired_destination": return "This destination has been retired. Choose an active destination.";
    case "run_already_queued": return "A run is already queued. Check its progress.";
    case "run_not_cancellable": return "This run can no longer be cancelled.";
    case "test_pixel_required":
    case "test_route_required": return "Set up the test pixel and its test route first.";
    case "tracking_plan_version_conflict": return "Published rules cannot change. Add a version and update the source binding.";
    case "unexpected_query": return "The request includes unsupported query parameters.";
    case "unverified_order_outcomes": return "Order outcomes could not be verified.";
    case "use_klaviyo_sync_actions": return "Use the Klaviyo sync controls for this change.";
    case "use_rehearsal_controls": return "Use the rehearsal controls for this change.";
    case "warehouse_failed": return "The warehouse request failed. Check the connection and query.";
    case "website_adapters_unavailable": return "The website connections needed for migration are unavailable.";
    case "website_test_workspace_required": return "Use a test workspace for this website check.";
    case "unauthorized": return "Your Console session has expired. Sign in again.";
    case "forbidden": return "You do not have permission to do this.";
    case "not_found": return "The requested item could not be found.";
    case "internal_error": return "The server could not complete the request. Try again.";
    case "retry": return "The data is not ready yet. Try again shortly.";
    case "payload_too_large": return "The request is too large. Send less data and try again.";
    case "temporarily_unavailable": return "The service is temporarily unavailable. Try again.";
    case "object_definition_conflict": return "This record type differs from the existing definition. Open the saved type or choose another short name.";
    case "list_name_exists":
    case "audience_name_exists":
    case "feed_exists": return "That name is already in use. Choose another name.";
    case "type_limit": return "The workspace has reached its record type limit. Use an existing type or contact an administrator.";
    case "feed_limit":
    case "tracking_plan_limit": return "The workspace limit has been reached. Edit an existing item or contact an administrator.";
    case "protected_audience": return "This group is protected. Choose a different group.";
    case "profile_erased": return "This profile was erased and cannot be used. Check the person you selected.";
    case "identity_policy_conflict":
    case "identifiers_disallowed":
    case "household_id_denylisted": return "These identifiers conflict with the matching rules. Review the rules and choose allowed identifiers.";
    case "review_not_pending":
    case "run_not_awaiting_review":
    case "review_no_longer_eligible": return "This review is no longer pending. Refresh to see the latest decision.";
    case "empty_csv": return "The file has no data rows. Add rows below the headings and upload it again.";
    case "rate_limited":
    case "too_many_streams": return "Too many requests are open or arrived together. Wait a moment before trying again.";
    case "fields_incompatible": return "These changes conflict with stored records. Keep the existing fields and types.";
    case "drain_required": return "Membership removals are still pending. Pause the sync and wait for them to finish.";
    case "audience_in_use":
    case "linked_object_type": return "Other records depend on this item. Review those links before changing it.";
    case "identity_owned_by_another_profile":
    case "endpoint_owned_by_another_profile":
    case "object_profile_conflict":
    case "shared_erasure_key": return "This information is linked to another profile. Check both profiles before continuing.";
    case "conflict":
    case "destination_conflict": return "This change conflicts with saved settings. Refresh and check the name and current settings.";
    case "sync_busy": return "This sync is busy. Wait for the current run to finish, then try again.";
    case "sync_not_paused": return "This sync has resumed. Check its current status before running it.";
    case "audiences_busy":
    case "audiences_rebuilding": return "Groups are being updated. Wait for the update to finish.";
    case "profile_suppressed": return "Contact is blocked for this profile. Check the contact preferences.";
    case "too_many_rows": return "The file has too many rows. Split it into smaller files.";
    case "csrf_invalid": return "Your session could not be verified. Refresh before saving.";
    case "too_many_entries":
    case "scoring_cohort_too_large": return "There are too many entries. Choose a smaller group or split the file.";
    case "compile_refused":
    case "count_refused":
    case "explain_refused":
    case "resolve_refused":
    case "audience_disallowed":
    case "audience_graph_unusable":
    case "unsupported_scoring_graph":
    case "scores_blocked_by_data_graph": return "The data rules do not allow this operation. Review the fields and their allowed uses.";
    case "cannot_merge_same_profile": return "Select two different profiles to merge.";
    case "already_enrolled": return "This profile is already enrolled. Check the current journey run.";
    case "journey_not_active":
    case "journey_run_not_active": return "The journey or run is inactive. Check its status before continuing.";
    case "review_deferred": return "This review has been deferred. Check the review queue later.";
    case "no_pending_double_opt_in": return "There is no pending confirmation. Check the subscription status.";
    case "tcpa_evidence_required": return "Proof of consent is required. Provide the consent record before continuing.";
    case "ambiguous_currency": return "More than one currency applies. Choose one currency.";
    case "ambiguous_split_node": return "More than one split applies. Choose a split to compare.";
    case "unknown_timezone": return "The time zone is unknown. Check the workspace settings.";
    case "ambiguous_asset_name": return "Several items have this name. Choose a unique name.";
    case "unsupported_media_type":
    case "unsupported_charset":
    case "unsupported_encoding": return "This file format or encoding is unsupported. Check the required format.";
    case "export_blocked_raw_secret": return "The export contains an unprotected secret. Use a secret reference before exporting.";
    case "cdp_disabled":
    case "household_graph_disabled": return "This feature is disabled. Contact a workspace administrator.";
    case "system_source_not_mutable":
    case "system_source_not_rotatable": return "Connections manages this source. Choose a source you manage.";
    case "missing_credentials":
    case "dual_credentials_rejected":
    case "workspace_mismatch": return "The credentials do not match this request. Check the workspace and sign in again.";
    case "unsupported_money_destination":
    case "unsupported_destination":
    case "no_adapter":
    case "unsupported":
    case "method_not_allowed": return "This operation is unavailable here. Check the supported operations.";
    case "pixel_key_not_allowed": return "This key cannot be used here. Check the source credentials.";
    case "warehouse_error":
    case "retl_error":
    case "data_manager_status_failed":
    case "readiness_unavailable": return "The service could not complete the request. Check the connection and service status.";
    case "transform_failed":
    case "dynamic_field_failed": return "The field mapping failed. Check the input and mapping rules.";
    case "enroll_failed": return "Enrollment failed. Check the journey and profile eligibility.";
    case "invalid_csv": return "The CSV could not be read. Check the headings and row format.";
    case "asset_apply_conflict": return "The saved version or linked data has changed. Refresh and review your edits.";
    case "asset_revision_conflict": return "The saved version or linked data has changed. Refresh and review your edits.";
    case "audience_not_found": return "The group could not be found. Refresh and check your selection.";
    case "campaign_not_found": return "The campaign could not be found. Refresh and check your selection.";
    case "correlation_key_required": return "Provide the required correlation key before continuing.";
    case "digest_mismatch": return "The saved version or linked data has changed. Refresh and review your edits.";
    case "feed_changed": return "The saved version or linked data has changed. Refresh and review your edits.";
    case "feed_source_not_found": return "The feed source could not be found. Refresh and check your selection.";
    case "hmac_secret_required": return "Provide the required HMAC secret before continuing.";
    case "identity_ledger_mismatch": return "The saved version or linked data has changed. Refresh and review your edits.";
    case "identity_not_found": return "The identity could not be found. Refresh and check your selection.";
    case "invalid_account": return "Check the account. The supplied value is invalid.";
    case "invalid_action": return "Check the action. The supplied value is invalid.";
    case "invalid_asset": return "Check the asset. The supplied value is invalid.";
    case "invalid_asset_definition": return "Check the asset definition. The supplied value is invalid.";
    case "invalid_audience_input": return "Check the group input. The supplied value is invalid.";
    case "invalid_audience_ir": return "Check the group rules. The supplied value is invalid.";
    case "invalid_batch": return "Check the batch. The supplied value is invalid.";
    case "invalid_body": return "Check the body. The supplied value is invalid.";
    case "invalid_channel": return "Check the channel. The supplied value is invalid.";
    case "invalid_claims": return "Check the claims. The supplied value is invalid.";
    case "invalid_config": return "Check the config. The supplied value is invalid.";
    case "invalid_cursor": return "Check the cursor. The supplied value is invalid.";
    case "invalid_data_graph": return "Check the data graph. The supplied value is invalid.";
    case "invalid_data_graph_storage": return "Check the data graph storage. The supplied value is invalid.";
    case "invalid_destination": return "Check the destination. The supplied value is invalid.";
    case "invalid_event": return "Check the event. The supplied value is invalid.";
    case "invalid_feed": return "Check the feed. The supplied value is invalid.";
    case "invalid_feed_fields": return "Check the feed fields. The supplied value is invalid.";
    case "invalid_feed_id": return "Check the feed ID. The supplied value is invalid.";
    case "invalid_graph": return "Check the graph. The supplied value is invalid.";
    case "invalid_header": return "Check the header. The supplied value is invalid.";
    case "invalid_hmac_secret": return "Check the HMAC secret. The supplied value is invalid.";
    case "invalid_household": return "Check the household. The supplied value is invalid.";
    case "invalid_household_member": return "Check the household member. The supplied value is invalid.";
    case "invalid_id": return "Check the ID. The supplied value is invalid.";
    case "invalid_journey_input": return "Check the journey input. The supplied value is invalid.";
    case "invalid_json": return "Check the JSON. The supplied value is invalid.";
    case "invalid_lift_options": return "Check the lift options. The supplied value is invalid.";
    case "invalid_limit": return "Check the limit. The supplied value is invalid.";
    case "invalid_metrics": return "Check the metrics. The supplied value is invalid.";
    case "invalid_options": return "Check the options. The supplied value is invalid.";
    case "invalid_policy": return "Check the policy. The supplied value is invalid.";
    case "invalid_preview": return "Check the preview. The supplied value is invalid.";
    case "invalid_query": return "Check the query. The supplied value is invalid.";
    case "invalid_records": return "Check the records. The supplied value is invalid.";
    case "invalid_review": return "Check the review. The supplied value is invalid.";
    case "invalid_revision": return "Check the revision. The supplied value is invalid.";
    case "invalid_score_options": return "Check the score options. The supplied value is invalid.";
    case "invalid_segment_dependency": return "Check the segment dependency. The supplied value is invalid.";
    case "invalid_segment_reference": return "Check the segment reference. The supplied value is invalid.";
    case "invalid_source_id": return "Check the source ID. The supplied value is invalid.";
    case "invalid_source_ids": return "Check the source IDs. The supplied value is invalid.";
    case "invalid_split": return "Check the split. The supplied value is invalid.";
    case "invalid_status": return "Check the status. The supplied value is invalid.";
    case "invalid_sync": return "Check the sync. The supplied value is invalid.";
    case "invalid_tracking_plan": return "Check the tracking plan. The supplied value is invalid.";
    case "invalid_trait_compute_options": return "Check the trait compute options. The supplied value is invalid.";
    case "invalid_trait_definition": return "Check the trait definition. The supplied value is invalid.";
    case "invalid_trait_key": return "Check the trait key. The supplied value is invalid.";
    case "invalid_transform": return "Check the transform. The supplied value is invalid.";
    case "invalid_trigger_options": return "Check the trigger options. The supplied value is invalid.";
    case "invalid_webhook": return "Check the webhook. The supplied value is invalid.";
    case "journey_active_requires_governance": return "This journey is active or has live steps. Submit the change for approval.";
    case "version_id_conflict": return "This version ID already belongs to a different journey or set of steps. Review the saved version and use a new ID for changes.";
    case "journey_changed": return "The saved version or linked data has changed. Refresh and review your edits.";
    case "journey_conflict": return "The saved version or linked data has changed. Refresh and review your edits.";
    case "journey_version_not_found": return "The journey version could not be found. Refresh and check your selection.";
    case "sync_incompatible": return "An active or paused sync cannot use this rule. Your group is unchanged. Reload groups and choose a rule that can be shared.";
    case "list_changed": return "A list changed, is missing or looks like another list. Check the names and reload groups before editing.";
    case "list_not_found": return "The list could not be found. Refresh and check your selection.";
    case "member_not_found": return "The member could not be found. Refresh and check your selection.";
    case "membership_changed": return "The saved version or linked data has changed. Refresh and review your edits.";
    case "missing_active_version": return "Provide the required active version before continuing.";
    case "missing_journey_version": return "Provide the required journey version before continuing.";
    case "missing_workspace_or_cid": return "Provide the required workspace or customer ID before continuing.";
    case "object_record_conflict": return "The saved version or linked data has changed. Refresh and review your edits.";
    case "object_type_not_found": return "The object type could not be found. Refresh and check your selection.";
    case "profile_not_found": return "The profile could not be found. Refresh and check your selection.";
    case "profile_required": return "Provide the required profile before continuing.";
    case "record_not_found": return "The record could not be found. Refresh and check your selection.";
    case "review_changed": return "The saved version or linked data has changed. Refresh and review your edits.";
    case "revision_conflict": return "The saved version or linked data has changed. Refresh and review your edits.";
    case "source_id_required": return "Provide the required source ID before continuing.";
    case "sync_conflict": return "The saved version or linked data has changed. Refresh and review your edits.";
    case "asset_not_portable":
    case "unresolved_segment_reference":
    case "unresolved_destination_reference": return "The saved references cannot be moved. Check the linked groups and destinations.";
    case "revision_refused":
    case "governance_request_invalid": return "The requested change is invalid. Check the current version and your changes.";
    case "body_too_large":
    case "batch_too_large": return "There is too much data in this request. Split it into smaller batches.";
    case "cross_origin_rejected": return "This request came from a different site. Open Connections from Console.";
    case "csrf_unconfigured": return "Write protection is not configured. Ask an administrator to enable it.";
    case "insufficient_role":
    case "write_forbidden": return "Your role does not allow changes. Ask an administrator for access.";
    case "invalid_destination_id": return "The destination ID is invalid. Select a destination from the list.";
    case "invalid_order_id": return "The order ID is invalid. Check the ID against the original order.";
    case "invalid_profile_id": return "The profile ID is invalid. Select a profile from the list.";
    case "invalid_path": return "This address is invalid. Open the page from the Connections menu.";
    case "invalid config":
    case "config_invalid":
    case "validation_failed": return "The settings failed validation. Check the highlighted fields before saving.";
    case "destructive_not_authorized": return "This change would remove data. Review the removals and obtain approval first.";
    case "idempotency_conflict": return "The request key conflicts with another change. Check whether the original change succeeded.";
    case "plan_hash_mismatch":
    case "revision_mismatch":
    case "stale_plan":
    case "stale_preview": return "The preview no longer matches the saved version. Refresh and review a new preview.";
    case "prune_refused_active_journey": return "An active journey cannot be removed. Review its running enrollments first.";
    case "prune_refused_ambiguous_name": return "Several items have this name. Give them distinct names before removing one.";
    case "prune_refused_handoff_route":
    case "prune_refused_unhanded_off_segment_relay": return "This route still handles deliveries. Complete the routing handoff before removing it.";
    case "prune_refused_referenced_audience": return "Other settings use this group. Review its links before removing it.";
    case "prune_refused_referenced_source": return "Other settings use this source. Review its links before removing it.";
    case "prune_refused_referenced_trait": return "Other settings use this trait. Review its links before removing it.";
    case "secret_detected": return "The settings contain a secret. Replace it with a secret reference.";
    case "tenant_mismatch":
    case "workspace_conflict": return "The selected workspace does not match this request. Check the workspace in Console.";
    case "unsupported_schema_version": return "This settings version is unsupported. Start with a fresh export.";
    case "workspace_required": return "No workspace was selected. Choose a workspace in Console.";
    case "already_ended": return "This assignment has ended. Check its dates before making another assignment.";
    case "android_package_and_fingerprints_required_together":
    case "invalid_android_config": return "Android settings are incomplete or invalid. Check the package name and signing fingerprints together.";
    case "apple_team_id_and_bundle_ids_required_together":
    case "invalid_apple_config": return "Apple settings are incomplete or invalid. Check the team ID and bundle IDs together.";
    case "app_route_too_long": return "The app route is too long. Shorten it to 1,024 characters or fewer.";
    case "checkpoint_scope_mismatch": return "The saved progress belongs to another sync. Check the source and workspace.";
    case "code_conflict":
    case "code_in_use": return "This code is already in use. Choose another code.";
    case "config_changed_during_verification": return "Settings changed during verification. Check the latest settings and verify again.";
    case "connections_api_unconfigured":
    case "connections_backend_auth_unconfigured": return "Connections is not configured for this server. Ask an administrator to check the API and access settings.";
    case "connections_backend_invalid_response": return "Connections returned unreadable data. Ask an administrator to check the server version.";
    case "connections_backend_response_too_large": return "The response was too large. Narrow the selection or date range.";
    case "connections_backend_unreachable":
    case "backend_request_failed": return "Connections could not complete the request. Check the service status and refresh to see what changed.";
    case "console_oidc_unavailable":
    case "oidc_discovery_failed":
    case "token_exchange_failed": return "Console could not complete sign-in. Check the service status before signing in again.";
    case "console_oidc_unconfigured":
    case "oidc_not_configured":
    case "org_scope_unconfigured": return "Console access is not configured. Ask an administrator to check sign-in and organization settings.";
    case "contact_detail": return "The name contains contact information. Remove email addresses and phone numbers.";
    case "control_chars_forbidden": return "The address contains control characters. Remove line breaks and hidden characters.";
    case "creator_has_codes": return "This creator still has codes. Review the linked codes before removing the creator.";
    case "credential_ref_required": return "This route needs credentials. Select a saved credential reference.";
    case "custom_domain_conflict":
    case "reserved_custom_domain": return "This domain is reserved or already in use. Choose a different domain.";
    case "custom_domain_not_configured":
    case "link_origin_required": return "No link domain is set. Configure a domain or provide a base address.";
    case "customer_token_required":
    case "deferred_token_required":
    case "invalid_click_token":
    case "invalid_deferred_token":
    case "malformed_token":
    case "token_expired": return "The link token is missing, invalid or expired. Open a fresh link.";
    case "deferred_intent_not_found": return "The saved link action could not be found. Open the original link again.";
    case "destination_paused": return "The destination is paused. Review its status before resuming deliveries.";
    case "dns_lookup_failed": return "The domain could not be resolved. Check its spelling and DNS records.";
    case "duplicate_relay": return "A relay already serves this source. Review the existing relay.";
    case "ends_before_start": return "The end precedes the start. Choose a later end time.";
    case "ends_in_future": return "The end is in the future. Choose an end time no later than now.";
    case "erasure_failed": return "Erasure did not complete. Review the erasure record for unfinished steps.";
    case "fanout_not_configured": return "Erasure destinations are not configured. Ask an administrator to configure them.";
    case "fixed_collection_source": return "This route cannot change sources. Create a separate route for the new source.";
    case "handoff_required": return "Changing this route requires a handoff. Review the delivery handoff first.";
    case "inactive_collection_source":
    case "source_disabled": return "This source is inactive. Check its status and choose an active source.";
    case "ingest_in_progress": return "Events are still arriving. Wait for processing to finish.";
    case "invalid_app_route":
    case "unsafe_app_route_scheme": return "The app route is invalid. Use a supported app address or relative path.";
    case "invalid_code": return "This code is invalid. Check its length and allowed characters.";
    case "invalid_collection_source":
    case "one_collection_source_required": return "This route needs one eligible collection source. Select a single supported source.";
    case "invalid_credentials": return "The credentials are invalid. Check the account and saved credentials.";
    case "invalid_currency": return "The currency is invalid. Check the three-letter currency code.";
    case "invalid_custom_domain": return "The domain is invalid. Enter a hostname without a path.";
    case "invalid_data_request_body":
    case "invalid_redaction_body": return "The privacy request is incomplete. Check the shop and subject details.";
    case "invalid_days": return "The day range is invalid. Choose a supported number of days.";
    case "invalid_handoff_pair":
    case "invalid_handoff_state": return "These routes cannot switch delivery in their current state. Review the source, target and active route.";
    case "invalid_link_url":
    case "link_url_must_be_https":
    case "unsafe_url_scheme": return "This link is invalid. Enter a complete HTTPS address.";
    case "invalid_order_body": return "The order data is invalid. Check the order fields and shop.";
    case "invalid_payload":
    case "invalid_request": return "The request is incomplete or invalid. Check the required fields.";
    case "invalid_signature":
    case "stale_timestamp":
    case "replayed_request": return "The request could not be verified. Check the sender, clock and signing settings.";
    case "invalid_source_reference": return "The source reference is invalid. Select a source in this workspace.";
    case "invalid_spec": return "The action settings are invalid. Check the field mapping and row limit.";
    case "key_conflict": return "This key is already in use. Choose a different key.";
    case "ledger_unavailable": return "The approval service is unavailable. Wait for it to recover before requesting approval.";
    case "money_preview_required": return "Amount settings require a preview. Review the amounts before saving.";
    case "no_app_associations_configured": return "No app is linked. Configure an Apple or Android app first.";
    case "no_email": return "This profile has no email address. Check the selected profile.";
    case "no_email_or_e164_phone": return "This profile has no usable contact address. Check its email or international phone number.";
    case "object_storage_rewrite_pending": return "Stored files still need updating. Check erasure progress later.";
    case "order_not_stored": return "The order could not be saved. Check the service status and order history.";
    case "order_shop_mismatch": return "This order belongs to another shop. Check the selected shop.";
    case "overlapping_direct_route":
    case "overlapping_segment_route": return "Another route covers the same events. Review source filters to prevent duplicate deliveries.";
    case "overlaps_earlier_assignment": return "These dates overlap an earlier assignment. Check the previous end date.";
    case "privacy_blocked": return "Privacy rules block this transfer. Review the permitted fields and destination.";
    case "profile_id_required": return "No profile was selected. Choose a profile first.";
    case "proposal_invalid": return "The approval request is invalid. Check the proposed changes.";
    case "proposal_rejected": return "The proposed change was rejected. Review the approval decision.";
    case "qr_url_too_long": return "The link is too long for a QR code. Shorten the address.";
    case "redirect_refused":
    case "ssrf_blocked_domain": return "The destination address or redirect is blocked. Check the approved domains.";
    case "relay_paused": return "The relay is paused. Review its status before switching delivery.";
    case "scrape_failed": return "Metrics could not be collected. Check the monitoring service.";
    case "shop_erasing": return "Shop erasure is underway. Check its progress before making changes.";
    case "shop_not_provisioned": return "This shop is not set up. Complete setup in Console.";
    case "source_kind_mismatch":
    case "unknown_provider": return "This provider does not match the source. Choose a supported provider for this source.";
    case "stale_installation": return "The installation has changed. Open the current installation from the shop.";
    case "starts_in_future": return "The start is in the future. Choose a start time no later than now.";
    case "store_selection_required": return "No store was selected. Choose a store in Console.";
    case "subject_mismatch": return "The subject does not match this request. Check the selected identity.";
    case "unsettled_deliveries": return "Deliveries are still pending. Wait for the queue to settle before changing delivery settings.";
    case "warehouse_erasure_sink_not_configured": return "Warehouse erasure is not configured. Ask an administrator to configure the warehouse connection.";
    case "warrant_already_redeemed": return "This approval has already been used. Check the original action before requesting another approval.";
    case "warrant_invalid":
    case "warrant_required": return "A valid approval is required. Request approval for this specific change.";
    default: return status && status >= 400 && status < 500
      ? "The server refused this request. Check your changes and access."
      : "The request failed. Try again.";
  }
}
