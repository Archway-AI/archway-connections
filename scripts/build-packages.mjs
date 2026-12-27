import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));
const TSC = join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "tsc.cmd" : "tsc");
const PACKAGES = ["spec", "sdk", "destinations", "node", "mcp", "cdp", "links", "studio", "web"];

for (const pkg of PACKAGES) {
  const pkgDir = join(ROOT, "packages", pkg);
  const distDir = join(pkgDir, "dist");
  rmSync(distDir, { recursive: true, force: true });
  execFileSync(TSC, ["-p", join(pkgDir, "tsconfig.build.json")], {
    cwd: ROOT,
    stdio: "inherit",
  });
}

// Ensure CLI and MCP stdio entrypoints are executable in published tarballs.
for (const binFile of ["cli-main.js", "mcp-main.js"]) {
  chmodSync(join(ROOT, "packages", "mcp", "dist", binFile), 0o755);
}

// Bundle ClickHouse DDL files inside @archwayai/connections-destinations so applySchema() works when installed from npm.
const chSourceDir = join(ROOT, "clickhouse");
const chDestDir = join(ROOT, "packages", "destinations", "dist", "clickhouse", "sql");
mkdirSync(chDestDir, { recursive: true });
for (const file of readdirSync(chSourceDir).filter((name) => name.endsWith(".sql")).sort()) {
  cpSync(join(chSourceDir, file), join(chDestDir, file));
}

console.log(`Built ${PACKAGES.map((p) => `@archwayai/connections-${p}`).join(", ")}`);
