# Compare existing provider lab evidence

Generate a Markdown report offline from the repository root. Pass absolute
input paths because pnpm runs the script from the API package.

```bash
pnpm --silent provider:lab:evidence --input "$PWD/docs/provider-lab/evidence-2026-12-04.json" > provider-evidence.md
```

The checked-in input contains numerical summaries reported from the OCI runs
and the Gemini A–F smoke. Each row names its reported source. The raw OCI
artifacts were unavailable in this environment. The source labels record that
provenance without including host paths, credentials, prompts or transcripts.
Google web search awaits evidence from a search-specific benchmark.

To import another result, prepare a JSON array using the same format and pass
another `--input /absolute/path.json`. Give each comparable batch a distinct
`benchmark` value. Keep its task family and independent acceptance criteria
constant. Use `blocked` for tasks unable to reach evaluation and keep failed
tasks in `tasks`. For mixed outcomes, `cost.usd` is the cost of the entire arm,
including failed attempts, retries and fallback incurred during that arm.
Record measured or reported USD as `reported` and estimates as `estimated`.
Omit cost when unobserved, including subscriptions without USD per run.

The report retains separate batches and computes USD per accepted task only
where both values are known and at least one task passed. Approval coverage
and false flags appear when supplied. The command reads files and emits a
report. It requires zero provider requests and makes zero operator changes.

Optional per-arm fields include `firstPass`, `p95Ms`, `manualReviewMs`,
`inputTokens` and `outputTokens`. Measure manual review time consistently
across comparable arms before using it as a benefit metric.
