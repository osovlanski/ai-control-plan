# Inspect a shadow plan locally

Pipe a single JSON serialization of the return value of `previewOptimizedPlan` or the ledger-backed planner to `aos operator explain`. Add `--json` for the compact projection. No Plane connection, credentials or provider access are needed. A snapshot is a historical claim. This command does not verify receipts, refresh eligibility or dispatch work.

Try a synthetic comparison from the repository root.

```sh
pnpm --filter @agent-plane/api exec node --import tsx --input-type=module -e '
  import {previewOptimizedPlan} from "./src/modules/operator-optimized-plan.ts"
  import {optimizedFixture} from "./test/fixtures/optimized-plan.ts"
  console.log(JSON.stringify(previewOptimizedPlan(optimizedFixture())))
' | node apps/cli/bin/aos.mjs operator explain
```

Read the overall recommendation first. A phase marked “comparison only” is outside that recommendation. Scores reflect the chosen profile within each phase. An explicit cost preference can outrank score. Unspecified effort means there was no explicit effort choice. Diagnostics follow the original pin order. Unknown filter text is suppressed. The input can contain private evidence and prompts, so keep it local. Only share reviewed output. Input is limited to 4 MiB.
