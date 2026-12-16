#!/usr/bin/env node
/* global process, setTimeout */
// A stand-in for `codex app-server --listen stdio://` (0.154.0 JSONL framing) used by the
// rate-limit probe tests. FAKE_CODEX_MODE picks the behaviour; every secret-looking value is a
// FAKE-*-not-real marker the tests assert never leaves the child.
import { appendFileSync } from "node:fs";

const mode = process.env.FAKE_CODEX_MODE ?? "ok";
const log = process.env.FAKE_CODEX_LOG;
if (process.argv[2] !== "app-server" || process.argv[3] !== "--listen" || process.argv[4] !== "stdio://") process.exit(64);
process.stderr.write("auth token FAKE-stderr-token-not-real\n");
if (mode === "crash") process.exit(3);

const window = (usedPercent, mins, resetsAt) => ({ usedPercent, windowDurationMins: mins, resetsAt });
const snapshot = (limitId, primary, secondary, reached = null) => ({
  limitId, limitName: null, normalModelSlug: null, primary, secondary,
  credits: { hasCredits: true, unlimited: false, balance: "FAKE-balance-not-real" },
  individualLimit: null, spendControlReached: null, planType: "plus", rateLimitReachedType: reached,
});
const results = {
  ok: {
    ordinaryUsageAllowed: true,
    rateLimits: snapshot("codex", window(42, 300, 1797440000), window(7, 10080, 1797900000)),
    rateLimitsByLimitId: null, rateLimitResetCredits: null,
    accountId: "FAKE-account-id-not-real",
    rateLimitUpsell: { banner: "FAKE-upsell-not-real" },
  },
  multi: {
    ordinaryUsageAllowed: false,
    rateLimits: snapshot("codex", window(100, 300, 1797440000), null, "rate_limit_reached"),
    rateLimitsByLimitId: {
      codex: snapshot("codex", window(100, 300, 1797440000), window(61, 10080, null), "rate_limit_reached"),
      codex_other: snapshot(null, window(3, 300, null), null),
    },
    rateLimitResetCredits: null, accountId: "FAKE-account-id-not-real", rateLimitUpsell: null,
  },
  empty: { ordinaryUsageAllowed: null, rateLimits: snapshot(null, null, null), rateLimitsByLimitId: null, rateLimitResetCredits: null, accountId: null, rateLimitUpsell: null },
};

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let end;
  while ((end = buffer.indexOf("\n")) >= 0) {
    const line = buffer.slice(0, end);
    buffer = buffer.slice(end + 1);
    if (!line.trim()) continue;
    const frame = JSON.parse(line);
    if (log) appendFileSync(log, JSON.stringify({ method: frame.method, params: frame.params }) + "\n");
    const reply = (body) => process.stdout.write(JSON.stringify({ id: frame.id, ...body }) + "\n");
    const notify = (method, params) => process.stdout.write(JSON.stringify({ method, params }) + "\n");
    if (mode === "run" && frame.method === "thread/start") reply({ result: { thread: { id: "FAKE-thread" } } });
    else if (mode === "run" && frame.method === "turn/start") {
      reply({ result: { turn: { id: "FAKE-turn" } } });
      // What 0.154.0 sends during a turn: account-scoped (no threadId), sparse snapshots.
      const limits = (primary, reached = null) => notify("account/rateLimits/updated", { rateLimits: snapshot("codex", primary, null, reached) });
      setTimeout(() => {
        limits(window(42, 300, 1797440000));
        limits(window(93, 300, 1797440000));
        limits(window(100, 300, 1797440000), "rate_limit_reached");
        notify("turn/completed", { threadId: "FAKE-thread", turn: { id: "FAKE-turn", status: "failed", error: { message: "You've hit your usage limit." } } });
      }, 20);
    }
    else if (frame.method === "initialize") reply({ result: { userAgent: "fake/0.154.0", codexHome: "/nonexistent", platformFamily: "unix", platformOs: "linux" } });
    else if (frame.method === "account/rateLimits/read") {
      if (mode === "hang") continue;
      if (mode === "garbage") { process.stdout.write("not json FAKE-garbage-not-real\n"); continue; }
      if (mode === "unauth") reply({ error: { code: -32600, message: "codex account authentication required to read rate limits" } });
      else if (mode === "error") reply({ error: { code: -32603, message: "internal FAKE-server-detail-not-real" } });
      else reply({ result: results[mode] });
    }
  }
});
