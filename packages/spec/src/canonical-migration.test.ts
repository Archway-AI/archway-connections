import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  CANONICAL_MIGRATION_CONTRACT_VERSION,
  canonicalMessageId,
  parseCanonicalJsonArray,
  parseCanonicalJsonObject,
  parseCanonicalNdjsonLines,
  parseCanonicalNullableNumber,
  parseCanonicalTimestamp,
  validateCanonicalMigrationRecord,
  validateConnectionsCanonicalRecord,
} from "./canonical-migration.ts";

function makeCustomer(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "customer",
    source_system: "shopify",
    external_id: "cust_1001",
    source_updated_at: "2026-10-01 12:34:56+00",
    source_created_at: "2026-09-01T08:00:00Z",
    is_deleted: false,
    email: "maya@northwind.example",
    phone: "+15551234567",
    first_name: "Maya",
    last_name: "Lin",
    accepts_email_marketing: true,
    accepts_sms_marketing: false,
    orders_count: 3,
    total_spent_minor: 14500,
    currency: "USD",
    tags: "vip,repeat",
    default_address_json: JSON.stringify({ city: "Portland", country: "US" }),
    payload_json: { source_note: "warehouse" },
    ...overrides,
  };
}

function makeOrder(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "order",
    source_system: "shopify",
    external_id: "ord_9001",
    source_updated_at: "2026-10-02 15:00:00.123456+00",
    source_created_at: "2026-10-02T14:55:00Z",
    is_deleted: false,
    order_number: 1042,
    order_name: "#1042",
    customer_external_id: "cust_1001",
    email: "maya@northwind.example",
    currency: "USD",
    subtotal_minor: 12000,
    tax_minor: 1000,
    shipping_minor: 500,
    discount_minor: 1500,
    total_minor: 12000,
    financial_status: "paid",
    fulfillment_status: "fulfilled",
    cancelled_at: null,
    closed_at: "2026-10-03 09:00:00+00:00",
    tags: "express",
    note: null,
    payload_json: JSON.stringify({ gateway: "shopify_payments" }),
    ...overrides,
  };
}

function makeEvent(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
    entity_type: "event",
    source_system: "klaviyo",
    external_id: "evt_01J9XYZ",
    source_updated_at: "2026-10-05 18:22:10+00",
    source_created_at: "2026-10-05 18:22:10+00",
    is_deleted: false,
    event_name: "Opened Email",
    metric_external_id: "met_open_1",
    person_external_id: "klav_person_7",
    campaign_external_id: "camp_fall_26",
    flow_external_id: null,
    flow_message_external_id: null,
    occurred_at: "2026-10-05 18:22:09+00",
    value_amount: "42.50",
    properties_json: JSON.stringify({ subject: "Autumn Release" }),
    ...overrides,
  };
}

