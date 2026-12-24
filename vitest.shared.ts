/**
 * One limit for every test and hook in the repository, whatever machine runs it. The slowest test took 15 s on
 * the slowest CI runner seen (2026-12-24), where Vitest's own 5 s default failed tests that were only slow.
 * Do not raise it per test: a test that needs longer is waiting for the wrong thing.
 */
export const TEST_LIMIT_MS = 30_000;

/** The longest a test waits for a state. Below the test limit, so the failure names what it waited for. */
export const WAIT_LIMIT_MS = 25_000;

export const limits = {
  testTimeout: TEST_LIMIT_MS,
  hookTimeout: TEST_LIMIT_MS,
  expect: { poll: { timeout: WAIT_LIMIT_MS } },
};
