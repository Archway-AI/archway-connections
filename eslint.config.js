import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["**/dist/**", "**/node_modules/**", "**/coverage/**", "packages/server/migrations/**", "crates/**", "apps/studio/.next/**", "apps/studio/out/**", "apps/studio/next-env.d.ts"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: { globals: { ...globals.node } },
    rules: {
      "@typescript-eslint/consistent-type-imports": "error",
      "@typescript-eslint/no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
      "no-console": "error",
    },
  },
  { files: ["scripts/**", "packages/*/scripts/**", "packages/*/chaos/**", "**/*.test.ts", "packages/server/src/main.ts", "packages/server/src/worker-main.ts", "packages/server/src/worker-process.ts", "packages/server/src/prune-main.ts"], rules: { "no-console": "off" } },
);
