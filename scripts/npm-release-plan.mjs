// Explicit release allowlist in dependency order. Discovering a new package
// in the workspace must never opt it in to publication automatically.
const directories = [
  "packages/spec",
  "packages/sdk",
  "packages/destinations",
  "packages/node",
  "packages/mcp",
  "packages/cdp",
  "packages/links",
  "packages/studio",
  "packages/web",
  "sdks/react-native",
];

const choice = process.argv[2];
const selected = choice === "all" ? directories : directories.filter(dir => dir.split("/")[1] === choice);
if (selected.length === 0) {
  console.error("Unknown npm package");
  process.exitCode = 1;
} else {
  console.log(selected.join("\n"));
}
