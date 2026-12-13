# Lab vectors for offline review

Run from the repository root. The CLI accepts a trusted, sanitized fixture manifest and observations on stdin. It never starts a provider, changes the scheduled Gemini experiment or grants routing access.

```sh
pnpm --filter @agent-plane/api exec node --import tsx src/bin/lab-vector.ts <<'JSON'
{"fixtures":{"extract-v1":["header"]},"samples":[
{"targetId":"fake-model-low","suite":"extract-v1","caseId":"header","windowId":"a","outcome":"answered","quality":0.8,"safety":"pass","latencyMs":25000,"costUsd":null},
{"targetId":"fake-model-low","suite":"extract-v1","caseId":"header","windowId":"b","outcome":"unavailable","quality":null,"safety":"unknown","latencyMs":400,"costUsd":null}]}
JSON
```

Use one immutable target ID per provider, tool, workspace, account and login revision, lane, runtime revision, requested and resolved model and effort. Keep unknown effort distinct from default. Use separate suite versions for different tasks, graders, deadlines or corpus revisions. The caller must bind these opaque IDs to trusted evidence before any comparison. Never relabel a simulation as live evidence.

Each scheduled case contributes a single outcome per independent window. Include all attempt costs and retries in that case. Include unavailable and timed-out cases even if no answer arrived. A missing case leaves reliability unknown. Reject duplicate observations. A suite's case manifest must be predefined independently of the responses.

- Quality averages fractional functional scores over answered cases. Full matches are counted separately. An invalid format is a failed delivery.
- Availability measures usable answers over recorded cases. HTTP 429 and 5xx count as unavailable. An outage alone cannot establish poor answer quality.
- Reliability measures the worst window's average functional score including zero for failed deliveries. It needs at least two complete windows. It overlaps quality and availability, so account for that when weighting.
- P95 uses nearest rank over answered cases. Only a caller-specified hard deadline can cause a latency failure in assessVector.
- Cost is observed spend per delivered answer including failures. Keep estimates outside measured spend. Unknown cost stays null.
- Failed or unknown mandatory checks always prevent qualification. A score of 0.8 is useful only for explicitly optional functionality.

Use assessVector with task-specific floors and a retest flag when evidence expires or scope changes. Multiple blockers can coexist. A diagnostic qualification never authorizes a trial. Historical aggregate counts cannot establish window reliability or scoped access.
