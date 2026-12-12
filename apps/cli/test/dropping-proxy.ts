import { once } from "node:events";
import { createServer, request, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** Forward to the fake provider's plane, with a switch to cut an open SSE TCP connection. */
export async function droppingProxy(origin: string) {
  let stream: ServerResponse | undefined;
  const resumes: string[] = [];
  const server = createServer((req, res) => {
    const url = new URL(origin + req.url);
    const cursor = url.searchParams.get("since-seq");
    if (cursor !== null) resumes.push(cursor);
    const upstream = request(url, { method: req.method, headers: req.headers }, response => {
      if (response.headers["content-type"] === "text/event-stream") stream = res;
      res.writeHead(response.statusCode!, response.headers);
      response.on("error", () => res.destroy());
      response.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    res.on("close", () => {
      if (stream === res) stream = undefined;
      upstream.destroy();
    });
    req.pipe(upstream);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    resumes,
    drop() {
      if (!stream) throw new Error("No stream to drop");
      stream.destroy();
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
