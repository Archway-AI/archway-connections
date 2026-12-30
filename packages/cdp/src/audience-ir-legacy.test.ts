// Pins the compiled SQL of AudienceIR that predates the campaigns-parity extension. The digests were recorded at
// commit e8f7865, before the extension. A changed digest means old saved audiences would now select different rows.
// The Postgres `default/consent/*` digests were re-recorded on purpose: an email/sms/push consent node now keeps an explicit
// opt-in through a web cookie withdrawal (the rule recipient lookup already applies). The analytics consent node is unchanged.
// The Postgres ungoverned scalar JSON digests (`default/*` excluding `exists`/`not_exists`/`profile_id`/`consent`/`sequence`/`audience_*`) were also
// re-recorded on purpose: scalar JSON filters now guard `jsonb_typeof(...) NOT IN ('object','array')` so nested PII objects cannot match scalar filters.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { it } from "node:test";
import { ClickHouseWarehouseDriver, PostgresWarehouseDriver } from "./audience-ir.ts";
import type { AudienceCondition, AudienceIR, CompileAudienceOptions } from "./audience-ir.ts";
import { DataGraphSchema } from "./data-graph.ts";
import { DEFAULT_COMMERCE_SCHEMA_GRAPH } from "./privacy-firewall.ts";
import type { SchemaGraph } from "./privacy-firewall.ts";

const WS = "0190a000-0000-7000-8000-000000000001";
const NOW = "2026-12-20T12:00:00.000Z";
const PID = "0190a000-0000-7000-8000-0000000000aa";

const field = (name: string, valueType: string, uses = ["segmentation", "personalization"]) =>
  ({ name, valueType, sensitivity: "public", allowed_uses: uses });
const GOVERNED: SchemaGraph = DataGraphSchema.parse({
  parentModel: "person",
  models: {
    person: {
      name: "person", kind: "parent", tableName: "cdp_profiles", primaryKey: "profile_id",
      columns: {
        profile_id: field("profile_id", "uuid"), nickname: field("nickname", "string"),
        score: field("score", "number"), vip: field("vip", "boolean"), seen_at: field("seen_at", "timestamp"),
      },
      relations: [{ name: "orders", targetModel: "orders", foreignKey: "profile_id", parentKey: "profile_id", cardinality: "1:N" }],
    },
    orders: {
      name: "orders", kind: "related", tableName: "commerce_orders", primaryKey: "order_id",
      columns: { order_id: field("order_id", "string"), profile_id: field("profile_id", "uuid"), total_minor: field("total_minor", "integer") },
    },
    events: {
      name: "events", kind: "event", tableName: "cdp_events", primaryKey: "event_id",
      columns: {
        event_id: field("event_id", "string"), profile_id: field("profile_id", "uuid"), event_name: field("event_name", "string"),
        effective_at: field("effective_at", "timestamp"), properties: field("properties", "jsonb"),
      },
    },
  },
  traits: { vip_score: field("vip_score", "number") },
  eventProperties: { value_minor: field("value_minor", "integer"), category: field("category", "string") },
});

const ir = (root: AudienceCondition, parentModel = "customers"): AudienceIR => ({ version: "audience-ir/1", workspaceId: WS, parentModel, root });
const prop = (property: string, op: string, value?: unknown) => ({ kind: "property", property, op, value }) as AudienceCondition;

