import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { once } from "node:events";

// Only the Responses endpoint. No repository path, filesystem or process access is
// needed here. One tool per request lets the test observe each native result.
export async function loopbackModel(commands: readonly { cmd: string; escalate?: boolean }[]) {
  let requests = 0;
  let first = "";
  const server = createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/responses" || req.headers.authorization) {
      res.writeHead(403).end();
      return;
    }
    req.on("data", chunk => { if (!requests) first += chunk; });
    req.once("end", () => {
      const command = commands[requests++];
      const id = String(requests);
      const item = command ? {
        type: "function_call", name: "exec_command", call_id: "call_" + id,
        arguments: JSON.stringify({
          cmd: command.cmd, login: false,
          ...(command.escalate ? { sandbox_permissions: "require_escalated", justification: "Append one fixture marker?" } : {}),
        }),
      } : { type: "message", role: "assistant", id: "m", content: [{ type: "output_text", text: "done" }] };
      res.writeHead(200, { "content-type": "text/event-stream" });
      const send = (type: string, body: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...body })}\n\n`);
      send("response.created", { response: { id } });
      send("response.output_item.done", { output_index: 0, item });
      send("response.completed", { response: { id, usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } } });
      res.end();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    count: () => requests,
    /** The body of the first request: what Codex told the model before any tool ran. */
    first: () => JSON.parse(first) as { input: { role?: string; content?: { text?: string }[] }[] },
    async close() {
      const closed = once(server, "close");
      server.close();
      server.closeAllConnections();
      await closed;
    },
  };
}
