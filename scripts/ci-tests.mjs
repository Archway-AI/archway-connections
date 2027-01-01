import { spawnSync } from "node:child_process";
import { globSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import pkg from "../package.json" with { type: "json" };

const contract = "packages/server/test/pg-contract-gate.test.ts";

// Use exactly the paths from pnpm test. Reject unfamiliar syntax instead of
// guessing which files to run or interpreting a shell command.
export function partition(command = pkg.scripts.test, expand = globSync) {
  const prefix = "node --test --test-concurrency=1 ";
  const paths = command.slice(prefix.length);
  if (!command.startsWith(prefix) || !/^"[-a-zA-Z0-9_./*]+"(?: "[-a-zA-Z0-9_./*]+")*$/.test(paths)) {
    throw new Error("Expected quoted test globs in package.json scripts.test");
  }
  const patterns = paths.slice(1, -1).split('" "');
  const files = [...new Set(expand(patterns))].sort();
  if (!files.includes(contract) || files.length < 2) throw new Error("Missing PostgreSQL contract or ordinary tests");
  return { contract: [contract], suite: files.filter(file => file !== contract) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const group = process.argv[2];
  if (group !== "suite" && group !== "contract") throw new Error("Choose suite or contract");
  if (group === "contract" && process.env.NODE_OPTIONS?.includes("--test-shard")) {
    throw new Error("The dedicated PostgreSQL job must run unsharded");
  }
  const files = partition()[group];
  const result = spawnSync(process.execPath, ["--test", "--test-concurrency=1", ...files], { stdio: "inherit" });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
}
