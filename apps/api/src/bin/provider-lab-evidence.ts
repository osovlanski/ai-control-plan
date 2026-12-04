import { readFileSync } from "node:fs";
import { parseArgs } from "node:util";
import Ajv from "ajv";

interface Observation {
  benchmark: string;
  task: string;
  route: string;
  model: string;
  account: string;
  effort?: string;
  source: string;
  tasks: number;
  accepted: number;
  blocked: number;
  elapsedMs?: number;
  p95Ms?: number;
  firstPass?: number;
  manualReviewMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cost?: { usd: number; basis: "reported" | "estimated" };
  approval?: { covered: number; required: number; falseFlags?: number };
  note?: string;
}

const count = { type: "integer", minimum: 0 };
const label = { type: "string", minLength: 1, maxLength: 300, pattern: "^[^\\r\\n]+$" };
const ajv = new Ajv();
const validate = ajv.compile<Observation[]>({
  type: "array", minItems: 1,
  items: {
    type: "object", additionalProperties: false,
    required: ["benchmark", "task", "route", "model", "account", "source", "tasks", "accepted", "blocked"],
    properties: {
      benchmark: label, task: label, route: label, model: label, account: label,
      effort: label, source: label, note: label,
      tasks: { type: "integer", minimum: 1 }, accepted: count, blocked: count, elapsedMs: count,
      p95Ms: count, firstPass: count, manualReviewMs: count, inputTokens: count, outputTokens: count,
      cost: { type: "object", additionalProperties: false, required: ["usd", "basis"], properties: {
        usd: { type: "number", minimum: 0 }, basis: { enum: ["reported", "estimated"] },
      } },
      approval: { type: "object", additionalProperties: false, required: ["covered", "required"], properties: {
        covered: count, required: count, falseFlags: count,
      } },
    },
  },
});

const cell = (value: string) => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll("|", "&#124;");

function render(rows: Observation[]) {
  const groups = new Map<string, Observation[]>();
  for (const row of rows) {
    const arms = groups.get(row.benchmark) ?? [];
    arms.push(row);
    groups.set(row.benchmark, arms);
  }
  const lines = ["# Provider lab evidence", "",
    "Rows are historical observations. Compare only arms in the same benchmark. A blocked task had no evaluable output. Unknown prices and usage stay unknown.", ""];
  for (const [benchmark, arms] of groups) {
    lines.push(`## ${cell(benchmark)}`, "",
      "| Task | Route | Model | Account | Effort | Accepted / total | Blocked | Wall time (s) | Run USD | USD per accepted task | Approval coverage | False approval flags |",
      "|---|---|---|---|---|---:|---:|---:|---:|---:|---:|---:|");
    for (const arm of arms) {
      const cost = arm.cost ? `$${arm.cost.usd} (${arm.cost.basis})` : "Unknown";
      const perTask = arm.accepted && arm.cost ? `$${(arm.cost.usd / arm.accepted).toPrecision(5)} (${arm.cost.basis})` : "—";
      const approval = arm.approval ? `${arm.approval.covered}/${arm.approval.required}` : "—";
      const elapsed = arm.elapsedMs === undefined ? "—" : (arm.elapsedMs / 1000).toFixed(3);
      lines.push(`| ${[arm.task, arm.route, arm.model, arm.account, arm.effort ?? "—"].map(cell).join(" | ")} | ${arm.accepted}/${arm.tasks} | ${arm.blocked} | ${elapsed} | ${cost} | ${perTask} | ${approval} | ${arm.approval?.falseFlags ?? "—"} |`);
    }
    lines.push("");
    for (const arm of arms) {
      const details = [
        arm.p95Ms === undefined ? "" : `p95 ${arm.p95Ms} ms`,
        arm.firstPass === undefined ? "" : `first-pass acceptance ${arm.firstPass}/${arm.tasks}`,
        arm.manualReviewMs === undefined ? "" : `manual review ${arm.manualReviewMs} ms`,
        arm.inputTokens === undefined ? "" : `input tokens ${arm.inputTokens}`,
        arm.outputTokens === undefined ? "" : `output tokens ${arm.outputTokens}`,
      ].filter(Boolean);
      lines.push(`- ${cell(arm.route)} · ${cell(arm.model)}${arm.effort ? ` · ${cell(arm.effort)}` : ""} · ${cell(arm.source)}${arm.note ? `. ${cell(arm.note)}` : ""}${details.length ? `. ${details.join(", ")}` : ""}`);
    }
    lines.push("");
  }
  return lines.join("\n") + "\n";
}

try {
  const { values } = parseArgs({ options: { input: { type: "string", multiple: true } } });
  if (!values.input?.length) throw new Error("Usage: pnpm provider:lab:evidence --input /path/to/evidence.json [--input ...]");
  const rows: Observation[] = [];
  const seen = new Set<string>();
  const benchmarkTasks = new Map<string, string>();
  for (const path of values.input) {
    const input: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!validate(input)) throw new Error(`Invalid evidence in ${path}: ${ajv.errorsText(validate.errors)}`);
    for (const row of input) {
      if (row.accepted + row.blocked > row.tasks || (row.firstPass ?? 0) > row.accepted
        || (row.approval && row.approval.covered > row.approval.required)) {
        throw new Error(`Inconsistent result counts in ${path}`);
      }
      const task = benchmarkTasks.get(row.benchmark);
      if (task && task !== row.task) throw new Error(`Mixed task families in benchmark ${row.benchmark}`);
      benchmarkTasks.set(row.benchmark, row.task);
      const key = JSON.stringify([row.benchmark, row.route, row.model, row.account, row.effort ?? ""]);
      if (seen.has(key)) throw new Error(`Duplicate benchmark arm in ${path}`);
      seen.add(key);
      rows.push(row);
    }
  }
  process.stdout.write(render(rows));
} catch (error) {
  console.error(error instanceof Error ? error.message : "Provider evidence failed.");
  process.exitCode = 1;
}
