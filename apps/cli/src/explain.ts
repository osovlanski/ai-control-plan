export const EXPLAIN_USAGE = `usage: aos operator explain [--json] < shadow-plan.json
Read one offline preview from stdin (up to 4 MiB). No Plane connection or dispatch.
Exit 1 for invalid input. Rankings reflect the snapshot only.`;

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error("Invalid snapshot");
}
function record(x: unknown): Record<string, unknown> {
  check(x && typeof x === "object" && !Array.isArray(x));
  return x as Record<string, unknown>;
}
function list(x: unknown) {
  check(Array.isArray(x) && x.length <= 1024);
  return x as unknown[];
}
function one(x: unknown, options: string[]) {
  check(typeof x === "string" && options.includes(x));
  return x;
}
function label(x: unknown) {
  check(typeof x === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_./:@+[\]-]{0,127}$/.test(x));
  return x;
}
function target(row: Record<string, unknown>) {
  const t = record(row.target);
  return {provider: label(t.provider), selector: label(t.selector),
    effort: row.effort === null ? null : label(row.effort)};
}
function rank(x: unknown) {
  const r = record(x);
  check(typeof r.score === "number" && Number.isFinite(r.score) && r.score >= 0);
  return {...target(r), score:r.score};
}

const reasons = new Set([
  "missing or ambiguous vector", "incomplete or invalid vector", "vector outside validity window",
  "mandatory checks unverified", "safety unverified", "insufficient answers", "quality floor",
  "availability floor", "reliability floor", "latency limit", "assistant unavailable", "outside current scope",
  "selector unavailable", "assistant override", "model override", "context insufficient", "budget refused",
  "not approved for current scope", "effort unreported", "unqualified trials", "unknown", "denied", "blocked",
  "invalid-receipt", "missing-or-untrusted", "scope-mismatch", "display-only", "unverified-resolution", "screening-only",
  "mandatory-or-safety", "stale", "insufficient-confidence", "quota-unavailable-or-exceeded", "eligible-for-replay",
]);
function reason(x: unknown) {
  check(typeof x === "string");
  return reasons.has(x) ? x : "other policy filter";
}

// Project explicit fields only. Snapshots can contain prompts, account scope and free-form filter details.
export function readPreview(input: unknown) {
  const root = record(input);
  check(root.mode === "shadow");
  const plan = record(root.plan);
  const recommendation = one(plan.recommendation, ["single","split","none"]);
  const why = one(plan.reason, ["no-baseline-route","unknown-writes","no-split","missing-route",
    "mixed-billing","insufficient-evidence","lower-cost-after-overhead","no-clear-saving"]);
  check(recommendation === (why === "no-baseline-route" ? "none" : why === "lower-cost-after-overhead" ? "split" : "single"));
  const seen = new Set<string>();
  const phases = list(root.decisions).map(item=>{
    const d = record(item);
    const id = one(d.id, ["single","code","tests","review"]);
    check(!seen.has(id));
    seen.add(id);
    const profile = one(d.profile, ["balanced","quality","fast","economy","background","critical"]);
    const status = one(d.reason, ["ranked","no-eligible-vector","missing-batch","no-clear-winner"]);
    const c = d.comparison === null ? null : record(d.comparison);
    check(c ? c.mode === "shadow" && status !== "missing-batch" : status === "missing-batch");
    const proposed = c && c.proposed !== null ? rank(c.proposed) : null;
    const selected = id === "single" ? recommendation === "single" : recommendation === "split";
    check(!!proposed === (status === "ranked") && (!selected || proposed));
    const exclusions = c ? list(c.exclusions).map(x=>{
      const e = record(x);
      return {...target(e), reasons:list(e.reasons).map(reason)};
    }) : [];
    return {id, profile, status, selected, proposed, alternatives:c ? list(c.alternatives).map(rank) : [],
      exclusions, sensitive:c?.sensitive === true,
      evidence:c?.diagnostics === undefined ? [] : list(c.diagnostics).map(x=>reason(record(x).reason))};
  });
  check(seen.has("single") && (recommendation !== "split" || seen.size >= 3));
  return {mode:"shadow", recommendation, reason:why, phases};
}

function render(view: ReturnType<typeof readPreview>) {
  const name = (c: ReturnType<typeof target>) => c.provider + "/" + c.selector + " effort=" + (c.effort ?? "unspecified");
  const score = (c: ReturnType<typeof rank>) => name(c) + " score=" + c.score.toFixed(3);
  const lines = ["SHADOW · snapshot only · " + view.recommendation + " · " + view.reason];
  for (const p of view.phases) {
    lines.push(p.id + " (" + p.profile + ") " + (p.selected ? "recommended" : "comparison only") +
      " · " + (p.proposed ? score(p.proposed) : p.status));
    if (p.sensitive) lines.push("  sensitive to scoring weights");
    for (const a of p.alternatives) lines.push("  alternative " + score(a));
    for (const e of p.exclusions) lines.push("  excluded " + name(e) + " · " + e.reasons.join(", "));
    if (p.evidence.length) lines.push("  evidence in pin order · " + p.evidence.join(", "));
  }
  return lines.join("\n");
}

export async function explain(args: string[], input: AsyncIterable<Buffer> & {isTTY?: boolean},
  out: (s:string)=>void, err: (s:string)=>void) {
  if (args.includes("--help")) { out(EXPLAIN_USAGE); return 0; }
  if (input.isTTY || args[0] !== "explain" || args.length > 2 || (args.length === 2 && args[1] !== "--json")) {
    err(EXPLAIN_USAGE);
    return 2;
  }
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of input) {
      size += chunk.length;
      check(size <= 4 * 1024 * 1024);
      chunks.push(chunk);
    }
    const view = readPreview(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    out(args[1] ? JSON.stringify(view) : render(view));
    return 0;
  } catch {
    err("Cannot read shadow plan. Check format and size.");
    return 1;
  }
}
