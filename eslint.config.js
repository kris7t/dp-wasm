// @ts-check
import eslint from "@eslint/js";
import { defineConfig, globalIgnores } from "eslint/config";
import prettier from "eslint-config-prettier/flat";
import globals from "globals";
import tseslint from "typescript-eslint";

export default defineConfig(
  globalIgnores([
    "**/dist/",
    "**/node_modules/",
    // Cooked Popcorn bundle and Elixir build outputs.
    "packages/runtime-popcorn/bundle/",
    "packages/runtime-popcorn/bundle-test/",
    "packages/runtime-popcorn/bundle-language/",
    "packages/*/elixir/_build/",
    "packages/*/elixir/deps/",
  ]),
  eslint.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    // Plain JS (config files) is not part of any tsconfig project.
    files: ["**/*.js", "**/*.mjs"],
    extends: [tseslint.configs.disableTypeChecked],
    languageOptions: { globals: globals.node },
  },
  {
    // Environment-agnostic packages also run in browsers (pre-submission
    // checks), so they may only use Web APIs, as must the browser package.
    // Their tsconfigs leave out Node types as well; this catches imports that
    // would slip through.
    files: ["packages/{model,core,browser,browser-*,runtime-*}/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^node:",
              message: "Environment-agnostic package: use Web APIs, or move this to packages/node.",
            },
          ],
        },
      ],
      "no-restricted-globals": ["error", "process", "Buffer", "global", "require", "__dirname"],
    },
  },
  prettier,
);
