# Signed offline ingestion

Use the tests as a runnable example with `pnpm --filter @agent-plane/api exec vitest run test/signed-rehearsal.test.ts`.

1. Bind the synthetic schedule to the execution scope using `rehearsalTargetHash`. Keep the manifest, grader and tool access pinned. Finish the declared windows in the offline scheduler.
2. Collect grades for one family keyed by the final answered claim. Only simulator resolution is supported. Keep answer keys and transcripts outside the ledger.
3. Have a trusted reviewer inspect and sign the schedule, stored attempts, scope and grades using `signRehearsal`. Supply the Ed25519 verification key independently of the message.
4. Call `ingestRehearsal` with the same inputs, the signature and pinned public key. It reconstructs timestamps and per-case attempts from scheduler rows and inserts an immutable synthetic batch. A second insert is rejected.

The signature authenticates the reviewed snapshot. It cannot attest to provider execution or prove the reviewer graded correctly. The caller must retain the signed material for re-verification. Incomplete campaigns and ambiguous settlements stay out of this path. A signed synthetic receipt remains display-only in shadow comparison.
