import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { importRudderstackConfig, parseYamlDocuments, YamlSubsetError } from "./index.ts";
import { assertSealed, rudderEventsYaml, rudderPlanYaml, rudderPropertiesYaml, rudderWorkspaceConfig, WORKSPACE_ID } from "./fixtures.test.ts";

const specs = [rudderPlanYaml, rudderEventsYaml, rudderPropertiesYaml];
const run = () => assertSealed(importRudderstackConfig({ workspace_config: rudderWorkspaceConfig, specs, workspace_id: WORKSPACE_ID }));

describe("importRudderstackConfig", () => {
  it("round-trips workspace config and YAML specs into a valid config with a stable digest", () => {
    const first = run();
    assert.deepEqual(run(), first);
    const asJson = assertSealed(importRudderstackConfig({ workspace_config: JSON.stringify(rudderWorkspaceConfig), specs: [...specs].reverse(), workspace_id: WORKSPACE_ID }));
    assert.equal(asJson.content_sha256, first.content_sha256);
  });

  it("maps destinations, strips secrets and reports what Archway cannot carry", () => {
    const result = run();
    assert.deepEqual(result.config.resources.sources?.map((s) => [s.name, s.kind]), [["Backend", "http"], ["Storefront JS", "pixel"]]);
    assert.deepEqual(result.config.resources.destinations?.map((d) => [d.name, d.type, d.config]), [
      ["FB Conversions", "meta", { money: { purchase: "revenue", refund: "refund" }, pixelId: "998877665544" }],
      ["GA4 Web", "ga4", { measurementId: "G-RS1234", money: { purchase: "revenue", refund: "refund" } }],
    ]);
    assert.ok(result.gaps.some((g) => g.incumbent_name === "TikTok" && g.recommendation === "keep_incumbent"));
    assert.deepEqual(result.cutover_targets.map((t) => [t.incumbent_destination, t.mode]), [
      ["FB Conversions", "direct_enable"], ["GA4 Web", "direct_enable"], ["TikTok", "keep_incumbent"],
    ]);
    assert.ok(result.stripped_secrets.includes("workspace_config.sources[0].writeKey"));
    assert.ok(result.stripped_secrets.includes("workspace_config.sources[0].destinations[0].config.accessToken"));
  });

  it("writes a transformation checklist without echoing transformation code", () => {
    const result = run();
    assert.deepEqual(result.transformations.map((t) => [t.transformation, t.language, t.portable, t.findings.map((f) => f.pattern)]), [
      ["Drop bots and hash email", "javascript", true, ["drops_events", "edits_traits", "hashes_identifiers"]],
      ["Enrich with CRM", "python", false, ["embedded_secret", "network_call"]],
    ]);
    assert.ok(result.gaps.some((g) => g.kind === "transformation" && g.incumbent_name === "Enrich with CRM"));
    assert.equal(JSON.stringify(result).includes("transformEvent"), false);
  });

  it("builds the tracking plan from rudder-cli references", () => {
    const plan = run().config.resources.trackingPlans?.[0];
    assert.equal(plan?.name, "Web Tracking Plan");
    assert.equal(plan?.enforcementMode, "observe");
    assert.deepEqual(Object.keys(plan?.rules.events ?? {}).sort(), ["page_view", "purchase", "purchase_observed"]);
    assert.deepEqual(plan?.rules.events.purchase_observed?.properties, {
      currency: { type: "string", required: true, enum: ["USD", "EUR"] },
      order_id: { type: "string", required: true },
      total: { type: "number", required: false },
    });
  });

  it("flags a hard-coded credential in transformation code", () => {
    const code = 'export function transformEvent(e) { const apiKey = "abc123def456ghi"; return e; }';
    const config = { sources: [{ name: "Web", sourceDefinition: { name: "Javascript" }, destinations: [{ name: "Hook", destinationDefinition: { name: "WEBHOOK" }, config: { webhookUrl: "https://hooks.example.com/in" }, transformations: [{ name: "t", language: "javascript", code }] }] }] };
    const result = assertSealed(importRudderstackConfig({ workspace_config: config }));
    assert.deepEqual(result.transformations[0]?.findings.map((f) => f.pattern), ["embedded_secret"]);
    assert.equal(JSON.stringify(result).includes("abc123def456ghi"), false);
  });

  it("refuses YAML it cannot read exactly", () => {
    const bad = importRudderstackConfig({ specs: ["kind: tp\nmetadata: &anchor\n  name: x\n"] });
    assert.equal(bad.ok, false);
    assert.equal(importRudderstackConfig({}).ok, false);
  });
});

describe("parseYamlDocuments", () => {
  it("reads block maps, sequences, flow collections, quotes and comments", () => {
    assert.deepEqual(parseYamlDocuments(`a: 1\nb: "x # not a comment"\nc: 'it''s'\nd: [1, two, "3"]\ne: {k: v}\nf:\n- x\n- y: 2\n  z: null\ng: true # comment\n`), [{
      a: 1, b: "x # not a comment", c: "it's", d: [1, "two", "3"], e: { k: "v" }, f: ["x", { y: 2, z: null }], g: true,
    }]);
    assert.deepEqual(parseYamlDocuments("---\na: 1\n---\nb: 2\n"), [{ a: 1 }, { b: 2 }]);
    assert.deepEqual(parseYamlDocuments('{"json": [1]}'), [{ json: [1] }]);
  });

  it("rejects anchors, aliases, block scalars, tabs and duplicate keys", () => {
    for (const doc of ["a: &x 1\n", "a: *x\n", "a: |\n  text\n", "a:\n\tb: 1\n", "a: 1\na: 2\n", "__proto__: 1\n", "a: 1\n   b: 2\n"]) {
      assert.throws(() => parseYamlDocuments(doc), YamlSubsetError, JSON.stringify(doc));
    }
  });
});
