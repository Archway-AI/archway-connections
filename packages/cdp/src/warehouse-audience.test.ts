import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_EXCLUDE_AUDIENCE_IDS } from "./audience-ir.ts";
import type { AudienceIR } from "./audience-ir.ts";
import { DEFAULT_COMMERCE_SCHEMA_GRAPH } from "./privacy-firewall.ts";
import { compileWarehouseAudience, EXTERNAL_WAREHOUSE_KINDS, WAREHOUSE_AUDIENCE_DIALECTS } from "./warehouse-audience.ts";
import type { WarehouseAudienceDialect, WarehouseAudienceOptions, WarehouseBinding } from "./warehouse-audience.ts";

const workspaceId = "11111111-1111-4111-a111-111111111111";
const binding = { namespace: ["analytics", "customer_views"] } as const;
const graph = DEFAULT_COMMERCE_SCHEMA_GRAPH;
const audience = (root: AudienceIR["root"]): AudienceIR => ({ version: "audience-ir/1", workspaceId, parentModel: "person", root });

test("Mode 3 binds typed values and workspace scope in every dialect, including nested Data Graph relations", () => {
  const untrusted = "quoted' -- never SQL";
  const ir = audience({ kind: "group", op: "and", children: [
    { kind: "property", property: "country", op: "eq", value: untrusted },
    { kind: "relation", relation: "orders", quantifier: { op: "at_least", count: 2 },
      where: { kind: "property", property: "total_minor", op: "gt", value: 500 } },
  ] });
  const expected = { bigquery: "@p1", snowflake: "?", databricks: ":p1" };
  for (const dialect of EXTERNAL_WAREHOUSE_KINDS) {
    const query = compileWarehouseAudience(dialect, ir, graph, binding);
    assert.ok(query.sql.includes(expected[dialect]));
    assert.equal(query.sql.includes(untrusted), false);
    assert.equal(query.sql.includes(workspaceId), false);
    assert.match(query.sql, /cdp_profiles/);
    assert.match(query.sql, /commerce_orders/);
    assert.match(query.sql, /LEFT JOIN \(SELECT .*COUNT\(\*\).*GROUP BY/);
    assert.match(query.sql, /workspace_id.*=.*workspace_id/);
    assert.match(query.sql, /COALESCE/);
    if (dialect === "snowflake") {
      assert.deepEqual(query.parameters.map(({ type, value }) => [type, value]), [
        ["string", workspaceId], ["integer", 500], ["string", workspaceId], ["string", untrusted], ["integer", 2],
      ]);
      continue;
    }
    assert.deepEqual(query.parameters.map(({ type, value }) => [type, value]), [
      ["string", workspaceId], ["string", untrusted], ["integer", 500], ["integer", 2],
    ]);
  }
});

test("Mode 3 refuses unknown and private fields, unsafe identifiers, and local-only consent rules", () => {
  const compile = (root: AudienceIR["root"]) => compileWarehouseAudience("bigquery", audience(root), graph, binding);
  assert.throws(() => compile({ kind: "property", property: "email", op: "eq", value: "test@example.test" }), /privacy|blocked|registered/i);
  assert.throws(() => compile({ kind: "property", property: "unknown_field", op: "exists" }), /registered/);
  assert.throws(() => compile({ kind: "property", property: "country", op: "eq", value: 123 }), /string/);
  assert.throws(() => compile({ kind: "consent", channel: "ads", status: "granted" }), /not supported/);
  assert.throws(() => compileWarehouseAudience("bigquery", audience({ kind: "property", property: "country", op: "exists" }), graph, {
    namespace: ["analytics`;DELETE", "data"],
  }), /identifier/);
});

test("warehouse contains lowercases the column and bound needle without treating wildcards as patterns", () => {
  const value = "MiXeD_%'";
  const ir = audience({ kind: "property", property: "country", op: "contains", value });
  for (const dialect of EXTERNAL_WAREHOUSE_KINDS) {
    const { sql, parameters } = compileWarehouseAudience(dialect, ir, graph, binding);
    if (dialect === "snowflake") assert.match(sql, /POSITION\(LOWER\(\?\), LOWER\(p\."country"\)\) > 0/);
    if (dialect === "bigquery") assert.match(sql, /STRPOS\(LOWER\(p\.\x60country\x60\), LOWER\(@p2\)\) > 0/);
    if (dialect === "databricks") assert.match(sql, /INSTR\(LOWER\(p\.\x60country\x60\), LOWER\(:p2\)\) > 0/);
    assert.equal(parameters[1]?.value, value);
    assert.equal(sql.includes(value), false);
  }
});

const nowIso = "2026-06-01T00:00:00Z";
const tables: WarehouseBinding = {
  namespace: ["analytics", "customer_views"], audienceMembershipsTable: "audience_memberships",
  consentLedgerTable: "consent_ledger", consentWithdrawalsTable: "consent_withdrawals",
};
const country = audience({ kind: "property", property: "country", op: "eq", value: "US" });

/** Parameter values in the order the SQL references them, whatever each dialect's marker style. */
function valuesInSqlOrder(dialect: WarehouseAudienceDialect, query: { sql: string; parameters: readonly { name: string; value: unknown }[] }) {
  if (dialect === "snowflake") {
    assert.equal(query.sql.split("?").length - 1, query.parameters.length);
    return query.parameters.map(({ value }) => value);
  }
  const byName = new Map(query.parameters.map(({ name, value }) => [name, value]));
  const markers = [...query.sql.matchAll(dialect === "bigquery" ? /@(p\d+)/g : /:(p\d+)\b/g)].map((match) => match[1]!);
  assert.deepEqual(new Set(markers), new Set(byName.keys()), "every bound parameter is referenced and every marker is bound");
  return markers.map((name) => byName.get(name));
}

test("Redshift compiles natively with double-quoted identifiers and named :pN markers", () => {
  const ir = audience({ kind: "group", op: "and", children: [
    { kind: "property", property: "country", op: "contains", value: "us" },
    { kind: "event", eventName: "order_completed", window: { kind: "last_days", days: 7 }, quantifier: { op: ">=", value: 1 } },
  ] });
  const query = compileWarehouseAudience("redshift", ir, graph, binding, { nowIso });
  assert.equal(query.dialect, "redshift");
  assert.match(query.sql, /FROM "analytics"\."customer_views"\."cdp_profiles" p/);
  assert.match(query.sql, /STRPOS\(LOWER\(p\."country"\), LOWER\(:p2\)\) > 0/);
  assert.match(query.sql, /BETWEEN CAST\(:p\d+ AS TIMESTAMPTZ\) AND CAST\(:p\d+ AS TIMESTAMPTZ\)/);
  assert.doesNotMatch(query.sql, /\?|`|@p/);
  assert.deepEqual(valuesInSqlOrder("redshift", query), [workspaceId, "order_completed", "2026-05-25T00:00:00.000Z", nowIso, workspaceId, "us", 1]);
  assert.deepEqual(WAREHOUSE_AUDIENCE_DIALECTS, ["bigquery", "snowflake", "databricks", "redshift"]);
});

test("holdouts compile to a native SHA-256 bucket with the salt and basis points bound", () => {
  const expected = {
    bigquery: "MOD(CAST(CONCAT('0x', SUBSTR(TO_HEX(SHA256(CONCAT(@p3, ':', CAST(p.`profile_id` AS STRING)))), 1, 8)) AS INT64), 10000)",
    snowflake: "MOD(TO_NUMBER(SUBSTR(SHA2(CONCAT(?, ':', CAST(p.\"profile_id\" AS VARCHAR)), 256), 1, 8), 'XXXXXXXX'), 10000)",
    databricks: "MOD(CAST(CONV(SUBSTR(SHA2(CONCAT(:p3, ':', CAST(p.`profile_id` AS STRING)), 256), 1, 8), 16, 10) AS BIGINT), 10000)",
    redshift: "MOD(STRTOL(SUBSTRING(SHA2(CONCAT(:p3, CONCAT(':', CAST(p.\"profile_id\" AS VARCHAR))), 256), 1, 8), 16), 10000)",
  };
  const threshold = { bigquery: "@p4", snowflake: "?", databricks: ":p4", redshift: ":p4" };
  for (const dialect of WAREHOUSE_AUDIENCE_DIALECTS) {
    const held = compileWarehouseAudience(dialect, country, graph, binding, { holdout: { pct: 12.5, salt: "spring-2026", arm: "holdout" } });
    assert.ok(held.sql.endsWith(` AND ${expected[dialect]} < ${threshold[dialect]}`), `${dialect}: ${held.sql}`);
    assert.deepEqual(valuesInSqlOrder(dialect, held), [workspaceId, "US", "spring-2026", 1250]);
    assert.equal(held.sql.includes("spring-2026"), false);
    const treated = compileWarehouseAudience(dialect, country, graph, binding, { holdout: { pct: 12.5, salt: "spring-2026", arm: "treatment" } });
    assert.ok(treated.sql.endsWith(` AND ${expected[dialect]} >= ${threshold[dialect]}`), dialect);
  }
});

test("holdout edges at 0% and 100% compile to constants without binding the salt", () => {
  const cases = [[0, "holdout", "1 = 0"], [0, "treatment", "1 = 1"], [0.004, "holdout", "1 = 0"], [100, "holdout", "1 = 1"], [100, "treatment", "1 = 0"]] as const;
  for (const dialect of WAREHOUSE_AUDIENCE_DIALECTS) {
    for (const [pct, arm, predicate] of cases) {
      const query = compileWarehouseAudience(dialect, country, graph, binding, { holdout: { pct, salt: "s", arm } });
      assert.ok(query.sql.endsWith(` AND ${predicate}`), `${dialect} ${pct} ${arm}`);
      assert.equal(query.parameters.length, 2);
    }
  }
});

test("compile options are validated before any SQL is built", () => {
  const compile = (options: WarehouseAudienceOptions) => compileWarehouseAudience("bigquery", country, graph, tables, options);
  assert.throws(() => compile({ holdout: { pct: -1, salt: "s", arm: "holdout" } }), /pct/);
  assert.throws(() => compile({ holdout: { pct: 100.5, salt: "s", arm: "holdout" } }), /pct/);
  assert.throws(() => compile({ holdout: { pct: Number.NaN, salt: "s", arm: "holdout" } }), /pct/);
  assert.throws(() => compile({ holdout: { pct: 10, salt: "", arm: "holdout" } }), /salt/);
  assert.throws(() => compile({ holdout: { pct: 10, salt: "x".repeat(129), arm: "holdout" } }), /salt/);
  assert.throws(() => compile({ holdout: { pct: 10, salt: "s", arm: "control" as "holdout" } }), /arm/);
  assert.throws(() => compile({ excludeAudienceIds: Array.from({ length: MAX_EXCLUDE_AUDIENCE_IDS + 1 }, (_, i) => `aud_${i}`) }), /maximum/);
  assert.throws(() => compile({ excludeAudienceIds: ["aud' OR 1=1"] }), /invalid audience id/);
  assert.throws(() => compile({ audienceMemberships: "draft" as "published" }), /audienceMemberships/);
  assert.throws(() => compileWarehouseAudience("bigquery", country, graph, { ...tables, consentLedgerTable: "Ledger;DROP" }), /table binding/);
});

test("exclusions fail closed without a memberships table and otherwise emit a workspace-scoped NOT EXISTS anti-join", () => {
  assert.throws(() => compileWarehouseAudience("snowflake", country, graph, binding, { excludeAudienceIds: ["aud_vip"] }), /audienceMembershipsTable/);
  const quoted = { bigquery: (s: string) => `\`${s}\``, snowflake: (s: string) => `"${s}"`, databricks: (s: string) => `\`${s}\``, redshift: (s: string) => `"${s}"` };
  for (const dialect of WAREHOUSE_AUDIENCE_DIALECTS) {
    const q = quoted[dialect];
    const query = compileWarehouseAudience(dialect, country, graph, tables, { excludeAudienceIds: ["AUD_VIP", "aud_churned", "AUD_VIP"] });
    const table = dialect === "bigquery" ? q("analytics.customer_views.audience_memberships") : ["analytics", "customer_views", "audience_memberships"].map(q).join(".");
    assert.ok(query.sql.includes(`NOT EXISTS (SELECT 1 FROM ${table} r1 WHERE r1.${q("workspace_id")} = p.${q("workspace_id")}` +
      ` AND r1.${q("profile_id")} = p.${q("profile_id")} AND r1.${q("audience_id")} IN (`), dialect);
    assert.ok(query.sql.endsWith(`AND r1.${q("status")} IN ('member'))`), dialect);
    assert.deepEqual(valuesInSqlOrder(dialect, query), [workspaceId, "US", "AUD_VIP", "aud_churned"]);
  }
  const rebuilding = compileWarehouseAudience("redshift", country, graph, tables, { excludeAudienceIds: ["AUD_VIP"], audienceMemberships: "rebuilding" });
  assert.ok(rebuilding.sql.endsWith(`IN (:p3) AND r1."status" IN ('member', 'rebuilding'))`));
  assert.equal(rebuilding.parameters[2]?.value, "aud_vip");
  const published = compileWarehouseAudience("redshift", country, graph, tables, { excludeAudienceIds: ["AUD_VIP"], audienceMemberships: "published" });
  assert.ok(published.sql.endsWith(`r1."status" IN ('member'))`));
});

test("consent conditions need both consent tables and reconcile withdrawals natively", () => {
  const consent = (root: AudienceIR["root"]) => audience(root);
  const email = consent({ kind: "consent", channel: "email", status: "subscribed" });
  assert.throws(() => compileWarehouseAudience("bigquery", email, graph, { ...binding, consentLedgerTable: "consent_ledger" }), /not supported/);
  assert.throws(() => compileWarehouseAudience("bigquery", email, graph, { ...binding, consentWithdrawalsTable: "consent_withdrawals" }), /not supported/);
  for (const dialect of WAREHOUSE_AUDIENCE_DIALECTS) {
    const query = compileWarehouseAudience(dialect, email, graph, tables, { nowIso });
    assert.match(query.sql, /ROW_NUMBER\(\) OVER \(PARTITION BY r1.*workspace_id.*, r1.*profile_id.*, r1.*purpose.* ORDER BY r1.*effective_at.* DESC\)/);
    assert.match(query.sql, /consent_rank.* = 1/);
    assert.match(query.sql, /scope.* IN \('denied', 'unknown', 'analytics'\)/);
    assert.match(query.sql, /source.* <> 'v1_consent' OR/);
    assert.match(query.sql, /COALESCE\(r5.*matching_rows.*, 0\) > 0/);
    assert.deepEqual(valuesInSqlOrder(dialect, query), [
      workspaceId, "email", nowIso, workspaceId, nowIso, workspaceId, "subscribed", workspaceId,
    ]);
  }
  const ads = compileWarehouseAudience("databricks", consent({ kind: "consent", channel: "ads", purpose: "marketing", status: "subscribed" }), graph, tables, { nowIso });
  assert.match(ads.sql, /\(r4.`marketing_withdrawn_at` IS NULL OR r4.`marketing_withdrawn_at` < r2.`effective_at`\)/);
  assert.doesNotMatch(ads.sql, /v1_consent/);
  const analytics = compileWarehouseAudience("databricks", consent({ kind: "consent", channel: "analytics", status: "subscribed" }), graph, tables, { nowIso });
  assert.match(analytics.sql, /\(r4.`analytics_withdrawn_at` IS NULL OR r4.`analytics_withdrawn_at` <= r2.`effective_at`\)/);
  const unsubscribed = compileWarehouseAudience("databricks", consent({ kind: "consent", channel: "email", status: "unsubscribed" }), graph, tables, { nowIso });
  assert.doesNotMatch(unsubscribed.sql, /withdrawn_at/);
});

test("reconcileConsentWithdrawals fails closed without a withdrawals table and honors later grants when the ledger is bound", () => {
  assert.throws(() => compileWarehouseAudience("bigquery", country, graph, binding, { reconcileConsentWithdrawals: true }), /consentWithdrawalsTable/);
  const withdrawalsOnly = { namespace: binding.namespace, consentWithdrawalsTable: "consent_withdrawals" };
  const strict = compileWarehouseAudience("snowflake", country, graph, withdrawalsOnly, { reconcileConsentWithdrawals: true, nowIso });
  assert.ok(strict.sql.endsWith(`AND r2."analytics_withdrawn_at" IS NULL`));
  assert.doesNotMatch(strict.sql, /granted_at/);
  for (const dialect of WAREHOUSE_AUDIENCE_DIALECTS) {
    const query = compileWarehouseAudience(dialect, country, graph, tables, { reconcileConsentWithdrawals: true, nowIso });
    assert.match(query.sql, /MAX\(r3.*effective_at.*\) AS .granted_at./);
    assert.match(query.sql, /AND \(r2.*analytics_withdrawn_at.* IS NULL OR r4.*granted_at.* > r2.*analytics_withdrawn_at.*\)$/);
    assert.deepEqual(valuesInSqlOrder(dialect, query), [workspaceId, nowIso, workspaceId, nowIso, workspaceId, "US"]);
  }
  assert.equal(compileWarehouseAudience("bigquery", country, graph, binding, { reconcileConsentWithdrawals: false }).parameters.length, 2);
});

test("all options together keep Snowflake's positional parameters in exact SQL order", () => {
  const query = compileWarehouseAudience("snowflake", audience({ kind: "group", op: "and", children: [
    { kind: "property", property: "country", op: "eq", value: "US" },
    { kind: "consent", channel: "email", status: "subscribed" },
  ] }), graph, tables, {
    nowIso, excludeAudienceIds: ["aud_vip"], reconcileConsentWithdrawals: true, holdout: { pct: 10, salt: "s1", arm: "treatment" },
  });
  assert.deepEqual(query.parameters.map(({ name, value }) => [name, value]), [
    ["p1", workspaceId], ["p2", "email"], ["p3", nowIso], ["p4", workspaceId], ["p5", nowIso], ["p6", workspaceId], ["p7", "subscribed"],
    ["p8", workspaceId], ["p9", nowIso], ["p10", workspaceId], ["p11", nowIso], ["p12", workspaceId], ["p13", "US"], ["p14", "aud_vip"],
    ["p15", "s1"], ["p16", 1000],
  ]);
  assert.deepEqual(query.guardrails.slice(3), ["audience exclusion anti-join", "consent withdrawal reconciliation", "deterministic SHA-256 holdout"]);
});
