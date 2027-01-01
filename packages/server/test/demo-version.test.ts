import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { it } from "node:test";
import { fileURLToPath } from "node:url";

const check = fileURLToPath(new URL("../../../scripts/demo-version.sh", import.meta.url));

function expectVersion(tool: string, version: string, supported: boolean) {
  const result = spawnSync("bash", [check, tool, version], { encoding: "utf8" });
  assert.equal(result.status, supported ? 0 : 1, `${tool} ${version}: ${result.stderr}`);
}

it("accepts stable Node.js 24 from 24.11 onward and Node.js 26 for the demo", () => {
  for (const version of ["v24.11.0", "v24.20.1", "v26.0.0"]) expectVersion("node", version, true);
  for (const version of ["v23.9.0", "v24.10.9", "v25.0.0", "v26.0.0-rc.1", "v27.0.0", ""]) {
    expectVersion("node", version, false);
  }
});

it("accepts pnpm 11 for the demo install", () => {
  for (const version of ["11.0.0", "11.6.0"]) expectVersion("pnpm", version, true);
  for (const version of ["10.30.1", "11.0.0-rc.1", "12.0.0", "11.x", ""]) expectVersion("pnpm", version, false);
});
