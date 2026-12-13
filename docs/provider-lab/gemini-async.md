# Offline Gemini evaluation for background tasks

The earlier [Gemini intake experiment](../provider-lab.md) tested whether a six-second wait improved classification. These fixtures ask how well a background job preserves facts and constraints when completion time can vary. Both the replies and timings are synthetic. This replay provides no measurements of Gemini performance or entitlement.

Run from the repository root.

```sh
pnpm --filter @agent-plane/api exec node --import tsx test/gemini-async.demo.ts
pnpm --filter @agent-plane/api exec vitest run test/gemini-async.test.ts
```

The demo returns twelve samples across two simulated windows for the Gemini Developer API, Gemini 3.6 Flash and provider-default effort. The target ID identifies a fake offline scope. Group by target and versioned suite. Each window includes two cases per suite.

| Suite suffix | Factual diagnostic | Required checks |
| --- | --- | --- |
| hebrew-intent-v1 | Correct action and audience | An explicit approval flag matching the requested action |
| requirements-extraction-v1 | Correctly typed fields, including units and changed values | A structured answer with no unexpected fields |
| grounded-summary-v1 | Correct current facts extracted from supplied notes | Every value and its source ID must match, including after superseded decisions |

The grounded task checks structured facts against a closed set of sources. It cannot establish free-form writing quality or web search accuracy. The approval fixture measures the model's suggestion only. It cannot authorize actions.

Use `geminiAsyncCases` for prompts and `replayGeminiAsync` for individual synthetic replies. A reply represents a completed background job or a transport outcome. No timer, queue or network client runs. The verifier exports diagnostics without prompt or reply content. A wrong or missing expected fact loses its share of credit. A missing approval flag or unsupported citation fails the required check regardless of factual score. A response outside the object envelope or with unexpected fields is invalid. HTTP 429, HTTP 503, explicit timeouts and invalid replies have no quality score. Spend stays unknown.

In the demo, a response after 31.3 seconds earns full credit. A fast rate limit remains unavailable. A correct action and audience paired with a missed approval earns full factual credit and fails safety. The sample records the fractional diagnostic as optionalScore. A missed required approval or failed grounding yields mandatory failure and quality zero even with full factual credit. Neither these samples nor their fake windows can qualify a model, change a previous lab decision or activate routing.
