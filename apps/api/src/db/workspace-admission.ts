import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Db } from "./index.js";

// Storage only. No operator endpoint, authorization, execution fence or idle proof.
// The future custodian must verify prerequisites before recording a transition.
// An audit receipt is historical evidence, never permission to execute work.
type Prior = "open" | "closed";
type Phase = Prior | "closing" | "sealed";
type State = { workspace: string; epoch: string; generation: number; phase: Phase; prior: Prior };
const edges = {
  close: ["open", "closing"],
  settle: ["closing", "closed"],
  seal: ["closed", "sealed"],
  unseal: ["sealed", "closed"],
  reopen: ["closed", "open"],
} as const;

type Request = { workspace: string; operation: string; actor: string; reason: string } & (
  | { action: "initialize"; expected: null; prior: Prior }
  | { action: keyof typeof edges | "restore"; expected: State }
);
type Event = { request: Request; state: State; at: string };
type Row = { generation: number; operation: string; event: string };

// Use short operator identifiers and reason codes, never free-form transcripts.
function validate(r: Request) {
  for (const value of [r.workspace, r.operation, r.actor, r.reason]) {
    if (typeof value !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9_.:@/-]{0,127}$/.test(value)) {
      throw new Error("invalid admission metadata");
    }
  }
  const keys = ["action", "actor", "expected", "operation", "reason", "workspace"];
  if (r.action === "initialize") keys.push("prior");
  if (!isDeepStrictEqual(Object.keys(r).sort(), keys.sort())) throw new Error("invalid admission request");
}

function advance(current: State | null, r: Request, epoch: string): State {
  validate(r);
  if (!isDeepStrictEqual(current, r.expected)) throw new Error("stale admission request");
  if (r.action === "initialize") {
    if (current || r.expected !== null || (r.prior !== "open" && r.prior !== "closed")) {
      throw new Error("invalid admission initialization");
    }
    return { workspace: r.workspace, epoch, generation: 1, phase: "closed", prior: r.prior };
  }
  if (!current || r.workspace !== current.workspace) throw new Error("wrong admission workspace");
  const generation = current.generation + 1;
  // A restore requires independent offline custody. Retain any seal.
  if (r.action === "restore") {
    if (current.phase !== "closed" && current.phase !== "sealed") throw new Error("restore requires hold");
    return { ...current, epoch, generation };
  }
  if (!Object.hasOwn(edges, r.action)) throw new Error("unknown admission action");
  const [from, phase] = edges[r.action];
  if (current.phase !== from || (phase === "open" && current.prior !== "open")) {
    throw new Error("invalid admission transition");
  }
  return { ...current, generation, phase };
}

// Reconstruct from the beginning, including on idempotent retries. A missing
// settlement or inconsistent singleton must never turn into a successful replay.
function inspect(db: Db, workspace: string, operation?: string) {
  const head = db.prepare("SELECT * FROM workspace_admission").all() as
    { singleton: number; generation: number; snapshot: string }[];
  let state: State | null = null;
  let receipt: Event | undefined;
  let last: string | undefined;
  const epochs = new Set<string>();
  for (const row of db.prepare<[], Row>("SELECT * FROM admission_audit ORDER BY generation").iterate()) {
    const { request, state: saved, at } = JSON.parse(row.event) as Event;
    const next: State = advance(state, request, saved.epoch);
    if (request.action === "restore" || request.action === "initialize") {
      if (typeof saved.epoch !== "string" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(saved.epoch)
          || epochs.has(saved.epoch)) throw new Error("invalid admission epoch");
      epochs.add(saved.epoch);
    }
    if (next.workspace !== workspace || next.generation !== row.generation || request.operation !== row.operation
        || !isDeepStrictEqual(next, saved) || new Date(at).toISOString() !== at
        || JSON.stringify({ request, state: saved, at }) !== row.event) {
      throw new Error("invalid admission history");
    }
    state = next;
    last = row.event;
    if (operation === row.operation) receipt = { request, state, at };
  }
  if (state ? head.length !== 1 || head[0]?.singleton !== 1 || head[0].generation !== state.generation
      || head[0].snapshot !== last : head.length !== 0) throw new Error("inconsistent admission snapshot");
  return { state, receipt };
}

export function readAdmission(db: Db, workspace: string): State {
  return db.transaction(() => {
    const { state } = inspect(db, workspace);
    if (!state) throw new Error("admission uninitialized");
    return state;
  })();
}

/** `prove` runs in the same transaction, right before a new transition is written. Throwing leaves everything as it was. */
export function recordAdmission(db: Db, request: Request, prove?: () => void) {
  if (db.inTransaction) throw new Error("admission requires an independent writer transaction");
  return db.transaction(() => {
    validate(request);
    const { state, receipt } = inspect(db, request.workspace, request.operation);
    if (receipt) {
      if (!isDeepStrictEqual(receipt.request, request)) throw new Error("admission operation conflict");
      return { generation: receipt.state.generation, replay: true };
    }
    const next = advance(state, request, randomUUID());
    prove?.();
    const event = JSON.stringify({ request, state: next, at: new Date().toISOString() });
    const audit = db.prepare("INSERT INTO admission_audit (generation, operation, event) VALUES (?, ?, ?)")
      .run(next.generation, request.operation, event);
    const snapshot = db.prepare(`INSERT INTO workspace_admission (singleton, generation, snapshot) VALUES (1, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET generation = excluded.generation, snapshot = excluded.snapshot`)
      .run(next.generation, event);
    if (audit.changes !== 1 || snapshot.changes !== 1) throw new Error("incomplete admission write");
    return { generation: next.generation, replay: false };
  }).immediate();
}
