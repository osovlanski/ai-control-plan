# Offline Lab evidence ledger

Use `LabEvidenceStore` with a dedicated canonical absolute directory owned by the current user and mode 0700. It creates `lab-evidence.sqlite` with mode 0600, refuses linked or foreign files, and never opens the Plane database. Keep the directory private and under trusted control. There are no timers, adapters or API routes.

Each append stores one closed, sanitized case batch and indexes every trial ID in a single immediate transaction. A duplicate batch or reused trial aborts the transaction. Scope includes exact proposal and target, tool and access declaration, resolution, requested and reported effort, fixture, suite, manifest and grader hashes. Slots within a batch are unique by window and case. A trial's fixture ID identifies the shared suite fixture. Fold any retries into the slot and count them in attempts and spend. Transport reservations and crash recovery are separate from finalized evidence.

The store accepts synthetic or measured entries within a homogeneous batch. Imported historical aggregates and unattempted slots cannot generate observations. Keep raw prompts, account identifiers, answer keys and provider output outside this database.

`record` returns a SHA-256 receipt over canonical JSON. `read` checks the payload against the saved digest and revalidates the batch. This catches corruption. The digest alone cannot authenticate a writer who can change both fields. Keep a trusted receipt independently, verify the proposal against current owner approvals, and check provenance, expiry and applicability at the caller's clock before shadow comparison. Neither storing nor acknowledging evidence grants access, authority to dispatch or permission to spend.

Run `pnpm --filter @agent-plane/api exec vitest run test/evidence-store.test.ts` to exercise real SQLite files, concurrent connections, rollback, restart and corruption handling using synthetic cases.