const LEGACY_OPS: [string, unknown][] = [
  ["eq", "US"], ["neq", "US"], ["gt", "M"], ["gte", "M"], ["lt", "M"], ["lte", "M"], ["in", ["US", "CA"]],
  ["not_in", ["US", "CA"]], ["contains", "5%_off"], ["exists", undefined], ["not_exists", undefined],
];
const event: AudienceCondition = {
  kind: "event", eventName: "purchase", quantifier: { op: ">=", value: 2 }, window: { kind: "last_days", days: 30 },
  propertyFilters: [{ key: "value_minor", op: "gte", value: 1000 }, { key: "category", op: "in", value: ["a", "b"] }, { key: "coupon", op: "contains", value: "50%_off" }],
};
const corpus: Record<string, AudienceIR> = {
  ...Object.fromEntries(LEGACY_OPS.map(([op, value]) => [`country_${op}`, ir(prop("country", op, value))])),
  orders_count_gt: ir(prop("orders_count", "gt", 3)),
  profile_id_eq: ir(prop("profile_id", "eq", PID)),
  trait_number: ir({ kind: "trait", trait: "vip_score", op: "gte", value: 5 }),
  trait_boolean: ir({ kind: "trait", trait: "email_subscribed", op: "eq", value: true }),
  relation: ir({ kind: "relation", relation: "orders", quantifier: { op: "at_least", count: 2 }, where: prop("status", "eq", "paid") }),
  event_last_days: ir(event),
  event_between: ir({ ...event, window: { kind: "between", startIso: "2026-01-01T00:00:00Z", endIso: "2026-06-01T00:00:00Z" } } as AudienceCondition),
  event_all_time: ir({ kind: "event", eventName: "page_view", quantifier: { op: "=", value: 0 }, window: { kind: "all_time" } }),
  event_clamped: ir({ kind: "event", eventName: "page_view", quantifier: { op: "<", value: 3 }, window: { kind: "last_days", days: 200 } }),
  sequence: ir({
    kind: "completed_sequence", conversionWindowSec: 86_400, window: { kind: "last_days", days: 14 },
    steps: [{ eventName: "product_viewed" }, { eventName: "cart_viewed", negated: true }, { eventName: "purchase" }],
  }),
  audience_ref: ir({ kind: "audience_ref", audienceId: "0190a000-0000-7000-8000-0000000000bb", member: true }),
  audience_not_ref: ir({ kind: "audience_ref", audienceId: "0190a000-0000-7000-8000-0000000000bb", member: false }),
  consent: ir({ kind: "consent", channel: "email", purpose: "marketing", status: "subscribed" }),
  consent_analytics: ir({ kind: "consent", channel: "analytics", status: "subscribed" }),
  group: ir({
    kind: "group", op: "or", negated: true,
    children: [prop("country", "eq", "US"), { kind: "group", op: "and", children: [prop("tier", "in", ["gold"]), event] }],
  }),
};
const governedCorpus: Record<string, AudienceIR> = {
  governed_string: ir(prop("nickname", "contains", "ada"), "person"),
  governed_number: ir(prop("score", "gt", 1.5), "person"),
  governed_boolean: ir(prop("vip", "eq", true), "person"),
  governed_timestamp: ir(prop("seen_at", "gte", "2026-01-01T00:00:00Z"), "person"),
  governed_trait: ir({ kind: "trait", trait: "vip_score", op: "lt", value: 9 }, "person"),
  governed_relation: ir({ kind: "relation", relation: "orders", quantifier: { op: "exactly", count: 1 }, where: prop("total_minor", "gte", 100) }, "person"),
  governed_event: ir({ ...event, propertyFilters: event.kind === "event" ? event.propertyFilters?.slice(0, 2) : [] } as AudienceCondition, "person"),
};
const OPTIONS: Record<string, CompileAudienceOptions> = {
  plain: { nowIso: NOW },
  serving: {
    nowIso: NOW, context: "internal_personalization", reconcileConsentWithdrawals: true, audienceMemberships: "published",
    excludeAudienceIds: ["0190a000-0000-7000-8000-0000000000cc"], holdout: { pct: 10, salt: "s", arm: "treatment" },
    aliases: { eventAliases: { purchase: ["order_completed"] } }, omitOrderBy: true,
  },
  point: { nowIso: NOW, targetProfileId: PID, reconcileConsentWithdrawals: true },
};

function digest(compile: () => unknown): string {
  let out: unknown;
  try {
    out = compile();
  } catch (err) {
    out = { error: err instanceof Error ? err.message : String(err) };
  }
  return createHash("sha256").update(JSON.stringify(out)).digest("hex").slice(0, 16);
}

function digests(): Record<string, string> {
  const pg = new PostgresWarehouseDriver();
  const ch = new ClickHouseWarehouseDriver();
  const out: Record<string, string> = {};
  for (const [graphName, graph, cases] of [["default", DEFAULT_COMMERCE_SCHEMA_GRAPH, corpus], ["governed", GOVERNED, governedCorpus]] as const) {
    for (const [name, audience] of Object.entries(cases)) {
      for (const [optionName, options] of Object.entries(OPTIONS)) {
        const pick = ({ sql, params }: { sql: string; params: readonly unknown[] }) => ({ sql, params });
        out[`${graphName}/${name}/${optionName}/pg`] = digest(() => pick(pg.compileAudience(audience, graph, options)));
        out[`${graphName}/${name}/${optionName}/ch`] = digest(() => pick(ch.compileAudience(audience, graph, options)));
      }
      out[`${graphName}/${name}/explain`] = digest(() => pg.compileAudienceExplain(audience, graph, PID, { nowIso: NOW, reconcileConsentWithdrawals: true }));
    }
  }
  return out;
}

