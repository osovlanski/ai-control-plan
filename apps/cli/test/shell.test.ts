import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { expect, it, vi } from "vitest";
import { connect } from "../src/client.js";
import { runInbox } from "../src/inbox.js";
import { runShell } from "../src/shell.js";
import { bootPlane, TWO_FAKES } from "./helpers.js";

it("selects a mission, cancels live follow, returns to the list and exits", async () => {
  const plane = await bootPlane();
  const taskId = plane.built.tasks.create({ goal: "Inspect the parser" }).taskId;
  const input = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  let output = "";
  const tty = Object.assign(new Writable({
    write(chunk, _encoding, callback) { output += chunk.toString(); callback(); },
  }), { isTTY: true, columns: 100 });
  // readline only needs the input raw-mode seam and the output width/TTY flag.
  const errors: string[] = [];
  const requests: string[] = [];
  const promise = runShell([], {
    input: input as unknown as NodeJS.ReadStream,
    output: tty as unknown as NodeJS.WriteStream,
    out: text => { output += `${text}\n`; },
    err: text => errors.push(text),
    connect: (capability, options) => connect(capability, {
      ...options,
      env: { AGENT_PLANE_HOME: plane.home, AOS_API_URL: plane.origin },
      fetchImpl: async (url, init) => {
        requests.push(`${init?.method} ${new URL(String(url)).pathname}`);
        const response = await fetch(url, init);
        if (new URL(String(url)).pathname !== "/api/tasks") return response;
        const tasks = await response.json() as Record<string, unknown>[];
        return Response.json(tasks.map(task => ({ ...task, stage: { value: "needs-you", rule: "awaiting-approval" } })));
      },
    }),
  });
  const see = (text: string) => vi.waitFor(() => expect(stripVTControlCharacters(output)).toContain(text));
  try {
    await see("Mission [number, i inbox, r refresh, q quit]");
    await see(taskId);
    await see("Agentic OS v");
    await see("Mission shell");
    input.write("i\r");
    await see("Session input is disabled.");
    await see("Inbox [number, b back, r refresh, q quit]");
    output = "";
    input.write("1\r");
    await see("No Harness sessions recorded");
    await see("Mission [w watch, r refresh, b back, q quit]");
    input.write("w\r");
    await see("-- state");
    output = "";
    input.write("\u0003");
    await see("Mission [w watch, r refresh, b back, q quit]");
    input.write("b\r");
    await see("Inbox [number, b back, r refresh, q quit]");
    input.write("b\r");
    await see("Mission [number, i inbox, r refresh, q quit]");
    input.write("q\r");
    await expect(promise).resolves.toBe(0);
    expect(errors).toEqual([]);
    expect(requests).toContain(`GET /api/tasks/${taskId}/events/stream`);
    expect(requests.every(request => request.startsWith("GET "))).toBe(true);
    expect(input.setRawMode).toHaveBeenLastCalledWith(false);
  } finally {
    input.end();
    await promise;
    await plane.close();
  }
});

it("keeps the attention list and reports a failed delivery read as incomplete", async () => {
  const plane = await bootPlane(`${TWO_FAKES}sessionInput:\n  enabled: true\n`);
  const task = plane.built.tasks.create({ goal: "Check the attachment" });
  const out: string[] = [];
  try {
    const code = await runInbox(["--json"], {
      out: text => out.push(text),
      err: text => { throw new Error(text); },
      connect: (capability, options) => connect(capability, {
        ...options,
        env: { AGENT_PLANE_HOME: plane.home, AOS_API_URL: plane.origin },
        fetchImpl: async (url, init) => {
          const path = new URL(String(url)).pathname;
          if (path === "/api/inputs/unresolved") return Response.json({ error: "temporary failure" }, { status: 503 });
          const response = await fetch(url, init);
          if (path !== "/api/tasks") return response;
          const tasks = await response.json() as Record<string, unknown>[];
          return Response.json(tasks.map(row => ({ ...row, stage: { value: "needs-you", rule: "awaiting-approval" } })));
        },
      }),
    });
    expect(code).toBe(1);
    expect(JSON.parse(out.join(""))).toMatchObject({
      attention: [{ id: task.taskId }], delivery: { status: "unavailable", reason: expect.stringContaining("503") },
    });
  } finally {
    await plane.close();
  }
});
