import { expect, it } from "vitest";
import { httpClient } from "../src/client.js";
import { followTask } from "../src/task.js";

const base = "/api/tasks/task-1/events";
const running = { kind: "state", state: { state: "RUNNING" } };
const completed = { kind: "state", state: { state: "COMPLETED" } };
const ts = "2026-12-12T00:00:00.000Z";
const event = (runId: string, seq: number) => ({
  kind: "event", event: { runId, seq, ts, type: "output", summary: `${runId} output ${seq}` },
});
const row = (runId: string, seq: number) => ({
  run_id: runId, seq, ts, type: "output", summary: `${runId} output ${seq}`,
});
const encode = (frame: unknown) => new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`);

it("resumes from delivered sequences after transport failure and EOF, including events from a new run", async () => {
  let sockets = 0;
  let first: ReadableStreamDefaultController<Uint8Array>;
  const history: Array<string | null> = [];
  const client = httpClient("http://127.0.0.1:4176", "FAKE-stream-not-real", async url => {
    const { pathname, searchParams } = new URL(String(url));
    if (pathname === base) {
      history.push(searchParams.get("since-seq"));
      return Response.json(sockets === 1 ? [row("run-a", 1)] : sockets === 2
        ? [row("run-a", 2), row("run-a", 3), row("run-b", 1)] : [row("run-b", 2)]);
    }
    expect(pathname).toBe(`${base}/stream`);
    sockets++;
    return new Response(new ReadableStream({
      start(controller) {
        if (sockets === 1) {
          first = controller;
          controller.enqueue(encode(running));
          controller.enqueue(encode(event("run-a", 1)));
          controller.enqueue(encode(event("run-a", 3)));
        } else if (sockets === 2) {
          controller.enqueue(encode(running));
          controller.enqueue(encode(event("run-b", 1)));
          controller.enqueue(encode(event("run-b", 2)).subarray(0, -1));
          controller.close();
        } else {
          controller.enqueue(encode(completed));
          controller.close();
        }
      },
    }));
  });
  const output: string[] = [];
  await followTask("task-1", false, {
    connect: () => client, out: () => undefined, err: () => undefined,
  }, {}, line => {
    output.push(line);
    if (line.endsWith("run-a output 3")) first.error(new TypeError("terminated"));
  });
  expect(history).toEqual([null, JSON.stringify({ "run-a": 1 }), JSON.stringify({ "run-a": 3, "run-b": 1 })]);
  expect(output.map(line => line.startsWith("--") ? line : line.split("  ").at(-1))).toEqual([
    "run-a output 1", "-- state RUNNING", "run-a output 3", "run-a output 2", "run-b output 1", "run-b output 2", "-- state COMPLETED",
  ]);
});

it("can detach while the plane is unreachable", async () => {
  const stop = new AbortController();
  let requests = 0;
  const client = httpClient("http://127.0.0.1:4176", "FAKE-stream-not-real", async () => {
    requests++;
    setTimeout(() => stop.abort(), 10);
    throw new TypeError("fetch failed");
  });
  await expect(followTask("task-1", false, {
    signal: stop.signal, connect: () => client, out: () => undefined, err: () => undefined,
  }, {}, () => undefined)).resolves.toBe(0);
  expect(requests).toBe(1);
});
