/**
 * `aos autopilot retro` (G5): the plane's cited retro (`GET /api/autopilot/retro`, API 2.27),
 * printed. The plane does the grouping; this prints it and lints it: every outcome line must cite
 * `[taskId/attemptId/runNo]`, and output that fails the lint is refused, not printed. Below the
 * plane's evidence floor the text is exactly `insufficient evidence`.
 */
import { parseArgs, stripVTControlCharacters } from "node:util";
import { redactSecrets } from "@agent-plane/core";
import type { AutopilotRetro, RetroCitation, RetroGroup } from "../../api/src/modules/autopilot-retro.js";
import { PlaneError, type ConnectOptions, type PlaneClient } from "./client.js";

export interface RetroDeps {
  connect(capability: "tasks.read", options: ConnectOptions): PlaneClient;
  out(text: string): void;
  err(text: string): void;
  now?: () => Date;
}

export const RETRO_USAGE = `usage: aos autopilot retro [--since <date|Nd>] [--until <date>] [options]

  Non-pass outcomes of the Autopilot attempts created in the window, grouped by the reason the
  plane stored, each cited as [taskId/attemptId/runNo] (GET /api/autopilot/retro, API 2.27).
  --since defaults to 7d (seven days ago). Fewer than 3 attempts prints "insufficient evidence".

Capability: tasks.read.
Options: --json, --api <origin>, --credential <path>, -h, --help
Exit codes: 0 ok, 1 failure (including a line without a citation), 2 usage.`;

export const INSUFFICIENT = "insufficient evidence";
/** One citation: three non-empty segments, `-` standing for no task or an attempt-level outcome. */
const CITATION = /\[([^/\]\s]+)\/([^/\]\s]+)\/([^/\]\s]+)\]/;

export const citation = (c: RetroCitation) => `[${c.taskId ?? "-"}/${c.attemptId}/${c.runNo ?? "-"}]`;

const reasonText = (g: Pick<RetroGroup, "source" | "state" | "reason">) =>
  `${g.source} ${g.state}: ${g.reason ?? "no reason recorded"}`;

/** Text for `aos autopilot retro`. Outcome lines are indented and each carries its citation. */
export function retroText(r: AutopilotRetro): string {
  if (!r.sufficient) return INSUFFICIENT;
  const outcomes = r.groups.reduce((n, g) => n + g.count, 0);
  const lines = [
    `Retro ${r.since} to ${r.until}: ${r.attempts.length} attempts (${r.passedAttempts} with a passing acceptance run), ${outcomes} non-pass outcomes in ${r.groups.length} reasons.`,
    r.topReason
      ? `Top reason: ${reasonText(r.topReason)} (${r.topReason.count})${r.topReasonTiedWith ? `, tied with ${r.topReasonTiedWith} other reason${r.topReasonTiedWith === 1 ? "" : "s"}: no single top reason yet` : ""}`
      : "No non-pass outcome in the window.",
  ];
  for (const g of r.groups) {
    lines.push("", `${reasonText(g)} (${g.count})`);
    for (const o of g.outcomes) lines.push(`  ${citation(o.cite)} ${o.itemId} attempt ${o.attemptNo} · ${o.at}`);
  }
  return lines.join("\n");
}

/** The lines that fail the citation lint: every indented (outcome) line must cite all three ids. */
export function lintRetro(text: string): string[] {
  if (text === INSUFFICIENT) return [];
  return text.split("\n").filter((line) => line.startsWith(" ") && !CITATION.test(line));
}

function sinceOf(value: string | undefined, now: Date): string | undefined {
  const v = value ?? "7d";
  const days = /^([1-9]\d{0,2})d$/.exec(v);
  if (days) return new Date(now.getTime() - Number(days[1]) * 86_400_000).toISOString();
  return /^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z)?$/.test(v) ? v : undefined;
}

export async function runRetro(argv: string[], deps: RetroDeps): Promise<number> {
  const usage = (message?: string) => { deps.err(message ? `${message}\n\n${RETRO_USAGE}` : RETRO_USAGE); return 2; };
  let parsed;
  try {
    parsed = parseArgs({ args: argv, allowPositionals: true, options: {
      since: { type: "string" }, until: { type: "string" }, json: { type: "boolean" },
      api: { type: "string" }, credential: { type: "string" }, help: { type: "boolean", short: "h" },
    } });
  } catch (e) { return usage(e instanceof Error ? e.message : String(e)); }
  const { values, positionals } = parsed;
  if (values.help) { deps.out(RETRO_USAGE); return 0; }
  if (positionals.length) return usage(`Unexpected argument: ${positionals[0]}`);
  const since = sinceOf(values.since, (deps.now ?? (() => new Date()))());
  if (!since) return usage("--since takes a UTC date (YYYY-MM-DD), a timestamp ending in Z, or Nd");
  const query = new URLSearchParams({ since, ...(values.until ? { until: values.until } : {}) });
  try {
    const r = await deps.connect("tasks.read", { api: values.api, credential: values.credential })
      .request<AutopilotRetro>("GET", `/api/autopilot/retro?${query}`);
    if (typeof r?.sufficient !== "boolean" || !Array.isArray(r.attempts) || (r.sufficient && !Array.isArray(r.groups))) {
      throw new PlaneError("The plane did not return the API 2.27 retro shape");
    }
    if (values.json) { deps.out(redactSecrets(JSON.stringify(r, null, 2))); return 0; }
    const text = stripVTControlCharacters(retroText(r));
    const uncited = lintRetro(text);
    if (uncited.length) throw new PlaneError(`citation lint failed, nothing printed: ${uncited.length} line(s) without [taskId/attemptId/runNo]`);
    deps.out(redactSecrets(text));
    return 0;
  } catch (e) {
    const message = e instanceof PlaneError && e.status === 404
      ? "This route is unavailable on the connected plane (it predates API 2.27)."
      : e instanceof Error ? e.message : String(e);
    deps.err(redactSecrets(stripVTControlCharacters(`aos autopilot retro: ${message}`)));
    return 1;
  }
}
