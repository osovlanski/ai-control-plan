import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/node_modules/**",
      "**/coverage/**",
      "eval/out/**",
      // Fixture files are sample workspaces the eval scenarios operate on —
      // data for the agent under test, not code in this codebase.
      "eval/fixtures/**",
      // Untracked agent worktrees are other checkouts, not this tree's code.
      "worktrees/**",
      // Nested agent checkouts under .claude/worktrees are other trees, not this one.
      ".claude/worktrees/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
      "@typescript-eslint/consistent-type-imports": "error",
    },
  },
  {
    // The M2 Composer is a pure function (plans/m2-composer.md §4.1): no clock, randomness,
    // environment, locale or I/O. Hashing is injected. A regression here fails `pnpm lint`.
    // The M6 asset-usage deriver is held to the same rule (m6 plan §2.2), and so is the O6
    // memory proposal parser (o6 plan §5 S5), the task stage deriver (task-stage v1), the task status wording (task-status v1), and the M6 S4
    // shadow scorer (m6 plan §4.1), and the O6 S3 memory shadow rule (o6 plan §2.2).
    files: ["packages/core/src/composer/**/*.ts", "packages/core/src/asset-telemetry.ts", "packages/core/src/asset-shadow.ts", "packages/core/src/memory-proposals.ts", "packages/core/src/memory-shadow.ts", "packages/core/src/task-stage.ts", "packages/core/src/task-status.ts"],
    rules: {
      "no-restricted-globals": [
        "error",
        ...["Date", "process", "globalThis", "global", "window", "self", "performance", "Intl", "crypto", "fetch", "require", "setTimeout", "setInterval", "setImmediate", "queueMicrotask", "Buffer"].map(
          (name) => ({ name, message: "The Composer is pure: pass time, environment and hashing in through ComposerInputs or ComposerDeps." }),
        ),
      ],
      "no-restricted-properties": [
        "error",
        { object: "Math", property: "random", message: "The Composer is deterministic: no randomness." },
        ...["localeCompare", "toLocaleString", "toLocaleDateString", "toLocaleTimeString", "toLocaleUpperCase", "toLocaleLowerCase"].map(
          (property) => ({ property, message: "Locale-dependent output breaks determinism; compare by UTF-16 code units (byCodeUnit)." }),
        ),
      ],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["node:*", "fs", "fs/*", "os", "path", "crypto", "child_process", "process", "util", "worker_threads", "http", "https", "net", "dns", "url"],
              message: "The Composer does no I/O: the api gathers inputs and implements the ports.",
            },
          ],
        },
      ],
      "no-restricted-syntax": ["error", { selector: "ImportExpression", message: "The Composer does no dynamic imports." }],
    },
  },
);
