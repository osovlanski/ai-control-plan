import { expect, it } from "vitest";
import { openDb } from "../src/db/index.js";
import { readAdmission, recordAdmission } from "../src/db/workspace-admission.js";
import { TaskAdmission } from "../src/modules/task-admission.js";

it("requires an original open generation inside the task writer transaction", () => {
  const db = openDb(":memory:");
  try {
    const workspace = "personal";
    const gate = new TaskAdmission(db, workspace);
    const owner = { workspace, actor: "operator", reason: "fixture" };
    const early = gate.capture();
    recordAdmission(db, { ...owner, operation: "init", action: "initialize", prior: "open", expected: null });
    const move = (action: "close" | "settle" | "reopen", operation: string) =>
      recordAdmission(db, { ...owner, operation, action, expected: readAdmission(db, workspace) });
    move("reopen", "start");
    const ticket = gate.capture();
    const check = db.transaction((permit?: typeof ticket) => gate.checkInsert(permit));
    expect(() => gate.checkInsert(ticket)).toThrow();
    expect(() => check.immediate()).toThrow();
    expect(() => check.immediate(early)).toThrow();
    check.immediate(ticket);
    move("close", "stop");
    expect(() => check.immediate(ticket)).toThrow();
    move("settle", "drained");
    move("reopen", "restart");
    expect(() => check.immediate(ticket)).toThrow();
    check.immediate(gate.capture());
  } finally { db.close(); }
});
