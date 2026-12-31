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
  {
    files: ["packages/server/src/**/*.ts"],
    ignores: ["packages/server/src/erasure-order-match.ts", "**/*.test.ts"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector:
            "CallExpression[callee.type='MemberExpression'][callee.property.name='split'][callee.object.name=/event_?id/i][arguments.0.value='_']",
          message:
            "Do not split event_id on '_' directly (truncates underscore-containing order IDs and ignores explicit refund_id). Use extractRowOrderId() from packages/server/src/erasure-order-match.ts.",
        },
        {
          selector:
            "CallExpression[callee.type='MemberExpression'][callee.property.name='split'][callee.object.property.name=/event_?id/i][arguments.0.value='_']",
          message:
            "Do not split event_id on '_' directly (truncates underscore-containing order IDs and ignores explicit refund_id). Use extractRowOrderId() from packages/server/src/erasure-order-match.ts.",
        },
        {
          selector: "TemplateElement[value.raw=/split_part\\s*\\(\\s*[^,]*event_id\\s*,\\s*'_'/i]",
          message:
            "Do not use split_part(event_id, '_', ...) in PostgreSQL queries. Use pgRefundOrderMatch() from packages/server/src/erasure-order-match.ts.",
        },
        {
          selector: "TemplateElement[value.raw=/splitByChar\\s*\\(\\s*'_'\\s*,\\s*[^)]*event_id/i]",
          message:
            "Do not use splitByChar('_', event_id) directly in ClickHouse queries. Use clickHouseOrderMatchClause() from packages/server/src/erasure-order-match.ts.",
        },
      ],
    },
  },
  { files: ["scripts/**", "packages/*/scripts/**", "packages/*/chaos/**", "**/*.test.ts", "packages/server/src/main.ts", "packages/server/src/worker-main.ts", "packages/server/src/worker-process.ts", "packages/server/src/prune-main.ts"], rules: { "no-console": "off" } },
);
