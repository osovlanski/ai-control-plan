/**
 * Where a message goes. A message carries only what the notifier composed (a task ID, a stage rule,
 * window counts and an optional link): never a task's goal, prompt, output or any plane payload.
 */
import { connect as netConnect, type Socket } from "node:net";
import { connect as tlsConnect } from "node:tls";
import { randomBytes } from "node:crypto";
import type { NtfySinkConfig, SinkConfig, SmtpSinkConfig } from "./config.js";

export interface Message {
  title: string;
  body: string;
  link?: string;
  priority: "high" | "default";
  tags: string[];
}

export interface Sink {
  readonly name: string;
  send(message: Message): Promise<void>;
}

export class SinkError extends Error {
  constructor(readonly sink: string, message: string) { super(message); this.name = "SinkError"; }
}

/** Header values are ASCII and single-line; anything else is replaced, never forwarded raw. */
const headerSafe = (s: string): string => s.replace(/[^\x20-\x7e]/g, "?").slice(0, 200);

export function ntfySink(c: NtfySinkConfig, fetchImpl: typeof fetch = fetch, timeoutMs = 15_000): Sink {
  return {
    name: c.name,
    async send(m) {
      let res: Response;
      try {
        res = await fetchImpl(c.topicUrl, {
          method: "POST",
          redirect: "error",
          signal: AbortSignal.timeout(timeoutMs),
          headers: {
            title: headerSafe(m.title),
            priority: m.priority === "high" ? "high" : "default",
            tags: m.tags.map(headerSafe).join(","),
            ...(m.link ? { click: headerSafe(m.link) } : {}),
            ...(c.token ? { authorization: `Bearer ${c.token}` } : {}),
            "content-type": "text/plain; charset=utf-8",
          },
          body: m.body,
        });
      } catch (e) {
        // The topic URL is the secret of an open ntfy topic: name the sink, never the URL.
        throw new SinkError(c.name, `ntfy sink ${c.name}: no answer (${e instanceof Error ? e.name : "error"})`);
      }
      await res.text().catch(() => "");
      if (!res.ok) throw new SinkError(c.name, `ntfy sink ${c.name}: HTTP ${res.status}`);
    },
  };
}

/** One SMTP reply: the final code and every line's text. */
interface Reply { code: number; lines: string[] }

class SmtpConversation {
  private buffer = "";
  private waiters: Array<(r: Reply | Error) => void> = [];
  private replies: Array<Reply | Error> = [];
  private pending: string[] = [];

  constructor(private socket: Socket) { this.attach(socket); }

  private attach(socket: Socket): void {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => this.onData(chunk));
    socket.on("error", (e) => this.push(e));
    socket.on("close", () => this.push(new Error("connection closed")));
  }

  /**
   * Stops reading the plaintext socket before a STARTTLS upgrade. Anything the peer sent after its
   * 220 (a buffered partial line, a queued reply) arrived unprotected and could be injected by
   * anyone on the path, so it is never carried into the TLS conversation: the upgrade fails instead.
   */
  detachForUpgrade(): void {
    this.socket.removeAllListeners("data"); this.socket.removeAllListeners("error"); this.socket.removeAllListeners("close");
    const leftover = this.buffer.length > 0 || this.pending.length > 0 || this.replies.length > 0;
    this.buffer = ""; this.pending = []; this.replies = []; this.waiters = [];
    if (leftover) throw new Error("STARTTLS: the server sent data after its 220 in plaintext; refusing to upgrade");
  }

  private push(r: Reply | Error): void {
    const w = this.waiters.shift();
    if (w) w(r); else this.replies.push(r);
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let cut: number;
    while ((cut = this.buffer.indexOf("\r\n")) >= 0) {
      const line = this.buffer.slice(0, cut);
      this.buffer = this.buffer.slice(cut + 2);
      const m = /^(\d{3})([ -])(.*)$/.exec(line);
      if (!m) { this.push(new Error("malformed SMTP reply")); continue; }
      this.pending.push(m[3]!);
      if (m[2] === " ") { this.push({ code: Number(m[1]), lines: this.pending }); this.pending = []; }
    }
  }

  next(): Promise<Reply> {
    const r = this.replies.shift();
    if (r) return r instanceof Error ? Promise.reject(r) : Promise.resolve(r);
    return new Promise((resolve, reject) => this.waiters.push((x) => (x instanceof Error ? reject(x) : resolve(x))));
  }

  async expect(codes: number[], step: string): Promise<Reply> {
    const r = await this.next();
    if (!codes.includes(r.code)) throw new Error(`${step}: SMTP ${r.code}`);
    return r;
  }

  async command(line: string, codes: number[], step: string): Promise<Reply> {
    this.socket.write(`${line}\r\n`);
    return this.expect(codes, step);
  }

  write(data: string): void { this.socket.write(data); }
}

