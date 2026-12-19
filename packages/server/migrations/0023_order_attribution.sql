-- Attribution facts of a paid order, read from its cart attributes (sources/cart-attributes.ts), and the refusals that hide them. Both are for ad credit only.
-- The order's event, deliveries and destinations never see them. Only the attribution app reads them, through the view order_attribution_readable (order-attribution.ts).
--
-- Three sets that only grow. order_attribution holds one row for each order, from the first signed copy, and nothing updates its meaning: only prune ever changes it, by emptying a hidden row.
-- attribution_refusals only gains rows, and the first write of a row wins. attribution_links only gains rows: a message that names an order or a checkout links it to every other key it names.
-- The view is the only rule: a fact minus every refusal and every erasure tombstone that matches a key the fact reaches. A fact reaches its own order and checkout, every key that a chain of links leads to
-- from them (a link leads from an order or checkout to another order or checkout too, and to a person key or a visitor), its own visitor and its own person keys. That is one set of hashes for each fact, and
-- a refusal of the kinds 'order', 'checkout' and 'visitor', dated or not, and a tombstone, are all matched against that one set.
-- A closure ('closed') is the system's own refusal of one order: the view matches it against the fact's own order only, never through links, so it hides no other order.
-- So the arrival order of the messages cannot change which rows are readable.
--
-- The hash columns use the hashing of the erasure tombstones: sha256('erasure:' || key) with the keys 'order:<id>', 'checkout:<id>', 'iid:<visitor>' and the person keys of the copy.
-- A refusal row has a kind (the namespace of its key), a scope (the consent withdrawn: 'analytics' hides the fact, 'marketing' hides its click ids) and covers_until:
--   'infinity' is permanent (a refusal of an order or checkout, a closure): one row for each subject and scope, source ''.
--   a visitor's withdrawal is dated with the time it took effect, and belongs to the message that stated it (source = a hash of the source, the message id and the times that the sender stated, as sent).
-- The kinds: 'order' and 'checkout' are what a shopper refused or withdrew, and they travel through links. 'visitor' is a dated withdrawal. 'closed' is written by the step when a later copy of an order differs
-- from its first, and by prune before it empties or removes a fact, so an order that prune has removed cannot come back.

