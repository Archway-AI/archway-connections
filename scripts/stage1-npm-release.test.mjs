import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { test } from "node:test";

const read = file => readFileSync(new URL("../" + file, import.meta.url), "utf8");
const plan = selection => execFileSync(process.execPath, ["scripts/npm-release-plan.mjs", selection], {
  cwd: new URL("../", import.meta.url), encoding: "utf8",
}).trimEnd().split("\n");

// Public package manifests are independent of the release menu and allowlist.
const packages = new Map();
for (const parent of ["packages", "sdks"]) {
  for (const dir of readdirSync(new URL("../" + parent, import.meta.url), { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const path = parent + "/" + dir.name;
    let pkg;
    try {
      pkg = JSON.parse(read(path + "/package.json"));
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    if (!pkg.private && pkg.publishConfig?.access === "public") packages.set(path, pkg);
  }
}

test("the manual npm menu includes each public package and each choice selects just that package", () => {
  const yaml = read(".github/workflows/release.yml");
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
