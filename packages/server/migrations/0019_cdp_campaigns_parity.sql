-- CDP parity with archway-campaigns. Applied by runCdpMigrations after 0014_cdp_lists.sql.
-- 0018 is left free for the core PG18 RLS migration.
-- Each section belongs to one workstream. Keep DDL idempotent (IF NOT EXISTS / DROP ... IF EXISTS).

-- ===== Section: consent, endpoints and profiles =====
-- (no DDL yet)



-- ===== Section: catalog and custom objects =====
-- Product catalog. A product's price_minor is its lowest active variant price, kept by the upsert route.
-- commerce_products is the table behind the default Data Graph's "catalog" model (product_id, title, price_minor).
CREATE TABLE IF NOT EXISTS commerce_products (
  workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  product_id   TEXT NOT NULL CHECK (length(product_id) BETWEEN 1 AND 256),
  title        TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 500),
  description  TEXT CHECK (length(description) BETWEEN 1 AND 10000),
  status       TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'draft', 'archived')),
  vendor       TEXT CHECK (length(vendor) BETWEEN 1 AND 200),
  categories   JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(categories) = 'array'),
  image_url    TEXT CHECK (length(image_url) BETWEEN 1 AND 2048),
  product_url  TEXT CHECK (length(product_url) BETWEEN 1 AND 2048),
  price_minor  BIGINT CHECK (price_minor >= 0),
  currency     TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, product_id)
);

-- inventory_qty NULL means inventory is not tracked; a negative value is an oversold variant.
CREATE TABLE IF NOT EXISTS commerce_product_variants (
  workspace_id     UUID NOT NULL,
  variant_id       TEXT NOT NULL CHECK (length(variant_id) BETWEEN 1 AND 256),
  product_id       TEXT NOT NULL,
  sku              TEXT CHECK (length(sku) BETWEEN 1 AND 256),
  title            TEXT NOT NULL CHECK (length(title) BETWEEN 1 AND 500),
  status           TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'draft', 'archived')),
  price_minor      BIGINT NOT NULL CHECK (price_minor >= 0),
  compare_at_minor BIGINT CHECK (compare_at_minor >= 0),
  currency         TEXT NOT NULL CHECK (currency ~ '^[A-Z]{3}$'),
  inventory_qty    INTEGER,
  image_url        TEXT CHECK (length(image_url) BETWEEN 1 AND 2048),
  product_url      TEXT CHECK (length(product_url) BETWEEN 1 AND 2048),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, variant_id),
  FOREIGN KEY (workspace_id, product_id) REFERENCES commerce_products (workspace_id, product_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS commerce_product_variants_product_ix
  ON commerce_product_variants (workspace_id, product_id);
CREATE INDEX IF NOT EXISTS commerce_product_variants_sku_ix
  ON commerce_product_variants (workspace_id, sku) WHERE sku IS NOT NULL;

-- Merchant custom objects. fields maps a field name to {"type": string|number|integer|boolean|date|datetime, "required": bool};
-- the records route checks attributes against it and stores a date as YYYY-MM-DD and a datetime as a UTC ISO timestamp.
CREATE TABLE IF NOT EXISTS cdp_custom_object_types (
  workspace_id   UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  object_type_id UUID NOT NULL DEFAULT uuidv7(),
  slug           TEXT NOT NULL CHECK (slug ~ '^[a-z][a-z0-9_]{0,62}$'),
  name           TEXT NOT NULL CHECK (name = btrim(name) AND length(name) BETWEEN 1 AND 200),
  fields         JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(fields) = 'object'),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, object_type_id),
  UNIQUE (workspace_id, slug)
);

-- A record linked to a profile is deleted with it (erasure), and moves to the survivor on merge (idr.ts moveMemberships).
CREATE TABLE IF NOT EXISTS cdp_custom_object_records (
  workspace_id   UUID NOT NULL,
  object_type_id UUID NOT NULL,
  record_id      TEXT NOT NULL CHECK (length(record_id) BETWEEN 1 AND 256),
  profile_id     UUID,
  attributes     JSONB NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(attributes) = 'object'),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (workspace_id, object_type_id, record_id),
  FOREIGN KEY (workspace_id, object_type_id) REFERENCES cdp_custom_object_types (workspace_id, object_type_id) ON DELETE CASCADE,
  FOREIGN KEY (workspace_id, profile_id) REFERENCES cdp_profiles (workspace_id, profile_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS cdp_custom_object_records_profile_ix
  ON cdp_custom_object_records (workspace_id, profile_id, object_type_id) WHERE profile_id IS NOT NULL;



-- ===== Section: journey runtime =====
-- (no DDL yet)



-- ===== End =====
SELECT 1;
