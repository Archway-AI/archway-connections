import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const sdk = new URL("../", import.meta.url);
const tsc = fileURLToPath(new URL("../../../node_modules/typescript/bin/tsc", import.meta.url));

for (const config of ["tsconfig.json", "tsconfig.cjs.json"]) {
  execFileSync(process.execPath, [tsc, "-p", config], { cwd: sdk, stdio: "inherit" });
}
writeFileSync(new URL("dist/cjs/package.json", sdk), '{"type":"commonjs"}\n');
