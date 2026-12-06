import { parseArgs, stripVTControlCharacters } from "node:util";
import {
  AUTOPILOT_STATE_SCHEMA_VERSION, redactSecrets,
  type AutopilotStateV1, type Schedule, type ScheduleOccurrence,
} from "@agent-plane/core";
import type { AcceptanceRun } from "../../api/src/modules/acceptance-run.js";
import { renderMorningReport, type MorningReport } from "../../api/src/modules/autopilot-report.js";
import { renderScope, type ScopeItem, type ScopeSummary } from "../../api/src/modules/autopilot-scope.js";
import { PlaneError, type ConnectOptions, type PlaneClient } from "./client.js";

interface ReadDeps {
  connect(capability: "tasks.read" | "schedules.read", options: ConnectOptions): PlaneClient;
  out(text: string): void;
  err(text: string): void;
}

type Group = "autopilot" | "schedule";
const optionsHelp = `Options: --json, --api <origin>, --credential <path>, -h, --help
Exit codes: 0 ok, 1 failure, 2 usage.`;

export const AUTOPILOT_USAGE = `usage: aos autopilot <command> [options]

  status                  current state and recent attempt IDs (GET /api/autopilot/state)
  acceptance <attemptId>  recorded acceptance runs (GET /api/autopilot/attempts/:id/acceptance)
  report [--window <id>] [--scope [--day YYYY-MM-DD]]
                           morning report for the selected or latest opened window
                           (GET /api/autopilot/report). --scope adds the backlog
                           estimate (GET /api/autopilot/scope). --day sets the UTC baseline
                           for items added since the start of that day.
                           A scope failure preserves the report and exits 1.
  retro [--since <date|Nd>] non-pass outcomes grouped by stored reason, each cited
                          (GET /api/autopilot/retro, API 2.27; aos autopilot retro --help)

Capability: tasks.read.
${optionsHelp}`;

export const SCHEDULE_USAGE = `usage: aos schedule <command> [options]

  ls                      list recurring schedules (GET /api/schedules)
  show <id>               inspect a schedule and recent occurrences (GET /api/schedules/:id)

Capability: schedules.read.
${optionsHelp}`;

function parse(argv: string[]) {
  return parseArgs({ args: argv, allowPositionals: true, options: {
    json: { type: "boolean" },
    window: { type: "string" },
    scope: { type: "boolean" },
    day: { type: "string" },
    api: { type: "string" },
    credential: { type: "string" },
    help: { type: "boolean", short: "h" },
  } });
}

function autopilotText(state: AutopilotStateV1): string {
  return [
    `Autopilot ${state.status} · observed ${state.observedAt}`,
    state.stopReason && `Stop reason: ${state.stopReason}`,
    state.window ? `Window ${state.window.id}: ${state.window.charged}/${state.window.maxItems} charged · closes ${state.window.closesAt}${state.window.exhaustedByRestore ? " · exhausted after restore" : ""}` : "No current window.",
    state.nextWindowOpensAt && `Next window: ${state.nextWindowOpensAt}`,
    state.currentAttempt && `Current attempt: ${state.currentAttempt.id} · ${state.currentAttempt.itemId} · ${state.currentAttempt.state}`,
    state.restore.pending && "Restore reconciliation pending.",
    ...state.settingProblems.map(problem => `${problem.setting}: ${problem.detail}`),
    ...state.dispatcher.problems.map(problem => `Dispatcher: ${problem}`),
    state.recentAttempts.length ? "Recent attempts:" : "No recent attempts.",
    ...state.recentAttempts.map(attempt => `  ${attempt.id} · ${attempt.itemId} #${attempt.attemptNo} · ${attempt.state}${attempt.reason ? ` · ${attempt.reason}` : ""}`),
  ].filter(Boolean).join("\n");
}

function acceptanceText(runs: AcceptanceRun[]): string {
  if (!runs.length) return "No acceptance runs recorded for this attempt.";
  return runs.map(run => [
    `${run.id} · run #${run.runNo} · ${run.state}`,
    run.sha && `  Candidate: ${run.sha}`,
    run.reason && `  Reason: ${run.reason}`,
    ...run.commands.map(command => `  ${command.status}${command.exitCode == null ? "" : ` (${command.exitCode})`}: ${command.run}`),
  ].filter(Boolean).join("\n")).join("\n\n");
}

function scheduleLine(schedule: Schedule): string {
  return `${schedule.scheduleId} · ${schedule.enabled ? "enabled" : "disabled"} · ${schedule.cron} (${schedule.timezone}) · ${schedule.intent.goal.replace(/\s+/g, " ")}`;
}

