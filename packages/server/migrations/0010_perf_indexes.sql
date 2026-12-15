CREATE INDEX consent_withdrawals_iid_ix ON consent_withdrawals (workspace_id, btrim(substring(person_key from 5))) WHERE person_key LIKE 'iid:%';
--> statement-breakpoint
CREATE INDEX consent_withdrawals_uid_ix ON consent_withdrawals (workspace_id, btrim(substring(person_key from 5))) WHERE person_key LIKE 'uid:%';
--> statement-breakpoint
CREATE INDEX events_order_ix ON events (workspace_id, (payload -> 'properties' ->> 'order_id')) WHERE octet_length((payload -> 'properties' ->> 'order_id')) <= 1024;
--> statement-breakpoint
CREATE INDEX events_checkout_ix ON events (workspace_id, (payload -> 'properties' ->> 'checkout_id')) WHERE octet_length((payload -> 'properties' ->> 'checkout_id')) <= 1024;
--> statement-breakpoint
CREATE INDEX events_stated_keys_gin ON events USING gin (person_keys) WHERE consent_stated = true;
--> statement-breakpoint
CREATE INDEX events_stated_time_ix ON events (workspace_id, occurred_at) WHERE consent_stated = true;
