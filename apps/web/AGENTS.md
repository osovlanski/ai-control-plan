# Agent Guidance — apps/web

Scoped to `@agent-plane/web`. The repository root `AGENTS.md` still applies.

- The operator console is `OrbitalBoard.tsx` plus `src/board/` (`CommandBar`, `Inspector`, `OrbitalField`, `TaskRegister`, `readouts.tsx`). `useBoard()` in `OrbitalBoard.tsx` is the single read of kernel state; do not add a store, and do not recompute kernel state client-side. Every view shares its one read cycle (`board/useBoard.ts`), which keeps only the plane's last good answer. `orbital.ts` and `board/execution.ts` derive layout and view state only.
- `pnpm --filter @agent-plane/web test:e2e` (chromium) is the acceptance surface. Visual regression is `pnpm --filter @agent-plane/web visual`. Update visual baselines only for an intentionally visual change, and say so in the change description.
- `demo:a` / `demo:a5` / `demo:b` are deterministic: injected clock, no credentials, no quota spend. They are the runtime evidence for scheduler-facing UI work.
- Scope e2e locators to a container. Ambiguous top-level text matches are the recurring failure in this package.
- Polls go through `board/poll.ts` (pauses while the tab is hidden, waits out a 429). On the private Web link the plane allows 120 reads a minute per session by default; `e2e/polling-budget.spec.ts` holds the app to it, so a new 4 s loop needs a reason.