export async function runOperatorRead(group: Group, argv: string[], deps: ReadDeps): Promise<number> {
  const help = group === "autopilot" ? AUTOPILOT_USAGE : SCHEDULE_USAGE;
  const usage = (message?: string) => {
    deps.err(message ? `${message}\n\n${help}` : help);
    return 2;
  };
  let parsed: ReturnType<typeof parse>;
  try { parsed = parse(argv); } catch (e) { return usage(e instanceof Error ? e.message : String(e)); }
  const { values, positionals: [command, id, ...extra] } = parsed;
  if (values.help || command === "help") { deps.out(help); return 0; }
  if (!command) return usage();
  const list = command === (group === "autopilot" ? "status" : "ls");
  const detail = command === (group === "autopilot" ? "acceptance" : "show");
  const report = group === "autopilot" && command === "report";
  if (!list && !detail && !report) return usage(`Unknown command: ${command}`);
  if (detail && !id) return usage(`aos ${group} ${command} requires an ID`);
  if (values.window !== undefined && (!report || !values.window.trim())) return usage("--window requires a window ID and goes with aos autopilot report");
  if (values.scope && !report) return usage("--scope goes with aos autopilot report");
  if (values.day !== undefined && (!report || !values.scope || !/^\d{4}-\d{2}-\d{2}$/.test(values.day))) {
    return usage("--day requires YYYY-MM-DD and goes with aos autopilot report --scope");
  }
  if ((list || report) && id !== undefined) return usage(`aos ${group} ${command} takes no argument`);
  if (extra.length) return usage(`Unexpected argument: ${extra[0]}`);

  const print = (data: unknown, format: () => string) =>
    deps.out(redactSecrets(values.json ? JSON.stringify(data, null, 2) : stripVTControlCharacters(format())));
  try {
    const client = deps.connect(group === "autopilot" ? "tasks.read" : "schedules.read", { api: values.api, credential: values.credential });
    const encoded = encodeURIComponent(id ?? "");
    if (report) {
      const query = values.window === undefined ? "" : `?${new URLSearchParams({ windowId: values.window })}`;
      const data = await client.request<MorningReport>("GET", `/api/autopilot/report${query}`);
      if (!values.scope) {
        print(data, () => renderMorningReport(data));
        return 0;
      }
      const scopeQuery = values.day === undefined ? "" : `?${new URLSearchParams({ day: values.day })}`;
      let scope: { day: string; backlogSha: string; scope: ScopeSummary; items: ScopeItem[] };
      try {
        scope = await client.request<typeof scope>("GET", `/api/autopilot/scope${scopeQuery}`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        print({ report: data, scope: { error: message } }, () =>
          `${renderMorningReport(data)}\n\nScope (estimate): not available (${message})`);
        deps.err(redactSecrets(stripVTControlCharacters(`aos autopilot report: scope: ${message}`)));
        return 1;
      }
      print({ report: data, scope }, () => `${renderMorningReport(data)}\n\n${renderScope(scope.scope, scope.day)}`);
    } else if (group === "autopilot" && list) {
      const state = await client.request<AutopilotStateV1>("GET", "/api/autopilot/state");
      if (state?.schemaVersion !== AUTOPILOT_STATE_SCHEMA_VERSION) throw new PlaneError("Unsupported Autopilot state contract");
      print(state, () => autopilotText(state));
    } else if (group === "autopilot") {
      const data = await client.request<{ runs: AcceptanceRun[] }>("GET", `/api/autopilot/attempts/${encoded}/acceptance`);
      if (!Array.isArray(data?.runs)) throw new PlaneError("The plane did not return acceptance runs");
      print(data, () => acceptanceText(data.runs));
    } else if (list) {
      const schedules = await client.request<Schedule[]>("GET", "/api/schedules");
      if (!Array.isArray(schedules)) throw new PlaneError("The plane did not return a schedule list");
      print(schedules, () => schedules.length ? schedules.map(scheduleLine).join("\n") : "No schedules.");
    } else {
      const schedule = await client.request<Schedule & { occurrences: ScheduleOccurrence[]; queuedOccurrences: ScheduleOccurrence[] }>("GET", `/api/schedules/${encoded}`);
      print(schedule, () => [
        scheduleLine(schedule),
        `Next fire: ${schedule.nextFireAt ?? "none"} · Overlap: ${schedule.overlap} · Queued: ${schedule.queuedCount}`,
        ...schedule.occurrences.map(occurrence => `  ${occurrence.occurrenceAt} · ${occurrence.outcome}${occurrence.taskId ? ` · ${occurrence.taskId}` : ""}`),
      ].join("\n"));
    }
    return 0;
  } catch (e) {
    const message = e instanceof PlaneError && e.status === 404
      ? group === "schedule" && detail ? `Unknown schedule ${JSON.stringify(id)}.`
        : report && values.window !== undefined ? `No report for window ${JSON.stringify(values.window)} on the connected plane.`
          : "This route is unavailable on the connected plane."
      : e instanceof Error ? e.message : String(e);
    deps.err(redactSecrets(stripVTControlCharacters(`aos ${group} ${command}: ${message}`)));
    return 1;
  }
}