describe("archway.migration.v1 canonical schema validator", () => {
  it("parses BigQuery, PostgreSQL, DuckDB, and ISO-8601 UTC timestamps with exact microsecond ordering", () => {
    const t1 = parseCanonicalTimestamp("2026-10-01 12:34:56+00");
    const t2 = parseCanonicalTimestamp("2026-10-01T12:34:56Z");
    const t3 = parseCanonicalTimestamp("2026-10-01 12:34:56.000001+00");
    const t4 = parseCanonicalTimestamp("2026-10-01 07:34:56-05:00");
    const t5 = parseCanonicalTimestamp("2026-10-01 12:34:56");
    const t6 = parseCanonicalTimestamp("2026-10-01 14:34:56+0200");
    assert.ok(t1 && t2 && t3 && t4 && t5 && t6);
    assert.equal(t1.epochUs, t2.epochUs);
    assert.equal(t1.epochUs, t4.epochUs);
    assert.equal(t1.epochUs, t5.epochUs);
    assert.equal(t1.epochUs, t6.epochUs);
    assert.equal(t3.epochUs, t1.epochUs + 1n);
    assert.equal(t3.iso, "2026-10-01T12:34:56.000001Z");

    for (const bad of [
      "",
      "2026-02-30T12:00:00Z",
      "2026-13-01T12:00:00Z",
      "2026-10-01T25:00:00Z",
      "2026-10-01 12:34:56+25:00",
      "not-a-timestamp",
      "2026-10-01",
    ]) {
      assert.equal(parseCanonicalTimestamp(bad), null, `expected invalid timestamp: ${bad}`);
    }
  });

  it("validates all 6 archway.migration.v1 entity types and exact source_system pairings", () => {
    assert.equal(validateCanonicalMigrationRecord(makeCustomer({ source_system: "shopify" })).ok, true);
    assert.equal(validateCanonicalMigrationRecord(makeCustomer({ source_system: "klaviyo" })).ok, true);
    assert.equal(validateCanonicalMigrationRecord(makeOrder()).ok, true);
    assert.equal(validateCanonicalMigrationRecord(makeEvent()).ok, true);

    const sub = {
      contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
      entity_type: "subscription",
      source_system: "recharge",
      external_id: "sub_1",
      source_updated_at: "2026-10-01T00:00:00Z",
      source_created_at: "2026-09-01T00:00:00Z",
      is_deleted: false,
      customer_external_id: "cust_1",
      address_external_id: "addr_1",
      email: "maya@northwind.example",
      status: "active",
      sku: "ROAST-12OZ",
      product_title: "House Blend",
      variant_title: "Whole Bean",
      quantity: 1,
      price_minor: 1800,
      currency: "USD",
      charge_interval_frequency: 30,
      order_interval_unit: "day",
      next_charge_scheduled_at: "2026-11-01T00:00:00Z",
      cancelled_at: null,
      cancellation_reason: null,
      payload_json: null,
    };
    assert.equal(validateCanonicalMigrationRecord(sub).ok, true);
    const subForConn = validateConnectionsCanonicalRecord(sub);
    assert.equal(subForConn.ok, false);
    if (!subForConn.ok) assert.match(subForConn.message, /unsupported entity_type 'subscription'/);

    const ticket = {
      contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
      entity_type: "ticket",
      source_system: "gorgias",
      external_id: "tkt_1",
      source_updated_at: null,
      source_created_at: "2026-10-01T00:00:00Z",
      is_deleted: false,
      customer_external_id: "cust_1",
      customer_email: "maya@northwind.example",
      subject: "Shipping status",
      channel: "email",
      status: "open",
      priority: "normal",
      assignee_email: null,
      tags_json: JSON.stringify(["shipping"]),
      closed_at: null,
      last_message_at: "2026-10-01T01:00:00Z",
      payload_json: {},
    };
    assert.equal(validateCanonicalMigrationRecord(ticket).ok, true);
    assert.equal(validateConnectionsCanonicalRecord(ticket).ok, false);

    const review = {
      contract_version: CANONICAL_MIGRATION_CONTRACT_VERSION,
      entity_type: "review",
      source_system: "okendo",
      external_id: "rev_1",
      source_updated_at: "2026-10-01T00:00:00Z",
      source_created_at: "2026-10-01T00:00:00Z",
      is_deleted: false,
      product_external_id: "prod_1",
      product_name: "House Blend",
      reviewer_display_name: "Maya L.",
      reviewer_email: "maya@northwind.example",
      rating: 5,
      title: "Great coffee",
      body: "Rich flavor",
      status: "published",
      sentiment: "positive",
      verified_buyer: true,
      tags_json: ["featured"],
      payload_json: null,
    };
    assert.equal(validateCanonicalMigrationRecord(review).ok, true);
    assert.equal(validateConnectionsCanonicalRecord(review).ok, false);
  });

  it("enforces additionalProperties: false, required fields, exact pairings, and field type validators (including nullableJsonObject rejecting arrays)", () => {
    // Wrong contract_version
    assert.equal(validateCanonicalMigrationRecord(makeOrder({ contract_version: "archway.migration.v2" })).ok, false);
    // Mismatched entity_type + source_system
    assert.equal(validateCanonicalMigrationRecord(makeOrder({ source_system: "klaviyo" })).ok, false);
    assert.equal(validateCanonicalMigrationRecord(makeEvent({ source_system: "shopify" })).ok, false);
    assert.equal(validateCanonicalMigrationRecord(makeCustomer({ source_system: "recharge" })).ok, false);
    // Extra property (additionalProperties: false)
    assert.equal(validateCanonicalMigrationRecord(makeCustomer({ unexpected_extra: "nope" })).ok, false);
    // Missing required field
    const missingEmail = makeCustomer();
    delete missingEmail.email;
    assert.equal(validateCanonicalMigrationRecord(missingEmail).ok, false);
    // Empty external_id
    assert.equal(validateCanonicalMigrationRecord(makeCustomer({ external_id: "" })).ok, false);
    // Non-boolean is_deleted
    assert.equal(validateCanonicalMigrationRecord(makeCustomer({ is_deleted: "false" })).ok, false);
    // nullableInteger rejects floats & numeric strings
    assert.equal(validateCanonicalMigrationRecord(makeOrder({ total_minor: 12.5 })).ok, false);
    assert.equal(validateCanonicalMigrationRecord(makeOrder({ total_minor: "1200" })).ok, false);
    // nullableNumber accepts finite numbers, decimal strings, and null; rejects non-numeric strings
    assert.equal(parseCanonicalNullableNumber(19.99).ok, true);
    assert.equal(parseCanonicalNullableNumber("19.99").ok, true);
    assert.equal(parseCanonicalNullableNumber(null).ok, true);
    assert.equal(parseCanonicalNullableNumber("not-a-number").ok, false);
    assert.equal(validateCanonicalMigrationRecord(makeEvent({ value_amount: "not-a-number" })).ok, false);
    // nullableJsonObject rejects arrays and JSON-encoded array strings
    assert.equal(parseCanonicalJsonObject([]).ok, false);
    assert.equal(parseCanonicalJsonObject("[1, 2]").ok, false);
    assert.equal(parseCanonicalJsonObject("{bad json").ok, false);
    assert.equal(parseCanonicalJsonObject({ a: 1 }).ok, true);
    assert.equal(parseCanonicalJsonObject('{"a":1}').ok, true);
    assert.equal(validateCanonicalMigrationRecord(makeCustomer({ default_address_json: [] })).ok, false);
    assert.equal(validateCanonicalMigrationRecord(makeEvent({ properties_json: "[]" })).ok, false);
    // nullableJsonArray rejects plain objects
    assert.equal(parseCanonicalJsonArray({}).ok, false);
    assert.equal(parseCanonicalJsonArray("{}").ok, false);
    assert.equal(parseCanonicalJsonArray(["a"]).ok, true);
    assert.equal(parseCanonicalJsonArray('["a"]').ok, true);
  });

  it("never leaks PII in validation or NDJSON parse error messages", () => {
    const secretEmail = "private.shopper@cedarbay.example";
    const bad = validateCanonicalMigrationRecord(
      makeCustomer({ email: secretEmail, orders_count: "not-an-int", source_updated_at: `bad-${secretEmail}` }),
    );
    assert.equal(bad.ok, false);
    if (!bad.ok) {
      assert.ok(!bad.message.includes(secretEmail));
    }

    const lines = parseCanonicalNdjsonLines(`{"email":"${secretEmail}", broken\n\n${JSON.stringify(makeEvent())}\n`);
    assert.equal(lines.length, 2);
    assert.equal(lines[0]?.ok, false);
    assert.equal(lines[0]?.line, 1);
    assert.equal(lines[0]?.index, 0);
    if (lines[0] && !lines[0].ok) {
      assert.ok(!lines[0].message.includes(secretEmail));
    }
    assert.equal(lines[1]?.ok, true);
    assert.equal(lines[1]?.line, 3);
    assert.equal(lines[1]?.index, 1);
  });

  it("builds deterministic canonical message IDs", () => {
    assert.equal(
      canonicalMessageId({ source_system: "klaviyo", entity_type: "event", external_id: "evt_42" }),
      "canonical:klaviyo:event:evt_42",
    );
    assert.equal(
      canonicalMessageId({ source_system: "shopify", entity_type: "order", external_id: "5001" }),
      "canonical:shopify:order:5001",
    );
    assert.equal(
      canonicalMessageId({ source_system: "shopify", entity_type: "customer", external_id: "7001" }),
      "canonical:shopify:customer:7001",
    );
  });
});
