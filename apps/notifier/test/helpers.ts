import { createServer, type IncomingMessage, type Server } from "node:http";
import { createServer as createTcpServer, type Server as TcpServer } from "node:net";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Message, Sink } from "../src/sinks.js";

export const FAKE_SECRET = "FAKE-notifier-read-secret-not-real";

export function tempDir(): string { return mkdtempSync(join(tmpdir(), "aos-notifier-")); }

export function writePrivate(path: string, value: unknown): string {
  writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value), { mode: 0o600 });
  chmodSync(path, 0o600);
  return path;
}

export function credentialFile(dir: string, capabilities = ["tasks.read"], secret = FAKE_SECRET): string {
  return writePrivate(join(dir, "api-credential.notifier.json"), {
    version: 1,
    secrets: [{ kid: "k_notifier_fake", secret, capabilities, createdAt: "2026-12-08T00:00:00.000Z", notAfter: null }],
  });
}

export interface FakePlaneState {
  tasks: Array<{ id: string; goal: string; stage?: { value: string; rule: string }; place?: { laterUntil?: string } }>;
  report: Record<string, unknown>;
  requests: Array<{ path: string; auth: string | undefined }>;
}

/** A loopback stand-in for the plane's two read routes. It answers 401 to any other bearer. */
export async function fakePlane(): Promise<{ origin: string; state: FakePlaneState; close(): Promise<void> }> {
  const state: FakePlaneState = {
    tasks: [],
    report: { window: null, outcomes: {}, attempts: [], unresolvedEffects: [], autopilot: { status: "idle", stopReason: null } },
    requests: [],
  };
  const server: Server = createServer((req: IncomingMessage, res) => {
    state.requests.push({ path: req.url ?? "", auth: req.headers.authorization });
    if (req.method !== "GET") { res.writeHead(405).end(); return; }
    if (req.headers.authorization !== `Bearer ${FAKE_SECRET}`) { res.writeHead(401, { "content-type": "application/json" }).end('{"error":"unauthorized"}'); return; }
    const body = req.url === "/api/tasks" ? state.tasks : req.url === "/api/autopilot/report" ? state.report : undefined;
    if (body === undefined) { res.writeHead(404).end(); return; }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, state, close: () => new Promise((r) => server.close(() => r())) };
}

export class FakeSink implements Sink {
  messages: Message[] = [];
  failNext = 0;
  constructor(readonly name: string) {}
  async send(m: Message): Promise<void> {
    if (this.failNext > 0) { this.failNext--; throw new Error(`${this.name}: FAKE failure`); }
    this.messages.push(m);
  }
}

/** A minimal loopback SMTP server that records the conversation and every DATA payload. */
export async function fakeSmtp(opts: { requireAuth?: string } = {}): Promise<{ port: number; lines: string[]; mails: string[]; close(): Promise<void> }> {
  const lines: string[] = [];
  const mails: string[] = [];
  const server: TcpServer = createTcpServer((sock) => {
    sock.setEncoding("utf8");
    let buf = "";
    let inData = false;
    let data: string[] = [];
    sock.write("220 fake.smtp ready\r\n");
    sock.on("data", (chunk: string) => {
      buf += chunk;
      let cut: number;
      while ((cut = buf.indexOf("\r\n")) >= 0) {
        const line = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        if (inData) {
          if (line === ".") { inData = false; mails.push(data.join("\r\n")); data = []; sock.write("250 queued\r\n"); }
          else data.push(line);
          continue;
        }
        lines.push(line);
        const verb = line.split(" ")[0]!.toUpperCase();
        if (verb === "EHLO") sock.write("250-fake.smtp\r\n250-AUTH PLAIN\r\n250 8BITMIME\r\n");
        else if (verb === "AUTH") sock.write(opts.requireAuth === undefined || line === `AUTH PLAIN ${opts.requireAuth}` ? "235 ok\r\n" : "535 no\r\n");
        else if (verb === "MAIL" || verb === "RCPT") sock.write("250 ok\r\n");
        else if (verb === "DATA") { inData = true; sock.write("354 go\r\n"); }
        else if (verb === "QUIT") { sock.write("221 bye\r\n"); sock.end(); }
        else sock.write("502 no\r\n");
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as AddressInfo;
  return { port, lines, mails, close: () => new Promise((r) => server.close(() => r())) };
}
