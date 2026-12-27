import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  checkRecordAttributes, incompatibleFieldChanges, MAX_OBJECT_FIELDS, MAX_RECORDS_PER_REQUEST, ObjectRecordsRequestSchema, ObjectTypeRequestSchema,
} from "../src/cdp/custom-object-model.ts";
import type { ObjectFields } from "../src/cdp/custom-object-model.ts";

const PETS: ObjectFields = {
  species: { type: "string", required: true },
  age: { type: "integer", required: false },
  weight_kg: { type: "number", required: false },
  vaccinated: { type: "boolean", required: false },
  birthday: { type: "date", required: false },
  adopted_at: { type: "datetime", required: false },
};

describe("custom object types", () => {
  it("accepts typed fields and defaults required to false", () => {
    const parsed = ObjectTypeRequestSchema.parse({ slug: "pets", name: " Pets ", fields: { birthday: { type: "date" } } });
    assert.equal(parsed.name, "Pets");
    assert.deepEqual(parsed.fields, { birthday: { type: "date", required: false } });
  });

  it("rejects bad slugs, field names, field types and too many fields", () => {
    const tooMany = Object.fromEntries(Array.from({ length: MAX_OBJECT_FIELDS + 1 }, (_, i) => [`f${i}`, { type: "string" }]));
    for (const body of [
      { slug: "Pets", name: "Pets", fields: {} },
      { slug: "1pets", name: "Pets", fields: {} },
      { slug: "pets", name: " ", fields: {} },
      { slug: "pets", name: "Pets", fields: { "Bad-Name": { type: "string" } } },
      { slug: "pets", name: "Pets", fields: { a: { type: "json" } } },
      { slug: "pets", name: "Pets", fields: { a: { type: "string", indexed: true } } },
      { slug: "pets", name: "Pets", fields: tooMany },
      { slug: "pets", name: "Pets", fields: {}, extra: 1 },
    ]) assert.equal(ObjectTypeRequestSchema.safeParse(body).success, false, JSON.stringify(body).slice(0, 80));
  });

  it("names the field changes that stored records could violate", () => {
    assert.deepEqual(incompatibleFieldChanges(PETS, { ...PETS, nickname: { type: "string", required: false } }), []);
    assert.deepEqual(incompatibleFieldChanges(PETS, { species: PETS.species! }), []);
    assert.deepEqual(incompatibleFieldChanges(PETS, { ...PETS, age: { type: "number", required: false }, vaccinated: { type: "boolean", required: true } }), [
      "age changes type from integer to number", "vaccinated becomes required",
    ]);
    assert.deepEqual(incompatibleFieldChanges(PETS, { ...PETS, chip: { type: "string", required: true } }), ["chip becomes required"]);
  });
});

describe("custom object records", () => {
  it("takes one record or a batch, and rejects duplicate ids and oversized batches", () => {
    assert.deepEqual(ObjectRecordsRequestSchema.parse({ record_id: "r1", attributes: { species: "cat" } }), [{ record_id: "r1", attributes: { species: "cat" } }]);
    assert.equal(ObjectRecordsRequestSchema.parse({ records: [{ record_id: "r1" }, { record_id: "r2" }] }).length, 2);
    for (const body of [
      { records: [{ record_id: "r1" }, { record_id: "r1" }] },
      { records: [] },
      { records: Array.from({ length: MAX_RECORDS_PER_REQUEST + 1 }, (_, i) => ({ record_id: `r${i}` })) },
      { record_id: "r1", profile_id: "not-a-uuid" },
      { record_id: "", attributes: {} },
      { record_id: "r1", extra: 1 },
      { records: [{ record_id: "r1" }], record_id: "r2" },
    ]) assert.equal(ObjectRecordsRequestSchema.safeParse(body).success, false, JSON.stringify(body).slice(0, 80));
  });

  it("normalizes dates and datetimes and keeps other values as sent", () => {
    const checked = checkRecordAttributes(PETS, {
      species: "cat", age: 3, weight_kg: 4.5, vaccinated: true, birthday: "2020-02-29", adopted_at: "2021-06-01T09:30:00+02:00",
    });
    assert.deepEqual(checked, {
      ok: true,
      attributes: { species: "cat", age: 3, weight_kg: 4.5, vaccinated: true, birthday: "2020-02-29", adopted_at: "2021-06-01T07:30:00.000Z" },
    });
  });

  it("lists every unknown field, wrong type and missing required field", () => {
    const checked = checkRecordAttributes(PETS, {
      age: 2.5, weight_kg: Number.NaN, vaccinated: "yes", birthday: "2021-02-29", adopted_at: "2021-06-01", colour: "red",
      ...JSON.parse('{"__proto__": {"species": "cat"}}') as Record<string, unknown>,
    });
    assert.equal(checked.ok, false);
    assert.deepEqual(!checked.ok && [...checked.issues].sort(), [
      "__proto__ is not a field of this type", "adopted_at must be a datetime", "age must be a integer", "birthday must be a date",
      "colour is not a field of this type", "species is required", "vaccinated must be a boolean", "weight_kg must be a number",
    ]);
    for (const value of ["2021-13-01", "0000-01-01", "21-01-01", "2021-01-01T00:00:00"]) {
      assert.equal(checkRecordAttributes({ d: { type: "date", required: false }, t: { type: "datetime", required: false } }, { d: value, t: value }).ok, false, value);
    }
    assert.equal(checkRecordAttributes({ s: { type: "string", required: false } }, { s: "x".repeat(4097) }).ok, false);
  });
});
