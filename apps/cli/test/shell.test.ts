import { PassThrough, Writable } from "node:stream";
import { stripVTControlCharacters } from "node:util";
import { expect, it, vi } from "vitest";
import { connect } from "../src/client.js";
import { runShell } from "../src/shell.js";
import { bootPlane } from "./helpers.js";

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
      fetchImpl: (url, init) => {
        requests.push(`${init?.method} ${new URL(String(url)).pathname}`);
        return fetch(url, init);
      },
    }),
  });
  const see = (text: string) => vi.waitFor(() => expect(stripVTControlCharacters(output)).toContain(text));
  try {
    await see("Mission [number, r refresh, q quit]");
    await see(taskId);
    input.write("1\r");
    await see("No Harness sessions recorded");
    await see("Mission [w watch, r refresh, b back, q quit]");
    input.write("w\r");
    await see("-- state");
    output = "";
    input.write("\u0003");
    await see("Mission [w watch, r refresh, b back, q quit]");
    input.write("b\r");
    await see("Mission [number, r refresh, q quit]");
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
