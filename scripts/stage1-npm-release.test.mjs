import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import spec from "../packages/spec/package.json" with { type: "json" };
import sdk from "../packages/sdk/package.json" with { type: "json" };
import destinations from "../packages/destinations/package.json" with { type: "json" };
import node from "../packages/node/package.json" with { type: "json" };
import mcp from "../packages/mcp/package.json" with { type: "json" };
import cdp from "../packages/cdp/package.json" with { type: "json" };
import links from "../packages/links/package.json" with { type: "json" };
import studio from "../packages/studio/package.json" with { type: "json" };
import web from "../packages/web/package.json" with { type: "json" };
import reactNative from "../sdks/react-native/package.json" with { type: "json" };

const plan = selection => execFileSync(process.execPath, ["scripts/npm-release-plan.mjs", selection], {
  cwd: new URL("../", import.meta.url), encoding: "utf8",
}).trimEnd().split("\n");

// Public package manifests are independent of the release menu and allowlist.
const packages = new Map([
  ["packages/spec", spec],
  ["packages/sdk", sdk],
  ["packages/destinations", destinations],
  ["packages/node", node],
  ["packages/mcp", mcp],
  ["packages/cdp", cdp],
  ["packages/links", links],
  ["packages/studio", studio],
  ["packages/web", web],
  ["sdks/react-native", reactNative],
]);

test("the manual npm menu includes each public package and each choice selects just that package", () => {
  const yaml = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const options = yaml.split("        options:\n")[1].split("        default:")[0];
  const choices = options.trim().split("\n").map(line => line.trim().replace(/^- /, ""));
  const paths = [...packages.keys()];
  assert.deepEqual(choices.sort(), ["all", ...paths.map(dir => dir.split("/")[1])].sort());
  for (const dir of paths) assert.deepEqual(plan(dir.split("/")[1]), [dir]);
});

test("all selects each public package once with workspace dependencies first", () => {
  const paths = plan("all");
  assert.deepEqual([...paths].sort(), [...packages.keys()].sort());
  const published = new Set();
  for (const dir of paths) {
    const pkg = packages.get(dir);
    assert.ok(!pkg.private && pkg.publishConfig.access === "public", dir);
    for (const [name, version] of Object.entries(pkg.dependencies ?? {})) {
      if (version.startsWith("workspace:")) assert.ok(published.has(name), name + " must precede " + dir);
    }
    published.add(pkg.name);
  }
});

test("unknown and private choices never return a publish plan", () => {
  for (const choice of ["", "server", "unknown", "ALL"]) {
    const result = spawnSync(process.execPath, ["scripts/npm-release-plan.mjs", choice], {
      cwd: new URL("../", import.meta.url), encoding: "utf8",
    });
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /Unknown npm package/);
  }
});