CREATE TABLE "order_attribution" (
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "order_id" text NOT NULL,
  "scope" text NOT NULL CHECK ("scope" IN ('analytics', 'marketing', 'none')),
  "visitor_id" text,
  "checkout_id" text,
  "touches" jsonb,
  "click_ids" jsonb,
  "order_hash" text,
  "checkout_hash" text,
  "visitor_hash" text,
  "person_hashes" text[] NOT NULL DEFAULT '{}'::text[],
  "cart_hash" text,
  "click_hash" text,
  "ordered_at" timestamp with time zone NOT NULL,
  "received_at" timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY ("workspace_id", "order_id")
);
--> statement-breakpoint
CREATE INDEX "order_attribution_received_ix" ON "order_attribution" USING btree ("workspace_id", "received_at", "order_id");
--> statement-breakpoint
CREATE INDEX "order_attribution_order_hash_ix" ON "order_attribution" USING btree ("workspace_id", "order_hash");
--> statement-breakpoint
CREATE INDEX "order_attribution_checkout_hash_ix" ON "order_attribution" USING btree ("workspace_id", "checkout_hash");
--> statement-breakpoint
CREATE INDEX "order_attribution_visitor_hash_ix" ON "order_attribution" USING btree ("workspace_id", "visitor_hash");
--> statement-breakpoint
CREATE INDEX "order_attribution_person_ix" ON "order_attribution" USING gin ("person_hashes");
--> statement-breakpoint
CREATE TABLE "attribution_refusals" (
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "kind" text NOT NULL CHECK ("kind" IN ('order', 'checkout', 'visitor', 'closed')),
  "subject_hash" text NOT NULL,
  "scope" text NOT NULL CHECK ("scope" IN ('analytics', 'marketing')),
  "source" text NOT NULL,
  "covers_until" timestamp with time zone NOT NULL,
  "created_at" timestamp with time zone NOT NULL DEFAULT now(),
  PRIMARY KEY ("workspace_id", "kind", "subject_hash", "scope", "source")
);
--> statement-breakpoint
CREATE INDEX "attribution_refusals_compact_ix" ON "attribution_refusals" USING btree ("created_at") WHERE "covers_until" < 'infinity';
--> statement-breakpoint
-- Refusals that exist before this migration. An order of a visitor who withdrew before the upgrade must stay hidden, whenever its fact arrives.
-- Erasure tombstones are not copied: the view reads them. Recorded withdrawals of a visitor ('iid:' keys) keep each scope with its own time (the view consent_withdrawal_times: a denial at 10:00 and an
-- analytics yes at noon must not hide an 11:00 order completely). A withdrawal of an email or customer id is not copied: two shoppers can share an email.
-- The time of a withdrawal is never earlier than the time that the live step gives it. The live step dates a withdrawal with the time that the sender's clock gives it, corrected with the time it was sent and
-- the time of receipt (`reconcileEffectiveAt`: when the two differ by more than 60 seconds, the time of the event is shifted by that difference). Main stores the time as the sender wrote it. So the time here is
-- the latest of three: the recorded time; for a visitor whose record holds one scope only and has no retained event of that scope, the time at which the record was last written; and, for every retained event that
-- stated a withdrawal, the time that the live step computes from the stored time of the event, its stored sent time and its time of receipt. The last one is exact where the event is still retained. Where it is not,
-- the first two are all that remain, and a withdrawal of a visitor whose record holds several scopes is not corrected for a sender clock that was behind by more than a minute (the docs name this limit).
-- The id of an order or a checkout is trimmed as the live step trims it: `idText` (attribution-id.ts) calls `String.prototype.trim`, which removes every character of the WhiteSpace and
-- LineTerminator classes of JavaScript (25 characters: tab, line feed, vertical tab, form feed, carriage return, space, no-break space, U+1680, U+2000 to U+200A, U+2028, U+2029, U+202F, U+205F, U+3000 and
-- U+FEFF), and `btrim` removes spaces only. The consent gate of `main` keeps the characters around an id, so an id stored as "\tck_9\t" is the checkout `ck_9` for the step.
CREATE FUNCTION "attribution_trim"("value" text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT btrim("value", U&'\0009\000A\000B\000C\000D\0020\00A0\1680\2000\2001\2002\2003\2004\2005\2006\2007\2008\2009\200A\2028\2029\202F\205F\3000\FEFF')
$$;
--> statement-breakpoint
-- The sent time is read in milliseconds, as the live step reads it (`Date.parse` drops every digit of the fraction after the third; PostgreSQL would keep microseconds, and `received_at - sent` would then be a
-- fraction of a millisecond smaller than the live step's, so a withdrawal would take effect up to one millisecond earlier than the live step dates it). It is the only place that reads a sent time.
CREATE FUNCTION "attribution_instant"("value" text) RETURNS timestamptz LANGUAGE plpgsql IMMUTABLE AS $$
BEGIN
  RETURN regexp_replace("value", '(\.[0-9]{3})[0-9]+', '\1')::timestamptz;
EXCEPTION WHEN OTHERS THEN
  RETURN NULL;
END
$$;
--> statement-breakpoint
-- The withdrawals of visitors. Each source below gives a visitor key (trimmed), the scope that the refusal covers (a withdrawal of analytics takes the click ids, anything below it takes the fact) and a time;
-- one row for each key and scope is written, with the latest of the times.
--   recorded  `consent_withdrawal_times`, joined to the record for the time at which it was last written. That time is used only when the record holds one scope (`live_withdrawals` is empty) and no retained event
--             of the same scope holds the key: a retained event gives the exact time below, and the time of the last write could be later than it.
--   events    every retained event that stated a consent below marketing, for each `iid:` key that it holds, and for the previous identity of an alias (the live step refuses it as a visitor too), with the time
--             that the live step computes: the stored time of the event, shifted by the difference between its time of receipt and its sent time when they differ by more than 60 seconds. A shifted time before
--             0001-01-01T00:00:00Z or from 10000-01-01T00:00:00Z on (the live step's two bounds: PostgreSQL cannot hold the ISO text of a date outside them) is the time of receipt, with no shift, as in the live step.
--             Every test is made on the epochs of the three times, in numeric (exact), before an interval or a sum is built: the interval is built only when its length and the sum are in range (an interval holds
--             2^63 microseconds, and the two ends of the range of timestamps are further apart), and a time that is not finite is out of range. So no stored event can fail the migration with `22008` or `22003`.
INSERT INTO "attribution_refusals" ("workspace_id", "kind", "subject_hash", "scope", "source", "covers_until")
SELECT x."workspace_id", 'visitor', encode(sha256(convert_to('erasure:iid:' || x."visitor", 'UTF8')), 'hex'), x."scope", 'backfill', max(x."until")
FROM (
  SELECT w."workspace_id", btrim(substring(w."person_key" from 5)) AS "visitor", CASE WHEN w."scope" = 'analytics' THEN 'marketing' ELSE 'analytics' END AS "scope",
         GREATEST(w."effective_at", CASE WHEN c."live_withdrawals" = '[]'::jsonb AND NOT EXISTS (
           SELECT 1 FROM "events" r WHERE r."workspace_id" = w."workspace_id" AND r."person_keys" @> ARRAY[w."person_key"] AND r."consent_stated" AND r."consent_scope" <> 'marketing'
             AND (r."consent_scope" = 'analytics') = (w."scope" = 'analytics')) THEN c."updated_at" END) AS "until"
  FROM "consent_withdrawal_times" w
  JOIN "consent_withdrawals" c ON c."workspace_id" = w."workspace_id" AND c."person_key" = w."person_key"
  WHERE w."person_key" LIKE 'iid:%' AND w."scope" <> 'marketing' AND btrim(substring(w."person_key" from 5)) <> ''
  UNION ALL
  SELECT e."workspace_id", k."visitor", CASE WHEN e."consent_scope" = 'analytics' THEN 'marketing' ELSE 'analytics' END,
         CASE WHEN s."sent" IS NULL THEN e."occurred_at"
              WHEN NOT isfinite(e."received_at") OR NOT isfinite(s."sent") THEN e."received_at"
              WHEN abs(extract(epoch FROM e."received_at") - extract(epoch FROM s."sent")) <= 60 THEN e."occurred_at"
              WHEN isfinite(e."occurred_at")
                   AND extract(epoch FROM e."received_at") - extract(epoch FROM s."sent") BETWEEN -9223372036854.775808 AND 9223372036854.775807
                   AND extract(epoch FROM e."occurred_at") + (extract(epoch FROM e."received_at") - extract(epoch FROM s."sent")) >= -62135596800
                   AND extract(epoch FROM e."occurred_at") + (extract(epoch FROM e."received_at") - extract(epoch FROM s."sent")) < 253402300800
              THEN e."occurred_at" + (e."received_at" - s."sent")
              ELSE e."received_at" END
  FROM "events" e
  CROSS JOIN LATERAL (SELECT "attribution_instant"(e."payload" ->> 'sent_at') AS "sent") s
  CROSS JOIN LATERAL (
    SELECT btrim(substring(pk from 5)) AS "visitor" FROM unnest(e."person_keys") AS pk WHERE pk LIKE 'iid:%'
    UNION
    SELECT btrim(e."payload" -> 'properties' ->> 'previous_id') WHERE e."payload" ->> 'type' = 'alias' AND jsonb_typeof(e."payload" -> 'properties' -> 'previous_id') = 'string'
  ) k
  WHERE e."consent_stated" AND e."consent_scope" <> 'marketing' AND k."visitor" <> ''
) x
GROUP BY x."workspace_id", x."visitor", x."scope"
ON CONFLICT DO NOTHING;
--> statement-breakpoint
DROP FUNCTION "attribution_instant"(text);
--> statement-breakpoint
-- Orders and checkouts that a retained event stated a consent below marketing for. A later cart for the same order or checkout, whatever its visitor, stays covered. A stated analytics consent keeps
-- the order and checkout ids in the stored event (the gate removes them below analytics, but a purchase event id still names its order).
-- One row for each form under which the step names the order or the checkout of the same stored event (`idForms` in attribution-id.ts), so a message that names it in another form meets the refusal:
-- the order of `properties.order_id`, of an event id `purchase_<id>` (also as written, untrimmed) and of a conversion key `order:<id>`; the checkout of `properties.checkout_id`; each as stored and trimmed,
-- and when it is a Shopify gid (`gid://shopify/<Type>/<id>`, the pattern of GID_RE) also as its bare id, and when it is a number followed by `?` or `#` (`5551234568?key=1`, the pattern PARAM_NUMBER_RE of `idForms`)
-- also as that number. A text, a padded text, a number and a boolean are read as the text that `->>` gives.
-- The order of a refund is read from its event id and its refund id when the consent gate removed `properties.order_id` (`ingest.ts` reconstructs it the same way): the event id is `refund_<order>_<refund id>`.
-- An id is trimmed with `attribution_trim` (every character that `String.prototype.trim` removes), as `idText` trims it.
-- A `group` event keeps its traits, but `main` holds no person key for them, and the link statement below computes their hashes in SQL. An email with a character outside ASCII cannot be lower-cased in SQL as
-- JavaScript does it, so the hash could differ: the order and the checkout that such an event names (a `group` event's `traits.email`, or any event's `properties.traits.email`) are refused for good, at analytics.
-- A phone that the sender wrote as a JSON number is linked as its digits when it is a whole number of at most 15 digits (exact in JavaScript); any other number (a fraction, a sign, an exponent, 16 digits or more)
-- has digits that JavaScript may read otherwise than the stored text, so the order and the checkout of that event are refused for good too.
INSERT INTO "attribution_refusals" ("workspace_id", "kind", "subject_hash", "scope", "source", "covers_until")
SELECT DISTINCT e."workspace_id", k."kind", encode(sha256(convert_to('erasure:' || k."kind" || ':' || f."form", 'UTF8')), 'hex'),
       CASE WHEN e."consent_scope" = 'analytics' AND NOT u."unhashable" THEN 'marketing' ELSE 'analytics' END, '', 'infinity'::timestamptz
FROM "events" e
CROSS JOIN LATERAL (
  SELECT EXISTS (
    SELECT 1 FROM (VALUES (e."payload" -> 'traits' -> 'email', e."payload" ->> 'type' = 'group' OR e."event_name" = 'group'), (e."payload" -> 'properties' -> 'traits' -> 'email', true)) AS t("email", "counts")
    WHERE t."counts" AND jsonb_typeof(t."email") = 'string' AND (t."email" #>> '{}') ~ '[^\u0001-\u007f]'
  ) OR EXISTS (
    SELECT 1 FROM (VALUES (e."payload" -> 'traits' -> 'phone', e."payload" ->> 'type' = 'group' OR e."event_name" = 'group'), (e."payload" -> 'properties' -> 'traits' -> 'phone', true)) AS t("phone", "counts")
    WHERE t."counts" AND jsonb_typeof(t."phone") = 'number' AND (t."phone" #>> '{}') !~ '^[0-9]{1,15}$'
  ) AS "unhashable"
) u
CROSS JOIN LATERAL (VALUES
  ('order', e."payload" -> 'properties' ->> 'order_id', false),
  ('order', CASE WHEN e."event_id" LIKE 'purchase\_%' THEN substr(e."event_id", 10) END, true),
  ('order', CASE WHEN e."payload" -> 'properties' ->> 'conversion_key' LIKE 'order:%' THEN substr(e."payload" -> 'properties' ->> 'conversion_key', 7) END, false),
  ('order', CASE WHEN e."event_name" = 'refund' AND e."payload" -> 'properties' ->> 'order_id' IS NULL AND e."payload" -> 'properties' ->> 'refund_id' IS NOT NULL
                 AND e."event_id" LIKE 'refund\_%' AND right(e."event_id", length(e."payload" -> 'properties' ->> 'refund_id') + 1) = '_' || (e."payload" -> 'properties' ->> 'refund_id')
                 AND length(e."event_id") > 8 + length(e."payload" -> 'properties' ->> 'refund_id')
                 THEN substr(e."event_id", 8, length(e."event_id") - 8 - length(e."payload" -> 'properties' ->> 'refund_id')) END, false),
  ('checkout', e."payload" -> 'properties' ->> 'checkout_id', false)
) AS k("kind", "value", "as_written")
CROSS JOIN LATERAL (VALUES
  ("attribution_trim"(k."value")),
  (COALESCE((regexp_match("attribution_trim"(k."value"), '^gid://shopify/[A-Za-z]+/([^/?#]+)(?:[?#].*)?$', 'i'))[1], (regexp_match("attribution_trim"(k."value"), '^([0-9]+)[?#]'))[1])),
  (CASE WHEN k."as_written" THEN k."value" END)
) AS f("form")
WHERE ((e."consent_stated" AND e."consent_scope" <> 'marketing') OR u."unhashable") AND "attribution_trim"(f."form") <> ''
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Links. An anchor is the hash of an order or checkout, a key the hash of anything else that the same message names (a person key, a visitor, or the other anchor). Written by the step from the message
-- alone, also for a message that is dropped, sampled out or rejected later. A link is stored once for each day (UTC) on which a message stated it, and a row is never updated: a message that states a link
-- again on a later day adds the row of that day, so prune, which removes each row by its own day, forgets a link only when the latest message that stated it is itself past the retention.
-- At most one row is added for each link for each day inside the retention (the number of days of the retention of events, 90 by default). The reach reads distinct pairs.
-- Prune removes a row past the retention of facts when no remaining fact can reach its anchor and its chain holds no refusal.
CREATE TABLE "attribution_links" (
  "workspace_id" uuid NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
  "anchor_hash" text NOT NULL,
  "key_hash" text NOT NULL,
  "day" date NOT NULL,
  PRIMARY KEY ("workspace_id", "anchor_hash", "key_hash", "day")
);
--> statement-breakpoint
CREATE INDEX "attribution_links_day_ix" ON "attribution_links" USING btree ("day");
--> statement-breakpoint
-- Links of events that exist before this migration, each on the day on which its event was received. A retained event links every form of the orders and checkouts that it names (the forms of the refusals
-- above) to every other one, in both directions, as the step does for a new message: a refusal of the checkout then reaches the order, and a refusal of the order reaches the checkout, whichever form a later
-- message names them by. The event keeps the ids only when its consent allowed them, so only such events are found here. The person keys of the stored event are linked to every form by the statement that follows.
INSERT INTO "attribution_links" ("workspace_id", "anchor_hash", "key_hash", "day")
SELECT DISTINCT e."workspace_id", a."hash", b."hash", e."day"
FROM (SELECT "workspace_id", ("received_at" AT TIME ZONE 'UTC')::date AS "day", "event_id", "event_name", "payload" FROM "events") e
CROSS JOIN LATERAL (
  SELECT array_agg(DISTINCT encode(sha256(convert_to('erasure:' || k."kind" || ':' || f."form", 'UTF8')), 'hex')) AS "hashes"
  FROM (VALUES
    ('order', e."payload" -> 'properties' ->> 'order_id', false),
    ('order', CASE WHEN e."event_id" LIKE 'purchase\_%' THEN substr(e."event_id", 10) END, true),
    ('order', CASE WHEN e."payload" -> 'properties' ->> 'conversion_key' LIKE 'order:%' THEN substr(e."payload" -> 'properties' ->> 'conversion_key', 7) END, false),
    ('order', CASE WHEN e."event_name" = 'refund' AND e."payload" -> 'properties' ->> 'order_id' IS NULL AND e."payload" -> 'properties' ->> 'refund_id' IS NOT NULL
                   AND e."event_id" LIKE 'refund\_%' AND right(e."event_id", length(e."payload" -> 'properties' ->> 'refund_id') + 1) = '_' || (e."payload" -> 'properties' ->> 'refund_id')
                   AND length(e."event_id") > 8 + length(e."payload" -> 'properties' ->> 'refund_id')
                   THEN substr(e."event_id", 8, length(e."event_id") - 8 - length(e."payload" -> 'properties' ->> 'refund_id')) END, false),
    ('checkout', e."payload" -> 'properties' ->> 'checkout_id', false)
  ) AS k("kind", "value", "as_written")
  CROSS JOIN LATERAL (VALUES
    ("attribution_trim"(k."value")),
    (COALESCE((regexp_match("attribution_trim"(k."value"), '^gid://shopify/[A-Za-z]+/([^/?#]+)(?:[?#].*)?$', 'i'))[1], (regexp_match("attribution_trim"(k."value"), '^([0-9]+)[?#]'))[1])),
    (CASE WHEN k."as_written" THEN k."value" END)
  ) AS f("form")
  WHERE "attribution_trim"(f."form") <> ''
) s
CROSS JOIN LATERAL unnest(s."hashes") AS a("hash")
CROSS JOIN LATERAL unnest(s."hashes") AS b("hash")
WHERE a."hash" <> b."hash"
ON CONFLICT DO NOTHING;
--> statement-breakpoint
-- Links of a retained event from every form of its order and checkout to the hash of every person key that the stored event holds (its `person_keys`) and, for an alias, of the keys of its previous identity
-- (`aliasPreviousPersonKeys` in cdp/bridge.ts: `iid:` and `uid:` of the trimmed previous id, and `uid:` of its lower-case form when it is a UUID; the stored event keeps the previous id in its properties, not in
-- its person keys), as the step does for a new message: it links each order and checkout that a message names to every key that it names. The hash is the one of `erasureGuardsForKeys` (lifecycle.ts): the hash of
-- `erasure:` and the key, and for a `uid:` key that is a UUID also the hash of its lower-case form (`uid:` and `profile:`). A previous id that the live step reads as no id (a sentinel such as `anonymous`) is
-- linked here too, which can only hide more. Only the direction from the anchor to the key is written, as the step writes it. A stored event holds only the keys that its consent let it keep, so an event whose
-- consent removed the keys (or the ids of its order and checkout) writes none. The keys of the email and the phone in the stored traits are added too (`traits` and `properties.traits`, the two places that the
-- step reads): `em:` and the hash of the trimmed ASCII-lower-case email, `ph:` and the hash of the digits of a phone of seven digits or more. A group event holds them in its traits and in no person key.
INSERT INTO "attribution_links" ("workspace_id", "anchor_hash", "key_hash", "day")
SELECT DISTINCT e."workspace_id", a."hash", p."hash", e."day"
FROM (
  SELECT "workspace_id", ("received_at" AT TIME ZONE 'UTC')::date AS "day", "event_id", "event_name", "payload",
         "person_keys" || CASE WHEN "payload" ->> 'type' = 'alias' AND jsonb_typeof("payload" -> 'properties' -> 'previous_id') = 'string' AND btrim("payload" -> 'properties' ->> 'previous_id') <> ''
                               THEN ARRAY['iid:' || btrim("payload" -> 'properties' ->> 'previous_id'), 'uid:' || btrim("payload" -> 'properties' ->> 'previous_id')]
                               ELSE '{}'::text[] END
         || ARRAY(
              SELECT 'em:' || encode(sha256(convert_to(translate("attribution_trim"(t."email" #>> '{}'), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz'), 'UTF8')), 'hex')
              FROM (VALUES ("payload" -> 'traits' -> 'email'), ("payload" -> 'properties' -> 'traits' -> 'email')) AS t("email")
              WHERE jsonb_typeof(t."email") = 'string' AND "attribution_trim"(t."email" #>> '{}') <> '' AND (t."email" #>> '{}') !~ '[^\u0001-\u007f]'
              UNION ALL
              SELECT 'ph:' || encode(sha256(convert_to(regexp_replace(t."phone" #>> '{}', '[^0123456789]', '', 'g'), 'UTF8')), 'hex')
              FROM (VALUES ("payload" -> 'traits' -> 'phone'), ("payload" -> 'properties' -> 'traits' -> 'phone')) AS t("phone")
              WHERE (jsonb_typeof(t."phone") = 'string' OR (jsonb_typeof(t."phone") = 'number' AND (t."phone" #>> '{}') ~ '^[0-9]{1,15}$'))
                AND length(regexp_replace(t."phone" #>> '{}', '[^0123456789]', '', 'g')) >= 7
            ) AS "person_keys"
  FROM "events") e
CROSS JOIN LATERAL (
  SELECT array_agg(DISTINCT encode(sha256(convert_to('erasure:' || k."kind" || ':' || f."form", 'UTF8')), 'hex')) AS "hashes"
  FROM (VALUES
    ('order', e."payload" -> 'properties' ->> 'order_id', false),
    ('order', CASE WHEN e."event_id" LIKE 'purchase\_%' THEN substr(e."event_id", 10) END, true),
    ('order', CASE WHEN e."payload" -> 'properties' ->> 'conversion_key' LIKE 'order:%' THEN substr(e."payload" -> 'properties' ->> 'conversion_key', 7) END, false),
    ('order', CASE WHEN e."event_name" = 'refund' AND e."payload" -> 'properties' ->> 'order_id' IS NULL AND e."payload" -> 'properties' ->> 'refund_id' IS NOT NULL
                   AND e."event_id" LIKE 'refund\_%' AND right(e."event_id", length(e."payload" -> 'properties' ->> 'refund_id') + 1) = '_' || (e."payload" -> 'properties' ->> 'refund_id')
                   AND length(e."event_id") > 8 + length(e."payload" -> 'properties' ->> 'refund_id')
                   THEN substr(e."event_id", 8, length(e."event_id") - 8 - length(e."payload" -> 'properties' ->> 'refund_id')) END, false),
    ('checkout', e."payload" -> 'properties' ->> 'checkout_id', false)
  ) AS k("kind", "value", "as_written")
  CROSS JOIN LATERAL (VALUES
    ("attribution_trim"(k."value")),
    (COALESCE((regexp_match("attribution_trim"(k."value"), '^gid://shopify/[A-Za-z]+/([^/?#]+)(?:[?#].*)?$', 'i'))[1], (regexp_match("attribution_trim"(k."value"), '^([0-9]+)[?#]'))[1])),
    (CASE WHEN k."as_written" THEN k."value" END)
  ) AS f("form")
  WHERE "attribution_trim"(f."form") <> ''
) s
CROSS JOIN LATERAL unnest(s."hashes") AS a("hash")
CROSS JOIN LATERAL (
  SELECT encode(sha256(convert_to('erasure:' || x."key", 'UTF8')), 'hex') AS "hash"
  FROM (
    SELECT pk AS "key" FROM unnest(e."person_keys") AS pk
    UNION
    SELECT 'uid:' || lower(substring(pk from 5)) FROM unnest(e."person_keys") AS pk WHERE pk LIKE 'uid:%' AND substring(pk from 5) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    UNION
    SELECT 'profile:' || lower(substring(pk from 5)) FROM unnest(e."person_keys") AS pk WHERE pk LIKE 'uid:%' AND substring(pk from 5) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
  ) x
) p
ON CONFLICT DO NOTHING;
--> statement-breakpoint
DROP FUNCTION "attribution_trim"(text);
--> statement-breakpoint
-- Every hash that a set of roots reaches through links, the roots included. UNION ends a cycle. Only an anchor has links leading away from it, so a chain runs from anchor to anchor and ends at a key.
CREATE FUNCTION "attribution_reach"("ws" uuid, "roots" text[]) RETURNS TABLE ("hash" text) LANGUAGE sql STABLE AS $$
  WITH RECURSIVE reach(hash) AS (
    SELECT r FROM unnest("roots") AS r WHERE r IS NOT NULL
    UNION
    SELECT l.key_hash FROM attribution_links l JOIN reach ON l.workspace_id = "ws" AND l.anchor_hash = reach.hash
  )
  SELECT hash FROM reach
$$;
--> statement-breakpoint
-- The one read path. A fact is returned unless a refusal or an erasure tombstone covers a hash that it reaches (see below), or a closure covers its own order. A marketing refusal returns it at analytics, without click ids.
-- Each probe is an index lookup. A dated refusal covers an order of its own instant (`<=`): both times are kept in milliseconds, so a withdrawal that the sender dates a fraction of a millisecond after the
-- order is stored at the order's millisecond, and the order must not stay readable. This errs on the side of refusal and is exact for every two times that differ by a millisecond or more.
CREATE VIEW "order_attribution_readable" AS
SELECT a.workspace_id, a.order_id, a.visitor_id, a.touches,
       CASE WHEN x.no_marketing OR a.scope <> 'marketing' THEN '{}'::jsonb ELSE a.click_ids END AS click_ids,
       CASE WHEN x.no_marketing THEN 'analytics' ELSE a.scope END AS consent_scope,
       a.ordered_at, a.received_at
FROM order_attribution a
CROSS JOIN LATERAL (SELECT ARRAY(SELECT h.hash FROM attribution_reach(a.workspace_id, ARRAY[a.order_hash, a.checkout_hash]) h) || a.person_hashes || ARRAY[a.visitor_hash] AS hashes OFFSET 0) fx
CROSS JOIN LATERAL (
  SELECT COALESCE(bool_or(s.scope = 'analytics'), false) AS hidden, COALESCE(bool_or(s.scope = 'marketing'), false) AS no_marketing
  FROM (
    SELECT r.scope, r.covers_until FROM attribution_refusals r WHERE r.workspace_id = a.workspace_id AND r.kind = ANY (ARRAY['order', 'checkout', 'visitor']) AND r.subject_hash = ANY (fx.hashes)
    UNION ALL
    SELECT r.scope, r.covers_until FROM attribution_refusals r WHERE r.workspace_id = a.workspace_id AND r.kind = 'closed' AND r.subject_hash = a.order_hash
    UNION ALL
    SELECT 'analytics', 'infinity'::timestamptz FROM privacy_erasure_tombstones t WHERE t.workspace_id = a.workspace_id AND t.person_key_hash = ANY (fx.hashes)
  ) s
  WHERE a.ordered_at <= s.covers_until
) x
WHERE a.scope <> 'none' AND NOT x.hidden;