const GOLDEN: Record<string, string> = {
  "default/country_eq/plain/pg": "8333cf01cd7841bb",
  "default/country_eq/plain/ch": "426d60365509feb9",
  "default/country_eq/serving/pg": "cb1fa921c0e06d3a",
  "default/country_eq/serving/ch": "460627c945dc2ca7",
  "default/country_eq/point/pg": "bfd2c851f5523e8e",
  "default/country_eq/point/ch": "426d60365509feb9",
  "default/country_eq/explain": "81ae0d3276e6e7bb",
  "default/country_neq/plain/pg": "a07601b52b9fc89b",
  "default/country_neq/plain/ch": "75f83b8818b0b850",
  "default/country_neq/serving/pg": "043ef90de6b7cdb7",
  "default/country_neq/serving/ch": "460627c945dc2ca7",
  "default/country_neq/point/pg": "374d7f0aeaefa640",
  "default/country_neq/point/ch": "75f83b8818b0b850",
  "default/country_neq/explain": "d38b520ab976006d",
  "default/country_gt/plain/pg": "18efa77da70c7426",
  "default/country_gt/plain/ch": "b119ba59f59bcbfa",
  "default/country_gt/serving/pg": "1f7b6654095db461",
  "default/country_gt/serving/ch": "460627c945dc2ca7",
  "default/country_gt/point/pg": "ef23c0cc383552b0",
  "default/country_gt/point/ch": "b119ba59f59bcbfa",
  "default/country_gt/explain": "7a9afa313d2e5dde",
  "default/country_gte/plain/pg": "2d4072dbaffd1830",
  "default/country_gte/plain/ch": "3523fe9cd9011fe6",
  "default/country_gte/serving/pg": "bdff628bcd3052a3",
  "default/country_gte/serving/ch": "460627c945dc2ca7",
  "default/country_gte/point/pg": "f508f145a6b83f68",
  "default/country_gte/point/ch": "3523fe9cd9011fe6",
  "default/country_gte/explain": "4d3bbbff5d4138ab",
  "default/country_lt/plain/pg": "3670a4aa0fd6059b",
  "default/country_lt/plain/ch": "76e058ecebdf97e0",
  "default/country_lt/serving/pg": "07196c2bb83a193b",
  "default/country_lt/serving/ch": "460627c945dc2ca7",
  "default/country_lt/point/pg": "f472a8698bcd238a",
  "default/country_lt/point/ch": "76e058ecebdf97e0",
  "default/country_lt/explain": "28d8ac6f841ca8fa",
  "default/country_lte/plain/pg": "7473560dfacf8a34",
  "default/country_lte/plain/ch": "95dad46d715f9665",
  "default/country_lte/serving/pg": "e7a19e00b440bd04",
  "default/country_lte/serving/ch": "460627c945dc2ca7",
  "default/country_lte/point/pg": "c29f99584743905f",
  "default/country_lte/point/ch": "95dad46d715f9665",
  "default/country_lte/explain": "dff0c2f85165fc36",
  "default/country_in/plain/pg": "bfabdde9b001108c",
  "default/country_in/plain/ch": "5dcec2d95da86f9d",
  "default/country_in/serving/pg": "0897c2844efaa6f3",
  "default/country_in/serving/ch": "460627c945dc2ca7",
  "default/country_in/point/pg": "01299a74d02746b3",
  "default/country_in/point/ch": "5dcec2d95da86f9d",
  "default/country_in/explain": "023a70e21201c067",
  "default/country_not_in/plain/pg": "ae54c353502b974a",
  "default/country_not_in/plain/ch": "657e1befcb2dbf2b",
  "default/country_not_in/serving/pg": "d78e0ee25632cc8c",
  "default/country_not_in/serving/ch": "460627c945dc2ca7",
  "default/country_not_in/point/pg": "451c5bd0c62b8ef3",
  "default/country_not_in/point/ch": "657e1befcb2dbf2b",
  "default/country_not_in/explain": "eb64ed8642a237ce",
  "default/country_contains/plain/pg": "010ba4cd2178cb46",
  "default/country_contains/plain/ch": "1d388e0f3f948f1d",
  "default/country_contains/serving/pg": "1ae382be5fa69dc7",
  "default/country_contains/serving/ch": "460627c945dc2ca7",
  "default/country_contains/point/pg": "f1db7e0afa2e7c23",
  "default/country_contains/point/ch": "1d388e0f3f948f1d",
  "default/country_contains/explain": "d8f7a51a468b508c",
  "default/country_exists/plain/pg": "a9c2237d6f51f7f4",
  "default/country_exists/plain/ch": "88dda553f39a3df3",
  "default/country_exists/serving/pg": "82ac4dfb5c5479c7",
  "default/country_exists/serving/ch": "460627c945dc2ca7",
  "default/country_exists/point/pg": "10110516f47c2dfe",
  "default/country_exists/point/ch": "88dda553f39a3df3",
  "default/country_exists/explain": "2856557c386e3972",
  "default/country_not_exists/plain/pg": "b69129c4864f6958",
  "default/country_not_exists/plain/ch": "7b116bc751642069",
  "default/country_not_exists/serving/pg": "4e02b65fb5350008",
  "default/country_not_exists/serving/ch": "460627c945dc2ca7",
  "default/country_not_exists/point/pg": "61012fe0eeab05c1",
  "default/country_not_exists/point/ch": "7b116bc751642069",
  "default/country_not_exists/explain": "fe64e32dd1967101",
  "default/orders_count_gt/plain/pg": "9f2f8b86900bfd3d",
  "default/orders_count_gt/plain/ch": "927843ca6b4a6944",
  "default/orders_count_gt/serving/pg": "807dfd59439f8d7b",
  "default/orders_count_gt/serving/ch": "460627c945dc2ca7",
  "default/orders_count_gt/point/pg": "1bc5508a24807003",
  "default/orders_count_gt/point/ch": "927843ca6b4a6944",
  "default/orders_count_gt/explain": "8c0db247d698cf98",
  "default/profile_id_eq/plain/pg": "5f6c75c1903c5190",
  "default/profile_id_eq/plain/ch": "a0572274673f418d",
  "default/profile_id_eq/serving/pg": "c55dfe21557bb1ac",
  "default/profile_id_eq/serving/ch": "460627c945dc2ca7",
  "default/profile_id_eq/point/pg": "e09c51c242570bd2",
  "default/profile_id_eq/point/ch": "a0572274673f418d",
  "default/profile_id_eq/explain": "2ed33f194611ac52",
  "default/trait_number/plain/pg": "e71a2289c03d354f",
  "default/trait_number/plain/ch": "dd34db67503861e3",
  "default/trait_number/serving/pg": "d032e00b810d5822",
  "default/trait_number/serving/ch": "460627c945dc2ca7",
  "default/trait_number/point/pg": "47b8bb6957eabb4b",
  "default/trait_number/point/ch": "dd34db67503861e3",
  "default/trait_number/explain": "3bd6f30b62d17df7",
  "default/trait_boolean/plain/pg": "3987b4e2ce4e6db7",
  "default/trait_boolean/plain/ch": "266c5fda8b174c41",
  "default/trait_boolean/serving/pg": "75a1a458465e65f2",
  "default/trait_boolean/serving/ch": "460627c945dc2ca7",
  "default/trait_boolean/point/pg": "199c75d3262cf311",
  "default/trait_boolean/point/ch": "266c5fda8b174c41",
  "default/trait_boolean/explain": "346449f01ac40ded",
  "default/relation/plain/pg": "f0a94e83baa9f492",
  "default/relation/plain/ch": "5dedb92bc4d4fa51",
  "default/relation/serving/pg": "ec229282ff2ffbbc",
  "default/relation/serving/ch": "460627c945dc2ca7",
  "default/relation/point/pg": "ef0f27feced3409d",
  "default/relation/point/ch": "5dedb92bc4d4fa51",
  "default/relation/explain": "c4fc54074bded936",
  "default/event_last_days/plain/pg": "9918c0032f7b3fdd",
  "default/event_last_days/plain/ch": "1e18bec3dde23bad",
  "default/event_last_days/serving/pg": "f3cb51612404774e",
  "default/event_last_days/serving/ch": "460627c945dc2ca7",
  "default/event_last_days/point/pg": "20f45c49b5765543",
  "default/event_last_days/point/ch": "1e18bec3dde23bad",
  "default/event_last_days/explain": "e0e44aa17c574c61",
  "default/event_between/plain/pg": "8f9e6d7a80d5b798",
  "default/event_between/plain/ch": "4e57950f5da950bd",
  "default/event_between/serving/pg": "e306dd8461d496f3",
  "default/event_between/serving/ch": "460627c945dc2ca7",
  "default/event_between/point/pg": "097b4804fcf7181f",
  "default/event_between/point/ch": "4e57950f5da950bd",
  "default/event_between/explain": "f99746b4365f0f5b",
  "default/event_all_time/plain/pg": "657df05d548d3d65",
  "default/event_all_time/plain/ch": "43dd38041fc6c07b",
  "default/event_all_time/serving/pg": "cfb02d7abdaac6f1",
  "default/event_all_time/serving/ch": "460627c945dc2ca7",
  "default/event_all_time/point/pg": "aa8ab885b0039be0",
  "default/event_all_time/point/ch": "43dd38041fc6c07b",
  "default/event_all_time/explain": "f662b564514f69ab",
  "default/event_clamped/plain/pg": "08b0edb5a062142a",
  "default/event_clamped/plain/ch": "17cb4ebe5617417c",
  "default/event_clamped/serving/pg": "d52a4d1a64bd4beb",
  "default/event_clamped/serving/ch": "460627c945dc2ca7",
  "default/event_clamped/point/pg": "99a3e3b9c99a1f15",
  "default/event_clamped/point/ch": "17cb4ebe5617417c",
  "default/event_clamped/explain": "c67b00ab8fca42b7",
  "default/sequence/plain/pg": "aaafed9556f06903",
  "default/sequence/plain/ch": "b16a847662e50df1",
  "default/sequence/serving/pg": "c7f74ac946685217",
  "default/sequence/serving/ch": "460627c945dc2ca7",
  "default/sequence/point/pg": "cf06dcb6885fa560",
  "default/sequence/point/ch": "b16a847662e50df1",
  "default/sequence/explain": "72bd15db592fe612",
  "default/audience_ref/plain/pg": "d2a104c8f146d60f",
  "default/audience_ref/plain/ch": "cbc3519ee79f0d0a",
  "default/audience_ref/serving/pg": "c9eded979b488f6c",
  "default/audience_ref/serving/ch": "460627c945dc2ca7",
  "default/audience_ref/point/pg": "14f86f80ef2da359",
  "default/audience_ref/point/ch": "cbc3519ee79f0d0a",
  "default/audience_ref/explain": "bd506634b7931eb4",
  "default/audience_not_ref/plain/pg": "e291c1cd7e80427a",
  "default/audience_not_ref/plain/ch": "b6d1368db1cea9a2",
  "default/audience_not_ref/serving/pg": "3c15a8a8c3cdd455",
  "default/audience_not_ref/serving/ch": "460627c945dc2ca7",
  "default/audience_not_ref/point/pg": "3cf017db43ecd354",
  "default/audience_not_ref/point/ch": "b6d1368db1cea9a2",
  "default/audience_not_ref/explain": "42885e8f76529806",
  "default/consent/plain/pg": "835240bb29a3aff1",
  "default/consent/plain/ch": "b6c906603c6b43cd",
  "default/consent/serving/pg": "150dc26e5850590e",
  "default/consent/serving/ch": "460627c945dc2ca7",
  "default/consent/point/pg": "32596d24a22f3459",
  "default/consent/point/ch": "b6c906603c6b43cd",
  "default/consent/explain": "d87db0338c690363",
  "default/consent_analytics/plain/pg": "c7651f4e1905ff62",
  "default/consent_analytics/plain/ch": "93b1372c2935248e",
  "default/consent_analytics/serving/pg": "081f74c6cb141eae",
  "default/consent_analytics/serving/ch": "460627c945dc2ca7",
  "default/consent_analytics/point/pg": "dd17a7b9e1d42a3e",
  "default/consent_analytics/point/ch": "93b1372c2935248e",
  "default/consent_analytics/explain": "71672c0b962cfd56",
  "default/group/plain/pg": "48e534eaa6886e30",
  "default/group/plain/ch": "93aba5ada30001bc",
  "default/group/serving/pg": "b4c17a7f2cb603f6",
  "default/group/serving/ch": "460627c945dc2ca7",
  "default/group/point/pg": "a32ba3bdf33cfb03",
  "default/group/point/ch": "93aba5ada30001bc",
  "default/group/explain": "4c69f385052e680f",
  "governed/governed_string/plain/pg": "1c4282797df08fbb",
  "governed/governed_string/plain/ch": "4f62c620ada2ac6d",
  "governed/governed_string/serving/pg": "4e6774c4c20bba98",
  "governed/governed_string/serving/ch": "460627c945dc2ca7",
  "governed/governed_string/point/pg": "106c8d38f7479d2b",
  "governed/governed_string/point/ch": "4f62c620ada2ac6d",
  "governed/governed_string/explain": "66affbcde9226143",
  "governed/governed_number/plain/pg": "85e6188f39dabe62",
  "governed/governed_number/plain/ch": "f80600cb47ce1241",
  "governed/governed_number/serving/pg": "0401c66d8d482f6f",
  "governed/governed_number/serving/ch": "460627c945dc2ca7",
  "governed/governed_number/point/pg": "f81c68261c177e6f",
  "governed/governed_number/point/ch": "f80600cb47ce1241",
  "governed/governed_number/explain": "e1c2d9f60cd3261f",
  "governed/governed_boolean/plain/pg": "c2af3843d0565e83",
  "governed/governed_boolean/plain/ch": "b0063f474b6ca86c",
  "governed/governed_boolean/serving/pg": "892575894d1ca256",
  "governed/governed_boolean/serving/ch": "460627c945dc2ca7",
  "governed/governed_boolean/point/pg": "7f2c379b569bd92c",
  "governed/governed_boolean/point/ch": "b0063f474b6ca86c",
  "governed/governed_boolean/explain": "1d7a4330c3d6d9fd",
  "governed/governed_timestamp/plain/pg": "20458f6f4ebcf4c5",
  "governed/governed_timestamp/plain/ch": "ee02f3b3efaa5eba",
  "governed/governed_timestamp/serving/pg": "eb0c5dca1bace01a",
  "governed/governed_timestamp/serving/ch": "460627c945dc2ca7",
  "governed/governed_timestamp/point/pg": "7755eccc6a5f1559",
  "governed/governed_timestamp/point/ch": "ee02f3b3efaa5eba",
  "governed/governed_timestamp/explain": "f30ee9bfaacc926b",
  "governed/governed_trait/plain/pg": "bb8ad16f69a1aa62",
  "governed/governed_trait/plain/ch": "1ad0b019c86ac7de",
  "governed/governed_trait/serving/pg": "56611a3e9e3cfec0",
  "governed/governed_trait/serving/ch": "460627c945dc2ca7",
  "governed/governed_trait/point/pg": "f8ee651344064eff",
  "governed/governed_trait/point/ch": "1ad0b019c86ac7de",
  "governed/governed_trait/explain": "d102362c1aec58c7",
  "governed/governed_relation/plain/pg": "62118ef25ef4d4a0",
  "governed/governed_relation/plain/ch": "62889ad40ab864de",
  "governed/governed_relation/serving/pg": "d52bda0a84dabeec",
  "governed/governed_relation/serving/ch": "460627c945dc2ca7",
  "governed/governed_relation/point/pg": "492d50c8b5632e95",
  "governed/governed_relation/point/ch": "62889ad40ab864de",
  "governed/governed_relation/explain": "e6c4e4653e153af3",
  "governed/governed_event/plain/pg": "3a211267ee1692b1",
  "governed/governed_event/plain/ch": "7e9df90cdbee43b7",
  "governed/governed_event/serving/pg": "4026f3abbee68199",
  "governed/governed_event/serving/ch": "460627c945dc2ca7",
  "governed/governed_event/point/pg": "bd3d73342858e821",
  "governed/governed_event/point/ch": "7e9df90cdbee43b7",
  "governed/governed_event/explain": "a885a8f0449e43e9",
};

it("compiles pre-extension AudienceIR to the same SQL and parameters as before the extension", () => {
  const actual = digests();
  if (Object.keys(GOLDEN).length === 0) console.log(JSON.stringify(actual, null, 2));
  assert.deepEqual(actual, GOLDEN);
});
