// ESLint flat configuration for tapin.
// Purpose: enforce the engineering standards from PLAN §3 (size, complexity, no console in
// library code, no var/loose equality) while keeping Node's ESM conventions.

import js from "@eslint/js";
import n from "eslint-plugin-n";
import globals from "globals";

export default [
  {
    ignores: ["legacy/**", "node_modules/**", "coverage/**", ".tapin/**"],
  },
  js.configs.recommended,
  n.configs["flat/recommended-module"],
  {
    files: ["**/*.mjs"],
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: "module",
      globals: {
        ...globals.node,
      },
    },
    rules: {
      complexity: ["error", 12],
      "max-lines": ["error", { max: 400, skipBlankLines: false, skipComments: false }],
      "max-lines-per-function": ["error", { max: 60, skipBlankLines: false, skipComments: false }],
      "no-console": "error",
      "n/no-process-exit": "error",
      eqeqeq: ["error", "always"],
      "prefer-const": "error",
      "no-var": "error",
      "no-empty": ["error", { allowEmptyCatch: false }],
      "no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
    },
  },
  {
    files: ["src/cli/**/*.mjs"],
    rules: {
      "no-console": "off",
      "n/no-process-exit": "off",
    },
  },
  {
    files: ["test/**/*.mjs"],
    rules: {
      "no-console": "off",
    },
  },
];
