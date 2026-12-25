/**
 * A reply to a running agent, on the path production uses: the Harness creates the session under the
 * plane's own id, the real ClaudeAdapter mints another id for its run, and the reply names the plane's.
 * Until 2026-12-25 nothing joined the two, so every reply was refused with `provider_session_unavailable`
 * while the agent was still working. Only the CLI process is a double here.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantId } from "@agent-plane/core";
import { ClaudeAdapter } from "@agent-plane/adapters";
import { bootRig, reaches, type Rig } from "./helpers/composer-cockpit.js";

type Query = NonNullable<ConstructorParameters<typeof ClaudeAdapter>[1]>;
interface Sent { uuid?: string; message: { content: unknown } }

/** A CLI that takes the goal, then waits for one reply, repeats it on stdout and finishes. */
function cli(received: Sent[]): Query {
  return ((params: { prompt: AsyncIterable<Sent>; options: { sessionId?: string } }) => (async function* () {
    const session_id = params.options.sessionId ?? "FAKE-session";
    yield { type: "system", subtype: "init", session_id, model: "FAKE-model", tools: [], skills: [], plugins: [], mcp_servers: [], cwd: "/" };
    let turn = 0;
    for await (const sent of params.prompt) {
      if (turn++ === 0) continue;
      received.push(sent);
      yield { type: "user", isReplay: true, uuid: sent.uuid, session_id, parent_tool_use_id: null, message: sent.message };
      break;
    }
    yield { type: "result", subtype: "success", is_error: false, session_id, result: "done", num_turns: 1, duration_ms: 1, total_cost_usd: 0,
      usage: { input_tokens: 1, output_tokens: 1 }, modelUsage: {} };
  })()) as unknown as Query;
}

let rig: Rig | undefined;
afterEach(async () => { await rig?.close(); rig = undefined; vi.unstubAllEnvs(); });

describe("reply to a running agent in Harness mode", () => {
  it("reaches the agent that is working, and is confirmed by it", async () => {
    vi.stubEnv("ANTHROPIC_API_KEY", "FAKE-anthropic-key-not-real");
    const received: Sent[] = [];
    rig = await bootRig({
      enabled: false,
      assistants: { claude: { provider: "anthropic", accountKind: "api" } },
      configure: (config) => { config.sessionInput = { ...config.sessionInput, enabled: true }; },
    });
    const { built, db, repo, auth } = rig;
    (built.registry as unknown as { adapters: Map<string, unknown> }).adapters
      .set("claude", new ClaudeAdapter("claude" as AssistantId, cli(received), { liveInput: true }));
    await built.registry.syncAll();

    const { taskId } = built.tasks.create({ goal: "Write forty files", repoPath: repo });
    const started = await built.app.inject({ method: "POST", url: `/api/tasks/${taskId}/start`, headers: auth(), payload: { assistantId: "claude" } });
    expect(started.statusCode, started.body).toBe(200);
    const session = () => db.prepare("SELECT id, session_state AS state FROM runs WHERE task_id = ?").get(taskId) as { id: string; state: string } | undefined;
    await vi.waitFor(() => expect(session()?.state).toBe("RUNNING"), { timeout: 10_000 });

    const reply = await built.app.inject({
      method: "POST", url: `/api/sessions/${session()!.id}/inputs`, headers: auth(),
      payload: { clientMessageId: "c1", text: "stop after this file" },
    });
    expect(reply.json()).toMatchObject({ state: "delivered", reason: null });
    expect(received.map((r) => JSON.stringify(r.message.content))).toEqual([expect.stringContaining("stop after this file")]);
    await reaches(built, taskId, ["COMPLETED", "WAITING_INPUT", "FAILED"]);
  });
});