function waitConnect(socket: Socket, event: "connect" | "secureConnect"): Promise<void> {
  return new Promise((resolve, reject) => {
    socket.once(event, () => { socket.off("error", reject); resolve(); });
    socket.once("error", reject);
  });
}

/** RFC 5322 text body: CRLF lines, dot-stuffed for DATA, ASCII only (the notifier writes no other text). */
export function formatMail(c: SmtpSinkConfig, m: Message, now = new Date(), id = randomBytes(8).toString("hex")): string {
  const domain = c.from.split("@")[1] ?? "localhost";
  const body = [m.body, ...(m.link ? ["", m.link] : [])].join("\n").replace(/[^\t\n\x20-\x7e]/g, "?");
  const lines = [
    `From: ${c.from}`,
    `To: ${c.to.join(", ")}`,
    `Subject: ${headerSafe(m.title)}`,
    `Date: ${now.toUTCString()}`,
    `Message-ID: <aos-notifier.${id}@${domain}>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=us-ascii",
    "Content-Transfer-Encoding: 7bit",
    ...(m.priority === "high" ? ["X-Priority: 1"] : []),
    "",
    ...body.split("\n"),
  ];
  return lines.map((l) => (l.startsWith(".") ? `.${l}` : l)).join("\r\n");
}

/** `tls` is for tests only (a private CA); the config cannot set it, so production uses the system CAs. */
export function smtpSink(c: SmtpSinkConfig, timeoutMs = 30_000, tls: { ca?: string | Buffer } = {}): Sink {
  return {
    name: c.name,
    async send(m) {
      let socket: Socket | undefined;
      try {
        socket = c.security === "tls" ? tlsConnect({ host: c.host, port: c.port, servername: c.host, ...tls }) : netConnect({ host: c.host, port: c.port });
        socket.setTimeout(timeoutMs, () => socket?.destroy(new Error("timed out")));
        await waitConnect(socket, c.security === "tls" ? "secureConnect" : "connect");
        let conv = new SmtpConversation(socket);
        await conv.expect([220], "greeting");
        const helo = "aos-notifier.localhost";
        let ehlo = await conv.command(`EHLO ${helo}`, [250], "EHLO");
        if (c.security === "starttls") {
          if (!ehlo.lines.some((l) => /^STARTTLS\b/i.test(l))) throw new Error("server does not offer STARTTLS");
          await conv.command("STARTTLS", [220], "STARTTLS");
          conv.detachForUpgrade();
          const secure = tlsConnect({ socket, servername: c.host, ...tls });
          await waitConnect(secure, "secureConnect");
          socket = secure;
          socket.setTimeout(timeoutMs, () => socket?.destroy(new Error("timed out")));
          // A fresh conversation: every reply from here on was read over the verified TLS session.
          conv = new SmtpConversation(secure);
          ehlo = await conv.command(`EHLO ${helo}`, [250], "EHLO after STARTTLS");
        }
        if (c.username !== undefined && c.password !== undefined) {
          const plain = Buffer.from(`\0${c.username}\0${c.password}`, "utf8").toString("base64");
          await conv.command(`AUTH PLAIN ${plain}`, [235], "AUTH");
        }
        await conv.command(`MAIL FROM:<${c.from}>`, [250], "MAIL FROM");
        for (const to of c.to) await conv.command(`RCPT TO:<${to}>`, [250, 251], "RCPT TO");
        await conv.command("DATA", [354], "DATA");
        conv.write(`${formatMail(c, m)}\r\n.\r\n`);
        await conv.expect([250], "message");
        await conv.command("QUIT", [221], "QUIT").catch(() => undefined);
      } catch (e) {
        // Never echo server text: a reply can quote the AUTH line back.
        throw new SinkError(c.name, `smtp sink ${c.name}: ${e instanceof Error ? e.message.replace(/AUTH PLAIN \S+/g, "AUTH PLAIN [redacted]") : "error"}`);
      } finally {
        socket?.destroy();
      }
    },
  };
}

export function buildSinks(configs: readonly SinkConfig[]): Sink[] {
  return configs.map((c) => (c.kind === "ntfy" ? ntfySink(c) : smtpSink(c)));
}
