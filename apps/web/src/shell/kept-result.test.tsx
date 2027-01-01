import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { TaskDetail, TaskEvent } from "../api.js";
import type { Snapshot } from "../board/Inspector.js";
import { MissionConversation } from "./MissionShell.js";

const run = (id: string, assistant_id: string, outcome: "winner" | "rejected" | null, minute: number) =>
  ({ id, assistant_id, state: "COMPLETED", usage: null, outcome, started_at: `2026-12-31T10:0${minute}:00Z`, ended_at: "2026-12-31T10:09:00Z" });
const event = (run_id: string, assistant_id: string, seq: number, type: string, payload: Record<string, unknown>): TaskEvent =>
  ({ run_id, assistant_id, seq, ts: `2026-12-31T10:08:0${seq}Z`, type, phase: null, summary: String(payload.text ?? type), payload }) as unknown as TaskEvent;

const chat = (kept: "claude-code" | "codex" | null) => {
  const of = (id: string) => kept === null ? null : kept === id ? "winner" as const : "rejected" as const;
  const events = [
    event("r1", "claude-code", 1, "file.changed", { path: "a.ts" }),
    event("r1", "claude-code", 2, "message", { text: "Claude moved the check." }),
    event("r2", "codex", 3, "file.changed", { path: "b.ts" }),
    event("r2", "codex", 4, "file.changed", { path: "c.ts" }),
    event("r2", "codex", 5, "message", { text: "Codex added a lock." }),
  ];
  const detail = { id: "T-1", goal: "Fix the double answer", state: "COMPLETED", profile: "auto", repo_path: null, envelope: {}, active: false,
    runs: [run("r1", "claude-code", of("claude-code"), 0), run("r2", "codex", of("codex"), 1)], verification: null } as unknown as TaskDetail;
  return renderToStaticMarkup(<MissionConversation task={{ id: "T-1", goal: detail.goal, state: "COMPLETED", profile: "auto", createdAt: "2026-12-31T10:00:00Z", updatedAt: "" } as never}
    snapshot={{ detail, events, sessions: [], routing: [], unavailable: [] } as unknown as Snapshot} failure={null} onChanged={() => undefined} detailsOpen={false} onToggleDetails={() => undefined} />);
};

it("the chat ends with the result that was kept, whoever finished last", () => {
  const claude = chat("claude-code");
  expect(claude).toContain("Claude moved the check.");
  expect(claude).not.toContain("Codex added a lock.");
  expect(claude).toContain(">Claude<");
  expect(claude).toContain("1 file<");

  const codex = chat("codex");
  expect(codex).toContain("Codex added a lock.");
  expect(codex).toContain("2 files<");
  expect(codex).not.toContain("Claude moved the check.");
});

it("without a choice it is the latest result, as before", () => {
  expect(chat(null)).toContain("Codex added a lock.");
});
