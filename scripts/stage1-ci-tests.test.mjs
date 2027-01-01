import assert from "node:assert/strict";
import { globSync } from "node:fs";
import { test } from "node:test";
import { partition } from "./ci-tests.mjs";

test("CI covers the local suite exactly once, including the whole PostgreSQL contract", () => {
  const { contract, suite } = partition();
  const expected = globSync(["packages/*/src/**/*.test.ts", "packages/*/test/**/*.test.ts", "scripts/stage1-*.test.mjs"]);
  assert.deepEqual(contract, ["packages/server/test/pg-contract-gate.test.ts"]);
  assert.deepEqual([...contract, ...suite].sort(), expected.sort());
});

test("CI keeps similarly named files and rejects incomplete test plans", () => {
  const pg = "packages/server/test/pg-contract-gate.test.ts";
  const other = "packages/another/test/pg-contract-gate.test.ts";
  const command = 'node --test --test-concurrency=1 "packages/*/test/**/*.test.ts"';
  assert.deepEqual(partition(command, () => [other, pg]), { suite: [other], contract: [pg] });
  for (const files of [[], [other], [pg]]) {
    assert.throws(() => partition(command, () => files), /Missing PostgreSQL/);
  }
  assert.throws(() => partition(command + " --extra"), /Expected quoted test globs/);
});
